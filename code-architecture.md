# Code Architecture

This document defines the module boundaries, FFI and TLS contracts, persistent format guarantees, quality and API-parity gates, CI routing, and immutable release pipeline for `pin-glide-receiver-core`.

Authoritative decisions originate from the cross-track design map in [`BuddyLabsCo/pin-glide-windows#143`][map] ([research #144][research], [FFI and release contract #145][contract], [repository architecture and CI/release pipeline #146][repo-arch]).

Initial clean import provenance: `BuddyLabsCo/pin-glide-windows@b6cf3e4c4ab827f8a47eaa583982906316267cb3`.

## 1. Runtime shape and cross-platform host contract

One `Core` instance runs per host process and owns its private multi-threaded Tokio runtime, background pairing and reception workers, and typed event queue. The host owns UI rendering, OS events, local storage directory paths, secret protection primitives, and clipboard operations.

- **Secret protection (`Storage` / `SecretProtector`)**: `Storage` accepts a directory path and `Arc<dyn SecretProtector>` (keeping a `Storage::from_fns` helper for Rust hosts). Over FFI, `receiver-core-ffi` exposes `#[uniffi::export(foreign)] pub trait SecretProtector: Send + Sync` and wraps unprotected plaintext bytes returned from foreign hosts in `Zeroizing<Vec<u8>>` immediately inside Rust.
- **Wake-and-drain event loop and connectivity**: Core keeps a synchronous pull model with no cross-FFI async futures. Hosts provide `#[uniffi::export(foreign)] pub trait EventWaker: Send + Sync { fn wake(&self); }`, drain typed events via `Core::next_event()`, read state via `Core::snapshot()`, submit actions via `Core::submit(command)`, and report power and network changes via `ConnectivitySource` (`set_suspended(bool)`, `improved()`).
- **Explicit teardown**: `Core::stop()` stops settings, cancels pairing and reception, joins worker threads, flushes accepted cleanup intents, and releases the runtime. Hosts invoke `Core::stop()` explicitly on shutdown (e.g., `NSApplicationDelegate.applicationWillTerminate` on macOS) and must never call `Core::stop()` from inside a foreign callback.
- **Session lock state and epoch**: `PairingSettings` uses `Arc<dyn SessionStateProvider>`, bridged over FFI as a fast, non-reentrant callback `unlocked_epoch() -> Option<u64>` paired with `Command::SessionLocked` and `Command::SessionUnlocked { epoch }`. Core never holds its internal mutex across FFI callbacks; foreign hosts clear their local atomic epoch before submitting `SessionLocked`. `Commands::update_session` stays in the `rust-only` allowlist for Rust hosts; `test_code` is excluded from production FFI.
- **Portable FFI data types**:
  - **QR code**: `PairingOperation::qr()` exposes `QrMatrix { width: u32, modules: Vec<u8> }` plus `remaining_seconds: u64` over FFI so Core remains the single source of truth for QR payload JSON and error-correction encoding while hosts render vector graphics.
  - **`PopupSource`**: Exposed as a UniFFI object embedded in `ReceivedSms` and `PopupUpdate` (`order()`, `is_active()`, `is_paired()`, `closed()`), preserving `Arc`-based liveness cleanup and stale-event filtering alongside `Command::PopupClosed { order, reason }`.
  - **`LatestOtp`**: Exposed over FFI as a lock-free handle (`code()`, `order()`, `is_current()`) without holding `Mutex<Inbox>` across FFI; `LatestOtp::with_current` stays in the `rust-only` allowlist for Rust hosts.
  - **Sender rename**: `rename_sender` accepts UTF-8 `String` over FFI with the same trimming, 40-character limit, case-insensitive deduplication, and `SenderNameError` variants as the Rust surface; Rust hosts retain UTF-16 validation on the Rust API.
  - **Structured errors**: Expose `CreateError`, `SenderNameError`, and `CoreError` (`Stopped`, `InvalidInput`, `InvalidData`, `WouldBlock`, `NotFound`, `Io`).
  - **Future Android TLS hook**: Reserve a platform-specific initialization hook for `rustls_platform_verifier::android::init_with_env` in the future Android wrapper.
- **Core behavioral invariants**:
  - Pending enrollment takes precedence over committed registration at startup; unreadable storage produces a retryable result without mutating either registration record.
  - First use, QR refresh after a terminal pairing result, replacement, and Receiver recovery are explicit host actions.
  - Pairing (`new_receiver`, `add_sender`, `recover_receiver`) binds sessions to mode, Receiver, ID, and expiry (capped at five minutes and the earlier of session and B deadlines), stages provisional keys before confirmation, rolls back failed attempts cleanly, and completes enrollment on the first authenticated Delivery WebSocket upgrade.
  - Delivery validates v2 frames, reserves authentication queue capacity before sending Receipts, holds pending add-Sender traffic with isolated capacity, checks Pairing and Sender IDs before removal and authenticated Receiver ID before revocation, and publishes `Ready` only when connected with at least one usable active Pairing and Sender identity index.
  - HTTP `401`/`403` on Delivery upgrade or add-Sender creation, and Delivery Close `1008`, reject the authorizing R immediately before reading HTTP error bodies or sending close replies, journaling rejection while preserving Pairings for explicit recovery or replacement.
  - AI extraction screens authenticated Originals once (maximal run of 4–8 ASCII alphanumerics containing a digit), applies separate three-second timeouts for Built-in credential acquisition and inference, reuses host-protected temporary Built-in credentials only with more than 30 seconds remaining, cancels work on AI disable, authority loss, dismissal, expiry, eviction, or Core stop, and updates `LatestOtp` in `(source_time, arrival_sequence)` order.
  - Locked-session arrivals still receive Receipts, authentication, and extraction; at most one advancing Unlock Candidate survives per locked interval and appears on unlock after in-flight extraction settles under original stage deadlines.
  - Ordinary snapshots exclude message text, OTPs, keys, and credentials.

## 2. Repository layout and versioning

```text
Cargo.toml                  # 4-member workspace, resolver = "3", [workspace.package].version
Cargo.lock                  # Committed lockfile governing all workspace builds
CHANGELOG.md                # Release notes updated by auto-release PRs
README.md                   # Consumer verification and local development guide
code-architecture.md        # This architecture and contract reference
GLOSSARY.md                 # Canonical domain terms (no implementation details)
AGENTS.md                   # Agent entry instructions and context pointers
rust-toolchain.toml         # Pinned Rust 1.99.1 (clippy, rustfmt, profile = "minimal")
rustfmt.toml                # max_width = 100, Unix newlines, 4 spaces
clippy.toml                 # cognitive-complexity-threshold = 25
deny.toml                   # RustSec advisory policy
crates/
├── receiver-core/          # #![forbid(unsafe_code)], portable Core library and tests
│   ├── src/
│   │   ├── lib.rs
│   │   ├── process.rs      # Runtime, commands, snapshots, events, shutdown
│   │   ├── storage.rs      # Storage capabilities, SecretProtector, atomic JSON helpers
│   │   ├── settings.rs     # Core AI settings persistence
│   │   ├── registration/   # Registration, Sender names, staged enrollment, cleanup journal
│   │   ├── service/        # Shared HTTPS/WSS client, Pairing sessions, Delivery worker
│   │   ├── pairing/        # Pairing state, QR payload/matrix, key confirmation
│   │   └── delivery/       # Decryption, validation, screening, LatestOtp
│   └── tests/
│       ├── support/        # Loopback HTTPS/WSS peer and synthetic test fixtures
│       └── fixtures/       # Loopback test CA (ca.pem) and rustls PEM server cert/key
└── receiver-core-ffi/      # UniFFI 0.33.x facade (staticlib + rlib), api-parity.json, FFI tests
generated/
├── http-client/            # pin-glide-http (OpenAPI Generator 7.27.0, default rustls)
└── wss-models/             # pin-glide-wss (AsyncAPI Parser 3.6.6 + Modelina 5.10.1)
scripts/
├── contracts/              # service.lock.json, generate.mjs, package.json, package-lock.json
├── ffi/                    # build-apple.mjs (--release and --debug local SPM)
├── quality/                # tools.lock.json, install-tools.mjs, check.mjs, changes.mjs, tests
└── release/                # auto-release-pr.mjs, release-eligibility.mjs, release-publication.mjs, tests
docs/
└── agents/                 # issue-tracker.md, triage-labels.md, domain.md
.github/
└── workflows/              # ci.yml, auto-release-pr.yml, release.yml
```

- **Single release version source**: Root `Cargo.toml` defines `[workspace.package].version` (`edition = "2024"`, `rust-version = "1.99.1"`, `publish = false`). Both `receiver-core` and `receiver-core-ffi` set `version.workspace = true` so their versions evolve in strict lockstep (`v0.1.0` during dual-host stabilization, promoted to `v1.0.0` for strict SemVer). The two `generated/*` crates carry the pinned `pin-glide-service` contract version (`1.0.4`).
- **File discipline**: Use `snake_case` Rust filenames organized by responsibility. Keep every handwritten `.rs` file in `crates/receiver-core` and `crates/receiver-core-ffi` within **500 physical lines**.

## 3. Module, FFI, and TLS rules

- **`receiver-core` safety and isolation**: Enforces `#![forbid(unsafe_code)]`, has zero UniFFI or FFI dependencies, and keeps zero OS-specific code in production `src/`. Retains `development-transport` and `test-support` Cargo features so Rust hosts (`pin-glide-windows`) preserve existing tests and unsigned development packaging.
- **`receiver-core-ffi` facade isolation**: Compiles as `crate-type = ["staticlib", "rlib"]` using Mozilla UniFFI `0.33.x`. Production default features only: it is strictly HTTPS/WSS-only, never forwards `development-transport` or `test-support`, and never exposes `Service::with_trusted_root` or `test_code`. It may depend only on `receiver-core`, `uniffi`, and approved minimal helpers — never directly on `generated/*`.
- **Single-stack `rustls` TLS**: All REST calls, `wss://` upgraded sockets (`WebSocketStream<reqwest::Upgraded>`), and AI model calls use `reqwest` `rustls` with `rustls-platform-verifier` and `aws-lc-rs` (enabling `AWS_LC_SYS_PREBUILT_NASM=1` on Windows MSVC `+crt-static` builds). `native-tls` is forbidden across `receiver-core`, `receiver-core-ffi`, and default builds. Loopback test fixtures in `crates/receiver-core/tests/support/tls.rs` use `rustls` with PEM server cert/key signed by the existing `crates/receiver-core/tests/fixtures/service/ca.pem`.
- **Stable Rust-host paths in the Core Source Bundle**: `receiver-core-source-vX.Y.Z.tar.gz` ships the full `crates/receiver-core/` directory alongside `Cargo.toml`, `Cargo.lock`, `crates/receiver-core-ffi/`, `generated/`, `scripts/contracts/service.lock.json`, and `scripts/ffi/build-apple.mjs` (without third-party `vendor/`). Within that bundle, `crates/receiver-core/src/service/origin.rs`, `crates/receiver-core/tests/support/`, and `crates/receiver-core/tests/fixtures/service/ca.pem` are maintained as stable support paths for Rust host consumers.

## 4. Persistent state compatibility

Core guarantees backward-compatible reading of all existing local persistent files across upgrades:

- `registration.json` (versions 1 through 6, migrated on next successful write)
- `registration.pending.json` (staged new-Receiver enrollment and terminal rejection sidecar)
- `registration.cleanup.json` (authoritative Pairing removal and Receiver revocation cleanup journal)
- `core-settings.json` (version 1 Receiver-wide AI permission, Built-in/Custom source, origin-bound protected key)
- `diagnostics.log` (UTC timestamps and fixed categories, reset before exceeding 16 KiB while retaining the triggering record)

Core serializes registration, pending enrollment, and cleanup journal writes through one writer, staging and flushing temporary files before atomic replacement and leaving previous committed data or unreadable/newer unsupported files intact on failure. SMS bodies and OTPs stay strictly in memory and never enter persistent storage or logs.

## 5. Generated Service contracts

`pin-glide-receiver-core` is the sole owner of `scripts/contracts/` and `generated/{http-client,wss-models}`.

| Output | Generation input |
| --- | --- |
| `generated/http-client/` (`pin-glide-http`) | `openapi.yaml`, OpenAPI Generator `7.27.0`, async `reqwest` with `reqwestDefaultFeatures=rustls` |
| `generated/wss-models/` (`pin-glide-wss`) | `asyncapi.yaml`, AsyncAPI Parser `3.6.6`, named payloads passed to Modelina `5.10.1` |

- Pins `BuddyLabsCo/pin-glide-service` tag `v1.0.4` at commit `a6a2426ffca2fcd00aea67595373195da9e5946c` in `scripts/contracts/service.lock.json`, verifying asset and generator JAR SHA-256 digests.
- Retains both inline generation patches in `scripts/contracts/generate.mjs`: `get_receiver_pairings_response` (status inspection before reading body) and `preserveNullableErrors` (`double_option` for `BusinessError.errors`).
- `crates/receiver-core/Cargo.toml` explicitly depends on `pin-glide-http` with `default-features = false, features = ["rustls"]`.
- Verified in CI on `ubuntu-24.04` with `GH_TOKEN: ${{ github.token }}` (public Service repo, no custom PAT), Java 21 Temurin, and Node `24.18.0`:
  `npm ci --prefix scripts/contracts --ignore-scripts && node scripts/contracts/generate.mjs --check`.

## 6. Quality gates, API parity, testing, and CI routing

### Static quality and bidirectional API parity

- Inherits workspace Clippy lints (`await_holding_lock`, `cognitive_complexity`, `dbg_macro`, `undocumented_unsafe_blocks`), `rustfmt.toml`, `clippy.toml`, `deny.toml` (`cargo-deny` advisories), the 500-line handwritten `.rs` limit, and strict `cargo metadata --locked` dependency allowlists forbidding `native-tls`, `receiver-core -> receiver-core-ffi`/`uniffi`, and `receiver-core-ffi -> generated/*`.
- **Centralized tool pins (`scripts/quality/tools.lock.json`)**: Locks cross-platform `cargo-deny` archives (Linux, Windows, macOS SHA-256 digests) and the isolated nightly Rust toolchain date used exclusively by the API parity check. `scripts/quality/install-tools.mjs` fetches and verifies tools for the active host OS.
- **Bidirectional Rust-to-FFI API parity (`node scripts/quality/check.mjs parity`)**:
  1. Compile-time exhaustiveness inside `crates/receiver-core-ffi`: exhaustive `match` and full-field struct destructuring with `_ =>` and `..` wildcards forbidden.
  2. Static bidirectional check: runs isolated pinned nightly `RUSTDOCFLAGS="-Z unstable-options --output-format json"` on `receiver-core` (default production features) and cross-checks against `receiver-core-ffi`'s exported symbols and `crates/receiver-core-ffi/api-parity.json`. Every public type, enum variant, struct field, method, and function in `receiver-core` must either appear under `mapped` **and exist in `receiver-core-ffi`'s exported surface**, or appear in the minimal `rust_only` allowlist with a required `reason` (restricted strictly to Rust-host primitives: `storage::stage_json`, `storage::replace_json`, `Commands::update_session`, `LatestOtp::with_current`, UTF-16 `rename_sender` helper if separated, and `test-support` APIs).

### Unified Apple build script (`scripts/ffi/build-apple.mjs`)

- `--release` (CI and Release): sets `MACOSX_DEPLOYMENT_TARGET=14.0`, builds unstripped Release `aarch64-apple-darwin` `staticlib` (default features only so `uniffi-bindgen-swift --xcframework` extracts full metadata), packages `ReceiverCoreFFI.xcframework` via `xcodebuild -create-xcframework` into `ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip` and `receiver-core-swift-vX.Y.Z.tar.gz`, and verifies symbol/feature hygiene (no `development-transport` or `test-support` symbols).
- `--debug` (local macOS co-debugging): builds unstripped Debug `aarch64-apple-darwin` `staticlib` with full DWARF symbols and matching Swift bindings into a self-contained local Swift Package at `target/apple-debug-spm/` (`Package.swift`, `Sources/ReceiverCoreFFI/ReceiverCoreFFI.swift`, `ReceiverCoreFFI.xcframework`).

### CI matrix and PR-type routing (`.github/workflows/ci.yml`)

`.github/workflows/ci.yml` triggers on `pull_request`, `push` (`main`), and `workflow_dispatch` (no weekly `schedule` cron trigger). The `main` branch ruleset requires a single aggregated Required Status Check: **`CI`** (emitted by `ci-gate`).

| Job | Runner | Responsibilities | Runs on |
| --- | --- | --- | --- |
| `Quality & Parity` | `ubuntu-24.04` | Path classification, script tests, version lockstep check, `cargo fmt`, 500-line limit, `cargo metadata` dependency rules, bidirectional API parity gate, conditional `cargo-deny` | Normal PR, `push` to `main`, `workflow_dispatch` |
| `Linux Core & FFI` | `ubuntu-24.04` | Clippy (`-D warnings`) and `cargo test --locked` across `receiver-core` (default, `test-support`, `development-transport`) and `receiver-core-ffi` (default); source-bundle dry-run pack + unpacked `cargo check --locked` | Normal PR, `push` to `main`, `workflow_dispatch` |
| `Service Contracts` | `ubuntu-24.04` | `generate.mjs --check` (runs even if `Quality & Parity` fails) | Path-scoped on Normal PR / `push` to `main`; always on `workflow_dispatch` |
| `Windows MSVC` | `windows-2025` | `x86_64-pc-windows-msvc` `test-support` tests (including Windows file-lock contention and native cert verification), `development-transport` tests, and `+crt-static` (`/MT`) Release build with `AWS_LC_SYS_PREBUILT_NASM=1` | `auto-release` PR, `workflow_dispatch` |
| `macOS Apple Silicon FFI` | `macos-15` | `scripts/ffi/build-apple.mjs --release`, `swiftc`/SwiftPM compile verification, Swift behavioral smoke test (`SecretProtector`, `EventWaker`, `SessionStateProvider`, `Core::start`/`snapshot`/`stop`), symbol hygiene | `auto-release` PR, `workflow_dispatch` |
| `Release Metadata` | `ubuntu-24.04` | Lightweight lockstep version check (`Cargo.toml` / `Cargo.lock`) and nonempty `CHANGELOG.md` `## <version>` validation | `auto-release` PR |
| `CI` (`ci-gate`) | `ubuntu-24.04` | Sole Required Status Check on `main`; verifies the required job subset for the triggering event succeeded | Always |

Future consumer targets (such as Android AAR verification) plug into the `auto-release` PR route and `ci-gate` without changing the `main` branch ruleset.

## 7. Release artifact contract and publication pipeline

### Auto-release PR (`.github/workflows/auto-release-pr.yml`)

- Runs on `push` to `main` using a repository-scoped token from `buddylabs-release-bot` (`secrets.APP_ID`, `secrets.APP_PRIVATE_KEY`) so PR updates trigger `ci.yml`.
- Maintains one `auto-release -> main` PR (`chore: propose release vX.Y.Z`), updating root `Cargo.toml` (`[workspace.package].version`), `Cargo.lock` (both `receiver-core` and `receiver-core-ffi`), and `CHANGELOG.md`.
- Validates standard stable SemVer `X.Y.Z`, ignores `.github/`-only pushes and self-merges, checks remote `main`/`auto-release`/PR state against races before pushing with `--force-with-lease`, and preserves higher versions edited manually by a maintainer on `auto-release`.

### Immutable multi-platform release (`.github/workflows/release.yml`)

- Runs on `push` to `main` using scoped `GITHUB_TOKEN` only (no deployment URL or signing secrets).
- **`authorize` (`ubuntu-24.04`)**: Confirms the pushed commit is the exact merge SHA of a same-repo `auto-release -> main` PR, validates `Cargo.toml`/`Cargo.lock`/`CHANGELOG.md` identity, inspects existing release/run state, and outputs `plan = build | publish | complete` (an already published immutable release is an idempotent no-op).
- **Clean-room build and verification jobs** (run only when `plan == 'build'`, with Rust caching disabled):
  - `build-source` (`ubuntu-24.04`): Builds deterministic `receiver-core-source-vX.Y.Z.tar.gz`, verifies unpacked `cargo check --locked` and `cargo test --locked`, and uploads the candidate artifact.
  - `build-macos-ffi` (`macos-15`): Runs `scripts/ffi/build-apple.mjs --release`, verifies Swift compilation, smoke test, and symbol hygiene, and uploads `ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip` and `receiver-core-swift-vX.Y.Z.tar.gz`.
  - `verify-windows` (`windows-2025`): Downloads and unpacks `build-source`'s candidate tarball and verifies Windows MSVC tests plus `+crt-static` compilation before publication.
- **`publish` (`ubuntu-24.04`, `concurrency: { group: release, queue: max }`, `permissions: { contents: write, actions: read }`)**:
  - Downloads verified candidate artifacts from the current run (or recovers them from the original run on rerun without rebuilding), generates `release-manifest.json` and `SHA256SUMS.txt`, and creates a **draft** GitHub Release (`draft: true`, `tag_name: vX.Y.Z`, `target_commitish: <exact merge SHA>`, notes from `CHANGELOG.md` plus hidden verified-candidate metadata) **without pre-creating the Git tag**.
  - Uploads all five assets, verifies every asset's `state == "uploaded"` and server-reported `digest == "sha256:<expected>"` via `GET /releases/{id}`, and `PATCH`es `{ draft: false }` so GitHub atomically creates and locks the immutable tag, assets, and Sigstore release attestation.
  - Failed runs recover by rerunning the original workflow run; conflicting drafts, tags, or digests fail loudly without mutating or replacing published releases.

### Deterministic archives, `SHA256SUMS.txt`, and `release-manifest.json` v1

- **Deterministic `.tar.gz` archives**: Sorted paths, `--mtime=@0`, `--owner=0 --group=0 --numeric-owner`, and `gzip -n`.
- **`SHA256SUMS.txt`**: Standard `sha256sum` entries covering the other four release assets (`receiver-core-source-vX.Y.Z.tar.gz`, `ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip`, `receiver-core-swift-vX.Y.Z.tar.gz`, and `release-manifest.json`).
- **`release-manifest.json` (`schema_version: 1`)**:
  - Top-level fields: `schema_version` (`1`), `tag`, `version`, `commit` (40-character SHA), `rust_toolchain`, `uniffi_version` (exact resolved version from `Cargo.lock`), `service_contract` (`{ repository, tag, commit }`), and `assets`.
  - `assets` keys:
    - `rust_source`: `{ filename, sha256, size }`
    - `macos_arm64_xcframework`: `{ filename, sha256, size, target: "aarch64-apple-darwin", macos_deployment_target: "14.0" }` (`sha256` matches SwiftPM `.binaryTarget(url:checksum:)`)
    - `swift_bindings`: `{ filename, sha256, size, language: "swift" }`
    - Optional reserved keys `android_aar` and `kotlin_bindings` (omitted when absent; additive without bumping `schema_version`).

[map]: https://github.com/BuddyLabsCo/pin-glide-windows/issues/143
[research]: https://github.com/BuddyLabsCo/pin-glide-windows/issues/144#issuecomment-8118785180
[contract]: https://github.com/BuddyLabsCo/pin-glide-windows/issues/145#issuecomment-8119840979
[repo-arch]: https://github.com/BuddyLabsCo/pin-glide-windows/issues/146#issuecomment-8120413211
