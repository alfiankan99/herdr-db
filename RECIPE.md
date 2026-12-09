# herdr-db

A database client in a Herdr tab, after DataGrip: saved connections to PostgreSQL, MySQL, MongoDB, Redis and Elasticsearch in a tree on the left, and on the right a console per connection over a results grid. Cmd+Enter runs the statement at the cursor. Clicking a table, collection, key or index shows its first rows. Connections are saved to a JSON file and can be imported and exported. Passwords live in the macOS Keychain (Secret Service on Linux), never in the file.

![herdr-db](preview.png)

## What you see

A mod pane (usually a whole tab, opened from the palette's **Databases: Open**), split left to right:

- **Sidebar**, 256px, `chrome` background, 1px `border` on its right.
  - 40px header: a database icon, **Databases** (semibold), and a `+` button (New connection).
  - The connection tree, scrolling, 26px rows, 14px indent per level, rounded 5px, `selected` background on the active row. A connection row is a chevron, an engine badge (22×16, rounded 4, 9px bold letters: PG `#336791`, MY `#00758f`, MG `#47a248`, RD `#dc382d`, ES `#f0bf1a` with dark ink), the name (medium weight when active), and a 7px color dot when the connection has a color. The active connection also shows pencil (edit) and refresh buttons. Under a connection: databases (database icon, system schemas dimmed; Redis shows `db0`… with key counts), and under a database: tables (table icon), views (eye, `ansi4`), collections (folder), keys (key icon) or, for Elasticsearch, indices directly under the connection (with doc counts; red or yellow health tints the icon). **Loading…** with a spinning icon while a level loads; an error row in `ansi1` with the full message as its tooltip, which retries when clicked.
  - 36px footer: **Import** and **Export** buttons.
- **Main area**:
  - 42px toolbar on `chrome`: engine badge, connection name, `/`, a pill with the database the console runs in, then a **Running…** spinner while a query runs, an edit button, and the primary **Run ⌘↵** button. The toolbar's 2px bottom border takes the connection's color (red, orange, green, blue or purple), so a production console looks different.
  - The console: a code editor (SQL for PostgreSQL and MySQL, JavaScript for MongoDB, plain for Redis, JSON for Elasticsearch), terminal font at 13px, 200px tall by default.
  - A 6px drag bar (row-resize cursor) between the console and the results.
  - Results: a 34px header with **Table / JSON** tabs, a green ✓, the row count or the statement's message, a yellow "first 5,000 of N" when capped, a note (Elasticsearch: "12 hits · took 3 ms"), the time, what ran (dim, truncated), a "put this query in the console" button after a tree click, and Copy. The grid is a virtual list: a 28px sticky header, 26px rows in the terminal font at 12px, a dim row number, column widths from the content (64–440px), NULL in dim italics, newlines shown as ⏎, and sideways scrolling for wide tables. Clicking a row opens a 360px panel on the right with the row as JSON (documents keep their types). JSON view is a read-only JSON editor. A message result (UPDATE 3, `OK`) is centered text. An error shows **Failed** and the client's message in `ansi1`, in the terminal font.
- **Empty state** (no connections): a database icon, **Connect to a database**, a line about the keychain, and **New connection** and **Import…** buttons.
- **Connection form** replaces the main area: a header (**New connection** / **Edit connection**, Esc), then engine chips with their badges, Name, then the engine's fields: PostgreSQL host, port, user, password, database and SSL mode chips (`disable` `prefer` `require` `verify-full`); MySQL host, port, user, password, database; MongoDB connection string (optional, overrides host and port), host, port, user, password, database and auth database; Redis host, port, ACL user, password, database number and **Use TLS**; Elasticsearch URL, user, password or API key and **Accept a self-signed certificate**. Then color chips (None, Red, Orange, Green, Blue, Purple). Fields are 32px tall, rounded 7, `accent` border while focused. The password field is masked and says "Saved in the keychain · type to replace" when one is kept, with a **Forget the saved password** checkbox. The footer: **Test connection** with its answer beside it (green ✓ and the server version, or the error in `ansi1`), **Delete** (asks once more: "Click again to delete"), **Cancel**, **Save**.

## How it behaves

- Clicking a connection selects it (its console shows) and opens or folds it. Clicking a database makes it the console's database and opens it. Clicking a table, view or collection runs `SELECT * … LIMIT 100` / `.find({}).limit(50)`; a Redis key runs the command for its type (`GET`, `HGETALL`, `LRANGE 0 99`, `SMEMBERS`, `ZRANGE … WITHSCORES`, `XRANGE … COUNT 100`); an index runs a 50-hit `match_all` search. The result header then offers to put that query into the console, selected.
- **Cmd+Enter** (Ctrl+Enter elsewhere), the Run button or **Databases: Run Statement** runs the selection, or else what the cursor is in: for SQL the statement between semicolons (quotes, comments and `$$` dollar quotes respected); for MongoDB the block between blank lines; for Redis the line (`#` comments skipped); for Elasticsearch the Kibana-console request (`GET /path` and its JSON body up to the next request line). A selection with several statements runs them in turn and shows the last result.
- Results keep the first 5,000 rows and say how many there were.
- MySQL statements that aren't reads report "N rows affected". PostgreSQL shows the command tag. Elasticsearch `_cat` requests get `format=json` so they come back as tables. A 4xx or 5xx answer is an error with Elasticsearch's own reason.
- Each connection's console text is kept between runs and restarts. Which connection is active, which nodes are open, each connection's database and the console height are kept too.
- Esc closes the form. Saving reloads that connection's tree. Changing a connection's engine resets its console.
- **Import** opens a file picker and merges a file of connections by id (new ones are added, known ones replaced). A connection in that file may carry a `password`, which goes to the keychain. **Export** asks for a folder and writes `herdr-db-connections.json` there, without passwords. A toast reports both.
- Several copies of the mod stay in step: a save in one reloads the others (shared `herdr-db.rev`).

## Built from

- `mods/herdr-db/`, `mod.json`: `place: "none"`, `focusable`, palette entries: **Databases: Open** (`tab.new {name: "Databases", mod: "herdr-db"}`), **Run Statement**, **New Connection**, **Edit Connection**, **Import Connections**, **Export Connections** (`herdr-db.<command>`, read with `nextCommand()`).
- `main.js`: the view. `v_virtual_list` for the grid with `on_item_click` (rows are drawn during layout, so no per-row handlers), `Scrollbar.vertical(...).viewport_from_layout()`, an `overflow_x_scrollbar` around the grid. `EditorState`/`Editor` for the consoles, the JSON view and the row panel. `InputState`/`Input` for the form (`set_masked(true)` for the password). `on_window_mouse_move` / `on_window_mouse_up` for the console drag bar. `cx.bind_keys` binds Cmd+Enter under the context `mod == herdr-db > Input` (the editor keeps its own keys, so the binding has to sit at its depth), and binds it again when `keys()` changes. `cx.write_to_clipboard` for Copy. `pickFiles`, `pickFolder`, `readTextFile`, `writeTextFile`, `notify`, `shared`/`setShared`, `localStorage` for the UI state and the console texts.
- `drivers.js`: one driver per engine. Each runs the engine's own client through `exec("sh", ["-c", script, …])`: `psql --csv -P null=<marker>` (libpq), `mysql --batch` with a `--defaults-extra-file`, `mongosh --nodb --quiet --json=relaxed`, `redis-cli --json`, and `curl -K <config>` for Elasticsearch. The script reads the password itself (`security find-generic-password -w`, `secret-tool lookup`, or a 600 file) and passes it by environment (`PGPASSWORD`, `REDISCLI_AUTH`, `HERDR_DB_PW` read inside mongosh) or by a private option file (mysql, curl), so it is never an argument. Output over 5,001 lines is cut with `head` and the total is reported on stderr. `PATH` gains Homebrew's keg-only `libpq` and `mysql-client` folders.
- `secrets.js`: keeps a password with `security -i` reading `add-generic-password -U -s herdr-db -a <id> -X <hex>` from a mode-600 file (or `secret-tool store < file`, or the file itself), then removes the file.
- `store.js`: `data/herdr-db/connections.json` in the app home: `{ "version": 1, "connections": [ { id, name, engine, host, port, user, database, uri, url, ssl, authSource, tls, insecure, color, secret } ] }`.
- `parse.js`: CSV, MySQL batch TSV, statement splitting, Redis word splitting, JSON documents to columns. It doesn't import `herdr`, so it runs under Node.
- `icons/`: Lucide-style 24px stroke SVGs, tinted with `svg()`.
- `keys.json`: `mod:herdr-db` binds `cmd-enter` and `ctrl-enter` to `herdr-db.run`.

## Watch out

- `herdr-app check` runs `init()`: guard with `checking()` before reading files or running clients.
- `exec` takes no environment and no stdin. Never pass a password as an argument; read it inside the shell script.
- psql's CSV writes NULL and `''` the same way: set `-P null=` to a marker and map it back.
- `mongosh --json` prints a cursor only as `{ … cursor … }`: wrap `find(...)` and `aggregate(...)` chains in `(…).toArray()`. Its errors are JSON documents on stderr.
- `redis-cli --json` prints an error reply as `error:"…"` with exit code 0.
- Elasticsearch 8 uses HTTPS with a self-signed certificate by default: offer `-k`. An empty user means the password is an API key (`Authorization: ApiKey …`).
- Write `mod.json` with `"place": "none"` **before** any other file. If Herdr sees the folder without it, it docks a copy into the shown layout.
- Event positions are window pixels: divide by `settings().zoom` for the drag bar.
- Column widths are measured from the first 300 rows. Documents show at most 120 columns.
- Needs `psql`, `mysql`, `mongosh`, `redis-cli` (7+, for `--json`) and `curl` on the machine. A missing client fails with "X is not installed. Install it: brew install …".
- Queries run on this computer, not on a space's remote machine.

## Done when

- A new PostgreSQL connection with a password tests green with the server version. After saving, the password is in the keychain (`security find-generic-password -s herdr-db -a <id>`) and not in `connections.json`.
- Expanding it lists databases, then tables. Clicking a table shows 100 rows in the grid. Clicking a row shows it as JSON beside the grid.
- `SELECT nope;` at the cursor with Cmd+Enter shows the server's error. `SELECT g FROM generate_series(1,7000) g` shows "first 5,000 of 7,000".
- `SELECT NULL AS a, '' AS b` shows NULL in dim italics for `a` and an empty cell for `b`.
- MySQL `UPDATE` shows "N rows affected". MongoDB `db.orders.find({})` shows a table with `_id` first. Redis clicking a sorted set shows member and score columns. Elasticsearch `GET /_cat/indices` shows a table.
- Export writes `herdr-db-connections.json` without passwords. Importing it into an empty setup restores the tree. Importing a file with `"password"` fields keeps them in the keychain.
