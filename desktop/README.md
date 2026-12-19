# Witchup Desktop development preview

The Windows shell lets you choose a local folder, run a one-time inventory, cancel it, and inspect the latest results and local scan history. Content hashing is opt-in. Closing the window hides it. Use the tray to restore the window, pause new scans, cancel the current scan or quit. A second launch restores the first instance.

Open 本机监控 and choose 开启本次监控 to read aggregate Windows CPU, physical memory and process counts. CPU needs two samples. The view requests data every two seconds, marks data stale after six seconds and keeps up to 30 readings in memory. Leaving the view or hiding the window stops monitoring. A monitor subscription cannot inspect sessions, control processes or query remote devices.

## Build and test

Use Windows x64, MSVC, Windows SDK, WebView2, Rust stable with Cargo, Node and npm. From the repository root in PowerShell, build the Worker before the desktop host. The host embeds the SHA-256 of that local build. Rebuild the shell whenever the Worker changes.

```powershell
npm ci --prefix desktop/ui
npm --prefix desktop/ui run build
npm --prefix desktop/ui test
cargo build --locked -p witchup-file-worker
cargo build --locked -p witchup-desktop
cargo test --locked --workspace --all-targets -- --test-threads=1
cargo clippy --locked --workspace --all-targets -- -D warnings
```

Start the preview with `target/debug/witchup-desktop.exe`. Use a disposable folder first. Run the tests on an ordinary Windows account that can create a temporary AppContainer. A nested sandbox may reject this operation. The host refuses to fall back to an unrestricted process. The debug image pin verifies local build consistency. Distribution remains disabled pending trusted signing and installation checks.

To run the optional desktop smoke test, close the preview first. Run `cargo run --locked -p witchup-desktop --features smoke`. This build opens a real webview, checks the IPC handshake and tray, hides the window, scans synthetic data, launches a second instance and exits. Rebuild without the smoke feature for interactive use.

## Boundaries

- The webview requests a native picker. It cannot provide a scan path or executable. A selection authorizes one traversal. Known private roots, offline entries, links and sensitive file names are skipped. Unknown custom locations need explicit exclusions at the core boundary. Keep private data outside test roots.
- The host enumerates authorised directories and holds directory handles while descending. The [rf-win notices](core/THIRD_PARTY.md) describe the adapted Windows listing logic. The host supplies the independent Worker with file handles. By default they grant attributes only. A content read requires a hashing request and an eligible file.
- The Worker runs in a [less privileged AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer) with no capabilities. The host creates it suspended in a single-process job, verifies the token and job, records the launch and checks the grant. It provides only two inherited pipe handles. The binary protocol binds each fixed-size response to a job and sequence. A failed launch, invalid response or interrupted scan cannot publish a partial page.
- The local preview data directory contains witchup.db for scan receipts and historical totals, and inventory.db for rebuildable relative names and optional hashes. Startup reconciles unfinished scans without replay. File allocation is per path. Hard links may count more than once. Trends compare complete scans of the same volume, directory and exclusion set. If a volume goes missing, no inferred deletion is published.
- The preview does not install services, migrate daily data, delete files or dispatch tools. No cloud provider, account or remote connection is needed for inventory. Network paths and volume-wide USN enumeration remain unavailable in this strict traversal.

For the legacy comparison, build both probes with `cargo build --locked --example scan --example compare`. Follow the [fixture prerequisites](../validation/README.md) and add `--desktop` to the comparison command.

For a local throughput sample build `cargo build --locked -p witchup-core --example profile` and run `python -I validation/compare.py <vault-repo> --profile`. The driver reuses 512 files of 64 KiB for three trials. The legacy timer covers collection and optional hashing. The desktop timer includes startup, an isolated Worker, handle validation and SQLite publication. Page time includes the first core query. Working sets are sampled for the core probe and its owned child at progress boundaries. Shared pages can be counted twice. Cancellation is measured from revocation after 32 results to return. These are development observations without webview rendering.

The copy rehearsal requires the system temporary directory and the repository's target directory on separate local NTFS volumes. It uses disposable cache directories only. It checks CopyFile2, source and destination manifests, Junction creation, interruption and recovery from persisted records. There is no live switch command. The post-completion review tests use Git for Windows and generated repositories only. The review library expects trusted local Git and occupancy evidence and grants no removal authority.

The Task Coordinator stores local intent, receipt, evidence digests and acknowledgement state in the control database. Startup marks ambiguous interrupted work for reconciliation and reserves its workspace. Run `cargo test --locked -p witchup-core --test round` for the one-shot process fixture. The test uses an isolated child and a disposable effect file. Baseline identities and the successful delivery chain use synthetic evidence. The preview has no live model dispatcher, Hub reporter or proposal writer. Only trusted host code may supply scope, permission and evidence to the library.

The offline `installed` example accepts six pairs of locally selected executable paths and observed versions in Codex, DSH, Claude, Gemini, Antigravity and OpenCode order. Use `- -` for an unavailable tool. It records file identity and SHA-256 in memory, checks for replacement, and reports each entry independently. It never invokes a tool. Wrappers and paths through reparse points remain unverified. The segmented JSON tests use synthetic normalized events only. No account or native tool protocol is certified by these tests.

## Legacy staging rehearsal

Use the three pinned Git repositories as read-only source references, with Python and Node available for their fixture code. Pass the Vault, public Assistant and internal Assistant repository paths in that order. From the repository root run

```powershell
cargo build --locked --example migrate
python -X utf8 -I validation/migration.py <vault-repo> <public-repo> <internal-repo>
```

The driver generates two sets of sample files. It uses old storage functions, an in-memory acknowledgement callback and stubs for unrelated modules. The new importer stages selected fields in memory. It checks SQLite backups including a committed WAL row, file aliases, compressed history, rule conflicts, pending audit events, archived scopes and execution IDs shared by both legacy versions. The hold test restores into an independent temporary copy. Closing the rehearsal discards staging. This cannot switch an installation, transfer trust, replay a task or resume a session. The CurrentUser interop test checks a synthetic .NET preimage in Rust. It does not cover other Windows users.
