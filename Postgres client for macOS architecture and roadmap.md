# Postgres client for macOS: architecture and roadmap

Dec 22, 2026 · @Seanglay

The app is an open-source Tauri 2 client: a Rust core owns every database connection, and a web UI handles the editor, schema browser and editable results grid.

## Scope and positioning

Version 1 should win on trust: signed builds and row edits that cannot silently damage data. Features alone will not set it apart, because this space is already crowded.

| Existing client | Already has | Gap |
| --- | --- | --- |
| [Tusker](https://github.com/18jad/tusker) (Tauri, React) | Schema browser, autocomplete, inline editing, staged changes | Not signed with an Apple certificate |
| [ide99](https://awesome.ecosyste.ms/projects/github.com%2Fexzvor%2Fide99) (Tauri) | Broad IDE: query plans, health checks, migrations | Builds unsigned; page does not mention row editing |
| [Searchlight](https://raw.githubusercontent.com/ravelantunes/Searchlight/main/README.md) (native Mac) | Language-server autocomplete, SSH tunnels, row inserts | Not notarized |

Tusker is the closest match to this plan. Try it before writing code: contributing there may serve you better than starting again.

**In version 1:** saved connections, SQL editor with tabs, run and cancel, results grid, schema browser, autocomplete, row editing.

**Later:** SSH tunnels, query plans, import and export, Windows and Linux builds, other databases.

## Architecture

*Diagram: Only the Rust core touches the database and passwords (App architecture: web UI, Rust core, external services)*

+ Web UI (React)
  + SQL editor · CodeMirror, autocomplete, · run, cancel, history
  + Schema browser · Schemas, tables, columns; · opens a table for editing
  + Results grid · Virtualised rows, · staged cell edits
+ Rust core
  + Query runner · Runs, pages, cancels; · one session per tab
  + Catalog · Tables, columns, keys; · cached per database
  + Edit engine · Builds SQL to review; · one transaction
  + Credentials · Read only when · connecting
+ Postgres server · Tab sessions, plus one shared catalog connection
+ macOS Keychain · Stores passwords
+ Web UI (React) → Rust core: Tauri commands
+ Rust core → Web UI (React): row batches over a channel
+ Query runner → Postgres server: over TLS
+ Catalog → Postgres server
+ Edit engine → Postgres server
+ Credentials → macOS Keychain

The UI sends commands and receives rows; every connection, query and password read happens in Rust.

## Interface

The layout follows TablePlus conventions, with its own visual identity: schema sidebar on the left, tabs and a dense grid in the middle, row details on the right. See the [screen designs](https://claude.ai/artifact/9UCJkKZvRdv38Q5NNRVwJt).

- **Shortcuts match TablePlus where they overlap:** ⌘S for changes, ⌘P to open anything, ⌘I to add a row, Space for row details.
- **One deliberate difference:** ⌘S opens a review of the SQL before anything is saved.
- **Production connections stay labelled** in the toolbar and on the review screen.

## Technology choices

Each pick favours the well-trodden option, so contributors can get started quickly.

| Part | Choice | Why |
| --- | --- | --- |
| App shell | Tauri 2 | Uses the system WebKit, so the app stays small |
| Postgres driver | [tokio-postgres](https://docs.rs/crate/tokio-postgres/0.7.17/source/src/client.rs) | Streams rows, returns values as text through the simple protocol, and supports cancelling |
| UI | React and TypeScript | Largest pool of contributors |
| SQL editor | CodeMirror 6 with [lang-sql](https://github.com/codemirror/lang-sql) | Has a PostgreSQL dialect and schema-based completion built in |
| Results grid | TanStack Virtual with your own cells | Full control over editing, selection and copy |
| Passwords | macOS Keychain, through the `keyring` crate | Nothing secret on disk |
| Local data | SQLite | Query history and saved queries |
| License | MIT or Apache 2.0 | Few barriers to use or contribution |

SQLx is the main driver alternative. Its strength is checking queries at compile time, which does not help when users type the SQL.

## Key designs

### Running queries

- **One connection per editor tab.** `SET`, temporary tables and open transactions then behave as they do in `psql`. A separate shared connection loads the catalog.
- **Run the statement at the cursor.** Split SQL with a lexer that understands quotes, comments and dollar-quoting, never on bare semicolons.
- **Page large reads with a server-side cursor.** Wrap a plain `SELECT` in `DECLARE CURSOR` and fetch 1,000 rows at a time. Close it after a short idle period, because an open transaction holds back vacuum.
- **Stream other statements directly.** Cursors do not accept `INSERT … RETURNING` or CTEs that modify data.
- **Keep values as text.** Large integers, numerics and custom types then reach the grid without JavaScript rounding them.
- **Send rows in batches over a [Tauri channel](https://v2.tauri.app/develop/calling-rust/).** Tauri recommends channels for streaming; ordinary command results are serialized to JSON.

### Autocomplete

Load schemas, tables, columns and keys from `pg_catalog` on connect, then feed them to CodeMirror’s schema completion. Refresh after any DDL the app runs, and on demand. Add your own completion source for CTE names and `search_path`. Postgres Language Server, which Searchlight uses, is the upgrade path if this proves too shallow.

### Row editing

Version 1 allows edits only in a table opened from the schema browser, and only if it has a primary key. Editing arbitrary query results can follow.

1. Edits are staged in the grid and marked, with nothing sent yet.
2. The user reviews the exact SQL.
3. The app applies everything in one transaction, using bound parameters.
4. Each update matches on the primary key and on the original value of every changed column.
5. If any statement does not affect exactly one row, the app rolls back and shows the conflict.

```sql
UPDATE public.users
SET email = $1::text::citext
WHERE id = $2::text::bigint
  AND email::text IS NOT DISTINCT FROM $3::text
RETURNING *;
```

Types and quoted identifiers come from the catalog. Comparing as text also covers types with no equality operator, such as `json`. Load and save on the same session, so date and time zone formats match.

### Security

- The web UI never receives a stored password. It passes a connection ID, and Rust reads the Keychain.
- Verify TLS certificates by default for remote hosts, with a visible opt-out per connection.
- Offer a read-only mode per connection using `default_transaction_read_only`. It guards against accidents, but SQL can turn it off, so real protection needs a read-only database role.
- Render cell values as plain text only, with a strict content security policy. Database contents are untrusted input.

## Roadmap

*Diagram: Row editing waits until reading is solid (Roadmap: five milestones, each with an exit test)*

+ Milestone · Build · Done when
+ Stream rows from Rust to the grid; · 0. Spike · prove that paging and cancel work · A 1 million-row query stays · smooth and cancels cleanly
+ Saved connections, Keychain, TLS, · 1. Query · editor tabs, run, cancel, history · You use it daily for reads · instead of your current client
+ Schema tree, table view with filter and · 2. Browse · sort, autocomplete from the catalog · Aliased columns complete on · a 1,000-table database
+ Staged inserts, updates and deletes, · 3. Edit · SQL review, conflict detection · Tests prove each edit changes · one row or rolls back
+ Signing, notarization, auto-update, · 4. Release · docs and a contributor guide · A new user installs it with · no security workaround
+ Stream rows from Rust to the grid; → Saved connections, Keychain, TLS,
+ Saved connections, Keychain, TLS, → Schema tree, table view with filter and
+ Schema tree, table view with filter and → Staged inserts, updates and deletes,
+ Staged inserts, updates and deletes, → Signing, notarization, auto-update,

Milestones follow order, not dates. Start the public repository at milestone 1, and set up signing early in milestone 2 so certificate problems do not delay the release.

## Risks and open questions

| Risk | Response |
| --- | --- |
| The grid stutters on wide or long results | Test this first, in the spike, on the oldest macOS you support |
| The driver may not expose whether a session is inside a transaction | Check in the spike; the paging design depends on it |
| An edit damages data | Run integration tests against every Postgres version the project still supports |
| Unsigned builds scare users away | Budget for a paid Apple Developer membership before the public release |

- [ ] Why build this instead of contributing to Tusker?
- [ ] What is the project called?
- [ ] What is the oldest macOS version to support?
- [ ] MIT, Apache 2.0, or both?

## Sources

Project pages describe each client as of the copy retrieved, so recheck signing status before quoting it. Choices without a link are engineering judgment.

- [Tusker README](https://github.com/18jad/tusker)
- [ide99 project listing](https://awesome.ecosyste.ms/projects/github.com%2Fexzvor%2Fide99)
- [Searchlight README](https://raw.githubusercontent.com/ravelantunes/Searchlight/main/README.md)
- [tokio-postgres 0.7.17 client source](https://docs.rs/crate/tokio-postgres/0.7.17/source/src/client.rs)
- [Tauri: calling Rust from the frontend](https://v2.tauri.app/develop/calling-rust/)
- [CodeMirror lang-sql](https://github.com/codemirror/lang-sql)
