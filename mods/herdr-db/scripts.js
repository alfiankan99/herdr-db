// Script files: ~/.herdr-db/scripts/<connection name>/<file>, one folder per connection, named
// after it (a rename moves the folder). The tree lists a connection's files under Scripts; each
// opens in a tab beside the connection's console.
import { exec, home, readTextFile, writeTextFile } from "herdr";

export const root = () => `${home()}/.herdr-db/scripts`;

// A connection's name as a folder name: no slashes, colons or leading dots.
export const folderName = (c) => String(c.name || c.id).replace(/[/\\:\0]/g, "-").replace(/^\.+/, "").trim() || c.id;
export const folder = (c) => `${root()}/${folderName(c)}`;

// The extension a new script gets when its name has none.
export const EXT = { postgres: "sql", mysql: "sql", mongodb: "js", redis: "redis", elasticsearch: "http" };

export function fileName(c, typed) {
  let name = String(typed ?? "").trim();
  if (!name) throw new Error("Type a name for the script");
  if (/[/\\\0]/.test(name)) throw new Error("A script's name can't contain / or \\");
  if (name.startsWith(".")) throw new Error("A script's name can't start with a dot");
  if (!/\.[A-Za-z0-9]+$/.test(name)) name += `.${EXT[c.engine] ?? "txt"}`;
  return name;
}

const LIST = `mkdir -p "$1" && cd "$1" || exit 1
for f in *; do [ -f "$f" ] && printf '%s\\n' "$f"; done
exit 0`;

// The connection's script files (not folders, not hidden ones), by name.
export async function list(c) {
  const r = await exec("sh", ["-c", LIST, "herdr-db", folder(c)], { timeout: 5000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Can't read ${folder(c)}`);
  return r.stdout.split("\n").filter(Boolean).sort((a, b) => a.localeCompare(b));
}

export async function read(path) {
  const text = await readTextFile(path);
  if (text == null) throw new Error(`${path.split("/").pop()} is no longer there`);
  return text;
}

// A new file in the connection's folder; refused when one has that name already.
export async function create(c, name, text) {
  const r = await exec("mkdir", ["-p", folder(c)], { timeout: 5000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Can't make ${folder(c)}`);
  const path = `${folder(c)}/${name}`;
  if ((await readTextFile(path).catch(() => null)) != null) throw new Error(`${name} already exists`);
  await writeTextFile(path, text, null);
  return path;
}

// Writes over the file if it is still `expected` (null: there must be none).
export const save = (path, text, expected) => writeTextFile(path, text, expected);

// A renamed connection takes its folder along, unless the new name's folder is taken.
export async function move(from, to) {
  if (folder(from) === folder(to)) return false;
  const r = await exec("sh", ["-c", 'if [ -d "$1" ] && [ ! -e "$2" ]; then mv "$1" "$2" && echo moved; fi', "herdr-db", folder(from), folder(to)], { timeout: 5000 });
  return r.stdout.trim() === "moved";
}

export const ensureRoot = () => exec("mkdir", ["-p", root()], { timeout: 5000 });
