# Architecture

pgkrama is a Tauri 2 app: a Rust core owns every database connection and password, and a React UI
handles the editor, the schema browser and the grid. This page describes what is built. The plan it
grew from is `Postgres client for macOS architecture and roadmap.md`.

```
┌───────────────────────── web UI (React, TypeScript) ─────────────────────────┐
│ editor (CodeMirror) · schema browser · grid (virtualised) · review screen    │
│ zustand store · pure logic in src/lib (staging, completion, results)         │
└───────────────┬──────────────────────────────────────▲───────────────────────┘
   Tauri commands (JSON, camelCase)      row batches over a Tauri Channel
┌───────────────▼──────────────────────────────────────┴───────────────────────┐
│ src-tauri: commands.rs (thin)  →  api.rs (AppState: connections, tabs)       │
├───────────────────────────────────────────────────────────────────────────────┤
│ crates/core                                                                   │
│  session ── runs, pages, cancels      catalog ── schemas, tables, keys        │
│  edit ───── plan, apply, conflicts    store ──── SQLite (connections, history)│
│  splitter · sniff · tls · connect     credentials ── macOS Keychain           │
└───────────────┬───────────────────────────────────────────────┬──────────────┘
          tokio-postgres over TLS                      Keychain, SQLite file
┌───────────────▼──────────────┐
│ PostgreSQL 15 to 18          │
└──────────────────────────────┘
```

## Sessions

A **connection** is a saved set of settings. Opening one creates a *catalog session* and loads the
catalog. Every editor or table tab then gets its own *session*: one PostgreSQL connection, so `SET`,
temporary tables and open transactions behave as they do in `psql`. A table tab creates a second
*writer* session the first time it saves, with identical settings, so saving never disturbs the
cursor that is paging the grid. Before saving, the core checks that the two sessions format values
the same way (time zone, date style, `extra_float_digits`, ...), because edits compare original
values as text.

## Running a statement (`crates/core/src/session.rs`)

1. The script is split by the lexer in `splitter.rs`. It tracks quotes, comments (nested), dollar
   quoting, parentheses and `BEGIN ATOMIC` bodies, so a semicolon inside any of them does not split.
2. The statement is classified. A plain `SELECT`, `WITH`, `VALUES` or `TABLE` that does not contain
   `INTO`, a data-modifying CTE or `FOR UPDATE` is **cursor-eligible**.
3. The statement is prepared to learn its column types; the simple protocol returns only names.
4. **Cursor path.** If the session is idle the runner opens a transaction of its own; if the user has
   one open, the cursor lives inside it (behind a savepoint, so a failed `DECLARE` does not abort it).
   `DECLARE ... NO SCROLL CURSOR`, then `FETCH FORWARD 1000` through the simple protocol, which
   returns text. When fewer than 1,000 rows come back the cursor is closed and the runner's
   transaction committed. An idle cursor is closed after a minute.
5. **Direct path.** Everything else streams. Rows past 100,000 are read and dropped.
6. Progress and rows go to an `EventSink`; the Tauri layer forwards them over a `Channel`.
7. A new statement, or closing the tab, ends the previous cursor. A cancel request is sent over a new
   connection and only if a statement is running, so a late cancel cannot hit the next statement.

The transaction status needed in step 4 comes from `sniff.rs`; see [spike-results.md](spike-results.md).

## Editing (`crates/core/src/edit.rs`)

```
grid edits ─► staging (UI, pure)  ─►  plan()  ─►  review screen  ─►  apply()
                                      │ SQL text with $n         │ BEGIN; SET LOCAL lock_timeout
                                      │ bound parameters         │ each statement must return 1 row
                                      │ hash of both             │ else ROLLBACK + conflict + current row
                                      └─ display SQL (literals)  └ COMMIT, then re-read the saved rows
```

- `plan` is a pure function of the changes and the catalog, so what is reviewed is what runs; `apply`
  refuses if the plan hash differs from the reviewed one.
- Each update matches the primary key **and** the original value of every changed column. The
  comparison is `col::text IS NOT DISTINCT FROM $n::text`, which also covers types with no equality
  operator such as `json`. **That is wrong for some types**: `true::text` is `true` while the server
  prints `t`; `inet::text` adds `/32`; `char(n)` loses its padding. The catalog records, per column,
  whether `col::text` equals the server's output (`text_exact`, from `pg_cast`); columns where it does
  not are compared by value (`col IS NOT DISTINCT FROM $n::text::type`). A test edits 46 types to
  prove there is no false conflict.
- Identifiers and type names are produced by the server (`quote_ident`, `format_type` with
  `search_path = pg_catalog`, which schema-qualifies every non-built-in type).
- Saved rows are re-read through the same text path as the grid, so the grid shows exactly what is
  stored.

## Catalog (`crates/core/src/catalog.rs`)

One read-only, repeatable-read transaction loads relations, columns, primary and foreign keys and enum
labels. 1,000 tables load in about 100 ms. It is cached per open connection and reloaded after any
`CREATE`, `ALTER`, `DROP` or `DO` the app runs (the UI is told with a `catalog-changed` event) or on
demand. Fields used to build SQL (`qname`, `typeSql`, `textExact`) are never sent to the UI.

## The UI (`src/`)

- `api/backend.ts` is the interface to the core. Implementations: `tauri.ts` (the app), `http.ts`
  (the test bridge), `mock.ts` (fake, for development and fast UI tests).
- `lib/results.ts` folds the event stream into a `ResultSet`; `lib/rowStore.ts` holds rows in a plain
  array and notifies React at most once per frame, so a million rows are never copied.
- `lib/staging.ts` is the staged-edit model: edits, deletes and inserts, as immutable values. It
  produces the request for the edit engine and the text of the review screen.
- `lib/completion.ts` reads the `FROM` and `JOIN` clauses of the statement the caret is in and
  completes through aliases; the editor merges it with CodeMirror's keyword list.
- `components/Grid.tsx` is virtualised with TanStack Virtual: only visible rows exist in the DOM.
  Values are always drawn as text.

## IPC shape

Command arguments are camelCase (Tauri's default for command parameters); results are the serde
structs of the core, also camelCase. Streaming commands take a `Channel`; events are tagged
`{"event": "rows" | "columns" | "statementDone" | ...}`. `src/api/types.ts` mirrors them by hand, and
`src-tauri/tests/ipc.rs` fails if the names or shapes drift.

## Local data

`~/Library/Application Support/dev.pgkrama.app/pgkrama.db` (SQLite, WAL): saved connections (without
passwords), query history (capped at 20,000 rows), saved queries. Passwords are in the login Keychain
under the service `dev.pgkrama.app`, one item per connection ID.
