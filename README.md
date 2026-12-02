<div align="center">

<img src="icons/icon.png" alt="Pear DB" width="128" height="128">

# Pear DB

**A fast, lightweight SQL client for SQL Server, PostgreSQL, MySQL, SQLite and ODBC.**

Windows · macOS (Apple Silicon) · Linux: build from source (not yet tested)

[![Release](https://img.shields.io/github/v/release/romanmgelman/peardb?style=flat-square&color=0a84ff)](https://github.com/romanmgelman/peardb/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

</div>

---

Pear DB is a small desktop SQL client in the spirit of SqlDbx: one window, quick to start, many databases. It shares its look with [Pear Mail](https://github.com/romanmgelman/pearmail): a list of the current database's tables, views and routines beside a work area with query tabs above a results grid, in light and dark themes. It is written in Rust on Tauri 2, with a plain HTML/CSS/ES-module frontend and no Node build step.

## Highlights

- **Five engines, one window.** SQL Server (and Azure SQL), PostgreSQL, MySQL / MariaDB and SQLite work out of the box with built-in drivers: no client libraries to install. Anything else with an ODBC driver (Sybase, Oracle, DB2, Access…) connects through ODBC.
- **Query tabs.** Each tab has its own database session, so temp tables and transactions don't leak between tabs. Drag a tab to rearrange them; double-click it to rename it. Tabs and their text are restored when you reopen the app.
- **Run what you mean.** Run the whole script, just the selection, or the statement under the cursor. Scripts are split the way each engine expects: `GO` batches for SQL Server, `;` for the others (PostgreSQL dollar quotes and MySQL `DELIMITER` understood).
- **A grid built for large results.** Only what's on screen is drawn, so millions of rows scroll smoothly. Results are cut off at a row limit you choose in Settings (50,000 by default), or not at all with **No limit**. Sort by clicking a header, filter rows as you type, select cells like a spreadsheet (with the sum and average of the numbers in it in the status bar, whatever its size), copy with or without headers.
- **Modify.** Turn on **Modify** above a result to change its rows in place: double-click (or F2, or just type) to edit a cell, Ctrl+Delete to set the selected cells to NULL, add rows, delete rows. With several cells selected, type a value and press Enter to put it in all of them. Paste (Ctrl+V) works like a spreadsheet: one copied value fills every selected cell, and a copied block goes in from the top-left selected cell. Nothing is written yet: changed cells and new rows are tinted red, rows to delete are struck through, and **Undo** (Ctrl+Z) takes them back one at a time. In Modify mode the button becomes **Apply**, with Add Row, Delete Row and **Discard** beside it; Discard drops whatever hasn’t been applied and leaves Modify. Apply writes everything in one transaction: every change must touch exactly one row, and if the server refuses any of them nothing is written and the row at fault is selected. It works on a SELECT from a single table that includes the table's primary key. Changes go through a connection of their own, so a transaction you have open in the query tab is never committed by them.
- **Export.** Excel (.xlsx, with numbers as numbers and a frozen header row), CSV, tab-separated, JSON or SQL `INSERT` statements: every row, or just the selected cells.
- **Schema browser.** Tables, views, procedures and functions, each in its own section, with their columns, types and keys; search as you type; script a `SELECT` or the object's definition.
- **Each engine’s own SQL.** T-SQL, PostgreSQL, MySQL and SQLite each get their own keywords, data types and built-in functions, both colored in the editor and offered as you type: functions with what they take (`DATEADD(part, n, date)`), whole phrases (`LEFT JOIN`, `BEGIN TRY`, `ON CONFLICT DO NOTHING`), types after `DECLARE @x` and `CAST(… AS`, `@@` variables, and the database’s procedures after `EXEC`. The lists are in `ui/js/dialects.js`.
- **Completion that knows where you are.** After `WHERE`, `SELECT`, `ON` or `SET` it offers the columns of the tables the statement uses (through aliases too: `c.` after `FROM customers c`); after `FROM` and `JOIN`, tables; after `schema.`, that schema's tables. On SQL Server, `otherdb..` and `otherdb.schema.` list the tables of another database on the same server, and their columns follow; on MySQL, `otherdb.` does the same.
- **A live row count.** While a query runs, the status bar shows the time so far and how many rows have arrived.
- **A time limit.** A query still running after the time set in Settings (5 minutes by default, or never) is stopped, and the rows that had arrived are shown, marked as incomplete. PostgreSQL and MySQL are told to stop the statement; the tab reconnects on its next run.
- **Messages as the server sent them.** `PRINT` output, "Changed database context to …", rows affected per statement and PostgreSQL notices appear in Messages, in order with the results.
- **Errors point at the line.** A server's "line 3" is mapped back to the line in your editor, even when you ran a selection or a later batch.
- **Stop.** PostgreSQL and MySQL cancel the statement on the server and keep the session; other engines drop the connection and reconnect on the next run.
- **Private by design.** Passwords live only in the operating system's credential store (Windows Credential Manager, or the Keychain on macOS), never in Pear DB's files.

## Install

### Windows

1. Download `peardb.exe` from the [latest release](https://github.com/romanmgelman/peardb/releases/latest).
2. Run it. No installer is needed. It requires the WebView2 runtime, which ships with Windows 11 and most Windows 10 PCs.
3. Add your first connection when it asks.

Pear DB updates itself: new versions download in the background and install when you click **Restart** (or the next time you quit). Each update is checked against the developer's signature first. You can turn this off in **Settings → Updates**.

> [!NOTE]
> The executable isn't code-signed yet, so Windows SmartScreen may warn on first launch. Choose **More info → Run anyway**, or [build it yourself](#build-from-source).

### macOS (Apple Silicon)

1. Download `PearDB-<version>-macos-arm64.zip` from the [latest release](https://github.com/romanmgelman/peardb/releases/latest) and open it.
2. Drag **Pear DB** to your Applications folder.
3. The app isn't notarized by Apple yet, so the first time you open it macOS refuses. Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to the Pear DB message. After that it opens normally.

The Mac version doesn't update itself yet: download the new version from the releases page. ODBC's driver manager is included; you still install the ODBC driver for your database yourself. Intel Macs aren't supported by the download; build from source there.

**Linux:** there's no download yet. You can try building from source (see below); expect that it may need fixes.

## Build from source

You need a Rust toolchain and Tauri's usual system pieces. Windows and macOS (Apple Silicon) builds are tested; the Linux row is where to start, not a promise that it builds.

| Platform | Needs |
|---|---|
| Windows 10 / 11 | Rust (MSVC), Visual Studio Build Tools with the C++ workload, the WebView2 runtime (included with Windows 11) |
| macOS | Rust, Xcode command line tools. For ODBC: `brew install unixodbc` |
| Linux (untested) | Rust, `webkit2gtk-4.1`, `libssl`, `libdbus` and `libsecret` development packages (see [Tauri's prerequisites](https://tauri.app/start/prerequisites/)). For ODBC: `unixodbc-dev` |

```
cargo build --release
cargo test
```

The result is a single executable, `target/release/peardb` (`peardb.exe` on Windows). The frontend in `ui/` is embedded into it at compile time.

ODBC support is a Cargo feature that is on by default. To build without it (for example on a Mac or Linux machine with no unixODBC):

```
cargo build --release --no-default-features
```

Windows authentication for SQL Server (sign in as the current Windows user) is available in Windows builds only.

## Connecting

Each query tab has a connection and a database, chosen in the two menus before **Run**; the object list on the left shows whatever the current tab is connected to. The connection menu is also where connections are managed: **Add Connection…**, and Edit, Disconnect and Remove for the one in use. The two buttons in front of them are **Reconnect** and **Refresh Object List**. Reconnect gives the query a fresh connection (temporary tables and an open transaction are dropped) and reloads the object list. Saving a connection tests it first. When you edit a connection, a saved password shows as dots: leave them to keep it, type over them to change it.

| Engine | What to enter |
|---|---|
| SQL Server | Server (`host`, `host\instance` or `host,port`), then a SQL Server login or Windows authentication. Turn on **Trust the server's certificate** for local and test servers with self-signed certificates. |
| PostgreSQL | Host, port (5432), user, password, and optionally the database to open first. |
| MySQL / MariaDB | Host, port (3306), user, password, and optionally a database. |
| SQLite | The database file (**Browse…**), or **New…** to create one. |
| ODBC | A data source name (DSNs set up on the computer are suggested), or a full connection string such as `Driver={…};Server=…;`. |

## Keyboard shortcuts


| Keys | Action |
|---|---|
| Ctrl+E | Run the selected text (the whole query when nothing is selected) |
| Ctrl+Shift+E | Run the whole query, even when text is selected |
| Ctrl+Shift+Enter | Run the statement under the cursor |
| Shift+F5 or Ctrl+. | Stop |
| Ctrl+T or Ctrl+N | New query tab |
| Ctrl+W | Close tab |
| Ctrl+Tab / Ctrl+Shift+Tab | Next / previous tab |
| Ctrl+Shift+PageUp / PageDown | Move the tab left / right (or drag it) |
| Ctrl+1 … Ctrl+9 | Go to tab |
| Ctrl+S / Ctrl+Shift+S | Save script / Save As |
| Ctrl+O | Open script |
| Ctrl+Space | Complete |
| Ctrl+/ | Comment or uncomment |
| Ctrl+F | Find in the editor |
| Ctrl+P | Search objects |
| F6 | Switch between editor and results |
| Ctrl+C / Ctrl+Shift+C | Copy cells / with column names |
| Ctrl+A | Select all cells |
| F2 or Enter, Ctrl+V, Ctrl+Delete, Delete, Ctrl+Z | Modify mode: edit cell, paste over the selection, set NULL, mark selected rows for deletion, undo (all before Apply) |
| Ctrl+, | Settings |

## Tests

`node --test tests/modify.test.mjs tests/complete.test.mjs` covers the query parser and SQL writer behind Modify, and completion. `cargo test` runs the unit tests and the end-to-end driver tests. SQLite always runs; ODBC runs on Windows against the text driver that comes with Office (skipped if absent). The server engines run when you point them at a server:

```
PEARDB_TEST_MSSQL=sa:Password@localhost:1433
PEARDB_TEST_PG=postgres:Password@localhost:5432
PEARDB_TEST_MYSQL=root:Password@localhost:3306
```

Each creates and removes its own `peardb_test` database or schema.

## Project layout

| Path | Contents |
|---|---|
| `src/db/` | The drivers (`mssql`, `pg`, `mysql`, `sqlite`, `odbc`) behind one interface, and the schema queries |
| `src/split.rs` | Splitting scripts into batches and statements |
| `src/commands.rs` | What the UI can call: sessions, running and stopping scripts, schema, files |
| `src/store.rs` | Saved connections (`connections.json` in the app's data folder) and the keychain |
| `src/updater.rs` | Self-update from GitHub Releases: checksum and signature check, swapping the executable |
| `examples/release_key.rs` | Makes the release signing key and signs a build (not part of the app) |
| `ui/` | Frontend: plain HTML, CSS and ES modules (no bundler) |
| `ui/js/modify.js` | Modify mode: which table a query reads, and the SQL for each change |
| `ui/js/complete.js` | Completion: where the cursor is in a statement, and what belongs there |
| `tests/` | Frontend unit tests |
| `ui/vendor/codemirror/` | CodeMirror 5, the SQL editor |
| `vendor/tiberius/` | The SQL Server driver (tiberius 0.13) with a small patch, marked "Pear DB patch" in its source, that passes on the server's informational messages and row counts. `Cargo.toml` points at it with `[patch.crates-io]` |

Set `PEARDB_DATA_DIR` to keep the connection list somewhere else, which is handy for development.

## Releasing

Updates are only accepted if they are signed with the release key, whose public half is in `src/updater.rs`. The private half lives outside the repository, in `%USERPROFILE%\.peardb-release-key`.

```
cargo build --release
cargo run --release --example release_key -- sign target\release\peardb.exe
gh release create v0.1.1 target\release\peardb.exe target\release\peardb.exe.sig
```

Bump the version in `Cargo.toml` and `tauri.conf.json` first: installed copies only take a release whose version is higher than their own.

## Not there yet

Execution plans, schema comparison and a stored procedure debugger.

## License

MIT. Bundled third-party code keeps its own license: [CodeMirror](ui/vendor/codemirror/LICENSE) (MIT), [tiberius](vendor/tiberius/LICENSE-MIT.txt) (MIT or Apache 2.0).
