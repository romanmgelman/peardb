//! Anything with an ODBC driver (Sybase, Oracle, DB2, Access, …), through `odbc-api`.
//!
//! ODBC calls block, so each connection lives on its own thread and is handed jobs. Every
//! value is fetched as text, formatted by the driver, so any column type can be shown.
use crate::model::*;
use odbc_api::{Connection, ConnectionOptions, Cursor, DataType, ResultSetMetadata};
use serde_json::Value;
use std::sync::mpsc;

type Conn = Connection<'static>;
type Job = Box<dyn FnOnce(&Conn) + Send>;

pub struct Odbc {
    jobs: mpsc::Sender<Job>,
    /// The server speaks T-SQL (SQL Server, Sybase): scripts are split on `GO`, not `;`.
    pub tsql: bool,
}

fn err(e: odbc_api::Error) -> DbError {
    DbError::new(e.to_string())
}

/// A data source name, or a full connection string; the user name and password are added
/// unless the string already carries them.
fn connection_string(cfg: &ConnectionConfig, password: &str) -> DbResult<String> {
    let src = cfg.odbc.trim();
    if src.is_empty() {
        return Err(DbError::new("Enter a data source name or a connection string."));
    }
    let mut s = if src.contains('=') { src.trim_end_matches(';').to_string() } else { format!("DSN={src}") };
    let upper = s.to_ascii_uppercase();
    if !cfg.user.trim().is_empty() && !upper.contains("UID=") {
        s.push_str(&format!(";UID={}", odbc_api::escape_attribute_value(cfg.user.trim())));
    }
    if !password.is_empty() && !upper.contains("PWD=") {
        s.push_str(&format!(";PWD={}", odbc_api::escape_attribute_value(password)));
    }
    s.push(';');
    Ok(s)
}

/// Data sources set up on this computer: (name, driver).
pub fn data_sources() -> Vec<(String, String)> {
    odbc_api::environment().ok().and_then(|env| env.data_sources().ok()).map(|v| v.into_iter().map(|d| (d.server_name, d.driver)).collect()).unwrap_or_default()
}

impl Odbc {
    pub async fn connect(cfg: &ConnectionConfig, password: &str) -> DbResult<Self> {
        let conn_str = connection_string(cfg, password)?;
        let (jobs, inbox) = mpsc::channel::<Job>();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<DbResult<bool>>();
        std::thread::Builder::new()
            .name("odbc".into())
            .spawn(move || {
                let opened = odbc_api::environment().and_then(|env| env.connect_with_connection_string(&conn_str, ConnectionOptions { login_timeout_sec: Some(20), ..Default::default() }));
                let conn = match opened {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = ready_tx.send(Err(err(e)));
                        return;
                    }
                };
                let dbms = conn.database_management_system_name().unwrap_or_default().to_ascii_lowercase();
                let tsql = dbms.contains("sql server") || dbms.contains("adaptive server") || dbms.contains("sybase") || dbms.contains("ase");
                let _ = ready_tx.send(Ok(tsql));
                while let Ok(job) = inbox.recv() {
                    job(&conn);
                }
            })
            .map_err(|e| DbError::new(e.to_string()))?;
        let tsql = ready_rx.await.map_err(|_| DbError::new("The ODBC connection could not be opened."))??;
        Ok(Self { jobs, tsql })
    }

    async fn call<T: Send + 'static>(&self, f: impl FnOnce(&Conn) -> T + Send + 'static) -> DbResult<T> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.jobs.send(Box::new(move |c| drop(tx.send(f(c))))).map_err(|_| DbError::new("The database connection is closed."))?;
        rx.await.map_err(|_| DbError::new("The database connection is closed."))
    }

    pub async fn run(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        let sql = sql.to_string();
        let (items, result) = self
            .call(move |conn| {
                let mut items = Vec::new();
                let result = run_one(conn, &sql, limits, &mut items);
                (items, result)
            })
            .await?;
        out.extend(items);
        result
    }

    /// `None` when the connection has died.
    pub async fn current_database(&mut self) -> DbResult<Option<String>> {
        self.call(|conn| {
            if conn.is_dead().unwrap_or(false) {
                return Err(DbError::new("The database connection was lost."));
            }
            Ok(conn.current_catalog().ok().filter(|c| !c.is_empty()))
        })
        .await?
    }

    /// Transactions through the driver itself (ODBC has no portable BEGIN statement):
    /// "begin" turns autocommit off, "commit" / "rollback" end it and turn it back on.
    pub async fn transaction(&mut self, op: &'static str) -> DbResult<()> {
        self.call(move |conn| {
            match op {
                "begin" => conn.set_autocommit(false),
                "commit" => conn.commit().and_then(|_| conn.set_autocommit(true)),
                _ => conn.rollback().and_then(|_| conn.set_autocommit(true)),
            }
            .map_err(err)
        })
        .await?
    }

    pub async fn objects(&mut self) -> DbResult<Vec<DbObject>> {
        self.call(|conn| {
            let catalog = conn.current_catalog().unwrap_or_default();
            let cursor = conn.preallocate().map_err(err)?.into_tables_cursor(&catalog, "", "", "").map_err(err)?;
            // TABLE_CAT, TABLE_SCHEM, TABLE_NAME, TABLE_TYPE, REMARKS
            let mut out = Vec::new();
            for row in table_of(cursor, usize::MAX)? {
                let get = |i: usize| row.get(i).cloned().flatten().unwrap_or_default();
                let kind = match get(3).to_ascii_uppercase().as_str() {
                    "TABLE" | "BASE TABLE" => "table",
                    "VIEW" => "view",
                    _ => continue, // system tables, synonyms, aliases…
                };
                out.push(DbObject { schema: get(1), name: get(2), kind: kind.into() });
            }
            out.sort_by(|a, b| (&a.kind, &a.schema, &a.name).cmp(&(&b.kind, &b.schema, &b.name)));
            Ok(out)
        })
        .await?
    }

    pub async fn columns(&mut self, schema: &str, name: &str) -> DbResult<Vec<ColumnInfo>> {
        let (schema, name) = (schema.to_string(), name.to_string());
        self.call(move |conn| {
            let catalog = conn.current_catalog().unwrap_or_default();
            // Primary key columns, where the driver can tell.
            let pk: Vec<String> = conn
                .preallocate()
                .ok()
                .and_then(|s| s.into_primary_keys_cursor(Some(catalog.as_str()).filter(|c| !c.is_empty()), Some(schema.as_str()).filter(|s| !s.is_empty()), &name).ok())
                .and_then(|c| table_of(c, usize::MAX).ok())
                .map(|rows| rows.into_iter().filter_map(|r| r.get(3).cloned().flatten()).collect())
                .unwrap_or_default();
            let cursor = conn.preallocate().map_err(err)?.into_columns_cursor(&catalog, &schema, &name, "").map_err(err)?;
            // … 4 COLUMN_NAME, 6 TYPE_NAME, 7 COLUMN_SIZE, 9 DECIMAL_DIGITS, 11 NULLABLE, 13 COLUMN_DEF
            Ok(table_of(cursor, usize::MAX)?
                .into_iter()
                .map(|row| {
                    let get = |i: usize| row.get(i).cloned().flatten();
                    let name = get(3).unwrap_or_default();
                    let mut ty = get(5).unwrap_or_default();
                    let lower = ty.to_ascii_lowercase();
                    if let Some(size) = get(6).filter(|_| !ty.contains('(')) {
                        if lower.contains("char") || lower.contains("binary") {
                            ty.push_str(&format!("({size})"));
                        } else if lower.contains("dec") || lower.contains("numeric") {
                            ty.push_str(&format!("({size},{})", get(8).unwrap_or_else(|| "0".into())));
                        }
                    }
                    ColumnInfo { pk: pk.contains(&name), name, ty, nullable: get(10).as_deref() != Some("0"), default: get(12).filter(|d| !d.is_empty()) }
                })
                .collect())
        })
        .await?
    }

    /// (schema, table, column) for every column, for code completion.
    pub async fn all_columns(&mut self) -> DbResult<Vec<(String, String, String)>> {
        self.call(|conn| {
            let catalog = conn.current_catalog().unwrap_or_default();
            let cursor = conn.preallocate().map_err(err)?.into_columns_cursor(&catalog, "", "", "").map_err(err)?;
            Ok(table_of(cursor, 50_000)?.into_iter().map(|row| {
                let get = |i: usize| row.get(i).cloned().flatten().unwrap_or_default();
                (get(1), get(2), get(3))
            }).collect())
        })
        .await?
    }
}

fn run_one(conn: &Conn, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
    let mut stmt = conn.preallocate().map_err(err)?;
    let before = out.len();
    {
        let mut cursor = stmt.execute(sql, ()).map_err(err)?;
        while let Some(mut c) = cursor {
            if c.num_result_cols().map_err(err)? > 0 {
                let mut sink = RowSink::new(header(&mut c)?, &limits);
                let read = read_rows(&mut c, &mut sink);
                out.push(sink.end(matches!(&read, Err(e) if e.timed_out)));
                read?;
            }
            cursor = c.more_results().map_err(err)?;
        }
    }
    if out.len() == before {
        let count = stmt.row_count().ok().flatten().map(|n| n as u64);
        let text = match count {
            Some(n) if n > 0 || is_dml(sql) => affected(n),
            _ => "Command completed.".to_string(),
        };
        out.push(Item::Message { text, affected: count });
    }
    Ok(())
}

fn header(c: &mut impl ResultSetMetadata) -> DbResult<Vec<Column>> {
    let n = c.num_result_cols().map_err(err)?.max(0) as u16;
    let mut columns = Vec::with_capacity(n as usize);
    for i in 1..=n {
        let dt = c.col_data_type(i).unwrap_or(DataType::Unknown);
        let numeric = matches!(dt, DataType::Integer | DataType::SmallInt | DataType::BigInt | DataType::TinyInt | DataType::Real | DataType::Double | DataType::Float { .. } | DataType::Numeric { .. } | DataType::Decimal { .. });
        let ty = format!("{dt:?}").split([' ', '{', '(']).next().unwrap_or("").to_ascii_lowercase();
        columns.push(Column { name: c.col_name(i).unwrap_or_default(), ty: if ty == "unknown" || ty == "other" { String::new() } else { ty }, numeric: Some(numeric) });
    }
    Ok(columns)
}

fn read_rows(c: &mut impl Cursor, sink: &mut RowSink) -> DbResult<()> {
    let n = sink.columns.len() as u16;
    let binary: Vec<bool> = (1..=n).map(|i| matches!(c.col_data_type(i), Ok(DataType::Binary { .. } | DataType::Varbinary { .. } | DataType::LongVarbinary { .. }))).collect();
    #[cfg(windows)]
    let mut buf: Vec<u16> = Vec::new();
    #[cfg(not(windows))]
    let mut buf: Vec<u8> = Vec::new();
    while let Some(mut row) = c.next_row().map_err(err)? {
        if sink.expired() {
            return Err(DbError::timeout());
        }
        if !sink.wants_more() {
            sink.skip();
            continue;
        }
        let mut vals = Vec::with_capacity(n as usize);
        for i in 1..=n {
            // Windows drivers answer in the system code page unless asked for UTF-16.
            #[cfg(windows)]
            let text = row.get_wide_text(i, &mut buf).map_err(err)?.then(|| String::from_utf16_lossy(&buf));
            #[cfg(not(windows))]
            let text = row.get_text(i, &mut buf).map_err(err)?.then(|| String::from_utf8_lossy(&buf).into_owned());
            vals.push(match text {
                None => Value::Null,
                Some(t) if binary[i as usize - 1] => Value::from(format!("0x{t}")),
                Some(t) => Value::from(t),
            });
        }
        sink.push(vals);
    }
    Ok(())
}

/// A whole (catalog) result as text cells.
fn table_of(mut c: impl Cursor, max_rows: usize) -> DbResult<Vec<Vec<Option<String>>>> {
    let mut sink = RowSink::new(header(&mut c)?, &Limits::rows(max_rows));
    read_rows(&mut c, &mut sink)?;
    Ok(sink.rows.into_iter().map(|r| r.into_iter().map(|v| v.as_str().map(|s| s.to_string())).collect()).collect())
}
