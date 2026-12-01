//! PostgreSQL, through `tokio-postgres`.
//!
//! Scripts run over the simple query protocol: the server sends every value as text,
//! exactly as `psql` would show it, so no type needs special handling.
use crate::model::*;
use futures::{pin_mut, StreamExt, TryStreamExt};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_postgres::{AsyncMessage, SimpleQueryMessage};

pub struct Pg {
    client: tokio_postgres::Client,
    /// NOTICE / WARNING messages raised by the server while a statement runs.
    notices: mpsc::UnboundedReceiver<String>,
}

fn err(e: tokio_postgres::Error, sql: &str) -> DbError {
    let Some(db) = e.as_db_error() else {
        // "db error" / "error connecting to server" hide the cause: show the chain.
        let mut msg = e.to_string();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            msg = format!("{msg}: {s}");
            src = s.source();
        }
        return DbError::new(msg);
    };
    let mut message = format!("{}: {}", db.severity(), db.message());
    if let Some(d) = db.detail() {
        message.push_str(&format!("\nDetail: {d}"));
    }
    if let Some(h) = db.hint() {
        message.push_str(&format!("\nHint: {h}"));
    }
    // The server points at a character of the statement: turn that into a line.
    let line = match db.position() {
        Some(tokio_postgres::error::ErrorPosition::Original(pos)) => {
            let upto: String = sql.chars().take((*pos as usize).saturating_sub(1)).collect();
            Some(1 + upto.matches('\n').count() as u32)
        }
        _ => None,
    };
    DbError::at(message, line)
}

/// TLS for a connection: certificates are checked only when the user asked for TLS and
/// didn't choose to trust the server's certificate as it is.
pub fn tls(cfg: &ConnectionConfig) -> DbResult<postgres_native_tls::MakeTlsConnector> {
    let lax = cfg.trust_cert || !cfg.encrypt;
    let tls = native_tls::TlsConnector::builder().danger_accept_invalid_certs(lax).danger_accept_invalid_hostnames(lax).build().map_err(|e| DbError::new(format!("TLS setup failed: {e}")))?;
    Ok(postgres_native_tls::MakeTlsConnector::new(tls))
}

impl Pg {
    pub async fn connect(cfg: &ConnectionConfig, password: &str, database: Option<&str>) -> DbResult<Self> {
        let mut c = tokio_postgres::Config::new();
        let host = if cfg.host.trim().is_empty() { "localhost" } else { cfg.host.trim() };
        let user = if cfg.user.trim().is_empty() { "postgres" } else { cfg.user.trim() };
        let db = database.filter(|d| !d.is_empty()).unwrap_or(cfg.database.trim());
        c.host(host).port(if cfg.port > 0 { cfg.port } else { 5432 }).user(user).password(password).application_name("Pear DB").connect_timeout(std::time::Duration::from_secs(15));
        c.dbname(if db.is_empty() { "postgres" } else { db });
        // Without "Require TLS" encryption is still used when the server offers it.
        c.ssl_mode(if cfg.encrypt { tokio_postgres::config::SslMode::Require } else { tokio_postgres::config::SslMode::Prefer });
        let (client, mut connection) = c.connect(tls(cfg)?).await.map_err(|e| err(e, ""))?;
        let (tx, notices) = mpsc::unbounded_channel();
        // The connection object does the socket work; it also hands us the server's notices.
        tokio::spawn(async move {
            let mut messages = futures::stream::poll_fn(move |cx| connection.poll_message(cx));
            while let Some(Ok(m)) = messages.next().await {
                if let AsyncMessage::Notice(n) = m {
                    let _ = tx.send(format!("{}: {}", n.severity(), n.message()));
                }
            }
        });
        Ok(Self { client, notices })
    }

    pub fn cancel_token(&self) -> tokio_postgres::CancelToken {
        self.client.cancel_token()
    }

    pub fn is_closed(&self) -> bool {
        self.client.is_closed()
    }

    /// Run one statement (or several: each completed one adds an item).
    pub async fn run(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        while self.notices.try_recv().is_ok() {} // leftovers from earlier work
        let result = self.run_inner(sql, limits, out).await;
        // Let the connection task deliver notices that arrived with the last packets.
        tokio::task::yield_now().await;
        while let Ok(text) = self.notices.try_recv() {
            out.push(Item::Message { text, affected: None });
        }
        result
    }

    async fn run_inner(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        let stream = limits.within(self.client.simple_query_raw(sql)).await?.map_err(|e| err(e, sql))?;
        pin_mut!(stream);
        let mut sink: Option<RowSink> = None;
        loop {
            let next = match limits.within(stream.try_next()).await {
                Ok(next) => next,
                Err(timeout) => {
                    if let Some(s) = sink.take() {
                        out.push(s.partial());
                    }
                    return Err(timeout);
                }
            };
            match next {
                Ok(Some(SimpleQueryMessage::RowDescription(cols))) => {
                    let columns = cols.iter().map(|c| Column { name: c.name().to_string(), ty: String::new(), numeric: None }).collect();
                    sink = Some(RowSink::new(columns, &limits));
                }
                Ok(Some(SimpleQueryMessage::Row(row))) => {
                    if let Some(s) = sink.as_mut() {
                        if s.wants_more() {
                            s.push((0..row.len()).map(|i| row.get(i).map(Value::from).unwrap_or(Value::Null)).collect());
                        } else {
                            s.skip();
                        }
                    }
                }
                Ok(Some(SimpleQueryMessage::CommandComplete(n))) => match sink.take() {
                    Some(s) => out.push(s.finish()),
                    None => out.push(Item::Message { text: if is_dml(sql) { affected(n) } else { "Command completed.".into() }, affected: Some(n) }),
                },
                Ok(Some(_)) => {}
                Ok(None) => break,
                Err(e) => {
                    if let Some(s) = sink.take() {
                        out.push(s.finish());
                    }
                    return Err(err(e, sql));
                }
            }
        }
        Ok(())
    }

    pub async fn current_database(&mut self) -> DbResult<Option<String>> {
        let rows = self.client.simple_query("SELECT current_database()").await.map_err(|e| err(e, ""))?;
        Ok(rows.iter().find_map(|m| match m {
            SimpleQueryMessage::Row(r) => r.get(0).map(|s| s.to_string()),
            _ => None,
        }))
    }
}
