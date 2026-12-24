# pgkrama

An open-source PostgreSQL client for macOS where **row edits cannot silently damage data**.

Edits are staged in the grid, shown to you as the exact SQL, and applied in one transaction that
rolls back unless every statement changed exactly one row. If someone else changed a value you
edited, nothing is saved and you see what is in the database now.

![Table view with staged changes](docs/images/table-view.png)

> **Status: version 0.1, built from the plan in this repository.** The core, the editor, the table
> view and row editing work and are tested against PostgreSQL 15 to 18. What is *not* done yet is
> listed under [Not done yet](#not-done-yet): most importantly there is no signed and notarized
> build, so you build it yourself for now.

## What it does

- **Saved connections** with the password in the macOS Keychain. Production connections are
  labelled in the toolbar and on the review screen.
- **TLS that verifies by default** for any host that is not on your machine, with a visible,
  warned opt-out per connection.
- **SQL editor** (CodeMirror 6) with tabs. ⌘↩ runs the statement at the cursor, found with a lexer
  that understands quotes, comments, dollar-quoting and `BEGIN ATOMIC`, never by splitting on
  semicolons. Run, cancel, history, saved queries.
- **Results that stream.** A plain `SELECT` is paged through a server-side cursor, 1,000 rows at a
  time, so a million-row result starts appearing in a fraction of a second and scrolls
  smoothly. The cursor is closed after a minute idle because an open transaction holds back vacuum.
  Values stay text end to end, so large integers and numerics are never rounded.
- **Schema browser and autocomplete** from `pg_catalog`. `select o.st| from orders o` completes
  `status` even though the `FROM` clause comes after the caret.
- **Row editing** in tables opened from the browser, if they have a primary key:

  1. edits are staged and marked, nothing is sent;
  2. ⌘S shows the exact SQL;
  3. everything runs in one transaction with bound parameters;
  4. each update matches the primary key **and** the original value of every column it changes;
  5. if any statement does not affect exactly one row, the transaction rolls back and the conflict
     is shown with the row as it is now.

  ![Review screen](docs/images/review.png)

- **Open anything** (⌘P): tables, views, saved queries and actions.

## Build and run

You need macOS, Xcode command line tools, [Rust](https://rustup.rs) (stable), Node 22 or newer and
[pnpm](https://pnpm.io).

```sh
pnpm install
pnpm tauri dev                          # run the app with hot reload
pnpm tauri build                        # a release .app and .dmg in target/release/bundle
```

The first build compiles Tauri and takes a few minutes.

### Keyboard

| Key | Does |
| --- | --- |
| ⌘P | Open anything |
| ⌘↩ / ⇧⌘↩ | Run the statement at the cursor / run everything (or the selection) |
| ⌘. | Cancel the running statement |
| ⌘T / ⌘W | New query tab / close the tab |
| ⌘S | Table: review changes. Query: save the query |
| ⌘I | Add a row |
| ⌘C / ⇧⌘C | Copy the selected cell / the whole row as tab-separated text. Edit → Copy copies the cell |
| ↩, F2, or just start typing | Edit the selected cell (tables, and query results that select one table's rows including its primary key) |
| Space | Show or hide the row details |
| Delete | Mark the selected row for deletion |
| ⌘R | Reload the table |
| ⌘1 … ⌘9, ⇧⌘[ / ⇧⌘] | Switch tabs |

Shortcuts follow the key you press, not the character your layout types, so they keep working
when a non-Latin layout such as Khmer is active.

## Tests

```sh
pnpm install
scripts/test-all.sh          # Rust tests on PostgreSQL 15, 16, 17 and 18, and TLS (needs Docker)
pnpm test                    # unit tests of the front end
pnpm test:ui                 # the UI in WebKit and Chromium against a fake backend
pnpm test:real               # the UI against the real Rust core and a real database
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how the pieces fit and what each suite proves, and
[docs/](docs/) for the architecture, the security model and what the spike found.

## Not done yet

Be clear about these before relying on the app:

- **No signed and notarized release.** That needs an Apple Developer membership. The pipeline is
  written ([docs/releasing.md](docs/releasing.md)) and its non-Apple parts were run locally (release
  build, `.dmg`, a signed update archive with a throwaway key), but Developer ID signing,
  notarization and the GitHub workflows have never run. A downloaded build would be blocked by
  Gatekeeper. Build from source. The in-app "Check for updates" exists but has never updated a real
  release.
- **Only tested on one macOS version.** macOS 12 is the declared minimum, but development and
  every test happened on a recent release. The plan asks for the grid to be tested on the oldest
  supported macOS; that remains to be done by someone with an older Mac or a VM.
- **The grid has not been tried by a person on a very large real database.** The numbers in
  [docs/spike-results.md](docs/spike-results.md) come from automated runs.
- Later, as planned: SSH tunnels, query plans, import and export (`COPY ... STDIN/STDOUT` is
  refused with a clear message), Windows and Linux builds, other databases. Editing query results
  that combine tables or are computed, and editing primary key columns, are not supported.
- Known limitation: the grid keeps the loaded rows in memory, and one very large cell is not
  truncated.

## License

Dual-licensed under either of [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
