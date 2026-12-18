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
// Script files live in ~/.herdr-db/scripts/<connection name>/ (scripts.js): the tree lists
// them under Scripts, and each opens in a tab beside the console. Cmd+S saves.
//
// Typing offers completions (complete.js): the engine's words, and the tables, columns,
// collections, keys, indices and fields the database has; Ctrl+Space asks for them. The robot
// in the toolbar copies a prompt for an AI agent (agent.js), and Elasticsearch consoles have
// snippets to start from (snippets.js).
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { theme, settings, nextCommand, notify, checking, shared, setShared, pickFiles, pickFolder, readTextFile, keys, panes, watchFolder, run as runCommand, window as app } from "herdr";
import * as D from "./drivers.js";
import * as S from "./secrets.js";
import * as Store from "./store.js";
import * as Sc from "./scripts.js";
import * as P from "./parse.js";
import * as E from "./erd.js";
import * as C from "./complete.js";
import * as A from "./agent.js";
import * as Sn from "./snippets.js";
import { mkdir, writeFile, unlink } from "fs/promises";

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
const ERD_MOST = 150;               // tables an ERD draws at most: filter for the rest
const TREE_MOST = 200;              // children a tree node draws before "Show more"
const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5];
const FILTER_FROM = 12;             // children a tree node has before it gets a filter of its own
const COMPLETING = "HerdrDbCompleting"; // the key context of an editor showing completions
const POP_ROWS = 8, POP_W = 400, POP_ROW_H = 24;
// How completions mark each kind of word: a letter and a theme color.
const KINDS = { keyword: ["K", "ansi5"], function: ["F", "ansi3"], table: ["T", "ansi4"], view: ["V", "ansi4"], column: ["C", "ansi2"],
  schema: ["S", "ansi6"], collection: ["C", "ansi4"], method: ["M", "ansi3"], operator: ["$", "ansi5"], command: ["›", "ansi5"],
  key: ["K", "ansi3"], index: ["I", "ansi4"], endpoint: ["/", "ansi6"], field: ["F", "ansi2"], value: ["V", "ansi3"] };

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
    this.tabs = new Map();        // connection id -> { list: [script tab], active: path | null }
    this.savedTabs = saved.tabs ?? {};
    this.naming = null;           // the new-script name field: { conn, from, input, error }
    this.dbMenu = null;           // the connection whose database list shows under the toolbar
    this.erd = null;              // the ERD on show: { conn, db, model, shown, boxes, selected, zoom, … }
    this.erdDrag = null;          // a table box being dragged
    this.caps = new Map();        // tree node -> how many children it draws
    this.nodeFilters = new Map(); // tree node -> a filter of its own: { input, text }
    this.complete = null;         // the completions on show: { ed, conn, start, prefix, items, index, col, digits, force }
    this.seen = new WeakMap();    // editor -> its text when last seen, to tell typing from other changes
    this.meta = new Map();        // what completion knows: a database's tables, an index's fields
    this.snippetMenu = null;      // the connection whose snippets show
    this.snippetIndex = {};       // connection id -> the index its snippets are for
    this.agentCopied = null;      // the toolbar's robot shows a check for a moment
    this.filter = "";
    this.filterInput = InputState.new({ placeholder: "Filter tables, keys, scripts…" });
    this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value().trim().toLowerCase(); this.caps.clear(); cx.notify(); });
    this.erdFilterInput = InputState.new({ placeholder: "Filter tables…" });
    this.erdFilterInput.on("change", (_e, cx) => {
      const erd = this.erd;
      if (!erd?.model) return;
      erd.filter = this.erdFilterInput.value().trim().toLowerCase();
      this.layoutErd(erd);
      cx.notify();
      // The lines follow once typing pauses.
      const mark = this.erdTyping = {};
      cx.timer.after(250, (cx) => { if (this.erdTyping === mark) this.redrawErd(cx); });
    });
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
    this.watchScripts(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.command(String(c).replace(`${MOD}.`, ""), cx);
        cx.notify();
      }
    });
  }

  async close() {
    this.closed = true;
    this.watching?.cancel();
  }

  // Cmd+Enter (run), Cmd+S (save the script) and Cmd+W (close the script) inside the editor:
  // it keeps its keys to itself, so the bindings have to sit at its depth (the context
  // `mod == herdr-db > Input`). The completion keys only hold while the list shows: the editor
  // sits in COMPLETING then. Herdr drops script bindings when keys.json changes; render() binds
  // them again then (see watchKeys).
  bindKeys(cx) {
    this.keysSeen = JSON.stringify(keys() ?? []);
    const mod = app()?.platform === "macos" ? "cmd" : "ctrl";
    const list = [];
    for (const [key, action] of [["enter", "run"], ["s", "save"], ["w", "close-tab"]]) {
      for (const context of [`mod == ${MOD} > Input`, `mod == ${MOD}`]) list.push({ keystroke: `${mod}-${key}`, action: `${MOD}.${action}`, context });
    }
    for (const [key, action] of [["up", "complete-up"], ["down", "complete-down"], ["tab", "complete-accept"], ["enter", "complete-accept"], ["escape", "complete-close"]]) {
      list.push({ keystroke: key, action: `${MOD}.${action}`, context: `${COMPLETING} > Input` });
    }
    list.push({ keystroke: "ctrl-space", action: `${MOD}.complete`, context: `mod == ${MOD} > Input` });
    try { cx.bind_keys(list); } catch (e) { console.log(`${MOD}: keys were not bound: ${e}`); }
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
    else if (name === "focus") (this.form ? null : this.editorOf(this.conn()))?.focus();
    else if (name === "save") this.saveActive(cx);
    else if (name === "close-tab") this.closeActive(cx);
    else if (name === "new-script" && this.conn()) this.startNaming(this.conn(), "new");
    else if (name === "erd" && this.conn()) this.openErd(this.conn(), cx);
    else if (name === "complete" && this.conn()) { const ed = this.editorOf(this.conn()); if (ed) this.suggest(ed, this.activeId, cx, true); }
    else if (name === "complete-up") this.moveComplete(-1);
    else if (name === "complete-down") this.moveComplete(1);
    else if (name === "complete-accept") this.acceptComplete(null, cx);
    else if (name === "complete-close") this.complete = null;
    else if (name === "agent" && this.conn()) this.copyForAgent(this.conn(), cx);
    else if (name === "snippets" && this.conn()) this.toggleSnippets(this.conn(), cx);
  }

  // ---- connections ----

  conn() { return this.list.find((c) => c.id === this.activeId) ?? null; }
  byId(id) { return this.list.find((c) => c.id === id) ?? null; }
  dbFor(c) {
    if (c.engine === "elasticsearch") return null;
    return this.dbOf[c.id] ?? c.database ?? D.engine(c).database ?? null;
  }

  saveUi() {
    const tabs = { ...this.savedTabs };
    for (const [id, t] of this.tabs) tabs[id] = { open: t.list.map((x) => x.path), active: t.active };
    for (const id of Object.keys(tabs)) if (this.list.length && !this.byId(id)) delete tabs[id];
    this.savedTabs = tabs;
    ui.set("ui", { active: this.activeId, dbOf: this.dbOf, open: [...this.open], editorH: this.editorH, tabs });
  }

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
    state.on("change", (_e, cx) => { this.persistSoon(cx); this.typed(state, c.id, cx); });
    state.on("blur", (_e, cx) => this.blurred(state, cx));
    this.seen.set(state, state.value());
    this.consoles.set(c.id, state);
  }

  dropConsole(id) {
    this.consoles.get(id)?.release();
    this.consoles.delete(id);
  }

  // Writes the consoles' text and the unsaved scripts' drafts a moment after the last key.
  persistSoon(cx) {
    if (this.persisting) return;
    this.persisting = true;
    cx.timer.after(700, () => {
      this.persisting = false;
      for (const [id, s] of this.consoles) ui.set(`console:${id}`, s.value());
      for (const t of this.tabs.values()) for (const tab of t.list) ui.set(`draft:${tab.path}`, tab.dirty ? tab.state.value() : null);
    });
  }

  // ---- scripts ----

  // The editor Run and Cmd+S act on: the open script, else the console.
  editorOf(c) {
    if (!c) return null;
    const t = this.tabs.get(c.id);
    return t?.list.find((x) => x.path === t.active)?.state ?? this.consoles.get(c.id) ?? null;
  }

  activeTab(c) {
    const t = c && this.tabs.get(c.id);
    return t?.list.find((x) => x.path === t.active) ?? null;
  }

  // The connection's script tabs, reopened as they were the last time.
  ensureTabs(c, cx) {
    if (!c || this.tabs.has(c.id)) return;
    const t = { list: [], active: null };
    this.tabs.set(c.id, t);
    const want = this.savedTabs[c.id];
    if (!want?.open?.length) return;
    cx.spawn(async (cx) => {
      for (const path of want.open) {
        try { this.addTab(c, t, path, await Sc.read(path)); } catch { ui.set(`draft:${path}`, null); }
      }
      if (t.list.some((x) => x.path === want.active)) t.active = want.active;
      cx.notify();
    });
  }

  addTab(c, t, path, disk) {
    const existing = t.list.find((x) => x.path === path);
    if (existing) return existing;
    const e = D.engine(c);
    const draft = ui.get(`draft:${path}`);
    const value = typeof draft === "string" ? draft : disk;
    const state = EditorState.new({ language: e.language === "text" ? undefined : e.language, value, font_family: this.font, font_size: 13, syntax: syntax(theme()) });
    const tab = { path, name: path.split("/").pop(), state, saved: disk, dirty: value !== disk, error: null, conflict: false, disk: null, closing: false };
    state.on("change", (_e, cx) => {
      const dirty = state.value() !== tab.saved;
      if (dirty !== tab.dirty || tab.closing) { tab.dirty = dirty; tab.closing = false; cx.notify(); }
      this.persistSoon(cx);
      this.typed(state, c.id, cx);
    });
    state.on("blur", (_e, cx) => this.blurred(state, cx));
    this.seen.set(state, value);
    t.list.push(tab);
    return tab;
  }

  openScript(c, path, cx) {
    this.select(c);
    this.ensureTabs(c, cx);
    const t = this.tabs.get(c.id);
    if (t.list.some((x) => x.path === path)) { t.active = path; this.saveUi(); this.editorOf(c)?.focus(); return; }
    cx.spawn(async (cx) => {
      try {
        const tab = this.addTab(c, t, path, await Sc.read(path));
        t.active = tab.path;
        this.saveUi();
        tab.state.focus();
      } catch (e) { notify({ title: "Can't open the script", body: message(e), level: "error" }); }
      cx.notify();
    });
  }

  saveActive(cx) {
    const c = this.conn();
    if (!c || this.form) return;
    const tab = this.activeTab(c);
    if (!tab) { this.startNaming(c, "console"); return; }
    const text = tab.state.value();
    cx.spawn(async (cx) => {
      try {
        // After a conflict, a second Save overwrites what is on disk now.
        await Sc.save(tab.path, text, tab.conflict ? tab.disk : tab.saved);
        tab.saved = text;
        tab.dirty = tab.state.value() !== text;
        tab.conflict = false;
        tab.error = null;
        ui.set(`draft:${tab.path}`, null);
        this.loadKids(`${c.id}${SEP}s`, cx, true);
      } catch (e) {
        const disk = await readTextFile(tab.path).catch(() => null);
        if (disk !== tab.saved) {
          tab.conflict = true;
          tab.disk = disk;
          tab.error = disk == null ? "The file was deleted on disk. Save again to write it back." : "The file changed on disk since it was opened. Save again to overwrite it.";
        } else tab.error = `Not saved: ${message(e)}`;
      }
      cx.notify();
    });
  }

  // Cmd+W closes the open script. On the console it closes the Herdr tab this pane is in, as
  // Cmd+W would anywhere else: named by id, and only while this pane has the keyboard, so a
  // copy that isn't shown never closes another tab.
  closeActive(cx) {
    const c = this.conn();
    const tab = this.activeTab(c);
    if (tab) { this.closeTab(c, tab, cx); return; }
    if (this.form || this.naming) return;
    const me = panes().find((p) => p.mod === MOD && p.focused);
    if (me) runCommand("tab.close", { id: me.tab });
  }

  // Closing a script with unsaved changes asks once: the second close drops them.
  closeTab(c, tab, cx) {
    const t = this.tabs.get(c.id);
    if (tab.dirty && !tab.closing) {
      tab.closing = true;
      tab.error = "Unsaved changes. Close it again to discard them, or Save first.";
      t.active = tab.path;
      cx.notify();
      return;
    }
    const at = t.list.indexOf(tab);
    t.list.splice(at, 1);
    tab.state.release();
    ui.set(`draft:${tab.path}`, null);
    if (t.active === tab.path) t.active = t.list[Math.min(at, t.list.length - 1)]?.path ?? null;
    this.saveUi();
    cx.notify();
  }

  // The name field for a new script: empty ("new"), or holding the console's text ("console").
  startNaming(c, from) {
    this.cancelNaming();
    const input = InputState.new({ placeholder: `name.${Sc.EXT[c.engine] ?? "txt"}` });
    input.on("submit", (_e, cx) => this.finishNaming(cx));
    this.naming = { conn: c.id, from, input, error: null };
    input.focus();
  }

  cancelNaming() {
    this.naming?.input.release();
    this.naming = null;
  }

  finishNaming(cx) {
    const n = this.naming, c = n && this.byId(n.conn);
    if (!c || n.busy) return;
    let name;
    try { name = Sc.fileName(c, n.input.value()); } catch (e) { n.error = message(e); cx.notify(); return; }
    const text = n.from === "console" ? this.consoles.get(c.id)?.value() ?? "" : "";
    n.busy = true;
    cx.spawn(async (cx) => {
      try {
        const path = await Sc.create(c, name, text);
        this.cancelNaming();
        this.ensureTabs(c, cx);
        const t = this.tabs.get(c.id);
        const tab = this.addTab(c, t, path, text);
        t.active = tab.path;
        this.open.add(`${c.id}${SEP}s`);
        this.loadKids(`${c.id}${SEP}s`, cx, true);
        this.saveUi();
        tab.state.focus();
      } catch (e) { n.busy = false; n.error = message(e); }
      cx.notify();
    });
  }

  // The scripts folder changed (here or elsewhere): list it again, and refresh open scripts
  // that have no unsaved changes.
  watchScripts(cx) {
    cx.spawn(async (cx) => {
      await Sc.ensureRoot().catch(() => {});
      while (!this.closed) {
        let changed;
        try {
          this.watching = watchFolder(Sc.root());
          changed = await this.watching;
        } catch { await cx.sleep(10000); continue; }
        if (this.closed) return;
        if (!changed?.length) continue;
        await cx.sleep(200);
        for (const key of this.kids.keys()) if (key.endsWith(`${SEP}s`)) this.loadKids(key, cx, true);
        for (const t of this.tabs.values()) {
          for (const tab of t.list) {
            if (tab.dirty) continue;
            const disk = await readTextFile(tab.path).catch(() => null);
            if (disk != null && disk !== tab.saved) { tab.saved = disk; tab.state.set_value(disk); tab.dirty = false; }
          }
        }
        cx.notify();
      }
    });
  }

  // ---- completion ----

  // An edit in an editor: one character typed opens or narrows the list, a backspace narrows
  // it, anything else (a paste, an undo, a change made by code) closes it.
  typed(state, id, cx) {
    const before = this.seen.get(state);
    const text = state.value();
    this.seen.set(state, text);
    const open = this.complete?.ed === state;
    if (before == null) return;
    const grew = text.length - before.length;
    const at = state.selected_range().start;
    if (grew === 1 && /[\w$./"@-]/.test(text[at - 1] ?? "")) this.suggest(state, id, cx, false);
    else if (grew === -1 && open) this.suggest(state, id, cx, this.complete.force);
    else if (open) { this.complete = null; cx.notify(); }
  }

  blurred(state, cx) {
    const mark = this.complete;
    if (mark?.ed !== state) return;
    // A press on the list blurs the editor first: that press still picks.
    cx.timer.after(200, (cx) => { if (this.complete === mark) { this.complete = null; cx.notify(); } });
  }

  // The list for the word at the cursor, or none. `force` (Ctrl+Space) shows it where typing
  // wouldn't: on no word yet, or where an alias goes.
  suggest(state, id, cx, force) {
    const c = this.byId(id);
    if (!c || this.form || this.activeId !== id || this.editorOf(c) !== state) return;
    const text = state.value(), r = state.selected_range();
    let got = null;
    if (r.end === r.start) {
      try { got = C.complete({ engine: c.engine, text, cursor: r.start, force, data: this.completionData(c, cx) }); } catch (e) { console.log(`${MOD}: completion: ${e}`); }
    }
    const index = got?.want?.fields;
    if (index && !this.meta.has(`${c.id}${SEP}f${SEP}${index}`)) cx.spawn(async (cx) => { await this.fieldsOf(c, index); this.resuggest(c.id, cx); });
    if (!got?.items.length) { if (this.complete) { this.complete = null; cx.notify(); } return; }
    // The picked item stays picked while the list narrows.
    const was = this.complete?.ed === state ? this.complete.items[this.complete.index]?.insert : null;
    this.complete = { ed: state, conn: id, ...got, force, index: Math.max(0, got.items.findIndex((x) => x.insert === was)),
      col: got.start - text.lastIndexOf("\n", got.start - 1) - 1, digits: String(text.split("\n").length).length };
    cx.notify();
  }

  // Something completion waited for came in: the list again, if it still shows.
  resuggest(id, cx) {
    const p = this.complete;
    if (p?.conn === id) this.suggest(p.ed, id, cx, p.force);
    else cx.notify();
  }

  moveComplete(by) {
    const p = this.complete;
    if (p) p.index = (p.index + by + p.items.length) % p.items.length;
  }

  // The picked item in place of the word typed so far.
  acceptComplete(i, cx) {
    const p = this.complete;
    this.complete = null;
    const item = p?.items[i ?? p.index];
    if (!item) return;
    const ed = p.ed, text = ed.value(), r = ed.selected_range();
    // Only while the cursor is still at the end of that word.
    if (r.end !== r.start || r.start < p.start || /\s/.test(text.slice(p.start, r.start))) return;
    ed.set_selected_range({ start: p.start, end: r.start });
    ed.replace(item.insert);
    if (item.caret) { const at = p.start + item.insert.length + item.caret; ed.set_selected_range({ start: at, end: at }); }
    this.seen.set(ed, ed.value());
    ed.focus();
    cx.notify();
  }

  // What the database has, as far as it is known; asked for the first time it's wanted.
  completionData(c, cx) {
    const db = this.dbFor(c);
    const items = (key) => {
      const k = this.kids.get(key);
      if (!k) { this.loadKids(key, cx, true); return []; }
      return ((k.loading ? k.was?.items : k.items) ?? []).filter((o) => !o.none);
    };
    const dbKey = `${c.id}${SEP}d${SEP}${db}`;
    if (c.engine === "mongodb") return { collections: items(dbKey).map((o) => o.name) };
    if (c.engine === "redis") return { keys: items(dbKey).filter((o) => o.key).map((o) => o.name) };
    if (c.engine === "elasticsearch") return { indices: items(c.id).map((o) => o.name), fields: (index) => this.meta.get(`${c.id}${SEP}f${SEP}${index}`)?.fields ?? null };
    const m = this.schemaFor(c, db, cx);
    if (m?.tables) return m;
    // Until the columns come in: the tables the tree has, by name.
    return { tables: db ? items(dbKey).map((o) => this.treeTable(c, o)) : [] };
  }

  // A table as the tree lists it (PostgreSQL: schema.name outside public), for completion.
  treeTable(c, o) {
    const dot = c.engine === "postgres" ? o.name.indexOf(".") : -1;
    const schema = dot > 0 ? o.name.slice(0, dot) : c.engine === "postgres" ? "public" : null;
    const name = dot > 0 ? o.name.slice(dot + 1) : o.name;
    return { key: E.id(schema, name), schema, name, kind: o.kind === "view" ? "view" : "table", columns: [] };
  }

  // A database's tables and their columns, read once (the ERD's query), with the tree's views.
  schemaFor(c, db, cx) {
    const e = D.engine(c);
    if (!e.schema || !db) return null;
    const key = `${c.id}${SEP}m${SEP}${db}`;
    if (this.meta.has(key)) return this.meta.get(key);
    const mark = { loading: true };
    this.meta.set(key, mark);
    cx.spawn(async (cx) => {
      let next;
      try {
        const s = await e.schema(c, db);
        const tables = E.model(s.columns, []).tables;
        const known = new Set(tables.map((t) => t.key));
        for (const o of this.kids.get(`${c.id}${SEP}d${SEP}${db}`)?.items ?? []) {
          const t = this.treeTable(c, o);
          if (t.kind === "view" && !known.has(t.key)) tables.push(t);
        }
        next = { tables, schemas: [...new Set(tables.map((t) => t.schema).filter(Boolean))].sort() };
      } catch (err) { next = { error: message(err) }; }
      if (this.meta.get(key) !== mark) return;
      this.meta.set(key, next);
      this.resuggest(c.id, cx);
    });
    return mark;
  }

  // An index's fields and their types, read once (its mapping).
  fieldsOf(c, index) {
    const key = `${c.id}${SEP}f${SEP}${index}`;
    let m = this.meta.get(key);
    if (!m) {
      m = { fields: null };
      m.pending = D.engine(c).fields(c, index).catch(() => []).then((f) => { m.fields = f; return f; });
      this.meta.set(key, m);
    }
    return m.pending;
  }

  // ---- snippets and the agent prompt ----

  // A prompt for an AI agent: how to reach this connection from a shell (the password read from
  // the keychain inside the command), read-only rules, and a cost check before every query.
  copyForAgent(c, cx) {
    const platform = app()?.platform ?? "macos";
    const text = A.prompt({
      conn: c, db: this.dbFor(c), platform,
      secret: A.secretCommand(c, { platform, service: S.SERVICE, secrets: S.folder() }),
      url: c.engine === "elasticsearch" ? D.ENGINES.elasticsearch.url(c) : c.engine === "mongodb" ? D.mongoUri(c) : undefined,
      scripts: Sc.folder(c).replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, "~"),
    });
    cx.write_to_clipboard(text);
    const mark = this.agentCopied = { conn: c.id };
    cx.timer.after(1800, (cx) => { if (this.agentCopied === mark) { this.agentCopied = null; cx.notify(); } });
    notify({ title: "Prompt copied for an agent", body: `${c.name}: read only, cost explained before every query. Paste it into your agent and write the task at the end.`, level: "success" });
  }

  toggleSnippets(c, cx) {
    // The press on the toolbar button closed it already (a press outside the panel).
    if (Date.now() - (this.snippetClosed ?? 0) < 300) return;
    this.snippetMenu = this.snippetMenu === c.id ? null : c.id;
    if (!this.snippetMenu) return;
    if (!this.kids.has(c.id)) this.loadKids(c.id, cx, true);
    const index = this.snippetIndexOf(c);
    if (index) cx.spawn(async (cx) => { await this.fieldsOf(c, index); cx.notify(); });
  }

  // The indices snippets can be for, and the one they are for: picked in the panel, else the
  // one last opened in the tree, else the first.
  snippetIndices(c) {
    const k = this.kids.get(c.id);
    return ((k?.loading ? k.was?.items : k?.items) ?? []).filter((o) => !o.none).map((o) => o.name);
  }

  snippetIndexOf(c) {
    const names = this.snippetIndices(c);
    const opened = this.picked?.startsWith(`${c.id}${SEP}o${SEP}`) ? this.picked.split(SEP).pop() : null;
    return [this.snippetIndex[c.id], opened].find((n) => n && (!names.length || names.includes(n))) ?? names[0] ?? null;
  }

  pickSnippetIndex(c, name, cx) {
    this.snippetIndex[c.id] = name;
    cx.spawn(async (cx) => { await this.fieldsOf(c, name); cx.notify(); });
  }

  // The snippet, filled for the index, at the end of the editor with the cursor on its request.
  insertSnippet(c, snippet, cx) {
    const index = this.snippetIndexOf(c);
    this.snippetMenu = null;
    cx.spawn(async (cx) => {
      const fields = index ? await this.fieldsOf(c, index) : null;
      const ed = this.editorOf(c);
      if (!ed) return;
      const body = Sn.fill(snippet.text, { index, fields });
      const text = ed.value();
      const empty = !text.trim();
      const lead = empty ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
      const pos = empty ? 0 : text.length;
      ed.set_selected_range({ start: pos, end: text.length });
      ed.replace(lead + body);
      const at = pos + lead.length + Math.max(0, body.search(/^(GET|POST|PUT|DELETE|HEAD|PATCH)\b/m));
      ed.set_selected_range({ start: at, end: at });
      this.seen.set(ed, ed.value());
      ed.focus();
      cx.notify();
    });
  }

  // ---- the ERD ----

  // The database's tables and foreign keys, in place of the console until it is closed.
  openErd(c, cx) {
    const e = D.engine(c);
    if (!e.schema) {
      notify({ title: `No ERD for ${e.name}`, body: "An ERD draws foreign keys: PostgreSQL and MySQL have them.", level: "info" });
      return;
    }
    const db = this.dbFor(c);
    this.select(c);
    if (!db) {
      this.dbMenu = c.id;
      if (!this.kids.has(c.id)) this.loadKids(c.id, cx);
      notify({ title: "Choose a database first", body: "The ERD shows one database: pick it under the toolbar.", level: "info" });
      return;
    }
    this.closeErd();
    this.erdFilterInput.set_value("");
    const erd = this.erd = { conn: c.id, db, filter: "", loading: true, error: null, zoom: ui.get("erdZoom") ?? 1, selected: null, schema: null, file: null, asset: null };
    cx.spawn(async (cx) => {
      try {
        const s = await e.schema(c, db);
        if (this.erd !== erd) return;
        erd.model = E.model(s.columns, s.keys);
        erd.truncated = s.truncated;
        erd.schemas = [...new Set(erd.model.tables.map((t) => t.schema).filter(Boolean))].sort();
        erd.schema = erd.schemas.includes("public") ? "public" : null;
        this.layoutErd(erd);
        await this.drawErd(erd);
      } catch (err) { erd.error = message(err); }
      erd.loading = false;
      cx.notify();
    });
  }

  closeErd() {
    if (this.erd?.file) unlink(this.erd.file).catch(() => {});
    this.erd = null;
    this.erdDrag = null;
  }

  erdKey(erd) { return `erd:${erd.conn}:${erd.db}:${erd.schema ?? "*"}${erd.filter ? `:${erd.filter}` : ""}`; }

  // The tables on show (one schema, or all), and where their boxes go: where they were dragged
  // to before, else laid out. `fresh` forgets the dragged places.
  layoutErd(erd, fresh = false) {
    const all = erd.model.tables;
    const base = erd.schema ? all.filter((t) => t.schema === erd.schema) : all;
    let list = base;
    // A filter keeps the tables it matches and the ones they are related to.
    if (erd.filter) {
      const hit = new Set(base.filter((t) => t.key.toLowerCase().includes(erd.filter)).map((t) => t.key));
      const keep = new Set(hit);
      for (const t of base) {
        if (!hit.has(t.key)) continue;
        for (const f of t.fks) keep.add(f.to);
        for (const f of t.refs) keep.add(f.from);
      }
      list = base.filter((t) => keep.has(t.key));
    }
    erd.shown = list.slice(0, ERD_MOST);
    erd.hidden = list.length - erd.shown.length;
    if (fresh) ui.set(this.erdKey(erd), null);
    erd.boxes = E.layout(erd.shown, ui.get(this.erdKey(erd)) ?? {});
    erd.size = E.bounds(erd.boxes);
  }

  // The lines, as a new SVG file each time: the image cache keys on the path.
  async drawErd(erd) {
    const t = theme();
    const dir = `${S.home()}/erd`;
    await mkdir(dir, { recursive: true });
    const name = `${erd.conn}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.svg`;
    await writeFile(`${dir}/${name}`, E.svg(erd.shown, erd.boxes, { selected: erd.selected, line: t.dim, hot: t.accent }));
    const old = erd.file;
    erd.file = `${dir}/${name}`;
    erd.asset = `data/herdr-db/erd/${name}`;
    if (old) unlink(old).catch(() => {});
  }

  redrawErd(cx) {
    const erd = this.erd;
    if (!erd?.model) return;
    cx.spawn(async (cx) => { await this.drawErd(erd).catch(() => {}); cx.notify(); });
  }

  setErdSchema(schema, cx) {
    const erd = this.erd;
    erd.schema = schema;
    erd.selected = null;
    this.layoutErd(erd);
    this.redrawErd(cx);
  }

  zoomErd(by) {
    const erd = this.erd, at = ZOOMS.findIndex((z) => z >= erd.zoom - 0.001);
    erd.zoom = by === 0 ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (at < 0 ? 3 : at) + by))];
    ui.set("erdZoom", erd.zoom);
  }

  pickErd(key, cx) {
    this.erd.selected = this.erd.selected === key ? null : key;
    this.redrawErd(cx);
  }

  // Dragging a box by its header: it follows the pointer; the lines catch up on release.
  moveErdBox(e, cx) {
    const d = this.erdDrag, erd = this.erd, b = erd?.boxes?.get(d.key);
    if (!b || e.pressed_button !== "left") { this.dropErdBox(cx); return; }
    const k = (settings().zoom || 1) * erd.zoom;
    const dx = (e.position.x - d.x) / k, dy = (e.position.y - d.y) / k;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    b.x = Math.max(0, Math.round(d.bx + dx));
    b.y = Math.max(0, Math.round(d.by + dy));
    cx.notify();
  }

  // A drop keeps every box where it is now; a press that didn't move picks the table.
  dropErdBox(cx) {
    const d = this.erdDrag, erd = this.erd;
    this.erdDrag = null;
    if (!d || !erd?.boxes) return;
    if (!d.moved) { this.pickErd(d.key, cx); return; }
    ui.set(this.erdKey(erd), Object.fromEntries([...erd.boxes].map(([k, b]) => [k, [b.x, b.y]])));
    erd.size = E.bounds(erd.boxes);
    this.redrawErd(cx);
  }

  // ---- the tree ----

  // Loads a tree node's children: a connection's databases (or indices), a database's objects,
  // or (key ending in "s") the connection's scripts. `quiet` keeps what shows while it loads.
  loadKids(key, cx, quiet = false) {
    const [id, kind, db] = key.split(SEP);
    const c = this.byId(id);
    if (!c) return;
    const e = D.engine(c);
    const before = this.kids.get(key);
    const mark = { loading: true, was: quiet && !before?.loading ? before : before?.was };
    this.kids.set(key, mark);
    cx.spawn(async (cx) => {
      let state;
      try {
        if (kind === "s") state = { files: await Sc.list(c) };
        else if (db !== undefined) state = { items: await e.objects(c, db) };
        else {
          const dbs = await e.databases(c);
          state = dbs ? { dbs } : { items: await e.objects(c, null) };
        }
      } catch (err) { state = { error: message(err) }; }
      if (this.kids.get(key) === mark) { this.kids.set(key, state); this.ensureNodeFilter(key, state); cx.notify(); }
    });
  }

  // A node with many children gets a filter of its own, first among them.
  ensureNodeFilter(key, state) {
    const n = (state.items ?? state.dbs ?? []).filter((o) => !o.none).length;
    if (n < FILTER_FROM || this.nodeFilters.has(key)) return;
    const c = this.byId(key.split(SEP)[0]);
    const noun = state.dbs ? "databases" : { mongodb: "collections", redis: "keys", elasticsearch: "indices" }[c?.engine] ?? "tables";
    const input = InputState.new({ placeholder: `Filter ${count(n)} ${noun}…` });
    const nf = { input, text: "" };
    input.on("change", (_e, cx) => { nf.text = input.value().trim().toLowerCase(); this.caps.delete(key); cx.notify(); });
    this.nodeFilters.set(key, nf);
  }

  refresh(c, cx) {
    for (const key of [...this.kids.keys()]) if (key.split(SEP)[0] === c.id) this.kids.delete(key);
    for (const key of [...this.meta.keys()]) if (key.split(SEP)[0] === c.id) this.meta.delete(key);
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
    const ed = this.editorOf(c);
    if (!ed || this.form) return;
    this.complete = null;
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
      const e = D.engine(c);
      try {
        for (const q of items) {
          // Every run is a new client, so a USE would end with it: the console keeps the
          // database instead, once a quick query there has shown that it exists.
          const target = typeof q === "string" ? e.use?.(P.bare(q)) : null;
          if (target == null) { res = await e.run(c, db, q); continue; }
          await e.run(c, target, e.split(e.hello, null)[0]);
          db = target;
          this.dbOf[c.id] = target;
          this.saveUi();
          res = { kind: "message", text: `The console now runs in ${c.engine === "redis" ? `db${target}` : target}` };
        }
      } catch (e) { err = message(e); }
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

  // Copies the whole result, every row it holds (the JSON view shows the first 2,000), as CSV
  // or JSON: documents keep their types, SQL rows become objects keyed by column.
  copyResult(format, cx) {
    const r = this.result;
    if (!r) return;
    let text;
    if (r.kind !== "table") text = this.json;
    else if (format === "csv") text = P.toCsv(r.columns, r.rows);
    else text = JSON.stringify(r.docs ?? P.toObjects(r.columns, r.rows), null, 2);
    this.copiedNow(`result-${format}`, text, cx);
  }

  copyRow(format, cx) {
    const r = this.result;
    if (!r?.rows?.[this.row]) return;
    const text = format === "csv" ? P.toCsv(r.columns, [r.rows[this.row]]) : this.rowState.value();
    this.copiedNow(`row-${format}`, text, cx);
  }

  // Puts the text on the clipboard; the button says "Copied" for a moment.
  copiedNow(key, text, cx) {
    cx.write_to_clipboard(text);
    const mark = this.copied = { key, gen: this.result?.gen, row: this.row };
    cx.timer.after(1600, (cx) => { if (this.copied === mark) { this.copied = null; cx.notify(); } });
  }

  copyButton(t, id, key, label, tip, action) {
    const done = this.copied?.key === key && this.copied.gen === this.result?.gen && (!key.startsWith("row") || this.copied.row === this.row);
    return h_flex().id(id).h(24).px(8).gap(5).flex_none().items_center().rounded(5).cursor_pointer().text_size(11.5)
      .text_color(done ? t.ansi2 : t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((e, cx) => { action(e, cx); cx.notify(); })
      .child(svg(ICON(done ? "check" : "copy")).size(12).text_color(done ? t.ansi2 : t.muted))
      .child(done ? "Copied" : label);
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
    const t = this.tabs.get(c.id);
    if (t) t.active = null;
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
        // A rename takes the scripts folder along, and the open scripts with it.
        if (old && (await Sc.move(old, c).catch(() => false))) {
          const from = `${Sc.folder(old)}/`, to = `${Sc.folder(c)}/`;
          const moved = (p) => (p?.startsWith(from) ? to + p.slice(from.length) : p);
          const t = this.tabs.get(c.id);
          for (const tab of t?.list ?? []) {
            ui.set(`draft:${moved(tab.path)}`, ui.get(`draft:${tab.path}`));
            ui.set(`draft:${tab.path}`, null);
            tab.path = moved(tab.path);
          }
          if (t) t.active = moved(t.active);
          const saved = this.savedTabs[c.id];
          if (saved) this.savedTabs[c.id] = { open: saved.open.map(moved), active: moved(saved.active) };
        }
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
      for (const key of [...this.meta.keys()]) if (key.split(SEP)[0] === id) this.meta.delete(key);
      for (const [key, nf] of [...this.nodeFilters]) if (key.split(SEP)[0] === id) { nf.input.release(); this.nodeFilters.delete(key); }
      if (this.complete?.conn === id) this.complete = null;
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
      .on_size_change((size) => { this.size = size; })
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        if (this.naming) this.cancelNaming();
        else if (this.form) this.closeForm();
        else if (this.erd && this.erd.conn === this.activeId) this.closeErd();
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        if (this.erdDrag) { this.moveErdBox(e, cx); return; }
        if (!this.drag) return;
        if (e.pressed_button !== "left") { this.drag = null; this.saveUi(); cx.notify(); return; }
        const zoom = settings().zoom || 1;
        this.editorH = Math.round(Math.max(72, Math.min(1200, this.drag.h + (e.position.y - this.drag.y) / zoom)));
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.erdDrag) this.dropErdBox(cx);
        if (this.drag) { this.drag = null; this.saveUi(); cx.notify(); }
      })
      .child(this.sidebar(t))
      .child(v_flex().flex_1().min_w(0).h_full()
        .child(this.form ? this.formView(t) : c ? this.workspace(t, c, cx) : this.empty(t)));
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
      .when(this.list.length > 0, (el) => el.child(h_flex().h(30).flex_none().mx(8).mt(8).px(8).gap(6).items_center().rounded(6)
        .border_1().border_color(t.input).bg(t.background)
        .child(svg(ICON("search")).size(12).text_color(t.dim))
        .child(Input.new(this.filterInput).flex_1().h_full().text_size(12).text_color(t.foreground))
        .when(Boolean(this.filter), (x) => x.child(this.iconButton(t, "db-filter-x", "x", "Clear the filter", () => { this.filterInput.set_value(""); this.filter = ""; this.caps.clear(); })))))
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
      if (this.open.has(c.id)) {
        this.scriptRows(t, rows, id, c);
        this.kidRows(t, rows, id, c, c.id, 1);
      }
    }
    return rows;
  }

  // Scripts, first under an open connection: its files, each opening in a tab.
  scriptRows(t, rows, id, c) {
    const key = `${c.id}${SEP}s`, open = this.open.has(key);
    let k = this.kids.get(key);
    if (k?.loading && k.was) k = k.was;
    const tabs = this.tabs.get(c.id);
    rows.push(this.treeRow(t, id(), 1, {
      open, icon: "file-code", label: "Scripts", sub: k?.files ? k.files.length : null, tip: Sc.folder(c),
      onClick: (_e, cx) => { this.toggle(key, cx); },
      actions: [this.iconButton(t, `db-new-script-${c.id}`, "plus", "New script", () => { this.select(c); this.startNaming(c, "new"); })],
    }));
    if (!open) return;
    if (!k || k.loading) return this.kidRows(t, rows, id, c, key, 2);
    if (k.error) return this.kidRows(t, rows, id, c, key, 2);
    if (!k.files.length) {
      rows.push(div().h(TREE_H).flex_none().pl(6 + 2 * 14 + 18).flex().items_center().text_size(11.5).text_color(t.dim).child("No scripts yet · + makes one"));
    }
    for (const name of this.filter ? k.files.filter((f) => f.toLowerCase().includes(this.filter)) : k.files) {
      const path = `${Sc.folder(c)}/${name}`;
      const tab = tabs?.list.find((x) => x.path === path);
      rows.push(this.treeRow(t, id(), 2, {
        icon: "file", label: name, active: this.activeId === c.id && tabs?.active === path, color: tab?.dirty ? t.accent : null,
        onClick: (_e, cx) => this.openScript(c, path, cx),
      }));
    }
  }

  kidRows(t, rows, id, c, key, depth) {
    let k = this.kids.get(key);
    if (k?.loading && k.was) k = k.was;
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
    // A node with many children has a filter of its own, on top of the sidebar's.
    const nf = this.nodeFilters.get(key);
    const mine = (name) => !nf?.text || name.toLowerCase().includes(nf.text);
    const dbs = (k.dbs ?? []).filter((d) => mine(d.label ?? d.name));
    const items = k.items?.filter((o) => (!this.filter || (!o.none && o.name.toLowerCase().includes(this.filter))) && (!nf?.text || (!o.none && mine(o.name))));
    if (nf) rows.push(this.nodeFilterRow(t, id(), key, depth, nf, k.dbs ? dbs.length : items.length, (k.dbs ?? k.items).filter((o) => !o.none).length));
    if (k.dbs && !dbs.length) rows.push(div().h(TREE_H).flex_none().pl(6 + depth * 14 + 18).flex().items_center().text_size(11.5).text_color(t.dim).child(nf?.text ? "No match" : "Empty"));
    for (const d of dbs) {
      const dk = `${c.id}${SEP}d${SEP}${d.name}`;
      const active = this.activeId === c.id && this.dbFor(c) === d.name && this.picked !== dk && !this.picked?.startsWith(dk + SEP);
      rows.push(this.treeRow(t, id(), depth, { open: this.open.has(dk), icon: "database", label: d.label ?? d.name, sub: d.sub, dim: d.dim, active: active && this.activeId === c.id,
        onClick: (_e, cx) => this.clickDb(c, d.name, dk, cx),
        actions: active && D.engine(c).schema ? [this.iconButton(t, `db-erd-${c.id}-${d.name}`, "erd", `ERD of ${d.name}`, (_e, cx) => this.openErd(c, cx))] : [] }));
      if (this.open.has(dk)) this.kidRows(t, rows, id, c, dk, depth + 1);
    }
    if (items) {
      const cap = this.caps.get(key) ?? TREE_MOST;
      if (!items.length) rows.push(div().h(TREE_H).flex_none().pl(6 + depth * 14 + 18).flex().items_center().text_size(11.5).text_color(t.dim).child(this.filter || nf?.text ? "No match" : "Empty"));
      for (const o of items.slice(0, cap)) {
        const ok = `${key}${SEP}o${SEP}${o.name}`;
        const health = o.health === "red" ? t.ansi1 : o.health === "yellow" ? t.ansi3 : null;
        rows.push(this.treeRow(t, id(), depth, {
          icon: o.none ? null : o.kind === "view" ? "eye" : o.kind === "key" ? "key" : o.kind === "collection" ? "folder" : "table",
          iconColor: health ?? (o.kind === "view" ? t.ansi4 : t.muted), label: o.name, sub: o.sub, dim: o.none, active: this.picked === ok,
          onClick: (_e, cx) => this.clickObject(c, db ?? null, o, ok, cx),
        }));
      }
      if (items.length > cap) {
        rows.push(this.treeRow(t, id(), depth, { icon: "chevron-down", label: `Show more · ${count(items.length - cap)} not shown`, dim: true,
          onClick: () => this.caps.set(key, cap + TREE_MOST) }));
      }
    }
  }

  nodeFilterRow(t, id, key, depth, nf, shown, total) {
    return h_flex().h(TREE_H).flex_none().pl(6 + depth * 14 + 18).pr(4).items_center()
      .child(h_flex().flex_1().min_w(0).h(22).pl(6).pr(3).gap(5).items_center().rounded(5).border_1()
        .border_color(nf.text ? t.accent : t.input).bg(t.background)
        .child(svg(ICON("search")).size(11).flex_none().text_color(t.dim))
        .child(Input.new(nf.input).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground))
        .when(Boolean(nf.text), (el) => el
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${count(shown)} of ${count(total)}`))
          .child(h_flex().id(id).size(16).flex_none().rounded(4).items_center().justify_center().cursor_pointer()
            .hover((s) => s.bg(t.hover)).tooltip("Clear the filter")
            .on_click((_e, cx) => { nf.input.set_value(""); nf.text = ""; this.caps.delete(key); cx.notify(); })
            .child(svg(ICON("x")).size(10).text_color(t.dim)))));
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

  workspace(t, c, cx) {
    if (this.erd?.conn === c.id) {
      return v_flex().size_full().min_h(0)
        .child(this.toolbar(t, c))
        .when(this.dbMenu === c.id, (el) => el.child(this.dbMenuRow(t, c)))
        .child(this.erdView(t, c));
    }
    this.ensureTabs(c, cx);
    const ed = this.editorOf(c);
    const tab = this.activeTab(c);
    const pop = this.complete?.ed === ed && this.complete.items.length ? this.complete : null;
    return v_flex().size_full().min_h(0).relative()
      .child(this.toolbar(t, c))
      .when(this.dbMenu === c.id, (el) => el.child(this.dbMenuRow(t, c)))
      .child(this.tabStrip(t, c))
      .when(Boolean(this.naming && this.naming.conn === c.id), (el) => el.child(this.namingRow(t, c)))
      .when(Boolean(tab?.error), (el) => el.child(h_flex().min_h(28).flex_none().px(12).py(4).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .text_size(11.5).text_color(tab.conflict || tab.closing ? t.ansi3 : t.ansi1)
        .child(div().flex_1().min_w(0).child(tab.error))
        .child(this.iconButton(t, "db-tab-error-x", "x", "Dismiss", () => { tab.error = null; tab.closing = false; }))))
      // While completions show, the editor sits in COMPLETING: arrows, Tab, Enter and Esc work the list.
      .child(div().id("db-editor").h(this.editorH).flex_none().min_h(0).bg(t.background)
        .when(Boolean(pop), (el) => el.key_context(COMPLETING))
        .on_mouse_down("left", (_e, cx) => { if (this.complete) { this.complete = null; cx.notify(); } })
        .when(Boolean(ed), (el) => el.child(Editor.new(ed).size_full())))
      .child(div().id("db-split").h(6).flex_none().cursor_row_resize().border_t(1).border_color(t.border).bg(t.chrome)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { this.drag = { y: e.position.y, h: this.editorH }; cx.stop_propagation(); }))
      // The list hangs under the editor, over the results: drawn after them, so on top.
      .child(v_flex().flex_1().min_h(0).relative().child(this.results(t)).when(Boolean(pop), (el) => el.child(this.completeView(t, pop))))
      .when(this.snippetMenu === c.id, (el) => el.child(this.snippetPanel(t, c)));
  }

  // The completions, under the editor near the word's column (the editor doesn't say where its
  // cursor is drawn, so the column is reckoned from the text).
  completeView(t, p) {
    const zoom = settings().zoom || 1;
    const room = (this.size?.width ?? 1200) / zoom - SIDEBAR_W;
    const x = Math.round(Math.max(6, Math.min(room - POP_W - 6, 30 + p.digits * 8 + p.col * 7.8 - 30)));
    const first = Math.max(0, Math.min(p.index - Math.floor(POP_ROWS / 2), p.items.length - POP_ROWS));
    const bg = t.popover ?? t.raised;
    return v_flex().id("db-complete").absolute().top(2).left(x).w(POP_W).py(3).rounded(8).border_1().border_color(t.border).bg(bg).shadow_lg()
      .children(p.items.slice(first, first + POP_ROWS).map((it, j) => {
        const i = first + j, on = i === p.index, [letter, color] = KINDS[it.kind] ?? ["·", "muted"];
        return h_flex().id(`db-complete-${i}`).h(POP_ROW_H).mx(3).px(6).gap(8).items_center().rounded(5).cursor_pointer()
          .bg(on ? t.selected : bg).hover((s) => s.bg(on ? t.selected : t.hover))
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.acceptComplete(i, cx); })
          .child(h_flex().size(16).flex_none().rounded(4).border_1().border_color(t[color] ?? t.muted).items_center().justify_center()
            .text_size(9.5).font_bold().text_color(t[color] ?? t.muted).child(letter))
          .child(div().flex_1().min_w(0).truncate().font_family(this.font).text_size(12.5).text_color(on ? t.foreground : t.muted).child(it.label))
          .when(Boolean(it.detail), (el) => el.child(div().flex_none().max_w(170).truncate().text_size(11).text_color(t.dim).child(it.detail)));
      }))
      .child(h_flex().h(22).mt(3).px(9).gap(10).items_center().border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
        .child(div().flex_1().child(`${p.index + 1} of ${p.items.length}`))
        .child("↑↓ pick · Tab or ↵ insert · Esc close"));
  }

  // The snippets, over the console under the toolbar; a press anywhere else closes them.
  snippetPanel(t, c) {
    const zoom = settings().zoom || 1;
    const list = Sn.SNIPPETS[c.engine] ?? [];
    const names = this.snippetIndices(c);
    const index = this.snippetIndexOf(c);
    const m = index ? this.meta.get(`${c.id}${SEP}f${SEP}${index}`) : null;
    const got = m?.fields ? Sn.pick(m.fields) : null;
    const used = got && Object.entries(got).filter(([, v]) => v).map(([k, v]) => `${v} (${k})`).join(" · ");
    const k = this.kids.get(c.id);
    const groups = [...new Set(list.map((x) => x.group))];
    const fieldsLine = !index ? (k?.loading ? "Reading the indices…" : "No index yet: the snippets say my-index; put yours in.")
      : !m?.fields ? `Reading the fields of ${index}…`
      : used ? `Filled in with ${used}` : `${index} has no fields of these kinds: replace the names in the snippet.`;
    return v_flex().id("db-snippets").absolute().top(46).right(12).w(470).h(Math.max(260, Math.min(640, (this.size?.height ?? 800) / zoom - 70)))
      .rounded(10).border_1().border_color(t.border).bg(t.popover ?? t.raised).shadow_lg().overflow_hidden()
      .on_mouse_down_out((_e, cx) => { this.snippetMenu = null; this.snippetClosed = Date.now(); cx.notify(); })
      .child(h_flex().h(40).flex_none().pl(14).pr(6).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg(ICON("book-open")).size(14).text_color(t.accent))
        .child(div().font_semibold().child("Snippets"))
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child("click one to put it in the editor"))
        .child(this.iconButton(t, "db-snippets-x", "x", "Close", () => { this.snippetMenu = null; })))
      .child(v_flex().flex_none().px(14).py(9).gap(7).border_b(1).border_color(t.border).bg(t.background)
        .child(h_flex().gap(6).flex_wrap().items_center()
          .child(div().text_size(11.5).text_color(t.muted).child("Index"))
          .children(names.slice(0, 24).map((n, i) => h_flex().id(`db-snip-ix-${i}`).h(22).px(8).items_center().rounded(11).cursor_pointer().text_size(11.5)
            .border_1().border_color(n === index ? t.accent : t.input).bg(n === index ? t.selected : t.background).text_color(n === index ? t.foreground : t.muted)
            .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { this.pickSnippetIndex(c, n, cx); cx.notify(); }).child(n)))
          .when(names.length > 24, (el) => el.child(div().text_size(11).text_color(t.dim).child(`+${names.length - 24}: open one in the tree to use it`))))
        .child(div().text_size(11).text_color(t.dim).child(fieldsLine)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("db-snippets-list").size_full().overflow_y_scroll().px(6).pb(8)
          .children(groups.flatMap((g) => [
            div().px(8).pt(10).pb(3).text_size(10.5).font_semibold().text_color(t.dim).child(g.toUpperCase()),
            ...list.filter((x) => x.group === g).map((x) => v_flex().id(`db-snip-${list.indexOf(x)}`).px(8).py(5).gap(1).rounded(6).cursor_pointer()
              .hover((s) => s.bg(t.hover)).tooltip(Sn.fill(x.text, { index, fields: m?.fields }))
              .on_click((_e, cx) => { this.insertSnippet(c, x, cx); cx.notify(); })
              .child(div().text_size(12.5).font_medium().child(x.title))
              .child(div().text_size(11).text_color(t.dim).child(x.about))),
          ])))
        .child(Scrollbar.vertical("db-snippets-list").absolute().inset_0()));
  }

  // Console, then the open scripts; on the right, New script and Save.
  tabStrip(t, c) {
    const tabs = this.tabs.get(c.id) ?? { list: [], active: null };
    const mac = app()?.platform === "macos";
    const item = (id, icon, label, on, { dirty = false, onClick, onClose = null, tip = null }) =>
      h_flex().id(id).h_full().flex_none().pl(10).pr(onClose ? 4 : 12).gap(6).items_center().cursor_pointer()
        .border_r(1).border_color(t.border).bg(on ? t.background : t.chrome)
        .when(on, (el) => el.border_t(2).border_color(t.accent))
        .hover((s) => s.bg(on ? t.background : t.hover))
        .when(Boolean(tip), (el) => el.tooltip(tip))
        .on_click((e, cx) => { onClick(e, cx); cx.notify(); })
        .child(svg(ICON(icon)).size(12).text_color(on ? t.foreground : t.dim))
        .child(div().text_size(12).text_color(on ? t.foreground : t.muted).child(label))
        .when(dirty, (el) => el.child(div().size(7).rounded(4).bg(t.accent).flex_none()))
        .when(Boolean(onClose), (el) => el.child(h_flex().id(`${id}-x`).size(18).rounded(4).items_center().justify_center().cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip("Close")
          .on_click((e, cx) => { cx.stop_propagation(); onClose(e, cx); cx.notify(); })
          .child(svg(ICON("x")).size(11).text_color(t.dim))));
    const strip = [
      item("db-tab-console", "terminal", "Console", !tabs.active, { onClick: () => { tabs.active = null; this.saveUi(); this.consoles.get(c.id)?.focus(); }, tip: "Scratch console, kept per connection" }),
      ...tabs.list.map((tab, i) => item(`db-tab-s${i}`, "file-code", tab.name, tabs.active === tab.path, {
        // Also checked here: a change made by code (set_value) may not send "change".
        dirty: (tab.dirty = tab.state.value() !== tab.saved), tip: tab.path,
        onClick: () => { tabs.active = tab.path; this.saveUi(); tab.state.focus(); },
        onClose: (_e, cx) => this.closeTab(c, tab, cx),
      })),
    ];
    const tab = this.activeTab(c);
    return h_flex().h(32).flex_none().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().id("db-tabs").flex_1().min_w(0).h_full().overflow_x_scroll().children(strip))
      .child(h_flex().flex_none().px(6).gap(2).items_center()
        .child(this.iconButton(t, "db-script-new", "plus", "New script", () => this.startNaming(c, "new")))
        .child(this.iconButton(t, "db-script-save", "save", tab ? `Save ${tab.name} (${mac ? "⌘S" : "Ctrl+S"})` : `Save the console as a script (${mac ? "⌘S" : "Ctrl+S"})`, (_e, cx) => this.saveActive(cx))));
  }

  namingRow(t, c) {
    const n = this.naming;
    return v_flex().flex_none().px(12).py(8).gap(6).bg(t.raised).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(12).text_color(t.muted).child(n.from === "console" ? "Save the console as" : "New script"))
        .child(Input.new(n.input).flex_1().h(28).px(8).rounded(6).border_1().border_color(n.error ? t.ansi1 : t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(this.button(t, "db-naming-ok", n.from === "console" ? "Save" : "Create", (_e, cx) => this.finishNaming(cx), { primary: true }))
        .child(this.button(t, "db-naming-cancel", "Cancel", () => this.cancelNaming())))
      .child(div().text_size(11).text_color(n.error ? t.ansi1 : t.dim).child(n.error ?? `In ${Sc.folder(c).replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, "~")}/`));
  }

  // ---- the ERD view ----

  erdView(t, c) {
    const erd = this.erd;
    const chip = (id, label, on, action) => h_flex().id(id).h(24).px(9).items_center().rounded(12).cursor_pointer().text_size(11.5)
      .border_1().border_color(on ? t.accent : t.input).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click((e, cx) => { action(e, cx); cx.notify(); }).child(label);
    const count = (schema) => erd.model.tables.filter((x) => x.schema === schema).length;
    const head = h_flex().min_h(38).flex_none().px(12).py(6).gap(8).flex_wrap().items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
      .child(svg(ICON("erd")).size(14).text_color(t.accent))
      .child(div().font_semibold().child(`ERD · ${erd.db}`))
      .when(Boolean(erd.schemas?.length > 1), (el) => el
        .child(chip("db-erd-all", `All ${erd.model.tables.length}`, erd.schema == null, (_e, cx) => this.setErdSchema(null, cx)))
        .children(erd.schemas.map((s, i) => chip(`db-erd-s${i}`, `${s} ${count(s)}`, erd.schema === s, (_e, cx) => this.setErdSchema(s, cx)))))
      .when(Boolean(erd.model), (el) => el.child(h_flex().w(200).h(26).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
        .child(svg(ICON("search")).size(11).text_color(t.dim))
        .child(Input.new(this.erdFilterInput).flex_1().h_full().text_size(12).text_color(t.foreground))))
      .child(div().flex_1())
      .when(Boolean(erd.shown), (el) => el.child(div().text_color(t.dim).child(
        `${plural(erd.shown.length, "table")} · ${plural(erd.shown.reduce((n, x) => n + x.fks.filter((f) => erd.boxes.has(f.to)).length, 0), "relation")}`
        + (erd.hidden ? ` · ${erd.hidden} more not drawn: filter to narrow` : "") + (erd.truncated ? " · schema cut short" : ""))))
      .when(Boolean(erd.model), (el) => el
        .child(this.iconButton(t, "db-erd-out", "minus", "Zoom out", () => this.zoomErd(-1)))
        .child(h_flex().id("db-erd-zoom").w(44).justify_center().cursor_pointer().text_color(t.muted).tooltip("Back to 100%")
          .on_click((_e, cx) => { this.zoomErd(0); cx.notify(); }).child(`${Math.round(erd.zoom * 100)}%`))
        .child(this.iconButton(t, "db-erd-in", "plus", "Zoom in", () => this.zoomErd(1)))
        .child(this.button(t, "db-erd-relayout", "Re-layout", (_e, cx) => { this.layoutErd(erd, true); this.redrawErd(cx); }, { icon: "refresh" })))
      .child(this.iconButton(t, "db-erd-close", "x", "Close the ERD (Esc)", () => this.closeErd()));
    let body;
    if (erd.loading) {
      body = h_flex().flex_1().items_center().justify_center().gap(8).text_color(t.muted)
        .child(svg(ICON("refresh")).size(13).spin(900).text_color(t.accent)).child(`Reading the tables of ${erd.db}…`);
    } else if (erd.error) {
      body = v_flex().flex_1().p(16).gap(10)
        .child(h_flex().gap(8).items_center().child(div().text_color(t.ansi1).font_medium().child("Couldn't read the schema"))
          .child(this.copyButton(t, "db-erd-copy-error", "erd-error", "Copy", "Copy the error message", (_e, cx) => this.copiedNow("erd-error", erd.error, cx))))
        .child(v_flex().gap(2).font_family(this.font).text_size(12).text_color(t.ansi1).children(erd.error.split("\n").map((l) => div().child(l || " "))));
    } else if (!erd.shown.length) {
      body = v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim)
        .child(div().child(erd.filter ? `No table matches "${erd.filter}"` : erd.schema ? `No tables in ${erd.schema}` : `No tables in ${erd.db}`));
    } else {
      const z = erd.zoom, { w, h } = erd.size;
      const selected = erd.selected && erd.shown.find((x) => x.key === erd.selected);
      body = h_flex().flex_1().min_h(0)
        .child(div().flex_1().min_w(0).h_full().relative().bg(t.canvas ?? t.background)
          .child(div().id("db-erd-canvas").size_full().overflow_scrollbar()
            .child(div().relative().w(w * z).h(h * z)
              .when(Boolean(erd.asset), (el) => el.child(div().absolute().left(0).top(0).w(w * z).h(h * z)
                .when(Boolean(this.erdDrag?.moved), (x) => x.opacity(0.25))
                .child(image(erd.asset).size_full())))
              .children(erd.shown.map((tb, i) => this.erdBox(t, tb, erd.boxes.get(tb.key), i, z))))))
        .when(Boolean(selected), (el) => el.child(this.erdPanel(t, c, selected)));
    }
    return v_flex().flex_1().min_h(0).child(head).child(body);
  }

  erdBox(t, tb, b, i, z) {
    const erd = this.erd, sel = erd.selected === tb.key;
    const near = erd.selected && !sel && (tb.fks.some((f) => f.to === erd.selected) || tb.refs.some((f) => f.from === erd.selected));
    const shown = tb.columns.slice(0, E.MOST_COLS), more = tb.columns.length - shown.length;
    const label = tb.schema && erd.schema == null ? tb.key : tb.name;
    return v_flex().id(`db-erd-t${i}`).absolute().left(b.x * z).top(b.y * z).w(b.w * z).h(b.h * z)
      .rounded(6 * z).border_1().border_color(sel ? t.accent : near ? t.ansi4 : t.border).bg(t.background).overflow_hidden()
      .font_family(this.font)
      .child(h_flex().id(`db-erd-h${i}`).h(E.HEAD * z).flex_none().px(8 * z).gap(6 * z).items_center().cursor_pointer()
        .bg(sel ? t.selected : t.raised).border_b(1).border_color(t.border).tooltip(`${tb.key} · drag to move, click for details`)
        .on_mouse_down("left", (e, cx) => { this.erdDrag = { key: tb.key, x: e.position.x, y: e.position.y, bx: b.x, by: b.y, moved: false }; cx.stop_propagation(); })
        .child(svg(ICON("table")).size(12 * z).flex_none().text_color(sel ? t.accent : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12 * z).font_semibold().child(label)))
      .children(shown.map((col) => h_flex().h(E.ROW * z).flex_none().px(8 * z).gap(6 * z).items_center()
        .child(col.pk ? svg(ICON("key")).size(10 * z).flex_none().text_color(t.ansi3)
          : col.fk ? svg(ICON("link")).size(10 * z).flex_none().text_color(t.ansi4) : div().w(10 * z).flex_none())
        .child(div().flex_1().min_w(0).truncate().text_size(11.5 * z).text_color(col.pk ? t.foreground : t.muted).when(col.pk, (el) => el.font_semibold()).child(col.name))
        .child(div().flex_none().text_size(10.5 * z).text_color(t.dim).child(col.type))))
      .when(more > 0, (el) => el.child(div().h(E.ROW * z).px(8 * z).flex_none().text_size(10.5 * z).text_color(t.dim).child(`+ ${more} more columns`)));
  }

  // The picked table: its columns, what it references and what references it.
  erdPanel(t, c, tb) {
    const erd = this.erd;
    const go = (key) => (erd.boxes.has(key) ? (_e, cx) => this.pickErd(key, cx) : null);
    const link = (id, text, key) => {
      const action = go(key);
      return div().id(id).text_size(11.5).truncate().text_color(action ? t.accent : t.dim)
        .when(Boolean(action), (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((e, cx) => { action(e, cx); cx.notify(); }))
        .when(!action, (el) => el.tooltip("Not in this diagram"))
        .child(text);
    };
    const section = (title, rows) => v_flex().gap(4).pt(12)
      .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(title.toUpperCase()))
      .children(rows.length ? rows : [div().text_size(11.5).text_color(t.dim).child("None")]);
    const query = D.engine(c).tableQuery(erd.db, tb);
    return v_flex().w(320).flex_none().h_full().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().h(34).flex_none().pl(12).pr(4).gap(6).items_center().border_b(1).border_color(t.border)
        .child(svg(ICON("table")).size(13).text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(tb.key))
        .child(this.iconButton(t, "db-erd-panel-x", "x", "Close", (_e, cx) => this.pickErd(tb.key, cx))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("db-erd-panel").size_full().overflow_y_scroll().px(12).pb(14)
          .child(h_flex().gap(6).pt(10)
            .child(this.button(t, "db-erd-rows", "Show rows", (_e, cx) => { this.closeErd(); this.execute(c, erd.db, [query], tb.name, cx, query); }, { icon: "play" })))
          .child(section(`Columns · ${tb.columns.length}`, tb.columns.map((col) => h_flex().gap(6).items_center().font_family(this.font)
            .child(col.pk ? svg(ICON("key")).size(10).flex_none().text_color(t.ansi3) : col.fk ? svg(ICON("link")).size(10).flex_none().text_color(t.ansi4) : div().w(10).flex_none())
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(col.name))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${col.type}${col.notNull ? " not null" : ""}`)))))
          .child(section("References", tb.fks.map((f, i) => link(`db-erd-ref${i}`, `${f.cols.join(", ")} → ${f.to} (${f.toCols.join(", ")})`, f.to))))
          .child(section("Referenced by", tb.refs.map((f, i) => link(`db-erd-by${i}`, `${f.from} (${f.cols.join(", ")})`, f.from)))))
        .child(Scrollbar.vertical("db-erd-panel").absolute().inset_0()));
  }

  toggleDbMenu(c, cx) {
    this.dbMenu = this.dbMenu === c.id ? null : c.id;
    const k = this.kids.get(c.id);
    if (this.dbMenu && (!k || k.error)) this.loadKids(c.id, cx);
  }

  // The connection's databases under the toolbar: a click makes one the console's.
  dbMenuRow(t, c) {
    let k = this.kids.get(c.id);
    if (k?.loading && k.was) k = k.was;
    const db = this.dbFor(c);
    const label = (name) => (c.engine === "redis" ? `db${name}` : name);
    const body = !k || k.loading
      ? [h_flex().gap(6).items_center().text_color(t.dim).child(svg(ICON("refresh")).size(11).spin(900).text_color(t.dim)).child("Loading databases…")]
      : k.error ? [div().text_color(t.ansi1).child(k.error.split("\n")[0])]
      : (k.dbs ?? []).map((d, i) => h_flex().id(`db-pick-${i}`).h(24).px(9).gap(5).items_center().rounded(12).cursor_pointer()
        .border_1().border_color(d.name === db ? t.accent : t.input).bg(d.name === db ? t.selected : t.background)
        .text_color(d.dim ? t.dim : t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.dbOf[c.id] = d.name; this.dbMenu = null; this.saveUi(); cx.notify(); })
        .child(label(d.name))
        .when(d.sub != null && d.sub !== "", (el) => el.child(div().text_size(10.5).text_color(t.dim).child(String(d.sub)))));
    return h_flex().flex_none().px(12).py(7).gap(6).flex_wrap().items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(11.5)
      .child(div().text_color(t.muted).child("Run in"))
      .children(body)
      .child(div().flex_1())
      .child(this.iconButton(t, "db-menu-x", "x", "Close", () => { this.dbMenu = null; }));
  }

  toolbar(t, c) {
    const e = D.engine(c), db = this.dbFor(c);
    const mac = app()?.platform === "macos";
    return h_flex().h(42).flex_none().px(12).gap(8).items_center().bg(t.chrome)
      .border_b(2).border_color(c.color ? COLORS[c.color] ?? t.border : t.border)
      .child(this.badge(e))
      .child(div().font_semibold().truncate().child(c.name))
      .when(c.engine !== "elasticsearch", (el) => el
        .child(div().text_color(t.dim).child("/"))
        .child(h_flex().id("db-pick").h(22).px(8).gap(5).items_center().rounded(11).cursor_pointer()
          .bg(this.dbMenu === c.id ? t.selected : t.raised).hover((s) => s.bg(t.hover))
          .text_size(11.5).text_color(db ? t.muted : t.ansi3).tooltip("The database the console runs in")
          .on_click((_e, cx) => { this.toggleDbMenu(c, cx); cx.notify(); })
          .child(svg(ICON("database")).size(11).text_color(db ? t.dim : t.ansi3))
          .child(db ? (c.engine === "redis" ? `db${db}` : db) : "no database")
          .child(svg(ICON("chevron-down")).size(10).text_color(t.dim))))
      .child(div().flex_1())
      .when(Boolean(this.running), (el) => el.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(svg(ICON("refresh")).size(12).spin(900).text_color(t.accent)).child("Running…")))
      .when(Boolean(Sn.SNIPPETS[c.engine]), (el) => el.child(this.button(t, "db-tb-snippets", "Snippets", (_e, cx) => this.toggleSnippets(c, cx), { icon: "book-open" })))
      .child(this.iconButton(t, "db-tb-agent", this.agentCopied?.conn === c.id ? "check" : "bot",
        "Copy a prompt for an AI agent: this connection, read-only rules, and each query's cost explained before it runs", (_e, cx) => this.copyForAgent(c, cx)))
      .when(Boolean(D.engine(c).schema), (el) => el.child(this.iconButton(t, "db-tb-erd", "erd", this.erd?.conn === c.id ? "Close the ERD" : "Show the ERD of this database",
        (_e, cx) => (this.erd?.conn === c.id ? this.closeErd() : this.openErd(c, cx)))))
      .child(this.iconButton(t, "db-tb-edit", "pencil", "Edit connection", () => this.openForm(c)))
      .child(this.button(t, "db-run", "Run", (_e, cx) => this.run(cx), { primary: true, icon: "play", hint: mac ? "⌘↵" : "Ctrl+↵" }));
  }

  results(t) {
    const r = this.result;
    const box = v_flex().flex_1().min_h(0).bg(t.background);
    if (this.error) {
      const c = this.conn();
      const noDb = Boolean(c) && /No database selected|ERROR 1046\b/i.test(this.error);
      return box.child(h_flex().h(32).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
          .child(svg(ICON("x")).size(13).text_color(t.ansi1)).child(div().text_color(t.ansi1).font_medium().child("Failed"))
          .child(div().flex_1())
          .child(this.copyButton(t, "db-copy-error", "error", "Copy", "Copy the error message", (_e, cx) => this.copiedNow("error", this.error, cx))))
        .when(noDb, (el) => el.child(h_flex().flex_none().px(14).py(8).gap(10).items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(12)
          .child(div().flex_1().min_w(0).child("No database is chosen for this console. Pick one here or in the tree, or run USE name; first."))
          .child(this.button(t, "db-error-pick", "Choose a database", (_e, cx) => { this.dbMenu = null; this.toggleDbMenu(c, cx); }, { icon: "database" }))))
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
      .when(table, (el) => el
        .child(this.copyButton(t, "db-copy-csv", "result-csv", "CSV", `Copy ${plural(r.rows.length, "row")} as CSV`, (_e, cx) => this.copyResult("csv", cx)))
        .child(this.copyButton(t, "db-copy-json", "result-json", "JSON", `Copy ${plural(r.rows.length, "row")} as JSON`, (_e, cx) => this.copyResult("json", cx))))
      .when(!table, (el) => el.child(this.copyButton(t, "db-copy", "result-text", "Copy", "Copy the result", (_e, cx) => this.copyResult("text", cx))));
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
        .child(this.copyButton(t, "db-row-csv", "row-csv", "CSV", "Copy this row as CSV, with the header", (_e, cx) => this.copyRow("csv", cx)))
        .child(this.copyButton(t, "db-row-json", "row-json", "JSON", "Copy this row as JSON", (_e, cx) => this.copyRow("json", cx)))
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
