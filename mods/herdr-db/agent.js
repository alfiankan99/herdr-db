// The prompt "Copy for an agent" puts on the clipboard: how to reach a connection from a shell,
// and the rules to keep there. Read only unless the person approves a write; every query's cost
// explained, and approved, before it runs. The password is read from the keychain inside the
// command that uses it: it is never in the prompt. Nothing here touches the app, so it runs
// under `node` too.

// A word as a shell takes it: bare when that's safe, else in single quotes.
const sh = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, "'\\''")}'`);
const local = (host) => /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|host\.docker\.internal)$/i.test(host || "localhost");
// An address without a password in it, should one have been typed there.
const noPassword = (uri) => String(uri ?? "").replace(/(\/\/[^:@/]+):[^@/]*@/, "$1@");

// The command that prints the password, where herdr-db keeps it (secrets.js).
export function secretCommand(conn, { platform, service, secrets }) {
  if (!conn.secret) return null;
  if (platform === "macos") return `security find-generic-password -s ${service} -a ${conn.id} -w`;
  return `{ secret-tool lookup service ${service} account ${conn.id} 2>/dev/null || cat ${sh(`${secrets}/${conn.id}`)}; }`;
}

const RULES = {
  postgres: {
    connect: (c, db, pw) => [
      ...(pw ? [`PGPASSWORD="$(${pw})" \\`] : []),
      `PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30s' PGSSLMODE=${c.ssl || "prefer"} \\`,
      `psql -X -h ${sh(c.host || "localhost")} -p ${c.port || 5432} -U ${sh(c.user || "postgres")} -d ${sh(db || c.database || "postgres")} \\`,
      `  -c "SELECT current_database(), current_user, version();"`,
    ],
    note: "PGOPTIONS makes the session read-only and stops any statement after 30 seconds: keep it on every command. If psql isn't on PATH it is in /opt/homebrew/opt/libpq/bin (brew install libpq).",
    reads: "SELECT, WITH (with no INSERT, UPDATE or DELETE inside), SHOW, EXPLAIN, and psql's \\d commands",
    writes: "INSERT, UPDATE, DELETE, MERGE, COPY … FROM, CREATE, ALTER, DROP, TRUNCATE, GRANT, REVOKE, VACUUM, REINDEX, LOCK, CALL, or turning default_transaction_read_only off",
    cost: "run EXPLAIN on it (plain EXPLAIN only plans it; never EXPLAIN ANALYZE without asking, because that runs it) and tell me in plain words which tables it reads, whether it uses an index or a Seq Scan over the whole table, the estimated rows and the total cost",
    cheap: "\\dt, \\d table, information_schema for one table",
    small: "LIMIT 100 unless I ask for more; name the columns you need instead of SELECT *; COUNT(*) with a narrow WHERE before fetching rows",
  },
  mysql: {
    connect: (c, db, pw) => [
      `mysql ${pw ? `--defaults-extra-file=<(printf '[client]\\npassword="%s"\\n' "$(${pw} | sed 's/[\\\\"]/\\\\&/g')") ` : ""}\\`,
      `  --protocol=TCP -h ${sh(c.host || "127.0.0.1")} -P ${c.port || 3306} -u ${sh(c.user || "root")}${db ? ` -D ${sh(db)}` : ""} \\`,
      `  --init-command="SET SESSION TRANSACTION READ ONLY" \\`,
      `  -e "SELECT DATABASE(), CURRENT_USER(), VERSION();"`,
    ],
    note: "--init-command makes the session read-only: keep it on every command. The password goes in through a file only the command sees. If mysql isn't on PATH it is in /opt/homebrew/opt/mysql-client/bin (brew install mysql-client).",
    reads: "SELECT, SHOW, DESCRIBE, EXPLAIN",
    writes: "INSERT, UPDATE, DELETE, REPLACE, LOAD DATA, CREATE, ALTER, DROP, TRUNCATE, RENAME, GRANT, REVOKE, LOCK TABLES, CALL, or SET SESSION TRANSACTION READ WRITE",
    cost: "run EXPLAIN on it (plain EXPLAIN, or EXPLAIN FORMAT=TREE for costs; never EXPLAIN ANALYZE without asking, because that runs it) and tell me in plain words which tables it reads, whether it uses an index (key) or scans the whole table (type ALL), and the estimated rows",
    cheap: "SHOW TABLES, DESCRIBE table, information_schema for one table",
    small: "LIMIT 100 unless I ask for more; name the columns you need instead of SELECT *; COUNT(*) with a narrow WHERE before fetching rows; start each SELECT with SELECT /*+ MAX_EXECUTION_TIME(30000) */ so it stops after 30 seconds",
  },
  mongodb: {
    connect: (c, db, pw, uri) => [
      `${pw ? `HERDR_DB_PW="$(${pw})" ` : ""}mongosh --nodb --quiet --eval '`,
      ...(pw ? [`  const pw = encodeURIComponent(process.env.HERDR_DB_PW ?? "");`,
        `  db = connect(${JSON.stringify(uri)}.replace(/^(mongodb(?:\\+srv)?:\\/\\/)([^@\\/:]+)@/, (_m, s, u) => s + u + ":" + pw + "@")).getSiblingDB(${JSON.stringify(db || c.database || "test")});`]
        : [`  db = connect(${JSON.stringify(uri)}).getSiblingDB(${JSON.stringify(db || c.database || "test")});`]),
      `  printjson(db.getCollectionNames());'`,
    ],
    note: "Replace the last line with the query. The password goes in through the environment, not the command line.",
    reads: "find, findOne, countDocuments, estimatedDocumentCount, distinct, aggregate without $out or $merge, getIndexes, stats, getCollectionNames",
    writes: "insertOne/insertMany, updateOne/updateMany, replaceOne, deleteOne/deleteMany, findOneAndUpdate/Replace/Delete, bulkWrite, drop, createIndex, dropIndex, renameCollection, $out, $merge, or a runCommand or adminCommand that changes anything",
    cost: 'run it with .explain("queryPlanner") (that only plans it; never explain("executionStats") without asking, because that runs it) and tell me in plain words whether it reads every document (COLLSCAN) or uses an index (IXSCAN, and which), and how big the collection is (estimatedDocumentCount())',
    cheap: "getCollectionNames, getIndexes, estimatedDocumentCount",
    small: ".limit(100) unless I ask for more; a projection with the fields you need; .maxTimeMS(30000) on every find, { maxTimeMS: 30000 } on every aggregate",
  },
  redis: {
    connect: (c, db, pw) => [
      `${pw ? `REDISCLI_AUTH="$(${pw})" ` : ""}redis-cli -h ${sh(c.host || "localhost")} -p ${c.port || 6379}${c.user ? ` --user ${sh(c.user)}` : ""} -n ${sh(db ?? c.database ?? "0")}${c.tls ? " --tls" : ""} --no-auth-warning \\`,
      "  INFO keyspace",
    ],
    note: "Put the command in place of INFO keyspace. The password goes in through the environment, not the command line.",
    reads: "GET, MGET, HGET, HMGET, HGETALL, HSCAN, LRANGE, LLEN, SMEMBERS, SSCAN, SCARD, ZRANGE, ZSCAN, ZCARD, ZSCORE, XRANGE, XLEN, TYPE, TTL, PTTL, EXISTS, STRLEN, HLEN, MEMORY USAGE, OBJECT ENCODING, SCAN, INFO, DBSIZE",
    writes: "SET, DEL, UNLINK, EXPIRE, PERSIST, RENAME, INCR/DECR, any H/L/S/Z/X write, FLUSHDB, FLUSHALL, CONFIG SET, SAVE, BGSAVE, SHUTDOWN, CLIENT KILL, EVAL, SCRIPT, MIGRATE",
    cost: "never use KEYS (it blocks the server): SCAN with MATCH and COUNT 100. Before reading a hash, list, set or sorted set, check its size (HLEN, LLEN, SCARD, ZCARD) or MEMORY USAGE and tell me what reading it costs: HGETALL, SMEMBERS and LRANGE 0 -1 read every item, so on big keys use HSCAN, SSCAN, ZSCAN or a range",
    cheap: "TYPE, TTL, EXISTS, DBSIZE, INFO",
    small: "stop SCAN loops after about 1,000 keys unless I ask for more; no commands in tight loops",
  },
  elasticsearch: {
    connect: (c, _db, pw, url) => [
      `curl -sS${c.insecure ? " -k" : ""}${pw ? ` -K <(printf '${c.user ? `user = "%s:%s"` : `header = "Authorization: ApiKey %s"`}\\n' ${c.user ? `${sh(c.user)} ` : ""}"$(${pw} | sed 's/[\\\\"]/\\\\&/g')")` : ""} \\`,
      `  -H 'Content-Type: application/json' ${sh(`${url.replace(/\/+$/, "")}/_cat/indices?v&s=index`)}`,
    ],
    note: (url) => `For a search: the same command with the address ${url.replace(/\/+$/, "")}/<index>/_search and the query as -d '{ … }'. The password goes in through a config file only curl sees.`,
    reads: "GET requests, and POST only to _search, _count, _msearch, _field_caps, _validate/query, _explain, _sql (SELECT only) and _sql/translate",
    writes: "PUT, DELETE, or POST to _doc, _update, _bulk, _update_by_query, _delete_by_query, _reindex, _close, _open, _forcemerge, _rollover, _aliases or _settings",
    cost: "run the same query on _count to see how many documents match and, unless it is trivial, GET /<index>/_validate/query?explain to see how Elasticsearch rewrites it; tell me about expensive parts (leading wildcards, regexp, script queries, big terms aggregations, deep paging)",
    cheap: "_cat/indices, _mapping, _cluster/health, _count",
    small: '"size" of 100 at most unless I ask for more; "_source" with the fields you need; "timeout": "30s"; "size": 0 for aggregations',
  },
};

export const ENGINE_NAMES = { postgres: "PostgreSQL", mysql: "MySQL", mongodb: "MongoDB", redis: "Redis", elasticsearch: "Elasticsearch" };

// conn: the saved connection; db: the database its console runs in; secret: secretCommand();
// url: the Elasticsearch address or MongoDB URI as the driver builds it; scripts: its scripts folder.
export function prompt({ conn: c, db, secret, url, scripts, platform }) {
  const r = RULES[c.engine] ?? RULES.postgres;
  const name = ENGINE_NAMES[c.engine] ?? c.engine;
  const address = noPassword(url ?? "");
  const host = c.engine === "elasticsearch" ? address : c.engine === "mongodb" && c.uri ? address : `${c.host || "localhost"}:${c.port || ""}`;
  const remote = c.engine === "elasticsearch" ? !/\/\/(localhost|127\.|\[::1\])/i.test(address)
    : c.engine === "mongodb" && c.uri ? !/\/\/([^@/]*@)?(localhost|127\.)/i.test(address) : !local(c.host);
  const keychain = platform === "macos" ? "the macOS Keychain" : "the Secret Service (secret-tool), or a private file";
  const facts = [
    `- Name in herdr-db: ${c.name}`,
    `- Engine: ${name}`,
    `- ${c.engine === "elasticsearch" ? "URL" : c.engine === "mongodb" && c.uri ? "URI" : "Server"}: ${host}`,
    ...(c.user ? [`- User: ${c.user}`] : []),
    ...(c.engine === "elasticsearch" ? [] : [`- ${c.engine === "redis" ? "Database number" : "Database"}: ${db || c.database || "(none chosen)"}`]),
    secret ? `- Password: in ${keychain} (service herdr-db, account ${c.id}). The commands below read it themselves.` : "- Password: none saved in herdr-db.",
  ];
  const production = c.color === "red" ? "It's marked red in herdr-db: treat it as production."
    : remote ? "It isn't on this machine: treat it as shared, possibly production." : "It runs on this machine, but treat its data as real.";
  const uri = c.engine === "mongodb" ? url : undefined;
  return [
    `I want your help with a ${name} database. Reach it from the shell as shown below, and keep to every rule after that.`,
    "",
    "## Connection",
    ...facts,
    "",
    `Connect like this (bash or zsh):`,
    "",
    "```sh",
    ...r.connect(c, db, secret, uri ?? url ?? ""),
    "```",
    "",
    typeof r.note === "function" ? r.note(url ?? "") : r.note,
    "",
    "## Rules",
    `1. Read only, always. Run only what reads: ${r.reads}. Never ${r.writes}, or anything else that changes data, structure, users or settings. If the task needs a change, stop: show me exactly what you would run, what it changes and how much, and wait until I answer "approve write" for that one statement.`,
    `2. Explain the cost first. Before each query, show it to me, ${r.cost}. Then wait for my "ok" before running it. Cheap lookups of the structure (${r.cheap}) don't need this.`,
    `3. Keep it small: ${r.small}.`,
    "4. Keep the password secret. Never print, echo, log or save it; never put it on disk, in a command's arguments or in this chat. Read it only through the command above, inside the command that needs it.",
    `5. ${production} Ask before anything heavy: big scans, sorts over large tables, many queries in a loop.`,
    "6. Tell me each query you ran and sum up what it found; don't paste huge outputs.",
    "",
    `A query worth keeping can go in ${scripts}/ as a file: it shows up under Scripts in my herdr-db.`,
    "",
    "## Task",
    "(write what you need here)",
    "",
  ].join("\n");
}
