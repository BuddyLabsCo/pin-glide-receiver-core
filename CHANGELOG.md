# Changelog

## 0.1.0

- Clean initial import of `receiver-core`, Service Contract crates (`pin-glide-http`, `pin-glide-wss`), and contract generation tooling from `BuddyLabsCo/pin-glide-windows@b6cf3e4c4ab827f8a47eaa583982906316267cb3`
- Establish 4-member Cargo workspace (`receiver-core`, `receiver-core-ffi`, `pin-glide-http`, `pin-glide-wss`) on Rust `1.99.1` and edition `2024`
- Migrate Service Contract generation, Receiver Core networking, and loopback TLS test fixtures to single-stack `reqwest` `rustls` with `rustls-platform-verifier`
- Refactor Host capability boundaries (`SecretProtector`, lock-free `SessionStateProvider`, and `LatestOtp::order`) while preserving Rust-Host compatibility
