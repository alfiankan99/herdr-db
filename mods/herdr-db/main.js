// herdr-db: a database client in a Herdr tab, after DataGrip. PostgreSQL, MySQL, MongoDB,
// Redis and Elasticsearch, each through its own command-line client (drivers.js).
//
// Left: the saved connections as a tree (connection → database → tables, collections, keys or
// indices). Right: the selected connection's console (an editor, kept per connection) over the
// result of the last run, as a grid or as JSON. Cmd+Enter runs the statement at the cursor, or
// the selection. Clicking a table, collection, key or index shows its first rows.
//
// Connections are kept in data/herdr-db/connections.json; passwords in the keychain
// (secrets.js). Import and Export read and write the same file format anywhere (store.js).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { theme, settings, nextCommand, notify, checking, shared, setShared, pickFiles, pickFolder, readTextFile, keys, window as app } from "herdr";
import * as D from "./drivers.js";
import * as S from "./secrets.js";
import * as Store from "./store.js";

const MOD = "herdr-db";
const ICON = (n) => `mods/${MOD}/icons/${n}.svg`;
const REV = `${MOD}.rev`;
const SIDEBAR_W = 256, ROW_H = 26, TREE_H = 26, NUM_W = 52, CHAR_W = 7.3;
const COLORS = { red: "#e5484d", orange: "#f76b15", green: "#30a46c", blue: "#0090ff", purple: "#8e4ec6" };
const SSL = ["disable", "prefer", "require", "verify-full"];
// Which form fields each engine has, in order.
const FIELDS = {
  postgres: ["host", "user", "password", "database", "ssl"],
  mysql: ["host", "user", "password", "database"],
  mongodb: ["uri", "host", "user", "password", "database", "authSource"],
  redis: ["host", "user", "password", "database", "tls"],
  elasticsearch: ["url", "user", "password", "insecure"],
};
const SEP = "\u0000";

const ui = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) ?? "null"); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* none */ } },
};
const count = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const syntax = (t) => ({ keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 });
const oneLine = (v) => (v.length > 300 ? `${v.slice(0, 300)}…` : v).replace(/\r?\n/g, " ⏎ ");
const message = (e) => String(e?.message ?? e);

export default class HerdrDb extends View {
  init(_props, cx) {
    const saved = ui.get("ui") ?? {};
    this.list = [];
    this.raw = null;              // connections.json as last read or written
    this.loadError = null;
    this.rev = shared(REV) ?? null;
    this.activeId = saved.active ?? null;
    this.dbOf = saved.dbOf ?? {}; // connection id -> the database its console runs in
    this.open = new Set(saved.open ?? []);
    this.editorH = saved.editorH ?? 200;
    this.kids = new Map();        // tree node -> { loading } | { error } | { dbs } | { items }
    this.consoles = new Map();    // connection id -> EditorState
    this.result = null;
    this.error = null;
    this.running = null;
    this.gen = 0;
    this.view = "table";
    this.row = null;
    this.picked = null;           // the tree node last opened
    this.form = null;
    this.drag = null;
    this.font = settings().font_family;
    this.focusH = cx.focus_handle();
    const t = theme();
    this.jsonState = EditorState.new({ language: "json", readonly: true, value: "", font_family: this.font, font_size: 12, syntax: syntax(t) });
    this.rowState = EditorState.new({ language: "json", readonly: true, value: "", font_family: this.font, font_size: 12, syntax: syntax(t), line_numbers: false, soft_wrap: true });
    if (checking()) return;
    this.bindKeys(cx);
    cx.spawn(async (cx) => { await this.reload(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.command(String(c).replace(`${MOD}.`, ""), cx);
        cx.notify();
      }
    });
  }

  // Cmd+Enter inside the console: the editor keeps its keys to itself, so the binding has to
  // sit at its depth (the context `mod == herdr-db > Input`). Herdr drops script bindings when
  // keys.json changes; render() binds them again then (see watchKeys).
  bindKeys(cx) {
    this.keysSeen = JSON.stringify(keys() ?? []);
    const mac = app()?.platform === "macos";
    try {
      cx.bind_keys([
        { keystroke: mac ? "cmd-enter" : "ctrl-enter", action: `${MOD}.run`, context: `mod == ${MOD} > Input` },
        { keystroke: mac ? "cmd-enter" : "ctrl-enter", action: `${MOD}.run`, context: `mod == ${MOD}` },
      ]);
    } catch (e) { console.log(`${MOD}: Cmd+Enter was not bound: ${e}`); }
  }

  watchKeys(cx) {
    if (checking() || JSON.stringify(keys() ?? []) === this.keysSeen) return;
    cx.spawn(async (cx) => { await cx.sleep(0); this.bindKeys(cx); });
  }

  // Another copy saved the connections: read them again.
  watchRev(cx) {
    const rev = shared(REV);
    if (!rev || rev === this.rev) return;
    this.rev = rev;
    cx.spawn(async (cx) => { await this.reload(cx); });
  }

  command(name, cx) {
    if (name === "run") this.run(cx);
    else if (name === "new") this.openForm(null);
    else if (name === "edit" && this.conn()) this.openForm(this.conn());
    else if (name === "import") this.importFile(cx);
    else if (name === "export") this.exportFile(cx);
    else if (name === "escape" && this.form) this.closeForm();
    else if (name === "focus") (this.form ? null : this.consoles.get(this.activeId))?.focus();
  }

  // ---- connections ----

  conn() { return this.list.find((c) => c.id === this.activeId) ?? null; }
  byId(id) { return this.list.find((c) => c.id === id) ?? null; }
  dbFor(c) {
    if (c.engine === "elasticsearch") return null;
    return this.dbOf[c.id] ?? c.database ?? D.engine(c).database ?? null;
  }

  saveUi() { ui.set("ui", { active: this.activeId, dbOf: this.dbOf, open: [...this.open], editorH: this.editorH }); }

  async reload(cx) {
    const { list, raw, error } = await Store.load();
    this.list = list;
    this.raw = raw;
    this.loadError = error ?? null;
    if (!this.conn()) this.activeId = this.list[0]?.id ?? null;
    for (const key of [...this.open]) if (!this.byId(key.split(SEP)[0])) this.open.delete(key);
    for (const key of [...this.kids.keys()]) if (!this.byId(key.split(SEP)[0])) this.kids.delete(key);
    this.ensureConsole(this.conn());
    for (const key of this.open) if (!this.kids.has(key)) this.loadKids(key, cx);
    cx.notify();
  }

  async persist(list) {
    this.raw = await Store.save(list, this.raw);
    this.list = list;
    this.rev = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setShared(REV, this.rev);
  }

  select(c) {
    this.activeId = c.id;
    this.ensureConsole(c);
    this.saveUi();
  }

  // The connection's console, made the first time it shows: its text is kept per connection.
  ensureConsole(c) {
    if (!c || this.consoles.has(c.id)) return;
    const e = D.engine(c);
    const state = EditorState.new({ language: e.language === "text" ? undefined : e.language, value: ui.get(`console:${c.id}`) ?? e.sample,
      font_family: this.font, font_size: 13, syntax: syntax(theme()) });
    state.on("change", (_e, cx) => {
      if (this.consoleSave) return;
      this.consoleSave = true;
      cx.timer.after(700, () => {
        this.consoleSave = false;
        for (const [id, s] of this.consoles) ui.set(`console:${id}`, s.value());
      });
    });
    this.consoles.set(c.id, state);
  }

  dropConsole(id) {
    this.consoles.get(id)?.release();
    this.consoles.delete(id);
  }

  // ---- the tree ----

  loadKids(key, cx) {
    const [id, , db] = key.split(SEP);
    const c = this.byId(id);
    if (!c) return;
    const e = D.engine(c);
    this.kids.set(key, { loading: true });
    cx.spawn(async (cx) => {
      let state;
      try {
        if (db !== undefined) state = { items: await e.objects(c, db) };
        else {
          const dbs = await e.databases(c);
          state = dbs ? { dbs } : { items: await e.objects(c, null) };
        }
      } catch (err) { state = { error: message(err) }; }
      if (this.kids.get(key)?.loading) { this.kids.set(key, state); cx.notify(); }
    });
  }

  refresh(c, cx) {
    for (const key of [...this.kids.keys()]) if (key.split(SEP)[0] === c.id) this.kids.delete(key);
    this.open.add(c.id);
    for (const key of this.open) if (key.split(SEP)[0] === c.id) this.loadKids(key, cx);
  }

  toggle(key, cx) {
    if (this.open.has(key)) this.open.delete(key);
    else {
      this.open.add(key);
      if (!this.kids.has(key) || this.kids.get(key).error) this.loadKids(key, cx);
    }
    this.saveUi();
  }

  clickConn(c, cx) {
    if (this.activeId !== c.id) {
      this.select(c);
      if (!this.open.has(c.id)) this.toggle(c.id, cx);
    } else this.toggle(c.id, cx);
    cx.notify();
  }

  clickDb(c, name, key, cx) {
    this.select(c);
    this.dbOf[c.id] = name;
    this.toggle(key, cx);
    cx.notify();
  }

  clickObject(c, db, o, key, cx) {
    if (o.none) return;
    this.select(c);
    if (db != null) this.dbOf[c.id] = db;
    this.picked = key;
    this.saveUi();
    cx.spawn(async (cx) => {
      let query = o.query;
      try { if (o.key) query = await D.engine(c).show(c, db, o.name); } catch (e) { this.error = message(e); cx.notify(); return; }
      this.execute(c, db, [query], o.name, cx, query);
    });
    cx.notify();
  }

  // ---- running ----

  run(cx) {
    const c = this.conn();
    const ed = c && this.consoles.get(c.id);
    if (!ed || this.form) return;
    const items = D.pieces(c, ed.value(), ed.selected_range());
    if (!items.length) { this.error = "Nothing to run at the cursor"; this.result = null; cx.notify(); return; }
    const first = typeof items[0] === "string" ? items[0] : items[0].text;
    this.execute(c, this.dbFor(c), items, items.length === 1 ? first : plural(items.length, "statement"), cx);
  }

  execute(c, db, items, what, cx, query = null) {
    const gen = ++this.gen;
    this.running = { what, conn: c.id };
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const t0 = Date.now();
      let res = null, err = null;
      try { for (const q of items) res = await D.engine(c).run(c, db, q); } catch (e) { err = message(e); }
      if (gen !== this.gen) return;
      this.running = null;
      if (err) { this.error = err; this.result = null; } else this.show(res, { what, ms: Date.now() - t0, count: items.length, query, conn: c.id });
      cx.notify();
    });
  }

  show(res, meta) {
    this.result = { ...res, ...meta, gen: this.gen };
    this.row = null;
    if (res.kind === "table") {
      this.widths = res.columns.map((col, i) => {
        let most = String(col).length;
        for (let r = 0; r < Math.min(res.rows.length, 300); r++) {
          const v = res.rows[r][i];
          most = Math.max(most, v == null ? 4 : Math.min(String(v).length, 56));
        }
        return Math.round(Math.max(64, Math.min(440, most * CHAR_W + 22)));
      });
      this.json = res.json ?? JSON.stringify(res.rows.slice(0, 2000).map((r) => Object.fromEntries(res.columns.map((c, i) => [c, r[i]]))), null, 2);
    } else this.json = res.json ?? res.text ?? "";
    this.jsonState.set_value(this.json.length > 2_000_000 ? `${this.json.slice(0, 2_000_000)}\n…` : this.json);
  }

  pickRow(i, cx) {
    const r = this.result;
    if (!r?.rows?.[i]) return;
    this.row = this.row === i ? null : i;
    if (this.row !== null) {
      // Documents (MongoDB, Elasticsearch) as they came, with their types; rows from their cells.
      const doc = r.docs?.[i] ?? Object.fromEntries(r.columns.map((c, j) => {
        const v = r.rows[i][j];
        try { return [c, v != null && /^[[{]/.test(v) ? JSON.parse(v) : v]; } catch { return [c, v]; }
      }));
      this.rowState.set_value(JSON.stringify(doc, null, 2));
    }
    cx.notify();
  }

  // The query a tree click ran, written into the console under what is there, selected.
  toConsole(q) {
    const c = this.byId(this.result?.conn);
    const ed = c && this.consoles.get(c.id);
    if (!ed) return;
    if (this.activeId !== c.id) this.select(c);
    const text = ed.value().replace(/\s*$/, "");
    const next = `${text}${text ? "\n\n" : ""}${q}\n`;
    ed.set_value(next);
    ed.set_selected_range({ start: next.length - q.length - 1, end: next.length - 1 });
    ed.focus();
  }

  // ---- the connection form ----

  openForm(c) {
    if (this.form) this.closeForm();
    const engine = c?.engine ?? "postgres";
    const e = D.ENGINES[engine];
    const f = { id: c?.id ?? null, engine, ssl: c?.ssl ?? "prefer", tls: Boolean(c?.tls), insecure: Boolean(c?.insecure), color: c?.color ?? null,
      secret: Boolean(c?.secret), forget: false, focus: null, test: null, testing: false, saving: false, confirmDelete: false, inputs: {} };
    const make = (k, value, placeholder) => {
      const s = InputState.new({ value: value == null ? "" : String(value), placeholder });
      s.on("focus", (_e, cx) => { f.focus = k; cx.notify(); });
      s.on("blur", (_e, cx) => { if (f.focus === k) f.focus = null; cx.notify(); });
      s.on("submit", (_e, cx) => this.saveForm(cx));
      f.inputs[k] = s;
    };
    make("name", c?.name, `${e.name} on localhost`);
    make("host", c?.host, "localhost");
    make("port", c?.port, String(e.port));
    make("user", c?.user, e.user || "(none)");
    make("password", "", c?.secret ? "Saved in the keychain · type to replace" : "");
    f.inputs.password.set_masked(true);
    make("database", c?.database, e.database || "(none)");
    make("uri", c?.uri, "mongodb+srv://user@cluster0.example.net/app");
    make("url", c?.url, "http://localhost:9200");
    make("authSource", c?.authSource, "admin");
    this.form = f;
    f.inputs.name.focus();
  }

  closeForm() {
    for (const s of Object.values(this.form?.inputs ?? {})) s.release();
    this.form = null;
  }

  // Changing the engine moves the defaults that weren't typed over: a field still holding the
  // old engine's default is emptied, and every placeholder shows the new engine's.
  setEngine(engine) {
    const f = this.form, was = D.ENGINES[f.engine], e = D.ENGINES[engine];
    f.engine = engine;
    f.test = null;
    const again = (k, old, placeholder) => {
      const value = f.inputs[k].value().trim();
      f.inputs[k].release();
      const s = InputState.new({ value: old !== undefined && value === String(old) ? "" : value, placeholder });
      s.on("focus", (_e, cx) => { f.focus = k; cx.notify(); });
      s.on("blur", (_e, cx) => { if (f.focus === k) f.focus = null; cx.notify(); });
      s.on("submit", (_e, cx) => this.saveForm(cx));
      f.inputs[k] = s;
    };
    again("port", was.port, String(e.port));
    again("user", was.user, e.user || "(none)");
    again("database", was.database, e.database || "(none)");
    again("name", undefined, `${e.name} on localhost`);
  }

  values() {
    const f = this.form, v = (k) => f.inputs[k].value().trim();
    const e = D.ENGINES[f.engine];
    const where = f.engine === "elasticsearch" ? v("url").replace(/^https?:\/\//, "") || "localhost:9200"
      : f.engine === "mongodb" && v("uri") ? v("uri").replace(/^mongodb(\+srv)?:\/\/([^@/]*@)?/, "").split(/[/?]/)[0] : v("host") || "localhost";
    return { id: f.id ?? undefined, engine: f.engine, name: v("name") || `${e.name} on ${where}`,
      host: v("host"), port: v("port") || e.port, user: v("user"), database: v("database"), uri: v("uri"), url: v("url"),
      authSource: v("authSource"), ssl: f.engine === "postgres" ? f.ssl : null, tls: f.engine === "redis" && f.tls, insecure: f.engine === "elasticsearch" && f.insecure, color: f.color };
  }

  testForm(cx) {
    const f = this.form;
    if (!f || f.testing) return;
    f.testing = true;
    f.test = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const c = Store.clean(this.values());
      const typed = f.inputs.password.value();
      let temporary = null;
      try {
        if (typed) {
          temporary = Store.newId();
          await S.keep(temporary, typed);
          c.id = temporary;
          c.secret = true;
        } else c.secret = f.secret && !f.forget;
        f.test = { ok: true, text: await D.test(c) };
      } catch (e) { f.test = { ok: false, text: message(e) }; }
      if (temporary) await S.forget(temporary);
      f.testing = false;
      cx.notify();
    });
  }

  saveForm(cx) {
    const f = this.form;
    if (!f || f.saving) return;
    f.saving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const old = this.byId(f.id);
        const c = Store.clean({ ...this.values(), id: f.id ?? Store.newId(), secret: f.secret && !f.forget });
        const typed = f.inputs.password.value();
        if (typed) { await S.keep(c.id, typed); c.secret = true; } else if (f.forget && old?.secret) await S.forget(c.id);
        await this.persist(old ? this.list.map((x) => (x.id === c.id ? c : x)) : [...this.list, c]);
        if (old && old.engine !== c.engine) { this.dropConsole(c.id); ui.set(`console:${c.id}`, null); delete this.dbOf[c.id]; }
        if (old && old.database !== c.database) delete this.dbOf[c.id];
        this.closeForm();
        this.select(c);
        this.refresh(c, cx);
        this.saveUi();
      } catch (e) {
        f.saving = false;
        f.test = { ok: false, text: `Not saved: ${message(e)}` };
      }
      cx.notify();
    });
  }

  deleteForm(cx) {
    const f = this.form;
    if (!f?.id) return;
    if (!f.confirmDelete) { f.confirmDelete = true; cx.notify(); return; }
    cx.spawn(async (cx) => {
      const id = f.id;
      await S.forget(id);
      await this.persist(this.list.filter((c) => c.id !== id));
      ui.set(`console:${id}`, null);
      delete this.dbOf[id];
      for (const key of [...this.open]) if (key.split(SEP)[0] === id) this.open.delete(key);
      for (const key of [...this.kids.keys()]) if (key.split(SEP)[0] === id) this.kids.delete(key);
      if (this.result?.conn === id) this.result = null;
      this.closeForm();
      this.dropConsole(id);
      if (this.activeId === id) this.activeId = this.list[0]?.id ?? null;
      this.ensureConsole(this.conn());
      this.saveUi();
      cx.notify();
    });
  }

  // ---- import and export ----

  importFile(cx) {
    cx.spawn(async (cx) => {
      const paths = await pickFiles({ prompt: "Import" }).catch(() => null);
      if (!paths?.length) return;
      try {
        const raw = await readTextFile(paths[0]);
        if (raw == null) throw new Error("The file can't be read");
        const list = [...this.list];
        let added = 0, updated = 0, passwords = 0;
        for (const { conn, password } of Store.read(raw)) {
          const at = list.findIndex((c) => c.id === conn.id);
          if (password) { await S.keep(conn.id, password); conn.secret = true; passwords++; } else conn.secret = at >= 0 ? Boolean(list[at].secret) : false;
          if (at >= 0) { list[at] = conn; updated++; this.dropConsole(conn.id); } else { list.push(conn); added++; }
        }
        await this.persist(list);
        if (!this.conn()) this.activeId = this.list[0]?.id ?? null;
        this.ensureConsole(this.conn());
        for (const c of this.list) for (const key of this.open) if (key.split(SEP)[0] === c.id) { this.kids.delete(key); this.loadKids(key, cx); }
        const name = paths[0].split("/").pop();
        notify({ title: "Connections imported", body: `${plural(added, "connection")} added, ${updated} updated from ${name}${passwords ? ` · ${plural(passwords, "password")} saved to the keychain` : ""}`, level: "success" });
      } catch (e) {
        notify({ title: "Import failed", body: message(e), level: "error" });
      }
      cx.notify();
    });
  }

  exportFile(cx) {
    cx.spawn(async (cx) => {
      if (!this.list.length) { notify({ title: "No connections to export", level: "warning" }); return; }
      const dir = await pickFolder({ prompt: "Export here" }).catch(() => null);
      if (!dir) return;
      const path = `${dir.replace(/\/+$/, "")}/herdr-db-connections.json`;
      try {
        await Store.exportTo(path, this.list);
        notify({ title: "Connections exported", body: `${plural(this.list.length, "connection")} to ${path}. Passwords stay in the keychain.`, level: "success" });
      } catch (e) {
        notify({ title: "Export failed", body: message(e), level: "error" });
      }
      cx.notify();
    });
  }

  // ---- drawing ----

  render(cx) {
    this.watchKeys(cx);
    this.watchRev(cx);
    const t = theme();
    const c = this.conn();
    return h_flex().id("herdr-db").size_full().min_w(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.focusH)
      .on_key_down((e, cx) => { if (e.key === "escape" && this.form) { this.closeForm(); cx.stop_propagation(); cx.notify(); } })
      .on_window_mouse_move((e, cx) => {
        if (!this.drag) return;
        if (e.pressed_button !== "left") { this.drag = null; this.saveUi(); cx.notify(); return; }
        const zoom = settings().zoom || 1;
        this.editorH = Math.round(Math.max(72, Math.min(1200, this.drag.h + (e.position.y - this.drag.y) / zoom)));
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; this.saveUi(); cx.notify(); } })
      .child(this.sidebar(t))
      .child(v_flex().flex_1().min_w(0).h_full()
        .child(this.form ? this.formView(t) : c ? this.workspace(t, c) : this.empty(t)));
  }

  badge(e, size = 22) {
    return h_flex().w(size).h(16).flex_none().rounded(4).bg(e.color).items_center().justify_center()
      .text_size(9).font_bold().text_color(e.ink ?? "#ffffff").child(e.short);
  }

  iconButton(t, id, icon, tip, action) {
    return h_flex().id(id).size(24).flex_none().rounded(5).items_center().justify_center().cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((e, cx) => { cx.stop_propagation(); action(e, cx); cx.notify(); })
      .child(svg(ICON(icon)).size(14).text_color(t.muted));
  }

  button(t, id, label, action, { primary = false, danger = false, icon = null, hint = null, disabled = false } = {}) {
    const bg = primary ? t.solid : danger ? t.ansi1 : t.raised;
    const fg = primary ? t.solid_foreground : danger ? "#ffffff" : t.foreground;
    return h_flex().id(id).h(30).px(12).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
      .border_1().border_color(primary ? t.solid : danger ? t.ansi1 : t.input).bg(bg).text_color(fg).text_size(12.5).font_medium()
      .when(disabled, (el) => el.opacity(0.5))
      .hover((s) => s.opacity(disabled ? 0.5 : 0.88))
      .on_click((e, cx) => { if (!disabled) action(e, cx); cx.notify(); })
      .when(Boolean(icon), (el) => el.child(svg(ICON(icon)).size(12).text_color(fg)))
      .child(label)
      .when(Boolean(hint), (el) => el.child(div().text_size(11).opacity(0.7).child(hint)));
  }

  // ---- the sidebar ----

  sidebar(t) {
    return v_flex().w(SIDEBAR_W).flex_none().h_full().bg(t.chrome).border_r(1).border_color(t.border)
      .child(h_flex().h(40).flex_none().pl(12).pr(6).gap(6).items_center().border_b(1).border_color(t.border)
        .child(svg(ICON("database")).size(14).text_color(t.muted))
        .child(div().flex_1().font_semibold().child("Databases"))
        .child(this.iconButton(t, "db-new", "plus", "New connection", () => this.openForm(null))))
      .when(Boolean(this.loadError), (el) => el.child(div().px(12).py(8).text_size(11.5).text_color(t.ansi1).child(this.loadError)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("db-tree").size_full().overflow_y_scroll().p(6).gap(1).children(this.treeRows(t)))
        .child(Scrollbar.vertical("db-tree").absolute().inset_0()))
      .child(h_flex().h(36).flex_none().px(6).gap(2).items_center().border_t(1).border_color(t.border)
        .child(this.footButton(t, "db-import", "import", "Import", "Import connections from a file", (_e, cx) => this.importFile(cx)))
        .child(this.footButton(t, "db-export", "export", "Export", "Export connections to a file (no passwords)", (_e, cx) => this.exportFile(cx))));
  }

  footButton(t, id, icon, label, tip, action) {
    return h_flex().id(id).h(26).px(8).gap(6).items_center().rounded(5).cursor_pointer().text_size(11.5).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click((e, cx) => { action(e, cx); cx.notify(); })
      .child(svg(ICON(icon)).size(12).text_color(t.muted)).child(label);
  }

  treeRow(t, id, depth, o) {
    const chevron = o.open === undefined ? div().w(12).flex_none() : svg(ICON(o.open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim);
    return h_flex().id(id).h(TREE_H).flex_none().pl(6 + depth * 14).pr(4).gap(6).items_center().rounded(5).cursor_pointer()
      .when(Boolean(o.active), (el) => el.bg(t.selected))
      .hover((s) => s.bg(o.active ? t.selected : t.hover))
      .when(Boolean(o.tip), (el) => el.tooltip(o.tip))
      .on_click((e, cx) => { o.onClick?.(e, cx); cx.notify(); })
      .child(chevron)
      .child(o.engine ? this.badge(o.engine) : o.icon ? svg(ICON(o.icon)).size(13).flex_none().text_color(o.iconColor ?? t.muted) : div())
      .child(div().flex_1().min_w(0).truncate().text_color(o.error ? t.ansi1 : o.dim ? t.dim : t.foreground).when(Boolean(o.strong), (el) => el.font_medium()).child(o.label))
      .when(Boolean(o.color), (el) => el.child(div().size(7).flex_none().rounded(4).bg(COLORS[o.color] ?? o.color)))
      .when(o.sub != null && o.sub !== "", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(o.sub))))
      .when(Boolean(o.actions?.length), (el) => el.children(o.actions));
  }

  treeRows(t) {
    const rows = [];
    let n = 0;
    const id = () => `db-tree-${n++}`;
    if (!this.list.length) {
      rows.push(div().px(8).py(10).text_size(11.5).text_color(t.dim).child("No connections yet. Add one with +, or import a file."));
      return rows;
    }
    for (const c of this.list) {
      const active = c.id === this.activeId;
      rows.push(this.treeRow(t, id(), 0, {
        open: this.open.has(c.id), engine: D.engine(c), label: c.name, color: c.color, strong: active, active: active && !this.picked?.startsWith(c.id + SEP),
        tip: `${D.engine(c).name} · ${c.engine === "elasticsearch" ? D.ENGINES.elasticsearch.url(c) : c.uri || `${c.host || "localhost"}:${c.port || D.engine(c).port}`}`,
        onClick: (_e, cx) => this.clickConn(c, cx),
        actions: active ? [
          this.iconButton(t, `db-edit-${c.id}`, "pencil", "Edit connection", () => this.openForm(c)),
          this.iconButton(t, `db-refresh-${c.id}`, "refresh", "Refresh", (_e, cx) => this.refresh(c, cx)),
        ] : [],
      }));
      if (this.open.has(c.id)) this.kidRows(t, rows, id, c, c.id, 1);
    }
    return rows;
  }

  kidRows(t, rows, id, c, key, depth) {
    const k = this.kids.get(key);
    if (!k || k.loading) {
      rows.push(h_flex().h(TREE_H).flex_none().pl(6 + depth * 14 + 18).gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(svg(ICON("refresh")).size(11).spin(900).text_color(t.dim)).child("Loading…"));
      return;
    }
    if (k.error) {
      rows.push(this.treeRow(t, id(), depth, { icon: "x", iconColor: t.ansi1, label: k.error.split("\n")[0], error: true, tip: `${k.error}\n\nClick to try again`, onClick: (_e, cx) => this.loadKids(key, cx) }));
      return;
    }
    const db = key.split(SEP)[2];
    for (const d of k.dbs ?? []) {
      const dk = `${c.id}${SEP}d${SEP}${d.name}`;
      const active = this.activeId === c.id && this.dbFor(c) === d.name && this.picked !== dk && !this.picked?.startsWith(dk + SEP);
      rows.push(this.treeRow(t, id(), depth, { open: this.open.has(dk), icon: "database", label: d.label ?? d.name, sub: d.sub, dim: d.dim, active: active && this.activeId === c.id,
        onClick: (_e, cx) => this.clickDb(c, d.name, dk, cx) }));
      if (this.open.has(dk)) this.kidRows(t, rows, id, c, dk, depth + 1);
    }
    if (k.items) {
      if (!k.items.length) rows.push(div().h(TREE_H).flex_none().pl(6 + depth * 14 + 18).flex().items_center().text_size(11.5).text_color(t.dim).child("Empty"));
      for (const o of k.items) {
        const ok = `${key}${SEP}o${SEP}${o.name}`;
        const health = o.health === "red" ? t.ansi1 : o.health === "yellow" ? t.ansi3 : null;
        rows.push(this.treeRow(t, id(), depth, {
          icon: o.none ? null : o.kind === "view" ? "eye" : o.kind === "key" ? "key" : o.kind === "collection" ? "folder" : "table",
          iconColor: health ?? (o.kind === "view" ? t.ansi4 : t.muted), label: o.name, sub: o.sub, dim: o.none, active: this.picked === ok,
          onClick: (_e, cx) => this.clickObject(c, db ?? null, o, ok, cx),
        }));
      }
    }
  }

  // ---- the console and its results ----

  empty(t) {
    return v_flex().size_full().items_center().justify_center().gap(14).p(24)
      .child(svg(ICON("database")).size(36).text_color(t.dim))
      .child(div().text_size(15).font_semibold().child("Connect to a database"))
      .child(div().max_w(420).text_center().text_color(t.muted).child("PostgreSQL, MySQL, MongoDB, Redis and Elasticsearch. Passwords are kept in the keychain, never in the connections file."))
      .child(h_flex().gap(8).pt(6)
        .child(this.button(t, "db-empty-new", "New connection", () => this.openForm(null), { primary: true, icon: "plus" }))
        .child(this.button(t, "db-empty-import", "Import…", (_e, cx) => this.importFile(cx), { icon: "import" })));
  }

  workspace(t, c) {
    const ed = this.consoles.get(c.id);
    return v_flex().size_full().min_h(0)
      .child(this.toolbar(t, c))
      .child(div().h(this.editorH).flex_none().min_h(0).bg(t.background).when(Boolean(ed), (el) => el.child(Editor.new(ed).size_full())))
      .child(div().id("db-split").h(6).flex_none().cursor_row_resize().border_t(1).border_color(t.border).bg(t.chrome)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { this.drag = { y: e.position.y, h: this.editorH }; cx.stop_propagation(); }))
      .child(this.results(t));
  }

  toolbar(t, c) {
    const e = D.engine(c), db = this.dbFor(c);
    const mac = app()?.platform === "macos";
    return h_flex().h(42).flex_none().px(12).gap(8).items_center().bg(t.chrome)
      .border_b(2).border_color(c.color ? COLORS[c.color] ?? t.border : t.border)
      .child(this.badge(e))
      .child(div().font_semibold().truncate().child(c.name))
      .when(Boolean(db), (el) => el
        .child(div().text_color(t.dim).child("/"))
        .child(h_flex().h(22).px(8).gap(5).items_center().rounded(11).bg(t.raised).text_size(11.5).text_color(t.muted)
          .child(svg(ICON("database")).size(11).text_color(t.dim)).child(c.engine === "redis" ? `db${db}` : db)))
      .child(div().flex_1())
      .when(Boolean(this.running), (el) => el.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(svg(ICON("refresh")).size(12).spin(900).text_color(t.accent)).child("Running…")))
      .child(this.iconButton(t, "db-tb-edit", "pencil", "Edit connection", () => this.openForm(c)))
      .child(this.button(t, "db-run", "Run", (_e, cx) => this.run(cx), { primary: true, icon: "play", hint: mac ? "⌘↵" : "Ctrl+↵" }));
  }

  results(t) {
    const r = this.result;
    const box = v_flex().flex_1().min_h(0).bg(t.background);
    if (this.error) {
      return box.child(h_flex().h(32).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
          .child(svg(ICON("x")).size(13).text_color(t.ansi1)).child(div().text_color(t.ansi1).font_medium().child("Failed")))
        .child(v_flex().id("db-error").flex_1().min_h(0).overflow_y_scroll().p(14).gap(2).font_family(this.font).text_size(12).text_color(t.ansi1)
          .children(this.error.split("\n").map((l) => div().child(l || " "))));
    }
    if (!r) {
      const mac = app()?.platform === "macos";
      return box.items_center().justify_center().gap(6).text_color(t.dim).text_size(12)
        .child(div().child(this.running ? `Running ${this.running.what.split("\n")[0].slice(0, 80)}…` : `${mac ? "⌘↵" : "Ctrl+Enter"} runs the statement at the cursor, or the selection.`))
        .when(!this.running, (el) => el.child(div().child("Click a table, collection, key or index in the tree to see its rows.")));
    }
    const table = r.kind === "table";
    const view = table ? this.view : "json";
    const tab = (id, label, on) => h_flex().id(id).h(24).px(10).items_center().rounded(5).cursor_pointer().text_size(11.5)
      .bg(on ? t.raised : t.background).text_color(on ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.view = id === "db-tab-json" ? "json" : "table"; cx.notify(); }).child(label);
    const what = r.kind === "table" ? plural(r.rows.length, "row") : r.kind === "message" ? r.text.split("\n")[0] : "Result";
    const head = h_flex().h(34).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
      .when(table, (el) => el.child(h_flex().gap(2).child(tab("db-tab-table", "Table", view === "table")).child(tab("db-tab-json", "JSON", view === "json"))))
      .child(div().text_color(t.ansi2).child("✓"))
      .child(div().font_medium().child(what))
      .when(Boolean(r.more), (el) => el.child(div().text_color(t.ansi3).child(`first ${count(r.rows.length)} of ${count(r.more)}`)))
      .when(Boolean(r.note), (el) => el.child(div().text_color(t.muted).child(r.note)))
      .child(div().text_color(t.dim).child(`${r.ms} ms`))
      .when(r.count > 1, (el) => el.child(div().text_color(t.dim).child(`last of ${r.count}`)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11).child(r.what.split("\n")[0]))
      .when(Boolean(r.query), (el) => el.child(this.iconButton(t, "db-to-console", "arrow-down-left", "Put this query in the console", () => this.toConsole(r.query))))
      .child(this.iconButton(t, "db-copy", "copy", table ? "Copy as JSON" : "Copy", (_e, cx) => cx.write_to_clipboard(this.json)));
    let body;
    if (r.kind === "message" && !table) {
      body = v_flex().flex_1().items_center().justify_center().gap(6).p(18).text_color(t.muted)
        .children(r.text.split("\n").map((l) => div().font_family(this.font).child(l)));
    } else if (view === "json") body = div().flex_1().min_h(0).child(Editor.new(this.jsonState).size_full());
    else body = h_flex().flex_1().min_h(0).child(this.grid(t, r)).when(this.row !== null, (el) => el.child(this.rowPanel(t, r)));
    return box.child(head).child(body);
  }

  grid(t, r) {
    const id = `db-grid-${r.gen}`;
    const total = NUM_W + this.widths.reduce((a, b) => a + b, 0);
    const head = h_flex().h(28).flex_none().bg(t.chrome).border_b(1).border_color(t.border).items_center().text_size(11.5).font_semibold().text_color(t.muted)
      .child(div().w(NUM_W).flex_none())
      .children(r.columns.map((c, i) => div().w(this.widths[i]).flex_none().px(8).truncate().child(String(c))));
    const row = (cells, i) => h_flex().id(`${id}-${i}`).h(ROW_H).items_center().border_b(1).border_color(t.border).cursor_pointer()
      .when(this.row === i, (el) => el.bg(t.selected))
      .hover((s) => s.bg(this.row === i ? t.selected : t.hover))
      .child(div().w(NUM_W).flex_none().px(8).text_size(11).text_color(t.dim).child(String(i + 1)))
      .children(cells.map((v, j) => div().w(this.widths[j] ?? 120).flex_none().px(8).truncate()
        .when(v == null, (el) => el.text_color(t.dim).italic())
        .child(v == null ? "NULL" : oneLine(v))));
    const list = v_virtual_list(id, r.rows.length, ROW_H, (i) => String(i),
      (range) => r.rows.slice(range.start, range.end).map((cells, j) => row(cells, range.start + j)))
      .size_full()
      // Rows are drawn during layout, where per-row handlers throw: one click handler for the list.
      .on_item_click((key, cx) => this.pickRow(Number(key), cx));
    return div().flex_1().min_w(0).h_full().relative().font_family(this.font).text_size(12)
      .child(div().id(`${id}-x`).size_full().overflow_x_scrollbar()
        .child(v_flex().w_full().min_w(total).h_full()
          .child(head)
          .child(div().flex_1().min_h(0).child(r.rows.length ? list : div().p(14).text_color(t.dim).child("No rows")))))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }

  rowPanel(t, r) {
    return v_flex().w(360).flex_none().h_full().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().h(30).flex_none().pl(12).pr(4).gap(6).items_center().border_b(1).border_color(t.border).text_size(11.5).text_color(t.muted)
        .child(div().flex_1().child(`Row ${this.row + 1} of ${count(r.rows.length)}`))
        .child(this.iconButton(t, "db-row-copy", "copy", "Copy row as JSON", (_e, cx) => cx.write_to_clipboard(this.rowState.value())))
        .child(this.iconButton(t, "db-row-close", "x", "Close", () => { this.row = null; })))
      .child(div().flex_1().min_h(0).child(Editor.new(this.rowState).size_full()));
  }

  // ---- the form ----

  formView(t) {
    const f = this.form, e = D.ENGINES[f.engine], fields = FIELDS[f.engine];
    const label = (text, hint) => h_flex().gap(8).items_baseline().pt(12).pb(5)
      .child(div().text_size(11.5).font_medium().text_color(t.muted).child(text))
      .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.dim).child(hint)));
    const input = (k) => Input.new(f.inputs[k]).h(32).px(10).rounded(7).border_1().border_color(f.focus === k ? t.accent : t.input)
      .bg(t.background).text_size(12.5).text_color(t.foreground);
    const chip = (id, text, on, action, color) => h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(7).cursor_pointer().text_size(12)
      .border_1().border_color(on ? t.accent : t.input).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click((ev, cx) => { action(ev, cx); cx.notify(); })
      .when(Boolean(color), (el) => el.child(div().size(9).rounded(5).bg(color)))
      .child(text);
    const toggle = (id, text, on, action) => h_flex().id(id).gap(8).items_center().pt(12).cursor_pointer()
      .on_click((ev, cx) => { action(ev, cx); cx.notify(); })
      .child(h_flex().size(16).rounded(4).border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : t.background).items_center().justify_center()
        .when(on, (el) => el.child(div().text_size(11).text_color(t.accent_foreground).child("✓"))))
      .child(div().text_size(12.5).child(text));

    const body = [];
    body.push(label("Database"), h_flex().gap(6).flex_wrap().children(Object.entries(D.ENGINES).map(([k, x]) =>
      h_flex().id(`db-f-engine-${k}`).h(32).px(10).gap(8).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(f.engine === k ? t.accent : t.input).bg(f.engine === k ? t.selected : t.background)
        .hover((s) => s.bg(f.engine === k ? t.selected : t.hover))
        .on_click((_ev, cx) => { this.setEngine(k); cx.notify(); })
        .child(this.badge(x)).child(div().text_size(12.5).child(x.name)))));
    body.push(label("Name"), input("name"));
    if (fields.includes("uri")) body.push(label("Connection string", "optional · without the password · overrides host and port"), input("uri"));
    if (fields.includes("url")) body.push(label("URL", "http:// or https://, with the port"), input("url"));
    if (fields.includes("host")) {
      body.push(h_flex().gap(10)
        .child(v_flex().flex_1().child(label("Host")).child(input("host")))
        .child(v_flex().w(120).child(label("Port")).child(input("port"))));
    }
    body.push(h_flex().gap(10)
      .child(v_flex().flex_1().child(label(f.engine === "redis" ? "User" : "User", f.engine === "redis" ? "ACL, optional" : f.engine === "elasticsearch" ? "empty: the password is an API key" : null)).child(input("user")))
      .child(v_flex().flex_1().child(label(f.engine === "elasticsearch" ? "Password or API key" : "Password", "kept in the keychain")).child(input("password"))));
    if (f.secret && !f.inputs.password.value()) {
      body.push(toggle("db-f-forget", "Forget the saved password", f.forget, () => { f.forget = !f.forget; }));
    }
    if (fields.includes("database")) {
      body.push(h_flex().gap(10)
        .child(v_flex().flex_1().child(label(f.engine === "redis" ? "Database number" : "Database", f.engine === "mysql" ? "optional" : null)).child(input("database")))
        .when(fields.includes("authSource"), (el) => el.child(v_flex().w(180).child(label("Auth database")).child(input("authSource")))));
    }
    if (fields.includes("ssl")) {
      body.push(label("SSL mode"), h_flex().gap(6).children(SSL.map((m) => chip(`db-f-ssl-${m}`, m, f.ssl === m, () => { f.ssl = m; }))));
    }
    if (fields.includes("tls")) body.push(toggle("db-f-tls", "Use TLS", f.tls, () => { f.tls = !f.tls; }));
    if (fields.includes("insecure")) body.push(toggle("db-f-insecure", "Accept a self-signed certificate", f.insecure, () => { f.insecure = !f.insecure; }));
    body.push(label("Color", "marks the console, e.g. red for production"),
      h_flex().gap(6).child(chip("db-f-color-none", "None", !f.color, () => { f.color = null; }))
        .children(Object.entries(COLORS).map(([k, hex]) => chip(`db-f-color-${k}`, k[0].toUpperCase() + k.slice(1), f.color === k, () => { f.color = k; }, hex))));

    const test = f.testing
      ? h_flex().gap(6).items_center().text_color(t.muted).child(svg(ICON("refresh")).size(12).spin(900).text_color(t.accent)).child("Connecting…")
      : f.test ? div().flex_1().min_w(0).text_size(12).text_color(f.test.ok ? t.ansi2 : t.ansi1).child(`${f.test.ok ? "✓ " : ""}${f.test.text.split("\n").slice(0, 3).join(" ")}`) : div();
    return v_flex().size_full().min_h(0)
      .child(h_flex().h(42).flex_none().px(16).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(this.badge(e)).child(div().flex_1().font_semibold().child(f.id ? "Edit connection" : "New connection"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("db-form").size_full().overflow_y_scroll().px(20).pb(20)
          .child(v_flex().max_w(640).w_full().children(body)))
        .child(Scrollbar.vertical("db-form").absolute().inset_0()))
      .child(h_flex().min_h(56).flex_none().px(16).py(10).gap(8).items_center().border_t(1).border_color(t.border).bg(t.chrome)
        .child(this.button(t, "db-f-test", "Test connection", (_e, cx) => this.testForm(cx), { disabled: f.testing }))
        .child(div().flex_1().min_w(0).child(test))
        .when(Boolean(f.id), (el) => el.child(this.button(t, "db-f-delete", f.confirmDelete ? "Click again to delete" : "Delete", (_e, cx) => this.deleteForm(cx), { danger: f.confirmDelete })))
        .child(this.button(t, "db-f-cancel", "Cancel", () => this.closeForm()))
        .child(this.button(t, "db-f-save", f.saving ? "Saving…" : "Save", (_e, cx) => this.saveForm(cx), { primary: true, disabled: f.saving })));
  }
}
