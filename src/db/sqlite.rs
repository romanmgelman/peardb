//! SQLite files, through the bundled `rusqlite`.
//!
//! SQLite's API blocks, so each connection lives on its own thread and is handed jobs.
use crate::model::*;
use rusqlite::fallible_iterator::FallibleIterator;
use rusqlite::types::ValueRef;
use serde_json::Value;
use std::sync::mpsc;

type Job = Box<dyn FnOnce(&rusqlite::Connection) + Send>;

pub struct Sqlite {
    jobs: mpsc::Sender<Job>,
    interrupt: rusqlite::InterruptHandle,
}

impl Drop for Sqlite {
    /// Dropped mid-query (Stop): make the running statement give up.
    fn drop(&mut self) {
        self.interrupt.interrupt();
    }
}

fn err(e: rusqlite::Error) -> DbError {
    DbError::new(e.to_string())
}

impl Sqlite {
    pub async fn connect(cfg: &ConnectionConfig) -> DbResult<Self> {
        let path = cfg.file.trim().to_string();
        if path.is_empty() {
            return Err(DbError::new("Choose a database file."));
        }
        let conn = tokio::task::spawn_blocking(move || rusqlite::Connection::open(&path).and_then(|c| c.busy_timeout(std::time::Duration::from_secs(5)).map(|_| c)))
            .await
            .map_err(|e| DbError::new(e.to_string()))?
            .map_err(err)?;
        let interrupt = conn.get_interrupt_handle();
        let (jobs, inbox) = mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("sqlite".into())
            .spawn(move || {
                while let Ok(job) = inbox.recv() {
                    job(&conn);
                }
            })
            .map_err(|e| DbError::new(e.to_string()))?;
        Ok(Self { jobs, interrupt })
    }

    async fn call<T: Send + 'static>(&self, f: impl FnOnce(&rusqlite::Connection) -> T + Send + 'static) -> DbResult<T> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.jobs.send(Box::new(move |c| drop(tx.send(f(c))))).map_err(|_| DbError::new("The database connection is closed."))?;
        rx.await.map_err(|_| DbError::new("The database connection is closed."))
    }

    /// Run a whole script; SQLite itself finds where each statement ends.
    pub async fn run(&mut self, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
        let sql = sql.to_string();
        let for_job = limits.clone();
        let job = self.call(move |conn| {
            let mut items = Vec::new();
            let result = run_script(conn, &sql, for_job, &mut items);
            (items, result)
        });
        tokio::pin!(job);
        // Out of time: interrupt the statement, then collect what it had fetched.
        let (items, result) = match limits.within(&mut job).await {
            Ok(done) => done?,
            Err(timeout) => {
                self.interrupt.interrupt();
                let (items, _) = job.await?;
                (items, Err(timeout))
            }
        };
        out.extend(items);
        result
    }
}

fn run_script(conn: &rusqlite::Connection, sql: &str, limits: Limits, out: &mut Vec<Item>) -> DbResult<()> {
    let mut batch = rusqlite::Batch::new(conn, sql);
    while let Some(mut stmt) = batch.next().map_err(err)? {
        if stmt.column_count() == 0 {
            let before = conn.total_changes();
            stmt.raw_execute().map_err(err)?;
            let changed = conn.total_changes() - before;
            out.push(Item::Message { text: if changed > 0 { affected(changed) } else { "Command completed.".into() }, affected: Some(changed) });
            continue;
        }
        let columns: Vec<Column> = stmt
            .columns()
            .map(|c| {
                let ty = c.decl_type().unwrap_or("").to_string();
                let upper = ty.to_ascii_uppercase();
                // Declared types are only a hint in SQLite; untyped columns are judged by their values.
                let numeric = if ty.is_empty() { None } else { Some(["INT", "REAL", "FLOA", "DOUB", "NUM", "DEC"].iter().any(|k| upper.contains(k))) };
                Column { name: c.name().to_string(), ty, numeric }
            })
            .collect();
        let n = columns.len();
        let mut sink = RowSink::new(columns, &limits);
        let mut rows = stmt.raw_query();
        loop {
            match rows.next() {
                Ok(Some(row)) => {
                    if !sink.wants_more() {
                        sink.skip();
                        continue;
                    }
                    let mut vals = Vec::with_capacity(n);
                    for i in 0..n {
                        vals.push(match row.get_ref(i).map_err(err)? {
                            ValueRef::Null => Value::Null,
                            ValueRef::Integer(v) => int_value(v),
                            ValueRef::Real(v) => float_value(v),
                            ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
                            ValueRef::Blob(b) => hex_value(b),
                        });
                    }
                    sink.push(vals);
                }
                Ok(None) => break,
                Err(e) => {
                    // An error once the time is up is the interrupt that `run` sent.
                    let stopped = sink.expired();
                    out.push(sink.end(stopped));
                    return Err(err(e));
                }
            }
        }
        out.push(sink.finish());
    }
    Ok(())
}
