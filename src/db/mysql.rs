//! MySQL and MariaDB, through `mysql_async`.
use crate::model::*;
use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, OptsBuilder, SslOpts};
use serde_json::Value;

pub struct Mysql {
    conn: Conn,
}

fn err(e: mysql_async::Error) -> DbError {
    match &e {
        mysql_async::Error::Server(s) => {
            // "… near 'x' at line 3"
            let line = s.message.rsplit_once(" at line ").and_then(|(_, n)| n.trim().parse::<u32>().ok());
            DbError::at(format!("Error {} ({}): {}", s.code, s.state, s.message), line)
        }
        _ => DbError::new(e.to_string()),
    }
}

impl Mysql {
    pub async fn connect(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> DbResult<Self> {
        let host = if cfg.host.trim().is_empty() { "localhost" } else { cfg.host.trim() };
        let db = database.filter(|d| !d.is_empty()).unwrap_or(cfg.database.trim());
        let mut o = OptsBuilder::default()
            .ip_or_hostname(host)
            .tcp_port(if cfg.port > 0 { cfg.port } else { 3306 })
            .user(Some(cfg.user.trim()))
            .pass(Some(password))
            .db_name(if db.is_empty() { None } else { Some(db) })
            // A desktop client talks over TCP even to a server on this machine.
            .prefer_socket(false)
            // Count the rows an UPDATE matched, not only those whose values changed (what
            // the other engines report, and what editing in the grid checks).
            .client_found_rows(true);
        if cfg.encrypt {
            o = o.ssl_opts(SslOpts::default().with_danger_accept_invalid_certs(cfg.trust_cert).with_danger_skip_domain_validation(cfg.trust_cert));
        }
        let conn = tokio::time::timeout(std::time::Duration::from_secs(20), Conn::new(o)).await.map_err(|_| DbError::new("Timed out connecting to the server."))?.map_err(err)?;
        Ok(Self { conn })
    }

    pub fn id(&self) -> u32 {
        self.conn.id()
    }

    /// Stop the statement another connection is running (this one is thrown away after).
    pub async fn kill_query(mut self, id: u32) -> DbResult<()> {
        self.conn.query_drop(format!("KILL QUERY {id}")).await.map_err(err)
    }

    /// Run one statement. A stored procedure call can return several result sets.
    pub async fn run(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        let mut result = limits.within(self.conn.query_iter(sql)).await?.map_err(err)?;
        // `next()` returns `None` at the end of each result and steps to the following one.
        // `is_empty()` then says whether anything is left; a procedure call's closing
        // status (no rows, nothing after it) ends the loop without a message of its own.
        loop {
            let columns = result.columns();
            match columns.filter(|c| !c.is_empty()) {
                Some(cols) => {
                    let header = cols.iter().map(|c| Column { name: c.name_str().to_string(), ty: type_name(c).into(), numeric: Some(is_numeric(c.column_type())) }).collect();
                    let mut sink = RowSink::new(header, &limits);
                    loop {
                        let next = match limits.within(result.next()).await {
                            Ok(next) => next,
                            Err(timeout) => {
                                out.push(sink.partial());
                                return Err(timeout);
                            }
                        };
                        match next {
                            Ok(Some(row)) => {
                                if sink.wants_more() {
                                    sink.push(row.unwrap().into_iter().zip(cols.iter()).map(|(v, c)| value(v, c)).collect());
                                } else {
                                    sink.skip();
                                }
                            }
                            Ok(None) => break,
                            Err(e) => {
                                out.push(sink.finish());
                                return Err(err(e));
                            }
                        }
                    }
                    out.push(sink.finish());
                }
                None => {
                    let (n, info) = (result.affected_rows(), result.info().to_string());
                    // Step past this (row-less) result to the next one.
                    while limits.within(result.next()).await?.map_err(err)?.is_some() {}
                    let mut text = if is_dml(sql) || n > 0 { affected(n) } else { "Command completed.".to_string() };
                    if !info.is_empty() {
                        text.push_str(&format!(" ({info})"));
                    }
                    out.push(Item::Message { text, affected: Some(n) });
                }
            }
            if result.is_empty() {
                break;
            }
        }
        Ok(())
    }

    pub async fn current_database(&mut self) -> DbResult<Option<String>> {
        let db: Option<Option<String>> = self.conn.query_first("SELECT DATABASE()").await.map_err(err)?;
        Ok(db.flatten())
    }
}

fn is_numeric(t: ColumnType) -> bool {
    use ColumnType::*;
    matches!(t, MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL | MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_LONG | MYSQL_TYPE_LONGLONG | MYSQL_TYPE_INT24 | MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE | MYSQL_TYPE_YEAR)
}

/// Character set 63 is "binary": the bytes aren't text.
fn is_binary(c: &mysql_async::Column) -> bool {
    use ColumnType::*;
    c.character_set() == 63 && c.flags().contains(ColumnFlags::BINARY_FLAG) && matches!(c.column_type(), MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB | MYSQL_TYPE_VAR_STRING | MYSQL_TYPE_STRING | MYSQL_TYPE_VARCHAR | MYSQL_TYPE_GEOMETRY)
}

fn type_name(c: &mysql_async::Column) -> &'static str {
    use ColumnType::*;
    let binary = is_binary(c);
    match c.column_type() {
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => {
            if binary {
                "blob"
            } else {
                "text"
            }
        }
        MYSQL_TYPE_VAR_STRING | MYSQL_TYPE_VARCHAR => {
            if binary {
                "varbinary"
            } else {
                "varchar"
            }
        }
        MYSQL_TYPE_STRING => {
            if binary {
                "binary"
            } else {
                "char"
            }
        }
        _ => "",
    }
}

fn value(v: mysql_async::Value, c: &mysql_async::Column) -> Value {
    use mysql_async::Value as V;
    use ColumnType::*;
    match v {
        V::NULL => Value::Null,
        // The text protocol sends everything as bytes; the column says what they are.
        V::Bytes(b) => match c.column_type() {
            MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_LONG | MYSQL_TYPE_LONGLONG | MYSQL_TYPE_INT24 | MYSQL_TYPE_YEAR => {
                let s = String::from_utf8_lossy(&b);
                if let Ok(i) = s.parse::<i64>() {
                    int_value(i)
                } else {
                    Value::from(s.into_owned()) // unsigned bigint past i64
                }
            }
            MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE => {
                let s = String::from_utf8_lossy(&b);
                s.parse::<f64>().map(float_value).unwrap_or_else(|_| Value::from(s.into_owned()))
            }
            MYSQL_TYPE_BIT => {
                if b.len() <= 8 {
                    uint_value(b.iter().fold(0u64, |acc, x| (acc << 8) | *x as u64))
                } else {
                    hex_value(&b)
                }
            }
            _ if is_binary(c) => hex_value(&b),
            _ => Value::from(String::from_utf8_lossy(&b).into_owned()),
        },
        V::Int(i) => int_value(i),
        V::UInt(u) => uint_value(u),
        V::Float(f) => f.to_string().parse::<f64>().map(float_value).unwrap_or(Value::Null),
        V::Double(d) => float_value(d),
        V::Date(y, mo, d, h, mi, s, us) => {
            let mut t = format!("{y:04}-{mo:02}-{d:02}");
            if !matches!(c.column_type(), MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE) {
                t.push_str(&format!(" {h:02}:{mi:02}:{s:02}"));
                if us > 0 {
                    t.push_str(&format!(".{us:06}"));
                }
            }
            Value::from(t)
        }
        V::Time(neg, days, h, mi, s, us) => {
            let mut t = format!("{}{:02}:{mi:02}:{s:02}", if neg { "-" } else { "" }, days * 24 + h as u32);
            if us > 0 {
                t.push_str(&format!(".{us:06}"));
            }
            Value::from(t)
        }
    }
}
