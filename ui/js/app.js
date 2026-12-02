// Pear DB: connections sidebar, object list, query tabs, results.
import { api, appWindow, esc, store, errText, num, duration, copyText, ENGINES, qualified, ident } from "./api.js";
import { icon, KIND_ICON } from "./icons.js";
import { showMenu, closeMenu, toast, dialog } from "./ui.js";
import { Grid } from "./grid.js";
import { createEditor, makeDoc, setDocKind, runText, currentStatement, markError, clearError, gotoLine, insertText } from "./editor.js";
import { buildSchema } from "./complete.js";
import { connectionFlow, connectionDialog } from "./connect.js";
import { parseSingleTable, resolveTable, editPlan, isDefaultSchema, keyOf, resultColumns, selectRowSql, updateRowSql, deleteSql, insertSql, parseInput, parseClipboard, pasteTargets, parsePasted } from "./modify.js";

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
const state = {
  info: { os: "windows", odbc: true, version: "" },
  conns: [],
  tree: {}, // connection id -> { open, loading, error, dbs }
  browse: { conn: null, db: null }, // what the object list shows: the active tab's connection and database
  objects: {}, // "conn\0db" -> { loading, error, list, cols: { key -> [..] | "loading" | { error } }, open: Set }
  objSel: null, // the object in the list that the keys act on (its key), when the current row is an object
  objPicks: new Set(), // selected rows in the list: object keys and column keys (see colKey)
  objCur: null, // the row the selection last moved to
  objAnchor: null, // where a Shift selection starts
  tabs: [],
  active: null,
  hints: {}, // "conn\0db" -> completion tables (or "loading")
};

const DEFAULTS = {
  theme: "system",

  listWidth: 300,
  editorFrac: 0.42,
  fontSize: 13,
  wrapLines: false,
  autoSuggest: true,
  maxRows: 50000, // 0 = no limit
  queryTimeout: 300, // seconds; 0 = never
  copyHeaders: false,
  confirmClose: true,
  showDefaultSchema: false, // "dbo." / "public." in front of object names
  autoUpdate: true, // look for new versions on GitHub (and download them, verified) once a day
  collapsedGroups: {},
  connColors: {},
};
const settings = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, store.get(k, v)]));
const saveSetting = (k, v) => { settings[k] = v; store.set(k, v); };

let cm = null; // the editor
let grid = null; // the results grid on screen
let MOD = "Ctrl+";

const connById = (id) => state.conns.find((c) => c.id === id);
const kindOf = (id) => connById(id)?.kind || "odbc";
const okey = (conn, db) => `${conn}\u0000${db || ""}`;
const activeTab = () => state.tabs.find((t) => t.id === state.active);

const CONN_COLORS = ["#0a84ff", "#ff9f0a", "#30d158", "#bf5af2", "#ff375f", "#64d2ff", "#ffd60a", "#ac8e68"];
/** Each connection keeps its color for good: new ones get the first unused one. */
function connColor(id) {
  const map = settings.connColors;
  if (map[id] === undefined) {
    const used = new Set(state.conns.map((c) => map[c.id]).filter((x) => x !== undefined));
    let i = 0;
    while (used.has(i)) i++;
    saveSetting("connColors", { ...map, [id]: i });
  }
  return CONN_COLORS[settings.connColors[id] % CONN_COLORS.length];
}

/* ------------------------------------------------------------------ */
/* Theme & chrome                                                      */
/* ------------------------------------------------------------------ */
const systemDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const darkActive = () => settings.theme === "dark" || (settings.theme === "system" && systemDark());

function applySettings() {
  const root = document.documentElement;
  if (settings.theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", settings.theme);

  root.style.setProperty("--list-w", settings.listWidth + "px");
  root.style.setProperty("--editor-frac", settings.editorFrac);
  root.style.setProperty("--editor-font", settings.fontSize + "px");
  root.classList.toggle("is-dark", darkActive());
  const tb = $("btn-theme");
  const dark = darkActive();
  tb.setAttribute("aria-checked", String(dark));
  tb.classList.toggle("on", dark);
  tb.title = `${dark ? "Dark" : "Light"} mode${settings.theme === "system" ? " (automatic)" : ""}. Click to switch.`;
  if (cm) {
    cm.setOption("lineWrapping", settings.wrapLines);
    cm.refresh();
  }
  const auto = document.querySelector('.settings [name="themeAuto"]');
  if (auto) {
    auto.checked = settings.theme === "system";
    const dk = document.querySelector('.settings [name="themeDark"]');
    dk.checked = dark;
    dk.disabled = settings.theme === "system";
    dk.closest(".toggle-row").classList.toggle("disabled", dk.disabled);
  }
}

/** Native title bar + window background follow the look. Done after the crossfade. */
function syncNativeTheme() {
  try { appWindow().setTheme(settings.theme === "system" ? null : settings.theme); } catch {}
  const bg = darkActive() ? "#0f0f11" : "#ffffff";
  try { appWindow().setBackgroundColor(bg).catch(() => {}); } catch {}
  try { window.__TAURI__.webview.getCurrentWebview().setBackgroundColor(bg).catch(() => {}); } catch {}
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (settings.theme !== "system") return;
  themeTransition();
});

let themeTimer = null, themeAnimTimer = null;
/** Record the choice now; start the visual switch after `delay` so a slider can finish sliding. */
function setTheme(t, delay = 0) {
  saveSetting("theme", t);
  clearTimeout(themeTimer);
  themeTimer = setTimeout(themeTransition, delay);
}
function themeTransition() {
  const root = document.documentElement;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduce) root.classList.add("theme-anim");
  applySettings();
  clearTimeout(themeAnimTimer);
  themeAnimTimer = setTimeout(() => { root.classList.remove("theme-anim"); syncNativeTheme(); }, reduce ? 0 : 450);
}
function toggleDark() {
  const next = darkActive() ? "light" : "dark";
  const tb = $("btn-theme");
  tb.classList.toggle("on", next === "dark");
  tb.setAttribute("aria-checked", String(next === "dark"));
  setTheme(next, 240);
}

function fillStaticIcons() {
  $("btn-settings").innerHTML = icon("gear");
  $("btn-reconnect").innerHTML = icon("plug");
  $("brand-pear").innerHTML = icon("pearSolid");
  $("btn-theme").innerHTML = `<span class="ts-icon ts-sun">${icon("sunSmall")}</span><span class="ts-icon ts-moon">${icon("moon")}</span><span class="knob"></span>`;
  $("btn-refresh").innerHTML = icon("refresh");

  $("btn-new-tab").innerHTML = icon("plus");
  $("search-icon").innerHTML = icon("search");
  $("search-clear").innerHTML = icon("xmark");

  $("btn-history").innerHTML = icon("history");
  $("btn-open").innerHTML = icon("folder");
  $("btn-save").innerHTML = icon("save");
  $("btn-more").innerHTML = icon("more");
}

function setTitle() {
  const t = activeTab();
  try { appWindow().setTitle(t ? `${t.title} — Pear DB` : "Pear DB"); } catch {}
}

/* ------------------------------------------------------------------ */
/* Connections                                                         */
/* ------------------------------------------------------------------ */
/** A connection's databases, kept for the database picker and for completion. */
async function loadDatabases(id, force = false) {
  const t = (state.tree[id] ||= {});
  if (t.loading || (t.dbs && !force)) return;
  t.loading = true;
  try {
    t.dbs = await api.databases(id);
  } catch {
    t.dbs = null;
  } finally {
    t.loading = false;
  }
}

/** The database a tab's objects come from: its own, else the connection's ("" = the server's default). */
function browseDb(tab) {
  const c = connById(tab.connection);
  return tab.database || c?.database || (c?.kind === "sqlite" ? "main" : "");
}

/** The object list shows what the current query is connected to. */
function syncBrowse() {
  const tab = activeTab();
  const conn = tab && connById(tab.connection) ? tab.connection : null;
  const db = conn ? browseDb(tab) : null;
  if (state.browse.conn !== conn || state.browse.db !== db) {
    state.browse = { conn, db };
    state.objSel = state.objCur = state.objAnchor = null;
    state.objPicks = new Set();
    $("search").value = "";
    $("search-clear").hidden = true;
  }
  if (!conn) return renderObjects();
  loadObjects(conn, db);
  loadDatabases(conn);
}

/** Forget what was loaded through a connection's sessions. */
function forgetConnection(id) {
  delete state.tree[id];
  for (const k of Object.keys(state.objects)) if (k.startsWith(id + "\u0000")) delete state.objects[k];
  for (const k of Object.keys(state.hints)) if (k.startsWith(id + "\u0000")) delete state.hints[k];
}

async function removeConnection(c) {
  const ok = await dialog({ title: `Remove “${c.name}”?`, message: "The connection and its saved password are removed from this computer. Nothing changes on the server.", ok: "Remove", danger: true });
  if (!ok) return;
  try {
    await api.deleteConnection(c.id);
  } catch (e) {
    return toast(errText(e), { error: true });
  }
  forgetConnection(c.id);
  await reloadConnections();
  toast(`Connection “${c.name}” removed`);
}

async function editConnection(c) {
  const saved = await connectionDialog(state.info, c);
  if (!saved) return;
  forgetConnection(c.id); // its sessions were closed
  await reloadConnections();
  toast(`Connection “${saved.name}” saved`);
}

async function addConnection() {
  const saved = await connectionDialog(state.info);
  if (!saved) return;
  await reloadConnections();
  // Use it right away: in this query if it has no connection yet, else in a new one.
  const t = activeTab();
  if (t && !connById(t.connection)) setTabConnection(t, saved.id, null);
  else newTab({ connection: saved.id });
  toast(`Connection “${saved.name}” added`);
}

async function reloadConnections() {
  state.conns = await api.connections();
  if (!state.conns.length) return showWelcome();
  renderTabs();
  renderToolbar();
  syncBrowse();
}

/** Close a connection's sessions. The object list waits to be asked before it reconnects. */
async function disconnect(c) {
  await api.disconnect(c.id).catch(() => {});
  forgetConnection(c.id);
  const { conn, db } = state.browse;
  if (conn === c.id) state.objects[okey(conn, db)] = { disconnected: true, cols: {}, open: new Set() };
  state.tree[c.id] = { offline: true }; // until something connects again
  renderObjects();
  toast(`Disconnected from ${c.name}`);
}

/* ------------------------------------------------------------------ */
/* Object list                                                         */
/* ------------------------------------------------------------------ */
const GROUPS = [
  ["table", "Tables"],
  ["view", "Views"],
  ["procedure", "Procedures"],
  ["function", "Functions"],
];
const objKey = (o) => `${o.kind}\u0001${o.schema}\u0001${o.name}`;
/** A column's row in the list: its table's key, then its name. */
const colKey = (k, name) => `${k}\u0002${name}`;
const isColKey = (k) => !!k && k.includes("\u0002");

async function loadObjects(conn, db, force = false) {
  const key = okey(conn, db);
  const cur = state.objects[key];
  if (cur?.loading || ((cur?.list || cur?.disconnected) && !force)) return renderObjects();
  const entry = (state.objects[key] = { loading: true, cols: {}, open: new Set() });
  renderObjects();
  try {
    entry.list = await api.objects(conn, db);
    (state.tree[conn] ||= {}).offline = false;
  } catch (e) {
    entry.error = errText(e);
  }
  entry.loading = false;
  if (state.objects[key] === entry) renderObjects();
  refreshHints(force);
}

/** What the object list last showed: which database, and in which state. */
let shownObjects = { key: null, phase: null };

/** Play an element's entrance again. */
function easeIn(el) {
  el.classList.remove("pane-in");
  void el.offsetWidth; // restart the animation
  el.classList.add("pane-in");
}

/**
 * Draw the object list. Its name eases in when it turns to another database, and its
 * contents when they arrive, rather than snapping into place.
 */
function renderObjects() {
  drawObjects();
  const { conn, db } = state.browse;
  const key = conn ? okey(conn, db) : "";
  const entry = conn ? state.objects[key] : null;
  const phase = !conn ? "none" : !entry || entry.loading ? "loading" : entry.disconnected ? "disconnected" : entry.error ? "error" : "list";
  if (key !== shownObjects.key) easeIn($("list-title-block"));
  // (The spinner fades in by itself, late, so quick loads never show it.)
  if ((key !== shownObjects.key || phase !== shownObjects.phase) && phase !== "loading") easeIn($("list"));
  shownObjects = { key, phase };
}

function drawObjects() {
  const { conn, db } = state.browse;
  const c = connById(conn);
  const host = $("list");
  $("btn-refresh").hidden = !c;
  if (!c || db == null) {
    $("list-title").textContent = "Objects";
    $("list-subtitle").textContent = "";
    host.innerHTML = `<div class="list-empty"><div class="big">No Connection</div>Choose a connection for this query, above the editor, to see its tables, views and routines here.</div>`;
    return;
  }
  const entry = state.objects[okey(conn, db)];
  $("list-title").textContent = db || "Default Database";
  if (entry?.disconnected) {
    $("list-subtitle").textContent = c.name;
    host.innerHTML = `<div class="list-empty"><div class="big">Disconnected</div><p><a class="link" id="obj-retry">Connect</a></p></div>`;
    $("obj-retry").onclick = () => loadObjects(conn, db, true);
    return;
  }
  if (!entry || entry.loading) {
    $("list-subtitle").textContent = c.name;
    host.innerHTML = `<div class="center-spin"><span class="spinner"></span></div>`;
    return;
  }
  if (entry.error) {
    $("list-subtitle").textContent = c.name;
    host.innerHTML = `<div class="list-empty"><div class="big">Couldn't Load</div><div class="err-text">${esc(entry.error)}</div><p><a class="link" id="obj-retry">Try Again</a></p></div>`;
    $("obj-retry").onclick = () => loadObjects(conn, db, true);
    return;
  }
  const q = $("search").value.trim().toLowerCase();
  const list = q ? entry.list.filter((o) => (o.schema ? `${o.schema}.${o.name}` : o.name).toLowerCase().includes(q)) : entry.list;
  $("list-subtitle").textContent = `${c.name} · ${q ? `${num(list.length)} of ` : ""}${num(entry.list.length)} object${entry.list.length === 1 ? "" : "s"}`;
  let html = "";
  for (const [kind, label] of GROUPS) {
    const items = list.filter((o) => o.kind === kind);
    // Every kind the engine has gets its section, even when it is empty (a search only
    // shows the ones with matches). SQLite and ODBC have no routines to list.
    const hasKind = kind === "table" || kind === "view" || (c.kind !== "sqlite" && c.kind !== "odbc");
    if (!items.length && (q || !hasKind)) continue;
    const collapsed = !q && settings.collapsedGroups[kind];
    html += `<div class="group-head${collapsed ? " collapsed" : ""}" data-group="${kind}">${icon("chevronDown")}<span>${label}</span><span class="count">${num(items.length)}</span></div>`;
    // A collapsed section's rows are only built when it is opened (there can be thousands).
    html += fold("group-items", collapsed ? "" : groupRowsHtml(kind, items, entry), collapsed);
  }
  if (!html) html = `<div class="list-empty"><div class="big">${q ? "No Matches" : "Empty Database"}</div>${q ? "No object's name contains what you typed." : "There are no tables, views or routines here yet."}</div>`;
  const top = host.scrollTop;
  host.innerHTML = html;
  host.scrollTop = top;
}

/**
 * Something that eases open and shut (a section's rows, a table's columns): a grid row
 * going between its content's height and nothing, as Pear Mail's sidebar sections do.
 */
function fold(cls, inner, collapsed = false) {
  return `<div class="fold ${cls}${collapsed ? " collapsed" : ""}"><div class="fold-in">${inner}</div></div>`;
}

/** Ease a fold shut, then take it out of the page. */
function foldAway(el) {
  el.classList.add("collapsed", "leaving");
  const done = () => el.remove();
  el.addEventListener("transitionend", (e) => e.target === el && e.propertyName === "grid-template-rows" && done());
  setTimeout(done, 380);
}

/** The schema is only worth showing when it isn't the usual one ("dbo.", "public."), unless asked for. */
const showSchema = (s) => !!s && (settings.showDefaultSchema || !isDefaultSchema(s));

/** The rows of one section (Tables, Views…), with the column lists of the tables that are open. */
function groupRowsHtml(kind, items, entry) {
  let html = "";
  const shown = items.slice(0, 3000);
  const expandable = kind === "table" || kind === "view";
  for (const o of shown) {
    const k = objKey(o);
    const open = entry.open.has(k);
    html += `<div class="obj-row${state.objPicks.has(k) ? " selected" : ""}${open ? " open" : ""}" data-k="${esc(k)}" title="${esc(o.schema ? o.schema + "." + o.name : o.name)}"><span class="chev${expandable ? "" : " none"}">${icon("chevronRight")}</span>${icon(KIND_ICON[kind])}<span class="nm">${showSchema(o.schema) ? `<span class="sch">${esc(o.schema)}.</span>` : ""}${esc(o.name)}</span></div>`;
    if (open) html += columnsHtml(entry.cols[k], k);
  }
  if (items.length > shown.length) html += `<div class="list-more">Showing the first ${num(shown.length)}. Search to narrow the list.</div>`;
  return html;
}

/** A table's columns, in a fold under its row. */
function columnsHtml(cols, k, collapsed = false) {
  return fold("obj-cols-wrap", columnsInner(cols, k), collapsed);
}

function columnsInner(cols, k) {
  if (!cols || cols === "loading") return `<div class="obj-cols"><div class="col-row dim"><span class="spinner"></span></div></div>`;
  if (cols.error) return `<div class="obj-cols"><div class="col-row dim">${esc(cols.error)}</div></div>`;
  if (!cols.length) return `<div class="obj-cols"><div class="col-row dim">No columns</div></div>`;
  return `<div class="obj-cols">${cols
    .map((c) => `<div class="col-row${state.objPicks.has(colKey(k, c.name)) ? " selected" : ""}" data-k="${esc(colKey(k, c.name))}" data-col="${esc(c.name)}" title="${esc(c.name)} ${esc(c.ty)}${c.nullable ? "" : " NOT NULL"}${c.default ? " DEFAULT " + esc(c.default) : ""}"><span class="pk">${c.pk ? icon("key") : ""}</span><span class="cn${c.nullable ? "" : " req"}">${esc(c.name)}</span><span class="ct">${esc(c.ty)}</span></div>`)
    .join("")}</div>`;
}

function findObject(k) {
  const entry = state.objects[okey(state.browse.conn, state.browse.db)];
  return entry?.list?.find((o) => objKey(o) === k);
}

/** Open or close a table's column list, in place, so it eases rather than jumps. */
async function toggleColumns(k, open) {
  const { conn, db } = state.browse;
  const entry = state.objects[okey(conn, db)];
  const o = findObject(k);
  if (!entry || !o || (o.kind !== "table" && o.kind !== "view")) return;
  const want = open ?? !entry.open.has(k);
  const rowOf = () => [...$("list").querySelectorAll(".obj-row")].find((r) => r.dataset.k === k);
  // The fold under a row, if it has one (not one that is already on its way out).
  const foldOf = (row) => {
    const f = row?.nextElementSibling;
    return f?.classList.contains("obj-cols-wrap") && !f.classList.contains("leaving") ? f : null;
  };
  const row = rowOf();
  if (!want) {
    entry.open.delete(k);
    row?.classList.remove("open");
    const f = foldOf(row);
    if (f) foldAway(f);
    return;
  }
  entry.open.add(k);
  if (!row) return renderObjects(); // (not on screen: a filtered-out or collapsed section)
  row.classList.add("open");
  const loaded = Array.isArray(entry.cols[k]);
  if (!foldOf(row)) {
    row.insertAdjacentHTML("afterend", columnsHtml(loaded ? entry.cols[k] : "loading", k, true));
    const f = row.nextElementSibling;
    void f.offsetHeight; // start closed
    f.classList.remove("collapsed");
    f._openedAt = performance.now();
  }
  if (loaded || entry.cols[k] === "loading") return;
  entry.cols[k] = "loading";
  try {
    entry.cols[k] = await api.columns(conn, db, o.schema, o.name);
  } catch (e) {
    entry.cols[k] = { error: errText(e) };
  }
  // The columns arrived: they take the spinner's place, and the fold eases to their height.
  const f = foldOf(rowOf());
  if (!f || !entry.open.has(k)) return;
  // (If it is still easing open, that movement simply carries on with the new content.)
  const settled = performance.now() - (f._openedAt || 0) > 300;
  const from = f.offsetHeight;
  f.firstElementChild.innerHTML = columnsInner(entry.cols[k], k);
  const to = f.offsetHeight;
  if (settled && from !== to && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    f.style.overflow = "hidden";
    f.animate([{ height: from + "px" }, { height: to + "px" }], { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }).finished.finally(() => { f.style.overflow = ""; });
  }
}

/** `SELECT` of the first rows, in the engine's dialect. */
function selectTopSql(kind, o) {
  const name = qualified(kind, o.schema, o.name);
  if (kind === "mssql") return `SELECT TOP 100 *\nFROM ${name};`;
  if (kind === "odbc") return `SELECT *\nFROM ${name};`;
  return `SELECT *\nFROM ${name}\nLIMIT 100;`;
}

async function scriptDefinition(o) {
  const { conn, db } = state.browse;
  try {
    const ddl = await api.ddl(conn, db, o.schema, o.name, o.kind);
    newTab({ connection: conn, database: db, sql: ddl + "\n", title: o.name });
  } catch (e) {
    toast(errText(e), { error: true });
  }
}

async function scriptSelect(o) {
  const { conn, db } = state.browse;
  const kind = kindOf(conn);
  try {
    const cols = await api.columns(conn, db, o.schema, o.name);
    const list = cols.length ? cols.map((c) => "    " + ident(kind, c.name)).join(",\n") : "    *";
    newTab({ connection: conn, database: db, sql: `SELECT\n${list}\nFROM ${qualified(kind, o.schema, o.name)};\n`, title: o.name });
  } catch (e) {
    toast(errText(e), { error: true });
  }
}

function openObject(o) {
  const { conn, db } = state.browse;
  if (o.kind === "table" || o.kind === "view") newTab({ connection: conn, database: db, sql: selectTopSql(kindOf(conn), o) + "\n", title: o.name, run: true });
  else scriptDefinition(o);
}

/* ---- Selecting rows in the list (objects and columns), to copy their names ---- */

/** The rows that can be selected, top to bottom (not ones folded away). */
const listRows = () => [...$("list").querySelectorAll(".obj-row, .col-row[data-col]")].filter((r) => !r.closest(".fold.collapsed"));

function paintPicks() {
  for (const r of $("list").querySelectorAll(".obj-row, .col-row[data-col]")) r.classList.toggle("selected", state.objPicks.has(r.dataset.k));
}

function moveCurrent(k) {
  state.objCur = k;
  state.objSel = isColKey(k) ? null : k;
  paintPicks();
}

function pickOne(k) {
  state.objPicks = new Set([k]);
  state.objAnchor = k;
  moveCurrent(k);
}

function pickToggle(k) {
  if (!state.objPicks.delete(k)) state.objPicks.add(k);
  state.objAnchor = k;
  moveCurrent(k);
}

/** Select from where the selection started through this row. */
function pickRange(k) {
  const keys = listRows().map((r) => r.dataset.k);
  const b = keys.indexOf(k);
  let a = keys.indexOf(state.objAnchor);
  if (a < 0) { a = b; state.objAnchor = k; }
  state.objPicks = new Set(keys.slice(Math.min(a, b), Math.max(a, b) + 1));
  moveCurrent(k);
}

/** The selected rows' names as shown, top to bottom. */
function pickedNames() {
  return listRows()
    .filter((r) => state.objPicks.has(r.dataset.k))
    .map((r) => r.dataset.col ?? findObject(r.dataset.k)?.name)
    .filter((n) => n != null);
}

async function copyPickedNames() {
  const names = pickedNames();
  if (names.length && (await copyText(names.join("\n")))) toast(names.length === 1 ? "Copied" : `Copied ${num(names.length)} names`, { duration: 1400 });
}

/** "Copy N Names", when more than one row is selected. */
const copyPickedItem = () => (pickedNames().length > 1 ? [{ label: `Copy ${num(pickedNames().length)} Names`, kbd: `${MOD}C`, action: copyPickedNames }] : []);

function columnMenu(name, anchor) {
  showMenu(
    [
      { label: "Insert Name into Query", icon: "arrowRight", disabled: !activeTab(), action: () => insertText(cm, ident(kindOf(state.browse.conn), name)) },
      { label: "Copy Name", icon: "copy", kbd: pickedNames().length > 1 ? "" : `${MOD}C`, action: async () => { if (await copyText(name)) toast("Copied", { duration: 1400 }); } },
      ...copyPickedItem(),
    ],
    anchor
  );
}

function objectMenu(o, anchor) {
  const { conn, db } = state.browse;
  const kind = kindOf(conn);
  const name = qualified(kind, o.schema, o.name);
  const data = o.kind === "table" || o.kind === "view";
  showMenu(
    [
      ...(data
        ? [
            { label: kind === "mssql" ? "Select Top 100 Rows" : "Select First 100 Rows", icon: "rows", action: () => openObject(o) },
            { label: "Count Rows", icon: "info", action: () => newTab({ connection: conn, database: db, sql: `SELECT COUNT(*) AS row_count\nFROM ${name};\n`, title: o.name, run: true }) },
            { label: "Script as SELECT", icon: "code", action: () => scriptSelect(o) },
          ]
        : []),
      { label: "Script Definition", icon: "doc", action: () => scriptDefinition(o) },
      { sep: true },
      { label: "Insert Name into Query", icon: "arrowRight", disabled: !activeTab(), action: () => insertText(cm, name) },
      { label: "Copy Name", icon: "copy", action: () => copyText(name) },
      ...copyPickedItem(),
      { sep: true },
      { label: "Refresh List", icon: "refresh", action: () => loadObjects(conn, db, true) },
    ],
    anchor
  );
}

/** Read the shown database's tables, views and routines again. */
/** `announce`: say so when it's done (the user asked for it, rather than a reconnect). */
async function refreshObjects(announce = false) {
  const { conn, db } = state.browse;
  if (!conn || db == null) return;
  const key = okey(conn, db);
  if (state.objects[key]?.loading) return;
  await loadObjects(conn, db, true);
  // (A failure shows in the list itself.)
  if (announce && state.objects[key]?.list) toast("Object list refreshed");
}

function bindObjects() {
  const host = $("list");
  host.addEventListener("click", (e) => {
    const gh = e.target.closest(".group-head");
    if (gh) {
      const g = gh.dataset.group;
      const shut = !settings.collapsedGroups[g];
      saveSetting("collapsedGroups", { ...settings.collapsedGroups, [g]: shut });
      // (While searching every section is open whatever its setting says.)
      const f = gh.nextElementSibling;
      if ($("search").value.trim() || !f?.classList.contains("group-items")) return renderObjects();
      // Open or shut in place, so the rows ease instead of the list being redrawn.
      gh.classList.toggle("collapsed", shut);
      if (!shut) {
        const inner = f.firstElementChild;
        if (!inner.childElementCount) {
          const entry = state.objects[okey(state.browse.conn, state.browse.db)];
          if (entry?.list) inner.innerHTML = groupRowsHtml(g, entry.list.filter((o) => o.kind === g), entry);
        }
        void f.offsetHeight; // start closed
      }
      f.classList.toggle("collapsed", shut);
      return;
    }
    const row = e.target.closest(".obj-row, .col-row[data-col]");
    if (!row) return;
    if (e.target.closest(".chev")) return toggleColumns(row.dataset.k);
    // Shift: everything from where the selection started. Ctrl: this one as well, or no longer.
    if (e.shiftKey) pickRange(row.dataset.k);
    else if (e.ctrlKey || e.metaKey) pickToggle(row.dataset.k);
    else pickOne(row.dataset.k);
  });
  host.addEventListener("dblclick", (e) => {
    const col = e.target.closest(".col-row[data-col]");
    if (col && activeTab()) return insertText(cm, ident(kindOf(state.browse.conn), col.dataset.col));
    const row = e.target.closest(".obj-row");
    if (!row || e.target.closest(".chev")) return;
    const o = findObject(row.dataset.k);
    if (o) openObject(o);
  });
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const row = e.target.closest(".obj-row, .col-row[data-col]");
    if (!row) return;
    host.focus({ preventScroll: true });
    // (A right-click inside the selection keeps it.)
    if (!state.objPicks.has(row.dataset.k)) pickOne(row.dataset.k);
    const at = { x: e.clientX, y: e.clientY };
    if (row.dataset.col) return columnMenu(row.dataset.col, at);
    const o = findObject(row.dataset.k);
    if (o) objectMenu(o, at);
  });
  host.addEventListener("keydown", (e) => {
    const rows = listRows();
    if (!rows.length) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (mod && key === "c") { e.preventDefault(); return copyPickedNames(); }
    if (mod && key === "a") {
      e.preventDefault();
      state.objPicks = new Set(rows.map((r) => r.dataset.k));
      return paintPicks();
    }
    const i = rows.findIndex((r) => r.dataset.k === state.objCur);
    const cur = i >= 0 ? state.objCur : null;
    const go = (n) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, n))];
      if (e.shiftKey && cur) pickRange(r.dataset.k);
      else pickOne(r.dataset.k);
      r.scrollIntoView({ block: "nearest" });
    };
    if (e.key === "ArrowDown") { e.preventDefault(); go(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(i < 0 ? 0 : i - 1); }
    else if (!cur) return;
    else if (e.key === "ArrowRight" && !isColKey(cur)) { e.preventDefault(); toggleColumns(cur, true); }
    else if (e.key === "ArrowLeft") {
      e.preventDefault();
      // From a column: back to its table. On a table: shut its columns.
      if (isColKey(cur)) go(rows.findIndex((r) => r.dataset.k === cur.split("\u0002")[0]));
      else toggleColumns(cur, false);
    } else if (e.key === "Enter") {
      if (isColKey(cur)) {
        if (activeTab()) insertText(cm, ident(kindOf(state.browse.conn), rows[i].dataset.col));
        return;
      }
      const o = findObject(cur);
      if (o) openObject(o);
    }
  });
  let searchTimer = null;
  $("search").addEventListener("input", () => {
    $("search-clear").hidden = !$("search").value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderObjects, 80);
  });
  $("search").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { $("search").value = ""; $("search-clear").hidden = true; renderObjects(); }
    if (e.key === "ArrowDown") { e.preventDefault(); host.focus(); host.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })); }
  });
  $("search-clear").onclick = () => { $("search").value = ""; $("search-clear").hidden = true; renderObjects(); $("search").focus(); };
  $("btn-refresh").onclick = () => refreshObjects(true);

  $("btn-settings").onclick = openSettings;
  $("btn-theme").onclick = toggleDark;
  // Drag the list pane's edge to resize it.
  $("list-resizer").addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX, startW = $("list-pane").getBoundingClientRect().width;
    const move = (ev) => {
      settings.listWidth = Math.max(200, Math.min(640, Math.round(startW + ev.clientX - startX)));
      document.documentElement.style.setProperty("--list-w", settings.listWidth + "px");
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("col-resizing");
      store.set("listWidth", settings.listWidth);
      cm?.refresh();
    };
    document.body.classList.add("col-resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
}

/* ------------------------------------------------------------------ */
/* Query tabs                                                          */
/* ------------------------------------------------------------------ */
/** The name for a new query: "Query" and the lowest number no open query is using. */
function freeTitle() {
  const taken = new Set(state.tabs.map((t) => t.title));
  let n = 1;
  while (taken.has(`Query ${n}`)) n++;
  return `Query ${n}`;
}
const newId = () => "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function makeTab(o = {}) {
  const connection = connById(o.connection) ? o.connection : null;
  const tab = {
    id: o.id || newId(),
    title: o.title || freeTitle(),
    connection,
    database: o.database || null,
    path: o.path || null,
    doc: makeDoc(o.sql || "", kindOf(connection)),
    running: false,
    result: null,
    view: null, // which result is showing: a row-set index, or "messages"
    filters: {},
  };
  tab.cleanGen = tab.doc.changeGeneration();
  return tab;
}

function newTab(o = {}) {
  const cur = activeTab();
  // Without a stated connection: what the current tab uses.
  if (!o.connection) {
    if (cur && connById(cur.connection)) Object.assign(o, { connection: cur.connection, database: o.database ?? cur.database });
    else if (state.conns.length === 1) o.connection = state.conns[0].id;
  }
  const tab = makeTab(o);
  state.tabs.push(tab);
  activateTab(tab.id);
  persistTabs();
  if (o.run) run();
  return tab;
}

function activateTab(id) {
  const tab = state.tabs.find((t) => t.id === id) || state.tabs[0];
  if (!tab) return;
  state.active = tab.id;
  store.set("activeTab", tab.id);
  clearError(cm);
  cm.swapDoc(tab.doc);
  cm.setOption("mode", tab.doc.modeOption);
  renderTabs();
  renderToolbar();
  renderResults();
  updateCursor();
  setTitle();
  syncBrowse();
  refreshHints();
  cm.focus();
  $("tabs").querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

const isDirty = (t) => !t.doc.isClean(t.cleanGen);
const needsSaving = (t) => !!t.doc.getValue().trim() && (t.path ? isDirty(t) : true);

async function closeTab(id, { ask = true } = {}) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  if (ask && settings.confirmClose && needsSaving(tab)) {
    const ok = await dialog({ title: `Close “${tab.title}”?`, message: tab.path ? "Its changes haven't been saved to the file." : "Its text hasn't been saved to a file.", ok: "Close", danger: true });
    if (!ok) return;
  }
  if (!(await okToDiscard(tab, "Closing the query closes its result."))) return;
  api.closeSession(tab.id);
  api.closeSession("edit:" + tab.id);
  const i = state.tabs.indexOf(tab);
  // A copy of the tab stays behind for a moment and shrinks away, so the others slide
  // over instead of jumping.
  const el = [...$("tabs").children].find((t) => t.dataset.id === id);
  const ghost = el && !matchMedia("(prefers-reduced-motion: reduce)").matches ? el.cloneNode(true) : null;
  const width = el?.offsetWidth;
  state.tabs.splice(i, 1);
  tabBorn.delete(id);
  if (!state.tabs.length) state.tabs.push(makeTab({ connection: tab.connection, database: tab.database }));
  if (state.active === id) activateTab(state.tabs[Math.min(i, state.tabs.length - 1)].id);
  else renderTabs();
  persistTabs();
  if (ghost) {
    const host = $("tabs");
    ghost.removeAttribute("data-id");
    ghost.classList.remove("active", "tab-in");
    ghost.style.animation = "none";
    ghost.style.maxWidth = ghost.style.minWidth = width + "px";
    host.insertBefore(ghost, host.children[i] || null);
    void ghost.offsetWidth; // start at full width
    ghost.classList.add("closing");
    ghost.style.maxWidth = ghost.style.minWidth = "0px";
    const done = () => ghost.remove();
    ghost.addEventListener("transitionend", (e) => e.propertyName === "max-width" && done());
    setTimeout(done, 320);
  }
}

/** When each tab first appeared (id -> time), so a new one eases in even across redraws. */
const tabBorn = new Map();
const TAB_IN_MS = 220;

/** The tab whose name is being typed, in the tab itself: { id, value, start, end } (see renameTab). */
let renaming = null;
let drawingTabs = false;

function renderTabs() {
  // The tabs restored at startup are simply there; ones added later ease in.
  const first = !tabBorn.size;
  const now = performance.now();
  // A name being typed carries over to the redrawn tab: what's typed so far, and the caret.
  const typing = $("tabs").querySelector(".tab-edit");
  if (renaming && typing) Object.assign(renaming, { value: typing.value, start: typing.selectionStart, end: typing.selectionEnd });
  if (renaming && !state.tabs.some((t) => t.id === renaming.id)) renaming = null;
  drawingTabs = true;
  $("tabs").innerHTML = state.tabs
    .map((t) => {
      const c = connById(t.connection);
      if (!tabBorn.has(t.id)) tabBorn.set(t.id, first ? -Infinity : now);
      // Still arriving: the animation picks up where the last redraw left it.
      const age = now - tabBorn.get(t.id);
      const arriving = age < TAB_IN_MS ? ` tab-in" style="animation-delay:-${Math.round(age)}ms` : "";
      return `<div class="tab${t.id === state.active ? " active" : ""}${t.running ? " running" : ""}${arriving}" data-id="${t.id}" title="${esc(t.path || t.title)}${c ? "\n" + esc(c.name) + (t.database ? " · " + esc(t.database) : "") : ""}">
        ${t.running ? `<span class="spinner"></span>` : `<span class="acct-dot" style="background:${c ? connColor(c.id) : "var(--text-3)"}"></span>`}
        ${renaming?.id === t.id ? `<input class="tab-edit" spellcheck="false" value="${esc(renaming.value)}">` : `<span class="t">${esc(t.title)}</span>`}${t.path && isDirty(t) ? `<span class="dirty" title="Unsaved changes"></span>` : ""}
        <button class="x" title="Close (${MOD}W)">${icon("xmark")}</button></div>`;
    })
    .join("");
  drawingTabs = false;
  if (renaming) bindRename($("tabs").querySelector(".tab-edit"));
  placeDragged(); // a tab being dragged stays in hand through a redraw
}

/* ---- Rearranging tabs ---- */
const tabEl = (id) => [...$("tabs").children].find((t) => t.dataset.id === id);
const calmMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Start an element `dx` pixels off its place and let it ease back (see `.tab` transition). */
function slideFrom(el, dx) {
  if (!dx || calmMotion()) return;
  el.style.transition = "none";
  el.style.transform = `translateX(${dx}px)`;
  void el.offsetWidth;
  el.style.transition = "";
  el.style.transform = "";
}

/** Move a tab to position `to`; the tabs it passes slide over. True if it moved. */
function moveTab(tab, to) {
  const from = state.tabs.indexOf(tab);
  to = Math.max(0, Math.min(state.tabs.length - 1, to));
  if (from < 0 || from === to) return false;
  const before = new Map([...$("tabs").children].filter((el) => el.dataset.id).map((el) => [el.dataset.id, el.getBoundingClientRect().left]));
  state.tabs.splice(to, 0, state.tabs.splice(from, 1)[0]);
  renderTabs();
  for (const el of $("tabs").children) {
    const id = el.dataset.id;
    if (!before.has(id) || (tabDrag?.moving && id === tabDrag.id)) continue;
    slideFrom(el, before.get(id) - el.getBoundingClientRect().left);
  }
  persistTabs();
  return true;
}

/** Move the active tab one place left (-1) or right (1). */
function nudgeTab(tab, by) {
  if (moveTab(tab, state.tabs.indexOf(tab) + by)) tabEl(tab.id)?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * The tab being dragged: { id, startX, x, grab, from, moving, scroll }. It is known by its id,
 * not its element: the strip is redrawn under it (pressing a tab selects it; a query ends).
 */
let tabDrag = null;

/** Keep the dragged tab under the pointer, whatever place it holds in the strip. */
function placeDragged() {
  const d = tabDrag;
  if (!d?.moving) return;
  const el = tabEl(d.id);
  if (!el) return;
  const host = $("tabs").getBoundingClientRect();
  el.classList.add("dragging");
  el.style.transform = "";
  const r = el.getBoundingClientRect();
  const left = Math.max(host.left, Math.min(host.right - r.width, d.x - d.grab));
  el.style.transform = `translateX(${left - r.left}px)`;
}

/** Give the dragged tab the place it has been carried to. */
function reorderDragged() {
  const d = tabDrag;
  const tab = d && state.tabs.find((t) => t.id === d.id);
  if (!tab) return endTabDrag();
  placeDragged();
  for (let n = state.tabs.length; n > 0; n--) {
    const el = tabEl(d.id);
    if (!el) return;
    // (Where the pointer has carried it, not where the ends of the strip stop it.)
    const mid = d.x - d.grab + el.offsetWidth / 2;
    const i = state.tabs.indexOf(tab);
    const middle = (t) => { const b = tabEl(t.id)?.getBoundingClientRect(); return b ? b.left + b.width / 2 : NaN; };
    if (i > 0 && mid < middle(state.tabs[i - 1])) moveTab(tab, i - 1);
    else if (i < state.tabs.length - 1 && mid > middle(state.tabs[i + 1])) moveTab(tab, i + 1);
    else break;
  }
}

function tabDragMove(e) {
  const d = tabDrag;
  if (!d) return;
  d.x = e.clientX;
  if (!d.moving) {
    if (Math.abs(d.x - d.startX) < 5) return;
    if (renaming) return endTabDrag();
    d.moving = true;
    closeMenu();
    $("tabs").classList.add("reordering");
    // Held near an end of a strip that scrolls, it scrolls.
    const tick = () => {
      if (tabDrag !== d) return;
      if (d.scroll) {
        const host = $("tabs"), was = host.scrollLeft;
        host.scrollLeft += d.scroll * 8;
        if (host.scrollLeft !== was) reorderDragged();
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  const host = $("tabs").getBoundingClientRect();
  d.scroll = d.x < host.left + 28 ? -1 : d.x > host.right - 28 ? 1 : 0;
  reorderDragged();
}

/** Let go of the tab (it settles into its place). `cancel`: back where it started. */
function endTabDrag(cancel = false) {
  const d = tabDrag;
  if (!d) return;
  tabDrag = null;
  window.removeEventListener("mousemove", tabDragMove);
  window.removeEventListener("mouseup", tabDragUp);
  window.removeEventListener("blur", tabDragUp);
  window.removeEventListener("keydown", tabDragKey, true);
  if (!d.moving) return;
  $("tabs").classList.remove("reordering");
  const tab = state.tabs.find((t) => t.id === d.id);
  const held = tabEl(d.id)?.getBoundingClientRect().left;
  if (cancel && tab) state.tabs.splice(Math.min(d.from, state.tabs.length - 1), 0, state.tabs.splice(state.tabs.indexOf(tab), 1)[0]);
  renderTabs();
  const el = tabEl(d.id);
  if (el && held != null) {
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    slideFrom(el, held - el.getBoundingClientRect().left);
  }
  persistTabs();
}
const tabDragUp = () => endTabDrag();
function tabDragKey(e) {
  if (e.key !== "Escape" || !tabDrag?.moving) return;
  e.preventDefault();
  e.stopPropagation();
  endTabDrag(true);
}

function startTabDrag(id, e, grab) {
  endTabDrag();
  tabDrag = { id, startX: e.clientX, x: e.clientX, grab, from: state.tabs.findIndex((t) => t.id === id), moving: false, scroll: 0 };
  window.addEventListener("mousemove", tabDragMove);
  window.addEventListener("mouseup", tabDragUp);
  window.addEventListener("blur", tabDragUp);
  window.addEventListener("keydown", tabDragKey, true);
}

/** The name field in a tab: Enter or clicking away keeps the name, Escape leaves it as it was. */
function bindRename(input) {
  const fit = () => (input.style.width = Math.max(4, input.value.length + 1) + "ch");
  const finish = (keep) => {
    if (!renaming || drawingTabs || !input.isConnected) return;
    const tab = state.tabs.find((t) => t.id === renaming.id);
    const name = input.value.trim();
    renaming = null;
    if (keep && tab && name) tab.title = name;
    renderTabs();
    setTitle();
    persistTabs();
  };
  fit();
  input.addEventListener("input", fit);
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    finish(e.key === "Enter");
    cm.focus();
  });
  input.addEventListener("blur", () => finish(true));
  // (The tab's own clicks and menu are not for the field.)
  for (const type of ["mousedown", "click", "dblclick", "contextmenu"]) input.addEventListener(type, (e) => e.stopPropagation());
  input.focus({ preventScroll: true });
  input.setSelectionRange(renaming.start, renaming.end);
  input.closest(".tab").scrollIntoView({ block: "nearest", inline: "nearest" });
}

let persistTimer = null;
function persistTabs(now = false) {
  clearTimeout(persistTimer);
  const save = () => {
    store.set("tabs", state.tabs.map((t) => ({ id: t.id, title: t.title, connection: t.connection, database: t.database, path: t.path, sql: t.doc.getValue().slice(0, 400000) })));
  };
  if (now) save();
  else persistTimer = setTimeout(save, 600);
}

function setTabConnection(tab, connection, database) {
  if (tab.running) return toast("Stop the running query first.");
  if (tab.connection !== connection) api.closeSession(tab.id);
  tab.connection = connection;
  tab.database = database;
  setDocKind(tab.doc, kindOf(connection));
  renderTabs();
  renderToolbar();
  syncBrowse();
  refreshHints();
  persistTabs();
}

/** Type a query's new name in its tab. */
function renameTab(tab) {
  if (!tab || renaming?.id === tab.id) return;
  renaming = { id: tab.id, value: tab.title, start: 0, end: tab.title.length };
  renderTabs();
}

function bindTabs() {
  const host = $("tabs");
  host.addEventListener("mousedown", (e) => {
    const el = e.target.closest(".tab");
    if (!el) return;
    if (e.button === 1) { e.preventDefault(); return closeTab(el.dataset.id); }
    if (e.button !== 0 || e.target.closest(".x")) return;
    const id = el.dataset.id;
    const grab = e.clientX - el.getBoundingClientRect().left;
    if (id !== state.active) activateTab(id);
    // Held and moved sideways, the tab is carried to a new place.
    if (state.tabs.length > 1 && !renaming) startTabDrag(id, e, grab);
  });
  host.addEventListener("click", (e) => {
    const el = e.target.closest(".tab");
    if (el && e.target.closest(".x")) closeTab(el.dataset.id);
  });
  host.addEventListener("dblclick", (e) => {
    const el = e.target.closest(".tab");
    if (el && !e.target.closest(".x")) renameTab(state.tabs.find((t) => t.id === el.dataset.id));
    else if (!el) newTab({});
  });
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const el = e.target.closest(".tab");
    if (!el) return;
    const tab = state.tabs.find((t) => t.id === el.dataset.id);
    showMenu(
      [
        { label: "Rename", icon: "pencil", action: () => renameTab(tab) },
        { label: "Duplicate", icon: "copy", action: () => newTab({ connection: tab.connection, database: tab.database, sql: tab.doc.getValue(), title: tab.title + " copy" }) },
        { sep: true },
        { label: "Move Left", kbd: `${MOD}Shift+PgUp`, disabled: state.tabs[0] === tab, action: () => nudgeTab(tab, -1) },
        { label: "Move Right", kbd: `${MOD}Shift+PgDn`, disabled: state.tabs[state.tabs.length - 1] === tab, action: () => nudgeTab(tab, 1) },
        { sep: true },
        { label: "Close", kbd: `${MOD}W`, action: () => closeTab(tab.id) },
        { label: "Close Others", disabled: state.tabs.length < 2, action: async () => { for (const t of [...state.tabs]) if (t !== tab) await closeTab(t.id); } },
      ],
      { x: e.clientX, y: e.clientY }
    );
  });
  // The wheel scrolls the tab strip sideways.
  host.addEventListener("wheel", (e) => { if (e.deltaY && !e.shiftKey) host.scrollLeft += e.deltaY; }, { passive: true });
  $("btn-new-tab").onclick = () => newTab({});
}

/* ------------------------------------------------------------------ */
/* Editor toolbar: run, connection, database                           */
/* ------------------------------------------------------------------ */
/** How long a query runs before the Run button turns into Stop. */
const STOP_AFTER_MS = 180;

/** Run, Run Selection, or Stop: drawn only when it changes, easing to its new width. */
function drawRunButton(tab) {
  const runBtn = $("btn-run");
  // A query that is over in an instant never shows Stop: the button would only flicker.
  const running = tab.running && (tab.stopping || performance.now() - tab.startedAt >= STOP_AFTER_MS);
  const sel = !tab.running && cm.somethingSelected() && cm.getSelection().trim();
  const label = running ? (tab.stopping ? "Stopping…" : "Stop") : sel || (tab.running && runBtn.dataset.label === "Run Selection") ? "Run Selection" : "Run";
  if (runBtn.dataset.label !== label) {
    // The button eases to its new width (Run ↔ Run Selection) instead of jumping.
    const from = runBtn.offsetWidth;
    runBtn.dataset.label = label;
    runBtn.className = running ? "run-btn stop" : "run-btn";
    // (The new icon and label fade in while the button eases to its new width and color.)
    runBtn.innerHTML = `<span class="btn-face face-in">${icon(running ? "stop" : "play")}<span>${label}</span></span>`;
    runBtn.title = running ? "Stop (Shift+F5)" : sel ? `Run the selected text (${MOD}E). ${MOD}Shift+E runs the whole query.` : `Run the whole query (${MOD}E)`;
    runBtn.style.width = "";
    const to = runBtn.offsetWidth;
    if (from && to && from !== to) {
      runBtn.style.width = from + "px";
      void runBtn.offsetWidth; // start from the old width
      runBtn.style.width = to + "px";
    }
  }
}

function renderToolbar() {
  const tab = activeTab();
  if (!tab) return;
  const c = connById(tab.connection);
  drawRunButton(tab);
  $("btn-conn").innerHTML = c ? `<span class="acct-dot" style="background:${connColor(c.id)}"></span><span class="pl">${esc(c.name)}</span>${icon("chevronDown", "caret")}` : `<span class="pl dim">Choose a Connection</span>${icon("chevronDown", "caret")}`;
  const dbBtn = $("btn-db");
  dbBtn.hidden = !c || c.kind === "sqlite" || c.kind === "odbc";
  $("btn-reconnect").hidden = !c;
  $("btn-reconnect").disabled = !!tab.running;
  dbBtn.innerHTML = `${icon("database")}<span class="pl${tab.database ? "" : " dim"}">${esc(tab.database || "Default database")}</span>${icon("chevronDown", "caret")}`;
  $("btn-save").title = `Save Script (${MOD}S)`;
  $("btn-open").title = `Open Script… (${MOD}O)`;
  $("st-conn").textContent = c ? `${ENGINES[c.kind].short} · ${c.name}${tab.database ? " · " + tab.database : ""}` : "Not connected";
}

function pickConnection() {
  const tab = activeTab();
  const cur = connById(tab.connection);
  showMenu(
    [
      { header: "Run this query on" },
      ...state.conns.map((c) => ({ label: c.name, checked: c.id === tab.connection, action: () => setTabConnection(tab, c.id, c.id === tab.connection ? tab.database : null) })),
      { sep: true },
      { label: "Add Connection…", icon: "plusCircle", action: addConnection },
      // What the sidebar's menu used to offer, for the connection in use.
      ...(cur
        ? [
            { sep: true },
            { label: `Edit “${cur.name}”…`, icon: "pencil", action: () => editConnection(cur) },
            { label: "Refresh Object List", icon: "refresh", action: () => refreshObjects(true) },
            // Once disconnected there is nothing to disconnect: offer the way back instead.
            state.tree[cur.id]?.offline ? { label: "Connect", icon: "plug", action: reconnect } : { label: "Disconnect", icon: "unplug", action: () => disconnect(cur) },
            { label: `Remove “${cur.name}”…`, icon: "trash", danger: true, action: () => removeConnection(cur) },
          ]
        : []),
    ],
    $("btn-conn").getBoundingClientRect(),
    { scroll: true }
  );
}

/**
 * Give the current query a fresh connection (its session is closed and opened again),
 * and reload the object list through a fresh one too.
 */
async function reconnect() {
  const tab = activeTab();
  const c = tab && connById(tab.connection);
  if (!c) return;
  if (tab.running) return toast("Stop the running query first.");
  const btn = $("btn-reconnect");
  btn.classList.add("busy");
  btn.disabled = true;
  try {
    await api.closeSession(tab.id);
    await api.closeSession("edit:" + tab.id);
    // Running nothing still opens the connection, which is the point.
    const res = await api.execute(tab.id, tab.connection, tab.database, "", 1, 0);
    (state.tree[tab.connection] ||= {}).offline = false;
    const where = res.database || tab.database;
    toast(`Reconnected to ${c.name}${where ? " · " + where : ""}.`);
    const { conn, db } = state.browse;
    if (conn === tab.connection) {
      loadObjects(conn, db, true);
      loadDatabases(conn, true);
    }
  } catch (e) {
    toast(`Couldn't reconnect: ${errText(e)}`, { error: true });
  } finally {
    btn.classList.remove("busy");
    if (activeTab() === tab) renderToolbar();
  }
}

async function pickDatabase() {
  const tab = activeTab();
  if (!tab.connection) return;
  const btn = $("btn-db");
  let dbs = state.tree[tab.connection]?.dbs;
  if (!dbs) {
    btn.classList.add("busy");
    try {
      dbs = await api.databases(tab.connection);
      (state.tree[tab.connection] ||= {}).dbs = dbs;
    } catch (e) {
      return toast(errText(e), { error: true });
    } finally {
      btn.classList.remove("busy");
    }
  }
  if (activeTab() !== tab) return;
  showMenu([{ header: "Database" }, ...dbs.map((d) => ({ label: d, checked: d === tab.database, action: () => setTabConnection(tab, tab.connection, d) }))], btn.getBoundingClientRect(), { scroll: true });
}

/* ------------------------------------------------------------------ */
/* Completion                                                          */
/* ------------------------------------------------------------------ */
/**
 * Give the editor the active tab's schema for completion. Loaded once per database, and
 * only for connections already opened in this session (so a tab never connects by itself).
 */
async function refreshHints(force = false) {
  const tab = activeTab();
  if (!tab || !cm) return;
  const key = okey(tab.connection, tab.database);
  const have = state.hints[key];
  if (have && have !== "loading" && !force) return;
  if (!tab.connection || have === "loading") return;
  // Only through a connection that is already in use: the one the object list shows
  // (it follows this tab), or one this tab has run something on.
  const opened = state.browse.conn === tab.connection || state.tree[tab.connection]?.dbs || tab.result;
  if (!opened || state.tree[tab.connection]?.offline) return; // (disconnected on purpose: stay that way)
  state.hints[key] = "loading";
  try {
    state.hints[key] = buildSchema(await api.completion(tab.connection, tab.database));
  } catch {
    delete state.hints[key];
  }
}

/** The tables of another database on the tab's server (asked through the tab's own database). */
async function loadOtherDatabase(tab, db) {
  const key = okey(tab.connection, db);
  const have = state.hints[key];
  if (have && have !== "loading") return have;
  const schema = buildSchema(await api.completion(tab.connection, tab.database, db));
  state.hints[key] = schema;
  return schema;
}

/** What the editor's completion works from, for the active tab. */
function completionEnv() {
  const tab = activeTab();
  if (!tab?.connection) return null;
  const loaded = (db) => {
    const h = state.hints[okey(tab.connection, db)];
    return h && h !== "loading" ? h : null;
  };
  const databases = state.tree[tab.connection]?.dbs || [];
  const others = {};
  for (const d of databases) if (d !== tab.database && loaded(d)) others[d.toLowerCase()] = loaded(d);
  // The object list (which follows this tab) knows the database's procedures and functions.
  const routines = (state.browse.conn === tab.connection && state.objects[okey(state.browse.conn, state.browse.db)]?.list) || [];
  return {
    kind: kindOf(tab.connection),
    database: tab.database || "",
    schema: loaded(tab.database),
    databases,
    others,
    routines: routines.filter((o) => o.kind === "procedure" || o.kind === "function"),
    loadDatabase: (db) => loadOtherDatabase(tab, db),
  };
}

/* ------------------------------------------------------------------ */
/* Running                                                             */
/* ------------------------------------------------------------------ */
let runTimer = null;

/**
 * Run the query. By default: the selection if there is one, else everything.
 * `current`: the statement under the cursor. `all`: everything, selection or not.
 * `selection`: only the selected text.
 */
async function run({ current = false, all = false, selection = false } = {}) {
  const tab = activeTab();
  if (!tab || tab.running) return;
  if (!connById(tab.connection)) {
    toast("Choose a connection for this query first.");
    return pickConnection();
  }
  if (selection && !(cm.somethingSelected() && cm.getSelection().trim())) return toast("Select the text to run first.");
  // Running again replaces the result, and with it any changes waiting in Modify.
  if (!(await okToDiscard(tab, "Running the query again replaces this result."))) return;
  if (tab.running) return;
  const what = current ? currentStatement(cm) : all ? { sql: cm.getValue(), line: 1, selection: false } : runText(cm);
  if (!what.sql.trim()) return toast("There's nothing to run.");
  clearError(cm);
  tab.running = true;
  tab.stopping = false;
  tab.startedAt = performance.now();
  tab.liveRows = 0;
  setTimeout(() => { if (tab.running && activeTab() === tab) renderToolbar(); }, STOP_AFTER_MS + 10);
  renderTabs();
  renderToolbar();
  renderResults();
  tickStatus();
  clearInterval(runTimer);
  runTimer = setInterval(tickStatus, 250);
  let res;
  const conn = connById(tab.connection);
  try {
    res = await api.execute(tab.id, tab.connection, tab.database, what.sql, settings.maxRows, settings.queryTimeout);
    // Running a query connects again: the object list comes back with it.
    const t = (state.tree[tab.connection] ||= {});
    if (t.offline) {
      t.offline = false;
      if (state.browse.conn === tab.connection) refreshObjects();
    }
  } catch (e) {
    res = { items: [{ kind: "error", text: errText(e), line: null }], elapsedMs: Math.round(performance.now() - tab.startedAt), database: null };
  }
  tab.running = false;
  tab.stopping = false;
  // Errors point at lines of what was sent; shift them to lines of the editor.
  for (const it of res.items) if (it.kind === "error" && it.line) it.line += what.line - 1;
  tab.result = { ...res, at: Date.now(), partial: what.selection, sql: what.sql };
  if (res.database && res.database !== tab.database) {
    tab.database = res.database;
    persistTabs();
  }
  // The script may have created (or moved into) a database the sidebar doesn't list yet.
  const known = state.tree[tab.connection]?.dbs;
  if (known && ((res.database && !known.includes(res.database)) || /\b(create|drop)\s+(database|schema)\b/i.test(what.sql))) loadDatabases(tab.connection, true);
  const firstRows = res.items.findIndex((i) => i.kind === "rows");
  const failed = res.items.some((i) => i.kind === "error");
  // Rows cut off by the time limit are what to look at; other failures open Messages.
  const partial = res.items.findIndex((i) => i.kind === "rows" && i.incomplete);
  tab.view = partial >= 0 ? partial : failed || firstRows < 0 ? "messages" : firstRows;
  tab.filters = {};
  pushHistory({ sql: what.sql.trim(), connection: tab.connection, connName: conn?.name || "", database: tab.database, at: Date.now(), ms: res.elapsedMs, ok: !failed });
  if (!state.tabs.some((t) => t.running)) clearInterval(runTimer);
  renderTabs();
  if (activeTab() === tab) {
    renderToolbar();
    renderResults();
    const err = res.items.find((i) => i.kind === "error" && i.line);
    if (err) markError(cm, err.line);
  }
  // A script that changed the schema: completion reads the connection's tables again.
  if (/\b(create|alter|drop|rename)\b/i.test(what.sql)) {
    for (const k of Object.keys(state.hints)) if (k.startsWith(tab.connection + "\u0000") && state.hints[k] !== "loading") delete state.hints[k];
  }
  if (activeTab() === tab) {
    syncBrowse(); // the script may have moved to another database (USE …)
    refreshHints();
  }
}

async function stop() {
  const tab = activeTab();
  if (!tab?.running) return;
  // First click asks the server to cancel (where it can); a second one drops the connection.
  const force = !!tab.stopping;
  tab.stopping = true;
  renderToolbar();
  try {
    // "" means nothing was running any more by the time the request arrived.
    if (await api.cancel(tab.id, force)) toast("Query stopped");
  } catch (e) {
    toast(errText(e), { error: true });
  }
}

/** Ask how many rows the tab's running query has received so far (one request at a time). */
function pollProgress(tab) {
  if (tab.progressPending) return;
  tab.progressPending = true;
  api.progress(tab.id)
    .then((n) => { if (tab.running) tab.liveRows = n; })
    .catch(() => {})
    .finally(() => { tab.progressPending = false; });
}

function tickStatus() {
  const tab = activeTab();
  if (!tab?.running) return;
  pollProgress(tab);
  const ms = performance.now() - tab.startedAt;
  const time = ms < 1000 ? "" : duration(Math.floor(ms / 1000) * 1000).replace(".00", "").replace(".0", "");
  // The time so far, and the rows received so far once there are any.
  const rows = tab.liveRows ? `${num(tab.liveRows)} row${tab.liveRows === 1 ? "" : "s"}` : "";
  $("st-main").innerHTML = `<span class="spinner"></span><span>Running…${time ? " " + time : ""}${rows ? " · " + rows : ""}</span>`;
  const el = $("run-elapsed");
  if (el) el.textContent = ms < 1000 ? "" : duration(Math.floor(ms / 1000) * 1000).replace(".00", "").replace(".0", "");
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */
function renderResults() {
  const tab = activeTab();
  const tabsEl = $("result-tabs"), tools = $("result-tools"), body = $("result-body");
  grid?.destroy();
  grid = null;
  $("st-sel").textContent = "";
  if (!tab) return;
  if (tab.running) {
    tabsEl.innerHTML = "";
    tools.innerHTML = "";
    body.innerHTML = `<div class="result-empty"><span class="spinner big"></span><div>Running the query…</div><div class="dim" id="run-elapsed"></div></div>`;
    return;
  }
  const res = tab.result;
  if (!res) {
    tabsEl.innerHTML = "";
    tools.innerHTML = "";
    body.innerHTML = `<div class="result-empty"><div class="big">No Results Yet</div><div>Press <kbd>${MOD}E</kbd> to run the query.</div><div class="dim">With part of it selected, <kbd>${MOD}E</kbd> runs just that part and <kbd>${MOD}Shift+E</kbd> the whole query.</div></div>`;
    $("st-main").textContent = "Ready";
    return;
  }
  const sets = res.items.map((it, i) => ({ it, i })).filter((x) => x.it.kind === "rows");
  const errors = res.items.filter((i) => i.kind === "error").length;
  if (tab.view !== "messages" && !sets.some((s) => s.i === tab.view)) tab.view = sets[0]?.i ?? "messages";
  tabsEl.innerHTML =
    sets.map((s, n) => `<button class="rtab${tab.view === s.i ? " active" : ""}" data-view="${s.i}">${sets.length > 1 ? `Result ${n + 1}` : "Result"}<span class="count">${s.it.incomplete ? num(s.it.rows.length) + "+" : num(s.it.total)}</span></button>`).join("") +
    `<button class="rtab${tab.view === "messages" ? " active" : ""}${errors ? " has-error" : ""}" data-view="messages">${errors ? icon("warning") : ""}Messages</button>`;

  // Status bar summary.
  const totalRows = sets.reduce((a, s) => a + (s.it.incomplete ? s.it.rows.length : s.it.total), 0);
  const parts = [];
  if (errors) parts.push(res.timedOut ? "Stopped by the time limit" : "Failed");
  if (sets.length) parts.push(`${num(totalRows)} row${totalRows === 1 ? "" : "s"}${sets.length > 1 ? ` in ${sets.length} results` : ""}`);
  else if (!errors) parts.push("Done");
  parts.push(duration(res.elapsedMs));
  $("st-main").innerHTML = `<span class="st-dot ${errors ? "bad" : "good"}"></span><span>${esc(parts.join(" · "))}${res.partial ? " · selection only" : ""}</span>`;

  if (tab.view === "messages") {
    tools.innerHTML = "";
    body.innerHTML = messagesHtml(res, sets);
    return;
  }
  const item = res.items[tab.view];
  const ed = editState(tab);
  body.innerHTML = "";
  grid = new Grid(body, item, {
    marks: ed.marks,
    rowState: (row) => (ed.news.has(row) ? "new" : ed.dels.has(row) ? "deleted" : undefined),
    parse: parseInput,
    onSelection: showSelection,
    onCopy: (alt) => copySelection(alt ? !settings.copyHeaders : settings.copyHeaders),
    onMenu: gridMenu,
    onEdit: (row, c, value) => editCell(tab, item, row, c, value),
    onDelete: (rows) => deleteRows(tab, item, rows),
    onUndo: () => undoChange(tab, item),
    onPaste: (text) => pasteCells(tab, item, text),
    onClear: () => clearCells(tab, item),
    onFill: (text, range) => fillCells(tab, item, text, range),
    onView2: (count) => {
      const f = $("grid-filter");
      if (f) f.classList.toggle("active", !!f.value.trim());
      const t = tabsEl.querySelector(".rtab.active .count");
      if (t) t.textContent = count === item.rows.length ? num(item.total) : `${num(count)} of ${num(item.total)}`;
    },
  });
  if (ed.on && ed.plan) grid.setPlan(ed.plan);
  if (tab.filters[tab.view]) grid.setFilter(tab.filters[tab.view]);
  drawTools(tab, item);
}

/** Which face the button wears: "modify" (not editing) or "apply" (in Modify mode). Both are lit. */
const modifyFace = (ed) => (ed.on ? "apply" : "modify");
const MODIFY_FACES = {
  modify: { cls: " on", icon: "pencil", title: "Modify: change, add and delete rows here, then Apply to write them to the table." },
  apply: { cls: " apply", icon: "check", title: "Apply: write the pending changes to the table, all together" },
};

function modifyButton(ed, pending) {
  const face = modifyFace(ed);
  const f = MODIFY_FACES[face];
  const label = face === "apply" ? `Apply${pending ? ` (${num(pending)})` : ""}` : "Modify";
  return `<button class="tb-btn text${f.cls}" id="btn-modify" data-face="${face}" title="${f.title}" ${ed.busy ? "disabled" : ""}><span class="btn-face">${ed.busy ? `<span class="btn-spin"></span>` : icon(f.icon)}<span>${label}</span></span></button>`;
}

/** The face and width the button had when it was last drawn, to ease from. */
let modifyWas = null;
/**
 * The toolbar is redrawn whole, so the button is a new element each time: it starts out
 * looking like the old one (width and colors) and eases into its new face.
 */
function morphModifyButton(ed, pending) {
  const btn = $("btn-modify");
  const face = modifyFace(ed);
  const to = btn.offsetWidth;
  const was = modifyWas;
  modifyWas = { face, width: to, tab: state.active };
  if (!was || was.tab !== state.active || !was.width) return;
  if (was.face !== face) {
    // A new face: its icon and label fade in…
    btn.querySelector(".btn-face")?.classList.add("face-in");
    // …and, going into Modify mode, its tools slide in from the button's side, nearest first.
    if (face === "apply") {
      ["btn-discard", "btn-del-row", "btn-add-row"].forEach((id, n) => {
        const el = $(id);
        if (!el) return;
        el.style.animationDelay = n * 45 + "ms";
        el.classList.add("tool-in");
      });
    }
  }
  if (was.face === face && was.width === to) return;
  const now = btn.className;
  btn.className = `tb-btn text${MODIFY_FACES[was.face].cls}`;
  btn.style.width = was.width + "px";
  void btn.offsetWidth; // start from the old look
  btn.className = now;
  btn.style.width = to + "px";
}

/** The buttons to the right of the result tabs: Modify and its tools, filter, export. */
function drawTools(tab, item) {
  const tools = $("result-tools");
  const ed = editState(tab);
  const cut = item.total > item.rows.length;
  const undo = ed.undo.length;
  const pending = pendingCount(tab);
  tools.innerHTML = `
    ${item.incomplete ? `<span class="cut" title="The query was stopped by the time limit in Settings before all of its rows had arrived.">${icon("warning")}Stopped by the time limit: first ${num(item.rows.length)} rows</span>` : cut ? `<span class="cut" title="Raise the row limit in Settings to see more.">${icon("warning")}First ${num(item.rows.length)} of ${num(item.total)} rows</span>` : ""}
    ${ed.on ? `<button class="tb-btn" id="btn-add-row" title="Add Row" ${ed.busy ? "disabled" : ""}>${icon("plus")}</button>
    <button class="tb-btn" id="btn-del-row" title="Delete Selected Rows (Delete)" ${ed.busy ? "disabled" : ""}>${icon("trash")}</button>
    <button class="tb-btn text" id="btn-discard" title="Discard: drop any changes that haven't been applied and leave Modify" ${ed.busy ? "disabled" : ""}><span>Discard</span></button>` : ""}
    ${modifyButton(ed, pending)}
    <div class="search small"><span>${icon("search")}</span><input id="grid-filter" type="text" placeholder="Filter rows" spellcheck="false" value="${esc(tab.filters[tab.view] || "")}"></div>
    <button class="tb-btn" id="btn-export" title="Export or copy this result">${icon("download")}</button>`;
  let ft = null;
  $("grid-filter").classList.toggle("active", !!(tab.filters[tab.view] || "").trim());
  $("grid-filter").addEventListener("input", (e) => {
    clearTimeout(ft);
    const v = e.target.value;
    ft = setTimeout(() => {
      tab.filters[tab.view] = v;
      grid?.setFilter(v);
    }, 160);
  });
  $("grid-filter").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.target.value = ""; tab.filters[tab.view] = ""; grid?.setFilter(""); grid?.focus(); }
    if (e.key === "Enter" || e.key === "ArrowDown") { e.preventDefault(); grid?.focus(); grid?.select(0, 0); }
  });
  $("btn-export").onclick = (e) => exportMenu(e.currentTarget.getBoundingClientRect());
  // One button: Modify, which becomes Apply while in Modify mode. Discard is the way out.
  morphModifyButton(ed, pending);
  $("btn-modify").onclick = () => (ed.on ? applyChanges(tab, item) : toggleModify(tab, item));
  if (ed.on) {
    // (A cell still being typed in is taken first: see the mousedown note in bindResults.)
    $("btn-add-row").onclick = () => { grid?.commitEdit(); addRow(tab, item); };
    $("btn-del-row").onclick = () => {
      grid?.commitEdit();
      const rows = grid?.selectedRows() || [];
      if (rows.length) deleteRows(tab, item, rows);
      else toast("Select the rows to delete first (click their numbers at the left).");
    };
    $("btn-discard").onclick = () => leaveModify(tab, item);
  }
}

/* ------------------------------------------------------------------ */
/* Modify: changing rows from the results grid                         */
/* ------------------------------------------------------------------ */
/**
 * A result's editing state. Changes are made in the grid first and written together by
 * Apply:
 *   orig  row -> Map(column index -> the value the table has), for rows with edited cells
 *   news  rows waiting to be inserted (their untouched cells are `undefined`: the default)
 *   dels  rows waiting to be deleted
 *   undo  what was done, newest last, so it can be taken back before applying
 */
function editState(tab) {
  return (tab.result.edit ||= { on: false, plan: null, marks: new WeakMap(), orig: new Map(), news: new Set(), dels: new Set(), undo: [], busy: false });
}

/** How many rows have something waiting to be applied. */
function pendingCount(tab) {
  const ed = tab?.result?.edit;
  if (!ed) return 0;
  let n = ed.news.size + ed.dels.size;
  for (const row of ed.orig.keys()) if (!ed.dels.has(row)) n++;
  return n;
}

/** Ask before throwing pending changes away. True to go ahead. */
async function okToDiscard(tab, what) {
  const n = pendingCount(tab);
  if (!n) return true;
  return !!(await dialog({ title: `Discard ${n === 1 ? "the change" : `${num(n)} changes`} you haven't applied?`, message: what, ok: "Discard", danger: true }));
}

/** Can this result be edited? Returns the plan (see modify.js) or { error }. */
async function resolvePlan(tab, item) {
  const res = tab.result, kind = kindOf(tab.connection);
  if (res.items.filter((i) => i.kind === "rows").length !== 1) return { error: "Modify works on a query that returns a single result." };
  const parts = parseSingleTable(res.sql || "");
  if (!parts) return { error: "Modify works on a SELECT from a single table (no joins, grouping or unions)." };
  const table = resolveTable(parts, kind, tab.database);
  if (!table) return { error: "Modify can only change tables in the database this query is connected to." };
  let cols;
  try {
    cols = await api.columns(tab.connection, tab.database, table.schema, table.name);
  } catch (e) {
    return { error: errText(e) };
  }
  return editPlan(table, cols, item.columns, kind);
}

async function toggleModify(tab, item) {
  const ed = editState(tab);
  if (ed.on) return leaveModify(tab, item);
  if (!ed.plan) {
    const plan = await resolvePlan(tab, item);
    if (plan.error) return toast(plan.error, { duration: 7000 });
    ed.plan = plan;
  }
  ed.on = true;
  if (!store.get("modifyHintShown", false)) {
    store.set("modifyHintShown", true);
    toast("Double-click a cell to edit it. Apply writes your changes; Discard drops them and leaves Modify.", { duration: 8000 });
  }
  if (activeTab() !== tab || !grid) return;
  grid.setPlan(ed.plan);
  drawTools(tab, item);
  grid.focus();
}

/** Discard: whatever hasn't been applied is dropped, and Modify mode ends. */
async function leaveModify(tab, item) {
  const ed = editState(tab);
  if (ed.busy) return;
  if (onScreen(tab)) grid.commitEdit(); // text still being typed counts as a change
  const n = pendingCount(tab);
  // Something to lose: ask first. (Nothing changed: just leave.)
  if (!(await okToDiscard(tab, "The rows go back to what the table has, and Modify is turned off."))) return;
  if (ed.busy || !ed.on) return;
  discardChanges(tab, item, false);
  ed.on = false;
  if (n) toast(`Discarded ${n === 1 ? "1 change" : `${num(n)} changes`}`);
  if (activeTab() !== tab || !grid) return;
  grid.setPlan(null);
  grid.dataChanged();
  // The tools leave the way they came: copies of them slide back toward the button and
  // fade, the farthest first, while the bar itself is already the plain one.
  const leaving = ["btn-add-row", "btn-del-row", "btn-discard"].map((id) => $(id)).filter(Boolean).map((el) => el.cloneNode(true));
  drawTools(tab, item);
  const before = $("btn-modify");
  leaving.forEach((ghost, n) => {
    if (ghost.id === "btn-discard") ghost.style.color = "var(--danger)"; // (its color came from its id)
    ghost.removeAttribute("id");
    ghost.tabIndex = -1;
    ghost.classList.remove("tool-in");
    ghost.classList.add("tool-out");
    ghost.style.animationDelay = n * 18 + "ms";
    before.parentNode.insertBefore(ghost, before);
    ghost.addEventListener("animationend", () => ghost.remove());
    setTimeout(() => ghost.remove(), 400); // (in case the animation never runs)
  });
  grid.focus();
}

const editSession = (tab) => "edit:" + tab.id;
const onScreen = (tab) => activeTab() === tab && grid;
/** The same as far as the table is concerned (NULL only equals NULL; 5 equals "5"). */
const sameValue = (a, b) => (a == null || b == null ? a == null && b == null : String(a) === String(b));

/** After a change: redraw what shows it. */
function afterChange(tab, item, structural = false) {
  if (!onScreen(tab)) return;
  if (structural) grid.dataChanged();
  else grid.render();
  drawTools(tab, item);
}

function setMark(ed, row, c, on) {
  let set = ed.marks.get(row);
  if (on) {
    if (!set) ed.marks.set(row, (set = new Set()));
    set.add(c);
  } else set?.delete(c);
}

/** Put a value in a cell and keep track of whether it now differs from the table's. */
function setCell(ed, row, c, value) {
  if (ed.news.has(row)) {
    row[c] = value;
    return setMark(ed, row, c, value !== undefined);
  }
  let o = ed.orig.get(row);
  if (!o) ed.orig.set(row, (o = new Map()));
  if (!o.has(c)) o.set(c, row[c]);
  row[c] = value;
  if (sameValue(value, o.get(c))) {
    // Back to what the table has: nothing to apply for this cell.
    row[c] = o.get(c);
    o.delete(c);
    if (!o.size) ed.orig.delete(row);
    setMark(ed, row, c, false);
  } else setMark(ed, row, c, true);
}

function editCell(tab, item, row, c, value) {
  const ed = editState(tab);
  if (ed.busy || ed.dels.has(row)) return;
  ed.undo.push({ type: "edit", row, c, prev: row[c] });
  setCell(ed, row, c, value);
  afterChange(tab, item);
  if (onScreen(tab)) grid.fitColumn(c);
}

/**
 * Change many cells in one step (a paste, or clearing the selection), undone in one step.
 * cells: [{ row, c, value }]. Returns how many actually changed.
 */
function editCells(tab, item, cells) {
  const ed = editState(tab);
  const done = [];
  for (const { row, c, value } of cells) {
    const prev = row[c];
    if ((prev == null) === (value == null) && (prev == null ? prev === value : String(prev) === String(value))) continue;
    done.push({ row, c, prev });
    setCell(ed, row, c, value);
  }
  if (!done.length) return 0;
  ed.undo.push({ type: "cells", cells: done });
  afterChange(tab, item);
  if (onScreen(tab)) {
    for (const c of new Set(done.map((d) => d.c))) grid.fitColumn(c);
    grid.reportSelection();
  }
  return done.length;
}

/** Paste clipboard text over the selection, the way a spreadsheet does (see pasteTargets). */
function pasteCells(tab, item, text) {
  const ed = editState(tab);
  if (!onScreen(tab) || !grid.plan || ed.busy) return;
  const range = grid.range();
  const block = parseClipboard(text);
  if (!range || !block.length) return;
  const { cells, clippedRows, clippedCols } = pasteTargets(block, range, grid.count, grid.columns.length);
  const edits = [];
  let skipped = 0;
  for (const { r, c, text: t } of cells) {
    const row = grid.row(r);
    if (!grid.canEdit(row, c)) { skipped++; continue; }
    edits.push({ row, c, value: parsePasted(t, grid.plan.cols[c]) });
  }
  const changed = editCells(tab, item, edits);
  // Show what was pasted over as the selection.
  if (cells.length > 1) {
    const last = cells[cells.length - 1];
    grid.sel = { ar: range.r1, ac: range.c1, fr: last.r, fc: last.c };
    grid.render();
    grid.reportSelection();
  }
  const notes = [];
  if (skipped) notes.push(`${num(skipped)} can't be edited`);
  if (clippedRows || clippedCols) notes.push("the rest didn't fit");
  const pasted = edits.length;
  if (!pasted) return toast(skipped ? (skipped === 1 ? "This cell can't be edited" : "These cells can't be edited") : "Nothing to paste");
  toast(`Pasted ${num(pasted)} cell${pasted === 1 ? "" : "s"}${changed < pasted && !notes.length ? (changed ? ` (${num(changed)} changed)` : " (no changes)") : ""}${notes.length ? ` (${notes.join("; ")})` : ""}`, { duration: notes.length ? 4000 : 1600 });
}

/** Ctrl+V from the menu: read the clipboard ourselves. */
async function pasteFromClipboard(tab, item) {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    return toast(`Press ${MOD}V to paste`);
  }
  pasteCells(tab, item, text);
  if (onScreen(tab)) grid.focus(); // (the menu took the focus: Ctrl+Z goes to the grid)
}

/** Set the selected cells to NULL (those that can be edited). */
function clearCells(tab, item) {
  const ed = editState(tab);
  if (!onScreen(tab) || !grid.plan || ed.busy) return;
  const s = grid.range();
  if (!s) return;
  const edits = [];
  for (let r = s.r1; r <= s.r2; r++) {
    const row = grid.row(r);
    for (let c = s.c1; c <= s.c2; c++) if (grid.canEdit(row, c)) edits.push({ row, c, value: null });
  }
  editCells(tab, item, edits);
}

/** What was typed over a selection of several cells goes into every one that can be edited. */
function fillCells(tab, item, text, s) {
  const ed = editState(tab);
  if (!onScreen(tab) || !grid.plan || ed.busy) return;
  const edits = [];
  let skipped = 0;
  for (let r = s.r1; r <= s.r2; r++) {
    const row = grid.row(r);
    if (!row) continue;
    for (let c = s.c1; c <= s.c2; c++) {
      if (grid.canEdit(row, c)) edits.push({ row, c, value: parseInput(text, grid.plan.cols[c]) });
      else skipped++;
    }
  }
  if (!edits.length) return toast("These cells can't be edited");
  const changed = editCells(tab, item, edits);
  toast(`${changed ? `Changed ${num(changed)} cell${changed === 1 ? "" : "s"}` : "No changes"}${skipped ? ` (${num(skipped)} can't be edited)` : ""}`, { duration: skipped ? 4000 : 1600 });
}

function deleteRows(tab, item, rows) {
  const ed = editState(tab);
  if (ed.busy) return;
  rows = rows.filter((r) => item.rows.includes(r) && !ed.dels.has(r));
  if (!rows.length) return;
  const removed = []; // rows that were never in the table simply go away
  for (const row of rows) {
    if (ed.news.has(row)) {
      removed.push({ row, index: item.rows.indexOf(row) });
      ed.news.delete(row);
    } else ed.dels.add(row);
  }
  for (const r of [...removed].sort((a, b) => b.index - a.index)) item.rows.splice(r.index, 1);
  ed.undo.push({ type: "delete", rows: rows.filter((r) => ed.dels.has(r)), removed });
  afterChange(tab, item, removed.length > 0);
}

function addRow(tab, item) {
  if (!onScreen(tab)) return;
  const ed = editState(tab);
  if (ed.busy) return;
  const row = new Array(item.columns.length).fill(undefined);
  item.rows.push(row);
  ed.news.add(row);
  ed.undo.push({ type: "insert", row });
  afterChange(tab, item, true);
  grid.showRow(row);
  grid.select(grid.sel?.fr ?? 0, grid.firstEditable(row));
  grid.focus();
}

/** Take back the newest change that hasn't been applied. */
function undoChange(tab, item) {
  const ed = editState(tab);
  if (ed.busy) return;
  const u = ed.undo.pop();
  if (!u) return;
  if (u.type === "edit") {
    setCell(ed, u.row, u.c, u.prev);
    afterChange(tab, item);
    if (onScreen(tab)) grid.showRow(u.row);
  } else if (u.type === "cells") {
    for (let i = u.cells.length - 1; i >= 0; i--) setCell(ed, u.cells[i].row, u.cells[i].c, u.cells[i].prev);
    afterChange(tab, item);
    if (onScreen(tab)) {
      grid.showRow(u.cells[0].row);
      grid.reportSelection();
    }
  } else if (u.type === "delete") {
    for (const row of u.rows) ed.dels.delete(row);
    for (const r of [...u.removed].sort((a, b) => a.index - b.index)) {
      item.rows.splice(Math.min(r.index, item.rows.length), 0, r.row);
      ed.news.add(r.row);
    }
    afterChange(tab, item, u.removed.length > 0);
    const first = u.rows[0] || u.removed[0]?.row;
    if (first && onScreen(tab)) grid.showRow(first);
  } else {
    const i = item.rows.indexOf(u.row);
    if (i >= 0) item.rows.splice(i, 1);
    ed.news.delete(u.row);
    afterChange(tab, item, true);
  }
}

/** Put every row back as the table has it. */
function discardChanges(tab, item, redraw = true) {
  const ed = editState(tab);
  for (const [row, o] of ed.orig) for (const [c, v] of o) row[c] = v;
  if (ed.news.size) {
    const keep = item.rows.filter((r) => !ed.news.has(r));
    item.rows.length = 0;
    for (const r of keep) item.rows.push(r);
  }
  resetEdits(ed);
  if (redraw) afterChange(tab, item, true);
}

function resetEdits(ed) {
  ed.orig = new Map();
  ed.news = new Set();
  ed.dels = new Set();
  ed.undo = [];
  ed.marks = new WeakMap();
  if (grid) grid.marks = ed.marks;
}

/** Copy a row just read from the table into the result row. */
function refreshRow(plan, row, fresh) {
  if (!fresh) return false;
  resultColumns(plan).forEach((rc, i) => (row[rc.idx] = fresh[i]));
  return true;
}

/**
 * Write everything that is pending, in one transaction: all of it, or (if the server
 * refuses any part) none of it, with the row at fault shown.
 */
async function applyChanges(tab, item) {
  const ed = editState(tab), plan = ed.plan;
  if (ed.busy) return;
  if (onScreen(tab)) grid.commitEdit(); // a cell still being typed in counts
  if (!pendingCount(tab)) return toast("There are no changes to apply.");
  if (onScreen(tab)) grid.commitEdit();
  const keyAsInTable = (row) => {
    const o = ed.orig.get(row);
    return Object.fromEntries(plan.pk.map((k) => [k.name, o?.has(k.idx) ? o.get(k.idx) : row[k.idx]]));
  };
  // Deletes, then edits, then new rows (so a key that is freed can be used again).
  const statements = [], owner = [], reads = [];
  const add = (row, sql) => { statements.push(sql); owner.push(row); };
  const deletes = [...ed.dels];
  for (const row of deletes) add(row, deleteSql(plan, keyAsInTable(row)));
  const edits = [...ed.orig].filter(([row]) => !ed.dels.has(row));
  for (const [row, o] of edits) {
    add(row, updateRowSql(plan, keyAsInTable(row), Object.fromEntries([...o.keys()].map((c) => [plan.cols[c].name, row[c]]))));
    add(row, selectRowSql(plan, keyOf(plan, row)));
    reads.push(row);
  }
  const inserts = [...ed.news];
  let unread = 0;
  for (const row of inserts) {
    const values = {};
    plan.cols.forEach((col, i) => { if (col && row[i] !== undefined) values[col.name] = row[i]; });
    const ins = insertSql(plan, values);
    for (const sql of ins.statements) add(row, sql);
    if (ins.readBack) reads.push(row);
    else unread++;
  }
  if (deletes.length) {
    const n = deletes.length;
    const ok = await dialog({ title: `Apply, deleting ${n === 1 ? "1 row" : `${num(n)} rows`}?`, message: `${n === 1 ? "The row is" : "The rows are"} deleted from ${plan.table.name}${statements.length > n ? ", along with your other changes" : ""}. This can't be undone.`, ok: "Apply", danger: true });
    if (!ok) return;
  }
  ed.busy = true;
  drawTools(tab, item);
  let results;
  try {
    results = await api.modify(editSession(tab), tab.connection, tab.database, statements);
  } catch (e) {
    ed.busy = false;
    // "#3\n…": the statement that failed. Nothing was written.
    const m = /^#(\d+)\n([\s\S]*)$/.exec(errText(e));
    const row = m ? owner[+m[1]] : null;
    if (onScreen(tab)) {
      drawTools(tab, item);
      if (row) grid.showRow(row);
    }
    return toast(`Nothing was applied. ${row ? "The selected row was refused: " : ""}${m ? m[2] : errText(e)}`, { error: true, duration: 12000 });
  }
  ed.busy = false;
  // Rows read back after the change show what the table now holds (defaults, triggers).
  const fresh = results.filter((i) => i.kind === "rows");
  reads.forEach((row, i) => refreshRow(plan, row, fresh[i]?.rows[0]));
  for (const row of inserts) for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = null;
  if (deletes.length) {
    const gone = new Set(deletes);
    const keep = item.rows.filter((r) => !gone.has(r));
    item.rows.length = 0;
    for (const r of keep) item.rows.push(r);
  }
  item.total += inserts.length - deletes.length;
  const n = deletes.length + edits.length + inserts.length;
  resetEdits(ed);
  afterChange(tab, item, true);
  if (onScreen(tab)) {
    const t = $("result-tabs").querySelector(".rtab.active .count");
    if (t && !grid.filterText) t.textContent = num(item.total);
  }
  toast(`Applied ${n === 1 ? "1 change" : `${num(n)} changes`}${unread ? ". Run the query again to see the values the server filled in." : ""}`, unread ? { duration: 7000 } : {});
}

function messagesHtml(res, sets) {
  let n = 0;
  const lines = res.items.map((it) => {
    if (it.kind === "rows") {
      n++;
      const cut = it.total > it.rows.length;
      return `<div class="msg rows" data-view="${res.items.indexOf(it)}">${icon("table")}<span><a class="link">${sets.length > 1 ? `Result ${n}` : "Result"}</a>: ${it.incomplete ? `the first ${num(it.rows.length)} row${it.rows.length === 1 ? "" : "s"} (stopped before the rest arrived)` : `${num(it.total)} row${it.total === 1 ? "" : "s"}${cut ? ` (showing the first ${num(it.rows.length)})` : ""}`}</span></div>`;
    }
    if (it.kind === "error") return `<div class="msg error">${icon("warning")}<span>${it.line ? `<a class="link" data-line="${it.line}">Line ${it.line}</a>\n` : ""}${esc(it.text)}</span></div>`;
    return `<div class="msg">${icon("check")}<span>${esc(it.text)}</span></div>`;
  });
  const when = new Date(res.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
  return `<div class="messages">${lines.join("")}<div class="msg foot">Finished at ${esc(when)} in ${esc(duration(res.elapsedMs))}.</div></div>`;
}

function showSelection(info) {
  const el = $("st-sel");
  if (!info || info.cells < 2) return (el.textContent = "");
  const fmt = (x) => (Number.isInteger(x) ? num(x) : x.toLocaleString(undefined, { maximumFractionDigits: 4 }));
  let t = `${num(info.rows)} × ${num(info.cols)} selected`;
  if (info.summing) t += " · Sum …";
  // (The count says how many numbers went into the sum, when not every cell is one.)
  else if (info.numbers) t += `${info.numbers < info.cells ? ` · Count ${num(info.numbers)}` : ""} · Sum ${fmt(info.sum)} · Avg ${fmt(info.avg)}`;
  el.textContent = t;
}

async function copySelection(withHeaders) {
  if (!grid) return;
  const text = grid.copyText(withHeaders);
  if (!grid.sel) return;
  if (await copyText(text)) {
    const info = grid.selectionInfo();
    toast(info.cells === 1 ? "Copied" : `Copied ${num(info.rows)} row${info.rows === 1 ? "" : "s"}`, { duration: 1400 });
  }
}

function gridMenu(e, g) {
  const tab = activeTab();
  const s = g.sel;
  const kind = kindOf(tab.connection);
  showMenu(
    [
      { label: "Copy", icon: "copy", kbd: `${MOD}C`, disabled: !s, action: () => copySelection(false) },
      { label: "Copy with Headers", kbd: `${MOD}Shift+C`, disabled: !s, action: () => copySelection(true) },
      { label: "Copy as INSERT", disabled: !s, action: async () => { if (await copyText(g.copyInserts(kind))) toast("Copied as INSERT statements", { duration: 1600 }); } },
      { label: "Copy Column Name", disabled: !s, action: () => copyText(g.columns[s.fc].name) },
      { sep: true },
      { label: "Select All", kbd: `${MOD}A`, action: () => g.selectAll() },
      ...(g.plan
        ? [
            { sep: true },
            { label: "Edit Cell", icon: "pencil", kbd: "F2", disabled: !s || !g.canEdit(g.row(s.fr), s.fc), action: () => g.startEdit(s.fr, s.fc) },
            { label: "Paste", kbd: `${MOD}V`, disabled: !s, action: () => pasteFromClipboard(tab, tab.result.items[tab.view]) },
            { label: "Set to NULL", kbd: `${MOD}Delete`, disabled: !s, action: () => { clearCells(tab, tab.result.items[tab.view]); g.focus(); } },
            { label: "Add Row", icon: "plus", action: () => addRow(tab, tab.result.items[tab.view]) },
            { label: g.selectedRows().length > 1 ? `Delete ${g.selectedRows().length} Rows` : "Delete Row", icon: "trash", danger: true, disabled: !g.selectedRows().length, action: () => deleteRows(tab, tab.result.items[tab.view], g.selectedRows()) },
            { label: `Apply${pendingCount(tab) ? ` ${num(pendingCount(tab))} Change${pendingCount(tab) === 1 ? "" : "s"}` : ""}`, icon: "check", disabled: !pendingCount(tab), action: () => applyChanges(tab, tab.result.items[tab.view]) },
          ]
        : []),
      { sep: true },
      { label: "Export…", icon: "download", action: () => exportMenu({ x: e.clientX, y: e.clientY }) },
    ],
    { x: e.clientX, y: e.clientY }
  );
}

/** The export menu. With several cells selected it offers them as well as every row. */
function exportMenu(anchor) {
  if (!grid) return;
  const tab = activeTab();
  const kind = kindOf(tab.connection);
  const base = tab.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "result";
  const sel = grid.selectionInfo();
  const choice = !!sel && sel.cells > 1;
  let part = false; // export only the selected cells
  const range = () => (choice && part ? grid.range() : undefined);
  const count = () => (choice && part ? sel.rows : grid.count);
  const rowsText = (n) => `${num(n)} row${n === 1 ? "" : "s"}`;
  const header = () => (choice && part ? `Export ${num(sel.rows)} selected row${sel.rows === 1 ? "" : "s"}` : `Export ${rowsText(grid.count)}`);
  const save = async (format, ext) => {
    try {
      const n = count();
      let text = grid.exportText(format, kind, range());
      if (format === "csv") text = "﻿" + text; // so Excel reads it as UTF-8
      const path = await api.saveText(null, `${base}.${ext}`, text);
      if (path) toast(`Saved ${rowsText(n)}`);
    } catch (e) {
      toast(errText(e), { error: true });
    }
  };
  const saveExcel = async () => {
    try {
      const n = count();
      const t = grid.exportTable(range());
      const path = await api.exportXlsx(`${base}.xlsx`, t.columns, t.numeric, t.rows);
      if (path) toast(`Saved ${rowsText(n)} to Excel`);
    } catch (e) {
      toast(errText(e), { error: true, duration: 9000 });
    }
  };
  const pick = (on) => (menu) => {
    part = on;
    menu.querySelector(".mh").textContent = header();
  };
  showMenu(
    [
      ...(choice
        ? [
            { label: `All Rows (${num(grid.count)})`, radio: "scope", checked: true, action: pick(false) },
            { label: `Selection (${num(sel.rows)} × ${num(sel.cols)})`, radio: "scope", checked: false, action: pick(true) },
            { sep: true },
          ]
        : []),
      { header: header() },
      { label: "Excel (.xlsx)…", icon: "download", action: saveExcel },
      { label: "CSV…", action: () => save("csv", "csv") },
      { label: "Tab-Separated…", action: () => save("tsv", "tsv") },
      { label: "JSON…", action: () => save("json", "json") },
      { label: "SQL INSERT Statements…", action: () => save("sql", "sql") },
      { sep: true },
      { label: "Copy All with Headers", icon: "copy", action: async () => { grid.selectAll(); if (await copyText(grid.copyText(true))) toast(`Copied ${num(grid.count)} rows`, { duration: 1600 }); } },
    ],
    anchor,
    { alignRight: anchor.right !== undefined }
  );
}

function bindResults() {
  // Pressing a button in the result bar must not take focus out of a cell that is being
  // typed in: losing focus commits the cell, which redraws this bar, and the button under
  // the pointer would be gone before the click lands. The buttons commit the cell themselves.
  $("result-tools").addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) e.preventDefault();
  });
  $("result-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".rtab");
    const tab = activeTab();
    if (!b || !tab) return;
    tab.view = b.dataset.view === "messages" ? "messages" : +b.dataset.view;
    renderResults();
  });
  $("result-body").addEventListener("click", (e) => {
    const tab = activeTab();
    const line = e.target.closest("[data-line]");
    if (line) return gotoLine(cm, +line.dataset.line);
    const rows = e.target.closest(".msg.rows");
    if (rows && e.target.closest(".link")) {
      tab.view = +rows.dataset.view;
      renderResults();
    }
  });
  // Drag the bar between editor and results.
  $("split-resizer").addEventListener("mousedown", (e) => {
    e.preventDefault();
    const work = $("work").getBoundingClientRect();
    const top = $("editor-host").getBoundingClientRect().top;
    const avail = work.bottom - top - 28; // minus the status bar
    const move = (ev) => {
      settings.editorFrac = Math.max(0.12, Math.min(0.88, (ev.clientY - top) / avail));
      document.documentElement.style.setProperty("--editor-frac", settings.editorFrac);
      cm.refresh();
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("row-resizing");
      store.set("editorFrac", settings.editorFrac);
    };
    document.body.classList.add("row-resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
}

/* ------------------------------------------------------------------ */
/* Files                                                               */
/* ------------------------------------------------------------------ */
async function openScript() {
  try {
    const f = await api.openScript();
    if (!f) return;
    const existing = state.tabs.find((t) => t.path === f.path);
    if (existing) return activateTab(existing.id);
    const cur = activeTab();
    // An untouched empty tab is reused rather than left behind.
    if (cur && !cur.path && !cur.doc.getValue() && !cur.result) {
      cur.doc.setValue(f.content);
      cur.doc.clearHistory();
      Object.assign(cur, { path: f.path, title: f.name, cleanGen: cur.doc.changeGeneration() });
      renderTabs();
      setTitle();
      persistTabs();
    } else newTab({ sql: f.content, path: f.path, title: f.name });
  } catch (e) {
    toast(errText(e), { error: true });
  }
}

async function saveScript(as = false) {
  const tab = activeTab();
  if (!tab) return;
  try {
    const name = /\.\w+$/.test(tab.title) ? tab.title : `${tab.title}.sql`;
    const path = await api.saveText(as ? null : tab.path, name, tab.doc.getValue());
    if (!path) return;
    tab.path = path;
    tab.title = path.split(/[\\/]/).pop();
    tab.cleanGen = tab.doc.changeGeneration();
    renderTabs();
    setTitle();
    persistTabs();
    toast("Saved", { duration: 1400 });
  } catch (e) {
    toast(errText(e), { error: true });
  }
}

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */
function pushHistory(entry) {
  const list = store.get("history", []);
  entry.sql = entry.sql.slice(0, 20000);
  if (list[0]?.sql === entry.sql && list[0]?.connection === entry.connection) list.shift();
  list.unshift(entry);
  store.set("history", list.slice(0, 300));
}

function openHistory() {
  const list = store.get("history", []);
  const back = document.createElement("div");
  back.className = "modal-back settings-back";
  back.innerHTML = `<div class="modal history" role="dialog">
    <h3>Query History</h3>
    <div class="search"><span>${icon("search")}</span><input type="text" placeholder="Search past queries" spellcheck="false"></div>
    <div class="hist-list"></div>
    <div class="actions"><button class="btn" data-act="clear">Clear History</button><span class="spacer"></span><button class="btn primary" data-act="ok">Done</button></div></div>`;
  const listEl = back.querySelector(".hist-list"), input = back.querySelector("input");
  const close = () => {
    back.classList.add("closing");
    setTimeout(() => back.remove(), 170);
  };
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const shown = (q ? list.filter((h) => h.sql.toLowerCase().includes(q) || h.connName.toLowerCase().includes(q)) : list).slice(0, 200);
    listEl.innerHTML = shown.length
      ? shown
          .map((h) => {
            const d = new Date(h.at);
            const when = d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
            return `<div class="hist-row" data-i="${list.indexOf(h)}"><div class="hist-meta"><span class="st-dot ${h.ok ? "good" : "bad"}"></span><span>${esc(when)}</span><span>${esc(h.connName)}${h.database ? " · " + esc(h.database) : ""}</span><span>${esc(duration(h.ms))}</span></div><pre>${esc(h.sql.split("\n").slice(0, 4).join("\n"))}${h.sql.split("\n").length > 4 ? "\n…" : ""}</pre></div>`;
          })
          .join("")
      : `<div class="list-empty">${list.length ? "No past query matches." : "Queries you run appear here."}</div>`;
  };
  draw();
  input.addEventListener("input", draw);
  listEl.addEventListener("click", (e) => {
    const row = e.target.closest(".hist-row");
    if (!row) return;
    const h = list[+row.dataset.i];
    close();
    newTab({ connection: connById(h.connection) ? h.connection : undefined, database: h.database, sql: h.sql + "\n" });
  });
  back.addEventListener("mousedown", (e) => e.target === back && close());
  back.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") close();
  });
  back.querySelector('[data-act="ok"]').onclick = close;
  back.querySelector('[data-act="clear"]').onclick = () => {
    store.set("history", []);
    list.length = 0;
    draw();
  };
  document.body.appendChild(back);
  input.focus();
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */
function openSettings() {
  if (document.querySelector(".modal.settings")) return;
  const toggle = (name, label, on, hint = "") => `<label class="toggle-row"><span>${esc(label)}${hint ? `<span class="th">${esc(hint)}</span>` : ""}</span><input type="checkbox" name="${name}" ${on ? "checked" : ""}><span class="switch"></span></label>`;
  const seg = (name, options, value) => `<div class="seg">${options.map(([v, l]) => `<label class="${v === value ? "on" : ""}"><input type="radio" name="${name}" value="${v}" ${v === value ? "checked" : ""}>${esc(l)}</label>`).join("")}</div>`;
  const back = document.createElement("div");
  back.className = "modal-back settings-back";
  back.innerHTML = `<div class="modal settings" role="dialog">
    <h3>Settings</h3>
    <div class="set-sec">Appearance</div>
    ${toggle("themeAuto", "Automatic", settings.theme === "system", "Follow the system's light or dark setting.")}
    ${toggle("themeDark", "Dark Mode", darkActive())}
    <div class="set-sec">Editor</div>
    <div class="set-row"><span>Text size</span>${seg("fontSize", [[12, "12"], [13, "13"], [14, "14"], [15, "15"], [16, "16"], [18, "18"]], settings.fontSize)}</div>
    ${toggle("autoSuggest", "Suggest while typing", settings.autoSuggest, `Table and column names from the connected database. ${MOD}Space always works.`)}
    ${toggle("wrapLines", "Wrap long lines", settings.wrapLines)}
    <div class="set-sec">Objects</div>
    ${toggle("showDefaultSchema", "Show default schema names", settings.showDefaultSchema, "Put dbo. or public. in front of object names. Other schemas always show.")}
    <div class="set-sec">Results</div>
    <div class="set-row stack"><span>Rows to fetch<span class="th">Larger results are cut off at this many rows. With no limit, a very large result can use a lot of memory.</span></span>${seg("maxRows", [[1000, "1,000"], [10000, "10,000"], [50000, "50,000"], [200000, "200,000"], [500000, "500,000"], [0, "No limit"]], settings.maxRows)}</div>
    <div class="set-row stack"><span>Stop queries after<span class="th">A query still running by then is stopped, and the rows that have arrived are shown.</span></span>${seg("queryTimeout", [[60, "1 min"], [300, "5 min"], [900, "15 min"], [3600, "1 hour"], [0, "Never"]], settings.queryTimeout)}</div>
    ${toggle("copyHeaders", "Include column names when copying", settings.copyHeaders, `${MOD}Shift+C does the opposite of this setting.`)}
    <div class="set-sec">Queries</div>
    ${toggle("confirmClose", "Ask before closing an unsaved query", settings.confirmClose)}
    <div class="set-sec">Updates</div>
    ${toggle("autoUpdate", "Check for updates automatically", settings.autoUpdate, "Once a day, from Pear DB's GitHub releases. An update is only installed if it carries the developer's signature.")}
    <div class="set-row"><span>Pear DB ${esc(state.info.version)}<span class="th">SQL Server, PostgreSQL, MySQL, SQLite${state.info.odbc ? " and ODBC" : ""}. Passwords are kept in your system's keychain.</span></span><button type="button" class="btn" data-act="check-updates">Check Now</button></div>
    <div class="actions"><span class="spacer"></span><button class="btn" data-act="cancel">Cancel</button><button class="btn primary" data-act="ok">Save</button></div></div>`;
  // Changes show right away as a preview. They are kept by Save and undone by Cancel.
  const before = { ...settings };
  const changed = () => Object.keys(settings).filter((k) => settings[k] !== before[k]);
  const previewTheme = (t) => {
    settings.theme = t;
    clearTimeout(themeTimer);
    themeTimer = setTimeout(themeTransition, 240);
  };
  const close = (save) => {
    const keys = changed();
    if (save) {
      for (const k of keys) store.set(k, settings[k]);
      if (keys.length) toast("Settings saved");
    } else if (keys.length) {
      Object.assign(settings, before);
      if (keys.includes("theme")) {
        clearTimeout(themeTimer);
        themeTransition();
      } else applySettings();
      if (keys.includes("showDefaultSchema")) renderObjects();
    }
    back.classList.add("closing");
    setTimeout(() => back.remove(), 170);
  };
  back.addEventListener("change", (e) => {
    const t = e.target;
    if (t.name === "themeAuto") return previewTheme(t.checked ? "system" : darkActive() ? "dark" : "light");
    if (t.name === "themeDark") return previewTheme(t.checked ? "dark" : "light");
    if (t.type === "radio") {
      t.closest(".seg").querySelectorAll("label").forEach((l) => l.classList.toggle("on", l.contains(t)));
      settings[t.name] = +t.value;
    } else settings[t.name] = t.checked;
    applySettings();
    if (t.name === "showDefaultSchema") renderObjects();
  });
  back.addEventListener("mousedown", (e) => e.target === back && close(false));
  back.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") close(false);
    else if (e.key === "Enter" && e.target.tagName !== "INPUT" && !e.target.closest('[data-act="cancel"]')) close(true);
  });
  back.querySelector('[data-act="ok"]').onclick = () => close(true);
  back.querySelector('[data-act="cancel"]').onclick = () => close(false);
  const chk = back.querySelector('[data-act="check-updates"]');
  chk.onclick = () => {
    chk.disabled = true;
    chk.textContent = "Checking…";
    checkForUpdates(true).finally(() => { chk.disabled = false; chk.textContent = "Check Now"; });
  };
  document.body.appendChild(back);
  applySettings();
  back.querySelector('[data-act="ok"]').focus();
}

/* ------------------------------------------------------------------ */
/* Toolbar buttons, keyboard                                           */
/* ------------------------------------------------------------------ */
function updateCursor() {
  if (!cm) return;
  const c = cm.getCursor();
  const sel = cm.somethingSelected() ? cm.getSelection() : "";
  $("st-pos").textContent = `Ln ${c.line + 1}, Col ${c.ch + 1}${sel ? ` (${num(sel.length)} selected)` : ""}`;
  const tab = activeTab();
  if (tab) drawRunButton(tab);
}

function moreMenu() {
  showMenu(
    [
      { label: "Run Selection", icon: "play", kbd: `${MOD}E`, action: () => run({ selection: true }) },
      { label: "Run Everything", icon: "play", kbd: `${MOD}Shift+E`, action: () => run({ all: true }) },
      { label: "Run Current Statement", icon: "play", kbd: `${MOD}Shift+Enter`, action: () => run({ current: true }) },
      { sep: true },
      { label: "Find…", icon: "search", kbd: `${MOD}F`, action: () => cm.execCommand("findPersistent") },
      { label: "Replace…", kbd: state.info.os === "macos" ? "⌘⌥F" : "Ctrl+Shift+F", action: () => cm.execCommand("replace") },
      { label: "Comment or Uncomment", kbd: `${MOD}/`, action: () => cm.execCommand("toggleComment") },
      { sep: true },
      { label: "Save As…", icon: "save", kbd: `${MOD}Shift+S`, action: () => saveScript(true) },
      { sep: true },
      { label: "Settings…", icon: "gear", kbd: `${MOD},`, action: openSettings },
    ],
    $("btn-more").getBoundingClientRect(),
    { alignRight: true }
  );
}

function bindToolbar() {
  $("btn-run").onclick = () => (activeTab()?.running ? stop() : run());
  $("btn-conn").onclick = pickConnection;
  $("btn-db").onclick = pickDatabase;
  $("btn-reconnect").onclick = reconnect;
  $("btn-history").onclick = openHistory;
  $("btn-open").onclick = openScript;
  $("btn-save").onclick = () => saveScript(false);
  $("btn-more").onclick = moreMenu;
}

function bindKeys() {
  document.addEventListener(
    "keydown",
    (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const inDialog = !!document.querySelector(".modal-back");
      const stopEvent = () => { e.preventDefault(); e.stopPropagation(); };
      // Never let the web view reload, print or open its own find bar.
      if (key === "F5" || (mod && (key === "r" || key === "p"))) e.preventDefault();
      if (key === "F3" || key === "F7") e.preventDefault();
      if (inDialog || $("app").hidden) return;
      // Typing a query's name in its tab: the keys are the field's.
      if (e.target.closest?.(".tab-edit")) return;
      closeMenu();
      if ((key === "F5" && e.shiftKey) || (mod && key === ".")) { stopEvent(); return stop(); }
      if (mod && key === "Enter" && e.shiftKey) { stopEvent(); return run({ current: true }); }
      // Ctrl+E: the selected text (everything, when nothing is selected). Ctrl+Shift+E: always everything.
      if (mod && key.toLowerCase() === "e" && !e.altKey) { stopEvent(); return run(e.shiftKey ? { all: true } : {}); }
      if (mod && (key === "t" || key === "n")) { stopEvent(); return newTab({}); }
      if (mod && key === "w") { stopEvent(); return closeTab(state.active); }
      if (mod && key === "s") { stopEvent(); return saveScript(e.shiftKey); }
      if (mod && key === "o") { stopEvent(); return openScript(); }
      if (mod && key === ",") { stopEvent(); return openSettings(); }
      if (mod && key === "p") { stopEvent(); $("search").focus(); return $("search").select(); }
      if (mod && e.shiftKey && (key === "PageUp" || key === "PageDown")) { stopEvent(); return nudgeTab(activeTab(), key === "PageUp" ? -1 : 1); }
      if (e.ctrlKey && key === "Tab") {
        stopEvent();
        const i = state.tabs.findIndex((t) => t.id === state.active);
        return activateTab(state.tabs[(i + (e.shiftKey ? -1 : 1) + state.tabs.length) % state.tabs.length].id);
      }
      if (mod && /^[1-9]$/.test(key) && state.tabs[+key - 1]) { stopEvent(); return activateTab(state.tabs[+key - 1].id); }
      if (key === "F6") {
        stopEvent();
        if (cm.hasFocus() && grid) grid.focus();
        else cm.focus();
      }
    },
    true
  );
  // The web view's own right-click menu only where it's useful: text fields and the editor.
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("input, textarea, .CodeMirror, pre.value")) e.preventDefault();
  });
  window.addEventListener("beforeunload", () => persistTabs(true));
}

/* ------------------------------------------------------------------ */
/* Updates (from GitHub releases; the app checks the signature)        */
/* ------------------------------------------------------------------ */
let updateChecking = null;
/** Look for a newer version; it downloads in the background. `manual`: say what was found. */
function checkForUpdates(manual = false) {
  if (updateChecking) return updateChecking;
  updateChecking = (async () => {
    try {
      const st = await api.checkForUpdate();
      renderUpdateBanner(st);
      if (manual) toast(st.ready ? `Pear DB ${st.ready.version} is ready to install.` : `Pear DB ${st.current} is the latest version.`);
    } catch (e) {
      if (manual) toast(errText(e), { error: true });
    } finally {
      updateChecking = null;
    }
  })();
  return updateChecking;
}

/** A downloaded update shows at the top of the object list until it is installed. */
function renderUpdateBanner(st) {
  const host = $("update-banner");
  const box = host.querySelector(".upd-banner");
  const r = st?.ready;
  if (!r) {
    // Nothing waiting: it folds away (and is emptied once it has).
    if (!host.classList.contains("collapsed")) {
      host.classList.add("collapsed");
      setTimeout(() => { if (host.classList.contains("collapsed")) box.innerHTML = ""; }, 300);
    }
    return;
  }
  host.dataset.notes = r.notesUrl;
  box.innerHTML = `<div class="upd-text"><div class="upd-title">Pear DB ${esc(r.version)} is ready</div><div class="upd-sub">${st.canApply ? `<a data-upd="notes">What's new</a>` : `This copy can't replace itself. <a data-upd="notes">Download it</a>`}</div></div>${st.canApply ? `<button class="btn primary" data-upd="restart">Restart</button>` : ""}`;
  // It grows in, pushing what is under it down (as Pear Mail's banners do).
  if (host.classList.contains("collapsed")) {
    void host.offsetHeight; // start shut
    host.classList.remove("collapsed");
  }
}

function bindUpdates() {
  $("update-banner").addEventListener("click", async (e) => {
    const act = e.target.closest("[data-upd]")?.dataset.upd;
    if (!act) return;
    if (act === "notes") return api.openReleasePage($("update-banner").dataset.notes).catch((err) => toast(errText(err), { error: true }));
    // Restarting ends every query and drops changes that haven't been applied: ask first.
    if (state.tabs.some((t) => t.running)) return toast("A query is still running. Stop it, or wait for it, then restart to update.", { duration: 6000 });
    for (const t of state.tabs) if (!(await okToDiscard(t, `Restarting closes “${t.title}” and its result.`))) return;
    try {
      persistTabs(true);
      await api.restartToUpdate();
    } catch (err) {
      toast(errText(err), { error: true, duration: 8000 });
    }
  });
  // An update fetched earlier in this run is still waiting.
  api.updateStatus().then(renderUpdateBanner).catch(() => {});
  setTimeout(() => { if (settings.autoUpdate) checkForUpdates(); }, 30000);
  setInterval(() => { if (settings.autoUpdate) checkForUpdates(); }, 24 * 3600 * 1000);
}

/* ------------------------------------------------------------------ */
/* First launch                                                        */
/* ------------------------------------------------------------------ */
function showWelcome() {
  splashDone();
  $("app").hidden = true;
  $("welcome").hidden = false;
  $("welcome-note").textContent = "Passwords are stored securely in your system's keychain.";
  connectionFlow($("welcome-host"), {
    info: state.info,
    heading: "Welcome to Pear DB",
    sub: "Add your first connection. Choose the kind of database to connect to.",
    onSaved: async (saved) => {
      $("welcome").hidden = true;
      $("welcome-host").innerHTML = "";
      state.conns = await api.connections();
      start(saved.id);
    },
  });
}

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */
const bootStarted = performance.now();
let splashGone = false;
function splashDone() {
  if (splashGone) return;
  splashGone = true;
  const wait = Math.max(0, 600 - (performance.now() - bootStarted)); // let the icon register
  setTimeout(() => {
    const s = $("splash");
    if (!s) return;
    s.classList.add("hide");
    setTimeout(() => s.remove(), 600);
  }, wait);
}

let started = false;
function start(openConn = null) {
  $("welcome").hidden = true;
  $("app").hidden = false;
  if (!started) {
    started = true;
    cm = createEditor($("editor-host"), {
      onChange: () => {
        persistTabs();
        const t = activeTab();
        // Only tabs backed by a file show a "changed" dot; redraw when that flips.
        if (t?.path && isDirty(t) !== !!t.dirtyShown) {
          t.dirtyShown = isDirty(t);
          renderTabs();
        }
      },
      onCursor: updateCursor,
      autoSuggest: () => settings.autoSuggest,
      completion: completionEnv,
    });
    bindObjects();
    bindUpdates();
    bindTabs();
    bindToolbar();
    bindResults();
    bindKeys();
    // Restore the query tabs from last time.
    const saved = store.get("tabs", []);
    state.tabs = saved.map((t) => makeTab(t));
    if (!state.tabs.length) state.tabs.push(makeTab({ connection: openConn || state.conns[0]?.id }));
  }
  applySettings();
  activateTab(store.get("activeTab", null));
  // A connection that was just added: the current query uses it if it has none.
  const first = activeTab();
  if (openConn && first && !connById(first.connection)) setTabConnection(first, openConn, null);
  splashDone();
  requestAnimationFrame(() => cm.refresh());
}

async function boot() {
  setTimeout(splashDone, 3500); // never keep the splash up for long
  fillStaticIcons();
  applySettings();
  syncNativeTheme();
  // The window starts hidden while its saved size/position is restored; show it now.
  (async () => { try { const w = appWindow(); await w.show(); await w.setFocus(); } catch {} })();
  try {
    state.info = await api.appInfo();
  } catch {}
  MOD = state.info.os === "macos" ? "⌘" : "Ctrl+";
  document.documentElement.dataset.os = state.info.os;
  try {
    state.conns = await api.connections();
  } catch (e) {
    toast(errText(e), { error: true });
  }
  if (state.conns.length) start();
  else showWelcome();
}

boot();
