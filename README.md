# Pin Glide Receiver Core

Platform-agnostic Receiver engine (`receiver-core`) and UniFFI `0.33.x` FFI facade (`receiver-core-ffi`) for Pin Glide Receiver hosts.

- **Windows host (`pin-glide-windows`)**: consumes the verified Rust source bundle (`receiver-core-source-vX.Y.Z.tar.gz`) to build a single `+crt-static` executable with native `test-support` and `development-transport` features.
- **macOS Apple Silicon host (`pin-glide-mac`, `arm64`)**: consumes the prebuilt production `XCFramework` (`ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip`) and lockstep generated Swift bindings (`receiver-core-swift-vX.Y.Z.tar.gz`).
- **Future hosts (e.g., Android tablet Receiver)**: consume prebuilt artifacts from the same `receiver-core-ffi` facade via reserved slots in `release-manifest.json`.

See [code-architecture.md](code-architecture.md) for module boundaries, quality and API-parity gates, CI routing, and release pipeline details, and [GLOSSARY.md](GLOSSARY.md) for canonical domain terms.

## Release artifacts

Every stable `vX.Y.Z` tag is published as a **GitHub Immutable Release** with an automatic Sigstore release attestation and five standardized assets:

| Asset | Consumer | Contents |
| --- | --- | --- |
| `receiver-core-source-vX.Y.Z.tar.gz` | `pin-glide-windows` (Rust hosts) | First-party Rust workspace source (no `vendor/`): `Cargo.toml`, `Cargo.lock`, `crates/receiver-core/`, `crates/receiver-core-ffi/`, `generated/`, `scripts/contracts/service.lock.json`, `scripts/ffi/build-apple.mjs` |
| `ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip` | `pin-glide-mac` | Production-only `aarch64-apple-darwin` staticlib `XCFramework` (`MACOSX_DEPLOYMENT_TARGET=14.0`, default features only, HTTPS/WSS-only) |
| `receiver-core-swift-vX.Y.Z.tar.gz` | `pin-glide-mac` | Generated `ReceiverCoreFFI.swift` bindings built in strict lockstep with the `XCFramework` |
| `release-manifest.json` | All host sync scripts | Machine-readable v1 manifest (`tag`, `version`, `commit`, `rust_toolchain`, `uniffi_version`, `service_contract`, per-asset SHA-256 and byte sizes) |
| `SHA256SUMS.txt` | All consumers | Standard `sha256sum` file covering the other four release assets |

Verify downloaded release assets before consumption:

```bash
sha256sum -c SHA256SUMS.txt
gh release verify vX.Y.Z -R BuddyLabsCo/pin-glide-receiver-core
gh release verify-asset vX.Y.Z receiver-core-source-vX.Y.Z.tar.gz -R BuddyLabsCo/pin-glide-receiver-core
```

UniFFI consumers must pair generated bindings and prebuilt binaries from the exact same `vX.Y.Z` tag.

## Service contract ownership

`pin-glide-receiver-core` is the sole owner of generated `pin-glide-service` clients (`generated/http-client` and `generated/wss-models`), pinned to `BuddyLabsCo/pin-glide-service@v1.0.4` (`a6a2426ffca2fcd00aea67595373195da9e5946c`) with `reqwest` `rustls` and `rustls-platform-verifier`.

## Local development and macOS co-debugging

Once the workspace crates and scripts land in this repository:

- Run local quality, dependency, and parity checks through `scripts/quality/check.mjs`.
- Regenerate or verify Service contracts through `node scripts/contracts/generate.mjs --check` (or `--write`).
- Build a local unstripped Debug Apple Silicon Swift Package (with full DWARF symbols for LLDB stepping in `pin-glide-mac`) through:

  ```bash
  node scripts/ffi/build-apple.mjs --debug
  ```

  This emits a self-contained local Swift Package at `target/apple-debug-spm/` (`Package.swift`, `Sources/ReceiverCoreFFI/ReceiverCoreFFI.swift`, and `ReceiverCoreFFI.xcframework`).

## Provenance

Extracted as a clean initial import from [`BuddyLabsCo/pin-glide-windows`](https://github.com/BuddyLabsCo/pin-glide-windows) based on the cross-track architecture and contract decisions recorded in [Wayfinder map #143](https://github.com/BuddyLabsCo/pin-glide-windows/issues/143) ([FFI and release contract #145](https://github.com/BuddyLabsCo/pin-glide-windows/issues/145), [repository architecture and CI/release pipeline #146](https://github.com/BuddyLabsCo/pin-glide-windows/issues/146)). Pre-extraction Git history for `receiver-core` remains publicly accessible in `BuddyLabsCo/pin-glide-windows`.
