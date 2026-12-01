// The SQL editor: CodeMirror 5 (vendored, no build step) with Pear DB's theme, completion
// from the connected database's schema, and helpers to pick what "Run" runs.
import { ENGINES, esc } from "./api.js";
import { analyze, suggest, databasesNeeded } from "./complete.js";
import { dialect, TOO_COMMON } from "./dialects.js";

const CM = window.CodeMirror;

/* ---- Highlighting: each engine's own keywords, types and functions ---- */
const BASE_MODES = { mssql: "text/x-mssql", postgres: "text/x-pgsql", mysql: "text/x-mysql", sqlite: "text/x-sqlite", odbc: "text/x-sql" };
const asSet = (list) => Object.fromEntries(list.map((w) => [w, true]));
/** kind -> Map(lowercase function name -> whether it is written with brackets) */
const FUNCTION_NAMES = {};
for (const [kind, base] of Object.entries(BASE_MODES)) {
  const spec = CM.mimeModes[base];
  const lang = dialect(kind);
  // CodeMirror's dialect, with the engine's full keyword list (minus words that are
  // usually just column names) and its data types.
  // (CodeMirror files words like LEFT, JOIN and IN under "atoms" for some dialects, which
  // would draw them unlike other keywords: only the literals stay atoms.)
  const literals = ["true", "false", "null"];
  const keywords = { ...spec.keywords, ...spec.atoms, ...asSet(lang.keywords) };
  for (const w of literals) delete keywords[w];
  for (const w of TOO_COMMON) delete keywords[w];
  CM.defineMIME("text/x-pear-" + kind, { ...spec, keywords, atoms: asSet(literals), builtin: asSet(lang.types.filter((t) => !t.includes("("))) });
  FUNCTION_NAMES[kind] = new Map(lang.functions.map((f) => [f.name.toLowerCase(), f.call]));
}

/**
 * Colors built-in functions: a known name followed by "(" (or one that takes no
 * brackets, like CURRENT_TIMESTAMP or @@ROWCOUNT).
 */
function functionOverlay(cm) {
  return {
    token(stream) {
      if (stream.match(/^[A-Za-z_@][\w@$#]*/)) {
        const names = FUNCTION_NAMES[String(cm.getOption("mode")).replace("text/x-pear-", "")];
        const call = names?.get(stream.current().toLowerCase());
        if (call === false || (call === true && stream.match(/^\s*\(/, false))) return "pear-fn";
        return null;
      }
      stream.next();
      return null;
    },
  };
}

const KIND_MARK = { column: "C", table: "T", schema: "S", database: "D", alias: "A", keyword: "K", function: "F", routine: "P", type: "Y" };

/** Picking a function writes its brackets and leaves the cursor between them. */
function applyCall(cm, data, completion) {
  const next = cm.getRange(data.to, { line: data.to.line, ch: data.to.ch + 1 });
  if (next === "(") return cm.replaceRange(completion.text, data.from, data.to);
  cm.replaceRange(completion.text + "()", data.from, data.to);
  const end = cm.getCursor();
  if (completion.item.detail !== "()") cm.setCursor({ line: end.line, ch: end.ch - 1 });
}

function renderHint(el, _data, cur) {
  const { kind, label, detail } = cur.item;
  el.innerHTML = `<span class="h-kind h-${kind}">${KIND_MARK[kind] || ""}</span><span class="h-text">${esc(label)}</span>${detail ? `<span class="h-detail">${esc(detail)}</span>` : ""}`;
}

/**
 * Completions for where the cursor is (see complete.js). `env` comes from the app: the
 * tab's engine, its database's tables, the server's databases and a way to load another
 * database's tables when the text names one.
 */
async function sqlHint(cm, handlers) {
  const env = handlers.completion?.();
  if (!env) return null;
  const cur = cm.getCursor();
  const an = analyze(cm.getValue(), cm.indexFromPos(cur));
  const need = databasesNeeded(an, env);
  if (need.length) {
    const loaded = await Promise.all(need.map((d) => env.loadDatabase(d).catch(() => null)));
    env.others = { ...env.others };
    need.forEach((d, n) => { if (loaded[n]) env.others[d.toLowerCase()] = loaded[n]; });
  }
  const list = suggest(an, env);
  if (!list.length) return null;
  return {
    from: cm.posFromIndex(an.from),
    to: cur,
    list: list.map((item) => ({ text: item.text, displayText: item.label, item, render: renderHint, hint: item.kind === "function" && item.call ? applyCall : undefined })),
  };
}

/** Create the editor in `host`. handlers: { onChange(), onCursor(), autoSuggest(), completion() } */
export function createEditor(host, handlers = {}) {
  const cm = CM(host, {
    value: "",
    mode: "text/x-sql",
    theme: "pear",
    lineNumbers: true,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    smartIndent: true,
    matchBrackets: true,
    autoCloseBrackets: true,
    styleActiveLine: true,
    highlightSelectionMatches: { minChars: 3, showToken: false, wordsOnly: true },
    dragDrop: false,
    cursorScrollMargin: 30,
    hintOptions: { completeSingle: false, hint: (editor) => sqlHint(editor, handlers) },
    extraKeys: {
      "Ctrl-Space": "autocomplete",
      "Cmd-Space": "autocomplete",
      "Ctrl-/": "toggleComment",
      "Cmd-/": "toggleComment",
      Tab: (cm) => (cm.somethingSelected() ? cm.indentSelection("add") : cm.replaceSelection(" ".repeat(cm.getOption("indentUnit") - (cm.getCursor().ch % cm.getOption("indentUnit"))), "end")),
      "Shift-Tab": "indentLess",
    },
  });
  cm.addOverlay(functionOverlay(cm));
  cm.on("changes", () => handlers.onChange?.());
  cm.on("cursorActivity", () => handlers.onCursor?.());
  // Offer completions while typing a name, right after a dot, and after the space that
  // follows a word like FROM or WHERE; not inside strings or comments.
  cm.on("inputRead", (cm, change) => {
    if (!handlers.autoSuggest?.() || change.origin !== "+input") return;
    const ch = change.text[0];
    const cur = cm.getCursor();
    const tok = cm.getTokenAt(cur);
    if (tok.type && /string|comment/.test(tok.type)) return;
    if (ch === " ") {
      // After a word that says what comes next (FROM: tables, WHERE: columns…), offer it
      // straight away. The list for the word just typed is still up at this point (it
      // only closes on the space), so it is closed here and a new one opened.
      if (!/\b(from|join|apply|into|update|table|where|on|and|or|not|set|by|having|use|exec|execute|call)\s$/i.test(cm.getLine(cur.line).slice(0, cur.ch))) return;
      cm.closeHint();
      // This list came up unasked, before anything was typed for it: Enter keeps its
      // usual meaning (a new line) until the list has been used (arrow keys, or typing
      // to narrow it); Tab picks.
      let used = false;
      const opened = cm.getCursor();
      const move = (n) => (_cm, handle) => { used = true; handle.moveFocus(n); };
      return cm.showHint({
        extraKeys: {
          Up: move(-1),
          Down: move(1),
          Enter: (editor, handle) => {
            if (used || CM.cmpPos(editor.getCursor(), opened) !== 0) return handle.pick();
            handle.close();
            editor.execCommand("newlineAndIndent");
          },
        },
      });
    } else {
      if (cm.state.completionActive) return; // the open list follows the typing itself
      if (!/^[\w.@]$/.test(ch)) return;
      if (ch !== "." && tok.string.replace(/[^\w@]/g, "").length < 2) return;
    }
    cm.showHint();
  });
  return cm;
}

/** A document for one tab (keeps its own undo history when swapped in and out). */
export function makeDoc(text, kind) {
  return CM.Doc(text || "", ENGINES[kind]?.mode || "text/x-sql");
}

export function setDocKind(doc, kind) {
  const mode = ENGINES[kind]?.mode || "text/x-sql";
  if (doc.modeOption !== mode) {
    doc.modeOption = mode;
    const cm = doc.getEditor();
    if (cm) cm.setOption("mode", mode);
  }
}


/** What Run runs: the selection if there is one, else everything. `line` is where it starts (1-based). */
export function runText(cm) {
  if (cm.somethingSelected()) {
    const from = cm.getCursor("from");
    const sql = cm.getSelection();
    if (sql.trim()) return { sql, line: from.line + 1, selection: true };
  }
  return { sql: cm.getValue(), line: 1, selection: false };
}

/** The statement around the cursor: the block of lines between blank lines. */
export function currentStatement(cm) {
  const cur = cm.getCursor().line, last = cm.lastLine();
  const blank = (n) => !cm.getLine(n).trim();
  let a = cur;
  if (blank(a)) {
    // On a blank line: take the block above it.
    while (a > 0 && blank(a)) a--;
  }
  let b = a;
  while (a > 0 && !blank(a - 1)) a--;
  while (b < last && !blank(b + 1)) b++;
  const sql = cm.getRange({ line: a, ch: 0 }, { line: b, ch: cm.getLine(b).length });
  return { sql, line: a + 1, selection: true, from: a, to: b };
}

let errorHandle = null;
export function clearError(cm) {
  if (errorHandle) {
    try { errorHandle.doc.removeLineClass(errorHandle.handle, "background", "cm-error-line"); } catch {}
    errorHandle = null;
  }
}

/** Tint the line an error points at (until the next run or edit of that line's document). */
export function markError(cm, line) {
  clearError(cm);
  const doc = cm.getDoc();
  const n = Math.max(0, Math.min(doc.lastLine(), line - 1));
  errorHandle = { doc, handle: doc.addLineClass(n, "background", "cm-error-line") };
}

export function gotoLine(cm, line) {
  const n = Math.max(0, Math.min(cm.lastLine(), line - 1));
  cm.setCursor({ line: n, ch: 0 });
  cm.scrollIntoView({ line: n, ch: 0 }, 80);
  cm.focus();
}

/** Put text at the cursor (replacing the selection). */
export function insertText(cm, text) {
  cm.replaceSelection(text, "end");
  cm.focus();
}
