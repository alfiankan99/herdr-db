// Text helpers that touch nothing of the app, so they run under `node` too: reading the
// clients' output (CSV, MySQL's batch TSV, JSON documents) and finding the statement to run
// at the cursor.

// RFC 4180 CSV, as psql --csv writes it. An unquoted empty field is SQL NULL (null), a quoted
// one an empty string. A record cut short (output capped mid-field) ends where the text does.
export function csv(text) {
  const rows = [];
  let row = [], field = "", quoted = false, wasQuoted = false, i = 0;
  const end = () => { row.push(!wasQuoted && field === "" ? null : field); field = ""; wasQuoted = false; };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { quoted = true; wasQuoted = true; i++; continue; }
    if (ch === ",") { end(); i++; continue; }
    if (ch === "\r" && text[i + 1] === "\n") i++;
    if (ch === "\n" || ch === "\r") { end(); rows.push(row); row = []; i++; continue; }
    field += ch; i++;
  }
  if (field !== "" || wasQuoted || row.length) { end(); rows.push(row); }
  return rows;
}

// mysql --batch: tab-separated, the first line the column names, \t \n \\ \0 escaped, NULL as
// the word NULL (a string 'NULL' reads the same: batch mode can't tell them apart).
export function tsv(text) {
  const unescape = (s) => s.replace(/\\(.)/g, (_m, c) => ({ t: "\t", n: "\n", r: "\r", 0: "\0", "\\": "\\" })[c] ?? c);
  return text.replace(/\n$/, "").split("\n").filter((l, i) => i === 0 || l !== "")
    .map((line) => line.split("\t").map((f) => (f === "NULL" ? null : unescape(f))));
}

// A value from a JSON document as one cell: Extended JSON wrappers ({"$oid": …}) show what they
// wrap, objects and arrays their JSON.
export function cell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0].startsWith("$")) {
      const inner = v[keys[0]];
      if (typeof inner !== "object" || inner === null) return String(inner);
      if (keys[0] === "$date" && inner?.$numberLong) return new Date(Number(inner.$numberLong)).toISOString();
    }
    return JSON.stringify(v);
  }
  return String(v);
}

// Documents as a table: the columns every document has, in the order they first appear.
export function table(docs, first = [], most = 120) {
  const columns = [...first];
  const seen = new Set(columns);
  for (const d of docs.slice(0, 1000)) {
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    for (const k of Object.keys(d)) if (!seen.has(k) && columns.length < most) { seen.add(k); columns.push(k); }
  }
  const rows = docs.map((d) => columns.map((c) => (d && typeof d === "object" && !Array.isArray(d) ? cell(d[c]) : c === columns[0] ? cell(d) : null)));
  return { columns, rows };
}

// SQL statements: their places in the text, split at semicolons outside quotes ('', "", ``),
// comments (--, /* */) and PostgreSQL dollar quotes ($tag$ … $tag$).
export function statements(text) {
  const out = [];
  let start = 0, i = 0;
  const push = (end) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    if (raw.trim()) out.push({ start: start + lead, end, text: raw.trim() });
  };
  while (i < text.length) {
    const ch = text[i], two = text.slice(i, i + 2);
    if (two === "--") { const nl = text.indexOf("\n", i); i = nl < 0 ? text.length : nl + 1; continue; }
    if (two === "/*") { const e = text.indexOf("*/", i + 2); i = e < 0 ? text.length : e + 2; continue; }
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < text.length) {
        if (text[i] === "\\" && ch !== '"') { i += 2; continue; }
        if (text[i] === ch) { if (text[i + 1] === ch) { i += 2; continue; } break; }
        i++;
      }
      i++; continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
      if (m) { const e = text.indexOf(m[0], i + m[0].length); i = e < 0 ? text.length : e + m[0].length; continue; }
    }
    if (ch === ";") { push(i + 1); start = i + 1; }
    i++;
  }
  push(text.length);
  return out;
}

// A statement without its comments and the semicolon that ends it, for a first-word check.
export const bare = (sql) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").trim().replace(/;\s*$/, "");

// What to run: the selection when there is one, else the piece the cursor is in (or the last
// one before it). `pieces` gives the pieces of a text with their places.
function at(text, range, pieces) {
  if (range && range.end > range.start) return pieces(text.slice(range.start, range.end)).map((p) => p.text);
  const list = pieces(text);
  const cursor = range?.start ?? 0;
  let pick = null;
  for (const p of list) if (p.start <= cursor) pick = p;
  return pick ? [pick.text] : list.length ? [list[0].text] : [];
}

export const sqlAt = (text, range) => at(text, range, statements);

// Blocks of lines separated by blank lines (MongoDB's shell code).
export function blocks(text) {
  const out = [];
  let cur = null, offset = 0;
  for (const line of text.split("\n")) {
    if (line.trim()) {
      cur ??= { start: offset + line.length - line.trimStart().length, end: 0, parts: [] };
      cur.parts.push(line);
      cur.end = offset + line.length;
    } else if (cur) { out.push(cur); cur = null; }
    offset += line.length + 1;
  }
  if (cur) out.push(cur);
  return out.map((b) => ({ start: b.start, end: b.end, text: b.parts.join("\n").trim() }));
}
export const blockAt = (text, range) => at(text, range, blocks);

// One line each (Redis commands). Lines starting with # or // are comments.
export function lines(text) {
  const out = [];
  let start = 0;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("//")) out.push({ start, end: start + line.length, text: t });
    start += line.length + 1;
  }
  return out;
}
export const lineAt = (text, range) => at(text, range, lines);

// Kibana console requests: a line `METHOD /path`, then its JSON body up to the next request.
// Lines starting with # or // are comments, between requests or inside a body.
const METHOD = /^(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)\s*$/i;
export function requests(text) {
  const out = [];
  let cur = null, offset = 0;
  for (const line of text.split("\n")) {
    const m = METHOD.exec(line.trim());
    if (/^\s*(#|\/\/)/.test(line)) { /* a comment */ } else if (m) {
      if (cur) out.push(cur);
      cur = { start: offset, end: offset + line.length, method: m[1].toUpperCase(), path: m[2], body: [] };
    } else if (cur) { cur.body.push(line); cur.end = offset + line.length; }
    offset += line.length + 1;
  }
  if (cur) out.push(cur);
  return out.map((r) => ({ ...r, body: r.body.join("\n").trim(), text: `${r.method} ${r.path}` }));
}
export function requestAt(text, range) {
  const list = requests(range && range.end > range.start ? text.slice(range.start, range.end) : text);
  if (range && range.end > range.start) return list;
  let pick = null;
  for (const r of list) if (r.start <= (range?.start ?? 0)) pick = r;
  return pick ? [pick] : list.slice(0, 1);
}

// A command line split as a shell would: words, "double" (with \ escapes) and 'single' quotes.
export function words(line) {
  const out = [];
  let cur = null, i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (/\s/.test(ch)) { if (cur !== null) { out.push(cur); cur = null; } i++; continue; }
    cur ??= "";
    if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) { i++; cur += ({ n: "\n", t: "\t", r: "\r" })[line[i]] ?? line[i]; } else cur += line[i];
        i++;
      }
      i++; continue;
    }
    if (ch === "'") { const e = line.indexOf("'", i + 1); cur += line.slice(i + 1, e < 0 ? line.length : e); i = e < 0 ? line.length : e + 1; continue; }
    cur += ch; i++;
  }
  if (cur !== null) out.push(cur);
  return out;
}

// A table as CSV (RFC 4180): a header line, then one line per row. A field is quoted when it
// has a comma, a quote, a line break or space at either end; NULL is an empty field.
export function toCsv(columns, rows) {
  const field = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns, ...rows].map((r) => r.map(field).join(",")).join("\n") + "\n";
}

// Rows as objects keyed by column. A name that repeats gets _2, _3… so no value is lost.
export function toObjects(columns, rows) {
  const seen = new Map();
  const keys = columns.map((c) => {
    const name = String(c);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}_${n}`;
  });
  return rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null])));
}

// A word as Redis commands take it back: quoted when it has spaces or quotes.
export const quoteWord = (w) => (/^[^\s"'\\]+$/.test(w) ? w : `"${w.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n")}"`);
