# Mainland-China-friendly CDN hosting and model weight integrity verification

This report evaluates free and low-cost static hosting options for distributing public read-only machine learning model bundles (`model.safetensors`, `tokenizer.json`, `config.json`, `labels.json`, and `manifest.json`, totaling 50 MB to 60 MB) to desktop Receiver Hosts in Mainland China and globally, while keeping the `BuddyLabsCo` training repository private. It also evaluates cryptographic manifest signing and integrity verification inside `receiver-core` under `#![forbid(unsafe_code)]`, `rustls-platform-verifier`, and `cargo-deny`.

## Executive recommendation

Combine an untrusted multi-mirror download list (ModelScope primary for Mainland China, Cloudflare R2 with a custom domain primary for global delivery and Mainland China fallback, and a dedicated public GitHub Releases repository as a zero-egress tertiary fallback) with mandatory Ed25519 manifest signature verification using `aws-lc-rs` (already compiled into `receiver-core` via `rustls`) and streaming SHA-256 verification per file.

- **Zero ICP filing required for `BuddyLabsCo`**: ModelScope serves Mainland China from domestic Alibaba Cloud infrastructure under its own Ministry of Industry and Information Technology (MIIT) Internet Content Provider (ICP) filing (`沪ICP备2024081488号-1`), while Cloudflare R2 and GitHub Releases operate outside Mainland China.
- **Zero egress fees and bounded bill risk**: ModelScope and GitHub Releases have no egress billing; Cloudflare R2 has $0 egress and absorbs read operations in Cloudflare Cache when a Cache Rule is configured for `.safetensors` and `.json`.
- **Private training repository preserved**: CI in the private training repository publishes only the exported inference bundle and signed `manifest.json` to public distribution targets.
- **Zero new C dependencies or crypto stacks**: `aws-lc-rs 1.20.0` (`aws-lc-sys 0.48.0`) and `sha2 0.11.3` are already in `Cargo.lock` for `receiver-core`, compatible with `#![forbid(unsafe_code)]`, Windows MSVC `+crt-static`, macOS ARM64, and `cargo-deny`.

## Hosting and CDN provider comparison

Every viable distribution option for a 50 MB to 60 MB bundle must pass five gates: single-file size support above 60 MB, direct HTTPS reachability from Mainland China, predictable compliance requirements (ICP filing and real-name verification), compatibility with `rustls-platform-verifier`, and bounded cost under traffic spikes or Denial of Service (DDoS) events.

| Provider | Free storage & requests | Free HTTPS egress | Single-file limit | Mainland China direct reachability | ICP filing / real-name required | DDoS / unexpected bill risk | Fit for 50 MB to 60 MB weights |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **ModelScope (public model repo)** | Free public model storage ([ModelScope Hub][ms-hub]) | Unmetered community downloads | Multi-GB via Git LFS / OSS | Domestic Alibaba Cloud Mainland China edge | No ICP needed for publisher (ModelScope holds `沪ICP备2024081488号-1`); account/real-name for publishing | None ($0 community hosting) | **Strong primary (Mainland China)**; no formal commercial SLA |
| **Cloudflare R2 + Custom Domain** | 10 GB-month storage, 1M Class A, 10M Class B/month ([R2 Pricing][cf-r2-pricing]) | Unlimited ($0 egress) | 5 TiB (4.995 TiB multipart, 4.995 GiB single PUT) ([R2 Limits][cf-r2-limits]); 512 MB max cached file on Free ([Cache Docs][cf-cache-default]) | Global edge outside Mainland China (Hong Kong, Singapore, Japan, or US West); peak-hour packet loss without Enterprise China Network | No ICP; requires domain on Cloudflare zone | Low if Cache Rule + Free WAF rate limit enabled; no hard cap on uncached Class B overage ($0.36/M) | **Strong primary (global) & fallback (Mainland China)** |
| **Cloudflare Pages** | 20,000 files on Free ([Pages Limits][cf-pages-limits]) | Unlimited | **25 MiB** ([Pages Limits][cf-pages-limits]) | Same as Cloudflare global | No ICP | None on static assets | **Disqualified** (25 MiB cap < 50 MB to 60 MB) |
| **GitHub Releases (separate public weights repo)** | Unlimited total release size, 1,000 assets/release ([GitHub Docs][gh-releases]) | Unlimited ([GitHub Docs][gh-releases]) | 2 GiB ([GitHub Docs][gh-releases]) | Degraded (throttling, packet loss, intermittent blocks on `release-assets.githubusercontent.com`) | No ICP | None ($0) | **Viable global fallback only** |
| **Hugging Face Hub** | Free best-effort public repos ([HF Storage Limits][hf-limits]) | Unmetered (CloudFront) | 500 GB hard limit (<200 GB recommended) ([HF Storage Limits][hf-limits]) | Blocked / unreachable directly in Mainland China | No ICP | None ($0) | **Viable global fallback only** |
| **`hf-mirror.com`** | Mirrors public HF repos ([HF-Mirror][hf-mirror]) | Community-funded, anonymous rate limits | Inherits HF HTTP/LFS; Xet token 404 requires `HF_HUB_DISABLE_XET=1` | Fast in Mainland China when healthy | No ICP | None ($0); **untrusted third-party MITM & no SLA** | **Last-resort fallback only** (requires Ed25519 verification) |
| **Alibaba Cloud ESA (Free Entrance)** | Unlimited edge traffic; requires separate origin ([ESA Free Plan][aliyun-esa-free]) | Unlimited on Entrance | 500 GB cacheable file ([ESA Limits][aliyun-esa-limits]) | Excluded by default; Mainland PoPs require social unlock + **mandatory ICP**; no-ICP HK optimization is Enterprise paid ([ESA Access Opt][aliyun-esa-cn]) | **Mandatory ICP** for Mainland China PoPs; real-name account | DDoS spikes can isolate domain into a 2 to 3 PoP sandbox (`612` errors) requiring Enterprise plan to exit ([ESA Limits][aliyun-esa-limits]) | **Only viable if `BuddyLabsCo` holds an ICP-filed domain** |
| **Tencent Cloud EdgeOne (Free Plan)** | Unmetered traffic/requests in limited beta; requires separate origin ([EdgeOne Free][tc-edgeone-free]) | Unmetered (standard web assets only) | **Prohibits large-file distribution** ([EdgeOne Free][tc-edgeone-free]) | Global excluding Mainland China unless ICP-filed ([EdgeOne Limits][tc-edgeone-limits]) | **Mandatory ICP** for Mainland China PoPs; real-name + beta redemption | Fair-use enforcement suspends or blocks large-file downloads | **Disqualified by Free Plan ToS** |
| **Alibaba Cloud OSS** | 5 GB Standard LRS free ([OSS Pricing][aliyun-oss-pricing]) | 0 GB to 5 GB Mainland China; 100 GB overseas ([OSS Pricing][aliyun-oss-pricing]) | 48.8 TB (multipart) | Fast domestic OSS endpoints | Real-name; ICP required for custom Mainland CDN domain | **High**: pay-as-you-go $0.100 to $0.117/GB daytime overage; no default hard spending cap | **Not free; high egress bill risk** |
| **Tencent Cloud COS** | 50 GB Standard for 6 months (new users only) ([COS Free Tier][tc-cos-free]) | **0 GB free egress** ([COS Free Tier][tc-cos-free], [COS Traffic][tc-cos-traffic]) | 48.82 TB (multipart) | Fast domestic COS endpoints | Real-name; ICP required for custom Mainland CDN domain | **High**: billed from byte 0 (~$0.10/GB) with no default hard cap | **Not free; high egress bill risk** |
| **Qiniu Cloud Kodo + Fusion CDN** | 10 GB storage, 10 GB origin-pull, 100k PUT/DELETE, 1M GET ([Qiniu Quota][qiniu-quota]) | **0 GB free HTTPS** (10 GB free is HTTP-only; HTTPS is ¥0.28/GB Mainland, ¥0.91/GB Asia) ([Qiniu CDN Pricing][qiniu-cdn-pricing]) | Multi-GB (1 GB direct form, larger via multipart) | Fast domestic CDN with ICP-filed custom domain | Real-name + **mandatory ICP** (test domain expires in 30 days) | **High**: post-paid billing from byte 0 for HTTPS; account freeze or runaway bill under DDoS | **Disqualified** (`receiver-core` is HTTPS-only) |
| **jsDelivr (GitHub)** | Free OSS CDN ([jsDelivr Docs][jsdelivr-docs]) | Unlimited | **20 MB** single file on GitHub (150 MB package) ([jsDelivr Docs][jsdelivr-docs]) | ICP revoked; Quantil China PoPs removed; DNS pollution & TCP resets ([jsDelivr #18407][jsdelivr-icp]) | N/A | None | **Disqualified** (20 MB limit and broken in Mainland China) |

## Cloudflare R2, Workers, and caching mechanics

Serving a 50 MB to 60 MB model bundle from Cloudflare R2 requires a custom domain and explicit Cache Rules because Cloudflare's defaults bypass caching for `.safetensors` and `.json`.

### Free tier quotas, overage pricing, and Pages exclusion

Cloudflare Pages enforces a hard 25 MiB per-file asset limit and directs projects hosting larger assets to R2 ([Pages Limits][cf-pages-limits]). R2 supports objects up to 4.995 TiB (4.995 GiB single-part PUT) and includes a monthly account-wide free tier on **Standard storage** only ([R2 Pricing][cf-r2-pricing], [R2 Limits][cf-r2-limits]):

- **Storage**: 10 GB-month free, then $0.0185/GB-month for new pay-as-you-go subscriptions starting January 1, 2027 (existing subscriptions transition on March 15, 2027).
- **Class A operations (writes and lists)**: 1 million/month free, then $4.50/million.
- **Class B operations (reads and `HEAD`)**: 10 million/month free, then $0.36/million.
- **Egress**: $0.00 across all storage classes, with a 100 Gbps default per-account download bandwidth ceiling (throttled rather than billed if exceeded).
- **Infrequent Access warning**: The free tier does not apply to Infrequent Access storage, which adds a $0.01/GB data retrieval fee and a 30-day minimum storage charge. Always use Standard storage for model weights.

### Custom domains vs `r2.dev` and Workers overhead

Managed `https://*.r2.dev` URLs are explicitly non-production, variable-rate-limited (HTTP `429` above hundreds of requests/second plus throughput throttling), and ineligible for Cloudflare Cache or WAF ([R2 Limits][cf-r2-limits], [R2 Public Buckets][cf-r2-public]). Connecting a custom domain (on a Cloudflare zone in the same account) removes the `r2.dev` throttle and activates Cloudflare Cache, HTTP/2 (HTTP/3 is not supported on R2 custom domains), and WAF rules.

Do not place a Cloudflare Worker in front of R2 for static model delivery unless dynamic logic is required. The Workers Free plan caps accounts at 100,000 requests/day and 10 ms CPU/invocation, and Cloudflare executes Workers **before** Cloudflare Cache, so cached responses still consume billable Worker requests ([Workers Pricing][cf-workers-pricing]). By contrast, a direct R2 custom domain serves cache hits straight from Cloudflare Cache with **0 R2 Class B operations** and **$0 egress**.

### Mandatory Cache Rules and immutable vs mutable URL layout

Cloudflare caches only a fixed allowlist of file extensions by default (`.zip`, `.bin`, `.gz`, `.tar`, `.zst`, images, scripts, and stylesheets) and **does not cache `.json` or `.safetensors` by default** ([Default Cache Behavior][cf-cache-default]). Without a Cache Rule, every download of `model.safetensors` or `manifest.json` misses edge cache and consumes a Class B operation on R2.

Configure one Cloudflare Cache Rule matching the model hostname (for example `models.example.com`) with **Eligible for cache** ("Cache Everything") and **Respect origin `Cache-Control` headers**, plus Smart Tiered Cache ([R2 Public Buckets][cf-r2-public]). On the Free, Pro, and Business plans, Cloudflare caches individual files up to **512 MB** (leaving 8x headroom for 60 MB weights), supports HTTP `Range` requests on cached objects, and performs request collapsing on cache miss so concurrent downloads trigger a single origin fetch ([Default Cache Behavior][cf-cache-default]).

Use distinct paths and `Cache-Control` object metadata in R2 for mutable manifests versus immutable versioned bundles:

- **Immutable versioned bundle path** (`/v1/models/<model_id>/<version>/model.safetensors`, `tokenizer.json`, `config.json`, `labels.json`): Set `Cache-Control: public, max-age=31536000, immutable`. Never overwrite an existing version path; publish new weights under a new `<version>` prefix so stale cache states cannot mix files across versions.
- **Mutable manifest path** (`/v1/manifest.json` and `/v1/manifest.json.sig`): Set `Cache-Control: public, max-age=300, stale-while-revalidate=60` (5-minute edge freshness). After uploading a new bundle and overwriting `manifest.json` plus `manifest.json.sig` in CI, invoke the Cloudflare Zone Purge API for those two URLs to propagate updates immediately without waiting for TTL expiry.

### Mainland China connectivity and DDoS bill bounds on R2

Cloudflare's Mainland China PoPs (operated with JD Cloud) require an Enterprise plan, a separate China Network subscription, JD Cloud content vetting, and a valid MIIT ICP filing per apex domain ([Cloudflare China Network][cf-china-network]). On Free or self-serve plans, Mainland China Receivers connect to overseas Cloudflare PoPs (such as Hong Kong, Singapore, Japan, or US West Coast depending on carrier peering). Cross-border transit during evening peak hours experiences elevated latency and 10% to 15% packet loss ([Alibaba Cloud Cross-Border Analysis][aliyun-esa-cn]), which makes Cloudflare R2 reliable as a global primary and Mainland China fallback, but slower than a domestic origin for 60 MB downloads in Mainland China.

Because R2 lacks a hard spending cap above 10 million Class B reads/month, mitigate cache-busting attacks with three Free-tier controls:

1. Enable a **Cache Rule** that ignores query strings (`Cache Key: Ignore query string` or a WAF custom rule blocking unexpected query parameters) so attackers cannot bypass cache with `?rand=123`.
2. Configure the 1 **WAF Rate Limiting rule** included in the Free plan (IP-based, 10s counting period and 10s mitigation timeout) to cap rapid requests to `manifest.json` ([Cloudflare Rate Limiting][cf-waf-rl]).
3. Set up Cloudflare billing email alerts ([Workers Pricing][cf-workers-pricing]) and avoid Infrequent Access storage.

## Domestic China cloud, ModelScope, and mirror realities

Chinese law (MIIT regulations enforced by every domestic cloud vendor) strictly forbids serving a custom domain from Mainland China edge nodes without an active ICP filing (`备案`). No free tier bypasses this rule.

### ModelScope public model hosting

ModelScope (`modelscope.cn`, operated by Alibaba DAMO Academy under `沪ICP备2024081488号-1`) hosts public model repositories free of storage or egress charges on Mainland China Alibaba Cloud infrastructure ([ModelScope Hub][ms-hub]). Publishing only the exported inference files (`model.safetensors`, `tokenizer.json`, `config.json`, `labels.json`, `manifest.json`, `manifest.json.sig`) to a public ModelScope repository keeps the `BuddyLabsCo` training repository, datasets, and training code private.

ModelScope's official SDK (`modelscope/hub/file_download.py`) exposes direct unauthenticated HTTPS download endpoints for public repositories with HTTP `Range` support for resumable transfers ([ModelScope Source][ms-download-src]):

- **API download URL**: `https://modelscope.cn/api/v1/models/<namespace>/<repo>/repo?Revision=<tag_or_branch>&FilePath=<relative_path>`
- **Git resolve URL**: `https://www.modelscope.cn/models/<namespace>/<repo>/resolve/<tag_or_branch>/<relative_path>`

Pin bundle downloads to an immutable Git tag (`Revision=v1.2.0`) while fetching `manifest.json` and `manifest.json.sig` from `Revision=master` (or fetching the manifest from Cloudflare R2 and downloading only the 50 MB to 60 MB weight files from ModelScope). Operational trade-offs: publishing requires a ModelScope account (with phone/real-name verification), ModelScope offers no formal commercial SLA, and automated client fetches should set a clear `User-Agent` and tolerate occasional HTTP `429` or `5xx` responses by falling back to Cloudflare R2.

### Domestic edge CDNs (Alibaba Cloud ESA and Tencent Cloud EdgeOne)

Both Alibaba Cloud ESA and Tencent Cloud EdgeOne advertise permanent CNY 0 free edge plans, but both impose restrictions that limit or disqualify them for unfiled 60 MB model distribution:

- **Alibaba Cloud ESA Entrance plan**: Permanently free with unlimited traffic and 500 GB cacheable file size, but defaults to **Global (Excluding Chinese Mainland)** ([ESA Free Plan][aliyun-esa-free], [ESA Limits][aliyun-esa-limits]). Unlocking Mainland China acceleration requires both a public social-media promotional post and a **mandatory ICP filing** for the domain. ESA's no-ICP *Access Optimization (Chinese Mainland Network)* (routing Mainland traffic via an optimized Hong Kong PoP) is restricted to **Enterprise plans with pay-as-you-go traffic billing** ([ESA Access Opt][aliyun-esa-cn]). ESA's usage limits also warn that unreported traffic surges or DDoS attacks can place a domain into a restricted 2 to 3 PoP sandbox (returning HTTP `612`) that requires purchasing ESA Enterprise Edition to exit ([ESA Limits][aliyun-esa-limits]).
- **Tencent Cloud EdgeOne Free Plan**: Limited-beta CNY 0 plan that requires ICP filing for Mainland China or Global availability zones ([EdgeOne Limits][tc-edgeone-limits]). Crucially, its Fair Use Policy explicitly states that the Free Plan **does not support video delivery or large-file distribution** and reserves the right to suspend access or block end users from fetching such resources ([EdgeOne Free][tc-edgeone-free]).

### Domestic object storage (Alibaba Cloud OSS, Tencent Cloud COS, Qiniu Kodo)

Raw domestic object storage services are unsuitable as free public weight hosts because outbound internet egress is metered with no default hard spending cap:

- **Alibaba Cloud OSS**: Standard LRS storage under 5 GB is free, but Mainland China outbound internet traffic has 0 GB to 5 GB free (depending on region) before charging $0.100 to $0.117/GB during daytime hours (`08:00` to `24:00`) and $0.058/GB off-peak ([OSS Pricing][aliyun-oss-pricing]). Alibaba Cloud Data Transfer (CDT) offers 20 GB/month free in Mainland China and 200 GB/month overseas, but CDT applies to ECS, EIP, CLB, and Function Compute, not direct OSS downloads ([CDT Pricing][aliyun-cdt]).
- **Tencent Cloud COS**: The free tier covers 50 GB of Standard storage for 6 months for new accounts only and **excludes all downstream traffic and requests**, billing public egress from byte 0 (~$0.10/GB) ([COS Free Tier][tc-cos-free], [COS Traffic][tc-cos-traffic]).
- **Qiniu Cloud Kodo + Fusion CDN**: Real-name verified accounts receive 10 GB Standard storage, 10 GB CDN origin-pull, and 10 GB/month of Mainland China CDN download traffic ([Qiniu Quota][qiniu-quota]). However, Qiniu's CDN pricing table restricts that 10 GB free traffic to **HTTP only** (`免费（仅限 HTTP 下载流量）`); **HTTPS traffic has 0 GB free quota** and bills ¥0.28/GB in Mainland China (¥0.91/GB in Asia overseas) from byte 0 ([Qiniu CDN Pricing][qiniu-cdn-pricing]). Custom Mainland China CDN domains also require ICP filing.

### Hugging Face Hub, `hf-mirror.com`, GitHub Releases, and jsDelivr

- **Hugging Face Hub and `hf-mirror.com`**: Hugging Face offers free public model repos up to 500 GB/file over CloudFront ([HF Storage Limits][hf-limits]), but `huggingface.co` is widely blocked in Mainland China. `hf-mirror.com` is a donation-supported community reverse proxy with no SLA, anonymous rate limits, and documented `xet-read-token` `404` failures requiring `HF_HUB_DISABLE_XET=1` ([HF-Mirror][hf-mirror]). Treat `hf-mirror.com` as an untrusted third-party transport suitable only as a last-resort fallback behind Ed25519 signature verification.
- **GitHub Releases**: Allows files up to 2 GiB with unlimited bandwidth and $0 egress ([GitHub Docs][gh-releases]). Keeping the training repository private requires publishing exported weights to a separate public repository (for example `BuddyLabsCo/pin-glide-models`). Direct downloads from Mainland China suffer throttling and intermittent blocking, so use GitHub Releases only as a global or tertiary fallback.
- **jsDelivr**: Doubly disqualified. Official documentation caps GitHub single files at **20 MB** (150 MB per package) ([jsDelivr Docs][jsdelivr-docs]), and jsDelivr lost its Mainland China ICP filing and Quantil China PoPs, leaving only Cloudflare and Fastly with documented DNS pollution and TCP resets in Mainland China ([jsDelivr #18407][jsdelivr-icp]).

## TLS and HTTP client compatibility in `receiver-core`

`receiver-core` enforces a single `rustls` TLS stack (`reqwest 0.13.5`, `rustls 0.23.49`, `aws-lc-rs 1.20.0`, `rustls-platform-verifier 0.7.1`) with `https_only(true)` in production and forbids `native-tls` ([code-architecture.md](../../code-architecture.md)). Two transport behaviors require explicit attention when downloading weights:

1. **Certificate trust and TLS protocol versions**: `rustls-platform-verifier` delegates certificate chain and OCSP/CRL revocation validation to the host OS verifier (Windows CryptoAPI, macOS `Security.framework`, Android Trust Manager) and falls back to `webpki` with system CA bundles on Linux ([rustls-platform-verifier README][rpv-readme]). All recommended hosts (Cloudflare Universal SSL, ModelScope, GitHub Releases, Hugging Face) serve TLS 1.2/1.3 certificates from globally trusted WebPKI roots (DigiCert, GlobalSign, Google Trust Services, Let's Encrypt, Sectigo) that validate cleanly on every target OS. If `BuddyLabsCo` later adds a custom domestic CDN domain, enforce `TLS >= 1.2` with standard RSA or ECDSA WebPKI certificates; `rustls` rejects TLS 1.0/1.1, CN-only certificates without SANs, and China-only SM2/GMSSL certificates.
2. **Dedicated download `reqwest::Client` (redirects and timeouts)**: `crates/receiver-core/src/service/mod.rs` builds the Service HTTP client with `.redirect(reqwest::redirect::Policy::none())` and a 15s whole-request timeout. Direct weight URLs on ModelScope, GitHub Releases, and Hugging Face return HTTP `302` redirects to signed object-storage URLs, and transferring 60 MB on congested Mainland China links can exceed 15s. Model downloads must therefore construct a separate `reqwest::Client` (preserving `rustls`, `rustls-platform-verifier`, and `https_only(true)`) configured with:
   - A bounded redirect policy (for example max 5 hops) that rejects any redirect to a non-`https://` scheme;
   - `connect_timeout` and per-chunk `read_timeout` (not a short total request timeout) paired with HTTP `Range` resume into a staged temporary file.

## Artifact integrity and authenticity verification

HTTPS plus SHA-256 checksums inside `manifest.json` does not protect against a compromised mirror, third-party hub account, or enterprise TLS-intercepting proxy trusted by `rustls-platform-verifier`. Adding Ed25519 signature verification over `manifest.json` decouples trust in the weights from trust in any CDN or mirror.

### Threat model and verification flow

Because `rustls-platform-verifier` intentionally honors OS-installed root CAs (including corporate MITM proxies and user-installed roots), transport TLS alone cannot guarantee that `manifest.json` originated from `BuddyLabsCo`. Once multi-mirror failover (ModelScope, Cloudflare R2, GitHub Releases, or `hf-mirror.com`) is enabled, signing `manifest.json` turns every CDN into an untrusted byte pipe:

1. Fetch `manifest.json` and detached `manifest.json.sig` (64-byte raw or Base64 Ed25519 signature, optionally paired with a `key_id` field or filename suffix). Signing the **exact raw bytes of `manifest.json`** eliminates JSON canonicalization bugs (RFC 8785) between Python CI scripts and Rust `serde_json`.
2. Verify the Ed25519 signature against the compile-time pinned public key(s) in `receiver-core` **before** parsing or trusting any URL, file size, or digest in the manifest.
3. Enforce schema and anti-rollback checks: require `schema_version` compatibility, `min_core_version <= CARGO_PKG_VERSION`, and a strictly monotonic `manifest_seq` (or `model_epoch`) greater than or equal to the locally committed sequence number so a replay of an older legitimately signed manifest cannot downgrade a Receiver to a revoked or vulnerable model.
4. Stream each file listed in `manifest.json` into a staged temporary file, enforcing the declared exact `size` (aborting immediately if `Content-Length` or streamed bytes exceed `size`) and computing a streaming SHA-256 digest over the received bytes.
5. Promote the staged bundle atomically only after every file in `manifest.json` matches its declared `size` and `sha256`.

### Crate comparison: `aws-lc-rs` vs `ed25519-dalek`

`cargo tree -p receiver-core -e features --locked` confirms that both `aws-lc-rs 1.20.0` (via `rustls 0.23.49`) and `sha2 0.11.3` (via `hpke 0.15.3`) are already compiled into `receiver-core`.

| Criterion | `aws-lc-rs 1.20.0` (Recommended) | `ed25519-dalek 3.0.0` (Pure-Rust alternative) |
| :--- | :--- | :--- |
| **Workspace dependency delta** | **Zero new crates in `Cargo.lock`**; promote existing `aws-lc-rs` to direct dep with `default-features = false, features = ["aws-lc-sys", "ring-sig-verify"]` (`untrusted` is already in `Cargo.lock`) ([aws-lc-rs Cargo.toml][awslc-cargo]) | Adds `ed25519-dalek`, `curve25519-dalek` (`>= 5.1.0`), `ed25519`, `signature`, and SHA-512 path ([ed25519-dalek crates.io][dalek-crate]) |
| **C / native build impact** | **Zero extra C compilation** (`aws-lc-sys 0.48.0` is already compiled with `AWS_LC_SYS_PREBUILT_NASM=1` on Windows `+crt-static`, macOS ARM64, and Linux) | Pure Rust (no C compiler), though `curve25519-dalek` uses `unsafe` internally for SIMD intrinsics ([curve25519-dalek README][curve-readme]) |
| **`#![forbid(unsafe_code)]` in `receiver-core`** | Full compliance (safe Rust API) | Full compliance (`ed25519-dalek` itself also forbids `unsafe`) |
| **SHA-256 support** | Built-in streaming `aws_lc_rs::digest::Context::new(&digest::SHA256)` (or reuse existing `sha2 0.11.3`) | Separate crate needed (reuse existing `sha2 0.11.3`) |
| **Ed25519 verification semantics** | RFC 8032 `ED25519_verify` via `UnparsedPublicKey::new(&signature::ED25519, pk)` or `ParsedPublicKey` ([aws-lc-rs signature docs][awslc-sig]) | Supports `VerifyingKey::verify_strict`, rejecting small-order keys, non-canonical points, and torsion in `R` ([VerifyingKey docs][dalek-vk]) |
| **`cargo-deny` / RustSec status** | Clean on `aws-lc-sys 0.48.0` (post-March 2026 fixes for `RUSTSEC-2026-0044` through `0048`) ([RustSec aws-lc-sys][rustsec-awslc]) | Clean on `ed25519-dalek 3.0.0` (`RUSTSEC-2022-0093` fixed in `>= 2.0`) **only if** `curve25519-dalek >= 5.1.0` resolves to fix `RUSTSEC-2026-0620` (AVX-512 bug in `1.1.0` to `5.0.0`) ([RUSTSEC-2026-0620][rustsec-curve]) |
| **License** | `ISC AND (Apache-2.0 OR ISC)` | `BSD-3-Clause` |
| **Repo gate update required** | Add `"aws-lc-rs"` to `DEPENDENCY_ALLOWLISTS["receiver-core"].normalRegistry` in `scripts/quality/check.mjs` | Add `"ed25519-dalek"` (and `"sha2"` if promoted) to `DEPENDENCY_ALLOWLISTS["receiver-core"].normalRegistry` in `scripts/quality/check.mjs` |

**Why `aws-lc-rs` is the better fit for `receiver-core`**: `ed25519-dalek`'s `verify_strict` prevents universal forgery from attacker-chosen small-order public keys and signature malleability when signatures act as unique identifiers. In `receiver-core`, verifying keys are trusted compile-time constants generated by `BuddyLabsCo` (never attacker-supplied) and signatures are not used as deduplication keys, so RFC 8032 verification in `aws-lc-rs` provides equivalent authenticity while adding zero new crates, zero binary bloat, and zero new RustSec surface.

### Key management and rotation

Design key rotation into `manifest.json` from v1 so a key compromise or scheduled rotation does not strand installed Receivers:

- **Pinned multi-key ring in `receiver-core`**: Embed a static table of `(key_id: &str, public_key: [u8; 32])` with two active slots (`2027-primary` and a pre-generated offline `2027-standby` key). Accept a manifest only if its `key_id` matches an embedded key and the Ed25519 signature verifies over the raw manifest bytes.
- **Rotation flow without downtime**: When rotating from `primary` to `standby`, publish a Core release that adds the next standby key while retaining the old key; once Hosts adopt the release, switch CI signing to `standby` and retire the old key in a subsequent Core release.
- **Private key custody**: Never store the Ed25519 signing private key in public mirror repositories or client repos. Store the active signing key as a protected GitHub Actions environment secret (requiring manual maintainer approval) inside the **private** model training repository, and keep the standby private key offline in a hardware-backed password manager or cold backup.

## Recommended rollout architecture for Pin Glide

To maximize Mainland China reliability at $0/month without requiring an ICP filing up front, deploy an ordered mirror list verified by pinned Ed25519 signatures:

1. **Publish pipeline (private training repo CI)**:
   - Export `model.safetensors`, `tokenizer.json`, `config.json`, and `labels.json` under an immutable version folder (`<version>/`).
   - Generate `manifest.json` containing `schema_version`, monotonic `manifest_seq`, `min_core_version`, `version`, per-file `{ path, size, sha256 }`, and ordered mirror base URLs (or keep mirror base URLs configurable in `receiver-core` so a compromised manifest cannot redirect downloads to an arbitrary host).
   - Sign the exact bytes of `manifest.json` with the private Ed25519 signing key to produce `manifest.json.sig`.
   - Upload the immutable `<version>/` directory first, then update `manifest.json` and `manifest.json.sig`, to:
     1. **ModelScope public model repository** (primary for Mainland China, $0 egress, ModelScope ICP);
     2. **Cloudflare R2 + Custom Domain** (primary for global and Mainland China fallback, $0 egress, Cache Rule for `.safetensors`/`.json`, Free WAF rate limit, Cache Purge on manifest update);
     3. **Public GitHub Releases repo** (`BuddyLabsCo/pin-glide-models`, tertiary global fallback, $0 egress).
2. **Client download order in `receiver-core`**:
   - Fetch `manifest.json` and `manifest.json.sig` with failover across the built-in trusted base URL list (defaulting to Cloudflare R2 custom domain + ModelScope, or racing the manifest `GET` with short connect timeouts), verify Ed25519 immediately, and check `manifest_seq` anti-rollback.
   - Download each immutable bundle file by trying **ModelScope** and **Cloudflare R2** (with GitHub Releases tertiary fallback), streaming directly into a temporary directory with HTTP `Range` resume, exact byte-length enforcement, and streaming SHA-256 verification before atomic swap.
3. **Future ICP-backed upgrade path**: If `BuddyLabsCo` later registers an ICP-filed domain for Pin Glide Service, fronting R2 (or a bandwidth-capped domestic bucket) behind a domestic CDN slots directly into the existing mirror list without changing the verification protocol.

## Primary sources

- [Cloudflare R2 Pricing][cf-r2-pricing]
- [Cloudflare R2 Limits][cf-r2-limits]
- [Cloudflare R2 Public Buckets][cf-r2-public]
- [Cloudflare Cache Default Behavior][cf-cache-default]
- [Cloudflare Pages Limits][cf-pages-limits]
- [Cloudflare Workers Pricing][cf-workers-pricing]
- [Cloudflare WAF Rate Limiting Rules][cf-waf-rl]
- [Cloudflare China Network][cf-china-network]
- [ModelScope Hub][ms-hub] and [ModelScope SDK `file_download.py`][ms-download-src]
- [Alibaba Cloud ESA Free Entrance Plan][aliyun-esa-free], [ESA Usage Limits][aliyun-esa-limits], and [ESA Access Optimization for Chinese Mainland][aliyun-esa-cn]
- [Alibaba Cloud OSS Pricing][aliyun-oss-pricing] and [Alibaba Cloud CDT Internet Data Transfers][aliyun-cdt]
- [Tencent Cloud EdgeOne Free Plan Guide][tc-edgeone-free] and [EdgeOne Use Limits][tc-edgeone-limits]
- [Tencent Cloud COS Free Tier][tc-cos-free] and [COS Traffic Fees][tc-cos-traffic]
- [Qiniu Cloud Free Quota][qiniu-quota] and [Qiniu Cloud CDN Pricing][qiniu-cdn-pricing]
- [Hugging Face Hub Storage Limits][hf-limits] and [HF-Mirror][hf-mirror]
- [GitHub Docs: About Releases][gh-releases]
- [jsDelivr Documentation][jsdelivr-docs] and [jsDelivr Issue #18407 (China ICP)][jsdelivr-icp]
- [rustls-platform-verifier README][rpv-readme]
- [aws-lc-rs `signature` module docs][awslc-sig], [aws-lc-rs `Cargo.toml`][awslc-cargo], and [RustSec advisories for `aws-lc-sys`][rustsec-awslc]
- [ed25519-dalek on crates.io][dalek-crate], [ed25519-dalek `VerifyingKey` docs][dalek-vk], [curve25519-dalek README][curve-readme], and [RUSTSEC-2026-0620][rustsec-curve]

[cf-r2-pricing]: https://developers.cloudflare.com/r2/pricing/
[cf-r2-limits]: https://developers.cloudflare.com/r2/platform/limits/
[cf-r2-public]: https://developers.cloudflare.com/r2/buckets/public-buckets/
[cf-cache-default]: https://developers.cloudflare.com/cache/concepts/default-cache-behavior/
[cf-pages-limits]: https://developers.cloudflare.com/pages/platform/limits/
[cf-workers-pricing]: https://developers.cloudflare.com/workers/platform/pricing/
[cf-waf-rl]: https://developers.cloudflare.com/waf/rate-limiting-rules/
[cf-china-network]: https://developers.cloudflare.com/china-network/
[ms-hub]: https://www.modelscope.cn/models
[ms-download-src]: https://raw.githubusercontent.com/modelscope/modelscope/master/modelscope/hub/file_download.py
[aliyun-esa-free]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/product-overview/how-to-get-esa-for-free
[aliyun-esa-limits]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/product-overview/limits-on-using-esa
[aliyun-esa-cn]: https://www.alibabacloud.com/blog/esa-unlocked-access-optimization-for-chinese-mainland-%E2%80%94-serve-chinese-visitor-from-an-overseas-origin_603609
[aliyun-oss-pricing]: https://www.alibabacloud.com/en/product/oss/pricing?_p_lc=1
[aliyun-cdt]: https://www.alibabacloud.com/help/en/cdt/internet-data-transfers/
[tc-edgeone-free]: https://www.tencentcloud.com/document/product/1145/70405
[tc-edgeone-limits]: https://www.tencentcloud.com/document/product/1145/63620
[tc-cos-free]: https://www.tencentcloud.com/document/product/436/6240
[tc-cos-traffic]: https://www.tencentcloud.com/document/product/436/33776
[qiniu-quota]: https://developer.qiniu.com/account/0-freequota
[qiniu-cdn-pricing]: https://www.qiniu.com/prices/cdn
[hf-limits]: https://huggingface.co/docs/hub/storage-limits
[hf-mirror]: https://hf-mirror.com/
[gh-releases]: https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases
[jsdelivr-docs]: https://www.jsdelivr.com/documentation
[jsdelivr-icp]: https://github.com/jsdelivr/jsdelivr/issues/18407
[rpv-readme]: https://github.com/rustls/rustls-platform-verifier/blob/main/README.md
[awslc-sig]: https://docs.rs/aws-lc-rs/latest/aws_lc_rs/signature/index.html
[awslc-cargo]: https://raw.githubusercontent.com/aws/aws-lc-rs/main/aws-lc-rs/Cargo.toml
[rustsec-awslc]: https://rustsec.org/packages/aws-lc-sys.html
[dalek-crate]: https://crates.io/crates/ed25519-dalek
[dalek-vk]: https://docs.rs/ed25519-dalek/latest/ed25519_dalek/struct.VerifyingKey.html
[curve-readme]: https://github.com/dalek-cryptography/curve25519-dalek/blob/HEAD/curve25519-dalek/README.md
[rustsec-curve]: https://rustsec.org/advisories/RUSTSEC-2026-0620.html
