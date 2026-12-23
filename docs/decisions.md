# Decisions the plan left open

The plan ended with four open questions. They were settled with working defaults so the build could
proceed; each is a maintainer's call and cheap to change.

| Question | Decision | To change it |
| --- | --- | --- |
| What is the project called? | **pgkrama**, the name of the repository directory. The bundle identifier is `dev.pgkrama.app` and the Keychain service uses the same string. | Rename in `src-tauri/tauri.conf.json`, `src-tauri/src/api.rs` (`KEYCHAIN_SERVICE`) and the crate names. Changing the identifier orphans saved passwords in the Keychain, so decide before anyone relies on it. |
| MIT, Apache 2.0, or both? | **Both**, `MIT OR Apache-2.0`, the Rust ecosystem's convention. | `LICENSE-*`, `license` in the manifests. |
| What is the oldest macOS to support? | **macOS 12 (Monterey)**, set in `bundle.macOS.minimumSystemVersion` and as the Vite build target (`safari15`). | It is untested on anything but a recent macOS; see [spike-results.md](spike-results.md). |
| Why build this instead of contributing to Tusker? | **Not answered.** The plan says to try Tusker before writing code, and that has not been done here. | This is the maintainer's decision. |

The plan also asked to "recheck signing status before quoting" the competitor table. Nothing in this
repository quotes it.
