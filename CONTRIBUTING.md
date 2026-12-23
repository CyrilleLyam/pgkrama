# Contributing

Thanks for helping. This file explains how the code is organised, how to run it, and what each test
suite proves, so you can tell which one to reach for.

## The idea to protect

The pitch is **trust**: signed builds and row edits that cannot silently damage data. When you
change something, ask whether it could weaken that. In particular:

- Every connection, query and password read happens in Rust. The web UI holds IDs and rows, never a
  password and never a socket.
- Identifiers and type names in generated SQL come from the catalog (`quote_ident`, `format_type`),
  never from concatenating text a user typed. Values are bound parameters.
- Database contents are untrusted input. The grid and the review screen render text, never markup.
- An edit that does not affect exactly one row rolls back. Do not add a path that skips that check.

## Layout

```
crates/core/        pgkrama-core: everything that talks to PostgreSQL (no Tauri)
  src/splitter.rs     lexer: statements, the statement at the cursor, cursor-eligibility
  src/sniff.rs        reads the transaction status that tokio-postgres does not expose
  src/tls.rs          rustls: verify-full, verify-ca, require
  src/connect.rs      connections and cancel requests
  src/session.rs      one connection per tab: run, page with a cursor, cancel, idle close
  src/catalog.rs      schemas, tables, columns, keys from pg_catalog
  src/table.rs        the filtered, sorted query behind a table tab
  src/edit.rs         staged changes -> reviewed SQL -> one transaction, conflict detection
  src/store.rs        SQLite: saved connections, history, saved queries
  src/credentials.rs  macOS Keychain
  tests/              integration tests against a real server
src-tauri/          the Tauri app: a thin layer over the core
  src/api.rs          the application operations (no Tauri types)
  src/commands.rs     #[tauri::command] wrappers
  examples/bridge.rs  test harness: the api over HTTP (never part of the app)
  tests/              app-level tests, including the Tauri command layer
src/                the React + TypeScript UI
  api/                the Backend interface; Tauri, HTTP (test bridge) and fake implementations
  lib/                pure logic: staging, completion, results, formatting (unit tested)
  state/              the zustand store
  components/         the screens
e2e/  e2e-real/     browser tests (fake backend / real backend)
scripts/            test databases, the version matrix
docs/               architecture, security, spike results, releasing
```

## Setup

```sh
pnpm install
pnpm tauri dev
```

Rust is found through `rustup`; if `cargo` is not on your `PATH`, add `~/.cargo/bin`.

## Tests, and what each proves

You need Docker for the database suites.

| Command | What it runs | What it proves |
| --- | --- | --- |
| `cargo test -p pgkrama-core --lib` | unit tests, no database | the lexer, the status sniffer, edit planning, the store |
| `scripts/test-all.sh` | the Rust suites on PostgreSQL 15, 16, 17, 18, plus TLS | paging, cancel, catalog, **every edit changes one row or rolls back** |
| `cargo test -p pgkrama` | the app layer and the Tauri command layer | commands accept the exact JSON the UI sends; the password never reaches the UI; other origins are refused |
| `pnpm test` | Vitest | the staging model, completion, results, formatting |
| `pnpm test:ui` | Playwright, WebKit and Chromium, fake backend | the screens, keyboard flows, paging 300,000 rows |
| `pnpm test:real` | Playwright against the real core and a real database | the whole stack, including a million rows and a real conflict |

Start databases with `scripts/test-db.sh up` (PostgreSQL 15 to 18 on ports 55415 to 55418, TLS on
55443) and load their settings with `eval "$(scripts/test-db.sh env 18)"`. Database tests skip when
`PGKRAMA_TEST_PG` is unset, unless `PGKRAMA_REQUIRE_DB` is set, which makes a missing database a
failure. CI sets it.

`pnpm test:real` starts the bridge (`src-tauri/examples/bridge.rs`) itself. **The bridge has no
authentication. Never run it outside tests.**

### Adding a column type to the edit tests

`crates/core/tests/edit.rs` has a matrix of 46 types. Each is loaded, edited, edited again with a
stale original (which must conflict), and put back. Add a row to `matrix()` for a new type. This is
the test that found that `bool` and `inet` cannot be compared as `col::text`.

## Style

- `cargo fmt --all` and `cargo clippy --workspace --all-targets -- -D warnings` must pass.
- `pnpm typecheck` must pass (strict TypeScript).
- Write tests that would have failed before your change. A regression test beats a comment.
- Keep comments for *why*. The code says what.
- Prefer a plain function over an abstraction until there are two callers.

## Supported PostgreSQL versions

The project supports the versions the PostgreSQL project supports. As of this writing that is 15 to
18. When a version reaches end of life, remove it from `scripts/test-db.sh`, `scripts/test-all.sh`
and `.github/workflows/ci.yml`; when one is released, add it.
