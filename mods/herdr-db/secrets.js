// Passwords live outside the connections file: in the macOS Keychain, in the Secret Service
// (`secret-tool`) on Linux, else in a file of their own (mode 600) under data/herdr-db/secrets.
// One item per connection, service "herdr-db", account the connection's id.
//
// A password never goes into a command line, where `ps` would show it. It is written to a
// private file first (mode 600, in a folder only this user can open), and the store reads that
// file on its stdin: `security -i` takes the add command, hex-encoded, `secret-tool` the text.
// The drivers read it back inside their own shell (drivers.js `secret`).
import { exec, appHome } from "herdr";
import { writeFile } from "fs/promises";

export const SERVICE = "herdr-db";
export const home = () => `${appHome()}/data/herdr-db`;
export const folder = () => `${home()}/secrets`;

// UTF-8 bytes as hex, for `security add-generic-password -X`.
const hex = (s) => encodeURIComponent(s).replace(/%([0-9A-F]{2})|([\s\S])/g, (_m, h, c) => (h ? h.toLowerCase() : c.charCodeAt(0).toString(16).padStart(2, "0")));

const STORE = `
acct=$1 file=$2 dir=$3 service=$4
if [ "$(uname)" = Darwin ]; then security -i < "$file" >/dev/null; code=$?; rm -f "$file"
  security find-generic-password -s "$service" -a "$acct" >/dev/null 2>&1 || exit 1
  rm -f "$dir/$acct"; exit $code
elif command -v secret-tool >/dev/null 2>&1; then
  secret-tool store --label="herdr-db $acct" service "$service" account "$acct" < "$file"; code=$?; rm -f "$file"
  rm -f "$dir/$acct"; exit $code
else mv -f "$file" "$dir/$acct"
fi`;

const FORGET = `
acct=$1 dir=$2 service=$3
if [ "$(uname)" = Darwin ]; then security delete-generic-password -s "$service" -a "$acct" >/dev/null 2>&1
elif command -v secret-tool >/dev/null 2>&1; then secret-tool clear service "$service" account "$acct" 2>/dev/null; fi
rm -f "$dir/$acct"; exit 0`;

const safe = (id) => {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Not a connection id: ${id}`);
  return id;
};

// Keeps `password` for the connection `id`, replacing what was kept before.
export async function keep(id, password) {
  safe(id);
  const made = await exec("sh", ["-c", 'umask 077; mkdir -p "$1" && mktemp "$1/in.XXXXXX"', "herdr-db", folder()], { timeout: 5000 });
  const file = made.stdout.trim();
  if (made.code !== 0 || !file) throw new Error(made.stderr.trim() || "Could not make a private file for the password");
  const mac = (await exec("uname", [], { timeout: 3000 })).stdout.trim() === "Darwin";
  await writeFile(file, mac ? `add-generic-password -U -s ${SERVICE} -a ${id} -l "herdr-db ${id}" -X ${hex(password)}\n` : password);
  const r = await exec("sh", ["-c", STORE, "herdr-db", id, file, folder(), SERVICE], { timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "The password could not be saved");
}

// Removes the connection's password, wherever it was kept.
export async function forget(id) {
  safe(id);
  await exec("sh", ["-c", FORGET, "herdr-db", id, folder(), SERVICE], { timeout: 10000 }).catch(() => {});
}
