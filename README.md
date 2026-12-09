# herdr-db

A DataGrip-style database client for the [Herdr](https://herdr.dev) app. One tab gives you PostgreSQL, MySQL, MongoDB, Redis and Elasticsearch.

![herdr-db](preview.png)

- **Connection tree**: connections → databases → tables, views, collections, Redis keys or Elasticsearch indices. Click one to see its first rows.
- **A console per connection**: Cmd+Enter runs the statement at the cursor, or the selection. SQL, mongosh code, Redis commands and Kibana-style Elasticsearch requests (`GET /index/_search` + JSON body) all work.
- **Results grid**: a virtual list with sideways scrolling and NULLs marked. Click a row to see it as JSON, switch to the JSON view, or copy everything.
- **Saved connections** in `~/.config/herdr-app/data/herdr-db/connections.json`, with **Import** and **Export** so you can share them with a team.
- **Passwords never touch the file or a command line**. They live in the macOS Keychain (`secret-tool` on Linux), and each client reads them inside its own shell.
- **Color tags** mark a connection, e.g. red for production, so its console looks different.

## Install

Ask your agent in Herdr: *"add the herdr mod from github.com/alfiankan99/herdr-db"*. Or do it by hand:

```sh
git clone https://github.com/alfiankan99/herdr-db
cp -R herdr-db/mods/herdr-db ~/.config/herdr-app/mods/
```

Then merge `keys.json` into `~/.config/herdr-app/keys.json` (optional: the mod binds Cmd+Enter itself). Open it from the command palette with **Databases: Open**.

## Requirements

The mod drives each engine's own command-line client, so you need the ones you use:

| Engine | Client | Install (macOS) |
|---|---|---|
| PostgreSQL | `psql` | `brew install libpq` (keg-only is fine, the mod finds it) |
| MySQL / MariaDB | `mysql` | `brew install mysql-client` |
| MongoDB | `mongosh` 2.x | `brew install mongosh` |
| Redis | `redis-cli` 7+ | `brew install redis` |
| Elasticsearch / OpenSearch | `curl` | built in |

## Connections file

```json
{
  "version": 1,
  "connections": [
    { "id": "c1", "name": "Prod DB", "engine": "postgres", "host": "db.internal", "port": 5432,
      "user": "app", "database": "app", "ssl": "require", "color": "red" }
  ]
}
```

`engine` is one of `postgres`, `mysql`, `mongodb`, `redis` or `elasticsearch`. Other fields: `uri` (MongoDB), `url` (Elasticsearch), `authSource`, `tls`, `insecure`. When you **Import** a file, a connection may also carry `"password"`. It is moved into the keychain and not kept in the file. **Export** never writes passwords.

## Security notes

- Passwords are written to the keychain through a private temporary file (mode 600), never as a command argument.
- Clients get the password from an environment variable (`PGPASSWORD`, `REDISCLI_AUTH`) or a private option file (`mysql`, `curl`). Other processes run by the same user can read environment variables.
- Queries run with your connection's permissions. There is no read-only mode yet, so use the color tag and care on production.

## License

MIT. The icons follow [Lucide](https://lucide.dev) (ISC).
