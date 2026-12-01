// Context-aware completion: node --test tests/complete.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { analyze, tableRefs, lex, buildSchema, suggest, databasesNeeded } from "../ui/js/complete.js";

const schema = buildSchema([
  ["dbo", "customers", "id"], ["dbo", "customers", "name"], ["dbo", "customers", "city"],
  ["dbo", "orders", "id"], ["dbo", "orders", "customer_id"], ["dbo", "orders", "total"], ["dbo", "orders", "order"],
  ["sales", "regions", "id"], ["sales", "regions", "region name"],
]);
const archive = buildSchema([["dbo", "old_orders", "id"], ["dbo", "old_orders", "closed_on"], ["audit", "log", "at"]]);
const env = (over = {}) => ({ kind: "mssql", database: "shop", schema, databases: ["shop", "archive", "master"], others: {}, ...over });

/** Complete at the `|` in the text. */
function at(sql, e = env()) {
  const offset = sql.indexOf("|");
  const text = sql.replace("|", "");
  const an = analyze(text, offset);
  return { an, need: databasesNeeded(an, e), list: suggest(an, e), typed: text.slice(an.from, offset) };
}
const labels = (r) => r.list.map((i) => i.label);
const texts = (r) => r.list.map((i) => i.text);

test("table references and aliases", () => {
  const refs = (sql) => tableRefs(lex(sql)).map((r) => r.parts.join(".") + (r.alias ? " " + r.alias : ""));
  assert.deepEqual(refs("select * from customers c join dbo.orders as o on o.customer_id = c.id where c.id = 1"), ["customers c", "dbo.orders o"]);
  assert.deepEqual(refs("select * from a, b x, [my db]..[t 1] y where 1 = 1"), ["a", "b x", "my db..t 1 y"]);
  assert.deepEqual(refs("update orders set total = 1"), ["orders"]);
  assert.deepEqual(refs("insert into sales.regions (id) values (1)"), ["sales.regions"]);
  assert.deepEqual(refs("delete from orders where id in (select id from customers)"), ["orders", "customers"]);
  assert.deepEqual(refs("select * from (select 1 as x) q join orders on 1 = 1"), ["orders"]);
  assert.deepEqual(refs("select * from openjson(@j) with (id int)"), []);
  assert.deepEqual(refs("select x.[from] from t"), ["t"]);
});

test("WHERE offers the columns of the tables in use", () => {
  const r = at("select * from customers where |");
  assert.equal(r.an.ctx.type, "column");
  assert.deepEqual(labels(r), ["id", "name", "city", "customers"]);
  assert.deepEqual(r.list.slice(0, 3).map((i) => i.kind), ["column", "column", "column"]);
  // Typing narrows it, and the table's columns stay ahead of keywords.
  const n = at("select * from customers where n|");
  assert.equal(n.list[0].label, "name");
  assert.equal(n.typed, "n");
  assert.ok(labels(n).includes("NOT") || labels(n).includes("not"));
});

test("SELECT list knows the FROM that comes after it", () => {
  assert.deepEqual(labels(at("select | from orders")).slice(0, 4), ["id", "customer_id", "total", "order"]);
  // A reserved word as a column name is quoted when inserted.
  assert.equal(at("select ord| from orders").list.find((i) => i.label === "order").text, "[order]");
});

test("columns that two tables share are qualified", () => {
  const r = at("select * from customers c join orders o on |");
  const byLabel = Object.fromEntries(r.list.filter((i) => i.kind === "column").map((i) => [i.detail + "." + i.label, i.text]));
  assert.equal(byLabel["c.id"], "c.id");
  assert.equal(byLabel["o.id"], "o.id");
  assert.equal(byLabel["c.name"], "name");
  assert.equal(byLabel["o.total"], "total");
  assert.ok(labels(r).includes("c") && labels(r).includes("o"));
});

test("alias. and table. give that table's columns", () => {
  assert.deepEqual(labels(at("select o.| from customers c join orders o on 1 = 1")), ["id", "customer_id", "total", "order"]);
  assert.deepEqual(labels(at("select * from customers c where c.ci|")), ["city"]);
  assert.deepEqual(labels(at("select customers.| from customers")), ["id", "name", "city"]);
  assert.deepEqual(labels(at("select * from sales.regions r where r.|")), ["id", "region name"]);
  assert.equal(at("select * from sales.regions r where r.reg|").list[0].text, "[region name]");
  assert.deepEqual(labels(at("select dbo.orders.| from dbo.orders")), ["id", "customer_id", "total", "order"]);
});

test("FROM and JOIN offer tables, schemas and other databases", () => {
  const r = at("select * from |");
  assert.equal(r.an.ctx.type, "table");
  assert.deepEqual(labels(r), ["customers", "orders", "regions", "sales", "archive", "master"]);
  assert.equal(r.list.find((i) => i.label === "regions").text, "sales.regions");
  assert.deepEqual(labels(at("select * from customers c join o|")), ["orders"]);
  assert.deepEqual(labels(at("select * from customers, |")).slice(0, 2), ["customers", "orders"]);
  assert.deepEqual(labels(at("update |")).slice(0, 2), ["customers", "orders"]);
  assert.deepEqual(labels(at("insert into |")).slice(0, 2), ["customers", "orders"]);
  // After a table's name comes a clause, not another table.
  assert.equal(at("select * from customers |").an.ctx.type, "keyword");
  assert.deepEqual(labels(at("select * from customers wh|", env({ keywords: ["where", "when", "select"] }))), ["when", "where"]);
  assert.deepEqual(labels(at("SELECT * FROM customers WH|", env({ keywords: ["where", "when", "select"] }))), ["WHEN", "WHERE"]);
});

test("schema. lists its tables", () => {
  assert.deepEqual(labels(at("select * from sales.|")), ["regions"]);
  assert.equal(at("select * from sales.|").list[0].text, "regions");
  assert.deepEqual(labels(at("select * from dbo.o|")), ["orders"]);
});

test("another database: db.. and db.schema.", () => {
  // Not loaded yet: says which database it needs.
  const first = at("select * from archive..|");
  assert.deepEqual(first.need, ["archive"]);
  assert.deepEqual(first.list, []);
  const e = env({ others: { archive } });
  assert.deepEqual(labels(at("select * from archive..|", e)), ["old_orders"]);
  assert.deepEqual(labels(at("select * from archive.dbo.|", e)), ["old_orders"]);
  assert.deepEqual(labels(at("select * from archive.audit.l|", e)), ["log"]);
  assert.deepEqual(at("select * from archive..|", e).need, []);
  // Columns of a table there: by full name and through an alias.
  assert.deepEqual(labels(at("select archive..old_orders.| from archive..old_orders", e)), ["id", "closed_on"]);
  assert.deepEqual(labels(at("select * from archive..old_orders a where a.|", e)), ["id", "closed_on"]);
  assert.deepEqual(labels(at("select * from archive..old_orders where |", e)).slice(0, 2), ["id", "closed_on"]);
  assert.deepEqual(at("select * from archive..old_orders where |").need, ["archive"]);
  // db. alone: its schemas, and its tables (picked, they go in after a second dot).
  const dot = at("select * from archive.|", e);
  assert.deepEqual(labels(dot), ["dbo", "audit", "log", "old_orders"]);
  assert.equal(dot.list.find((i) => i.label === "old_orders").text, ".old_orders");
  assert.equal(dot.list.find((i) => i.label === "log").text, "audit.log");
  // A name that isn't a database on this server asks for nothing.
  assert.deepEqual(at("select * from nowhere..|").need, []);
});

test("MySQL: db.table", () => {
  const my = { kind: "mysql", database: "shop", schema: buildSchema([["", "people", "id"], ["", "people", "name"]]), databases: ["shop", "crm"], others: { crm: buildSchema([["", "leads", "id"], ["", "leads", "email"]]) } };
  assert.deepEqual(labels(at("select * from crm.|", my)), ["leads"]);
  assert.deepEqual(labels(at("select * from crm.leads l where l.|", my)), ["id", "email"]);
  assert.deepEqual(labels(at("select * from |", my)), ["people", "crm"]);
  assert.deepEqual(at("select * from crm.|", { ...my, others: {} }).need, ["crm"]);
  assert.equal(at("select * from `my t|", my).an.ctx.quote, true);
});

test("PostgreSQL has no other databases to offer", () => {
  const pg = { kind: "postgres", database: "shop", schema: buildSchema([["public", "t", "a"], ["app", "u", "b"]]), databases: ["shop", "other"], others: {} };
  assert.deepEqual(labels(at("select * from |", pg)), ["t", "u", "app"]);
  assert.deepEqual(at("select * from other.|", pg).need, []);
  assert.deepEqual(labels(at("select * from app.|", pg)), ["u"]);
  assert.deepEqual(labels(at("select * from app.u where |", pg)), ["b", "u"]);
});

test("UPDATE … SET, INSERT column list, ORDER BY", () => {
  assert.deepEqual(labels(at("update orders set |")).slice(0, 4), ["id", "customer_id", "total", "order"]);
  assert.deepEqual(labels(at("insert into customers (|")).slice(0, 3), ["id", "name", "city"]);
  assert.equal(labels(at("insert into customers (id, na|"))[0], "name");
  assert.deepEqual(labels(at("select * from customers order by |")).slice(0, 3), ["id", "name", "city"]);
  assert.deepEqual(labels(at("select count(|) from customers")).slice(0, 3), ["id", "name", "city"]);
  assert.deepEqual(labels(at("select * from orders where customer_id in (select | from customers)")).filter((l) => l === "name"), ["name"]);
});

test("only the statement under the cursor counts", () => {
  assert.deepEqual(labels(at("select * from customers;\nselect * from orders where |")).slice(0, 2), ["id", "customer_id"]);
  assert.deepEqual(labels(at("select * from customers where |;\nselect * from orders")).slice(0, 2), ["id", "name"]);
  assert.deepEqual(labels(at("select * from customers\nGO\nselect * from orders where |")).slice(0, 2), ["id", "customer_id"]);
  // "go" inside a line is just a word.
  assert.deepEqual(labels(at("select go from customers where |")).slice(0, 2), ["id", "name"]);
});

test("nothing inside strings, after AS, or for variables", () => {
  assert.deepEqual(at("select * from customers where name = 'a|").list, []);
  assert.deepEqual(at("select * from customers where name = 'abc' and c|").list.slice(0, 1).map((i) => i.label), ["city"]);
  assert.deepEqual(at("select name as |from customers").list, []);
  assert.deepEqual(at("select * from customers where id = @i|").list, []);
  assert.deepEqual(at("select * from customers where id = 12|").list, []);
  assert.deepEqual(at("-- from |\nselect 1").list, []);
  assert.deepEqual(at("|").list, []);
});

test("statement start offers keywords in the typed case, USE offers databases", () => {
  const e = env({ keywords: ["select", "set", "from"] });
  assert.deepEqual(texts(at("sel|", e)), ["select"]);
  assert.deepEqual(texts(at("SE|", e)).slice(0, 2), ["SELECT", "SET"]);
  assert.deepEqual(labels(at("use |")), ["shop", "archive", "master"]);
  // A column that is spelled exactly as typed, and nothing else: no list.
  assert.deepEqual(at("select * from customers c where c.city|").list, []);
});

test("each engine's own keywords, phrases, functions and types", () => {
  const find = (r, label) => r.list.find((i) => i.label === label);
  const pg = { kind: "postgres", database: "d", schema: buildSchema([["public", "t", "a"]]), databases: [], others: {} };
  const my = { kind: "mysql", database: "d", schema: buildSchema([["", "t", "a"]]), databases: [], others: {} };
  const lite = { kind: "sqlite", database: "main", schema: buildSchema([["", "t", "a"]]), databases: [], others: {} };
  // T-SQL functions, with what they take, in the case being typed.
  const g = find(at("select getd| from customers"), "getdate");
  assert.deepEqual([g.kind, g.detail, g.call], ["function", "()", true]);
  assert.equal(find(at("SELECT DATEA| FROM customers"), "DATEADD").detail, "(part, n, date)");
  assert.ok(find(at("select * from customers where isn|"), "isnull"));
  assert.ok(find(at("select * from customers where city = coal|"), "coalesce"));
  assert.ok(find(at("select strin|"), "string_agg"));
  // Not another engine's.
  assert.equal(find(at("select getd| from t", pg), "getdate"), undefined);
  assert.ok(find(at("select no| from t", pg), "now"));
  assert.ok(find(at("select date_f| from t", my), "date_format"));
  assert.ok(find(at("select strf| from t", lite), "strftime"));
  assert.equal(find(at("select no| from customers"), "now"), undefined);
  // Keywords and whole phrases.
  const gr = labels(at("select * from customers gr|"));
  assert.ok(gr.includes("group") && gr.indexOf("group") < gr.indexOf("group by"), gr.join());
  assert.ok(find(at("select * from customers c lef|"), "left join"));
  assert.ok(find(at("SELECT * FROM customers ORD|"), "ORDER BY"));
  assert.ok(find(at("beg|"), "begin tran"));
  assert.ok(find(at("select * from customers cro|"), "cross apply"));
  assert.ok(find(at("select * from t lim|", pg), "limit"));
  assert.equal(find(at("select * from customers lim|"), "limit"), undefined);
  assert.ok(find(at("pra|", lite), "pragma"));
  assert.ok(find(at("sho|", my), "show tables"));
  // System variables.
  assert.deepEqual(labels(at("select @@ro|")), ["@@rowcount"]);
  assert.equal(find(at("select @@ro|"), "@@rowcount").call, false);
  assert.deepEqual(at("select @ro|").list, []);
  // Types where a type goes.
  assert.ok(find(at("declare @n nv|"), "nvarchar"));
  assert.equal(at("declare @n |").an.ctx.type, "type");
  assert.ok(find(at("select cast(id as dec|) from customers"), "decimal"));
  assert.ok(find(at("select cast(a as json|) from t", pg), "jsonb"));
  assert.deepEqual(at("select id as |from customers").list, []);
  // A keyword isn't matched in the middle of a word, a column is.
  assert.equal(find(at("select * from customers where nam|"), "name").kind, "column");
  assert.equal(labels(at("select * from orders where ota|")).includes("total"), true);
  assert.equal(labels(at("select * from orders where ect|")).includes("select"), false);
});

test("EXEC offers the database's procedures", () => {
  const e = env({ routines: [{ schema: "dbo", name: "usp_close_orders", kind: "procedure" }, { schema: "sales", name: "usp_report", kind: "procedure" }, { schema: "dbo", name: "fn_total", kind: "function" }] });
  const r = at("exec |", e);
  assert.deepEqual(labels(r), ["usp_close_orders", "usp_report", "fn_total"]);
  assert.equal(r.list[1].text, "sales.usp_report");
  assert.deepEqual(labels(at("execute usp_c|", e)), ["usp_close_orders"]);
  // A user-defined function is offered where expressions go.
  assert.ok(at("select fn_| from customers", e).list.some((i) => i.label === "fn_total" && i.kind === "routine"));
});

test("before a FROM exists, any column matches after two letters", () => {
  assert.deepEqual(labels(at("select tot|")).slice(0, 1), ["total"]);
  assert.deepEqual(labels(at("select t|")).includes("total"), false);
});
