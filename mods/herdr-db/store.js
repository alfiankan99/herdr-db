// The saved connections: data/herdr-db/connections.json in the app's home, with no passwords
// in it (secrets.js keeps those). Export writes the same shape anywhere; import reads it back,
// and also takes a `password` on a connection, which goes to the keychain, not the file.
import { readTextFile, writeTextFile } from "herdr";
import { mkdir } from "fs/promises";
import { home } from "./secrets.js";
import { ENGINES } from "./drivers.js";

export const file = () => `${home()}/connections.json`;

// What a connection keeps, and nothing else (an imported file can carry anything).
const TEXT = ["name", "engine", "host", "user", "database", "uri", "url", "ssl", "authSource", "color"];
const FLAGS = ["tls", "insecure", "secret"];

export const newId = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export function clean(c) {
  const out = { id: /^[A-Za-z0-9_-]+$/.test(c?.id ?? "") ? c.id : newId() };
  for (const k of TEXT) if (c?.[k] != null && String(c[k]).trim() !== "") out[k] = String(c[k]).trim();
  const port = Number(c?.port);
  if (Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
  for (const k of FLAGS) if (c?.[k]) out[k] = true;
  if (!ENGINES[out.engine]) out.engine = "postgres";
  out.name ??= `${ENGINES[out.engine].name} ${out.host ?? ""}`.trim();
  return out;
}

const text = (list, keepSecretFlag = true) => `${JSON.stringify({
  version: 1,
  connections: list.map((c) => { const x = clean(c); if (!keepSecretFlag) delete x.secret; return x; }),
}, null, 2)}\n`;

// The connections in a file's text: { connections: [...] } or a bare list. Each comes with
// the password it carried, if any.
export function read(raw) {
  const data = JSON.parse(raw);
  const list = Array.isArray(data) ? data : Array.isArray(data?.connections) ? data.connections : null;
  if (!list) throw new Error("No connections in this file: expected { \"connections\": [ … ] }");
  return list.filter((c) => c && typeof c === "object").map((c) => ({ conn: clean(c), password: typeof c.password === "string" && c.password ? c.password : null }));
}

export async function load() {
  const raw = await readTextFile(file()).catch(() => null);
  if (raw == null) return { list: [], raw: null };
  try { return { list: read(raw).map((x) => x.conn), raw }; } catch (e) { return { list: [], raw, error: `connections.json: ${e.message}` }; }
}

// Writes the list over the file as it was read (`expected`). Another copy may have written it
// in between: then its list is newer on disk, but ours is what the person just did, so it wins.
export async function save(list, expected) {
  await mkdir(home(), { recursive: true });
  const raw = text(list);
  try { await writeTextFile(file(), raw, expected ?? null); } catch {
    await writeTextFile(file(), raw, await readTextFile(file()).catch(() => null));
  }
  return raw;
}

// The list, without passwords or the mark that one is kept, into `path` (replaced if it exists).
export async function exportTo(path, list) {
  await writeTextFile(path, text(list, false), await readTextFile(path).catch(() => null));
}
