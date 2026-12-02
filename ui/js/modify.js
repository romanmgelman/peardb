// Editing data from the results grid: working out which table a query reads, whether its
// rows can be told apart (primary key), and writing the SQL for each change.
// Pure functions, no DOM: see tests/modify.test.mjs.
import { quoteIdent } from "./api.js";

const STOP_WORDS = new Set(["where", "order", "limit", "offset", "fetch", "for", "with", "option", "window"]);
const DEFAULT_SCHEMAS = ["", "dbo", "public", "main"];
export const isDefaultSchema = (s) => DEFAULT_SCHEMAS.includes(s);

/**
 * The query with everything that could hide a keyword blanked out, same length as the
 * original: strings, comments and bracketed parts become spaces, quoted names become "q".
 */
function mask(sql) {
  const out = sql.split("");
  const blank = (a, b, ch = " ") => { for (let k = a; k < b && k < out.length; k++) if (out[k] !== "\n") out[k] = ch; };
  let i = 0, depth = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    let end = -1, fill = " ";
    if (c === "-" && d === "-") end = sql.indexOf("\n", i) < 0 ? n : sql.indexOf("\n", i);
    else if (c === "/" && d === "*") end = sql.indexOf("*/", i + 2) < 0 ? n : sql.indexOf("*/", i + 2) + 2;
    else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === close) {
          if (sql[j + 1] === close) { j += 2; continue; }
          break;
        }
        j++;
      }
      end = Math.min(n, j + 1);
      fill = c === "'" ? " " : "q";
    }
    if (end >= 0) {
      blank(i, end, depth > 0 ? " " : fill);
      i = end;
      continue;
    }
    if (c === "(") depth++;
    if (depth > 0) out[i] = c === "\n" ? "\n" : " ";
    if (c === ")" && depth > 0) depth--;
    i++;
  }
  return out.join("");
}

/** Split `a.[b c]."d"` into its parts, unquoted. */
function nameParts(ref) {
  const parts = [];
  let i = 0;
  while (i < ref.length) {
    const c = ref[i];
    if (c === ".") { i++; continue; }
    if (c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1, s = "";
      while (j < ref.length) {
        if (ref[j] === close) {
          if (ref[j + 1] === close) { s += close; j += 2; continue; }
          break;
        }
        s += ref[j++];
      }
      parts.push(s);
      i = j + 1;
    } else {
      let j = i;
      while (j < ref.length && ref[j] !== ".") j++;
      parts.push(ref.slice(i, j));
      i = j;
    }
  }
  return parts;
}

/**
 * The one table a query selects from, as its name parts (`["dbo", "people"]`), or null
 * when the rows don't come straight from a single table: joins, unions, grouping, several
 * statements, a subquery in FROM, anything that isn't a plain SELECT.
 */
export function parseSingleTable(sql) {
  let m = mask(sql).toLowerCase();
  // One statement only: nothing but whitespace after a `;`, and no GO batches.
  const semi = m.indexOf(";");
  if (semi >= 0) {
    if (m.slice(semi + 1).replace(/;/g, "").trim()) return null;
    m = m.slice(0, semi);
  }
  if (/^\s*go\s*$/m.test(m)) return null;
  if (!/^\s*select\b/.test(m)) return null;
  if (/\b(join|union|intersect|except|group\s+by|having|into|apply|pivot|unpivot)\b/.test(m)) return null;
  const from = /\bfrom\b/.exec(m);
  if (!from) return null;
  const start = from.index + 4;
  if (sql.slice(start).trimStart().startsWith("(")) return null; // a subquery, not a table
  const t = /^\s*([\w$#q.]+)(?:\s+(?:as\s+)?([\wq]+))?\s*/.exec(m.slice(start));
  if (!t) return null;
  let after = m.slice(start + t[0].length);
  // What looked like an alias may be the next clause.
  if (t[2] && STOP_WORDS.has(t[2])) after = t[2] + " " + after;
  const next = /^\s*(\S+)/.exec(after);
  if (next && !STOP_WORDS.has(next[1].replace(/\W.*$/, ""))) return null; // a comma, another table…
  const lead = /^\s*/.exec(m.slice(start))[0].length;
  const parts = nameParts(sql.slice(start + lead, start + lead + t[1].length));
  return parts.length && parts.every((p) => p) ? parts : null;
}

/**
 * Turn name parts into { schema, name } for a connection, or null when they point outside
 * the database the tab is in (edits go through a session opened on that database).
 */
export function resolveTable(parts, kind, database) {
  const same = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
  let p = [...parts];
  if (kind === "mysql") {
    if (p.length === 2 && same(p[0], database)) p = [p[1]];
    return p.length === 1 ? { schema: "", name: p[0] } : null;
  }
  if (kind === "sqlite") {
    if (p.length === 2 && same(p[0], "main")) p = [p[1]];
    return p.length === 1 ? { schema: "", name: p[0] } : null;
  }
  if (p.length === 3 && same(p[0], database)) p = p.slice(1);
  if (p.length === 2) return { schema: p[0], name: p[1] };
  return p.length === 1 ? { schema: "", name: p[0] } : null;
}

const isBinaryType = (ty) => /binary|blob|bytea|image|rowversion|geometry|geography/i.test(ty);
const isComputed = (ty) => /^AS /.test(ty);
const isIdentity = (ty) => /\bIDENTITY\b/.test(ty);
export const isNumericType = (ty) => /int|serial|dec|num|float|real|double|money|bit\b|bool/i.test(ty) && !/interval|point/i.test(ty);
/** Text-like columns keep an empty entry as an empty string; the rest take it as NULL. */
const isTextType = (ty) => /char|text|string|clob|json|xml|enum|set\b/i.test(ty) || ty === "";

/**
 * How a result maps onto its table.
 * @param table { schema, name }
 * @param tableCols the table's columns: [{ name, ty, nullable, pk, default }]
 * @param resultCols the result's columns: [{ name }]
 * @returns { error } or { table, pk: [{name, idx}], cols: [per result column: {name, ty, editable, insertable, numeric, text, nullable} | null], tableCols }
 */
export function editPlan(table, tableCols, resultCols, kind) {
  if (!tableCols.length) return { error: `Couldn't find the table “${table.name}” to edit.` };
  const byName = new Map(tableCols.map((c) => [c.name.toLowerCase(), c]));
  const used = new Set();
  const cols = resultCols.map((rc) => {
    const tc = byName.get((rc.name || "").toLowerCase());
    if (!tc || used.has(tc.name)) return null; // an expression, an alias, or a repeat
    used.add(tc.name);
    // SQL Server's `timestamp` is a row version, not a time: the server writes it.
    const serverOnly = isComputed(tc.ty) || (kind === "mssql" && /^(timestamp|rowversion)$/i.test(tc.ty));
    const binary = isBinaryType(tc.ty);
    return {
      name: tc.name,
      ty: tc.ty,
      nullable: tc.nullable,
      numeric: isNumericType(tc.ty),
      text: isTextType(tc.ty),
      editable: !serverOnly && !binary && !isIdentity(tc.ty),
      insertable: !serverOnly && !binary,
    };
  });
  const keys = tableCols.filter((c) => c.pk);
  if (!keys.length) return { error: `“${table.name}” has no primary key, so its rows can't be told apart for editing.` };
  const pk = keys.map((k) => ({ name: k.name, idx: cols.findIndex((c) => c?.name === k.name) }));
  const missing = pk.filter((k) => k.idx < 0).map((k) => k.name);
  if (missing.length) return { error: `Include the key column${missing.length > 1 ? "s" : ""} ${missing.join(", ")} in the query to modify its rows.` };
  return { table, pk, cols, tableCols, kind };
}

/* ---- SQL ---- */

/** A value as a literal for a column of the given type. */
export function literal(kind, value, ty = "") {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  const s = String(value);
  if (isNumericType(ty) && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return s;
  if (isBinaryType(ty) && /^0x([0-9A-Fa-f]{2})*$/.test(s)) return kind === "sqlite" ? `X'${s.slice(2)}'` : kind === "postgres" ? `'\\x${s.slice(2)}'` : s;
  const q = `'${s.replace(/'/g, "''")}'`;
  if (kind === "mysql") return q.replace(/\\/g, "\\\\");
  return kind === "mssql" ? "N" + q : q;
}

export function tableRef(plan) {
  const { schema, name } = plan.table;
  return schema ? `${quoteIdent(plan.kind, schema)}.${quoteIdent(plan.kind, name)}` : quoteIdent(plan.kind, name);
}

const typeOf = (plan, name) => plan.tableCols.find((c) => c.name === name)?.ty || "";

/** `key = value AND …` from { column: value }. */
export function whereKey(plan, key) {
  return plan.pk.map((k) => `${quoteIdent(plan.kind, k.name)} = ${literal(plan.kind, key[k.name], typeOf(plan, k.name))}`).join(" AND ");
}

/** The key of a result row: { column: value }. */
export function keyOf(plan, row) {
  return Object.fromEntries(plan.pk.map((k) => [k.name, row[k.idx]]));
}

/** The result's table-backed columns, in result order (what gets read back after a write). */
export function resultColumns(plan) {
  return plan.cols.map((c, idx) => (c ? { name: c.name, idx } : null)).filter(Boolean);
}

export function selectRowSql(plan, key, all = false) {
  const list = all ? "*" : resultColumns(plan).map((c) => quoteIdent(plan.kind, c.name)).join(", ");
  return `SELECT ${list} FROM ${tableRef(plan)} WHERE ${whereKey(plan, key)}`;
}

export function updateSql(plan, key, column, value) {
  return `UPDATE ${tableRef(plan)} SET ${quoteIdent(plan.kind, column)} = ${literal(plan.kind, value, typeOf(plan, column))} WHERE ${whereKey(plan, key)}`;
}

/** One UPDATE for several columns of a row: values = { column: value }. */
export function updateRowSql(plan, key, values) {
  const set = Object.keys(values).map((name) => `${quoteIdent(plan.kind, name)} = ${literal(plan.kind, values[name], typeOf(plan, name))}`);
  return `UPDATE ${tableRef(plan)} SET ${set.join(", ")} WHERE ${whereKey(plan, key)}`;
}

export function deleteSql(plan, key) {
  return `DELETE FROM ${tableRef(plan)} WHERE ${whereKey(plan, key)}`;
}

/**
 * Statements that insert a row from { column: value } and read it back (so defaults and
 * generated keys show). `readBack` says whether the last statement returns the new row.
 */
export function insertSql(plan, values) {
  const kind = plan.kind;
  const names = Object.keys(values);
  const cols = names.map((n) => quoteIdent(kind, n)).join(", ");
  const vals = names.map((n) => literal(kind, values[n], typeOf(plan, n))).join(", ");
  let insert = names.length ? `INSERT INTO ${tableRef(plan)} (${cols}) VALUES (${vals})` : kind === "mysql" ? `INSERT INTO ${tableRef(plan)} () VALUES ()` : `INSERT INTO ${tableRef(plan)} DEFAULT VALUES`;
  const list = resultColumns(plan).map((c) => quoteIdent(kind, c.name)).join(", ");
  if (kind === "postgres" || kind === "sqlite") return { statements: [`${insert} RETURNING ${list}`], readBack: true };
  // Elsewhere the new row is looked up by its key: as typed, or the one the server generated.
  const given = plan.pk.every((k) => values[k.name] !== undefined && values[k.name] !== null);
  if (given) return { statements: [insert, selectRowSql(plan, Object.fromEntries(plan.pk.map((k) => [k.name, values[k.name]])))], readBack: true };
  if (plan.pk.length === 1 && (kind === "mssql" || kind === "mysql")) {
    const key = quoteIdent(kind, plan.pk[0].name);
    const read = `SELECT ${list} FROM ${tableRef(plan)} WHERE ${key} = ${kind === "mssql" ? "SCOPE_IDENTITY()" : "LAST_INSERT_ID()"}`;
    // SQL Server's SCOPE_IDENTITY() only lasts for the batch, so both go together there.
    return kind === "mssql" ? { statements: [`${insert};\n${read}`], readBack: true } : { statements: [insert, read], readBack: true };
  }
  return { statements: [insert], readBack: false };
}

/**
 * Statements that put a deleted row back, from its full contents { column: value }
 * (server-written columns left out; SQL Server's identity columns need permission first).
 */
export function reinsertSql(plan, full) {
  const kind = plan.kind;
  const names = Object.keys(full).filter((n) => {
    const ty = typeOf(plan, n);
    return !isComputed(ty) && !(kind === "mssql" && /^(timestamp|rowversion)$/i.test(ty));
  });
  const insert = `INSERT INTO ${tableRef(plan)} (${names.map((n) => quoteIdent(kind, n)).join(", ")}) VALUES (${names.map((n) => literal(kind, full[n], typeOf(plan, n))).join(", ")})`;
  if (kind === "mssql" && plan.tableCols.some((c) => isIdentity(c.ty))) return [`SET IDENTITY_INSERT ${tableRef(plan)} ON`, insert, `SET IDENTITY_INSERT ${tableRef(plan)} OFF`];
  return [insert];
}

/** What typing `text` into a cell means for its column: empty is NULL except in text columns. */
export function parseInput(text, col) {
  if (text === "" && !col.text) return null;
  return text;
}

/* ---- Paste ---- */

/**
 * Clipboard text as rows of cells: tabs between cells, line breaks between rows, and the
 * quoting spreadsheets use for a cell holding a tab, a line break or a quote ("a ""b""").
 * The line break that ends the last row is not a row.
 */
export function parseClipboard(text) {
  const rows = [];
  let row = [], cell = "", i = 0;
  const n = text.length;
  const endRow = () => { row.push(cell); rows.push(row); row = []; cell = ""; };
  while (i < n) {
    const ch = text[i];
    if (ch === '"' && cell === "") {
      // A quoted cell, if the quote closes right before a separator. Otherwise it's just text.
      let j = i + 1, s = "", closed = false;
      while (j < n) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') { s += '"'; j += 2; continue; }
          closed = true;
          j++;
          break;
        }
        s += text[j++];
      }
      if (closed && (j >= n || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) {
        cell = s;
        i = j;
        if (i >= n) { endRow(); return rows; }
        continue;
      }
    }
    if (ch === "\t") { row.push(cell); cell = ""; i++; }
    else if (ch === "\n" || ch === "\r") {
      endRow();
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else { cell += ch; i++; }
  }
  if (cell !== "" || row.length) endRow();
  return rows;
}

/**
 * Where a pasted block lands, the way spreadsheets do it: one value fills the whole
 * selection; a block goes in from the selection's top-left cell, repeated when the
 * selection is a whole number of blocks. What falls past the last row or column is left out.
 * @param block rows of strings (from parseClipboard)
 * @param range the selection { r1, r2, c1, c2 }
 * @returns { cells: [{ r, c, text }], clippedRows, clippedCols }
 */
export function pasteTargets(block, range, rowCount, colCount) {
  const bh = block.length, bw = Math.max(0, ...block.map((r) => r.length));
  if (!bh || !bw) return { cells: [], clippedRows: 0, clippedCols: 0 };
  const sh = range.r2 - range.r1 + 1, sw = range.c2 - range.c1 + 1;
  const h = sh % bh === 0 ? sh : bh, w = sw % bw === 0 ? sw : bw;
  const rows = Math.min(h, rowCount - range.r1), cols = Math.min(w, colCount - range.c1);
  const cells = [];
  for (let i = 0; i < rows; i++) {
    const src = block[i % bh];
    for (let j = 0; j < cols; j++) cells.push({ r: range.r1 + i, c: range.c1 + j, text: src[j % bw] ?? "" });
  }
  return { cells, clippedRows: Math.max(0, h - rows), clippedCols: Math.max(0, w - cols) };
}

/** What a pasted cell means for its column: as typed, except that NULL (what copying writes for one) is NULL where the column allows it. */
export function parsePasted(text, col) {
  if (text === "NULL" && col.nullable !== false) return null;
  return parseInput(text, col);
}
