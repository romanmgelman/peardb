// Thin wrapper around Tauri's invoke() plus small shared helpers.
const T = globalThis.window?.__TAURI__; // (absent when the pure helpers run under `node --test`)

export const call = (cmd, args = {}) => T.core.invoke(cmd, args);

export const api = {
  appInfo: () => call("app_info"),
  // Saved connections
  connections: () => call("list_connections"),
  saveConnection: (config, password = null) => call("save_connection", { config, password }),
  deleteConnection: (id) => call("delete_connection", { id }),
  reorderConnections: (order) => call("reorder_connections", { order }),
  testConnection: (config, password = null) => call("test_connection", { config, password }),
  disconnect: (connection) => call("disconnect", { connection }),
  hasPassword: (id) => call("has_password", { id }),
  odbcSources: () => call("odbc_sources"),
  pickDatabaseFile: (create = false) => call("pick_database_file", { create }),
  // Running scripts (a session is one editor tab's database connection)
  modify: (session, connection, database, statements, expectOne = true) => call("modify", { session, connection, database: database || null, statements, expectOne }),
  execute: (session, connection, database, sql, maxRows, timeoutSecs = 0) => call("execute", { session, connection, database: database || null, sql, maxRows, timeoutSecs }),
  cancel: (session, force = false) => call("cancel", { session, force }),
  progress: (session) => call("query_progress", { session }),
  closeSession: (session) => call("close_session", { session }).catch(() => {}),
  // Schema
  databases: (connection) => call("list_databases", { connection }),
  objects: (connection, database) => call("list_objects", { connection, database: database || null }),
  columns: (connection, database, schema, name) => call("list_columns", { connection, database: database || null, schema, name }),
  completion: (connection, database, other = null) => call("completion", { connection, database: database || null, other }),
  ddl: (connection, database, schema, name, kind) => call("object_ddl", { connection, database: database || null, schema, name, kind }),
  // Updates
  updateStatus: () => call("update_status"),
  checkForUpdate: () => call("check_for_update"),
  restartToUpdate: () => call("restart_to_update"),
  openReleasePage: (url) => call("open_release_page", { url }),
  // Files
  openScript: () => call("open_script"),
  saveText: (path, name, content) => call("save_text", { path: path || null, name, content }),
  exportXlsx: (name, columns, numeric, rows) => call("export_xlsx", { name, columns, numeric, rows }),
};

export const appWindow = () => T.window.getCurrentWindow();

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem("pd." + key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("pd." + key, JSON.stringify(value));
    } catch {}
  },
};

export function errText(e) {
  return typeof e === "string" ? e : e?.message || String(e);
}

/** "1,234" */
export const num = (n) => Number(n).toLocaleString();

/** "45 ms", "1.23 s", "2 min 05 s" */
export function duration(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** Copy text to the clipboard (falls back to the old command where the API is refused). */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    return ok;
  }
}

/* ---- Engines ---- */
export const ENGINES = {
  // (The modes are CodeMirror's SQL dialects with Pear DB's vocabulary: see editor.js.)
  mssql: { name: "SQL Server", short: "SQL Server", color: "#c8372d", mark: "S", port: 1433, mode: "text/x-pear-mssql" },
  postgres: { name: "PostgreSQL", short: "PostgreSQL", color: "#336791", mark: "P", port: 5432, mode: "text/x-pear-postgres" },
  mysql: { name: "MySQL / MariaDB", short: "MySQL", color: "#e48e00", mark: "M", port: 3306, mode: "text/x-pear-mysql" },
  sqlite: { name: "SQLite", short: "SQLite", color: "#0f80cc", mark: "L", port: 0, mode: "text/x-pear-sqlite" },
  odbc: { name: "ODBC", short: "ODBC", color: "#6e6e73", mark: "O", port: 0, mode: "text/x-pear-odbc" },
};

/** Quote an identifier the way the engine expects. */
export function quoteIdent(kind, s) {
  if (kind === "mssql") return `[${String(s).replace(/]/g, "]]")}]`;
  if (kind === "mysql") return "`" + String(s).replace(/`/g, "``") + "`";
  return `"${String(s).replace(/"/g, '""')}"`;
}

/** Plain names stay bare; anything else is quoted. */
export function ident(kind, s) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : quoteIdent(kind, s);
}

export function qualified(kind, schema, name) {
  return schema ? `${ident(kind, schema)}.${ident(kind, name)}` : ident(kind, name);
}

/** A value as a SQL literal (for "Copy as INSERT"). */
export function sqlLiteral(v, numeric) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  const s = String(v);
  if (numeric && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return s;
  if (/^0x[0-9A-Fa-f]*$/.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}
