// Ready-made requests for the console, for people new to an engine's query language: each one
// as the console runs it, with a # line saying what it does. Only Elasticsearch has them now.
// Nothing here touches the app, so it runs under `node` too.
//
// The placeholders become real names when the index's mapping is known (fill): {index}, and a
// field of each kind: {text} (full text), {keyword} (exact values), {date}, {number}.

const S = (group, title, about, text) => ({ group, title, about, text: text.trim() + "\n" });

export const SNIPPETS = {
  elasticsearch: [
    S("Search", "Every document", "match_all: the first 20, no conditions", `
# Every document: the first 20, no conditions
GET /{index}/_search
{
  "size": 20,
  "query": { "match_all": {} }
}`),
    S("Search", "Full-text search", "match: any of the words, best match first", `
# Full-text search: documents whose {text} has any of these words, best match first
GET /{index}/_search
{
  "size": 20,
  "query": {
    "match": { "{text}": "hello world" }
  }
}`),
    S("Search", "Exact phrase", "match_phrase: the words together, in order", `
# Exact phrase: the words next to each other, in this order
GET /{index}/_search
{
  "size": 20,
  "query": {
    "match_phrase": { "{text}": "hello world" }
  }
}`),
    S("Search", "Search several fields", "multi_match: one search box over many fields", `
# Search several fields at once, like a search box. ^2 counts {text} twice as much
GET /{index}/_search
{
  "size": 20,
  "query": {
    "multi_match": {
      "query": "hello",
      "fields": ["{text}^2", "{keyword}"]
    }
  }
}`),
    S("Search", "Search-box syntax", "query_string: AND, OR, NOT, field:value, quotes", `
# Search-box syntax: AND / OR / NOT, field:value, "exact phrase", wildcards*
GET /{index}/_search
{
  "size": 20,
  "query": {
    "query_string": { "query": "(hello OR world) AND NOT spam" }
  }
}`),
    S("Filter", "Exact value", "term: equals, on a keyword field", `
# Exact value: {keyword} equals "active" (case-sensitive; use a keyword field, not a text one)
GET /{index}/_search
{
  "size": 20,
  "query": {
    "term": { "{keyword}": "active" }
  }
}`),
    S("Filter", "One of several values", "terms: like SQL IN (…)", `
# One of several values, like SQL's IN (...)
GET /{index}/_search
{
  "size": 20,
  "query": {
    "terms": { "{keyword}": ["active", "pending"] }
  }
}`),
    S("Filter", "Date range", "range: the last 7 days", `
# Date range: the last 7 days. now-7d/d means 7 days ago, rounded down to midnight
GET /{index}/_search
{
  "size": 20,
  "query": {
    "range": { "{date}": { "gte": "now-7d/d", "lte": "now" } }
  },
  "sort": [{ "{date}": "desc" }]
}`),
    S("Filter", "Number range", "range: gte, gt, lte, lt", `
# Number range: gte is >=, gt is >, lte is <=, lt is <
GET /{index}/_search
{
  "size": 20,
  "query": {
    "range": { "{number}": { "gte": 10, "lt": 100 } }
  }
}`),
    S("Filter", "Field has a value", "exists: like IS NOT NULL", `
# Documents where {keyword} has a value, like SQL's IS NOT NULL
GET /{index}/_search
{
  "size": 20,
  "query": {
    "exists": { "field": "{keyword}" }
  }
}`),
    S("Filter", "Starts with", "prefix: like LIKE 'abc%'", `
# Starts with "ab", like SQL's LIKE 'ab%'
GET /{index}/_search
{
  "size": 20,
  "query": {
    "prefix": { "{keyword}": "ab" }
  }
}`),
    S("Filter", "Combine conditions", "bool: must, filter, should, must_not", `
# Combine conditions. must: has to match, counts for the score; filter: has to match, no score
# (faster, cached); must_not: left out; should: optional, a match scores higher
GET /{index}/_search
{
  "size": 20,
  "query": {
    "bool": {
      "must": [
        { "match": { "{text}": "hello" } }
      ],
      "filter": [
        { "range": { "{date}": { "gte": "now-30d/d" } } }
      ],
      "must_not": [
        { "term": { "{keyword}": "deleted" } }
      ]
    }
  }
}`),
    S("Results", "Pick fields, sort, page", "_source, sort, from and size", `
# Only some fields, newest first, 20 a page. "from" skips that many: 20 for page 2, 40 for page 3
GET /{index}/_search
{
  "_source": ["{text}", "{keyword}", "{date}"],
  "sort": [{ "{date}": "desc" }],
  "from": 0,
  "size": 20,
  "query": { "match_all": {} }
}`),
    S("Results", "Highlight matches", "highlight: the matching words in <em>", `
# Shows where the words matched: each hit gets a "highlight" with them in <em>…</em> (see JSON)
GET /{index}/_search
{
  "size": 20,
  "query": {
    "match": { "{text}": "hello" }
  },
  "highlight": {
    "fields": { "{text}": {} }
  }
}`),
    S("Results", "Count matches", "_count: how many, no documents", `
# How many documents match, without fetching them
GET /{index}/_count
{
  "query": {
    "match": { "{text}": "hello" }
  }
}`),
    S("Aggregate", "Group by a field", "terms: like GROUP BY … COUNT(*)", `
# Group by {keyword}: the 20 most common values and how many documents have each,
# like SELECT {keyword}, COUNT(*) … GROUP BY. "size": 0 skips the documents themselves
GET /{index}/_search
{
  "size": 0,
  "aggs": {
    "by_value": {
      "terms": { "field": "{keyword}", "size": 20 }
    }
  }
}`),
    S("Aggregate", "Count per day", "date_histogram: one bucket a day", `
# How many documents each day (calendar_interval can be hour, day, week, month, year).
# min_doc_count 1 leaves out the days with none
GET /{index}/_search
{
  "size": 0,
  "aggs": {
    "per_day": {
      "date_histogram": { "field": "{date}", "calendar_interval": "day", "min_doc_count": 1 }
    }
  }
}`),
    S("Aggregate", "Min, max, average, sum", "stats over a number field", `
# Count, min, max, avg and sum of {number}, over every document that matches
GET /{index}/_search
{
  "size": 0,
  "aggs": {
    "numbers": { "stats": { "field": "{number}" } }
  }
}`),
    S("Aggregate", "Count distinct values", "cardinality: like COUNT(DISTINCT …)", `
# How many different values {keyword} has, like COUNT(DISTINCT …) (an estimate above 3,000)
GET /{index}/_search
{
  "size": 0,
  "aggs": {
    "distinct_values": { "cardinality": { "field": "{keyword}" } }
  }
}`),
    S("Aggregate", "Group, then average", "terms with avg inside each group", `
# Per value of {keyword}: how many documents, and the average {number}
GET /{index}/_search
{
  "size": 0,
  "aggs": {
    "by_value": {
      "terms": { "field": "{keyword}", "size": 20 },
      "aggs": {
        "average": { "avg": { "field": "{number}" } }
      }
    }
  }
}`),
    S("SQL", "Query with SQL", "_sql: plain SELECT, answers as a table", `
# Plain SQL. Names with - . or @ go in double quotes, written \\" inside the JSON
POST /_sql?format=json
{
  "query": "SELECT * FROM \\"{index}\\" LIMIT 20"
}`),
    S("SQL", "SQL: group and count", "_sql with GROUP BY", `
# SQL with GROUP BY: the most common values of {keyword}
POST /_sql?format=json
{
  "query": "SELECT \\"{keyword}\\" AS value, COUNT(*) AS n FROM \\"{index}\\" GROUP BY 1 ORDER BY 2 DESC LIMIT 20"
}`),
    S("SQL", "Turn SQL into a query", "_sql/translate: shows the query DSL for your SQL", `
# Learn the query language: write SQL, get the same search as Elasticsearch's own JSON
POST /_sql/translate
{
  "query": "SELECT * FROM \\"{index}\\" WHERE \\"{keyword}\\" = 'active' ORDER BY \\"{date}\\" DESC LIMIT 10"
}`),
    S("Inspect", "Fields and types", "_mapping: every field of the index", `
# Every field of the index and its type: text is searched by words, keyword by exact value
GET /{index}/_mapping`),
    S("Inspect", "One document by id", "_doc: put an _id from a search", `
# One document by its _id: put one from a search result in place of DOCUMENT_ID
GET /{index}/_doc/DOCUMENT_ID`),
    S("Inspect", "Check a query", "_validate: is it valid, how it's rewritten", `
# Is the query valid, and how Elasticsearch rewrites it: a quick way to spot a costly one
GET /{index}/_validate/query?explain
{
  "query": {
    "match": { "{text}": "hello world" }
  }
}`),
    S("Inspect", "All indices", "_cat/indices: names, sizes, document counts", `
# Every index with its health, document count and size
GET /_cat/indices?s=index`),
    S("Inspect", "Cluster health", "_cluster/health: green, yellow or red", `
# Is the cluster well: green (all good), yellow (some copies missing), red (some data missing)
GET /_cluster/health`),
  ],
};

const NUMBER = /^(long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long)$/;
const FALLBACK = { text: "title", keyword: "status", date: "@timestamp", number: "price" };

// The field each placeholder stands for: the first of its kind, preferring the usual names.
export function pick(fields) {
  const f = fields ?? [];
  const top = (type) => f.filter((x) => type.test(x.type));
  const first = (list, prefer) => list.find((x) => prefer.test(x.name))?.name ?? list[0]?.name;
  const keywords = top(/^(keyword|constant_keyword)$/);
  return {
    text: first(top(/^(text|match_only_text)$/), /^(title|name|message|description|body|content)$/),
    // A keyword field of its own beats a text field's .keyword copy.
    keyword: first(keywords.filter((x) => !x.name.endsWith(".keyword")), /^(status|type|category|state|level|kind)$/) ?? first(keywords, /^/),
    date: first(top(/^(date|date_nanos)$/), /^(@timestamp|timestamp|created_at|createdAt|date|updated_at)$/),
    number: first(top(NUMBER), /^(price|amount|total|count|size|score|age)$/),
  };
}

// The snippet for this index: placeholders become its fields, or names to replace when unknown.
export function fill(text, { index, fields } = {}) {
  const got = pick(fields);
  return text.replace(/\{(index|text|keyword|date|number)\}/g, (_m, k) => (k === "index" ? index || "my-index" : got[k] ?? FALLBACK[k]));
}
