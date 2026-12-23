# Milestone 0: what the spike found

The plan's spike asked three questions and set one exit test: "A 1 million-row query stays smooth and
cancels cleanly." This page records the answers, with the measurements they rest on.

Measured on an Apple Silicon Mac running macOS 27, against PostgreSQL in Docker on the same machine,
core numbers from **debug** builds. The same suites passed on PostgreSQL 15, 16, 17 and 18. These are
automated runs on one machine, not benchmarks; use them as orders of magnitude.

## 1. Can the app tell whether a session is inside a transaction?

**Not through the driver.** tokio-postgres 0.7.19 discards the status byte of every
`ReadyForQuery` message (`query.rs`, `simple_query.rs`), and the paging design needs it: a cursor
needs a transaction, and if the user already typed `BEGIN` the app must neither start nor end one.

**Solution:** `crates/core/src/sniff.rs` wraps the decrypted byte stream under the driver
(`Config::connect_raw` takes any stream), follows the message framing, and records the last
`ReadyForQuery` status: idle, in a transaction, or failed. It needs no extra round trips and writes
nothing to the server log (probing with `SAVEPOINT` would log an error each time).

Two subtleties the tests found:

- The driver reports a server *error* to the caller before the `ReadyForQuery` that follows it has
  been read, and the two can arrive in separate reads. Right after an error the status can be
  stale. The sniffer therefore also notes `ErrorResponse`, and the session waits for the matching
  `ReadyForQuery` (`TxStatusHandle::settled`) before deciding anything.
- Over TLS the raw stream is ciphertext. The sniffer sits on the *decrypted* side, inside the
  `TlsConnect` implementation, and the raw stream is passed through untouched.

Covered by `crates/core/tests/spike.rs::transaction_status_follows_the_server` and the TLS suite.

## 2. Can rows stream as text, and can a session be cancelled?

**Yes.** `Client::simple_query_raw` is public in 0.7.19 and yields rows incrementally as text;
`cancel_query_raw` sends a cancel request over a stream we open ourselves (a `connect_raw` client has
no socket configuration of its own, so `cancel_query` would do nothing).

One limitation: the simple protocol names columns but does not give their types. The runner prepares
each statement first (`Parse`/`Describe`) to learn them, which also validates the SQL early and gives
errors a position in the text as typed.

## 3. The exit test: a million rows, smooth, and a clean cancel

| Measurement | Result |
| --- | --- |
| First page of 1,000 rows (core, 1M-row query) | 36 to 43 ms |
| Slowest single page (core) | 8 to 16 ms |
| All 1,000,000 rows through the cursor (core, 4,000 batches) | 3.7 to 4.5 s |
| Cancel of a running `FETCH` (`pg_sleep(60)`) | statement stopped about 1 ms after the request |
| Session after cancel | idle, no open transaction, usable at once |
| First rows visible in the UI (real stack, 1M rows) | 136 to 256 ms |
| Worst frame gap while scrolling to the end of 1M rows, WebKit | 42 to 47 ms |
| Worst frame gap, same test, Chromium | 45 ms |
| Rows in the DOM at any time | fewer than 80 |
| Time to load all 1M rows into the UI while scrolling to the bottom | 21 to 24 s |

The last row is dominated by the UI asking for one page at a time as the end comes into view
(about 22 ms per page, including the HTTP round trip of the test bridge); it is not a stall, and the
worst frame gap stays under 50 ms throughout. Nobody needs a million rows in a grid, which is why the
design pages.

The UI measurements ran in WebKit and Chromium through `pnpm test:real`, which drives the real UI
against the real Rust core and a real database. WebKit is the engine behind macOS's WKWebView, but
the numbers were **not** taken inside the app's own window.

**The one part of the criterion not met:** the plan says to test the grid "on the oldest macOS you
support". Only one macOS version was available. The declared minimum, macOS 12, is untested.

## Smaller findings

- `SELECT ... INTO`, data-modifying CTEs and `FOR UPDATE` cannot (or should not) be cursors. The
  lexer classifies them, and a statement that turns out not to work as a cursor falls back to
  direct execution, inside a savepoint when the user has a transaction open.
- Statements that are not cursor-eligible stream directly; rows beyond 100,000 are read and dropped
  so the UI never drowns, and the result says so.
- A `COPY ... STDIN/STDOUT` cannot run through the simple-query path; it is refused with a message.
- Catalog of 1,000 tables with 12 columns each: 95 to 105 ms to load, 2.6 MB as JSON.
