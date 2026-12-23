# Security model

What the app defends, how, and what is not covered. The tests named here are the evidence.

## Passwords

- Stored only in the macOS login Keychain (`dev.pgkrama.app`, account = connection ID).
- A password travels from the connection form to Rust once, and goes straight into the Keychain. The
  UI afterwards sees `hasPassword: true` and nothing else.
  Test: `src-tauri/tests/ipc.rs` and `e2e-real` scan every response for the password.
- Rust reads the Keychain when a connection is opened, and keeps the password in process memory for
  as long as the connection is open, so new tabs do not ask again.

## The network

- TLS uses rustls with the system trust store, or only the CA file you give, like libpq's
  `sslrootcert`.
- Modes: **verify the certificate and host name** (the default for any host not on your machine),
  verify the certificate only, encrypt without verifying (a visible opt-out with a warning), off
  (warned when the host is not local).
  Test: `crates/core/tests/tls.rs` checks each mode against a server whose certificate is valid for
  `localhost` only: untrusted issuer, wrong host name, trusted CA, and refusal when TLS is required
  but the server has none.

## The window

- Content security policy: `script-src 'self'`, no remote content, no framing, `object-src 'none'`.
  `style-src` allows `'unsafe-inline'` because CodeMirror injects style elements. No script can be
  injected inline.
- Tauri's capability system grants the window the commands it needs and a few plugin permissions
  (file picker, clipboard write, window state). Only the app's own origin may call the commands:
  `a_page_from_another_origin_cannot_call_commands` fails if that ever changes.

## Untrusted data

Database contents are untrusted input.

- The grid, the detail panel and the review screen render **text**. Nothing from the database is
  ever interpreted as markup.
- SQL the app generates takes identifiers from the catalog and values as bound parameters. The SQL
  shown for review inlines values with a `quote_literal` equivalent, and a test runs each displayed
  statement to prove it is valid and affects one row.
  Test: `awkward_text_survives_the_round_trip_exactly` (quotes, backslashes, `$$`, an injection
  attempt, emoji, 200 KB).

## Safety rails for editing

- Only tables with a primary key, opened from the schema browser, can be edited.
- Every change is checked against the row as loaded; a mismatch (or any statement touching other than
  exactly one row) rolls the whole batch back. A transaction that waits for a lock more than 15
  seconds gives up, and the wait can be cancelled.
- Production connections are labelled in the toolbar and on the review screen, and the save button is
  red.
- **Read-only mode is advisory.** It starts sessions with `default_transaction_read_only = on`, which
  guards against accidents but which SQL can switch off. Real protection is a read-only database
  role. The UI says so.

## What is stored on disk

The SQLite file is **not encrypted**. It holds connection settings (host, database, user), saved
queries, and the history of statements you ran, which can contain sensitive literals. History can be
cleared in the app, and is capped. Passwords are not in it.

## Test tooling

`src-tauri/examples/bridge.rs` exposes the application API over HTTP for browser tests. It has no
authentication. It binds to 127.0.0.1 and accepts requests only from the UI dev server's origin, but
it must never be run outside tests, and it is not part of the app bundle.

## Not covered yet

- **Builds are not signed or notarized**, so there is no integrity guarantee for a downloaded build
  until the release pipeline in [releasing.md](releasing.md) has run.
- `cargo audit` and `pnpm audit` have not been run. Cargo and pnpm lockfiles are committed.
- No SSH tunnels (planned), no client certificates, no `scram-sha-256-plus` channel binding.
- Memory is not scrubbed after use.
