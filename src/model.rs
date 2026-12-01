//! Types shared between the database drivers and the UI.
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Mssql,
    Postgres,
    Mysql,
    #[default]
    Sqlite,
    Odbc,
}

/// A saved connection. The password is never stored here: it lives in the OS keychain.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// Server name. SQL Server also accepts `host\instance` and `host,port`.
    pub host: String,
    /// 0 = the engine's default port.
    pub port: u16,
    /// Database to open first (optional).
    pub database: String,
    pub user: String,
    /// SQL Server on Windows: sign in as the current Windows user.
    pub windows_auth: bool,
    /// Require TLS.
    pub encrypt: bool,
    /// Accept a certificate that can't be verified (self-signed servers).
    pub trust_cert: bool,
    /// SQLite: path of the database file.
    pub file: String,
    /// ODBC: a data source name, or a full connection string (anything containing `=`).
    pub odbc: String,
}

impl ConnectionConfig {
    /// Name shown when the user didn't type one.
    pub fn label(&self) -> String {
        if !self.name.trim().is_empty() {
            return self.name.trim().to_string();
        }
        match self.kind {
            Kind::Sqlite => std::path::Path::new(&self.file).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "SQLite".into()),
            Kind::Odbc => self.odbc.split(';').next().unwrap_or("ODBC").trim_start_matches("DSN=").to_string(),
            _ => self.host.clone(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Column {
    pub name: String,
    /// Type name for the header tooltip ("" when the driver doesn't say).
    pub ty: String,
    /// Right-align and sort as numbers. `None`: unknown, the UI looks at the values.
    pub numeric: Option<bool>,
}

/// One thing a script produced, in order.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Item {
    Rows {
        columns: Vec<Column>,
        rows: Vec<Vec<Value>>,
        /// Rows the server returned; more than `rows.len()` when the row limit cut it short.
        total: u64,
        /// The time limit stopped the query before all of its rows had arrived.
        incomplete: bool,
    },
    Message {
        text: String,
        /// Rows the statement changed, where the driver reports it.
        affected: Option<u64>,
    },
    Error {
        text: String,
        /// 1-based line in the executed text, when the server reports one.
        line: Option<u32>,
    },
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub items: Vec<Item>,
    pub elapsed_ms: u64,
    /// The session's database after the script ran (a script may `USE` another one).
    pub database: Option<String>,
    /// The time limit stopped the script.
    pub timed_out: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct DbObject {
    pub schema: String,
    pub name: String,
    /// table | view | procedure | function
    pub kind: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ColumnInfo {
    pub name: String,
    pub ty: String,
    pub nullable: bool,
    pub pk: bool,
    pub default: Option<String>,
}

/// A driver error, with the line it points at when known (1-based, within the statement).
#[derive(Debug, Clone)]
pub struct DbError {
    pub message: String,
    pub line: Option<u32>,
    /// The query's time limit ran out (not a server error).
    pub timed_out: bool,
}

impl DbError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), line: None, timed_out: false }
    }
    pub fn at(message: impl Into<String>, line: Option<u32>) -> Self {
        Self { message: message.into(), line, timed_out: false }
    }
    pub fn timeout() -> Self {
        Self { message: "The time limit was reached.".into(), line: None, timed_out: true }
    }
}

/// How much a script may fetch and how long it may take.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Rows kept per result (the rest are only counted).
    pub max_rows: usize,
    /// When the script is stopped, with the rows it has by then.
    pub deadline: Option<std::time::Instant>,
    /// Counts every row as it arrives, for the live count shown while a query runs.
    pub progress: Option<std::sync::Arc<std::sync::atomic::AtomicU64>>,
}

impl Limits {
    pub fn rows(max_rows: usize) -> Self {
        Self { max_rows, deadline: None, progress: None }
    }
    pub fn expired(&self) -> bool {
        self.deadline.is_some_and(|d| std::time::Instant::now() >= d)
    }
    /// A row arrived: tell whoever is watching the query run.
    pub fn count_row(&self) {
        if let Some(p) = &self.progress {
            p.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
    /// Wait for `work`, but not past the deadline: `Err` is the time limit's error.
    pub async fn within<F: std::future::Future>(&self, work: F) -> DbResult<F::Output> {
        match self.deadline {
            None => Ok(work.await),
            // Checked first: a timer never fires on work that is always ready (rows
            // streaming in without a pause).
            Some(_) if self.expired() => Err(DbError::timeout()),
            Some(d) =>tokio::time::timeout_at(tokio::time::Instant::from_std(d), work).await.map_err(|_| DbError::timeout()),
        }
    }
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type DbResult<T> = Result<T, DbError>;

/// A result set being collected: keeps at most `max_rows` rows but counts them all.
pub struct RowSink {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Value>>,
    pub total: u64,
    max_rows: usize,
    limits: Limits,
}

impl RowSink {
    pub fn new(columns: Vec<Column>, limits: &Limits) -> Self {
        let limits = limits.clone();
        Self { columns, rows: Vec::new(), total: 0, max_rows: limits.max_rows, limits }
    }
    /// The time limit has passed (checked between rows by the drivers that block).
    pub fn expired(&self) -> bool {
        self.limits.expired()
    }
    /// True while rows are still being kept (drivers can skip converting the rest).
    pub fn wants_more(&self) -> bool {
        self.rows.len() < self.max_rows
    }
    pub fn push(&mut self, row: Vec<Value>) {
        self.total += 1;
        self.limits.count_row();
        if self.rows.len() < self.max_rows {
            self.rows.push(row);
        }
    }
    /// Count a row that wasn't converted (past the limit).
    pub fn skip(&mut self) {
        self.total += 1;
        self.limits.count_row();
    }
    pub fn finish(self) -> Item {
        Item::Rows { columns: self.columns, rows: self.rows, total: self.total, incomplete: false }
    }
    /// What arrived before the time limit stopped the query.
    pub fn partial(self) -> Item {
        Item::Rows { columns: self.columns, rows: self.rows, total: self.total, incomplete: true }
    }
    /// `finish`, or `partial` when the query ended because its time ran out.
    pub fn end(self, stopped: bool) -> Item {
        if stopped {
            self.partial()
        } else {
            self.finish()
        }
    }
}

/// Integers JavaScript can't hold exactly travel as text.
pub fn int_value(v: i64) -> Value {
    const SAFE: i64 = 9_007_199_254_740_991;
    if (-SAFE..=SAFE).contains(&v) {
        Value::from(v)
    } else {
        Value::from(v.to_string())
    }
}

pub fn uint_value(v: u64) -> Value {
    if v <= 9_007_199_254_740_991 {
        Value::from(v)
    } else {
        Value::from(v.to_string())
    }
}

pub fn float_value(v: f64) -> Value {
    serde_json::Number::from_f64(v).map(Value::Number).unwrap_or_else(|| Value::from(v.to_string()))
}

/// Binary data as `0x…` (long values are cut: a grid cell is no place for megabytes).
pub fn hex_value(bytes: &[u8]) -> Value {
    const MAX: usize = 4096;
    let mut s = String::with_capacity(2 + bytes.len().min(MAX) * 2 + 1);
    s.push_str("0x");
    for b in bytes.iter().take(MAX) {
        s.push_str(&format!("{b:02X}"));
    }
    if bytes.len() > MAX {
        s.push('…');
    }
    Value::from(s)
}

/// "3 rows affected" / "1 row affected".
pub fn affected(n: u64) -> String {
    format!("{n} row{} affected", if n == 1 { "" } else { "s" })
}

/// Does this statement change rows (so "N rows affected" is worth saying)?
pub fn is_dml(sql: &str) -> bool {
    let word: String = crate::split::strip_leading_comments(sql).chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>().to_ascii_uppercase();
    matches!(word.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "REPLACE" | "COPY" | "MOVE" | "FETCH" | "TRUNCATE")
}
