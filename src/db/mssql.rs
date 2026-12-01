//! SQL Server, through the pure-Rust `tiberius` driver.
use crate::model::*;
use futures::TryStreamExt;
use serde_json::Value;
use tiberius::{AuthMethod, Client, ColumnData, ColumnType, Config, EncryptionLevel, FromSql, QueryItem};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

pub struct Mssql {
    client: Client<Compat<TcpStream>>,
}

fn err(e: tiberius::error::Error) -> DbError {
    match &e {
        // The line is reported separately: it is relative to the batch, and the caller
        // turns it into a line of the whole script.
        tiberius::error::Error::Server(t) => DbError::at(format!("Msg {}, Level {}, State {}\n{}", t.code(), t.class(), t.state(), t.message()), Some(t.line().max(1))),
        _ => DbError::new(e.to_string()),
    }
}

fn config(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> DbResult<Config> {
    let mut c = Config::new();
    // "host\instance", "host,port" and "host:port" are all things people type here.
    let mut host = cfg.host.trim().to_string();
    let mut port = cfg.port;
    let mut instance = None;
    if let Some((h, i)) = host.clone().split_once('\\') {
        host = h.to_string();
        instance = Some(i.to_string());
    }
    for sep in [',', ':'] {
        if let Some((h, p)) = host.clone().rsplit_once(sep) {
            if let Ok(p) = p.trim().parse::<u16>() {
                host = h.to_string();
                port = p;
            }
        }
    }
    if host.is_empty() || host == "." || host.eq_ignore_ascii_case("(local)") {
        host = "localhost".into();
    }
    c.host(&host);
    if let Some(i) = instance.filter(|i| !i.is_empty()) {
        c.instance_name(i);
        if port > 0 {
            c.port(port);
        }
    } else {
        c.port(if port > 0 { port } else { 1433 });
    }
    let db = database.filter(|d| !d.is_empty()).unwrap_or(cfg.database.trim());
    if !db.is_empty() {
        c.database(db);
    }
    if cfg.windows_auth {
        #[cfg(windows)]
        c.authentication(AuthMethod::Integrated);
        #[cfg(not(windows))]
        return Err(DbError::new("Windows authentication is only available on Windows. Use a SQL Server login instead."));
    } else {
        c.authentication(AuthMethod::sql_server(cfg.user.trim(), password));
    }
    // "Off" still encrypts the login itself; "Required" encrypts everything.
    c.encryption(if cfg.encrypt { EncryptionLevel::Required } else { EncryptionLevel::Off });
    if cfg.trust_cert || !cfg.encrypt {
        c.trust_cert();
    }
    c.application_name("Pear DB");
    Ok(c)
}

async fn open(c: &Config) -> DbResult<TcpStream> {
    use tiberius::SqlBrowser;
    // `connect_named` asks the SQL Browser service for a named instance's port; without an
    // instance name it connects straight to host:port.
    let tcp = TcpStream::connect_named(c).await.map_err(err)?;
    let _ = tcp.set_nodelay(true);
    Ok(tcp)
}

impl Mssql {
    pub async fn connect(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> DbResult<Self> {
        let mut c = config(cfg, password, database)?;
        let tcp = open(&c).await?;
        let client = match Client::connect(c.clone(), tcp.compat_write()).await {
            Ok(client) => client,
            // Azure SQL answers with "go to this other server": follow it once.
            Err(tiberius::error::Error::Routing { host, port }) => {
                c.host(&host);
                c.port(port);
                let tcp = TcpStream::connect(c.get_addr()).await.map_err(|e| DbError::new(e.to_string()))?;
                let _ = tcp.set_nodelay(true);
                Client::connect(c, tcp.compat_write()).await.map_err(err)?
            }
            Err(e) => return Err(err(e)),
        };
        Ok(Self { client })
    }

    /// Run one batch. Result sets are pushed to `out` as they complete, so what arrived
    /// before an error is kept.
    pub async fn run(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        let before = out.len();
        let mut stream = limits.within(self.client.simple_query(sql)).await?.map_err(err)?;
        let mut sink: Option<RowSink> = None;
        // Messages that arrive while a result's rows are still coming go after it.
        let mut held: Vec<Item> = Vec::new();
        loop {
            let next = match limits.within(stream.try_next()).await {
                Ok(next) => next,
                Err(timeout) => {
                    if let Some(s) = sink.take() {
                        out.push(s.partial());
                    }
                    out.append(&mut held);
                    return Err(timeout);
                }
            };
            match next {
                Ok(Some(QueryItem::Metadata(meta))) => {
                    if let Some(s) = sink.take() {
                        out.push(s.finish());
                    }
                    out.append(&mut held);
                    let columns = meta.columns().iter().map(|c| Column { name: c.name().to_string(), ty: type_name(c.column_type()).into(), numeric: Some(is_numeric(c.column_type())) }).collect();
                    sink = Some(RowSink::new(columns, &limits));
                }
                Ok(Some(QueryItem::Row(row))) => {
                    if let Some(s) = sink.as_mut() {
                        if s.wants_more() {
                            s.push(row.into_iter().map(value).collect());
                        } else {
                            s.skip();
                        }
                    }
                }
                // PRINT output, "Changed database context to …", low-severity RAISERROR.
                Ok(Some(QueryItem::Info(info))) => {
                    let item = Item::Message { text: info.message, affected: None };
                    if sink.is_some() {
                        held.push(item);
                    } else {
                        out.push(item);
                    }
                }
                // A statement is done. After a query that ends its result; after a
                // change it is the "rows affected" line.
                Ok(Some(QueryItem::RowCount(n))) => match sink.take() {
                    Some(s) => {
                        out.push(s.finish());
                        out.append(&mut held);
                    }
                    None => out.push(Item::Message { text: affected(n), affected: Some(n) }),
                },
                Ok(None) => break,
                Err(e) => {
                    if let Some(s) = sink.take() {
                        out.push(s.finish());
                    }
                    out.append(&mut held);
                    return Err(err(e));
                }
            }
        }
        if let Some(s) = sink.take() {
            out.push(s.finish());
        }
        out.append(&mut held);
        if out.len() == before {
            out.push(Item::Message { text: "Commands completed successfully.".into(), affected: None });
        }
        Ok(())
    }

    pub async fn current_database(&mut self) -> DbResult<Option<String>> {
        let row = self.client.simple_query("SELECT DB_NAME()").await.map_err(err)?.into_row().await.map_err(err)?;
        Ok(row.and_then(|r| r.get::<&str, _>(0).map(|s| s.to_string())))
    }
}

fn is_numeric(t: ColumnType) -> bool {
    use ColumnType::*;
    matches!(t, Int1 | Int2 | Int4 | Int8 | Intn | Float4 | Float8 | Floatn | Money | Money4 | Decimaln | Numericn)
}

fn type_name(t: ColumnType) -> &'static str {
    use ColumnType::*;
    match t {
        Bit | Bitn => "bit",
        Int1 => "tinyint",
        Int2 => "smallint",
        Int4 => "int",
        Int8 => "bigint",
        Intn => "int",
        Float4 => "real",
        Float8 | Floatn => "float",
        Money | Money4 => "money",
        Decimaln => "decimal",
        Numericn => "numeric",
        Datetime | Datetimen => "datetime",
        Datetime4 => "smalldatetime",
        Daten => "date",
        Timen => "time",
        Datetime2 => "datetime2",
        DatetimeOffsetn => "datetimeoffset",
        Guid => "uniqueidentifier",
        BigVarBin | BigBinary => "varbinary",
        BigVarChar | BigChar => "varchar",
        NVarchar | NChar => "nvarchar",
        Xml => "xml",
        Text => "text",
        NText => "ntext",
        Image => "image",
        SSVariant => "sql_variant",
        Udt => "udt",
        Null => "",
    }
}

fn value(data: ColumnData<'static>) -> Value {
    fn text<T: std::fmt::Display>(v: Option<T>) -> Value {
        v.map(|v| Value::from(v.to_string())).unwrap_or(Value::Null)
    }
    match &data {
        ColumnData::U8(v) => v.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I16(v) => v.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I32(v) => v.map(Value::from).unwrap_or(Value::Null),
        ColumnData::I64(v) => v.map(int_value).unwrap_or(Value::Null),
        // Via the float's own shortest text, so a `real` 0.1 doesn't become 0.10000000149.
        ColumnData::F32(v) => v.map(|f| f.to_string().parse::<f64>().map(float_value).unwrap_or_else(|_| Value::from(f.to_string()))).unwrap_or(Value::Null),
        ColumnData::F64(v) => v.map(float_value).unwrap_or(Value::Null),
        ColumnData::Bit(v) => v.map(|b| Value::from(b as u8)).unwrap_or(Value::Null),
        ColumnData::String(v) => v.as_ref().map(|s| Value::from(s.as_ref())).unwrap_or(Value::Null),
        ColumnData::Guid(v) => v.map(|g| Value::from(g.to_string().to_uppercase())).unwrap_or(Value::Null),
        ColumnData::Binary(v) => v.as_ref().map(|b| hex_value(b)).unwrap_or(Value::Null),
        ColumnData::Numeric(v) => text(*v),
        ColumnData::Xml(v) => v.as_ref().map(|x| Value::from(x.to_string())).unwrap_or(Value::Null),
        ColumnData::DateTime(_) => stamp(&data, "%Y-%m-%d %H:%M:%S%.3f"),
        ColumnData::SmallDateTime(_) => stamp(&data, "%Y-%m-%d %H:%M:%S"),
        ColumnData::DateTime2(_) => stamp(&data, "%Y-%m-%d %H:%M:%S%.f"),
        ColumnData::Date(_) => chrono::NaiveDate::from_sql(&data).ok().flatten().map(|d| Value::from(d.format("%Y-%m-%d").to_string())).unwrap_or(Value::Null),
        ColumnData::Time(_) => chrono::NaiveTime::from_sql(&data).ok().flatten().map(|t| Value::from(t.format("%H:%M:%S%.f").to_string())).unwrap_or(Value::Null),
        ColumnData::DateTimeOffset(_) => chrono::DateTime::<chrono::FixedOffset>::from_sql(&data).ok().flatten().map(|t| Value::from(t.format("%Y-%m-%d %H:%M:%S%.f %:z").to_string())).unwrap_or(Value::Null),
    }
}

fn stamp(data: &ColumnData<'static>, fmt: &str) -> Value {
    chrono::NaiveDateTime::from_sql(data).ok().flatten().map(|t| Value::from(t.format(fmt).to_string())).unwrap_or(Value::Null)
}
