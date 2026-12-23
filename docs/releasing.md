# Releasing

The plan's last milestone: "Signing, notarization, auto-update. Done when a new user installs it with
no security workaround."

## What has been verified, and what has not

| Step | Status |
| --- | --- |
| Release profile build (`pnpm tauri build`): `.app` 12 MiB and `.dmg` 5 MiB | built locally, works |
| Release build with the updater compiled in (`--features updater`), producing `pgkrama.app.tar.gz` and a `.sig` | built locally with a **throwaway** key, which was then deleted |
| Update check in the UI degrades to "Updates are not available in this build" without the updater | yes (it is the normal debug/browser case) |
| **Developer ID signing and notarization** | **never run.** It needs an Apple Developer Program membership (paid). Until it has run, Gatekeeper blocks a downloaded build and the milestone's exit test is **not met**. |
| `.github/workflows/release.yml` on GitHub | **never run**, as is `ci.yml`: workflows cannot be tested before the repository is pushed. Expect to fix small things on the first run. |
| An update installed over a real previous release | not done: there is no release yet. |

## One-time setup

1. **Apple Developer Program.** Join, then create a *Developer ID Application* certificate. Export it
   from Keychain Access as a `.p12` with a password.
2. **GitHub repository secrets** (Settings, Secrets and variables, Actions):

   | Secret | Value |
   | --- | --- |
   | `APPLE_CERTIFICATE` | `base64 -i certificate.p12` |
   | `APPLE_CERTIFICATE_PASSWORD` | the `.p12` password |
   | `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)`, as printed by `security find-identity -v -p codesigning` |
   | `APPLE_ID` | the Apple ID used for notarization |
   | `APPLE_APP_SPECIFIC_PASSWORD` | an app-specific password for that Apple ID (appleid.apple.com) |
   | `APPLE_TEAM_ID` | the ten-character team ID |
   | `TAURI_SIGNING_PRIVATE_KEY` | the **contents** of the updater private key (next step) |
   | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password, if you set one |

3. **The updater key pair.** This is separate from Apple signing: it makes the app install only updates
   signed by this project.

   ```sh
   pnpm tauri signer generate -w ~/.tauri/pgkrama-updater.key
   ```

   Put the **private** key in the secret above and keep a backup somewhere safe. **If it is lost, no
   installed copy can ever be updated again.** Put the **public** key (the `.pub` file's contents, not
   secret) in the repository *variable* `UPDATER_PUBLIC_KEY`; the workflow writes it into
   `src-tauri/tauri.release.conf.json`.
4. **Check `src-tauri/tauri.release.conf.json`:** the update endpoint must point at your repository's
   releases. It is set to `https://github.com/CyrilleLyam/pgkrama`; change it if the repository moves.
5. **Decide the bundle identifier before the first release.** `dev.pgkrama.app` is also the Keychain
   service name; changing it later orphans every saved password.

## Cutting a release

1. Set the version in `package.json`, `src-tauri/tauri.conf.json` and `[workspace.package]` in
   `Cargo.toml`.
2. `git tag v0.1.0 && git push origin v0.1.0`.
3. The workflow builds Apple Silicon and Intel, signs, notarizes, and drafts a GitHub release with the
   `.dmg`, the update archives, their signatures and `latest.json`.
4. Download the `.dmg` **through a browser** on a second Mac (that adds the quarantine flag a real user
   has), install, and open it. Then publish the draft.

## Verifying a signed build

```sh
codesign --verify --deep --strict --verbose=2 pgkrama.app
spctl --assess --type execute --verbose pgkrama.app     # expect: accepted, source=Notarized Developer ID
xcrun stapler validate pgkrama.app                       # expect: The validate action worked!
```

The exit test is human: a clean Mac, a browser download, a double-click, and no "Open Anyway" trip
through System Settings.

## What was run to get the "verified" rows

```sh
pnpm tauri build                                         # .app and .dmg
pnpm tauri signer generate --ci -w /tmp/test.key          # throwaway
TAURI_SIGNING_PRIVATE_KEY="$(cat /tmp/test.key)" \
  pnpm tauri build --bundles app --config <release config with the .pub inside> -- --features updater
```

## Known noise

On some machines the build prints `stripping debug info with rust-objcopy failed ... libLLVM.dylib`.
That is the local Rust toolchain missing a library for `rust-objcopy`; the build still succeeds.
`rustup component remove llvm-tools; rustup component add llvm-tools` usually fixes it.
