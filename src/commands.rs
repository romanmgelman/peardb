//! What the UI can ask for: saved connections, running scripts, schema questions, files.
use crate::db::{self, Conn, Meta};
use crate::model::*;
use crate::store;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

type CmdResult<T> = Result<T, String>;

/// A database session: one editor tab's connection, or the one the schema browser uses.
/// The connection is opened on first use and reopened if it is lost.
pub struct Session {
    connection: String,
    /// The database the session is in (follows `USE` statements).
    database: Mutex<Option<String>>,
    conn: tokio::sync::Mutex<Option<Conn>>,
    running: Mutex<Option<tokio::task::AbortHandle>>,
    /// A way to stop the running statement without dropping the connection, where the
    /// engine has one.
    canceller: Mutex<Option<db::Canceller>>,
    /// Rows the running script has received so far (for the live count while it runs).
    progress: Arc<std::sync::atomic::AtomicU64>,
}

#[derive(Default)]
pub struct AppState {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

impl AppState {
    /// The session with this key, replaced by a fresh one if it was for another
    /// connection or database.
    fn session(&self, key: &str, connection: &str, database: Option<String>) -> Arc<Session> {
        let database = database.filter(|d| !d.is_empty());
        let mut map = self.sessions.lock().unwrap();
        if let Some(s) = map.get(key) {
            if s.connection == connection && *s.database.lock().unwrap() == database {
                return s.clone();
            }
        }
        let s = Arc::new(Session { connection: connection.to_string(), database: Mutex::new(database), conn: Default::default(), running: Default::default(), canceller: Default::default(), progress: Default::default() });
        map.insert(key.to_string(), s.clone());
        s
    }

    /// Forget every session of a connection (it was edited or removed). Their database
    /// connections close as soon as nothing is running on them.
    fn drop_connection(&self, connection: &str) {
        let mut map = self.sessions.lock().unwrap();
        map.retain(|_, s| {
            if s.connection == connection {
                if let Some(h) = s.running.lock().unwrap().take() {
                    h.abort();
                }
                false
            } else {
                true
            }
        });
    }
}

async fn open(session: &Session) -> CmdResult<Conn> {
    let cfg = store::find(&session.connection).ok_or("This connection no longer exists.")?;
    let password = store::get_password(&cfg.id);
    let database = session.database.lock().unwrap().clone();
    Conn::connect(&cfg, &password, database.as_deref()).await.map_err(|e| e.message)
}

/* ---------------------------------------------------------------- */
/* Saved connections                                                */
/* ---------------------------------------------------------------- */

#[tauri::command]
pub fn list_connections() -> Vec<ConnectionConfig> {
    store::load()
}

/// Add or update a connection. `password`: `None` keeps the saved one.
#[tauri::command]
pub fn save_connection(state: State<'_, AppState>, mut config: ConnectionConfig, password: Option<String>) -> CmdResult<ConnectionConfig> {
    let mut list = store::load();
    if config.id.is_empty() {
        config.id = store::new_id();
    }
    config.name = config.label();
    if let Some(p) = password {
        store::set_password(&config.id, &p)?;
    }
    match list.iter_mut().find(|c| c.id == config.id) {
        Some(existing) => *existing = config.clone(),
        None => list.push(config.clone()),
    }
    store::save(&list)?;
    state.drop_connection(&config.id);
    Ok(config)
}

#[tauri::command]
pub fn delete_connection(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let mut list = store::load();
    list.retain(|c| c.id != id);
    store::save(&list)?;
    store::delete_password(&id);
    state.drop_connection(&id);
    Ok(())
}

#[tauri::command]
pub fn reorder_connections(order: Vec<String>) -> CmdResult<()> {
    let mut list = store::load();
    list.sort_by_key(|c| order.iter().position(|id| *id == c.id).unwrap_or(usize::MAX));
    store::save(&list)
}

/// Whether a password is saved for a connection (the password itself never leaves the
/// keychain for the UI).
#[tauri::command]
pub fn has_password(id: String) -> bool {
    !id.is_empty() && !store::get_password(&id).is_empty()
}

/// Close a connection's sessions (they reopen on next use).
#[tauri::command]
pub fn disconnect(state: State<'_, AppState>, connection: String) {
    state.drop_connection(&connection);
}

/// Try a connection that may not be saved yet. Returns the server's version line.
#[tauri::command]
pub async fn test_connection(config: ConnectionConfig, password: Option<String>) -> CmdResult<String> {
    let password = password.unwrap_or_else(|| if config.id.is_empty() { String::new() } else { store::get_password(&config.id) });
    let mut conn = Conn::connect(&config, &password, None).await.map_err(|e| e.message)?;
    let v = conn.meta(&Meta::Version).await.map_err(|e| e.message)?;
    Ok(v.as_str().unwrap_or("Connected").to_string())
}

/* ---------------------------------------------------------------- */
/* Running scripts                                                  */
/* ---------------------------------------------------------------- */

#[tauri::command]
pub async fn execute(state: State<'_, AppState>, session: String, connection: String, database: Option<String>, sql: String, max_rows: Option<usize>, timeout_secs: Option<u64>) -> CmdResult<ExecResult> {
    let slot = state.session(&session, &connection, database);
    // 0 rows means no limit; 0 seconds means no time limit.
    let max_rows = match max_rows.unwrap_or(50_000) {
        0 => usize::MAX,
        n => n,
    };
    let timeout = timeout_secs.filter(|s| *s > 0).map(std::time::Duration::from_secs);
    let s = slot.clone();
    // A task of its own, so Stop can abort it. An aborted task drops its connection
    // (it may be mid-reply); the session reconnects on next use.
    let task = tokio::spawn(async move {
        let mut guard = s.conn.lock().await;
        let mut conn = match guard.take() {
            Some(c) => c,
            None => open(&s).await?,
        };
        *s.canceller.lock().unwrap() = conn.canceller();
        let started = std::time::Instant::now();
        s.progress.store(0, std::sync::atomic::Ordering::Relaxed);
        let limits = Limits { max_rows, deadline: timeout.map(|t| started + t), progress: Some(s.progress.clone()) };
        let (mut items, timed_out) = conn.execute_limited(&sql, limits).await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let canceller = s.canceller.lock().unwrap().take();
        if timed_out {
            // The connection is in the middle of a reply: it isn't kept. Where the server
            // can be told to stop the statement, tell it, so it doesn't run on unattended.
            if let (Some(c), Some(cfg)) = (canceller, store::find(&s.connection)) {
                let _ = db::cancel(c, &cfg, &store::get_password(&cfg.id)).await;
            }
            drop(conn);
            let kept = items.iter().any(|i| matches!(i, Item::Rows { incomplete: true, .. }));
            items.push(Item::Error {
                text: format!(
                    "Stopped after {}: the time limit in Settings was reached.{}\nThe query's connection was closed, so temporary tables and any open transaction in this tab are gone.",
                    span(timeout.unwrap_or_default()),
                    if kept { " The rows that had arrived are shown." } else { "" }
                ),
                line: None,
            });
            return Ok(ExecResult { items, elapsed_ms, database: None, timed_out: true });
        }
        // Asking where we are doubles as a health check: a dead connection isn't kept.
        let database = match conn.current_database().await {
            Ok(db) => {
                if db.is_some() {
                    *s.database.lock().unwrap() = db.clone();
                }
                *guard = Some(conn);
                db
            }
            Err(_) => None,
        };
        Ok::<_, String>(ExecResult { items, elapsed_ms, database, timed_out: false })
    });
    *slot.running.lock().unwrap() = Some(task.abort_handle());
    let result = task.await;
    *slot.running.lock().unwrap() = None;
    *slot.canceller.lock().unwrap() = None;
    match result {
        Ok(r) => r,
        Err(e) if e.is_cancelled() => Err("Cancelled.".into()),
        Err(e) => Err(format!("The query stopped unexpectedly: {e}")),
    }
}

/// "45 seconds", "5 minutes", "1 hour"
fn span(d: std::time::Duration) -> String {
    let s = d.as_secs();
    let (n, unit) = if s >= 3600 && s % 3600 == 0 {
        (s / 3600, "hour")
    } else if s >= 60 && s % 60 == 0 {
        (s / 60, "minute")
    } else {
        (s, "second")
    };
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

/// Apply data changes made in the results grid (see `Conn::modify`). Callers pass a
/// session of their own ("edit:…"), never a query tab's: a transaction the user has open
/// in the tab must not be committed or rolled back by an edit.
#[tauri::command]
pub async fn modify(state: State<'_, AppState>, session: String, connection: String, database: Option<String>, statements: Vec<String>, expect_one: bool) -> CmdResult<Vec<Item>> {
    let s = state.session(&session, &connection, database);
    let mut guard = s.conn.lock().await;
    let mut conn = match guard.take() {
        Some(c) => c,
        None => open(&s).await?,
    };
    let result = conn.modify(&statements, expect_one).await;
    if conn.current_database().await.is_ok() {
        *guard = Some(conn);
    }
    result.map_err(|e| e.message)
}

/// Rows the script running in a session has received so far.
#[tauri::command]
pub fn query_progress(state: State<'_, AppState>, session: String) -> u64 {
    state.sessions.lock().unwrap().get(&session).map(|s| s.progress.load(std::sync::atomic::Ordering::Relaxed)).unwrap_or(0)
}

/// Stop the script running in a session. First politely (the server cancels the
/// statement, the session survives) where the engine can; `force` or other engines: by
/// dropping the connection. Returns "cancel" or "abort" for what was done, "" if idle.
#[tauri::command]
pub async fn cancel(state: State<'_, AppState>, session: String, force: bool) -> CmdResult<&'static str> {
    let Some(s) = state.sessions.lock().unwrap().get(&session).cloned() else { return Ok("") };
    let canceller = s.canceller.lock().unwrap().clone();
    if let (Some(c), false) = (canceller, force) {
        if let Some(cfg) = store::find(&s.connection) {
            let password = store::get_password(&cfg.id);
            if db::cancel(c, &cfg, &password).await.is_ok() {
                return Ok("cancel");
            }
        }
    }
    let running = s.running.lock().unwrap().take();
    Ok(match running {
        Some(h) => {
            h.abort();
            "abort"
        }
        None => "",
    })
}

#[tauri::command]
pub fn close_session(state: State<'_, AppState>, session: String) {
    if let Some(s) = state.sessions.lock().unwrap().remove(&session) {
        if let Some(h) = s.running.lock().unwrap().take() {
            h.abort();
        }
    }
}

/* ---------------------------------------------------------------- */
/* Schema                                                           */
/* ---------------------------------------------------------------- */

/// Ask the browser session of (connection, database) a schema question. A connection that
/// went stale while idle is reopened once.
async fn meta(state: &AppState, connection: &str, database: Option<String>, m: Meta) -> CmdResult<Value> {
    let key = format!("browse:{connection}:{}", database.clone().unwrap_or_default());
    let s = state.session(&key, connection, database);
    let mut guard = s.conn.lock().await;
    if let Some(mut conn) = guard.take() {
        if let Ok(v) = conn.meta(&m).await {
            *guard = Some(conn);
            return Ok(v);
        }
    }
    let mut conn = open(&s).await?;
    let result = conn.meta(&m).await.map_err(|e| e.message);
    *guard = Some(conn);
    result
}

#[tauri::command]
pub async fn list_databases(state: State<'_, AppState>, connection: String) -> CmdResult<Value> {
    meta(&state, &connection, None, Meta::Databases).await
}

#[tauri::command]
pub async fn list_objects(state: State<'_, AppState>, connection: String, database: Option<String>) -> CmdResult<Value> {
    meta(&state, &connection, database, Meta::Objects).await
}

#[tauri::command]
pub async fn list_columns(state: State<'_, AppState>, connection: String, database: Option<String>, schema: String, name: String) -> CmdResult<Value> {
    meta(&state, &connection, database, Meta::Columns { schema, name }).await
}

#[tauri::command]
pub async fn completion(state: State<'_, AppState>, connection: String, database: Option<String>, other: Option<String>) -> CmdResult<Value> {
    meta(&state, &connection, database, Meta::Completion { database: other }).await
}

#[tauri::command]
pub async fn object_ddl(state: State<'_, AppState>, connection: String, database: Option<String>, schema: String, name: String, kind: String) -> CmdResult<Value> {
    meta(&state, &connection, database, Meta::Ddl { schema, name, kind }).await
}

/* ---------------------------------------------------------------- */
/* App and files                                                    */
/* ---------------------------------------------------------------- */

#[derive(Serialize)]
pub struct AppInfo {
    os: &'static str,
    odbc: bool,
    version: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo { os: std::env::consts::OS, odbc: cfg!(feature = "odbc"), version: env!("CARGO_PKG_VERSION") }
}

#[derive(Serialize)]
pub struct OdbcSource {
    name: String,
    driver: String,
}

/// ODBC data sources set up on this computer.
#[tauri::command]
pub async fn odbc_sources() -> Vec<OdbcSource> {
    #[cfg(feature = "odbc")]
    {
        tokio::task::spawn_blocking(|| db::odbc::data_sources().into_iter().map(|(name, driver)| OdbcSource { name, driver }).collect()).await.unwrap_or_default()
    }
    #[cfg(not(feature = "odbc"))]
    Vec::new()
}

/// Choose a SQLite file: an existing one, or (`create`) where to put a new one.
#[tauri::command]
pub async fn pick_database_file(app: AppHandle, create: bool) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        let d = app.dialog().file().add_filter("SQLite database", &["db", "sqlite", "sqlite3", "db3"]).add_filter("All files", &["*"]);
        let picked = if create { d.set_file_name("database.db").blocking_save_file() } else { d.blocking_pick_file() };
        picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string())
    })
    .await
    .ok()
    .flatten()
}

#[derive(Serialize)]
pub struct OpenedFile {
    path: String,
    name: String,
    content: String,
}

/// Text of a script file: UTF-8, or the UTF-16 that SQL Server's tools like to save.
fn decode(bytes: &[u8]) -> String {
    let utf16 = |b: &[u8], le: bool| {
        let units: Vec<u16> = b.chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).collect();
        String::from_utf16_lossy(&units)
    };
    match bytes {
        [0xFF, 0xFE, rest @ ..] => utf16(rest, true),
        [0xFE, 0xFF, rest @ ..] => utf16(rest, false),
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

#[tauri::command]
pub async fn open_script(app: AppHandle) -> CmdResult<Option<OpenedFile>> {
    tokio::task::spawn_blocking(move || {
        let picked = app.dialog().file().add_filter("SQL scripts", &["sql", "txt"]).add_filter("All files", &["*"]).blocking_pick_file();
        let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
        let bytes = std::fs::read(&path).map_err(|e| format!("Couldn't open the file: {e}"))?;
        if bytes.len() > 20 * 1024 * 1024 {
            return Err("That file is too large to open in the editor (over 20 MB).".to_string());
        }
        Ok(Some(OpenedFile { name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), path: path.to_string_lossy().to_string(), content: decode(&bytes).replace("\r\n", "\n") }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Write text to `path`, or ask where (suggesting `name`). Returns the path written, or
/// `None` if the user cancelled.
#[tauri::command]
pub async fn save_text(app: AppHandle, path: Option<String>, name: String, content: String) -> CmdResult<Option<String>> {
    tokio::task::spawn_blocking(move || {
        let target = match path.filter(|p| !p.is_empty()) {
            Some(p) => std::path::PathBuf::from(p),
            None => {
                let ext = std::path::Path::new(&name).extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_else(|| "txt".into());
                let picked = app.dialog().file().set_file_name(&name).add_filter(ext.to_uppercase(), &[ext.as_str()]).add_filter("All files", &["*"]).blocking_save_file();
                match picked.and_then(|p| p.into_path().ok()) {
                    Some(p) => p,
                    None => return Ok(None),
                }
            }
        };
        // Windows tools expect CRLF; everything else LF.
        let content = if cfg!(windows) { content.replace("\r\n", "\n").replace('\n', "\r\n") } else { content };
        std::fs::write(&target, content).map_err(|e| format!("Couldn't save the file: {e}"))?;
        Ok(Some(target.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ---------------------------------------------------------------- */
/* Updates                                                          */
/* ---------------------------------------------------------------- */

/// Current version and any downloaded, verified update.
#[tauri::command]
pub fn update_status() -> crate::updater::UpdateStatus {
    crate::updater::status()
}

/// Look for a newer release on GitHub and download + verify it in the background.
#[tauri::command]
pub async fn check_for_update() -> CmdResult<crate::updater::UpdateStatus> {
    crate::updater::check_and_download().await.map_err(|_| "Couldn't check for updates. Try again later.".to_string())
}

/// Install the downloaded update and start it.
#[tauri::command]
pub fn restart_to_update(app: AppHandle) -> CmdResult<()> {
    crate::updater::apply_and_relaunch().map_err(|e| format!("Couldn't install the update: {e}"))?;
    app.exit(0);
    Ok(())
}

/// Open a Pear DB release page in the browser (nothing else: the address is checked).
#[tauri::command]
pub fn open_release_page(url: String) -> CmdResult<()> {
    if !url.starts_with("https://github.com/romanmgelman/peardb/") || url.contains(['"', ' ', '&', '|', '^', '%', '\n']) {
        return Err("That isn't a Pear DB release page.".into());
    }
    #[cfg(windows)]
    let started = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).spawn();
    #[cfg(target_os = "macos")]
    let started = std::process::Command::new("open").arg(&url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let started = std::process::Command::new("xdg-open").arg(&url).spawn();
    started.map(|_| ()).map_err(|e| format!("Couldn't open the browser: {e}"))
}

/// Excel's limits for a sheet.
const XLSX_MAX_ROWS: usize = 1_048_575; // plus the header row
const XLSX_MAX_COLS: usize = 16_384;
const XLSX_MAX_TEXT: usize = 32_767;

/// Build a workbook from a result: a bold, frozen header row, numbers as numbers, the
/// rest as text, NULL as an empty cell.
fn xlsx_bytes(columns: &[String], numeric: &[bool], rows: &[Vec<Value>]) -> Result<Vec<u8>, String> {
    use rust_xlsxwriter::{Format, Workbook};
    if rows.len() > XLSX_MAX_ROWS {
        return Err(format!("An Excel sheet holds at most 1,048,576 rows; this result has {}. Export it as CSV instead, or filter it first.", rows.len()));
    }
    if columns.len() > XLSX_MAX_COLS {
        return Err("An Excel sheet holds at most 16,384 columns.".into());
    }
    let err = |e: rust_xlsxwriter::XlsxError| format!("Couldn't write the Excel file: {e}");
    let mut book = Workbook::new();
    let sheet = book.add_worksheet();
    sheet.set_name("Result").map_err(err)?;
    let bold = Format::new().set_bold();
    // Column widths from the header and the first rows (measuring everything would be slow).
    let mut widths: Vec<usize> = columns.iter().map(|c| c.chars().count()).collect();
    for (c, name) in columns.iter().enumerate() {
        sheet.write_string_with_format(0, c as u16, name, &bold).map_err(err)?;
    }
    sheet.set_freeze_panes(1, 0).map_err(err)?;
    for (r, row) in rows.iter().enumerate() {
        let line = (r + 1) as u32;
        for (c, v) in row.iter().enumerate().take(columns.len()) {
            let col = c as u16;
            let is_num = numeric.get(c).copied().unwrap_or(false);
            let shown = match v {
                Value::Null => continue,
                Value::Bool(b) => {
                    sheet.write_boolean(line, col, *b).map_err(err)?;
                    5
                }
                Value::Number(n) => {
                    sheet.write_number(line, col, n.as_f64().unwrap_or(0.0)).map_err(err)?;
                    n.to_string().len()
                }
                Value::String(s) => {
                    // Numbers the grid carries as text (decimals, big integers): as numbers
                    // when Excel can hold them exactly (15 significant digits).
                    let digits = s.bytes().filter(u8::is_ascii_digit).count();
                    let plain = !s.is_empty() && digits <= 15 && s.bytes().all(|b| b.is_ascii_digit() || b == b'.' || b == b'-') && !s.starts_with("00") && !(s.len() > 1 && s.starts_with('0') && !s.starts_with("0."));
                    match (is_num && plain).then(|| s.parse::<f64>().ok()).flatten() {
                        Some(n) => sheet.write_number(line, col, n).map_err(err)?,
                        None if s.chars().count() > XLSX_MAX_TEXT => sheet.write_string(line, col, s.chars().take(XLSX_MAX_TEXT).collect::<String>()).map_err(err)?,
                        None => sheet.write_string(line, col, s).map_err(err)?,
                    };
                    s.chars().count()
                }
                other => {
                    let s = other.to_string();
                    sheet.write_string(line, col, &s).map_err(err)?;
                    s.len()
                }
            };
            if r < 500 && shown > widths[c] {
                widths[c] = shown;
            }
        }
    }
    for (c, w) in widths.iter().enumerate() {
        sheet.set_column_width(c as u16, (*w as f64 + 2.0).clamp(6.0, 60.0)).map_err(err)?;
    }
    book.save_to_buffer().map_err(err)
}

/// Save a result as an Excel workbook: asks where (suggesting `name`). Returns the path
/// written, or `None` if the user cancelled.
#[tauri::command]
pub async fn export_xlsx(app: AppHandle, name: String, columns: Vec<String>, numeric: Vec<bool>, rows: Vec<Vec<Value>>) -> CmdResult<Option<String>> {
    tokio::task::spawn_blocking(move || {
        let bytes = xlsx_bytes(&columns, &numeric, &rows)?;
        let picked = app.dialog().file().set_file_name(&name).add_filter("Excel workbook", &["xlsx"]).blocking_save_file();
        let Some(target) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
        std::fs::write(&target, bytes).map_err(|e| format!("Couldn't save the file: {e}"))?;
        Ok(Some(target.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xlsx_export() {
        use serde_json::json;
        let cols = vec!["id".to_string(), "name".to_string(), "price".to_string(), "code".to_string()];
        let rows = vec![
            vec![json!(1), json!("Zoë & <co>"), json!("19.50"), json!("007")],
            vec![json!(2), Value::Null, json!("12345678901234567890"), json!("x".repeat(40_000))],
        ];
        let bytes = xlsx_bytes(&cols, &[true, false, true, false], &rows).unwrap();
        assert_eq!(&bytes[..2], b"PK", "an .xlsx file is a zip archive");
        // Set PEARDB_XLSX_OUT to keep the file, to open it in a spreadsheet program.
        if let Some(out) = std::env::var_os("PEARDB_XLSX_OUT") {
            std::fs::write(out, &bytes).unwrap();
        }
        // Read it back: the sheet's XML holds numbers as numbers and the rest as text.
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut read = |name: &str| {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(name).unwrap(), &mut s).unwrap();
            s
        };
        let sheet = read("xl/worksheets/sheet1.xml");
        let strings = read("xl/sharedStrings.xml");
        assert!(sheet.contains("<v>19.5</v>"), "a decimal carried as text becomes a number");
        assert!(!sheet.contains("12345678901234567890</v>") || strings.contains("12345678901234567890"), "a 20-digit number stays text");
        assert!(strings.contains("12345678901234567890"));
        assert!(strings.contains("Zoë &amp; &lt;co&gt;"));
        assert!(strings.contains(">007<"), "leading zeros are kept");
        assert!(sheet.contains("<pane") && sheet.contains("ySplit=\"1\""), "the header row is frozen");
        // Too many rows for a sheet is refused with a reason.
        assert!(xlsx_bytes(&cols, &[], &vec![vec![]; XLSX_MAX_ROWS + 1]).unwrap_err().contains("1,048,576"));
    }

    #[test]
    fn decodes_script_encodings() {
        assert_eq!(decode(b"select 1"), "select 1");
        assert_eq!(decode(&[0xEF, 0xBB, 0xBF, b'a']), "a");
        assert_eq!(decode(&[0xFF, 0xFE, b'a', 0, 0xE9, 0]), "aé");
        assert_eq!(decode(&[0xFE, 0xFF, 0, b'a']), "a");
    }
}
