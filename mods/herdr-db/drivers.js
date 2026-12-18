// One driver per engine. Each runs the engine's own command-line client through `sh` (psql,
// mysql, mongosh, redis-cli, curl): nothing is installed or linked into Herdr. The password is
// read inside that shell (`secret`, see secrets.js) and handed to the client by environment or
// by an option file, never as an argument.
//
// A driver answers with a result:
//   { kind: "table", columns, rows, more?, note? }   rows of cells (strings, null for NULL)
//   { kind: "text", text, language? }                 a document or plain output
//   { kind: "message", text }                          what a statement did
// and throws an Error with the client's own message when it fails.
import { exec } from "herdr";
import * as P from "./parse.js";
import * as C from "./complete.js";
import { SERVICE, folder } from "./secrets.js";

// Where Homebrew keeps the clients it doesn't link (libpq, mysql-client).
const PATHS = ["/opt/homebrew/bin", "/opt/homebrew/opt/libpq/bin", "/opt/homebrew/opt/mysql-client/bin",
  "/usr/local/bin", "/usr/local/opt/libpq/bin", "/usr/local/opt/mysql-client/bin"].join(":");

// Every script starts with this, then gets: the secret's account ("" for none), the most lines
// to keep, and its own arguments.
const PRELUDE = `PATH="$PATH:${PATHS}"
secret() {
  [ -n "$1" ] || return 0
  if [ "$(uname)" = Darwin ]; then security find-generic-password -s ${SERVICE} -a "$1" -w 2>/dev/null
  elif command -v secret-tool >/dev/null 2>&1; then secret-tool lookup service ${SERVICE} account "$1" 2>/dev/null
  elif [ -f "$SECRETS/$1" ]; then cat "$SECRETS/$1"; fi
  return 0
}
need() { command -v "$1" >/dev/null 2>&1 || { printf '%s is not installed. %s\\n' "$1" "$2" >&2; exit 127; }; }
# Runs a client, keeping the first $MAX lines it prints (the rest are counted on stderr).
cap() {
  out=$(mktemp) || exit 1
  "$@" > "$out"; code=$?
  head -n "$MAX" "$out"
  n=$(wc -l < "$out" | tr -d ' '); rm -f "$out"
  [ "$n" -gt "$MAX" ] && printf '\\n__HERDR_DB_LINES__ %s\\n' "$n" >&2
  return $code
}
# A value for a double-quoted field of an option file (mysql, curl): \\ and " escaped.
esc() { printf %s "$1" | sed 's/[\\\\"]/\\\\&/g'; }
acct=$1 SECRETS=$2 MAX=$3; shift 3
`;

export const MAX_ROWS = 5000;

async function sh(script, conn, args, { max = MAX_ROWS + 1, timeout = 60000 } = {}) {
  const r = await exec("sh", ["-c", PRELUDE + script, "herdr-db", conn.secret ? conn.id : "", folder(), String(max), ...args.map((a) => String(a ?? ""))], { timeout });
  let lines = null;
  const stderr = r.stderr.replace(/\n?__HERDR_DB_LINES__ (\d+)\n?/, (_m, n) => { lines = Number(n); return ""; }).trim();
  return { code: r.code, stdout: r.stdout, stderr, lines };
}

// The client's error, without the noise around it.
function fail(r, fallback) {
  // mongosh --json writes its errors as a document.
  for (const out of [r.stderr, r.stdout]) {
    try { const e = JSON.parse(out); const why = e?.errorResponse?.errmsg ?? e?.errmsg ?? e?.message; if (why) return new Error(e.codeName ? `${e.codeName}: ${why}` : why); } catch { /* text */ }
  }
  const text = (r.stderr || r.stdout || "").split("\n").map((l) => l.trimEnd())
    .filter((l) => l && !/^mysql: \[Warning\]/.test(l)).join("\n").trim();
  return new Error(text || fallback || `The client stopped (exit ${r.code})`);
}

const quoteIdent = (s, q = '"') => q + String(s).replace(new RegExp(q, "g"), q + q) + q;
const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---- PostgreSQL ----

const PG = `need psql "Install it: brew install libpq"
host=$1 port=$2 user=$3 db=$4 ssl=$5 q=$6
pw=$(secret "$acct")
if [ -n "$pw" ]; then PGPASSWORD=$pw; export PGPASSWORD; fi
PGCONNECT_TIMEOUT=8 PGSSLMODE=\${ssl:-prefer} PGAPPNAME=herdr-db; export PGCONNECT_TIMEOUT PGSSLMODE PGAPPNAME
cap psql -X -w -v ON_ERROR_STOP=1 --csv -P null=__HERDR_DB_NULL__ -h "$host" -p "$port" -U "$user" -d "$db" -c "$q"`;

// A command's tag, as psql prints it for statements without rows: "UPDATE 3", "CREATE TABLE".
const TAG = /^[A-Z]+(?: [A-Z]+)*(?: \d+)*$/;

const postgres = {
  name: "PostgreSQL", short: "PG", color: "#336791", port: 5432, user: "postgres", database: "postgres", language: "sql",
  split: P.sqlAt,
  hello: "SELECT version();",
  // `\c name` (psql's own): the console's database becomes `name`.
  use: (q) => /^\\c(?:onnect)?\s+"?([^"\s;]+)"?\s*;?$/i.exec(q)?.[1] ?? null,
  async run(conn, db, q, { max } = {}) {
    const r = await sh(PG, conn, [conn.host || "localhost", conn.port || 5432, conn.user || "postgres", db || conn.database || "postgres", conn.ssl, q], { max });
    if (r.code !== 0) throw fail(r);
    const out = r.stdout.replace(/\n$/, "");
    if (!out) return { kind: "message", text: "Done" };
    const first = out.split("\n");
    if (first.every((l) => TAG.test(l))) return { kind: "message", text: first.join("\n") };
    // NULL comes as a marker (-P null=…): psql's CSV writes it and '' alike.
    const rows = P.csv(out).map((row) => row.map((v) => (v === "__HERDR_DB_NULL__" ? null : v ?? "")));
    const columns = rows.shift() ?? [];
    return { kind: "table", columns, rows, more: r.lines ? r.lines - 1 : null };
  },
  async databases(conn) {
    const r = await this.run(conn, conn.database, "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname = current_database() DESC, 1");
    return (r.rows ?? []).map((x) => ({ name: x[0] }));
  },
  async objects(conn, db) {
    const r = await this.run(conn, db, `SELECT table_schema, table_name, table_type FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema <> 'public', 1, 2`);
    return (r.rows ?? []).map(([schema, name, type]) => ({
      name: schema === "public" ? name : `${schema}.${name}`, kind: /VIEW/.test(type) ? "view" : "table",
      query: `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(name)} LIMIT 100;`,
    }));
  },
  sample: "SELECT now();\n",
  tableQuery: (_db, t) => `SELECT * FROM ${quoteIdent(t.schema)}.${quoteIdent(t.name)} LIMIT 100;`,
  // Every table's columns and keys, for the ERD (partitions show as their parent table).
  async schema(conn, db) {
    const max = 400000;
    const cols = await this.run(conn, db, `SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
      ORDER BY 1, 2, a.attnum`, { max });
    const names = (array) => `(SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(con.${array}) WITH ORDINALITY AS k(num, ord)
        JOIN pg_attribute a ON a.attrelid = con.${array === "conkey" ? "conrelid" : "confrelid"} AND a.attnum = k.num)`;
    const keys = await this.run(conn, db, `SELECT n.nspname, c.relname, con.conname, con.contype, ${names("conkey")}, fn.nspname, fc.relname, ${names("confkey")}
      FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
      WHERE con.contype IN ('p', 'f') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema')`, { max });
    const list = (v) => (v ? v.split("\u001f") : []);
    return {
      truncated: Boolean(cols.more || keys.more),
      columns: (cols.rows ?? []).map(([schema, table, column, type, notNull]) => ({ schema, table, column, type, notNull: notNull === "t" })),
      keys: (keys.rows ?? []).map(([schema, table, name, kind, own, refSchema, refTable, ref]) => ({
        schema, table, name, kind: kind === "p" ? "pk" : "fk", cols: list(own), refSchema, refTable, refCols: list(ref),
      })),
    };
  },
};

// ---- MySQL ----

const MY = `need mysql "Install it: brew install mysql-client"
host=$1 port=$2 user=$3 db=$4 q=$5
cnf=$(mktemp) || exit 1
trap 'rm -f "$cnf"' EXIT
chmod 600 "$cnf"
pw=$(secret "$acct")
{ printf '[client]\\n'; if [ -n "$pw" ]; then printf 'password="%s"\\n' "$(esc "$pw")"; fi; } > "$cnf"
set -- --defaults-extra-file="$cnf" --protocol=TCP -h "$host" -P "$port" -u "$user" --connect-timeout=8 --batch --default-character-set=utf8mb4
if [ -n "$db" ]; then set -- "$@" -D "$db"; fi
cap mysql "$@" -e "$q"`;

const READS = /^\s*(select|show|describe|desc|explain|with|values|table|help|call)\b/i;

const mysql = {
  name: "MySQL", short: "MY", color: "#00758f", port: 3306, user: "root", database: "", language: "sql",
  split: P.sqlAt,
  hello: "SELECT VERSION() AS version;",
  use: (q) => /^use\s+`?([^`;\s]+)`?\s*;?$/i.exec(q)?.[1] ?? null,
  async run(conn, db, q, { max } = {}) {
    const reads = READS.test(P.bare(q));
    const sql = reads ? q : `${P.bare(q)};\nSELECT ROW_COUNT() AS affected_rows`;
    const r = await sh(MY, conn, [conn.host || "127.0.0.1", conn.port || 3306, conn.user || "root", db ?? conn.database ?? "", sql], { max });
    if (r.code !== 0) throw fail(r);
    // mysql --batch prints nothing at all, not even the header, for a read with no rows.
    if (!r.stdout.trim()) return { kind: "message", text: reads ? "0 rows" : "Done" };
    const rows = P.tsv(r.stdout);
    const columns = rows.shift() ?? [];
    if (!reads && columns[0] === "affected_rows") {
      const n = Number(rows[0]?.[0]);
      return { kind: "message", text: n >= 0 ? `${n} ${n === 1 ? "row" : "rows"} affected` : "Done" };
    }
    return { kind: "table", columns: columns.map((c) => c ?? ""), rows, more: r.lines ? r.lines - 1 : null };
  },
  async databases(conn) {
    const r = await this.run(conn, "", "SHOW DATABASES");
    const system = new Set(["information_schema", "performance_schema", "mysql", "sys"]);
    return (r.rows ?? []).map((x) => ({ name: x[0], dim: system.has(x[0]) }))
      .sort((a, b) => (a.name === conn.database ? -1 : b.name === conn.database ? 1 : a.dim - b.dim || a.name.localeCompare(b.name)));
  },
  async objects(conn, db) {
    const r = await this.run(conn, db, "SHOW FULL TABLES");
    return (r.rows ?? []).map(([name, type]) => ({
      name, kind: /VIEW/.test(type ?? "") ? "view" : "table",
      query: `SELECT * FROM ${quoteIdent(db, "`")}.${quoteIdent(name, "`")} LIMIT 100;`,
    }));
  },
  sample: "SHOW DATABASES;\n",
  tableQuery: (db, t) => `SELECT * FROM ${quoteIdent(db, "`")}.${quoteIdent(t.name, "`")} LIMIT 100;`,
  // The database's tables, columns and keys, for the ERD. A key to another database keeps its
  // schema, so it doesn't land on a table of this one with the same name.
  async schema(conn, db) {
    if (!db) throw new Error("Choose a database first: the ERD shows one database");
    const max = 400000, US = "\u001f";
    const cols = await this.run(conn, db, `SELECT c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE
      FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = ${sqlString(db)} AND t.TABLE_TYPE = 'BASE TABLE'
      ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`, { max });
    const keys = await this.run(conn, db, `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE,
        GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR '${US}'), k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME,
        GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR '${US}')
      FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.TABLE_CONSTRAINTS tc
        ON tc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND tc.TABLE_NAME = k.TABLE_NAME AND tc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = ${sqlString(db)} AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY')
      GROUP BY k.TABLE_NAME, k.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME`, { max });
    const list = (v) => (v ? v.split(US) : []);
    return {
      truncated: Boolean(cols.more || keys.more),
      columns: (cols.rows ?? []).map(([table, column, type, nullable]) => ({ schema: null, table, column, type, notNull: nullable === "NO" })),
      keys: (keys.rows ?? []).map(([table, name, kind, own, refSchema, refTable, ref]) => ({
        schema: null, table, name, kind: kind === "PRIMARY KEY" ? "pk" : "fk", cols: list(own),
        refSchema: refSchema && refSchema !== db ? refSchema : null, refTable, refCols: list(ref),
      })),
    };
  },
};

// ---- MongoDB ----

// $1 = "old": the server is older than mongosh's driver allows (MongoDB < 4.4 for mongosh 2.14),
// so use a mongosh 2.3 kept beside it.
// shortcut: install hint is for Apple Silicon macOS only, give per-OS hints if others need it.
const MONGO = `if [ "$1" = old ]; then bin=$HOME/.local/bin/mongosh-old
  need "$bin" "This server is too old for your mongosh. Install mongosh 2.3.9 beside it: curl -fsSL https://downloads.mongodb.com/compass/mongosh-2.3.9-darwin-arm64.zip -o /tmp/mongosh.zip && unzip -jo /tmp/mongosh.zip '*/bin/mongosh' -d /tmp/mongosh-old && mkdir -p ~/.local/bin && mv /tmp/mongosh-old/mongosh ~/.local/bin/mongosh-old"
else bin=mongosh; need mongosh "Install it: brew install mongosh"; fi
shift
pw=$(secret "$acct")
if [ -n "$pw" ]; then HERDR_DB_PW=$pw; export HERDR_DB_PW; fi
cap "$bin" --nodb --quiet --json=relaxed --eval "$1"`;

// Connections whose server answered "too old" once: they go straight to mongosh-old after.
const oldServers = new Set();

export function mongoUri(conn) {
  let uri = conn.uri?.trim();
  if (!uri) {
    const user = conn.user ? `${encodeURIComponent(conn.user)}@` : "";
    uri = `mongodb://${user}${conn.host || "localhost"}:${conn.port || 27017}/?authSource=${encodeURIComponent(conn.authSource || "admin")}`;
  }
  if (/[?&]serverSelectionTimeoutMS=/i.test(uri)) return uri;
  if (uri.includes("?")) return `${uri}&serverSelectionTimeoutMS=8000`;
  // mongodb://host has no path yet: the options need one ("/?…").
  return `${uri}${uri.replace(/^[a-z+]+:\/\//i, "").includes("/") ? "" : "/"}?serverSelectionTimeoutMS=8000`;
}

// The shell code, after connecting: the password goes into the address in mongosh itself.
function mongoScript(conn, db, code) {
  return `db = (() => {
  let uri = ${JSON.stringify(mongoUri(conn))};
  const pw = process.env.HERDR_DB_PW;
  if (pw) uri = uri.replace(/^(mongodb(?:\\+srv)?:\\/\\/)([^@/:]+)@/, (_m, s, u) => s + u + ":" + encodeURIComponent(pw) + "@");
  return connect(uri);
})()${db ? `.getSiblingDB(${JSON.stringify(db)})` : ""};
${code}`;
}

// A cursor's documents (find, aggregate) are what --json prints only once they're an array.
const asArray = (code) => {
  const c = code.trim().replace(/;\s*$/, "");
  return /\.(find|aggregate)\s*\([\s\S]*\)\s*(\.\s*\w+\s*\([\s\S]*?\)\s*)*$/.test(c) && !/\.(toArray|count|countDocuments|explain|next|hasNext|forEach|map)\s*\([^)]*\)\s*$/.test(c)
    ? `(${c}).toArray()` : c;
};

function documents(value) {
  if (Array.isArray(value) && value.every((d) => d && typeof d === "object" && !Array.isArray(d))) {
    const t = P.table(value, value.some((d) => "_id" in d) ? ["_id"] : []);
    return { kind: "table", ...t, docs: value, json: JSON.stringify(value, null, 2) };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const t = P.table([value], "_id" in value ? ["_id"] : []);
    return { kind: "table", ...t, docs: [value], json: JSON.stringify(value, null, 2) };
  }
  if (Array.isArray(value)) return { kind: "table", columns: ["value"], rows: value.map((v) => [P.cell(v)]), json: JSON.stringify(value, null, 2) };
  return { kind: "text", text: value === undefined ? "Done" : typeof value === "string" ? value : JSON.stringify(value, null, 2), language: "json" };
}

const mongodb = {
  name: "MongoDB", short: "MG", color: "#47a248", port: 27017, user: "", database: "test", language: "javascript",
  split: P.blockAt,
  hello: "db.runCommand({ buildInfo: 1 }).version",
  use: (q) => /^use\s+([^\s;]+)\s*;?$/.exec(q)?.[1] ?? null,
  async eval(conn, db, code, max) {
    const run = () => sh(MONGO, conn, [oldServers.has(conn.id) ? "old" : "", mongoScript(conn, db, code)], { max: max ?? 400000, timeout: 60000 });
    let r = await run();
    if (r.code !== 0 && !oldServers.has(conn.id) && /reports maximum wire version/.test(r.stderr + r.stdout)) {
      oldServers.add(conn.id);
      r = await run();
    }
    if (r.code !== 0) throw fail(r);
    const out = r.stdout.trim();
    if (!out) return undefined;
    try { return JSON.parse(out); } catch { return out; }
  },
  async run(conn, db, code) {
    const value = await this.eval(conn, db ?? conn.database, asArray(code));
    const res = documents(value);
    if (res.kind === "table" && res.rows.length > MAX_ROWS) return { ...res, more: res.rows.length, rows: res.rows.slice(0, MAX_ROWS), docs: res.docs?.slice(0, MAX_ROWS) };
    return res;
  },
  async databases(conn) {
    const names = await this.eval(conn, "admin", "db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name)");
    return (Array.isArray(names) ? names : []).sort((a, b) => (a === conn.database ? -1 : b === conn.database ? 1 : a.localeCompare(b))).map((name) => ({ name }));
  },
  async objects(conn, db) {
    const names = await this.eval(conn, db, "db.getCollectionNames().sort()");
    return (Array.isArray(names) ? names : []).map((name) => ({ name, kind: "collection", query: `db.getCollection(${JSON.stringify(name)}).find({}).limit(50)` }));
  },
  sample: "db.getCollectionNames()\n",
};

// ---- Redis ----

const REDIS = `need redis-cli "Install it: brew install redis"
host=$1 port=$2 user=$3 n=$4 tls=$5; shift 5
pw=$(secret "$acct")
if [ -n "$pw" ]; then REDISCLI_AUTH=$pw; export REDISCLI_AUTH; fi
set -- -h "$host" -p "$port" -n "\${n:-0}" --no-auth-warning \${user:+--user} \${user:+"$user"} \${tls:+--tls} "$@"
cap redis-cli "$@"`;

// The command that shows a key, by its type.
const SHOW = {
  string: (k) => `GET ${k}`, hash: (k) => `HGETALL ${k}`, list: (k) => `LRANGE ${k} 0 99`, set: (k) => `SMEMBERS ${k}`,
  zset: (k) => `ZRANGE ${k} 0 99 WITHSCORES`, stream: (k) => `XRANGE ${k} - + COUNT 100`, ReJSON: (k) => `JSON.GET ${k}`,
};

function redisValue(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) return { kind: "table", columns: ["field", "value"], rows: Object.entries(v).map(([k, x]) => [k, P.cell(x)]), json: JSON.stringify(v, null, 2) };
  if (Array.isArray(v)) {
    if (v.length && v.every((x) => Array.isArray(x))) {
      const n = Math.max(...v.map((x) => x.length));
      return { kind: "table", columns: Array.from({ length: n }, (_x, i) => (n === 2 ? ["member", "score"][i] : `${i + 1}`)), rows: v.map((x) => Array.from({ length: n }, (_y, i) => P.cell(x[i]))), json: JSON.stringify(v, null, 2) };
    }
    return { kind: "table", columns: ["#", "value"], rows: v.map((x, i) => [String(i + 1), P.cell(x)]), json: JSON.stringify(v, null, 2) };
  }
  if (v === null) return { kind: "message", text: "(nil)" };
  return { kind: "text", text: String(v) };
}

const redis = {
  name: "Redis", short: "RD", color: "#dc382d", port: 6379, user: "", database: "0", language: "text",
  split: P.lineAt,
  hello: "PING",
  use: (q) => /^select\s+(\d+)$/i.exec(q)?.[1] ?? null,
  async call(conn, db, args, opts) {
    return sh(REDIS, conn, [conn.host || "localhost", conn.port || 6379, conn.user, db ?? conn.database ?? "0", conn.tls ? "1" : "", ...args], opts);
  },
  async run(conn, db, line) {
    const argv = P.words(line);
    if (!argv.length) return { kind: "message", text: "Nothing to run" };
    const r = await this.call(conn, db, ["--json", ...argv]);
    if (r.code !== 0) throw fail(r);
    const out = r.stdout.trim();
    // An error reply: `error:"…"` with --json, `(error) …` without.
    const err = /^(?:error:|\(error\) )"?([\s\S]*?)"?$/.exec(out);
    if (err) throw new Error(err[1]);
    let v;
    try { v = JSON.parse(out); } catch { return { kind: "text", text: out }; }
    return redisValue(v);
  },
  async databases(conn) {
    const r = await this.call(conn, conn.database, ["INFO", "keyspace"], { timeout: 15000 });
    if (r.code !== 0 || /^(ERR|NOAUTH|WRONGPASS)/m.test(r.stdout)) throw fail({ ...r, stderr: r.stderr || r.stdout });
    const found = new Map();
    for (const m of r.stdout.matchAll(/^db(\d+):keys=(\d+)/gm)) found.set(m[1], Number(m[2]));
    const own = String(conn.database || "0");
    if (!found.has(own)) found.set(own, 0);
    return [...found].sort((a, b) => Number(a[0]) - Number(b[0])).map(([n, keys]) => ({ name: n, label: `db${n}`, sub: `${keys}` }));
  },
  async objects(conn, db) {
    const r = await this.call(conn, db, ["--scan", "--count", "1000"], { max: 500, timeout: 20000 });
    if (r.code !== 0) throw fail(r);
    const keys = r.stdout.split("\n").filter(Boolean).sort();
    const list = keys.map((name) => ({ name, kind: "key", key: true }));
    if (r.lines) list.push({ name: `… first 500 of ${r.lines} keys`, kind: "more", none: true });
    return list;
  },
  // The command that shows `key`, from its type.
  async show(conn, db, key) {
    const r = await this.call(conn, db, ["TYPE", key], { timeout: 10000 });
    const type = r.stdout.trim();
    return (SHOW[type] ?? ((k) => `TYPE ${k}`))(P.quoteWord(key));
  },
  sample: "PING\n",
};

// ---- Elasticsearch ----

const ES = `need curl "Install curl"
url=$1 user=$2 insecure=$3 method=$4 path=$5 body=$6
cfg=$(mktemp) || exit 1
trap 'rm -f "$cfg"' EXIT
chmod 600 "$cfg"
pw=$(secret "$acct")
if [ -n "$pw" ]; then
  if [ -n "$user" ]; then printf 'user = "%s:%s"\\n' "$(esc "$user")" "$(esc "$pw")" > "$cfg"
  else printf 'header = "Authorization: ApiKey %s"\\n' "$(esc "$pw")" > "$cfg"; fi
fi
set -- -sS -K "$cfg" --connect-timeout 8 --max-time 60 -X "$method" -H 'Content-Type: application/json' -w '\\n__HERDR_DB_STATUS__ %{http_code}'
if [ -n "$insecure" ]; then set -- "$@" -k; fi
if [ -n "$body" ]; then set -- "$@" --data-binary "$body"; fi
curl "$@" "\${url%/}$path"`;

// Aggregations as rows: one per bucket (its key, its count and what was computed inside it),
// or one per metric. Deeper buckets stay in the JSON.
function aggRows(aggs) {
  const values = (o) => {
    const out = {};
    for (const [k, v] of Object.entries(o ?? {})) {
      if (!v || typeof v !== "object") continue;
      if ("value" in v) out[k] = v.value_as_string ?? v.value;
      else if ("count" in v && "avg" in v) for (const s of ["count", "min", "max", "avg", "sum"]) out[`${k}.${s}`] = v[s];
      else if (v.values && typeof v.values === "object") for (const [p, x] of Object.entries(v.values)) out[`${k}.${p}`] = x;
    }
    return out;
  };
  const rows = [];
  for (const [name, a] of Object.entries(aggs ?? {})) {
    const b = a?.buckets;
    const buckets = Array.isArray(b) ? b : b && typeof b === "object" ? Object.entries(b).map(([key, x]) => ({ key, ...x })) : null;
    if (buckets) for (const x of buckets) rows.push({ aggregation: name, key: x.key_as_string ?? x.key, doc_count: x.doc_count, ...values(x) });
    else if (a && "doc_count" in a) rows.push({ aggregation: name, doc_count: a.doc_count, ...values(a) });
    else rows.push({ aggregation: name, ...values({ [name]: a }) });
  }
  return rows;
}

function esResult(status, text) {
  let v;
  try { v = JSON.parse(text); } catch { v = undefined; }
  if (status >= 400 || status === 0) {
    const e = v?.error;
    const why = typeof e === "string" ? e : e ? [e.type, e.reason].filter(Boolean).join(": ") + (e.root_cause?.[0]?.reason && e.root_cause[0].reason !== e.reason ? `\n${e.root_cause[0].reason}` : "") : text.trim();
    throw new Error(`${status || "No answer"} ${why}`.trim());
  }
  if (v === undefined) return { kind: "text", text };
  const json = JSON.stringify(v, null, 2);
  if (Array.isArray(v?.hits?.hits)) {
    const docs = v.hits.hits.map((h) => ({ _index: h._index, _id: h._id, _score: h._score, ...(h._source ?? h.fields ?? {}) }));
    const t = P.table(docs, ["_index", "_id", "_score"]);
    const total = typeof v.hits.total === "object" ? `${v.hits.total.relation === "gte" ? "≥ " : ""}${v.hits.total.value}` : v.hits.total;
    // "size": 0 with aggregations: the aggregations are the answer.
    if (v.aggregations && !docs.length) {
      const rows = aggRows(v.aggregations);
      return { kind: "table", ...P.table(rows), docs: rows, json, note: `aggregations over ${total} hits · took ${v.took} ms` };
    }
    return { kind: "table", ...t, docs, json, note: `${total} hits · took ${v.took} ms${v.aggregations ? " · aggregations in JSON" : ""}` };
  }
  if (typeof v?.count === "number" && v._shards && Object.keys(v).length <= 3) {
    return { kind: "message", text: `${v.count} ${v.count === 1 ? "document matches" : "documents match"}`, json };
  }
  if (Array.isArray(v) && v.every((x) => x && typeof x === "object")) return { kind: "table", ...P.table(v), docs: v, json };
  // _sql answers with its own columns and rows.
  if (Array.isArray(v?.columns) && Array.isArray(v?.rows) && v.columns.every((c) => c?.name)) {
    const columns = v.columns.map((c) => c.name);
    return { kind: "table", columns, rows: v.rows.map((r) => r.map(P.cell)), docs: P.toObjects(columns, v.rows), json, note: v.cursor ? "more rows: page on with the cursor" : null };
  }
  if (v?.acknowledged !== undefined && Object.keys(v).length <= 3) return { kind: "message", text: `Acknowledged: ${v.acknowledged}`, json };
  return { kind: "text", text: json, language: "json" };
}

const elasticsearch = {
  name: "Elasticsearch", short: "ES", color: "#f0bf1a", ink: "#1c1d21", port: 9200, user: "elastic", database: "", language: "json",
  split: P.requestAt,
  hello: "GET /",
  url: (conn) => conn.url?.trim() || `http://${conn.host || "localhost"}:${conn.port || 9200}`,
  async request(conn, method, path, body) {
    const p = path.startsWith("/") ? path : `/${path}`;
    const r = await sh(ES, conn, [this.url(conn), conn.user, conn.insecure ? "1" : "", method, p, body ?? ""], { timeout: 70000 });
    const m = /\n?__HERDR_DB_STATUS__ (\d+)\s*$/.exec(r.stdout);
    if (r.code !== 0 && !m) throw fail(r);
    return esResult(Number(m?.[1] ?? 0), m ? r.stdout.slice(0, m.index) : r.stdout);
  },
  async run(conn, _db, req) {
    let { method, path, body } = typeof req === "string" ? P.requests(req)[0] ?? {} : req;
    if (!method) throw new Error("Write a request as METHOD /path, with its JSON body on the lines after it");
    // _cat answers as a table when it answers JSON.
    if (/^\/?_cat\//.test(path) && !/[?&]format=/.test(path)) path += `${path.includes("?") ? "&" : "?"}format=json`;
    if (body) { try { JSON.parse(body); } catch { /* NDJSON (_bulk): sent as written */ if (!body.endsWith("\n")) body += "\n"; } }
    return this.request(conn, method, path, body);
  },
  async databases() { return null; },
  // An index's fields and their types, from its mapping (for completion and the snippets).
  async fields(conn, index) {
    const r = await this.request(conn, "GET", `/${index}/_mapping`);
    return C.mappingFields(JSON.parse(r.text ?? r.json ?? "{}"));
  },
  async objects(conn) {
    const r = await this.request(conn, "GET", "/_cat/indices?format=json&h=index,docs.count,health&s=index");
    const rows = r.rows ?? [];
    const at = (c) => r.columns.indexOf(c);
    return rows.filter((x) => !String(x[at("index")]).startsWith("."))
      .map((x) => ({ name: x[at("index")], sub: x[at("docs.count")] ?? "", kind: "index", health: x[at("health")],
        query: `GET /${x[at("index")]}/_search\n{\n  "size": 50,\n  "query": { "match_all": {} }\n}` }));
  },
  sample: "GET /_cat/indices\n",
};

export const ENGINES = { postgres, mysql, mongodb, redis, elasticsearch };
export const engine = (conn) => ENGINES[conn?.engine] ?? postgres;

// What runs at the cursor, as the engine's driver takes it: one item per statement.
export const pieces = (conn, text, range) => engine(conn).split(text, range);

// A short answer from the server, for the connection form's Test.
export async function test(conn) {
  const e = engine(conn);
  const r = await e.run(conn, conn.database || (conn.engine === "mysql" ? "" : undefined), e.split(e.hello, null)[0]);
  const value = r.kind === "table" ? r.rows[0]?.[r.rows[0].length - 1] ?? r.rows[0]?.[0] : r.text;
  if (conn.engine === "elasticsearch") {
    try { const v = JSON.parse(r.text ?? r.json ?? "{}"); return `Elasticsearch ${v.version?.number ?? ""} · ${v.cluster_name ?? ""}`.trim(); } catch { /* as text */ }
  }
  return String(value ?? "Connected").split("\n")[0].slice(0, 160);
}
