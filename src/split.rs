//! Cutting a script into the pieces a server accepts one at a time.
//!
//! SQL Server (and Sybase) scripts are split into batches on `GO` lines; other engines on
//! the statement delimiter (`;`), minding strings, comments, PostgreSQL dollar quotes and
//! MySQL's `DELIMITER` command. Each piece remembers the line it starts on, so a server's
//! "error at line 3" can be shown against the whole script.

#[derive(Debug, Clone, PartialEq)]
pub struct Stmt {
    pub text: String,
    /// 1-based line of the script that `text`'s first line is.
    pub line: u32,
}

/// The statement text after any leading whitespace and comments.
pub fn strip_leading_comments(sql: &str) -> &str {
    let mut s = sql;
    loop {
        s = s.trim_start();
        if s.starts_with("--") || s.starts_with('#') {
            s = s.split_once('\n').map(|(_, rest)| rest).unwrap_or("");
        } else if s.starts_with("/*") {
            s = s.split_once("*/").map(|(_, rest)| rest).unwrap_or("");
        } else {
            return s;
        }
    }
}

fn is_blank(sql: &str) -> bool {
    strip_leading_comments(sql).is_empty()
}

/// Is this line a batch separator: `GO`, optionally with a repeat count, `;` or a comment?
fn is_go_line(line: &str) -> bool {
    let t = line.trim();
    if t.len() < 2 || !t.as_bytes()[..2].eq_ignore_ascii_case(b"go") {
        return false;
    }
    let rest = t[2..].trim_end_matches(';');
    if rest.is_empty() {
        return true;
    }
    if !rest.starts_with([' ', '\t', '-']) {
        return false; // GOTO, GOods…
    }
    let rest = rest.trim_start();
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_digit()).trim_start();
    rest.is_empty() || rest.starts_with("--")
}

/// Split a T-SQL script into batches on `GO` lines (not inside strings or comments).
pub fn split_go(sql: &str) -> Vec<Stmt> {
    let mut out = Vec::new();
    let mut batch = String::new();
    let mut batch_line = 1u32;
    let mut in_string = false;
    let mut comment_depth = 0u32;
    let mut line_no = 0u32;
    let flush = |batch: &mut String, line: u32, out: &mut Vec<Stmt>| {
        if !is_blank(batch) {
            out.push(Stmt { text: batch.trim_end().to_string(), line });
        }
        batch.clear();
    };
    for line in sql.split_inclusive('\n') {
        line_no += 1;
        if !in_string && comment_depth == 0 && is_go_line(line) {
            flush(&mut batch, batch_line, &mut out);
            batch_line = line_no + 1;
            continue;
        }
        batch.push_str(line);
        let b = line.as_bytes();
        let mut i = 0;
        while i < b.len() {
            let (c, next) = (b[i], b.get(i + 1).copied());
            if in_string {
                if c == b'\'' {
                    if next == Some(b'\'') {
                        i += 1;
                    } else {
                        in_string = false;
                    }
                }
            } else if comment_depth > 0 {
                if c == b'*' && next == Some(b'/') {
                    comment_depth -= 1;
                    i += 1;
                } else if c == b'/' && next == Some(b'*') {
                    comment_depth += 1;
                    i += 1;
                }
            } else if c == b'-' && next == Some(b'-') {
                break;
            } else if c == b'/' && next == Some(b'*') {
                comment_depth = 1;
                i += 1;
            } else if c == b'\'' {
                in_string = true;
            }
            i += 1;
        }
    }
    flush(&mut batch, batch_line, &mut out);
    out
}

/// What the `;` splitter should understand beyond standard SQL.
#[derive(Clone, Copy, Default)]
pub struct Rules {
    /// PostgreSQL `$tag$ … $tag$` strings and nested block comments.
    pub dollar: bool,
    /// MySQL: `` `name` ``, `#` comments, backslash escapes in strings, `DELIMITER`.
    pub mysql: bool,
}

/// Split a script into statements on the delimiter (`;` unless MySQL's `DELIMITER` changes it).
pub fn split_semicolon(sql: &str, rules: Rules) -> Vec<Stmt> {
    let b = sql.as_bytes();
    let mut out = Vec::new();
    let mut delim: Vec<u8> = b";".to_vec();
    let mut start = 0usize; // where the current statement begins
    let mut i = 0usize;
    let line_of = |pos: usize| 1 + sql[..pos].bytes().filter(|c| *c == b'\n').count() as u32;
    let push = |from: usize, to: usize, out: &mut Vec<Stmt>| {
        let raw = &sql[from..to];
        if is_blank(raw) {
            return;
        }
        let lead = raw.len() - raw.trim_start().len();
        out.push(Stmt { text: raw.trim().to_string(), line: line_of(from + lead) });
    };
    while i < b.len() {
        let c = b[i];
        // MySQL client command: `DELIMITER //` on a line of its own, between statements.
        // (Byte comparisons: `i` may sit inside a multi-byte character, where `str` slicing panics.)
        if rules.mysql && (c == b'd' || c == b'D') && b.len() - i >= 9 && b[i..i + 9].eq_ignore_ascii_case(b"delimiter") && b[start..i].iter().all(|x| x.is_ascii_whitespace()) {
            let eol = sql[i..].find('\n').map(|n| i + n).unwrap_or(b.len());
            let arg = sql[i + 9..eol].trim();
            if !arg.is_empty() && sql[i + 9..eol].starts_with([' ', '\t']) {
                delim = arg.as_bytes().to_vec();
                i = (eol + 1).min(b.len());
                start = i;
                continue;
            }
        }
        if b[i..].starts_with(&delim) {
            push(start, i, &mut out);
            i += delim.len();
            start = i;
            continue;
        }
        match c {
            b'\'' | b'"' | b'`' if c != b'`' || rules.mysql => {
                i += 1;
                while i < b.len() {
                    if rules.mysql && b[i] == b'\\' && c != b'`' {
                        i += 2;
                        continue;
                    }
                    if b[i] == c {
                        if b.get(i + 1) == Some(&c) {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
                i += 1;
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                i = sql[i..].find('\n').map(|n| i + n + 1).unwrap_or(b.len());
            }
            b'#' if rules.mysql => {
                i = sql[i..].find('\n').map(|n| i + n + 1).unwrap_or(b.len());
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                let mut depth = 1;
                i += 2;
                while i < b.len() && depth > 0 {
                    if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
                        depth -= 1;
                        i += 2;
                    } else if rules.dollar && b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
                        depth += 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b'$' if rules.dollar && (i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')) => {
                // `$$` or `$tag$`: runs to the same tag again.
                let mut j = i + 1;
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                    j += 1;
                }
                if j < b.len() && b[j] == b'$' && !b.get(i + 1).is_some_and(|d| d.is_ascii_digit()) {
                    let tag = &sql[i..=j];
                    i = sql[j + 1..].find(tag).map(|n| j + 1 + n + tag.len()).unwrap_or(b.len());
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    push(start, b.len().max(start), &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(v: &[Stmt]) -> Vec<&str> {
        v.iter().map(|s| s.text.as_str()).collect()
    }

    #[test]
    fn go_batches() {
        let s = split_go("select 1\nGO\nselect 2\n  go  \n\nselect 'a\nGO\nb'\ngo 3\n/* GO\nGO */ select 4\nGO -- done\n");
        assert_eq!(texts(&s), vec!["select 1", "select 2", "\nselect 'a\nGO\nb'", "/* GO\nGO */ select 4"]);
        assert_eq!(s.iter().map(|x| x.line).collect::<Vec<_>>(), vec![1, 3, 5, 10]);
    }

    #[test]
    fn go_is_not_goto() {
        assert_eq!(split_go("goto done\ngopher\ndone:").len(), 1);
        assert!(split_go("GO\nGO\n-- nothing\n").is_empty());
    }

    #[test]
    fn semicolons() {
        let s = split_semicolon("select 1; select ';' , \"a;b\";\n-- c;\nselect 3 /* ; */;\n\n", Rules::default());
        assert_eq!(texts(&s), vec!["select 1", "select ';' , \"a;b\"", "-- c;\nselect 3 /* ; */"]);
        assert_eq!(s[2].line, 2);
    }

    #[test]
    fn trailing_comment_is_not_a_statement() {
        let s = split_semicolon("select 1;\n-- the end\n", Rules::default());
        assert_eq!(texts(&s), vec!["select 1"]);
    }

    #[test]
    fn dollar_quotes() {
        let sql = "create function f() returns int as $body$ begin return 1; end; $body$ language plpgsql;\nselect $1, 'x'; do $$ begin null; end $$;";
        let s = split_semicolon(sql, Rules { dollar: true, mysql: false });
        assert_eq!(s.len(), 3);
        assert!(s[0].text.ends_with("language plpgsql"));
        assert_eq!(s[1].text, "select $1, 'x'");
        assert_eq!(s[2].line, 2);
    }

    #[test]
    fn mysql_delimiter() {
        let sql = "select 'a\\'; b';\nDELIMITER //\ncreate procedure p() begin select 1; select 2; end//\nDELIMITER ;\nselect `a;b` # c;\n;";
        let s = split_semicolon(sql, Rules { dollar: false, mysql: true });
        assert_eq!(texts(&s), vec!["select 'a\\'; b'", "create procedure p() begin select 1; select 2; end", "select `a;b` # c;"]);
        assert_eq!(s[1].line, 3);
    }

    #[test]
    fn leading_comments() {
        assert_eq!(strip_leading_comments("  -- a\n/* b */ select 1"), "select 1");
        assert_eq!(strip_leading_comments("-- only"), "");
    }
}
