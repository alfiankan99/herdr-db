// The ERD: a database's tables as boxes, and its foreign keys as lines between them. Nothing
// here touches the app, so it runs under `node` too: the model from the drivers' rows, where
// each box goes, and the lines as an SVG the view draws behind the boxes (the boxes themselves
// are elements, so they can be clicked and dragged).

export const HEAD = 30, ROW = 20, PAD = 6, MOST_COLS = 18, MARGIN = 24, GAP_X = 84, GAP_Y = 40;
const CHAR = 7.1, MIN_W = 180, MAX_W = 360;

export const id = (schema, table) => (schema ? `${schema}.${table}` : table);

// columns: [{ schema, table, column, type, notNull }]
// keys:    [{ schema, table, name, kind: "pk" | "fk", cols, refSchema, refTable, refCols }]
export function model(columns, keys) {
  const tables = new Map();
  for (const c of columns) {
    const key = id(c.schema, c.table);
    let t = tables.get(key);
    if (!t) tables.set(key, (t = { key, schema: c.schema ?? null, name: c.table, columns: [], fks: [], refs: [] }));
    t.columns.push({ name: c.column, type: c.type ?? "", notNull: Boolean(c.notNull), pk: false, fk: null });
  }
  for (const k of keys) {
    const t = tables.get(id(k.schema, k.table));
    if (!t) continue;
    if (k.kind === "pk") {
      for (const name of k.cols) { const c = t.columns.find((x) => x.name === name); if (c) c.pk = true; }
      continue;
    }
    const fk = { name: k.name, from: t.key, cols: k.cols, to: id(k.refSchema, k.refTable), toCols: k.refCols ?? [] };
    t.fks.push(fk);
    for (const name of k.cols) { const c = t.columns.find((x) => x.name === name); if (c) c.fk ??= fk.to; }
    tables.get(fk.to)?.refs.push(fk);
  }
  return { tables: [...tables.values()], relations: [...tables.values()].reduce((n, t) => n + t.fks.length, 0) };
}

export function size(t) {
  const shown = t.columns.slice(0, MOST_COLS);
  const widest = Math.max(t.name.length + 4, ...shown.map((c) => c.name.length + c.type.length + 6));
  const w = Math.round(Math.max(MIN_W, Math.min(MAX_W, widest * CHAR + 24)));
  const h = HEAD + shown.length * ROW + (t.columns.length > MOST_COLS ? ROW : 0) + PAD;
  return { w, h };
}

// Where each box goes: related tables near each other (each group walked outward from its most
// connected table, the biggest group first, lone tables last), packed into columns. A place
// someone dragged a box to (`saved`, key -> [x, y]) wins.
export function layout(tables, saved = {}) {
  const boxes = new Map(tables.map((t) => [t.key, { key: t.key, x: 0, y: 0, ...size(t) }]));
  const near = new Map(tables.map((t) => [t.key, new Set()]));
  for (const t of tables) {
    for (const fk of t.fks) {
      if (fk.to === t.key || !near.has(fk.to)) continue;
      near.get(t.key).add(fk.to);
      near.get(fk.to).add(t.key);
    }
  }
  const degree = (k) => near.get(k).size;
  const seen = new Set(), groups = [];
  for (const t of [...tables].sort((a, b) => degree(b.key) - degree(a.key) || a.key.localeCompare(b.key))) {
    if (seen.has(t.key)) continue;
    const group = [], queue = [t.key];
    seen.add(t.key);
    while (queue.length) {
      const k = queue.shift();
      group.push(k);
      for (const n of [...near.get(k)].sort((a, b) => degree(b) - degree(a) || a.localeCompare(b))) {
        if (!seen.has(n)) { seen.add(n); queue.push(n); }
      }
    }
    groups.push(group);
  }
  groups.sort((a, b) => b.length - a.length);
  const order = groups.flat();
  const columns = Math.max(1, Math.min(10, Math.round(Math.sqrt(order.length * 1.6))));
  const colW = Math.max(MIN_W, ...[...boxes.values()].map((b) => b.w));
  const heights = new Array(columns).fill(MARGIN);
  for (const k of order) {
    const b = boxes.get(k), c = heights.indexOf(Math.min(...heights));
    b.x = MARGIN + c * (colW + GAP_X);
    b.y = heights[c];
    heights[c] += b.h + GAP_Y;
  }
  for (const [k, p] of Object.entries(saved ?? {})) {
    const b = boxes.get(k);
    if (b && Array.isArray(p) && p.every(Number.isFinite)) { b.x = p[0]; b.y = p[1]; }
  }
  return boxes;
}

export function bounds(boxes) {
  let w = 0, h = 0;
  for (const b of boxes.values()) { w = Math.max(w, b.x + b.w); h = Math.max(h, b.y + b.h); }
  return { w: Math.ceil(w + MARGIN), h: Math.ceil(h + MARGIN) };
}

// The middle of a column's row in its box, or of the header when the column isn't shown.
function rowY(t, b, column) {
  const i = t ? t.columns.findIndex((c) => c.name === column) : -1;
  return i >= 0 && i < MOST_COLS ? b.y + HEAD + i * ROW + ROW / 2 : b.y + HEAD / 2;
}

// "#rrggbb" or "#rrggbbaa" as an SVG color and opacity.
function paint(color) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color ?? "");
  return m ? { color: `#${m[1]}`, opacity: m[2] ? (parseInt(m[2], 16) / 255).toFixed(3) : "1" } : { color: "#888888", opacity: "1" };
}

// The relations as one SVG the size of the diagram. Lines of the selected table are drawn last,
// in `hot`. A line leaves the foreign key's row with a crow's foot (many) and reaches the
// referenced row with a bar (one).
export function svg(tables, boxes, { selected = null, line = "#888888", hot = "#4c8dff" } = {}) {
  const byKey = new Map(tables.map((t) => [t.key, t]));
  const { w, h } = bounds(boxes);
  const cold = [], warm = [];
  const n = (v) => Math.round(v * 10) / 10;
  for (const t of tables) {
    for (const fk of t.fks) {
      const a = boxes.get(t.key), b = boxes.get(fk.to);
      if (!a || !b) continue;
      const y1 = rowY(t, a, fk.cols[0]), y2 = rowY(byKey.get(fk.to), b, fk.toCols[0]);
      let x1, x2, s1, s2;
      if (a === b) { x1 = x2 = a.x + a.w; s1 = s2 = 1; }
      else if (b.x >= a.x + a.w) { x1 = a.x + a.w; x2 = b.x; s1 = 1; s2 = -1; }
      else if (b.x + b.w <= a.x) { x1 = a.x; x2 = b.x + b.w; s1 = -1; s2 = 1; }
      else { x1 = a.x + a.w; x2 = b.x + b.w; s1 = 1; s2 = 1; }
      const dx = a === b ? 42 : Math.max(40, Math.abs(x2 - x1) / 2);
      const d = [
        `M${n(x1)} ${n(y1)} C${n(x1 + s1 * dx)} ${n(y1)} ${n(x2 + s2 * dx)} ${n(y2)} ${n(x2)} ${n(y2)}`,
        // the crow's foot at the foreign key, the bar at the key it references
        `M${n(x1 + s1 * 11)} ${n(y1)} L${n(x1)} ${n(y1 - 5)} M${n(x1 + s1 * 11)} ${n(y1)} L${n(x1)} ${n(y1 + 5)}`,
        `M${n(x2 + s2 * 8)} ${n(y2 - 5)} L${n(x2 + s2 * 8)} ${n(y2 + 5)}`,
      ].join(" ");
      (selected && (t.key === selected || fk.to === selected) ? warm : cold).push(d);
    }
  }
  const draw = (paths, color, width) => {
    if (!paths.length) return "";
    const p = paint(color);
    return `<path d="${paths.join(" ")}" stroke="${p.color}" stroke-opacity="${p.opacity}" stroke-width="${width}"/>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<g fill="none" stroke-linecap="round" stroke-linejoin="round">${draw(cold, line, 1.4)}${draw(warm, hot, 2.2)}</g></svg>\n`;
}
