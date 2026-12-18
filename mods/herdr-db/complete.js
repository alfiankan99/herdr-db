// Completion for the editors: the words that fit where the cursor is, from the engine's own
// (keywords, functions, shell methods, commands, query DSL) and the database's (tables and
// columns, collections, keys, indices and their fields). Nothing here touches the app, so it
// runs under `node` too.
//
// complete({ engine, text, cursor, force, data }) answers { start, prefix, items, want } or null:
// the items replace text[start, cursor). `want` names data that would help and isn't there yet
// (an index's fields), for the caller to fetch and ask again.
import * as P from "./parse.js";

export const MOST = 60;

// Words in the order people reach for them: that order breaks ties.
const list = (s, kind, call = false) => s.split(",").map((w) => w.trim()).filter(Boolean).map((label, pop) => ({ label, kind, call, pop }));
const dedupe = (items) => { const seen = new Set(); return items.filter((x) => (seen.has(x.label) ? false : seen.add(x.label))); };

// ---- SQL ----

const SQL_WORDS = `SELECT, FROM, WHERE, AND, OR, NOT, IN, IS NULL, IS NOT NULL, NULL, LIKE, BETWEEN, EXISTS, AS, ON, USING,
  JOIN, INNER JOIN, LEFT JOIN, RIGHT JOIN, FULL OUTER JOIN, CROSS JOIN, GROUP BY, ORDER BY, HAVING, LIMIT, OFFSET, DISTINCT,
  UNION, UNION ALL, INTERSECT, EXCEPT, CASE, WHEN, THEN, ELSE, END, ASC, DESC, WITH, INSERT INTO, VALUES, UPDATE, SET,
  DELETE FROM, CREATE TABLE, CREATE INDEX, CREATE VIEW, ALTER TABLE, ADD COLUMN, DROP TABLE, DROP INDEX, TRUNCATE, EXPLAIN,
  TRUE, FALSE, DEFAULT, PRIMARY KEY, FOREIGN KEY, REFERENCES, BEGIN, COMMIT, ROLLBACK, OVER, PARTITION BY, ALL, ANY`;
const PG_WORDS = `ILIKE, RETURNING, SHOW, ANALYZE, VACUUM, LATERAL, NULLS FIRST, NULLS LAST, FETCH FIRST, ON CONFLICT, DO NOTHING,
  DO UPDATE SET, SIMILAR TO, INTERVAL`;
const MY_WORDS = `SHOW TABLES, SHOW DATABASES, SHOW COLUMNS FROM, SHOW CREATE TABLE, SHOW INDEX FROM, SHOW PROCESSLIST,
  SHOW VARIABLES LIKE, SHOW STATUS LIKE, DESCRIBE, USE, REGEXP, STRAIGHT_JOIN, ON DUPLICATE KEY UPDATE, FORCE INDEX, USE INDEX,
  INTERVAL`;
const SQL_FNS = `COUNT, SUM, AVG, MIN, MAX, COALESCE, NULLIF, CAST, LOWER, UPPER, LENGTH, SUBSTRING, TRIM, REPLACE, CONCAT, ROUND,
  ABS, NOW, CURRENT_DATE, CURRENT_TIMESTAMP, EXTRACT, ROW_NUMBER, RANK, DENSE_RANK, LAG, LEAD, GREATEST, LEAST`;
const PG_FNS = `DATE_TRUNC, TO_CHAR, TO_DATE, TO_TIMESTAMP, AGE, STRING_AGG, ARRAY_AGG, JSON_AGG, JSONB_AGG, JSONB_BUILD_OBJECT,
  GENERATE_SERIES, UNNEST, PG_SIZE_PRETTY, PG_TOTAL_RELATION_SIZE, SPLIT_PART, REGEXP_REPLACE, LEFT, RIGHT, POSITION`;
const MY_FNS = `GROUP_CONCAT, DATE_FORMAT, DATE_ADD, DATE_SUB, DATEDIFF, IFNULL, IF, JSON_EXTRACT, JSON_UNQUOTE, JSON_OBJECT,
  JSON_ARRAYAGG, FROM_UNIXTIME, UNIX_TIMESTAMP, CURDATE, STR_TO_DATE, LEFT, RIGHT, LOCATE, CHAR_LENGTH`;

const SQL_DIALECT = {
  postgres: dedupe([...list(SQL_WORDS, "keyword"), ...list(PG_WORDS, "keyword"), ...list(SQL_FNS, "function", true), ...list(PG_FNS, "function", true)]),
  mysql: dedupe([...list(SQL_WORDS, "keyword"), ...list(MY_WORDS, "keyword"), ...list(SQL_FNS, "function", true), ...list(MY_FNS, "function", true)]),
};
for (const words of Object.values(SQL_DIALECT)) words.forEach((w, i) => { w.pop = i; });
// Single words a name can't be bare as (it gets quoted), and words that end a table reference.
const RESERVED = new Set(`${SQL_WORDS},${PG_WORDS},${MY_WORDS},user,order,group,table,column,index,key,limit,offset,window,
  check,constraint,grant,primary,references,unique,desc,asc,to,do,for,natural,outer,inner,left,right,full,cross`
  .toLowerCase().split(/[\s,]+/).filter(Boolean));
const NOT_ALIAS = new Set(`where,join,left,right,inner,outer,full,cross,on,using,group,order,limit,set,values,select,having,
  union,natural,straight_join,as,force,use,ignore,partition,window,offset,fetch,for,lateral,returning,into,intersect,except,
  tablesample,when,then,and,or`.split(/[\s,]+/).filter(Boolean));

// A name as SQL takes it: bare when it can be, else quoted ("…" for PostgreSQL, `…` for MySQL).
export function ident(name, engine) {
  const bare = engine === "mysql" ? /^[A-Za-z_][A-Za-z0-9_$]*$/ : /^[a-z_][a-z0-9_$]*$/;
  if (bare.test(name) && !RESERVED.has(name.toLowerCase())) return name;
  return engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

// The statement around the cursor, with its strings and comments blanked out (same length),
// and whether the cursor is inside one of them.
function sqlStatement(text, cursor) {
  let from = 0, to = text.length;
  for (const s of P.statements(text)) {
    if (s.end < cursor || (s.end === cursor && text[s.end - 1] === ";")) { from = s.end; continue; }
    if (s.start <= cursor) { from = s.start; to = s.end; } else to = s.start;
    break;
  }
  const raw = text.slice(from, to), at = cursor - from;
  let out = "", inside = false, i = 0;
  while (i < raw.length) {
    const ch = raw[i], two = raw.slice(i, i + 2);
    let end = -1, line = false;
    if (two === "--") { end = raw.indexOf("\n", i); line = true; if (end < 0) end = raw.length; }
    else if (two === "/*") { end = raw.indexOf("*/", i + 2); end = end < 0 ? raw.length : end + 2; }
    else if (ch === "'") {
      let j = i + 1;
      while (j < raw.length) { if (raw[j] === "\\") { j += 2; continue; } if (raw[j] === "'") { if (raw[j + 1] === "'") { j += 2; continue; } break; } j++; }
      end = Math.min(raw.length, j + 1);
    }
    if (end < 0) { out += ch; i++; continue; }
    // Inside: past its opening, and before its closing (a line comment, an unclosed one: up to its end).
    if (i < at && (at < end || ((line || end === raw.length) && at <= end))) inside = true;
    out += " ".repeat(end - i);
    i = end;
  }
  return { from, sql: out, inside };
}

const unquote = (s) => s.replace(/^[`"]|[`"]$/g, "").replace(/""/g, '"').replace(/``/g, "`");
const REF = '(?:[`"][^`"]+[`"]|[\\w$]+)(?:\\s*\\.\\s*(?:[`"][^`"]+[`"]|[\\w$]+))?';

// alias (lowercased) -> the table reference it names, from FROM, JOIN, UPDATE and INTO.
function aliases(sql) {
  const out = new Map(), refs = [];
  const add = (ref, alias) => {
    const name = ref.split(/\s*\.\s*/).map(unquote).join(".");
    refs.push(name);
    out.set(name.toLowerCase(), name);
    out.set(name.split(".").pop().toLowerCase(), name);
    if (alias && !NOT_ALIAS.has(alias.toLowerCase())) out.set(alias.toLowerCase(), name);
  };
  const head = new RegExp(`\\b(?:from|join|update|into)\\s+(${REF})(?:\\s+(?:as\\s+)?([A-Za-z_][\\w$]*))?`, "gi");
  const more = new RegExp(`\\s*,\\s*(${REF})(?:\\s+(?:as\\s+)?([A-Za-z_][\\w$]*))?`, "y");
  for (let m; (m = head.exec(sql));) {
    add(m[1], m[2]);
    more.lastIndex = head.lastIndex;
    for (let n; (n = more.exec(sql));) { add(n[1], n[2]); head.lastIndex = more.lastIndex; }
  }
  return { map: out, refs };
}

// What the cursor's word is likely to be, from the keyword before it.
function sqlContext(before) {
  const tokens = before.match(/[`"][^`"]*[`"]|[\w$]+|[(),.*=<>]/g) ?? [];
  const prev = tokens[tokens.length - 1]?.toLowerCase();
  let last = null;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const w = tokens[i].toLowerCase();
    if (/^(select|where|and|or|on|by|having|set|when|then|else|returning|distinct|not|case)$/.test(w)) { last = "column"; break; }
    if (/^(from|join|into|update|table|truncate)$/.test(w) || (/^(describe|desc)$/.test(w) && i === 0)) { last = "table"; break; }
    if (/^(limit|offset|values)$/.test(w)) { last = "any"; break; }
  }
  // Right after a name (not after a comma, an operator or a keyword) comes a keyword or an alias.
  if (prev && /^[\w$`"]/.test(prev) && !RESERVED.has(prev) && !/^\d+$/.test(prev) && last !== "any") return "keyword";
  return last ?? "any";
}

const ORDER = {
  table: ["table", "view", "schema", "keyword", "column", "function"],
  column: ["column", "function", "keyword", "table", "view", "schema"],
  keyword: ["keyword", "function", "column", "table", "view", "schema"],
  any: ["keyword", "table", "view", "column", "function", "schema"],
};

function sqlItems(engine, text, cursor, start, force, data) {
  const { from, sql, inside } = sqlStatement(text, cursor);
  if (inside) return null;
  const tables = data.tables ?? [];
  const byKey = new Map();
  for (const t of tables) { byKey.set(t.key.toLowerCase(), t); if (!byKey.has(t.name.toLowerCase())) byKey.set(t.name.toLowerCase(), t); }
  const { map, refs } = aliases(sql);
  const columnsOf = (t, detail) => (t?.columns ?? []).map((c, pop) => ({ label: c.name, insert: ident(c.name, engine), kind: "column", pop, detail: detail ? `${t.name} · ${c.type}` : c.type }));
  const tableItem = (t, bareName = false) => ({ label: bareName || !t.schema || t.schema === "public" ? t.name : t.key, kind: t.kind ?? "table",
    insert: bareName || !t.schema || t.schema === "public" ? ident(t.name, engine) : `${ident(t.schema, engine)}.${ident(t.name, engine)}`,
    detail: t.columns?.length ? `${t.columns.length} columns` : t.kind === "view" ? "view" : "" });

  // name. or schema.name. before the word: that table's columns, or that schema's tables.
  const q = /((?:[`"][^`"]+[`"]|[\w$]+)(?:\.(?:[`"][^`"]+[`"]|[\w$]+))?)\.$/.exec(text.slice(Math.max(from, start - 200), start));
  if (q) {
    const name = q[1].split(".").map(unquote).join(".").toLowerCase();
    const t = byKey.get(map.get(name)?.toLowerCase() ?? name) ?? byKey.get(name.split(".").pop());
    if (t) return { items: columnsOf(t), order: ORDER.column };
    const inSchema = tables.filter((x) => x.schema?.toLowerCase() === name);
    if (inSchema.length) return { items: inSchema.map((x) => tableItem(x, true)), order: ORDER.table };
    return null;
  }
  const ctx = sqlContext(sql.slice(0, start - from));
  const used = [...new Set(refs.map((r) => byKey.get(r.toLowerCase()) ?? byKey.get(r.split(".").pop().toLowerCase())).filter(Boolean))];
  let cols = used.flatMap((t) => columnsOf(t, used.length > 1));
  // No table named yet: every column, when there aren't too many of them.
  if (!used.length && ctx === "column") {
    const all = tables.reduce((n, t) => n + (t.columns?.length ?? 0), 0);
    if (all <= 4000) cols = tables.flatMap((t) => columnsOf(t, true));
  }
  const schemas = (data.schemas ?? []).filter((s) => s !== "public").map((s) => ({ label: s, insert: ident(s, engine), kind: "schema", detail: "schema" }));
  const words = SQL_DIALECT[engine] ?? SQL_DIALECT.postgres;
  // After a name comes a keyword or an alias: a list there would catch the alias, so only on request.
  if (ctx === "keyword" && !force) return null;
  return { items: [...cols, ...tables.map((t) => tableItem(t)), ...schemas, ...words], order: ORDER[ctx], fit: true };
}

// ---- MongoDB ----

const MONGO_DB = list(`getCollection, getCollectionNames, getCollectionInfos, createCollection, runCommand, adminCommand, stats,
  getSiblingDB, aggregate, currentOp, serverStatus, version`, "method", true);
const MONGO_COLL = list(`find, findOne, aggregate, countDocuments, estimatedDocumentCount, distinct, insertOne, insertMany, updateOne,
  updateMany, replaceOne, deleteOne, deleteMany, findOneAndUpdate, findOneAndReplace, findOneAndDelete, bulkWrite, createIndex,
  getIndexes, dropIndex, drop, stats, explain, watch, renameCollection`, "method", true);
const MONGO_CURSOR = list(`limit, skip, sort, project, count, toArray, explain, hint, maxTimeMS, batchSize, collation, comment,
  readPref, pretty, map, forEach, hasNext, next, itcount`, "method", true);
const MONGO_OPS = dedupe(list(`$eq, $ne, $gt, $gte, $lt, $lte, $in, $nin, $and, $or, $nor, $not, $exists, $type, $regex, $options,
  $expr, $elemMatch, $size, $all, $text, $search, $match, $group, $project, $sort, $limit, $skip, $unwind, $lookup, $addFields,
  $set, $unset, $count, $facet, $bucket, $sortByCount, $replaceRoot, $sample, $out, $merge, $sum, $avg, $min, $max, $first,
  $last, $push, $addToSet, $inc, $mul, $rename, $pull, $pop, $cond, $ifNull, $concat, $toString, $toInt, $dateToString, $year,
  $month, $dayOfMonth, $filter, $map, $arrayElemAt`, "operator"));
const MONGO_TOP = list(`db, use, ObjectId, ISODate, NumberLong, NumberDecimal, Date, printjson`, "keyword");

function mongoItems(text, start, prefix, force, data) {
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  if ((line.match(/(?<!\\)["'`]/g)?.length ?? 0) % 2 === 1 || /\/\//.test(line)) return null;
  if (line.endsWith(".")) {
    const lhs = line.slice(0, -1);
    if (/(^|[^\w$.])db$/.test(lhs)) {
      const colls = (data.collections ?? []).map((n) => (/^[A-Za-z_$][\w$]*$/.test(n)
        ? { label: n, kind: "collection" } : { label: n, insert: `getCollection(${JSON.stringify(n)})`, kind: "collection" }));
      return { items: [...colls, ...MONGO_DB], order: ["collection", "method"] };
    }
    if (/(^|[^\w$.])db\.[\w$]+$/.test(lhs) || /\bgetCollection\(\s*(["'`])[^"'`]*\1\s*\)$/.test(lhs)) return { items: MONGO_COLL, order: ["method"] };
    if (/\)$/.test(lhs)) return { items: MONGO_CURSOR, order: ["method"] };
    return null;
  }
  if (prefix.startsWith("$")) return { items: MONGO_OPS, order: ["operator"] };
  if (!prefix && !force) return null;
  return { items: MONGO_TOP, order: ["keyword"] };
}

// ---- Redis ----

const REDIS = `GET key|SET key value [EX seconds]|MGET key [key …]|DEL key|EXISTS key|TYPE key|TTL key|PTTL key|EXPIRE key seconds|
PERSIST key|KEYS pattern (blocks the server: prefer SCAN)|SCAN cursor MATCH pattern COUNT 100|DBSIZE|INFO [section]|HGET key field|
HGETALL key|HSET key field value|HDEL key field|HKEYS key|HVALS key|HLEN key|HEXISTS key field|HSCAN key cursor MATCH pattern|
LRANGE key start stop|LLEN key|LPUSH key value|RPUSH key value|LPOP key|RPOP key|LINDEX key index|SMEMBERS key|SCARD key|
SISMEMBER key member|SADD key member|SREM key member|SSCAN key cursor MATCH pattern|ZRANGE key start stop [WITHSCORES]|
ZREVRANGE key start stop [WITHSCORES]|ZRANGEBYSCORE key min max|ZSCORE key member|ZCARD key|ZADD key score member|
ZREM key member|ZSCAN key cursor MATCH pattern|XRANGE key - + COUNT 100|XLEN key|XINFO STREAM key|INCR key|INCRBY key n|
DECR key|APPEND key value|STRLEN key|GETRANGE key start end|SETEX key seconds value|SETNX key value|MSET key value [key value …]|
RENAME key newkey|OBJECT ENCODING key|MEMORY USAGE key|CLIENT LIST|CONFIG GET parameter|SLOWLOG GET 10|PING|ECHO message|
SELECT db|FLUSHDB (deletes every key)|PUBLISH channel message|JSON.GET key [path]|JSON.SET key path value`;
const REDIS_COMMANDS = REDIS.split("|").map((s) => s.trim()).map((s) => {
  const m = /^([A-Z.]+)(?: (\w+))?\b(.*)$/.exec(s);
  const two = m[2] && /^[A-Z]+$/.test(m[2]);
  return { label: two ? `${m[1]} ${m[2]}` : m[1], kind: "command", detail: (two ? m[3] : `${m[2] ? ` ${m[2]}` : ""}${m[3]}`).trim() };
});

function redisItems(text, start, prefix, force, data) {
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  if (/^\s*(#|\/\/)/.test(line)) return null;
  if (/^\s*$/.test(line)) return prefix || force ? { items: REDIS_COMMANDS, order: ["command"], fit: true } : null;
  if (!prefix && !force) return null;
  return { items: (data.keys ?? []).map((k) => ({ label: k, insert: P.quoteWord(k), kind: "key" })), order: ["key"] };
}

// ---- Elasticsearch ----

const ES_METHODS = list("GET, POST, PUT, DELETE, HEAD", "keyword");
const ES_TOP = list(`_cat/indices, _cat/health, _cat/nodes, _cat/shards, _cat/aliases, _cat/count, _cluster/health, _cluster/stats,
  _nodes/stats, _search, _count, _sql, _sql/translate, _aliases, _mapping, _all, _msearch, _field_caps, _tasks`, "endpoint");
const ES_INDEX = list(`_search, _count, _mapping, _settings, _doc/, _stats, _field_caps?fields=*, _validate/query?explain, _explain/,
  _refresh, _update_by_query, _delete_by_query, _alias`, "endpoint");
const ES_CAT = list("indices, health, nodes, shards, aliases, count, allocation, thread_pool, segments, templates", "endpoint");
const DSL = list(`query, bool, must, filter, should, must_not, minimum_should_match, match, match_all, match_phrase, match_phrase_prefix,
  multi_match, query_string, simple_query_string, term, terms, range, gte, gt, lte, lt, format, exists, field, fields, prefix,
  wildcard, regexp, fuzzy, ids, values, nested, path, size, from, sort, order, _source, includes, excludes, aggs, aggregations,
  date_histogram, calendar_interval, fixed_interval, histogram, interval, avg, sum, min, max, stats, extended_stats, cardinality,
  value_count, top_hits, percentiles, filters, missing, highlight, pre_tags, post_tags, track_total_hits, timeout, search_after,
  collapse, explain, profile, script, boost, operator, fuzziness, analyzer, type, time_zone, min_doc_count, fetch_size`, "keyword");
// Keys whose object is keyed by field names, and keys whose value is a field name.
const BY_FIELD = new Set(["match", "match_phrase", "match_phrase_prefix", "term", "terms", "range", "prefix", "wildcard", "regexp", "fuzzy", "sort", "highlight_fields"]);
const IS_FIELD = new Set(["field", "path", "default_field"]);
const FIELD_LISTS = new Set(["fields", "_source", "includes", "excludes", "sort", "docvalue_fields", "stored_fields"]);
const VALUES = {
  order: list("asc, desc", "value"), operator: list("and, or", "value"),
  calendar_interval: list("minute, hour, day, week, month, quarter, year", "value"),
  type: list("best_fields, most_fields, cross_fields, phrase, phrase_prefix, bool_prefix", "value"),
};
const METHOD_LINE = /^\s*(GET|POST|PUT|DELETE|HEAD|PATCH)\s+/i;

// Where in a JSON body `before` ends: in an object expecting a key, after a key expecting its
// value, or in an array; with the key that holds the container.
function jsonPlace(before) {
  const stack = [];
  let expect = "none", key = null, i = 0;
  while (i < before.length) {
    const ch = before[i];
    if (ch === '"') {
      let j = i + 1, s = "";
      while (j < before.length && before[j] !== '"') { if (before[j] === "\\") { s += before[j + 1] ?? ""; j += 2; continue; } s += before[j]; j++; }
      if (j >= before.length) return null; // inside a string the word isn't in
      let k = j + 1;
      while (k < before.length && /\s/.test(before[k])) k++;
      if (before[k] === ":") key = s;
      i = j + 1; continue;
    }
    if (ch === ":") expect = "value";
    else if (ch === ",") expect = stack[stack.length - 1]?.type === "[" ? "item" : "key";
    else if (ch === "{" || ch === "[") { stack.push({ type: ch, key: expect === "value" || expect === "item" ? key : null }); expect = ch === "{" ? "key" : "item"; }
    else if (ch === "}" || ch === "]") { stack.pop(); expect = "none"; }
    i++;
  }
  const top = stack[stack.length - 1];
  if (!top) return null;
  return { expect, key, holder: top.key };
}

function esItems(text, start, prefix, force, data) {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const line = text.slice(lineStart, start);
  if (/^\s*(#|\/\/)/.test(line)) return null;
  const m = METHOD_LINE.exec(line);
  if (m) {
    const path = line.slice(m[0].length);
    const parts = path.split(/[/?]/);
    const done = parts.slice(0, -1).filter(Boolean);
    if (path.includes("?")) return null;
    if (!done.length) {
      const idx = (data.indices ?? []).map((n) => ({ label: n, kind: "index" }));
      return { items: [...idx, ...ES_TOP], order: ["index", "endpoint"], open: true };
    }
    if (done[0] === "_cat" && done.length === 1) return { items: ES_CAT, order: ["endpoint"], open: true };
    if (done.length === 1 && !done[0].startsWith("_")) return { items: ES_INDEX, order: ["endpoint"], open: true };
    return null;
  }
  // The request this line belongs to, and where its body starts.
  let at = lineStart, method = null;
  while (at > 0) {
    const prev = text.lastIndexOf("\n", at - 2) + 1;
    const l = text.slice(prev, at - 1);
    if (METHOD_LINE.test(l)) { method = { line: l, end: at }; break; }
    at = prev;
  }
  const place = method ? jsonPlace(text.slice(method.end, start - (text[start - 1] === '"' ? 1 : 0))) : null;
  if (!place) {
    if (/^\s*[A-Za-z]*$/.test(line) && (prefix || force)) return { items: ES_METHODS, order: ["keyword"], fit: true };
    return null;
  }
  const index = /^\s*\S+\s+\/?([^/_?\s][^/?\s]*)/.exec(method.line)?.[1] ?? null;
  const fields = index ? data.fields?.(index) : null;
  const want = index && fields == null ? { fields: index } : null;
  const quoted = text[start - 1] === '"';
  const q = (items) => items.map((x) => ({ ...x, insert: quoted ? x.insert ?? x.label : `"${x.insert ?? x.label}"` }));
  const fieldItems = (fields ?? []).map((f) => ({ label: f.name, kind: "field", detail: f.type }));
  if (place.expect === "key" || (place.expect === "none" && !quoted)) {
    if (!quoted && !prefix && !force) return null;
    const byField = BY_FIELD.has(place.holder);
    return { items: q([...fieldItems, ...DSL]), order: byField ? ["field", "keyword"] : ["keyword", "field"], want, open: quoted };
  }
  if (place.expect === "value" && quoted) {
    if (IS_FIELD.has(place.key)) return { items: q(fieldItems), order: ["field"], want, open: true };
    if (VALUES[place.key]) return { items: q(VALUES[place.key]), order: ["value"], open: true };
    return null;
  }
  if (place.expect === "item" && quoted && FIELD_LISTS.has(place.holder)) return { items: q(fieldItems), order: ["field"], want, open: true };
  return null;
}

// ---- matching ----

// Keywords follow how the word is typed: lowercase stays lowercase.
const fitCase = (label, prefix) => (/[a-z]/.test(prefix) && !/[A-Z]/.test(prefix) ? label.toLowerCase() : label);

const CHARS = {
  postgres: /[\w$]/, mysql: /[\w$]/, mongodb: /[\w$]/,
  redis: /[^\s"']/, elasticsearch: /[\w@.*-]/,
};

export function wordAt(text, cursor, chars = /[\w$]/) {
  let start = cursor;
  while (start > 0 && chars.test(text[start - 1])) start--;
  return { start, prefix: text.slice(start, cursor) };
}

export function complete({ engine, text, cursor, force = false, data = {} }) {
  let { start, prefix } = wordAt(text, cursor, CHARS[engine]);
  if (engine === "redis" && /^\s*$/.test(text.slice(text.lastIndexOf("\n", start - 1) + 1, start))) ({ start, prefix } = wordAt(text, cursor, /[\w.]/));
  let found;
  if (engine === "postgres" || engine === "mysql") found = sqlItems(engine, text, cursor, start, force, data);
  else if (engine === "mongodb") found = mongoItems(text, start, prefix, force, data);
  else if (engine === "redis") found = redisItems(text, start, prefix, force, data);
  else if (engine === "elasticsearch") found = esItems(text, start, prefix, force, data);
  if (!found) return null;
  // Typing a word starts the list; a dot, a slash or a quote opens it where that's the place.
  const opened = text[start - 1] === "." || found.open;
  if (!prefix && !force && !opened) return null;
  const p = prefix.toLowerCase();
  // The words typed before this one, for a keyword of several words ("show ta" → TABLES).
  const typed = ` ${text.slice(Math.max(0, start - 80), start).toLowerCase().replace(/\s+/g, " ").trimEnd()}`;
  const scored = [];
  const seen = new Set();
  for (const it of found.items) {
    const l = it.label.toLowerCase();
    let score, rest = null;
    const later = p && it.kind === "keyword" ? l.indexOf(` ${p}`) : -1;
    if (!p || l.startsWith(p)) score = 0;
    else if (later > 0) {
      // Only when its first words are the ones before the cursor; then only the rest goes in.
      if (!typed.endsWith(` ${l.slice(0, later)}`)) continue;
      score = 0;
      rest = it.label.slice(later + 1);
    } else if (l.includes(`_${p}`) || l.includes(`.${p}`)) score = 1;
    else if (p.length > 1 && l.includes(p) && it.kind !== "keyword" && it.kind !== "command") score = 2;
    else continue;
    const key = `${it.kind}\u0000${it.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rank = found.order.indexOf(it.kind);
    scored.push({ it: rest ? { ...it, insert: rest } : it, score, rank: rank < 0 ? 99 : rank });
  }
  if (!scored.length) return found.want ? { start, prefix, items: [], want: found.want } : null;
  // A word typed out in full closes the list: Enter after it is a new line, not a pick.
  if (p && !force && scored.some((x) => x.it.label.toLowerCase() === p)) return null;
  scored.sort((a, b) => a.score - b.score || a.rank - b.rank || (a.it.pop ?? 1e6) - (b.it.pop ?? 1e6)
    || a.it.label.length - b.it.label.length || a.it.label.localeCompare(b.it.label));
  const inserts = new Set();
  const items = scored.map(({ it }) => {
    const fits = found.fit && (it.kind === "keyword" || it.kind === "function" || it.kind === "command");
    const label = fits ? fitCase(it.label, prefix) : it.label;
    let insert = fits ? fitCase(it.insert ?? it.label, prefix) : it.insert ?? it.label;
    let caret = 0;
    if (it.call) { insert += "()"; caret = -1; }
    return { label, insert, kind: it.kind, detail: it.detail ?? "", caret };
  }).filter((x) => (inserts.has(x.insert) ? false : inserts.add(x.insert))).slice(0, MOST);
  return { start, prefix, items, want: found.want ?? null };
}

// An index's mapping (GET /index/_mapping) as its fields: dotted names for objects, and the
// sub-fields (name.keyword) too.
export function mappingFields(mapping) {
  const out = new Map();
  const walk = (props, path) => {
    for (const [name, def] of Object.entries(props ?? {})) {
      const full = path ? `${path}.${name}` : name;
      if (def?.properties) walk(def.properties, full);
      else out.set(full, def?.type ?? "object");
      for (const [sub, d] of Object.entries(def?.fields ?? {})) out.set(`${full}.${sub}`, d?.type ?? "");
    }
  };
  for (const idx of Object.values(mapping ?? {})) {
    const m = idx?.mappings ?? {};
    // 6.x keeps the properties under a type name.
    walk(m.properties ?? Object.values(m).find((x) => x?.properties)?.properties, "");
  }
  return [...out].map(([name, type]) => ({ name, type })).sort((a, b) => a.name.localeCompare(b.name));
}
