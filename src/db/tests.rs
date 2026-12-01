//! End-to-end driver tests.
//!
//! SQLite runs anywhere. ODBC runs on Windows against the text driver that ships with
//! Office (skipped when it isn't installed). The server engines run only when their
//! environment variable names a server, e.g.
//!
//! ```text
//! PEARDB_TEST_MSSQL=sa:Passw0rd!@localhost:1433
//! PEARDB_TEST_PG=postgres:secret@localhost:5432
//! PEARDB_TEST_MYSQL=root:secret@localhost:3306
//! ```
use super::*;

fn rows(item: &Item) -> (&Vec<Column>, &Vec<Vec<Value>>, u64) {
    match item {
        Item::Rows { columns, rows, total, .. } => (columns, rows, *total),
        other => panic!("expected rows, got {other:?}"),
    }
}

fn message(item: &Item) -> &str {
    match item {
        Item::Message { text, .. } => text,
        other => panic!("expected a message, got {other:?}"),
    }
}

fn error(item: &Item) -> (&str, Option<u32>) {
    match item {
        Item::Error { text, line } => (text, *line),
        other => panic!("expected an error, got {other:?}"),
    }
}

async fn meta<T: serde::de::DeserializeOwned>(c: &mut Conn, m: Meta) -> T {
    serde_json::from_value(c.meta(&m).await.expect("meta")).expect("shape")
}

#[derive(serde::Deserialize, Debug)]
struct Obj {
    schema: String,
    name: String,
    kind: String,
}

#[derive(serde::Deserialize, Debug)]
struct Col {
    name: String,
    ty: String,
    nullable: bool,
    pk: bool,
    default: Option<String>,
}

#[tokio::test]
async fn sqlite_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = ConnectionConfig { kind: Kind::Sqlite, file: dir.path().join("t.db").to_string_lossy().to_string(), ..Default::default() };
    let mut c = Conn::connect(&cfg, "", None).await.unwrap();

    let items = c
        .execute(
            "create table people (id integer primary key, name text not null default 'x', score real, photo blob);\n\
             insert into people (name, score, photo) values ('Ada', 9.5, x'00ff'), ('Grace; Hopper', null, null), ('Zoë', 1, null);\n\
             -- a comment; with a semicolon\n\
             select id, name, score, photo, 9007199254740993 as big from people order by id;\n\
             create view v as select name from people;\n\
             create trigger trg after insert on people begin update people set score = 0 where id = new.id; end;\n\
             select count(*) from people",
            1000,
        )
        .await;
    assert_eq!(items.len(), 6, "{items:#?}");
    assert_eq!(message(&items[0]), "Command completed.");
    assert_eq!(message(&items[1]), "3 rows affected");
    let (cols, data, total) = rows(&items[2]);
    assert_eq!(cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "name", "score", "photo", "big"]);
    assert_eq!(cols[0].numeric, Some(true));
    assert_eq!(cols[1].numeric, Some(false));
    assert_eq!(cols[4].numeric, None); // an expression: no declared type
    assert_eq!(total, 3);
    assert_eq!(data[0], vec![json!(1), json!("Ada"), json!(9.5), json!("0x00FF"), json!("9007199254740993")]);
    assert_eq!(data[1][1], json!("Grace; Hopper"));
    assert_eq!(data[1][2], Value::Null);
    assert_eq!(data[2][1], json!("Zoë"));
    assert_eq!(rows(&items[5]).1[0][0], json!(3));

    // The row limit keeps the first rows but still counts them all.
    let items = c.execute("select * from people", 2).await;
    let (_, data, total) = rows(&items[0]);
    assert_eq!((data.len(), total), (2, 3));

    // An error stops the script; what ran before it is kept.
    let items = c.execute("select 1; select * from nope; select 2", 10).await;
    assert_eq!(items.len(), 2);
    assert!(error(&items[1]).0.contains("nope"));
    assert_eq!(message(&c.execute("  -- nothing here\n", 10).await[0]), "Nothing to run.");

    let dbs: Vec<String> = meta(&mut c, Meta::Databases).await;
    assert_eq!(dbs, ["main"]);
    let objs: Vec<Obj> = meta(&mut c, Meta::Objects).await;
    assert_eq!(objs.iter().map(|o| (o.schema.as_str(), o.name.as_str(), o.kind.as_str())).collect::<Vec<_>>(), [("", "people", "table"), ("", "v", "view")]);
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: String::new(), name: "people".into() }).await;
    assert_eq!(cols.len(), 4);
    assert!(cols[0].pk && cols[0].ty == "INTEGER");
    assert!(!cols[1].nullable && cols[1].default.as_deref() == Some("'x'"));
    assert!(cols[2].nullable && !cols[2].pk);
    let ddl: String = meta(&mut c, Meta::Ddl { schema: String::new(), name: "people".into(), kind: "table".into() }).await;
    assert!(ddl.starts_with("CREATE TABLE people") && ddl.contains("CREATE TRIGGER trg"), "{ddl}");
    let all: Vec<(String, String, String)> = meta(&mut c, Meta::Completion { database: None }).await;
    assert!(all.contains(&(String::new(), "people".into(), "score".into())) && all.contains(&(String::new(), "v".into(), "name".into())));
    let version: String = meta(&mut c, Meta::Version).await;
    assert!(version.starts_with("SQLite 3"));
    assert_eq!(c.current_database().await.unwrap().as_deref(), Some("main"));
}

/// Dropping a SQLite connection interrupts the statement it is running (this is what Stop does).
#[tokio::test]
async fn sqlite_stop_interrupts() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = ConnectionConfig { kind: Kind::Sqlite, file: dir.path().join("t.db").to_string_lossy().to_string(), ..Default::default() };
    let mut c = Conn::connect(&cfg, "", None).await.unwrap();
    let started = std::time::Instant::now();
    let endless = "with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n";
    let task = tokio::spawn(async move { c.execute(endless, 10).await });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

#[cfg(all(windows, feature = "odbc"))]
#[tokio::test]
async fn odbc_text_driver() {
    const DRIVER: &str = "Microsoft Access Text Driver (*.txt, *.csv)";
    let dir = tempfile::tempdir().unwrap();
    // The text driver reads files in the ANSI code page: "Zoë" with ë as the single byte 0xEB.
    std::fs::write(dir.path().join("people.csv"), b"id,name,score\r\n1,Ada,9.5\r\n2,Zo\xEB,\r\n3,Linus,7\r\n").unwrap();
    let cfg = ConnectionConfig { kind: Kind::Odbc, odbc: format!("Driver={{{DRIVER}}};Dbq={};Extensions=asc,csv,tab,txt;", dir.path().display()), ..Default::default() };
    let mut c = match Conn::connect(&cfg, "", None).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("skipping: the ODBC text driver isn't available ({})", e.message.lines().next().unwrap_or(""));
            return;
        }
    };
    let items = c.execute("select id, name, score from people.csv where id < 3 order by id; select count(*) as n from people.csv", 100).await;
    assert_eq!(items.len(), 2, "{items:#?}");
    let (cols, data, total) = rows(&items[0]);
    assert_eq!(cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "name", "score"]);
    assert_eq!(cols[0].numeric, Some(true));
    assert_eq!(total, 2);
    assert_eq!(data[0][1], json!("Ada"));
    assert_eq!(data[1][1], json!("Zoë")); // not mangled by the ANSI code page
    assert_eq!(data[1][2], Value::Null);
    assert_eq!(rows(&items[1]).1[0][0], json!("3"));

    let items = c.execute("select * from missing.csv", 100).await;
    assert!(matches!(items.last(), Some(Item::Error { .. })), "{items:#?}");

    let objs: Vec<Obj> = meta(&mut c, Meta::Objects).await;
    assert!(objs.iter().any(|o| o.name.eq_ignore_ascii_case("people.csv") && o.kind == "table"), "{objs:?}");
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: String::new(), name: "people.csv".into() }).await;
    assert_eq!(cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "name", "score"], "{cols:?}");
    assert!(c.current_database().await.is_ok());
}

/// "user:password@host:port" from an environment variable.
fn server(var: &str, kind: Kind) -> Option<(ConnectionConfig, String)> {
    let spec = std::env::var(var).ok()?;
    let (cred, addr) = spec.rsplit_once('@')?;
    let (user, password) = cred.split_once(':')?;
    let (host, port) = addr.rsplit_once(':')?;
    Some((ConnectionConfig { kind, host: host.into(), port: port.parse().ok()?, user: user.into(), trust_cert: true, ..Default::default() }, password.to_string()))
}

#[tokio::test]
async fn mssql_end_to_end() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MSSQL", Kind::Mssql) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    assert_eq!(c.current_database().await.unwrap().as_deref(), Some("master"));
    let version: String = meta(&mut c, Meta::Version).await;
    assert!(version.contains("Microsoft SQL Server"), "{version}");

    let setup = "if db_id('peardb_test') is not null drop database peardb_test\nGO\ncreate database peardb_test\nGO\nuse peardb_test\nGO\n\
        create table dbo.people (id int identity primary key, name nvarchar(50) not null default N'x', score decimal(9,2), born date, seen datetime2(3), raw varbinary(8), uid uniqueidentifier, flag bit, big bigint, total as (score * 2))\n\
        GO\ninsert dbo.people (name, score, born, seen, raw, uid, flag, big) values (N'Zoë', 9.50, '2001-02-03', '2024-05-06 07:08:09.123', 0x00FF, '6F9619FF-8B86-D011-B42D-00C04FC964FF', 1, 9007199254740993), (N'Ada', null, null, null, null, null, 0, 1)\n\
        GO\ncreate view dbo.v as select name from dbo.people\nGO\ncreate procedure dbo.two as begin select 1 as a; select 'x' as b, 2 as c; end\nGO\n";
    let items = c.execute(setup, 100).await;
    assert!(items.iter().all(|i| matches!(i, Item::Message { .. })), "{items:#?}");
    assert_eq!(c.current_database().await.unwrap().as_deref(), Some("peardb_test"));

    let items = c.execute("select * from dbo.people order by id\nGO\nexec dbo.two", 100).await;
    assert_eq!(items.len(), 3, "{items:#?}");
    let (cols, data, _) = rows(&items[0]);
    assert_eq!(cols[2].ty, "decimal");
    assert_eq!(cols[2].numeric, Some(true));
    assert_eq!(data[0], vec![json!(1), json!("Zoë"), json!("9.50"), json!("2001-02-03"), json!("2024-05-06 07:08:09.123"), json!("0x00FF"), json!("6F9619FF-8B86-D011-B42D-00C04FC964FF"), json!(1), json!("9007199254740993"), json!("19.00")]);
    assert!(data[1][2].is_null() && data[1][3].is_null());
    assert_eq!(rows(&items[2]).1[0], vec![json!("x"), json!(2)]);

    // The error's line is counted in the whole script, not the batch.
    let items = c.execute("select 1\nGO\n\nselect *\nfrom nope", 100).await;
    let (text, line) = error(items.last().unwrap());
    assert!(text.contains("nope"), "{text}");
    assert_eq!(line, Some(4));
    assert!(c.current_database().await.is_ok());

    let dbs: Vec<String> = meta(&mut c, Meta::Databases).await;
    assert!(dbs.contains(&"peardb_test".to_string()) && dbs.contains(&"master".to_string()));
    let objs: Vec<Obj> = meta(&mut c, Meta::Objects).await;
    assert_eq!(objs.iter().map(|o| (o.schema.as_str(), o.name.as_str(), o.kind.as_str())).collect::<Vec<_>>(), [("dbo", "two", "procedure"), ("dbo", "people", "table"), ("dbo", "v", "view")]);
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: "dbo".into(), name: "people".into() }).await;
    assert_eq!(cols[0].ty, "int IDENTITY");
    assert!(cols[0].pk && !cols[0].nullable);
    assert_eq!(cols[1].ty, "nvarchar(50)");
    assert_eq!(cols[1].default.as_deref(), Some("(N'x')"));
    assert_eq!(cols[2].ty, "decimal(9,2)");
    assert_eq!(cols[4].ty, "datetime2(3)");
    let ddl: String = meta(&mut c, Meta::Ddl { schema: "dbo".into(), name: "people".into(), kind: "table".into() }).await;
    assert!(ddl.contains("[name] nvarchar(50) DEFAULT (N'x') NOT NULL") && ddl.contains("PRIMARY KEY ([id])"), "{ddl}");
    let ddl: String = meta(&mut c, Meta::Ddl { schema: "dbo".into(), name: "two".into(), kind: "procedure".into() }).await;
    assert!(ddl.starts_with("create procedure dbo.two"), "{ddl}");
    let all: Vec<(String, String, String)> = meta(&mut c, Meta::Completion { database: None }).await;
    assert!(all.contains(&("dbo".into(), "people".into(), "score".into())));

    // Opening straight into a database.
    let mut c2 = Conn::connect(&cfg, &pw, Some("peardb_test")).await.unwrap();
    assert_eq!(c2.current_database().await.unwrap().as_deref(), Some("peardb_test"));
    // Another database's tables, read from a connection that sits in master.
    c2.execute("use master", 10).await;
    let other: Vec<(String, String, String)> = meta(&mut c2, Meta::Completion { database: Some("peardb_test".into()) }).await;
    assert!(other.contains(&("dbo".into(), "people".into(), "score".into())), "{other:?}");
    let own: Vec<(String, String, String)> = meta(&mut c2, Meta::Completion { database: None }).await;
    assert!(!own.contains(&("dbo".into(), "people".into(), "score".into())));
    drop(c2);
    c.execute("use master\nGO\nalter database peardb_test set single_user with rollback immediate\nGO\ndrop database peardb_test", 10).await;
}

#[tokio::test]
async fn postgres_end_to_end() {
    let Some((cfg, pw)) = server("PEARDB_TEST_PG", Kind::Postgres) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    assert_eq!(c.current_database().await.unwrap().as_deref(), Some("postgres"));
    let version: String = meta(&mut c, Meta::Version).await;
    assert!(version.starts_with("PostgreSQL"), "{version}");

    let setup = "drop schema if exists peardb_test cascade; create schema peardb_test;\n\
        create table peardb_test.people (id serial primary key, name varchar(50) not null default 'x', score numeric(9,2), born date, raw bytea, tags text[], doc jsonb);\n\
        insert into peardb_test.people (name, score, born, raw, tags, doc) values ('Zoë', 9.50, '2001-02-03', '\\x00ff', '{a,b}', '{\"k\": 1}'), ('Ada; Lovelace', null, null, null, null, null);\n\
        create view peardb_test.v as select name from peardb_test.people;\n\
        create function peardb_test.twice(n int) returns int as $$ begin raise notice 'doubling %', n; return n * 2; end; $$ language plpgsql;";
    let items = c.execute(setup, 100).await;
    assert!(items.iter().all(|i| matches!(i, Item::Message { .. })), "{items:#?}");
    assert!(items.iter().any(|i| message(i) == "2 rows affected"), "{items:#?}");

    let items = c.execute("select * from peardb_test.people order by id; select peardb_test.twice(21) as n", 100).await;
    let (cols, data, _) = rows(&items[0]);
    assert_eq!(cols.len(), 7);
    assert_eq!(data[0], vec![json!("1"), json!("Zoë"), json!("9.50"), json!("2001-02-03"), json!("\\x00ff"), json!("{a,b}"), json!("{\"k\": 1}")]);
    assert_eq!(data[1][1], json!("Ada; Lovelace"));
    assert!(data[1][2].is_null());
    assert_eq!(rows(&items[1]).1[0][0], json!("42"));
    assert!(items.iter().any(|i| matches!(i, Item::Message { text, .. } if text == "NOTICE: doubling 21")), "{items:#?}");

    let items = c.execute("select 1;\n\nselect *\nfrom peardb_test.nope;", 100).await;
    let (text, line) = error(items.last().unwrap());
    assert!(text.contains("nope"), "{text}");
    assert_eq!(line, Some(4));

    let dbs: Vec<String> = meta(&mut c, Meta::Databases).await;
    assert!(dbs.contains(&"postgres".to_string()));
    let objs: Vec<Obj> = meta(&mut c, Meta::Objects).await;
    let mine: Vec<_> = objs.iter().filter(|o| o.schema == "peardb_test").map(|o| (o.name.as_str(), o.kind.as_str())).collect();
    assert_eq!(mine, [("twice", "function"), ("people", "table"), ("v", "view")]);
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: "peardb_test".into(), name: "people".into() }).await;
    assert_eq!(cols[0].ty, "integer");
    assert!(cols[0].pk && !cols[0].nullable && cols[0].default.as_deref().unwrap().starts_with("nextval"));
    assert_eq!(cols[1].ty, "character varying(50)");
    assert_eq!(cols[2].ty, "numeric(9,2)");
    assert!(cols[2].nullable && !cols[2].pk);
    let ddl: String = meta(&mut c, Meta::Ddl { schema: "peardb_test".into(), name: "v".into(), kind: "view".into() }).await;
    assert!(ddl.starts_with("CREATE OR REPLACE VIEW \"peardb_test\".\"v\" AS") && ddl.contains("people"), "{ddl}");
    let ddl: String = meta(&mut c, Meta::Ddl { schema: "peardb_test".into(), name: "twice".into(), kind: "function".into() }).await;
    assert!(ddl.contains("CREATE OR REPLACE FUNCTION peardb_test.twice") && ddl.contains("raise notice"), "{ddl}");
    let ddl: String = meta(&mut c, Meta::Ddl { schema: "peardb_test".into(), name: "people".into(), kind: "table".into() }).await;
    assert!(ddl.contains("\"score\" numeric(9,2) NULL") && ddl.contains("PRIMARY KEY (\"id\")"), "{ddl}");
    let all: Vec<(String, String, String)> = meta(&mut c, Meta::Completion { database: None }).await;
    assert!(all.contains(&("peardb_test".into(), "people".into(), "score".into())));

    // Stop: the server cancels the statement and the session lives on.
    let canceller = c.canceller().unwrap();
    let (cfg2, pw2) = (cfg.clone(), pw.clone());
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        cancel(canceller, &cfg2, &pw2).await.unwrap();
    });
    let started = std::time::Instant::now();
    let items = c.execute("select pg_sleep(30)", 10).await;
    assert!(error(items.last().unwrap()).0.contains("cancel"), "{items:#?}");
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
    assert_eq!(rows(&c.execute("select 1", 10).await[0]).1[0][0], json!("1"));
    c.execute("drop schema peardb_test cascade", 10).await;
}

#[tokio::test]
async fn mysql_end_to_end() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MYSQL", Kind::Mysql) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    assert_eq!(c.current_database().await.unwrap(), None);
    let version: String = meta(&mut c, Meta::Version).await;
    assert!(!version.is_empty());

    let setup = "drop database if exists peardb_test; create database peardb_test; use peardb_test;\n\
        create table people (id int auto_increment primary key, name varchar(50) not null default 'x', score decimal(9,2), born date, seen datetime(3), raw varbinary(8), flag bit(1), big bigint unsigned, doc json);\n\
        insert into people (name, score, born, seen, raw, flag, big, doc) values ('Zoë', 9.50, '2001-02-03', '2024-05-06 07:08:09.123', x'00ff', 1, 18446744073709551615, '{\"k\": 1}'), ('Ada; \\'Lovelace\\'', null, null, null, null, 0, 1, null);\n\
        create view v as select name from people;\n\
        DELIMITER //\ncreate procedure two() begin select 1 as a; select 'x' as b, 2 as c; end//\nDELIMITER ;\n";
    let items = c.execute(setup, 100).await;
    assert!(items.iter().all(|i| matches!(i, Item::Message { .. })), "{items:#?}");
    assert!(items.iter().any(|i| message(i).starts_with("2 rows affected")), "{items:#?}");
    assert_eq!(c.current_database().await.unwrap().as_deref(), Some("peardb_test"));

    let items = c.execute("select * from people order by id; call two()", 100).await;
    let (cols, data, _) = rows(&items[0]);
    assert_eq!(cols[2].ty, "decimal");
    assert_eq!(cols[5].ty, "varbinary");
    assert_eq!(data[0], vec![json!(1), json!("Zoë"), json!("9.50"), json!("2001-02-03"), json!("2024-05-06 07:08:09.123"), json!("0x00FF"), json!(1), json!("18446744073709551615"), json!("{\"k\": 1}")]);
    assert_eq!(data[1][1], json!("Ada; 'Lovelace'"));
    assert!(data[1][2].is_null());
    assert_eq!(rows(&items[1]).1[0][0], json!(1));
    assert_eq!(rows(&items[2]).1[0], vec![json!("x"), json!(2)]);

    let items = c.execute("select 1;\n\nselect *\nfrom nope;", 100).await;
    assert!(error(items.last().unwrap()).0.contains("nope"), "{items:#?}");

    let dbs: Vec<String> = meta(&mut c, Meta::Databases).await;
    assert!(dbs.contains(&"peardb_test".to_string()));
    let objs: Vec<Obj> = meta(&mut c, Meta::Objects).await;
    assert_eq!(objs.iter().map(|o| (o.schema.as_str(), o.name.as_str(), o.kind.as_str())).collect::<Vec<_>>(), [("", "two", "procedure"), ("", "people", "table"), ("", "v", "view")]);
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: String::new(), name: "people".into() }).await;
    assert_eq!(cols[0].ty, "int");
    assert!(cols[0].pk && !cols[0].nullable);
    assert_eq!(cols[1].ty, "varchar(50)");
    assert_eq!(cols[1].default.as_deref(), Some("x"));
    assert!(cols[2].nullable && !cols[2].pk);
    let ddl: String = meta(&mut c, Meta::Ddl { schema: String::new(), name: "people".into(), kind: "table".into() }).await;
    assert!(ddl.starts_with("CREATE TABLE `people`"), "{ddl}");
    let ddl: String = meta(&mut c, Meta::Ddl { schema: String::new(), name: "two".into(), kind: "procedure".into() }).await;
    assert!(ddl.contains("PROCEDURE `two`"), "{ddl}");
    let all: Vec<(String, String, String)> = meta(&mut c, Meta::Completion { database: None }).await;
    assert!(all.contains(&(String::new(), "people".into(), "score".into())));

    // Opening straight into a database, and Stop (KILL QUERY from a second connection).
    let mut c2 = Conn::connect(&cfg, &pw, Some("peardb_test")).await.unwrap();
    assert_eq!(c2.current_database().await.unwrap().as_deref(), Some("peardb_test"));
    let canceller = c2.canceller().unwrap();
    let (cfg2, pw2) = (cfg.clone(), pw.clone());
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        cancel(canceller, &cfg2, &pw2).await.unwrap();
    });
    let started = std::time::Instant::now();
    let items = c2.execute("select sleep(30) as s", 10).await;
    assert!(started.elapsed() < std::time::Duration::from_secs(10), "{items:#?}");
    assert_eq!(rows(&c2.execute("select 1 as one", 10).await[0]).1[0][0], json!(1));
    // Another database's tables, read from a connection that isn't in it.
    let mut c3 = Conn::connect(&cfg, &pw, None).await.unwrap();
    let other: Vec<(String, String, String)> = meta(&mut c3, Meta::Completion { database: Some("peardb_test".into()) }).await;
    assert!(other.contains(&(String::new(), "people".into(), "score".into())), "{other:?}");
    c.execute("drop database peardb_test", 10).await;
}

/// Grid edits (`Conn::modify`) against a table `t` (id int primary key, name text) that
/// holds (1, 'a') and (2, 'b').
async fn modify_checks(c: &mut Conn, t: &str) {
    let count = |items: &[Item]| rows(&items[0]).1.len();
    // An edit, read back in the same transaction.
    let items = c.modify(&[format!("UPDATE {t} SET name = 'z' WHERE id = 1"), format!("SELECT id, name FROM {t} WHERE id = 1")], true).await.unwrap();
    assert_eq!(text(&rows(&items[0]).1[0][1]), "z");
    // Writing the value a row already has still counts as touching it.
    c.modify(&[format!("UPDATE {t} SET name = 'z' WHERE id = 1")], true).await.unwrap();
    // A row that is gone: reported, nothing kept.
    let e = c.modify(&[format!("UPDATE {t} SET name = 'q' WHERE id = 2"), format!("UPDATE {t} SET name = 'q' WHERE id = 99")], true).await.unwrap_err();
    assert!(e.message.contains("no longer exists"), "{}", e.message);
    let items = c.execute(&format!("SELECT name FROM {t} WHERE id = 2"), 10).await;
    assert_eq!(text(&rows(&items[0]).1[0][0]), "b", "the first update must have been rolled back");
    // More than one row: refused.
    let e = c.modify(&[format!("DELETE FROM {t} WHERE id > 0")], true).await.unwrap_err();
    assert!(e.message.contains("2 rows"), "{}", e.message);
    assert_eq!(count(&c.execute(&format!("SELECT id FROM {t}"), 10).await), 2);
    // A server error rolls back too.
    assert!(c.modify(&[format!("INSERT INTO {t} (id, name) VALUES (3, 'c')"), format!("INSERT INTO {t} (id, name) VALUES (1, 'dup')")], true).await.is_err());
    assert_eq!(count(&c.execute(&format!("SELECT id FROM {t}"), 10).await), 2);
    // Insert and delete.
    c.modify(&[format!("INSERT INTO {t} (id, name) VALUES (3, 'c')")], true).await.unwrap();
    c.modify(&[format!("DELETE FROM {t} WHERE id = 1")], true).await.unwrap();
    let items = c.execute(&format!("SELECT id FROM {t} ORDER BY id"), 10).await;
    assert_eq!(rows(&items[0]).1.iter().map(|r| text(&r[0])).collect::<Vec<_>>(), ["2", "3"]);
    // The session is usable afterwards (no transaction left open).
    assert!(c.current_database().await.is_ok());
}

#[tokio::test]
async fn sqlite_modify() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = ConnectionConfig { kind: Kind::Sqlite, file: dir.path().join("m.db").to_string_lossy().to_string(), ..Default::default() };
    let mut c = Conn::connect(&cfg, "", None).await.unwrap();
    c.execute("create table t (id integer primary key, name text); insert into t values (1, 'a'), (2, 'b')", 10).await;
    modify_checks(&mut c, "t").await;
    // RETURNING hands back the inserted row, defaults included.
    let items = c.modify(&["INSERT INTO t (name) VALUES ('auto') RETURNING id, name".to_string()], true).await.unwrap();
    assert_eq!(rows(&items[0]).1[0], vec![json!(4), json!("auto")]);
}

/// What the server says besides rows: PRINT, "Changed database context", row counts.
#[tokio::test]
async fn mssql_messages() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MSSQL", Kind::Mssql) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    let texts = |items: &[Item]| -> Vec<String> {
        items
            .iter()
            .map(|i| match i {
                Item::Message { text, .. } => text.clone(),
                Item::Rows { rows, .. } => format!("<{} rows>", rows.len()),
                Item::Error { text, .. } => format!("ERROR {text}"),
            })
            .collect()
    };
    assert_eq!(texts(&c.execute("use tempdb", 10).await), ["Changed database context to 'tempdb'."]);
    assert_eq!(texts(&c.execute("print 'hello'; print N'Zoë'", 10).await), ["hello", "Zoë"]);
    // In the order the server sent them, results included.
    let items = c
        .execute(
            "if object_id('tempdb..#m') is not null drop table #m\nGO\n\
             print 'before'; create table #m (id int); insert #m values (1), (2), (3); select id from #m; print 'between'; update #m set id = id + 1 where id > 1; raiserror('note %d', 0, 1, 7) with nowait; select 1 as one",
            10,
        )
        .await;
    assert_eq!(texts(&items), ["Commands completed successfully.", "before", "3 rows affected", "<3 rows>", "between", "2 rows affected", "note 7", "<1 rows>"]);
    assert!(matches!(&items[5], Item::Message { affected: Some(2), .. }));
    // SET NOCOUNT ON silences the counts, as it should; a batch that says nothing still reports.
    assert_eq!(texts(&c.execute("set nocount on; update #m set id = 0; set nocount off", 10).await), ["Commands completed successfully."]);
    // Messages printed inside a procedure, and its results.
    c.execute("create or alter procedure dbo.pear_msg as begin print 'in proc'; select 1 as a; print 'after select'; end", 10).await;
    assert_eq!(texts(&c.execute("exec dbo.pear_msg", 10).await), ["in proc", "<1 rows>", "after select"]);
    // An error still ends the batch, after what came before it.
    let items = c.execute("print 'first'; select * from nope_at_all", 10).await;
    assert_eq!(texts(&items)[0], "first");
    assert!(matches!(items.last(), Some(Item::Error { .. })));
    c.execute("drop procedure dbo.pear_msg", 10).await;
}

#[tokio::test]
async fn mssql_modify() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MSSQL", Kind::Mssql) else { return };
    let mut c = Conn::connect(&cfg, &pw, Some("tempdb")).await.unwrap();
    c.execute("if object_id('dbo.peardb_mod') is not null drop table dbo.peardb_mod\nGO\ncreate table dbo.peardb_mod (id int primary key, name nvarchar(20))\nGO\ninsert dbo.peardb_mod values (1, 'a'), (2, 'b')", 10).await;
    modify_checks(&mut c, "dbo.peardb_mod").await;
    // An insert and its read-back in one batch (SCOPE_IDENTITY only lives that long).
    c.execute("create table dbo.peardb_ident (id int identity primary key, name nvarchar(20) default N'dflt')", 10).await;
    let items = c.modify(&["INSERT INTO dbo.peardb_ident DEFAULT VALUES;\nSELECT id, name FROM dbo.peardb_ident WHERE id = SCOPE_IDENTITY()".to_string()], true).await.unwrap();
    assert_eq!(rows(&items[0]).1[0], vec![json!(1), json!("dflt")]);
    c.execute("drop table dbo.peardb_mod, dbo.peardb_ident", 10).await;
}

#[tokio::test]
async fn postgres_modify() {
    let Some((cfg, pw)) = server("PEARDB_TEST_PG", Kind::Postgres) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    c.execute("drop table if exists public.peardb_mod; create table public.peardb_mod (id int primary key, name text); insert into public.peardb_mod values (1, 'a'), (2, 'b')", 10).await;
    modify_checks(&mut c, "peardb_mod").await;
    // A table named without its schema is found through the search path.
    let cols: Vec<Col> = meta(&mut c, Meta::Columns { schema: String::new(), name: "peardb_mod".into() }).await;
    assert!(cols.len() == 2 && cols[0].pk, "{cols:?}");
    c.execute("drop table public.peardb_mod", 10).await;
}

/// The time limit: a query that is still sending rows is cut off with the rows it has
/// (marked incomplete), and one that hasn't answered at all just stops.
async fn time_limit_checks(cfg: &ConnectionConfig, pw: &str, many_rows: &str, silent: &str) {
    let limit = |ms: u64| Limits { max_rows: 500, deadline: Some(std::time::Instant::now() + std::time::Duration::from_millis(ms)), progress: None };
    let mut c = Conn::connect(cfg, pw, None).await.unwrap();
    let started = std::time::Instant::now();
    let (items, timed_out) = c.execute_limited(many_rows, limit(700)).await;
    assert!(timed_out, "{:?}", items.last());
    assert!(started.elapsed() < std::time::Duration::from_secs(6));
    match items.last() {
        Some(Item::Rows { rows, total, incomplete, .. }) => {
            assert!(*incomplete);
            assert_eq!(rows.len(), 500);
            assert!(*total > 500);
        }
        other => panic!("expected the rows fetched so far, got {other:?} after {:?}", started.elapsed()),
    }
    drop(c);

    let mut c = Conn::connect(cfg, pw, None).await.unwrap();
    let started = std::time::Instant::now();
    let (items, timed_out) = c.execute_limited(silent, limit(500)).await;
    assert!(timed_out && items.is_empty(), "{items:?}");
    assert!(started.elapsed() < std::time::Duration::from_secs(6));
    drop(c);

    // Within the limit nothing changes.
    let mut c = Conn::connect(cfg, pw, None).await.unwrap();
    let (items, timed_out) = c.execute_limited("select 1 as one", limit(20_000)).await;
    assert!(!timed_out);
    assert!(matches!(&items[0], Item::Rows { incomplete: false, rows, .. } if rows.len() == 1));
}

#[tokio::test]
async fn sqlite_time_limit() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = ConnectionConfig { kind: Kind::Sqlite, file: dir.path().join("t.db").to_string_lossy().to_string(), ..Default::default() };
    let endless = "with recursive n(i) as (select 1 union all select i + 1 from n)";
    time_limit_checks(&cfg, "", &format!("{endless} select i from n"), &format!("{endless} select count(*) from n")).await;
    // SQLite's statement is interrupted, so the same connection carries on.
    let mut c = Conn::connect(&cfg, "", None).await.unwrap();
    let limits = Limits { max_rows: 10, deadline: Some(std::time::Instant::now() + std::time::Duration::from_millis(300)), progress: None };
    assert!(c.execute_limited(&format!("{endless} select count(*) from n"), limits).await.1);
    assert_eq!(rows(&c.execute("select 7", 10).await[0]).1[0][0], json!(7));
}

#[tokio::test]
async fn mssql_time_limit() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MSSQL", Kind::Mssql) else { return };
    time_limit_checks(&cfg, &pw, "select a.object_id from sys.all_columns a cross join sys.all_columns b cross join sys.all_columns c", "waitfor delay '00:00:20'").await;
}

#[tokio::test]
async fn postgres_time_limit() {
    let Some((cfg, pw)) = server("PEARDB_TEST_PG", Kind::Postgres) else { return };
    time_limit_checks(&cfg, &pw, "select a.oid from pg_class a, pg_class b, pg_class c", "select pg_sleep(20)").await;
}

#[tokio::test]
async fn mysql_time_limit() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MYSQL", Kind::Mysql) else { return };
    time_limit_checks(&cfg, &pw, "select a.help_topic_id from mysql.help_topic a, mysql.help_topic b, mysql.help_topic c", "select sleep(20)").await;
}

#[tokio::test]
async fn mysql_modify() {
    let Some((cfg, pw)) = server("PEARDB_TEST_MYSQL", Kind::Mysql) else { return };
    let mut c = Conn::connect(&cfg, &pw, None).await.unwrap();
    c.execute("create database if not exists peardb_mod; use peardb_mod; drop table if exists t; create table t (id int primary key, name varchar(20)); insert into t values (1, 'a'), (2, 'b')", 10).await;
    modify_checks(&mut c, "t").await;
    c.execute("drop database peardb_mod", 10).await;
}
