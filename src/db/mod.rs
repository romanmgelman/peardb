//! One interface over the five database drivers: connect, run a script, describe the schema.
pub mod mssql;
pub mod mysql;
#[cfg(feature = "odbc")]
pub mod odbc;
pub mod pg;
pub mod sqlite;
#[cfg(test)]
#[path = "tests.rs"]
mod e2e;

use crate::model::*;
use crate::split::{self, Rules, Stmt};
use serde_json::{json, Value};

pub enum Conn {
    Mssql(mssql::Mssql),
    Pg(pg::Pg),
    Mysql(mysql::Mysql),
    Sqlite(sqlite::Sqlite),
    #[cfg(feature = "odbc")]
    Odbc(odbc::Odbc),
}

/// A question about the schema.
#[derive(Debug, Clone)]
pub enum Meta {
    Databases,
    Objects,
    Columns { schema: String, name: String },
    /// Every (schema, table, column), for code completion. `database`: another database
    /// on the same server (SQL Server, MySQL), read through this connection.
    Completion { database: Option<String> },
    Ddl { schema: String, name: String, kind: String },
    Version,
}

/// A way to stop a running statement from outside, leaving the session usable.
#[derive(Clone)]
pub enum Canceller {
    Pg(tokio_postgres::CancelToken),
    /// MySQL: the connection id to `KILL QUERY` from a second connection.
    Mysql(u32),
}

/// Ask the server to stop what a session is running.
pub async fn cancel(c: Canceller, cfg: &ConnectionConfig, password: &str) -> DbResult<()> {
    let work = async {
        match c {
            Canceller::Pg(token) => token.cancel_query(pg::tls(cfg)?).await.map_err(|e| DbError::new(e.to_string())),
            Canceller::Mysql(id) => mysql::Mysql::connect(cfg, password, None).await?.kill_query(id).await,
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), work).await.unwrap_or_else(|_| Err(DbError::new("Timed out asking the server to cancel.")))
}

/// A value as a SQL string literal's contents.
fn lit(s: &str) -> String {
    s.replace('\'', "''")
}

/// Quote an identifier the way the engine expects.
pub fn quote(kind: Kind, s: &str) -> String {
    match kind {
        Kind::Mssql => format!("[{}]", s.replace(']', "]]")),
        Kind::Mysql => format!("`{}`", s.replace('`', "``")),
        _ => format!("\"{}\"", s.replace('"', "\"\"")),
    }
}

fn qualified(kind: Kind, schema: &str, name: &str) -> String {
    if schema.is_empty() {
        quote(kind, name)
    } else {
        format!("{}.{}", quote(kind, schema), quote(kind, name))
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn opt_text(v: &Value) -> Option<String> {
    (!v.is_null()).then(|| text(v))
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
        Value::String(s) => matches!(s.to_ascii_lowercase().as_str(), "1" | "t" | "true" | "yes" | "y"),
        _ => false,
    }
}

impl Conn {
    /// Open a connection. `database` (when given) replaces the connection's default one.
    pub async fn connect(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> DbResult<Conn> {
        let work = async {
            Ok(match cfg.kind {
                Kind::Mssql => Conn::Mssql(mssql::Mssql::connect(cfg, password, database).await?),
                Kind::Postgres => Conn::Pg(pg::Pg::connect(cfg, password, database).await?),
                Kind::Mysql => Conn::Mysql(mysql::Mysql::connect(cfg, password, database).await?),
                Kind::Sqlite => Conn::Sqlite(sqlite::Sqlite::connect(cfg).await?),
                #[cfg(feature = "odbc")]
                Kind::Odbc => Conn::Odbc(odbc::Odbc::connect(cfg, password).await?),
                #[cfg(not(feature = "odbc"))]
                Kind::Odbc => return Err(DbError::new("This build of Pear DB doesn't include ODBC support.")),
            })
        };
        match tokio::time::timeout(std::time::Duration::from_secs(30), work).await {
            Ok(r) => r,
            Err(_) => Err(DbError::new("Timed out connecting to the server.")),
        }
    }

    pub fn canceller(&self) -> Option<Canceller> {
        match self {
            Conn::Pg(c) => Some(Canceller::Pg(c.cancel_token())),
            Conn::Mysql(c) => Some(Canceller::Mysql(c.id())),
            _ => None,
        }
    }

    pub fn kind(&self) -> Kind {
        match self {
            Conn::Mssql(_) => Kind::Mssql,
            Conn::Pg(_) => Kind::Postgres,
            Conn::Mysql(_) => Kind::Mysql,
            Conn::Sqlite(_) => Kind::Sqlite,
            #[cfg(feature = "odbc")]
            Conn::Odbc(_) => Kind::Odbc,
        }
    }

    async fn run_limited(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        match self {
            Conn::Mssql(c) => c.run(sql, limits, out).await,
            Conn::Pg(c) => c.run(sql, limits, out).await,
            Conn::Mysql(c) => c.run(sql, limits, out).await,
            Conn::Sqlite(c) => c.run(sql, limits, out).await,
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => c.run(sql, limits, out).await,
        }
    }

    async fn run(&mut self, sql: &str, max_rows: usize, out: &mut Vec<Item>) -> DbResult<()> {
        self.run_limited(sql, Limits::rows(max_rows), out).await
    }

    fn split(&self, sql: &str) -> Vec<Stmt> {
        match self {
            Conn::Mssql(_) => split::split_go(sql),
            Conn::Pg(_) => split::split_semicolon(sql, Rules { dollar: true, mysql: false }),
            Conn::Mysql(_) => split::split_semicolon(sql, Rules { dollar: false, mysql: true }),
            // SQLite finds statement ends itself (it knows about trigger bodies).
            Conn::Sqlite(_) => {
                if split::strip_leading_comments(sql).is_empty() {
                    vec![]
                } else {
                    vec![Stmt { text: sql.to_string(), line: 1 }]
                }
            }
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => {
                if c.tsql {
                    split::split_go(sql)
                } else {
                    split::split_semicolon(sql, Rules::default())
                }
            }
        }
    }

    /// Run a script. Never fails as a whole: an error becomes the last item, after whatever
    /// the statements before it produced.
    #[cfg(test)]
    pub async fn execute(&mut self, sql: &str, max_rows: usize) -> Vec<Item> {
        self.execute_limited(sql, Limits::rows(max_rows)).await.0
    }

    /// `execute` with a time limit. When the time runs out the script stops there: what
    /// had arrived is returned (the unfinished result marked incomplete) and the flag is
    /// true. The connection is then in the middle of a reply and must not be used again.
    pub async fn execute_limited(&mut self, sql: &str, limits: Limits) -> (Vec<Item>, bool) {
        let mut out = Vec::new();
        let stmts = self.split(sql);
        if stmts.is_empty() {
            out.push(Item::Message { text: "Nothing to run.".into(), affected: None });
        }
        for s in stmts {
            let run = self.run_limited(&s.text, limits.clone(), &mut out);
            let result = match limits.deadline {
                // The drivers watch the clock themselves; this catches one that is stuck
                // in a call that doesn't return (a blocking ODBC driver).
                Some(d) => match tokio::time::timeout_at(tokio::time::Instant::from_std(d + std::time::Duration::from_secs(3)), run).await {
                    Ok(r) => r,
                    Err(_) => Err(DbError::timeout()),
                },
                None => run.await,
            };
            match result {
                Ok(()) => {}
                Err(e) if e.timed_out => {
                    // A result that was cut off before its first row has nothing to show.
                    if matches!(out.last(), Some(Item::Rows { incomplete: true, rows, .. }) if rows.is_empty()) {
                        out.pop();
                    }
                    return (out, true);
                }
                Err(e) => {
                    out.push(Item::Error { text: e.message, line: e.line.map(|l| l + s.line - 1) });
                    break;
                }
            }
        }
        (out, false)
    }

    async fn transaction(&mut self, op: &'static str) -> DbResult<()> {
        let tsql = match self {
            Conn::Mssql(_) => true,
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => {
                if !c.tsql {
                    return c.transaction(op).await;
                }
                true
            }
            _ => false,
        };
        let sql = match (op, tsql, self.kind()) {
            ("begin", true, _) => "BEGIN TRANSACTION",
            ("begin", _, Kind::Mysql) => "START TRANSACTION",
            ("begin", ..) => "BEGIN",
            ("commit", true, _) => "COMMIT TRANSACTION",
            ("commit", ..) => "COMMIT",
            (_, true, _) => "ROLLBACK TRANSACTION",
            _ => "ROLLBACK",
        };
        self.run(sql, 1, &mut Vec::new()).await
    }

    /// Run one statement and say how many rows it changed (or returned).
    async fn run_counted(&mut self, sql: &str, out: &mut Vec<Item>) -> DbResult<Option<u64>> {
        let tsql = match self {
            Conn::Mssql(_) => true,
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => c.tsql,
            _ => false,
        };
        let mut items = Vec::new();
        if tsql {
            // The driver doesn't pass on row counts: ask the server in the same batch.
            self.run(&format!("{sql}\nSELECT @@ROWCOUNT"), 10_000, &mut items).await?;
            let count = match items.pop() {
                Some(Item::Rows { rows, .. }) => rows.first().and_then(|r| r.first()).and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))),
                _ => None,
            };
            out.extend(items.into_iter().filter(|i| matches!(i, Item::Rows { .. })));
            return Ok(count);
        }
        self.run(sql, 10_000, &mut items).await?;
        let mut count = None;
        for i in &items {
            match i {
                Item::Message { affected: Some(n), .. } => count = Some(*n),
                Item::Rows { total, .. } if count.is_none() => count = Some(*total),
                _ => {}
            }
        }
        out.extend(items.into_iter().filter(|i| matches!(i, Item::Rows { .. })));
        Ok(count)
    }

    /// Apply data changes from the grid: all of `statements` in one transaction. With
    /// `expect_one`, every INSERT / UPDATE / DELETE must touch exactly one row, or
    /// nothing is kept. Returns the rows the statements produced (rows read back).
    pub async fn modify(&mut self, statements: &[String], expect_one: bool) -> DbResult<Vec<Item>> {
        self.transaction("begin").await?;
        let mut out = Vec::new();
        for (n, sql) in statements.iter().enumerate() {
            let problem = match self.run_counted(sql, &mut out).await {
                Ok(n) if expect_one && is_dml(sql) && n != Some(1) => Some(DbError::new(match n {
                    Some(0) => "Nothing was changed: the row no longer exists, or its key has changed since the query ran. Run the query again to see the current data.".to_string(),
                    Some(n) => format!("Nothing was changed: the statement would have touched {n} rows instead of one."),
                    None => "Nothing was changed: the server didn't say how many rows the statement touched.".to_string(),
                })),
                Ok(_) => None,
                Err(e) => Some(e),
            };
            if let Some(mut e) = problem {
                let _ = self.transaction("rollback").await;
                // Which statement it was (counted from 0), so the grid can point at the row.
                e.message = format!("#{n}\n{}", e.message);
                return Err(e);
            }
        }
        if let Err(e) = self.transaction("commit").await {
            let _ = self.transaction("rollback").await;
            return Err(e);
        }
        Ok(out)
    }

    /// The rows of a single query (for the schema questions below).
    async fn query(&mut self, sql: &str) -> DbResult<Vec<Vec<Value>>> {
        let mut out = Vec::new();
        self.run(sql, 200_000, &mut out).await?;
        Ok(out
            .into_iter()
            .find_map(|i| match i {
                Item::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .unwrap_or_default())
    }

    /// The database the session is in now. An error means the connection is no longer usable.
    pub async fn current_database(&mut self) -> DbResult<Option<String>> {
        match self {
            Conn::Mssql(c) => c.current_database().await,
            Conn::Pg(c) => {
                if c.is_closed() {
                    return Err(DbError::new("The database connection was lost."));
                }
                c.current_database().await
            }
            Conn::Mysql(c) => c.current_database().await,
            Conn::Sqlite(_) => Ok(Some("main".into())),
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => c.current_database().await,
        }
    }

    pub async fn meta(&mut self, m: &Meta) -> DbResult<Value> {
        Ok(match m {
            Meta::Databases => json!(self.databases().await?),
            Meta::Objects => json!(self.objects().await?),
            Meta::Columns { schema, name } => json!(self.columns(schema, name).await?),
            Meta::Completion { database } => json!(self.all_columns(database.as_deref().filter(|d| !d.is_empty())).await?),
            Meta::Ddl { schema, name, kind } => json!(self.ddl(schema, name, kind).await?),
            Meta::Version => json!(self.version().await?),
        })
    }

    async fn version(&mut self) -> DbResult<String> {
        let sql = match self {
            Conn::Mssql(_) => "SELECT @@VERSION",
            Conn::Pg(_) => "SELECT version()",
            Conn::Mysql(_) => "SELECT CONCAT(@@version_comment, ' ', VERSION())",
            Conn::Sqlite(_) => "SELECT 'SQLite ' || sqlite_version()",
            #[cfg(feature = "odbc")]
            Conn::Odbc(_) => return Ok(self.current_database().await?.map(|d| format!("Connected to {d}")).unwrap_or_else(|| "Connected".into())),
        };
        let rows = self.query(sql).await?;
        let v = rows.first().and_then(|r| r.first()).map(text).unwrap_or_default();
        // SQL Server's banner runs to several lines; the first one says it all.
        Ok(v.lines().next().unwrap_or("").trim().to_string())
    }

    async fn databases(&mut self) -> DbResult<Vec<String>> {
        let sql = match self {
            Conn::Mssql(_) => "SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name",
            Conn::Pg(_) => "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
            Conn::Mysql(_) => "SHOW DATABASES",
            Conn::Sqlite(_) => return Ok(vec!["main".into()]),
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => return Ok(c.current_database().await?.into_iter().collect()),
        };
        Ok(self.query(sql).await?.iter().filter_map(|r| r.first()).map(text).collect())
    }

    async fn objects(&mut self) -> DbResult<Vec<DbObject>> {
        let sql = match self {
            Conn::Mssql(_) => {
                "SELECT s.name, o.name, CASE WHEN o.type = 'U' THEN 'table' WHEN o.type = 'V' THEN 'view' WHEN o.type IN ('P', 'PC') THEN 'procedure' ELSE 'function' END \
                 FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id \
                 WHERE o.type IN ('U', 'V', 'P', 'PC', 'FN', 'IF', 'TF', 'FS', 'FT') AND o.is_ms_shipped = 0 ORDER BY 3, 1, 2"
            }
            Conn::Pg(_) => {
                "SELECT n.nspname, c.relname, CASE WHEN c.relkind IN ('r', 'p', 'f') THEN 'table' ELSE 'view' END \
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' \
                 UNION ALL \
                 SELECT DISTINCT n.nspname, p.proname, CASE WHEN p.prokind = 'p' THEN 'procedure' ELSE 'function' END \
                 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p', 'w') \
                 AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') \
                 ORDER BY 3, 1, 2"
            }
            Conn::Mysql(_) => {
                "SELECT '', TABLE_NAME, IF(TABLE_TYPE LIKE '%VIEW%', 'view', 'table') FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() \
                 UNION ALL SELECT '', ROUTINE_NAME, LOWER(ROUTINE_TYPE) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() \
                 ORDER BY 3, 2"
            }
            Conn::Sqlite(_) => "SELECT '', name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name",
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => return c.objects().await,
        };
        Ok(self.query(sql).await?.iter().filter(|r| r.len() >= 3).map(|r| DbObject { schema: text(&r[0]), name: text(&r[1]), kind: text(&r[2]) }).collect())
    }

    async fn columns(&mut self, schema: &str, name: &str) -> DbResult<Vec<ColumnInfo>> {
        let kind = self.kind();
        let sql = match self {
            Conn::Mssql(_) => format!(
                "SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.is_nullable, \
                 CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
                   WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END, \
                 dc.definition, c.is_identity, cc.definition \
                 FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id \
                 LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
                 LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
                 WHERE c.object_id = OBJECT_ID(N'{}') ORDER BY c.column_id",
                lit(&qualified(kind, schema, name))
            ),
            Conn::Pg(_) => format!(
                "SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, \
                 EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)), \
                 pg_get_expr(d.adbin, d.adrelid) \
                 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
                 WHERE a.attrelid = to_regclass('{}') \
                 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
                // Resolved the way a query would: an unqualified name goes through the search path.
                lit(&qualified(kind, schema, name))
            ),
            Conn::Mysql(_) => format!(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE = 'YES', COLUMN_KEY = 'PRI', COLUMN_DEFAULT FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '{}' ORDER BY ORDINAL_POSITION",
                lit(name).replace('\\', "\\\\")
            ),
            Conn::Sqlite(_) => format!("SELECT name, type, NOT \"notnull\", pk > 0, dflt_value FROM pragma_table_info('{}')", lit(name)),
            #[cfg(feature = "odbc")]
            Conn::Odbc(c) => return c.columns(schema, name).await,
        };
        let rows = self.query(&sql).await?;
        if kind == Kind::Mssql {
            return Ok(rows
                .iter()
                .filter(|r| r.len() >= 10)
                .map(|r| {
                    let num = |v: &Value| v.as_i64().unwrap_or(0);
                    let mut ty = mssql_type(&text(&r[1]), num(&r[2]), num(&r[3]), num(&r[4]));
                    if truthy(&r[8]) {
                        ty.push_str(" IDENTITY");
                    }
                    if let Some(expr) = opt_text(&r[9]) {
                        ty = format!("AS {expr}");
                    }
                    ColumnInfo { name: text(&r[0]), ty, nullable: truthy(&r[5]), pk: truthy(&r[6]), default: opt_text(&r[7]) }
                })
                .collect());
        }
        Ok(rows.iter().filter(|r| r.len() >= 5).map(|r| ColumnInfo { name: text(&r[0]), ty: text(&r[1]), nullable: truthy(&r[2]), pk: truthy(&r[3]), default: opt_text(&r[4]) }).collect())
    }

    /// `database`: another database on the server, where one connection can read it
    /// (SQL Server, MySQL). Elsewhere a name other than the current one finds nothing.
    async fn all_columns(&mut self, database: Option<&str>) -> DbResult<Vec<(String, String, String)>> {
        let sql = match (&*self, database) {
            (Conn::Mssql(_), db) => {
                // Catalog views are per database: `[other].sys.columns` reads another one's.
                let p = db.map(|d| format!("{}.", quote(Kind::Mssql, d))).unwrap_or_default();
                format!(
                    "SELECT TOP 50000 s.name, o.name, c.name FROM {p}sys.columns c JOIN {p}sys.objects o ON o.object_id = c.object_id JOIN {p}sys.schemas s ON s.schema_id = o.schema_id \
                     WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY 1, 2, c.column_id"
                )
            }
            (Conn::Mysql(_), db) => {
                let schema = db.map(|d| format!("'{}'", lit(d).replace('\\', "\\\\"))).unwrap_or_else(|| "DATABASE()".into());
                format!("SELECT '', TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = {schema} ORDER BY 2, ORDINAL_POSITION LIMIT 50000")
            }
            (_, Some(_)) => return Ok(Vec::new()),
            (Conn::Pg(_), None) => "SELECT table_schema, table_name, column_name FROM information_schema.columns \
                 WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, ordinal_position LIMIT 50000"
                .to_string(),
            (Conn::Sqlite(_), None) => "SELECT '', m.name, p.name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type IN ('table', 'view') ORDER BY m.name, p.cid".to_string(),
            #[cfg(feature = "odbc")]
            (Conn::Odbc(_), None) => {
                let Conn::Odbc(c) = self else { unreachable!() };
                return c.all_columns().await;
            }
        };
        Ok(self.query(&sql).await?.iter().filter(|r| r.len() >= 3).map(|r| (text(&r[0]), text(&r[1]), text(&r[2]))).collect())
    }

    async fn ddl(&mut self, schema: &str, name: &str, obj: &str) -> DbResult<String> {
        let kind = self.kind();
        let full = qualified(kind, schema, name);
        let first = |rows: Vec<Vec<Value>>, col: usize| rows.first().and_then(|r| r.get(col)).and_then(opt_text);
        match (kind, obj) {
            (Kind::Mysql, _) => {
                let what = match obj {
                    "view" => "VIEW",
                    "procedure" => "PROCEDURE",
                    "function" => "FUNCTION",
                    _ => "TABLE",
                };
                let rows = self.query(&format!("SHOW CREATE {what} {full}")).await?;
                let col = if matches!(obj, "procedure" | "function") { 2 } else { 1 };
                first(rows, col).map(|s| format!("{s};")).ok_or_else(|| DbError::new("The definition isn't available (you may not have permission to see it)."))
            }
            (Kind::Sqlite, _) => {
                let rows = self.query(&format!("SELECT sql FROM sqlite_master WHERE (name = '{0}' OR tbl_name = '{0}') AND sql IS NOT NULL ORDER BY CASE WHEN name = '{0}' THEN 0 ELSE 1 END, name", lit(name))).await?;
                Ok(rows.iter().filter_map(|r| r.first()).map(|v| format!("{};", text(v))).collect::<Vec<_>>().join("\n\n"))
            }
            (_, "table") => {
                let cols = self.columns(schema, name).await?;
                if cols.is_empty() {
                    return Err(DbError::new("No columns found for this table."));
                }
                Ok(create_table(kind, &full, &cols))
            }
            (Kind::Mssql, _) => {
                let rows = self.query(&format!("SELECT OBJECT_DEFINITION(OBJECT_ID(N'{}'))", lit(&full))).await?;
                first(rows, 0).map(|s| s.trim().to_string()).ok_or_else(|| DbError::new("The definition isn't available (it may be encrypted, or you may not have permission to see it)."))
            }
            (Kind::Postgres, "view") => {
                let rows = self.query(&format!("SELECT pg_get_viewdef('{}'::regclass, true)", lit(&full))).await?;
                first(rows, 0).map(|s| format!("CREATE OR REPLACE VIEW {full} AS\n{}", s.trim_end())).ok_or_else(|| DbError::new("The view's definition isn't available."))
            }
            (Kind::Postgres, _) => {
                let rows = self
                    .query(&format!(
                        "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '{}' AND p.proname = '{}' AND p.prokind IN ('f', 'p', 'w') ORDER BY p.oid",
                        lit(schema),
                        lit(name)
                    ))
                    .await?;
                Ok(rows.iter().filter_map(|r| r.first()).map(|v| format!("{};", text(v).trim_end())).collect::<Vec<_>>().join("\n\n"))
            }
            _ => Err(DbError::new("Definitions of views and routines aren't available over ODBC.")),
        }
    }
}

/// "nvarchar(50)", "decimal(18,2)", "varchar(max)" from SQL Server's catalog numbers.
fn mssql_type(name: &str, max_length: i64, precision: i64, scale: i64) -> String {
    match name {
        "varchar" | "char" | "varbinary" | "binary" => format!("{name}({})", if max_length < 0 { "max".to_string() } else { max_length.to_string() }),
        "nvarchar" | "nchar" => format!("{name}({})", if max_length < 0 { "max".to_string() } else { (max_length / 2).to_string() }),
        "decimal" | "numeric" => format!("{name}({precision},{scale})"),
        "datetime2" | "time" | "datetimeoffset" if scale != 7 => format!("{name}({scale})"),
        _ => name.to_string(),
    }
}

/// A CREATE TABLE statement written from the column list (for engines with no "show create").
fn create_table(kind: Kind, full_name: &str, cols: &[ColumnInfo]) -> String {
    let mut lines: Vec<String> = cols
        .iter()
        .map(|c| {
            let mut l = format!("    {} {}", quote(kind, &c.name), c.ty);
            if c.ty.starts_with("AS ") {
                return l; // computed column
            }
            if let Some(d) = &c.default {
                l.push_str(&format!(" DEFAULT {d}"));
            }
            l.push_str(if c.nullable { " NULL" } else { " NOT NULL" });
            l
        })
        .collect();
    let pk: Vec<String> = cols.iter().filter(|c| c.pk).map(|c| quote(kind, &c.name)).collect();
    if !pk.is_empty() {
        lines.push(format!("    PRIMARY KEY ({})", pk.join(", ")));
    }
    format!("CREATE TABLE {full_name} (\n{}\n);", lines.join(",\n"))
}

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn quoting() {
        assert_eq!(quote(Kind::Mssql, "a]b"), "[a]]b]");
        assert_eq!(quote(Kind::Mysql, "a`b"), "`a``b`");
        assert_eq!(qualified(Kind::Postgres, "public", "t\"x"), "\"public\".\"t\"\"x\"");
        assert_eq!(qualified(Kind::Sqlite, "", "t"), "\"t\"");
    }

    #[test]
    fn mssql_types() {
        assert_eq!(mssql_type("nvarchar", 100, 0, 0), "nvarchar(50)");
        assert_eq!(mssql_type("varchar", -1, 0, 0), "varchar(max)");
        assert_eq!(mssql_type("decimal", 9, 18, 2), "decimal(18,2)");
        assert_eq!(mssql_type("datetime2", 8, 27, 7), "datetime2");
        assert_eq!(mssql_type("int", 4, 10, 0), "int");
    }

    #[test]
    fn create_table_script() {
        let cols = vec![
            ColumnInfo { name: "id".into(), ty: "int".into(), nullable: false, pk: true, default: None },
            ColumnInfo { name: "name".into(), ty: "varchar(20)".into(), nullable: true, pk: false, default: Some("'x'".into()) },
        ];
        assert_eq!(create_table(Kind::Postgres, "\"public\".\"t\"", &cols), "CREATE TABLE \"public\".\"t\" (\n    \"id\" int NOT NULL,\n    \"name\" varchar(20) DEFAULT 'x' NULL,\n    PRIMARY KEY (\"id\")\n);");
    }
}
