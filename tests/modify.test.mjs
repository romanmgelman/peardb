import test from "node:test";
import assert from "node:assert/strict";
import { parseSingleTable, resolveTable, editPlan, literal, updateSql, deleteSql, insertSql, reinsertSql, selectRowSql, keyOf, parseInput } from "../ui/js/modify.js";

test("finds the single table of a plain SELECT", () => {
  assert.deepEqual(parseSingleTable("select * from people"), ["people"]);
  assert.deepEqual(parseSingleTable("SELECT TOP 100 *\nFROM [dbo].[My Table];"), ["dbo", "My Table"]);
  assert.deepEqual(parseSingleTable('select id, name from "public"."t""x" p where p.id > 3 order by 1 limit 5;'), ["public", 't"x']);
  assert.deepEqual(parseSingleTable("-- note; with a semicolon\nselect a, (select max(x) from other) m from `shop`.`items` as i where a = 'from b, c'"), ["shop", "items"]);
  assert.deepEqual(parseSingleTable("select * from t where x in (select y from u join v on 1=1)"), ["t"]);
  assert.deepEqual(parseSingleTable("select * from dbo.t with (nolock) where a = 1"), ["dbo", "t"]);
  assert.deepEqual(parseSingleTable("select * from t order by id;  \n"), ["t"]);
});

test("refuses anything that isn't one table's rows", () => {
  for (const sql of [
    "select * from a join b on a.id = b.id",
    "select * from a, b",
    "select * from a union select * from b",
    "select country, count(*) from people group by country",
    "select * from (select * from t) x",
    "select 1",
    "update t set a = 1",
    "with c as (select * from t) select * from c",
    "select * from a; select * from b",
    "select * from a\nGO\nselect * from b",
    "select * into copy from t",
  ])
    assert.equal(parseSingleTable(sql), null, sql);
});

test("resolves name parts per engine", () => {
  assert.deepEqual(resolveTable(["dbo", "t"], "mssql", "Shop"), { schema: "dbo", name: "t" });
  assert.deepEqual(resolveTable(["Shop", "dbo", "t"], "mssql", "shop"), { schema: "dbo", name: "t" });
  assert.equal(resolveTable(["Other", "dbo", "t"], "mssql", "Shop"), null);
  assert.deepEqual(resolveTable(["t"], "postgres", "db"), { schema: "", name: "t" });
  assert.deepEqual(resolveTable(["shop", "t"], "mysql", "shop"), { schema: "", name: "t" });
  assert.equal(resolveTable(["other", "t"], "mysql", "shop"), null);
  assert.deepEqual(resolveTable(["main", "t"], "sqlite", null), { schema: "", name: "t" });
});

const TABLE = [
  { name: "id", ty: "int IDENTITY", nullable: false, pk: true, default: null },
  { name: "name", ty: "nvarchar(50)", nullable: false, pk: false, default: null },
  { name: "score", ty: "decimal(9,2)", nullable: true, pk: false, default: null },
  { name: "photo", ty: "varbinary(max)", nullable: true, pk: false, default: null },
  { name: "total", ty: "AS ([score]*(2))", nullable: true, pk: false, default: null },
];
const plan = (kind = "mssql", cols = ["id", "Name", "score", "photo", "total", "score * 2", "name"]) => editPlan({ schema: "dbo", name: "people" }, TABLE, cols.map((name) => ({ name })), kind);

test("plans which columns can be edited", () => {
  const p = plan();
  assert.deepEqual(p.pk, [{ name: "id", idx: 0 }]);
  assert.deepEqual(p.cols.map((c) => (c ? `${c.name}:${c.editable ? "e" : "-"}${c.insertable ? "i" : "-"}` : null)), ["id:-i", "name:ei", "score:ei", "photo:--", "total:--", null, null]);
  assert.match(plan("mssql", ["name", "score"]).error, /key column id/);
  assert.match(editPlan({ schema: "", name: "t" }, [{ name: "a", ty: "int", nullable: true, pk: false }], [{ name: "a" }], "sqlite").error, /no primary key/);
  assert.match(editPlan({ schema: "", name: "t" }, [], [{ name: "a" }], "sqlite").error, /Couldn't find/);
});

test("writes literals for each engine", () => {
  assert.equal(literal("mssql", "O'Brien", "nvarchar(50)"), "N'O''Brien'");
  assert.equal(literal("postgres", "O'Brien", "text"), "'O''Brien'");
  assert.equal(literal("mysql", "a\\b'c", "varchar(9)"), "'a\\\\b''c'");
  assert.equal(literal("postgres", "12.50", "numeric(9,2)"), "12.50");
  assert.equal(literal("postgres", "12 apples", "numeric(9,2)"), "'12 apples'");
  assert.equal(literal("sqlite", "42", "TEXT"), "'42'");
  assert.equal(literal("sqlite", null, "TEXT"), "NULL");
  assert.equal(literal("mssql", 7, "int"), "7");
  assert.equal(literal("sqlite", "0x00FF", "BLOB"), "X'00FF'");
  assert.equal(literal("mssql", "0x00FF", "varbinary(8)"), "0x00FF");
});

test("builds the statements", () => {
  const p = plan();
  const key = keyOf(p, [5, "Ada", "9.50", null, "19.00", "19.00", "Ada"]);
  assert.deepEqual(key, { id: 5 });
  assert.equal(updateSql(p, key, "name", "Zoë"), "UPDATE [dbo].[people] SET [name] = N'Zoë' WHERE [id] = 5");
  assert.equal(updateSql(p, key, "score", null), "UPDATE [dbo].[people] SET [score] = NULL WHERE [id] = 5");
  assert.equal(deleteSql(p, key), "DELETE FROM [dbo].[people] WHERE [id] = 5");
  assert.equal(selectRowSql(p, key), "SELECT [id], [name], [score], [photo], [total] FROM [dbo].[people] WHERE [id] = 5");
  assert.equal(selectRowSql(p, key, true), "SELECT * FROM [dbo].[people] WHERE [id] = 5");
  // SQL Server: generated key, read back in the same batch.
  assert.deepEqual(insertSql(p, { name: "New" }), { statements: ["INSERT INTO [dbo].[people] ([name]) VALUES (N'New');\nSELECT [id], [name], [score], [photo], [total] FROM [dbo].[people] WHERE [id] = SCOPE_IDENTITY()"], readBack: true });
  assert.deepEqual(insertSql(plan("postgres"), { name: "New" }).statements, ['INSERT INTO "dbo"."people" ("name") VALUES (\'New\') RETURNING "id", "name", "score", "photo", "total"']);
  assert.deepEqual(insertSql(plan("mysql"), {}).statements, ["INSERT INTO `dbo`.`people` () VALUES ()", "SELECT `id`, `name`, `score`, `photo`, `total` FROM `dbo`.`people` WHERE `id` = LAST_INSERT_ID()"]);
  assert.deepEqual(insertSql(plan("odbc"), { id: "9", name: "x" }).statements, ['INSERT INTO "dbo"."people" ("id", "name") VALUES (9, \'x\')', 'SELECT "id", "name", "score", "photo", "total" FROM "dbo"."people" WHERE "id" = 9']);
  assert.equal(insertSql(plan("odbc"), { name: "x" }).readBack, false);
  // Undoing a delete: every stored column except computed ones, with identity insert on SQL Server.
  assert.deepEqual(reinsertSql(p, { id: 5, name: "Ada", score: "9.50", photo: "0x00FF", total: "19.00" }), [
    "SET IDENTITY_INSERT [dbo].[people] ON",
    "INSERT INTO [dbo].[people] ([id], [name], [score], [photo]) VALUES (5, N'Ada', 9.50, 0x00FF)",
    "SET IDENTITY_INSERT [dbo].[people] OFF",
  ]);
  assert.equal(reinsertSql(plan("sqlite"), { id: 5, name: "Ada" }).length, 1);
});

test("reads what was typed", () => {
  const p = plan();
  assert.equal(parseInput("", p.cols[2]), null); // a number column: empty is NULL
  assert.equal(parseInput("", p.cols[1]), ""); // a text column: empty string
  assert.equal(parseInput("7", p.cols[2]), "7");
});

test("one UPDATE for all of a row's changed columns", async () => {
  const { updateRowSql } = await import("../ui/js/modify.js");
  assert.equal(updateRowSql(plan(), { id: 7 }, { Name: "O'Neil", score: null }), "UPDATE [dbo].[people] SET [Name] = N'O''Neil', [score] = NULL WHERE [id] = 7");
  assert.equal(updateRowSql(plan("postgres"), { id: 7 }, { id: 8 }), 'UPDATE "dbo"."people" SET "id" = 8 WHERE "id" = 7');
});

test("reads clipboard text as rows of cells", async () => {
  const { parseClipboard } = await import("../ui/js/modify.js");
  assert.deepEqual(parseClipboard("a"), [["a"]]);
  assert.deepEqual(parseClipboard("a\tb\nc\td"), [["a", "b"], ["c", "d"]]);
  assert.deepEqual(parseClipboard("a\tb\r\nc\td\r\n"), [["a", "b"], ["c", "d"]]); // from Excel
  assert.deepEqual(parseClipboard("a\t\n\tb\n"), [["a", ""], ["", "b"]]);
  assert.deepEqual(parseClipboard("a\n\nb"), [["a"], [""], ["b"]]);
  assert.deepEqual(parseClipboard('"two\nlines"\tx\n"say ""hi"""\ty'), [["two\nlines", "x"], ['say "hi"', "y"]]);
  assert.deepEqual(parseClipboard('"quoted"'), [["quoted"]]);
  assert.deepEqual(parseClipboard('"not closed\tb'), [['"not closed', "b"]]);
  assert.deepEqual(parseClipboard('6" nail\tb'), [['6" nail', "b"]]);
  assert.deepEqual(parseClipboard('"a" b\tc'), [['"a" b', "c"]]);
  assert.deepEqual(parseClipboard(""), []);
});

test("places a pasted block like a spreadsheet", async () => {
  const { pasteTargets } = await import("../ui/js/modify.js");
  const at = (t) => t.cells.map((x) => `${x.r},${x.c}=${x.text}`).join(" ");
  // One value fills the selection.
  assert.equal(at(pasteTargets([["x"]], { r1: 1, r2: 3, c1: 2, c2: 2 }, 10, 5)), "1,2=x 2,2=x 3,2=x");
  // A block goes in from the top-left cell.
  assert.equal(at(pasteTargets([["a", "b"], ["c", "d"]], { r1: 0, r2: 0, c1: 1, c2: 1 }, 10, 5)), "0,1=a 0,2=b 1,1=c 1,2=d");
  // Repeated when the selection is a whole number of blocks.
  assert.equal(at(pasteTargets([["a"], ["b"]], { r1: 0, r2: 3, c1: 0, c2: 0 }, 10, 5)), "0,0=a 1,0=b 2,0=a 3,0=b");
  assert.equal(at(pasteTargets([["a", "b"]], { r1: 0, r2: 1, c1: 0, c2: 1 }, 10, 5)), "0,0=a 0,1=b 1,0=a 1,1=b");
  // Not a whole number: once.
  assert.equal(at(pasteTargets([["a"], ["b"]], { r1: 0, r2: 2, c1: 0, c2: 0 }, 10, 5)), "0,0=a 1,0=b");
  // Past the end: left out, and counted.
  const t = pasteTargets([["a", "b"], ["c", "d"], ["e", "f"]], { r1: 8, r2: 8, c1: 4, c2: 4 }, 10, 5);
  assert.equal(at(t), "8,4=a 9,4=c");
  assert.deepEqual([t.clippedRows, t.clippedCols], [1, 1]);
  // Ragged rows: missing cells are empty.
  assert.equal(at(pasteTargets([["a", "b"], ["c"]], { r1: 0, r2: 0, c1: 0, c2: 0 }, 10, 5)), "0,0=a 0,1=b 1,0=c 1,1=");
});

test("reads pasted cells", async () => {
  const { parsePasted } = await import("../ui/js/modify.js");
  const p = plan();
  assert.equal(parsePasted("NULL", { ...p.cols[1], nullable: true }), null);
  assert.equal(parsePasted("NULL", { ...p.cols[1], nullable: false }), "NULL");
  assert.equal(parsePasted("", p.cols[2]), null);
  assert.equal(parsePasted("7", p.cols[2]), "7");
});
