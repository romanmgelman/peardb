// What each database's SQL is made of: its keywords, the phrases they usually come in,
// its data types and its built-in functions. The editor colors text from these, and
// completion offers them. Pure data, no DOM.

const words = (s) => s.trim().split(/\s+/);

/** Keywords nearly every engine shares. */
const CORE = words(`
  add all alter and any as asc between by case check column constraint create cross
  default delete desc distinct drop else end except exists foreign from full group
  having in index inner insert intersect into is join key left like not null on or order
  outer primary references right select set table then union unique update values view
  when where with begin commit rollback transaction grant revoke to trigger procedure
  function returns return declare if while over partition rows range preceding following
  unbounded current row cascade restrict escape collate schema database
`);

/**
 * Words that can't be used as a name without quoting, in every engine. (The full keyword
 * lists below include many words that are only special in some places.)
 */
export const RESERVED = new Set(words(`
  add all alter and any as asc between by case check column constraint create cross default delete desc
  distinct drop else end except exists foreign from full group having in index inner insert intersect into
  is join key left like not null on or order outer primary references right select set table then union
  unique update values view when where with user
`));

/**
 * Keywords that are also everyday column names. Coloring them wherever they appear
 * would be wrong far more often than right, so they are left out of the lists.
 */
export const TOO_COMMON = new Set(words(`
  type level first last views plan file read disk load rule save static dynamic global local prior relative
  absolute login role unknown fast force hash loop remote expand owner language comment policy domain record
  stable cluster status columns tables variables after long reads usage option keys condition engine innodb
  found handler action query no of name value state date time year month day hour minute second
`));

/** Phrases worth offering whole. */
const CORE_PHRASES = [
  "SELECT * FROM", "SELECT DISTINCT", "INSERT INTO", "DELETE FROM", "GROUP BY", "ORDER BY", "PARTITION BY",
  "INNER JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL JOIN", "CROSS JOIN", "LEFT OUTER JOIN", "RIGHT OUTER JOIN", "FULL OUTER JOIN",
  "UNION ALL", "IS NULL", "IS NOT NULL", "NOT IN", "NOT LIKE", "NOT EXISTS", "NOT NULL", "PRIMARY KEY", "FOREIGN KEY",
  "CREATE TABLE", "CREATE VIEW", "CREATE INDEX", "CREATE UNIQUE INDEX", "ALTER TABLE", "DROP TABLE", "DROP VIEW", "DROP INDEX",
  "ADD COLUMN", "ADD CONSTRAINT", "CASE WHEN", "ROWS BETWEEN", "UNBOUNDED PRECEDING", "CURRENT ROW",
];

const CORE_FUNCTIONS = [
  "AVG(expr)", "COUNT(expr)", "MAX(expr)", "MIN(expr)", "SUM(expr)", "CAST(expr AS type)", "COALESCE(value, ...)", "NULLIF(a, b)",
  "ABS(n)", "ROUND(n, digits)", "LOWER(text)", "UPPER(text)", "TRIM(text)", "LTRIM(text)", "RTRIM(text)", "REPLACE(text, from, to)",
  "ROW_NUMBER()", "RANK()", "DENSE_RANK()", "NTILE(n)", "LAG(expr, offset, default)", "LEAD(expr, offset, default)",
  "FIRST_VALUE(expr)", "LAST_VALUE(expr)",
];

const MSSQL = {
  keywords: words(`
    apply authorization backup break browse bulk checkpoint clustered nonclustered columnstore compute contains
    containstable continue cursor dbcc deallocate deny disk distributed dump errlvl exec execute exit external fetch
    file fillfactor for freetext freetexttable go goto holdlock identity identity_insert identitycol include kill
    lineno load merge national nocheck nocount nolock nowait of off offset offsets open opendatasource openquery
    openrowset openxml option output percent pivot unpivot plan precision print proc public raiserror read readpast
    readtext reconfigure replication restore revert rowcount rowguidcol rule save securityaudit
    semantickeyphrasetable session_user setuser shutdown some statistics tablesample textsize throw top tran
    truncate try catch tsequal updatetext use user using varying waitfor delay within writetext xact_abort
    ansi_nulls quoted_identifier matched output inserted deleted next only ties rollup cube grouping sets
    recompile encryption schemabinding persisted sparse filestream readonly out synonym sequence type login role
    isolation level committed uncommitted repeatable serializable snapshot nolock rowlock tablock updlock xlock
    readcommitted readuncommitted paglock tablockx maxdop optimize unknown fast force hash loop remote expand views
    first last absolute relative prior scroll static dynamic forward_only keyset global local
  `),
  phrases: [
    "SELECT TOP", "SELECT TOP 100 * FROM", "BEGIN TRAN", "BEGIN TRANSACTION", "COMMIT TRAN", "ROLLBACK TRAN", "BEGIN TRY", "END TRY", "BEGIN CATCH", "END CATCH",
    "CROSS APPLY", "OUTER APPLY", "WITH (NOLOCK)", "SET NOCOUNT ON", "SET NOCOUNT OFF", "SET XACT_ABORT ON", "SET IDENTITY_INSERT", "SET TRANSACTION ISOLATION LEVEL",
    "CREATE PROCEDURE", "CREATE OR ALTER PROCEDURE", "ALTER PROCEDURE", "CREATE FUNCTION", "CREATE OR ALTER FUNCTION", "CREATE OR ALTER VIEW", "CREATE TRIGGER",
    "CREATE CLUSTERED INDEX", "CREATE NONCLUSTERED INDEX", "DROP TABLE IF EXISTS", "DROP PROCEDURE", "TRUNCATE TABLE", "IF EXISTS", "IF NOT EXISTS", "IF OBJECT_ID",
    "OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY", "FETCH NEXT", "FOR XML PATH", "FOR JSON PATH", "FOR JSON AUTO", "WHEN MATCHED THEN", "WHEN NOT MATCHED THEN",
    "WAITFOR DELAY", "DECLARE @", "EXEC sp_help", "EXEC sp_helptext", "EXEC sp_who2", "EXEC sp_executesql", "OPTION (RECOMPILE)", "WITHIN GROUP (ORDER BY",
    "PRINT", "RAISERROR", "THROW", "RETURN", "GO",
  ],
  types: words(`
    bigint int smallint tinyint bit decimal numeric money smallmoney float real date time datetime datetime2
    datetimeoffset smalldatetime char varchar text nchar nvarchar ntext binary varbinary image uniqueidentifier
    xml sql_variant hierarchyid geography geometry rowversion timestamp sysname cursor table json
    varchar(max) nvarchar(max) varbinary(max)
  `),
  functions: [
    // text
    "LEN(text)", "DATALENGTH(expr)", "LEFT(text, n)", "RIGHT(text, n)", "SUBSTRING(text, start, length)", "CHARINDEX(find, text, start)", "PATINDEX(pattern, text)",
    "STUFF(text, start, length, new)", "REPLICATE(text, n)", "REVERSE(text)", "SPACE(n)", "STR(n, length, decimals)", "CONCAT(a, b, ...)", "CONCAT_WS(separator, a, b, ...)",
    "STRING_AGG(expr, separator)", "STRING_SPLIT(text, separator)", "STRING_ESCAPE(text, type)", "TRANSLATE(text, from, to)", "QUOTENAME(name)", "FORMAT(value, format)",
    "ASCII(char)", "CHAR(code)", "NCHAR(code)", "UNICODE(char)", "SOUNDEX(text)", "DIFFERENCE(a, b)",
    // dates
    "GETDATE()", "GETUTCDATE()", "SYSDATETIME()", "SYSUTCDATETIME()", "SYSDATETIMEOFFSET()", "CURRENT_TIMESTAMP", "DATEADD(part, n, date)", "DATEDIFF(part, start, end)",
    "DATEDIFF_BIG(part, start, end)", "DATEPART(part, date)", "DATENAME(part, date)", "DATEFROMPARTS(year, month, day)", "DATETIMEFROMPARTS(y, m, d, h, mi, s, ms)",
    "DATETRUNC(part, date)", "EOMONTH(date, months)", "YEAR(date)", "MONTH(date)", "DAY(date)", "ISDATE(expr)", "SWITCHOFFSET(value, offset)", "TODATETIMEOFFSET(value, offset)",
    // conversion and logic
    "CONVERT(type, expr, style)", "TRY_CONVERT(type, expr, style)", "TRY_CAST(expr AS type)", "PARSE(text AS type)", "TRY_PARSE(text AS type)", "ISNULL(expr, replacement)",
    "IIF(condition, then, else)", "CHOOSE(index, a, b, ...)", "ISNUMERIC(expr)", "GREATEST(a, b, ...)", "LEAST(a, b, ...)",
    // numbers
    "CEILING(n)", "FLOOR(n)", "POWER(n, exponent)", "SQRT(n)", "SQUARE(n)", "SIGN(n)", "RAND(seed)", "LOG(n, base)", "LOG10(n)", "EXP(n)", "PI()",
    // aggregates and windows
    "COUNT_BIG(expr)", "STDEV(expr)", "STDEVP(expr)", "VAR(expr)", "VARP(expr)", "CHECKSUM(expr, ...)", "CHECKSUM_AGG(expr)", "GROUPING(column)",
    "PERCENT_RANK()", "CUME_DIST()", "PERCENTILE_CONT(fraction)", "PERCENTILE_DISC(fraction)",
    // identity, system and metadata
    "NEWID()", "NEWSEQUENTIALID()", "SCOPE_IDENTITY()", "IDENT_CURRENT(table)", "@@IDENTITY", "@@ROWCOUNT", "@@ERROR", "@@TRANCOUNT", "@@VERSION", "@@SERVERNAME", "@@SPID",
    "@@FETCH_STATUS", "@@PROCID", "@@NESTLEVEL", "ROWCOUNT_BIG()", "XACT_STATE()", "ERROR_MESSAGE()", "ERROR_NUMBER()", "ERROR_LINE()", "ERROR_PROCEDURE()",
    "ERROR_SEVERITY()", "ERROR_STATE()", "DB_NAME(id)", "DB_ID(name)", "OBJECT_ID(name, type)", "OBJECT_NAME(id)", "OBJECT_SCHEMA_NAME(id)", "OBJECT_DEFINITION(id)",
    "SCHEMA_NAME(id)", "SCHEMA_ID(name)", "COL_NAME(table_id, column_id)", "COL_LENGTH(table, column)", "COLUMNPROPERTY(id, column, property)", "OBJECTPROPERTY(id, property)",
    "TYPE_NAME(id)", "SUSER_SNAME()", "SUSER_NAME()", "USER_NAME()", "SYSTEM_USER", "SESSION_USER", "CURRENT_USER", "ORIGINAL_LOGIN()", "HOST_NAME()", "APP_NAME()",
    "HAS_DBACCESS(database)", "IS_MEMBER(role)", "SERVERPROPERTY(property)", "DATABASEPROPERTYEX(database, property)", "HASHBYTES(algorithm, expr)",
    // JSON and XML
    "ISJSON(text)", "JSON_VALUE(json, path)", "JSON_QUERY(json, path)", "JSON_MODIFY(json, path, value)", "OPENJSON(json, path)", "OPENROWSET(...)", "OPENQUERY(server, query)",
  ],
};

const POSTGRES = {
  keywords: words(`
    analyse analyze array asymmetric authorization binary both cast concurrently current_catalog current_role
    current_schema do false true fetch for freeze ilike initially isnull lateral leading limit localtime
    localtimestamp natural notnull offset only overlaps placing returning similar some symmetric tablesample
    trailing using variadic verbose window explain vacuum copy truncate materialized refresh extension sequence
    owner rename language plpgsql security definer invoker immutable stable volatile perform raise notice
    exception loop exit continue elsif foreach record setof temp temporary unlogged conflict nothing do
    excluded generated always identity stored inherits tablespace reindex cluster listen notify savepoint
    release prepare execute deallocate comment owned search_path show reset lock nowait skip locked first last
    nulls filter within ordinality recursive distinct domain type enum policy role
  `),
  phrases: [
    "SELECT * FROM", "LIMIT 100", "LIMIT 100 OFFSET 0", "RETURNING *", "ON CONFLICT DO NOTHING", "ON CONFLICT DO UPDATE SET", "DISTINCT ON", "ILIKE",
    "CREATE TABLE IF NOT EXISTS", "DROP TABLE IF EXISTS", "CREATE OR REPLACE VIEW", "CREATE OR REPLACE FUNCTION", "CREATE MATERIALIZED VIEW", "REFRESH MATERIALIZED VIEW",
    "CREATE EXTENSION IF NOT EXISTS", "CREATE INDEX CONCURRENTLY", "CREATE SCHEMA", "TRUNCATE TABLE", "EXPLAIN ANALYZE", "VACUUM ANALYZE", "LEFT JOIN LATERAL",
    "CROSS JOIN LATERAL", "WITH RECURSIVE", "NULLS FIRST", "NULLS LAST", "FOR UPDATE", "FOR UPDATE SKIP LOCKED", "FETCH FIRST 10 ROWS ONLY", "SET search_path TO",
    "LANGUAGE plpgsql", "RAISE NOTICE", "RAISE EXCEPTION", "GENERATED ALWAYS AS IDENTITY", "IS DISTINCT FROM", "FILTER (WHERE",
  ],
  types: words(`
    bigint int8 integer int int4 smallint int2 serial bigserial smallserial boolean bool numeric decimal real
    float4 float8 money text varchar char character bytea date time timetz timestamp timestamptz interval uuid
    json jsonb xml inet cidr macaddr point line box circle tsvector tsquery int4range tsrange daterange oid
    regclass name citext hstore
  `),
  functions: [
    "LENGTH(text)", "CHAR_LENGTH(text)", "OCTET_LENGTH(text)", "LEFT(text, n)", "RIGHT(text, n)", "SUBSTRING(text FROM start FOR length)", "SUBSTR(text, start, length)",
    "POSITION(find IN text)", "STRPOS(text, find)", "CONCAT(a, b, ...)", "CONCAT_WS(separator, a, b, ...)", "STRING_AGG(expr, separator)", "ARRAY_AGG(expr)",
    "SPLIT_PART(text, separator, n)", "STRING_TO_ARRAY(text, separator)", "ARRAY_TO_STRING(array, separator)", "REGEXP_REPLACE(text, pattern, replacement, flags)",
    "REGEXP_MATCHES(text, pattern, flags)", "REGEXP_SPLIT_TO_TABLE(text, pattern)", "INITCAP(text)", "LPAD(text, length, fill)", "RPAD(text, length, fill)", "REPEAT(text, n)",
    "REVERSE(text)", "TRANSLATE(text, from, to)", "FORMAT(template, ...)", "QUOTE_IDENT(text)", "QUOTE_LITERAL(text)", "MD5(text)", "ENCODE(data, format)", "DECODE(text, format)",
    "TO_CHAR(value, format)", "TO_DATE(text, format)", "TO_TIMESTAMP(text, format)", "TO_NUMBER(text, format)",
    "NOW()", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "CLOCK_TIMESTAMP()", "AGE(timestamp, timestamp)", "DATE_TRUNC(part, timestamp)",
    "DATE_PART(part, timestamp)", "EXTRACT(part FROM timestamp)", "MAKE_DATE(year, month, day)", "MAKE_INTERVAL(...)", "JUSTIFY_INTERVAL(interval)",
    "GREATEST(a, b, ...)", "LEAST(a, b, ...)", "CEIL(n)", "CEILING(n)", "FLOOR(n)", "POWER(n, exponent)", "SQRT(n)", "MOD(a, b)", "RANDOM()", "TRUNC(n, digits)", "SIGN(n)",
    "LN(n)", "LOG(base, n)", "EXP(n)", "PI()", "GENERATE_SERIES(start, stop, step)", "UNNEST(array)", "ARRAY_LENGTH(array, dimension)", "CARDINALITY(array)",
    "BOOL_AND(expr)", "BOOL_OR(expr)", "EVERY(expr)", "STDDEV(expr)", "VARIANCE(expr)", "PERCENTILE_CONT(fraction)", "PERCENTILE_DISC(fraction)", "MODE()",
    "PERCENT_RANK()", "CUME_DIST()", "NTH_VALUE(expr, n)",
    "JSON_BUILD_OBJECT(key, value, ...)", "JSONB_BUILD_OBJECT(key, value, ...)", "JSON_AGG(expr)", "JSONB_AGG(expr)", "JSON_OBJECT_AGG(key, value)", "ROW_TO_JSON(record)",
    "TO_JSON(value)", "TO_JSONB(value)", "JSONB_SET(target, path, value)", "JSONB_ARRAY_ELEMENTS(jsonb)", "JSONB_EACH(jsonb)", "JSONB_PRETTY(jsonb)", "JSONB_TYPEOF(jsonb)",
    "GEN_RANDOM_UUID()", "NEXTVAL(sequence)", "CURRVAL(sequence)", "SETVAL(sequence, value)", "LASTVAL()", "CURRENT_USER", "SESSION_USER", "CURRENT_DATABASE()",
    "CURRENT_SCHEMA()", "VERSION()", "PG_SLEEP(seconds)", "PG_TYPEOF(value)", "PG_SIZE_PRETTY(bytes)", "PG_TOTAL_RELATION_SIZE(relation)", "PG_RELATION_SIZE(relation)",
    "PG_DATABASE_SIZE(name)", "PG_GET_VIEWDEF(view)", "PG_GET_FUNCTIONDEF(oid)", "PG_BACKEND_PID()", "PG_CANCEL_BACKEND(pid)", "PG_TERMINATE_BACKEND(pid)", "TO_REGCLASS(name)",
    "COL_DESCRIPTION(table_oid, column)", "OBJ_DESCRIPTION(oid, catalog)", "TXID_CURRENT()", "ROW(value, ...)", "ARRAY[value, ...]",
  ],
};

const MYSQL = {
  keywords: words(`
    accessible analyze auto_increment before binary both call change character charset condition continue
    convert cursor databases day_hour delayed describe deterministic div dual each elseif enclosed engine
    escaped exit explain false true fetch force fulltext generated high_priority ignore infile interval
    iterate keys kill leading leave limit lines load lock long loop low_priority match mod modifies natural
    optimize option optionally out outfile purge read reads regexp release rename repeat replace require
    resignal rlike schemas separator show signal spatial sql starting stored straight_join terminated
    trailing undo unlock unsigned usage use using virtual xor zerofill offset delimiter temporary if
    engine innodb comment columns tables status variables processlist duplicate after first unsigned
    definer invoker security handler sqlexception found recursive window truncate
  `),
  phrases: [
    "SELECT * FROM", "LIMIT 100", "LIMIT 100 OFFSET 0", "ON DUPLICATE KEY UPDATE", "INSERT IGNORE INTO", "REPLACE INTO", "SHOW TABLES", "SHOW DATABASES",
    "SHOW CREATE TABLE", "SHOW COLUMNS FROM", "SHOW INDEX FROM", "SHOW PROCESSLIST", "SHOW FULL PROCESSLIST", "SHOW VARIABLES LIKE", "SHOW STATUS LIKE", "SHOW GRANTS FOR",
    "CREATE TABLE IF NOT EXISTS", "DROP TABLE IF EXISTS", "CREATE DATABASE IF NOT EXISTS", "CREATE OR REPLACE VIEW", "CREATE PROCEDURE", "CREATE FUNCTION", "CREATE TRIGGER",
    "TRUNCATE TABLE", "START TRANSACTION", "AUTO_INCREMENT", "ENGINE=InnoDB", "DEFAULT CHARSET=utf8mb4", "CHARACTER SET utf8mb4", "WITH RECURSIVE", "FOR UPDATE",
    "LOCK IN SHARE MODE", "STRAIGHT_JOIN", "EXPLAIN ANALYZE", "MODIFY COLUMN", "CHANGE COLUMN", "RENAME TABLE", "LOAD DATA INFILE", "DELIMITER //",
  ],
  types: words(`
    tinyint smallint mediumint int integer bigint decimal numeric float double bit boolean bool date datetime
    timestamp time year char varchar binary varbinary tinyblob blob mediumblob longblob tinytext text
    mediumtext longtext enum set json geometry point linestring polygon unsigned signed
  `),
  functions: [
    "LENGTH(text)", "CHAR_LENGTH(text)", "LEFT(text, n)", "RIGHT(text, n)", "SUBSTRING(text, start, length)", "SUBSTR(text, start, length)", "SUBSTRING_INDEX(text, separator, count)",
    "LOCATE(find, text, start)", "INSTR(text, find)", "CONCAT(a, b, ...)", "CONCAT_WS(separator, a, b, ...)", "GROUP_CONCAT(expr SEPARATOR ', ')", "LPAD(text, length, fill)",
    "RPAD(text, length, fill)", "REPEAT(text, n)", "REVERSE(text)", "FIELD(value, a, b, ...)", "FIND_IN_SET(value, list)", "FORMAT(number, decimals)", "HEX(value)", "UNHEX(text)",
    "LCASE(text)", "UCASE(text)", "REGEXP_REPLACE(text, pattern, replacement)", "REGEXP_LIKE(text, pattern)", "REGEXP_SUBSTR(text, pattern)", "MD5(text)", "SHA1(text)",
    "SHA2(text, bits)", "TO_BASE64(text)", "FROM_BASE64(text)", "INSERT(text, start, length, new)", "ELT(n, a, b, ...)", "SPACE(n)", "STRCMP(a, b)",
    "NOW()", "CURDATE()", "CURTIME()", "SYSDATE()", "UTC_TIMESTAMP()", "CURRENT_TIMESTAMP", "CURRENT_DATE", "DATE(expr)", "TIME(expr)", "DATE_ADD(date, INTERVAL n unit)",
    "DATE_SUB(date, INTERVAL n unit)", "DATEDIFF(end, start)", "TIMESTAMPDIFF(unit, start, end)", "TIMESTAMPADD(unit, n, date)", "DATE_FORMAT(date, format)",
    "STR_TO_DATE(text, format)", "UNIX_TIMESTAMP(date)", "FROM_UNIXTIME(seconds)", "EXTRACT(unit FROM date)", "YEAR(date)", "MONTH(date)", "DAY(date)", "HOUR(time)",
    "MINUTE(time)", "SECOND(time)", "DAYOFWEEK(date)", "DAYNAME(date)", "MONTHNAME(date)", "WEEK(date)", "QUARTER(date)", "LAST_DAY(date)", "MAKEDATE(year, day)",
    "CONVERT(expr, type)", "IFNULL(expr, replacement)", "IF(condition, then, else)", "ISNULL(expr)", "GREATEST(a, b, ...)", "LEAST(a, b, ...)",
    "CEIL(n)", "CEILING(n)", "FLOOR(n)", "POW(n, exponent)", "POWER(n, exponent)", "SQRT(n)", "MOD(a, b)", "RAND()", "TRUNCATE(n, digits)", "SIGN(n)", "LN(n)", "LOG(n)", "EXP(n)", "PI()",
    "STD(expr)", "STDDEV(expr)", "VARIANCE(expr)", "BIT_AND(expr)", "BIT_OR(expr)", "ANY_VALUE(expr)", "PERCENT_RANK()", "CUME_DIST()", "NTH_VALUE(expr, n)",
    "JSON_EXTRACT(json, path)", "JSON_UNQUOTE(json)", "JSON_OBJECT(key, value, ...)", "JSON_ARRAY(value, ...)", "JSON_ARRAYAGG(expr)", "JSON_OBJECTAGG(key, value)",
    "JSON_SET(json, path, value)", "JSON_REMOVE(json, path)", "JSON_CONTAINS(json, value, path)", "JSON_LENGTH(json)", "JSON_KEYS(json)", "JSON_VALID(text)", "JSON_TABLE(json, path COLUMNS (...))",
    "LAST_INSERT_ID()", "ROW_COUNT()", "FOUND_ROWS()", "UUID()", "DATABASE()", "SCHEMA()", "USER()", "CURRENT_USER()", "VERSION()", "CONNECTION_ID()", "SLEEP(seconds)",
    "BENCHMARK(count, expr)", "INET_ATON(text)", "INET_NTOA(number)", "COALESCE(value, ...)",
  ],
};

const SQLITE = {
  keywords: words(`
    abort action after analyze attach autoincrement before conflict current_date current_time
    current_timestamp deferrable deferred detach each exclusive explain fail false true glob if ignore
    immediate indexed initially instead isnull limit match natural no notnull nothing of offset plan pragma
    query raise recursive regexp reindex release rename replace returning savepoint temp temporary vacuum
    virtual without rowid strict using window filter generated always stored nulls first last do
  `),
  phrases: [
    "SELECT * FROM", "LIMIT 100", "LIMIT 100 OFFSET 0", "INSERT OR REPLACE INTO", "INSERT OR IGNORE INTO", "ON CONFLICT DO NOTHING", "ON CONFLICT DO UPDATE SET", "RETURNING *",
    "CREATE TABLE IF NOT EXISTS", "DROP TABLE IF EXISTS", "CREATE INDEX IF NOT EXISTS", "CREATE VIEW IF NOT EXISTS", "CREATE TEMP TABLE", "CREATE VIRTUAL TABLE", "CREATE TRIGGER",
    "WITHOUT ROWID", "INTEGER PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT", "WITH RECURSIVE", "EXPLAIN QUERY PLAN", "BEGIN IMMEDIATE", "ATTACH DATABASE", "DETACH DATABASE",
    "PRAGMA table_info", "PRAGMA foreign_keys = ON", "PRAGMA index_list", "PRAGMA journal_mode = WAL", "PRAGMA integrity_check", "RENAME TO", "RENAME COLUMN",
  ],
  types: words("integer int real text blob numeric boolean date datetime varchar char double float bigint"),
  functions: [
    "LENGTH(text)", "SUBSTR(text, start, length)", "SUBSTRING(text, start, length)", "INSTR(text, find)", "PRINTF(format, ...)", "FORMAT(format, ...)", "HEX(value)", "UNHEX(text)",
    "QUOTE(value)", "CHAR(code, ...)", "UNICODE(text)", "GROUP_CONCAT(expr, separator)", "STRING_AGG(expr, separator)", "CONCAT(a, b, ...)", "CONCAT_WS(separator, a, b, ...)",
    "GLOB(pattern, text)", "LIKE(pattern, text)", "IFNULL(expr, replacement)", "IIF(condition, then, else)", "TYPEOF(value)", "ZEROBLOB(n)", "RANDOMBLOB(n)",
    "DATE(time, modifier, ...)", "TIME(time, modifier, ...)", "DATETIME(time, modifier, ...)", "JULIANDAY(time, modifier, ...)", "UNIXEPOCH(time, modifier, ...)",
    "STRFTIME(format, time, modifier, ...)", "TIMEDIFF(a, b)", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP",
    "RANDOM()", "CEIL(n)", "FLOOR(n)", "POWER(n, exponent)", "SQRT(n)", "MOD(a, b)", "SIGN(n)", "TRUNC(n)", "LN(n)", "LOG(base, n)", "EXP(n)", "PI()", "TOTAL(expr)",
    "PERCENT_RANK()", "CUME_DIST()", "NTH_VALUE(expr, n)",
    "JSON(text)", "JSON_EXTRACT(json, path)", "JSON_OBJECT(key, value, ...)", "JSON_ARRAY(value, ...)", "JSON_GROUP_ARRAY(expr)", "JSON_GROUP_OBJECT(key, value)", "JSON_EACH(json)",
    "JSON_TREE(json)", "JSON_SET(json, path, value)", "JSON_REMOVE(json, path)", "JSON_TYPE(json, path)", "JSON_VALID(text)", "JSON_ARRAY_LENGTH(json)",
    "LAST_INSERT_ROWID()", "CHANGES()", "TOTAL_CHANGES()", "SQLITE_VERSION()", "LIKELY(expr)", "UNLIKELY(expr)",
  ],
};

/** ODBC: what the standard has, since the engine behind it isn't known. */
const GENERIC = {
  keywords: words("limit offset fetch first next only top using natural true false exec execute call truncate merge matched explain"),
  phrases: ["SELECT * FROM", "TRUNCATE TABLE"],
  types: words("integer int smallint bigint decimal numeric float real double char varchar text date time timestamp boolean binary varbinary blob"),
  functions: [
    "LENGTH(text)", "SUBSTRING(text, start, length)", "CONCAT(a, b, ...)", "POSITION(find IN text)", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "CURRENT_USER",
    "EXTRACT(part FROM date)", "CEILING(n)", "FLOOR(n)", "POWER(n, exponent)", "SQRT(n)", "MOD(a, b)",
  ],
};

const RAW = { mssql: MSSQL, postgres: POSTGRES, mysql: MYSQL, sqlite: SQLITE, odbc: GENERIC };

/** "LEFT(text, n)" -> { name: "LEFT", args: "text, n", call: true }; "@@ROWCOUNT" -> { call: false }. */
function parseFunction(sig) {
  const open = sig.search(/[(\[]/);
  if (open < 0) return { name: sig, args: "", call: false };
  return { name: sig.slice(0, open), args: sig.slice(open + 1, -1), call: sig[open] === "(" };
}

const cache = {};
/**
 * An engine's vocabulary:
 * { keywords: [lowercase], phrases: [UPPERCASE], types: [lowercase], functions: [{ name, args, call }] }
 */
export function dialect(kind) {
  const k = RAW[kind] ? kind : "odbc";
  if (cache[k]) return cache[k];
  const raw = RAW[k];
  const uniq = (list) => [...new Set(list)];
  const functions = [];
  const seen = new Set();
  // The engine's own spelling of a function wins over the shared one.
  for (const sig of [...raw.functions, ...CORE_FUNCTIONS]) {
    const f = parseFunction(sig);
    if (seen.has(f.name.toLowerCase())) continue;
    seen.add(f.name.toLowerCase());
    functions.push(f);
  }
  functions.sort((a, b) => a.name.localeCompare(b.name));
  return (cache[k] = {
    keywords: uniq([...CORE, ...raw.keywords]).filter((w) => !TOO_COMMON.has(w)).sort(),
    phrases: uniq([...raw.phrases, ...CORE_PHRASES]),
    types: uniq(raw.types),
    functions,
  });
}
