// Completion that knows where the cursor is: columns of the tables a statement uses after
// WHERE / SELECT / ON / SET…, tables after FROM / JOIN, what follows a dotted name
// (alias.column, schema.table, database..table), keywords elsewhere.
// Pure functions, no DOM: see tests/complete.test.mjs.
import { ident, quoteIdent } from "./api.js";
import { dialect, RESERVED } from "./dialects.js";

const DEFAULT_SCHEMAS = new Set(["", "dbo", "public", "main"]);
const low = (s) => (s || "").toLowerCase();

/** Words after which a table is named. */
const TABLE_WORDS = new Set(["from", "join", "into", "update", "table", "truncate", "describe", "apply", "using"]);
/** Words after which columns and expressions go. */
const COLUMN_WORDS = new Set(["select", "where", "on", "and", "or", "not", "having", "set", "by", "when", "then", "else", "case", "in", "like", "between", "is", "distinct", "returning", "output", "top", "all", "exists", "if", "while", "return", "end"]);
/** Words that can't be a table's alias: they start the next clause. */
const NOT_ALIAS = new Set([
  "where", "on", "join", "inner", "left", "right", "full", "cross", "outer", "natural", "group", "order", "having", "limit", "union", "set", "values", "select", "using", "with", "window", "for",
  "offset", "fetch", "except", "intersect", "returning", "output", "option", "when", "pivot", "unpivot", "apply", "tablesample", "go", "straight_join", "lateral", "default", "from", "into", "as",
]);
const MAX_ITEMS = 200;
/** Kinds that come from the database (matched anywhere in the name, not just at its start). */
const FROM_SCHEMA = new Set(["column", "table", "schema", "database", "alias", "routine"]);

/**
 * Split SQL into tokens: { t: "word" | "id" (a quoted name) | "str" | "num" | "p" (punctuation),
 * v, start, end }. Comments are dropped. A quote left open runs to the end of the text.
 */
export function lex(sql) {
  const out = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") { i++; continue; }
    if (c === "-" && d === "-") { const e = sql.indexOf("\n", i); i = e < 0 ? n : e; continue; }
    if (c === "/" && d === "*") { const e = sql.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1, v = "", closed = false;
      while (j < n) {
        if (sql[j] === close) {
          if (sql[j + 1] === close) { v += close; j += 2; continue; }
          closed = true;
          break;
        }
        v += sql[j++];
      }
      const end = closed ? j + 1 : n;
      out.push({ t: c === "'" ? "str" : "id", v, start: i, end, open: !closed });
      i = end;
      continue;
    }
    if (/[A-Za-z_@#$\u0080-￿]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w@#$\u0080-￿]/.test(sql[j])) j++;
      out.push({ t: "word", v: sql.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(sql[j])) j++;
      out.push({ t: "num", v: sql.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    out.push({ t: "p", v: c, start: i, end: i + 1 });
    i++;
  }
  return out;
}

const isName = (tok) => tok && (tok.t === "word" || tok.t === "id");
const kw = (tok) => (tok && tok.t === "word" ? tok.v.toLowerCase() : "");

/** The tokens of the statement the cursor is in (statements end at `;` and at GO lines). */
function statementTokens(text, tokens, offset) {
  let a = 0, b = tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    let brk = t.t === "p" && t.v === ";";
    if (!brk && t.t === "word" && /^go$/i.test(t.v)) {
      // GO only counts alone on its line.
      const ls = text.lastIndexOf("\n", t.start - 1) + 1;
      const le = text.indexOf("\n", t.end);
      brk = !text.slice(ls, t.start).trim() && !text.slice(t.end, le < 0 ? text.length : le).trim();
    }
    if (!brk) continue;
    if (t.end <= offset) a = i + 1;
    else { b = i; break; }
  }
  return tokens.slice(a, b);
}

/**
 * The tables a statement names, each { parts: [..names, "" for the gap in db..t], alias }.
 * Subqueries' tables are included: their columns are just as likely to be wanted.
 */
export function tableRefs(tokens) {
  const refs = [];
  const readTable = (i, word) => {
    // name ( . name? )*
    if (!isName(tokens[i]) || NOT_ALIAS.has(kw(tokens[i]))) return null;
    const parts = [tokens[i].v];
    let j = i + 1;
    while (tokens[j]?.t === "p" && tokens[j].v === "." && tokens[j].start === tokens[j - 1].end) {
      if (isName(tokens[j + 1]) && tokens[j + 1].start === tokens[j].end) { parts.push(tokens[j + 1].v); j += 2; }
      else if (tokens[j + 1]?.t === "p" && tokens[j + 1].v === ".") { parts.push(""); j += 1; }
      else return { next: j + 1 }; // a name still being typed ("db.")
    }
    if (!parts[parts.length - 1]) return { next: j };
    // FROM f(…) is a function call; INSERT INTO t (…) is a table and its column list.
    if (tokens[j]?.t === "p" && tokens[j].v === "(" && word !== "into") return { next: j };
    let alias = "";
    if (kw(tokens[j]) === "as" && isName(tokens[j + 1])) { alias = tokens[j + 1].v; j += 2; }
    else if (isName(tokens[j]) && !NOT_ALIAS.has(kw(tokens[j]))) { alias = tokens[j].v; j += 1; }
    return { ref: { parts, alias }, next: j };
  };
  for (let i = 0; i < tokens.length; i++) {
    const word = kw(tokens[i]);
    if (!TABLE_WORDS.has(word) || word === "table" || word === "truncate" || word === "describe" || word === "apply") continue;
    if (tokens[i - 1]?.t === "p" && tokens[i - 1].v === ".") continue; // a column called "from"
    let j = i + 1;
    for (;;) {
      const got = readTable(j, word);
      if (!got) break;
      if (got.ref) refs.push(got.ref);
      j = got.next;
      // FROM a, b
      if (word === "from" && tokens[j]?.t === "p" && tokens[j].v === ",") { j++; continue; }
      break;
    }
  }
  return refs;
}

/**
 * Where the cursor is and what belongs there.
 * @returns {{ ctx: {type, parts?, prefix, quote?}, refs, from: number }} `from` is where the
 *   word being typed starts (what a pick replaces, up to the cursor).
 * ctx.type: "path" (after a dot) | "table" | "column" | "keyword" (clause words only) |
 *   "database" | "any" | "none".
 */
export function analyze(text, offset) {
  const all = lex(text);
  const stmt = statementTokens(text, all, offset);
  const refs = tableRefs(stmt);
  // Tokens before the cursor; the last one is cut at the cursor if the cursor is inside it.
  const before = [];
  for (const t of stmt) {
    if (t.start >= offset) break;
    before.push(t.end > offset ? { ...t, v: t.t === "word" ? t.v.slice(0, offset - t.start) : t.v, end: offset, cut: true } : t);
  }
  let i = before.length - 1;
  const last = before[i];
  if (last && last.t === "str" && (last.open || last.cut)) return { ctx: { type: "none", prefix: "" }, refs, from: offset };
  let prefix = "", from = offset, quote = false;
  if (last && last.end === offset && last.t === "word") { prefix = last.v; from = last.start; i--; }
  else if (last && last.end === offset && last.t === "id" && (last.open || last.cut)) { prefix = last.v; from = last.start; quote = true; i--; }
  else if (last && last.end === offset && (last.t === "num" || last.t === "id")) return { ctx: { type: "none", prefix: "" }, refs, from: offset };
  // A dotted name: collect what is in front of the dots.
  const parts = [];
  let at = from;
  while (before[i]?.t === "p" && before[i].v === "." && before[i].end === at) {
    const dot = before[i];
    const name = before[i - 1];
    if (isName(name) && name.end === dot.start) { parts.unshift(name.v); at = name.start; i -= 2; }
    else if (name?.t === "p" && name.v === "." && name.end === dot.start) { parts.unshift(""); at = dot.start; i -= 1; }
    else return { ctx: { type: "none", prefix, quote }, refs, from };
  }
  if (parts.length) return { ctx: { type: "path", parts, prefix, quote }, refs, from };
  if (/^@@/.test(prefix)) return { ctx: { type: "sysvar", prefix, quote }, refs, from }; // @@ROWCOUNT and friends
  if (/^[@#]/.test(prefix)) return { ctx: { type: "none", prefix, quote }, refs, from }; // variables, temp tables

  // Otherwise the nearest clause word before the cursor decides.
  const prev = before[i];
  const prevWord = kw(prev);
  // DECLARE @x …, and a procedure's @parameter …: a data type comes next.
  if (prev?.t === "word" && /^@[^@]/.test(prev.v)) return { ctx: { type: "type", prefix, quote }, refs, from };
  if (prevWord === "as") {
    // CAST(x AS …) wants a type; anywhere else AS names an alias, which is the user's to invent.
    let d = 0;
    for (let k = i - 1; k >= 0; k--) {
      const t = before[k];
      if (t.t !== "p") continue;
      if (t.v === ")") d++;
      else if (t.v === "(") {
        if (d > 0) d--;
        else return { ctx: { type: /^(try_)?cast$/.test(kw(before[k - 1])) ? "type" : "none", prefix, quote }, refs, from };
      }
    }
    return { ctx: { type: "none", prefix, quote }, refs, from };
  }
  let depth = 0, crossed = false;
  for (let k = i; k >= 0; k--) {
    const t = before[k];
    if (t.t === "p") {
      if (t.v === ")") depth++;
      else if (t.v === "(") {
        if (depth > 0) depth--;
        else crossed = true; // the cursor is inside this bracket
      }
      continue;
    }
    if (depth > 0 || t.t !== "word") continue;
    if (before[k - 1]?.t === "p" && before[k - 1].v === ".") continue;
    const w = t.v.toLowerCase();
    if (w === "use" || w === "database") return { ctx: { type: k === i ? "database" : "keyword", prefix, quote }, refs, from };
    if (w === "exec" || w === "execute" || w === "call") return { ctx: { type: k === i ? "routine" : "any", prefix, quote }, refs, from };
    if (TABLE_WORDS.has(w)) {
      // INSERT INTO t (… lists t's columns; FROM f(… is a function's arguments.
      if (crossed) return { ctx: { type: "column", prefix, quote }, refs, from };
      // Right after the word (or a comma in its list) a table goes; after a table's name,
      // the next clause.
      const direct = k === i || (prev?.t === "p" && prev.v === ",");
      return { ctx: { type: direct ? "table" : "keyword", prefix, quote }, refs, from };
    }
    if (w === "values") return { ctx: { type: "any", prefix, quote }, refs, from };
    if (COLUMN_WORDS.has(w)) return { ctx: { type: "column", prefix, quote }, refs, from };
  }
  return { ctx: { type: "any", prefix, quote }, refs, from };
}

/* ---- The schema ---- */

/** Completion data from [schema, table, column] triples. */
export function buildSchema(triples) {
  const tables = [];
  const byKey = new Map();
  for (const [schema, name, column] of triples) {
    const key = low(schema) + "\u0000" + low(name);
    let t = byKey.get(key);
    if (!t) {
      t = { schema: schema || "", name, columns: [] };
      byKey.set(key, t);
      tables.push(t);
    }
    t.columns.push(column);
  }
  const schemas = [...new Set(tables.map((t) => t.schema).filter(Boolean))];
  return { tables, schemas };
}

const EMPTY = { tables: [], schemas: [] };

function findTables(schema, name, inSchema = null) {
  const n = low(name);
  const found = (schema || EMPTY).tables.filter((t) => low(t.name) === n && (inSchema === null || low(t.schema) === low(inSchema)));
  // Several schemas with the same table: the default schema's comes first.
  return found.sort((a, b) => DEFAULT_SCHEMAS.has(low(b.schema)) - DEFAULT_SCHEMAS.has(low(a.schema)));
}

/** How name parts map to { db, schema, name } for an engine. `""` parts are gaps (db..t). */
function locate(parts, kind) {
  const p = parts.slice(-3);
  if (p.length === 3) return { db: p[0], schema: p[1] || null, name: p[2] };
  if (p.length === 2) return kind === "mysql" ? { db: p[0], schema: null, name: p[1] } : kind === "sqlite" ? { db: "", schema: null, name: p[1] } : { db: "", schema: p[0] || null, name: p[1] };
  return { db: "", schema: null, name: p[0] };
}

const sameDb = (db, env) => !db || low(db) === low(env.database);
const knownDb = (name, env) => (env.databases || []).find((d) => low(d) === low(name));
const crossDb = (env) => env.kind === "mssql" || env.kind === "mysql";

/** The schema a database name refers to: the current one, or another one already loaded. */
function schemaOf(db, env) {
  if (sameDb(db, env)) return env.schema || EMPTY;
  return env.others?.[low(db)] || null;
}

function resolveRef(ref, env) {
  const loc = locate(ref.parts, env.kind);
  const schema = schemaOf(loc.db, env);
  return schema ? findTables(schema, loc.name, loc.schema)[0] || null : null;
}

/**
 * Other databases on the server whose tables this completion needs (to be loaded, then
 * passed to `suggest` as env.others[lowercase name]).
 */
export function databasesNeeded(an, env) {
  if (!crossDb(env)) return [];
  const need = new Set();
  const want = (name) => {
    const db = name && knownDb(name, env);
    if (db && !sameDb(db, env) && !env.others?.[low(db)]) need.add(db);
  };
  for (const r of an.refs) want(locate(r.parts, env.kind).db);
  if (an.ctx.type === "path") {
    const p = an.ctx.parts;
    // The first part may be a database (db. / db.. / db.schema. / db.schema.table.).
    if (!(p.length === 1 && isRefName(p[0], an.refs)) && !(env.schema || EMPTY).schemas.some((s) => low(s) === low(p[0])) && !findTables(env.schema, p[0]).length) want(p[0]);
  }
  return [...need];
}

const isRefName = (name, refs) => refs.some((r) => low(r.alias || r.parts[r.parts.length - 1]) === low(name));

/* ---- Suggestions ---- */

/**
 * The list for a place in the text.
 * env: { kind, database, schema, databases: [names], others: { dbLower: schema },
 *        routines: [{ schema, name, kind }], keywords: [..] (to replace the engine's own) }
 * @returns [{ text, label, kind: "column" | "table" | "schema" | "database" | "alias" | "routine" | "keyword" | "function" | "type", detail, call? }]
 *   `call` on a function: it takes brackets.
 */
export function suggest(an, env) {
  const { ctx, refs } = an;
  const kind = env.kind;
  const lang = dialect(kind);
  const reserved = RESERVED;
  // Plain names go in bare; odd ones and reserved words are quoted.
  const q = (name) => (reserved.has(low(name)) ? quoteIdent(kind, name) : ident(kind, name));
  const col = (c, detail, qualifier = "") => ({ text: (qualifier ? q(qualifier) + "." : "") + q(c), label: c, kind: "column", detail });
  const tbl = (t, withSchema) => ({ text: withSchema && t.schema && !DEFAULT_SCHEMAS.has(low(t.schema)) ? `${q(t.schema)}.${q(t.name)}` : q(t.name), label: t.name, kind: "table", detail: DEFAULT_SCHEMAS.has(low(t.schema)) ? "" : t.schema });
  const byName = (a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  const tablesOf = (schema, inSchema = null) => (schema || EMPTY).tables.filter((t) => inSchema === null || low(t.schema) === low(inSchema)).map((t) => tbl(t, inSchema === null)).sort(byName);
  const columnsOf = (t, detail) => t.columns.map((c) => col(c, detail));
  const databases = () => (crossDb(env) ? (env.databases || []).filter((d) => !sameDb(d, env)).map((d) => ({ text: q(d), label: d, kind: "database", detail: "database" })) : []);
  const upper = ctx.prefix ? ctx.prefix === ctx.prefix.toUpperCase() : true;
  const cased = (w) => (upper ? w.toUpperCase() : w.toLowerCase());
  // Single keywords, then the phrases they usually come in ("GROUP BY", "LEFT JOIN").
  const keywords = () =>
    (env.keywords || lang.keywords)
      .map((w) => ({ text: cased(w), label: cased(w), kind: "keyword", detail: "" }))
      .sort(byName)
      .concat(env.keywords ? [] : lang.phrases.map((ph) => ({ text: cased(ph), label: cased(ph), kind: "keyword", detail: "" })));
  const functions = () => lang.functions.map((f) => ({ text: cased(f.name), label: cased(f.name), kind: "function", detail: f.call ? `(${f.args})` : "", call: f.call }));
  const types = () => lang.types.map((t) => ({ text: cased(t), label: cased(t), kind: "type", detail: "type" }));
  const routines = (only = null) =>
    (env.routines || [])
      .filter((r) => !only || r.kind === only)
      .map((r) => ({ text: r.schema && !DEFAULT_SCHEMAS.has(low(r.schema)) ? `${q(r.schema)}.${q(r.name)}` : q(r.name), label: r.name, kind: "routine", detail: r.kind }))
      .sort(byName);

  let groups = [];
  if (ctx.type === "none") return [];
  if (ctx.type === "path") {
    const p = ctx.parts;
    if (p.length === 1) {
      const name = p[0];
      const ref = refs.find((r) => low(r.alias || r.parts[r.parts.length - 1]) === low(name));
      const viaRef = ref && resolveRef(ref, env);
      const direct = findTables(env.schema, name)[0];
      const inSchema = tablesOf(env.schema, name);
      const other = !sameDb(name, env) && knownDb(name, env) ? env.others?.[low(name)] : null;
      if (viaRef) groups = [columnsOf(viaRef, "")];
      else if (direct && !ref) groups = [columnsOf(direct, "")];
      else if (inSchema.length) groups = [inSchema];
      else if (other && crossDb(env)) groups = kind === "mysql" ? [tablesOf(other)] : [other.schemas.map((s) => ({ text: q(s), label: s, kind: "schema", detail: "schema" })), tablesOf(other).map((t) => ({ ...t, text: t.detail ? t.text : "." + t.text }))];
      else if (sameDb(name, env) && name) groups = kind === "mysql" ? [tablesOf(env.schema)] : [(env.schema || EMPTY).schemas.map((s) => ({ text: q(s), label: s, kind: "schema", detail: "schema" }))];
    } else {
      // The part before the last dot is a table (columns wanted) or a schema / database (tables wanted).
      const asTable = resolveRef({ parts: p }, env);
      if (asTable && p[p.length - 1]) groups = [columnsOf(asTable, "")];
      else if (kind === "mysql") groups = [];
      else {
        const [db, schema] = p.slice(-2);
        const s = schemaOf(db, env);
        // `db..` means the default schema; `db.schema.` that schema.
        const found = !s ? [] : schema ? tablesOf(s, schema) : tablesOf(s).filter((t) => !t.detail);
        groups = [found.map((t) => ({ ...t, text: t.text.split(".").pop() }))];
      }
    }
  } else if (ctx.type === "column") {
    const resolved = refs.map((r) => ({ r, t: resolveRef(r, env) })).filter((x) => x.t);
    const seen = new Map();
    for (const { t } of resolved) for (const c of new Set(t.columns.map(low))) seen.set(c, (seen.get(c) || 0) + 1);
    const cols = [];
    const done = new Set();
    for (const { r, t } of resolved) {
      const label = r.alias || t.name;
      if (done.has(low(label) + "\u0000" + low(t.name))) continue;
      done.add(low(label) + "\u0000" + low(t.name));
      // A name that two of the tables have is written with its table in front.
      for (const c of t.columns) cols.push(col(c, label, resolved.length > 1 && seen.get(low(c)) > 1 ? label : ""));
    }
    const aliases = refs.map((r) => ({ text: q(r.alias || r.parts[r.parts.length - 1]), label: r.alias || r.parts[r.parts.length - 1], kind: "alias", detail: r.alias ? r.parts.join(".") : "table" }));
    const uniq = aliases.filter((a, n) => aliases.findIndex((b) => low(b.label) === low(a.label)) === n);
    groups = [cols, uniq];
    if (ctx.prefix) {
      groups.push(functions(), routines("function"), keywords(), types());
      // No table in the statement yet (SELECT before its FROM): any table's columns.
      if (!resolved.length && ctx.prefix.length >= 2) {
        const names = new Set();
        const any = [];
        for (const t of (env.schema || EMPTY).tables) for (const c of t.columns) if (!names.has(low(c))) { names.add(low(c)); any.push(col(c, t.name)); }
        groups.splice(1, 0, any);
      }
      groups.push(tablesOf(env.schema));
    }
  } else if (ctx.type === "table") {
    groups = [tablesOf(env.schema), (env.schema || EMPTY).schemas.filter((s) => !DEFAULT_SCHEMAS.has(low(s))).map((s) => ({ text: q(s), label: s, kind: "schema", detail: "schema" })), databases()];
  } else if (ctx.type === "database") {
    groups = [(env.databases || []).map((d) => ({ text: q(d), label: d, kind: "database", detail: "database" }))];
  } else if (ctx.type === "keyword") {
    groups = ctx.prefix ? [keywords()] : [];
  } else if (ctx.type === "type") {
    groups = [types()];
  } else if (ctx.type === "sysvar") {
    groups = [functions().filter((f) => f.label.startsWith("@@"))];
  } else if (ctx.type === "routine") {
    // EXEC …: the database's procedures (and, with something typed, the system ones in phrases).
    groups = [routines("procedure"), routines("function")];
  } else {
    groups = ctx.prefix ? [keywords(), functions(), types(), tablesOf(env.schema)] : [];
  }

  // Names that start with what was typed come first, then names that contain it.
  const p = low(ctx.prefix);
  const starts = [], contains = [];
  const taken = new Set();
  for (const g of groups) {
    for (const item of g) {
      const key = item.kind + "\u0000" + low(item.text);
      if (taken.has(key)) continue;
      const l = low(item.label);
      if (!p || l.startsWith(p)) { starts.push(item); taken.add(key); }
      else if (p.length >= 2 && FROM_SCHEMA.has(item.kind) && l.includes(p)) { contains.push(item); taken.add(key); }
    }
  }
  const list = starts.concat(contains).slice(0, MAX_ITEMS);
  // Nothing to offer when the only match is exactly what is already typed.
  if (list.length === 1 && list[0].text === ctx.prefix) return [];
  if (ctx.quote) return list.map((item) => ({ ...item, text: item.kind === "column" || item.kind === "table" || item.kind === "schema" || item.kind === "database" ? quoteIdent(kind, item.label) : item.text }));
  return list;
}
