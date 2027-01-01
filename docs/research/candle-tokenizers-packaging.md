# Research: `candle` and Pure-Rust `tokenizers` Integration, Binary Size, and Cross-Platform Packaging

**Ticket:** [BuddyLabsCo/pin-glide-receiver-core#24](https://github.com/BuddyLabsCo/pin-glide-receiver-core/issues/24) (Part of [#21](https://github.com/BuddyLabsCo/pin-glide-receiver-core/issues/21))
**Scope:** Primary-source verification of `candle` (`0.11.1`) and Hugging Face `tokenizers` (`0.23.2` vs `1.0.1`) inside `pin-glide-receiver-core` under all invariants in [`code-architecture.md`](../../code-architecture.md).

---

## Executive Summary

1. **Use `BertModel` semantics, not `XLMRobertaModel`, for `Multilingual-MiniLM-L12-H384`.**
   `microsoft/Multilingual-MiniLM-L12-H384` declares `"model_type": "bert"`, `"pad_token_id": 0`, `"max_position_embeddings": 512`, and `"type_vocab_size": 2` while pairing with `XLMRobertaTokenizer`. Loading it into `candle_transformers::models::xlm_roberta::XLMRobertaModel` silently corrupts position IDs because `XLMRobertaEmbeddings` masks `input_ids == pad_token_id` (`0`, which is SentencePiece `<s>`) and shifts non-pad positions by `+1`. Because `candle-transformers` compiles 118 model modules and still lacks a token-classification head or CRF, `receiver-core` can either use `candle_transformers::models::bert::BertModel` or implement a ~200-line BERT encoder + 5-label linear head + 5×5 CRF directly on `candle-core` + `candle-nn` (preferred for compile time and `XCFramework` size).
2. **`VarBuilder::from_buffered_safetensors(..., DType::F32, &Device::Cpu)` is 100% safe under `#![forbid(unsafe_code)]`.**
   Mixed FP16/FP32 safetensors widen FP16 tensors to `F32` on load, reuse FP32 tensors without copying, attach no autograd graph (`BackpropOp::none()`), drop the raw safetensors `Vec<u8>` as soon as `VarBuilder` drops, and free all tensor `Vec<f32>` allocations when the model drops.
3. **Pin `tokenizers = "0.23.2"` with `default-features = false, features = ["fancy-regex"]` — NOT `1.0.1` or `kitoken`.**
   `tokenizers 1.0.1` (released `2026-12-24`) explicitly omits character/byte offsets (`Encoding.offsets` is planned, not implemented), and `kitoken 0.11.1` returns only `Vec<TokenId>` with no offset API. Meanwhile, `tokenizers 0.23.2` with `default-features = false, features = ["fancy-regex"]` compiles in **100% pure Rust** (disabling `onig`, `progressbar`, `http`, and `esaxx-rs/cpp`), supports SentencePiece Unigram `tokenizer.json` with byte-exact `Encoding::get_offsets()`, and unifies with `candle-core 0.11.1`'s own `tokenizers = "0.23.1"` dependency with zero version duplication.
4. **Cross-platform and quality-gate compatible with targeted updates.**
   Zero C/C++ build scripts exist in the recommended CPU stack (`candle-core` + `candle-nn` + `tokenizers 0.23.2`), ensuring clean Windows `x86_64-pc-windows-msvc` `+crt-static` (`/MT`), macOS `aarch64-apple-darwin` `XCFramework` (`MACOSX_DEPLOYMENT_TARGET=14.0`), Linux, and future Android builds. `deny.toml` (`cargo-deny 0.22.3`) passes without changes despite transitive `paste` (`RUSTSEC-2024-0436`). `scripts/quality/check.mjs` needs explicit allowlist entries in `DEPENDENCY_ALLOWLISTS["receiver-core"].normalRegistry`, and optional macOS `accelerate` would require adding `"Accelerate"` to `LINK_FRAMEWORKS` in `scripts/ffi/build-apple.mjs`.

---

## 1. `candle` Architecture, FP16→FP32 Loading, Threading, and Memory Lifecycle

### 1.1 Published versions and workspace compatibility

- Latest published Candle crates: `candle-core 0.11.1`, `candle-nn 0.11.1`, `candle-transformers 0.11.1` ([`huggingface/candle/Cargo.toml`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/Cargo.toml#L22-L44)).
- License: `MIT OR Apache-2.0`; Rust edition: `2021` (compatible with `pin-glide-receiver-core`'s pinned Rust `1.99.1`, `edition = "2024"`, `resolver = "3"`).

### 1.2 Critical finding: `BertModel` vs `XLMRobertaModel` for `Multilingual-MiniLM-L12-H384`

Primary-source inspection of [`microsoft/Multilingual-MiniLM-L12-H384/config.json`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/config.json) shows:

```json
{
  "attention_probs_dropout_prob": 0.1,
  "tokenizer_class": "XLMRobertaTokenizer",
  "hidden_act": "gelu",
  "hidden_dropout_prob": 0.1,
  "hidden_size": 384,
  "initializer_range": 0.02,
  "intermediate_size": 1536,
  "layer_norm_eps": 1e-12,
  "max_position_embeddings": 512,
  "model_type": "bert",
  "num_attention_heads": 12,
  "num_hidden_layers": 12,
  "pad_token_id": 0,
  "type_vocab_size": 2,
  "vocab_size": 250037
}
```

Comparing this config against Candle's two encoder modules reveals a silent-bug trap:

| Aspect | `Multilingual-MiniLM-L12-H384` (`config.json`) | `candle_transformers::models::bert::BertModel` | `candle_transformers::models::xlm_roberta::XLMRobertaModel` |
| --- | --- | --- | --- |
| Backbone `model_type` | `"bert"` | Matches (`bert` prefix fallback via `config.model_type`) | Mismatch (expects unprefixed or `roberta.*`) |
| Position IDs | Standard BERT `0..seq_len` (`max_position_embeddings: 512`) | `0..seq_len` ([`bert.rs#L172-L176`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-transformers/src/models/bert.rs#L172-L176)) | **Incompatible:** `cumsum(input_ids != pad_token_id) * mask + pad_token_id` ([`xlm_roberta.rs#L65-L76`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-transformers/src/models/xlm_roberta.rs#L65-L76)). With `pad_token_id: 0` and SentencePiece `<s> = 0`, masks `<s>` as padding and shifts all subsequent positions by `+1`. |
| `type_vocab_size` | `2` | `2` | Typically `1` (loaded from config) |
| Activation (`"gelu"`) | Exact PyTorch `gelu` (`erf`) | `HiddenAct::Gelu => xs.gelu_erf()` ([`bert.rs#L36`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-transformers/src/models/bert.rs#L36)) | `Activation::Gelu => xs.gelu_erf()` ([`activation.rs#L32`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-nn/src/activation.rs#L32)) |
| Token-classification + CRF head | Required (5 BIO labels + 5×5 CRF) | Not provided (only `BertModel`, `BertForMaskedLM`) | Not provided (only `XLMRobertaModel`, `ForMaskedLM`, `ForSequenceClassification`) |

**Recommendation on `candle-transformers`:**
[`candle-transformers/src/models/mod.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-transformers/src/models/mod.rs) exposes 118+ model modules (LLaMA, Whisper, Stable Diffusion, Flux, etc.) and pulls additional dependencies (`fancy-regex 0.19`, `serde_plain`, `tracing`) into `Cargo.lock` and unstripped static libraries. Because Core must add a custom `Linear(384, 5)` token-classification head and 5×5 CRF Viterbi decoder regardless, implementing a minimal BERT encoder (~200 lines) directly on `candle-core` + `candle-nn` avoids compiling `candle-transformers` while staying well within the 500-line file limit in [`scripts/quality/check.mjs`](../../scripts/quality/check.mjs). Prototype [#27](https://github.com/BuddyLabsCo/pin-glide-receiver-core/issues/27) should verify numerical parity against PyTorch `BertForTokenClassification` logits (max abs diff `< 1e-4`) and compare binary size with vs. without `candle-transformers`.

### 1.3 Safe mixed FP16/FP32 safetensors loading under `#![forbid(unsafe_code)]`

- `#![forbid(unsafe_code)]` in `receiver-core` is crate-local; dependencies may use internal `unsafe` for SIMD kernels while `receiver-core` calls only safe APIs.
- `VarBuilder::from_buffered_safetensors(data: Vec<u8>, dtype: DType, dev: &Device)` ([`candle-nn/src/var_builder.rs#L519-L522`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-nn/src/var_builder.rs#L519-L522)) and `VarBuilder::from_slice_safetensors(data: &[u8], dtype: DType, dev: &Device)` ([`var_builder.rs#L525-L528`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-nn/src/var_builder.rs#L525-L528)) are **100% safe functions** (unlike `from_mmaped_safetensors`, which is `pub unsafe fn` due to `memmap2::MmapOptions` UB and Windows file-locking hazards).
- **Exact mixed-precision loading path** when passing `DType::F32` and `&Device::Cpu`:
  1. `BufferedSafetensors::get` calls `self.load(name, dev)?.to_dtype(dtype)?` ([`var_builder.rs#L422-L445`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-nn/src/var_builder.rs#L422-L445)).
  2. For **FP16 tensors** (`st::Dtype::F16`), `candle-core/src/safetensors.rs` deserializes aligned slices or copies unaligned slices into `CpuStorage::F16(Vec<half::f16>)` ([`safetensors.rs#L106-L131`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/safetensors.rs#L106-L131)), then `.to_dtype(DType::F32)` casts elementwise via `half::f16::to_f32()` into `CpuStorage::F32(Vec<f32>)` ([`cpu_backend/mod.rs#L2017-L2020`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/mod.rs#L2017-L2020)).
  3. For **FP32 tensors** (LayerNorm, biases, classification head, 5×5 CRF), `Tensor::to_dtype` short-circuits with `if self.dtype() == dtype { Ok(self.clone()) }` ([`tensor.rs#L2488-L2490`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/tensor.rs#L2488-L2490)) — zero extra allocation or copy.
  4. Loaded tensors are constructed with `BackpropOp::none()` and `is_variable = false`. In `Tensor::to_dtype`, `BackpropOp::new1` checks `if arg.track_op()` ([`op.rs#L1101-L1108`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/op.rs#L1101-L1108)), which is `false`, so no autograd graph references the temporary `F16` tensor and it frees immediately after conversion.

### 1.4 CPU backend threading (`gemm`, `rayon`, `BarrierPool`, optional `accelerate`)

Primary-source inspection of [`candle-core/src/cpu_backend/mod.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/mod.rs#L1446-L1528), [`candle-core/src/cpu_backend/utils.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/utils.rs#L334-L410), and [`candle-core/src/utils.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/utils.rs#L344-L465) shows two distinct CPU execution paths:

1. **Matrix multiplication (`gemm` vs `accelerate`):**
   - Default CPU backend uses pure-Rust `gemm 0.19.0` (`MIT`) with runtime SIMD dispatch (`AVX2`/`AVX-512` on x86_64, `NEON` on aarch64) and `Parallelism::Rayon(get_num_threads())` when `get_num_threads() > 1` ([`cpu_backend/mod.rs#L1483-L1488`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/mod.rs#L1483-L1488)).
   - `gemm` dispatches rayon work onto whichever `rayon::ThreadPool` executes the call. Wrapping inference in a Core-owned `rayon::ThreadPool` (`pool.install(|| model.forward(...))`) bounds `gemm` thread count cleanly **without** calling `std::env::set_var` (which is `unsafe` in Rust edition 2024 and forbidden under `#![forbid(unsafe_code)]`).
   - Optional macOS `accelerate` feature replaces `gemm` with Apple `Accelerate.framework` (`sgemm_`, `vDSP_*`, `vv*`, [`candle-core/src/accelerate.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/accelerate.rs)). Note that `accelerate.rs` still binds legacy `#[link_name = "sgemm_"]` (not `NEWLAPACK`) and rejects `F16` matmul (safe here since inference runs in `F32`).
2. **Parallel elementwise ops (`BarrierPool`):**
   - `unary_map_vec_par` and `binary_map_vec_par` dispatch to a process-global `static BARRIER_POOL: OnceLock<BarrierPool>` when `el_count >= 65_536` (`PAR_ELEMWISE_MIN`, [`cpu_backend/utils.rs#L334-L350`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/utils.rs#L334-L350)).
   - In `Multilingual-MiniLM-L12-H384`, FFN intermediate activations have shape `(1, seq_len, 1536)`, exceeding `65,536` once `seq_len >= 43` (common for SMS/email inputs).
   - `BarrierPool` spawns `candle_num_threads() - 1` persistent threads (`candle-bp-{tid}`), sized from `CANDLE_NUM_THREADS` → `RAYON_NUM_THREADS` → physical cores (`hw.perflevel0.logicalcpu` P-cores on macOS, big-core `/sys/.../cpu_capacity` heuristic on Linux, `num_cpus::get_physical()` on Windows). Workers spin for `DEFAULT_BARRIER_POOL_SPIN_LIMIT = 25_000` loops before calling `std::thread::park()` (zero idle CPU once parked), and on macOS elevate to `QOS_CLASS_USER_INTERACTIVE` ([`candle-core/src/utils.rs#L483-L491`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/utils.rs#L483-L491)).
   - **Implication for `#29`:** Because `std::env::set_var` is `unsafe` in edition 2024, `receiver-core` cannot override `CANDLE_NUM_THREADS` internally. `Core` should run inference on a dedicated single-flight blocking worker (serialized per extraction, inside a small `rayon::ThreadPool` if needed) and verify idle CPU and wake latency of `BarrierPool` in prototype `#27`.

### 1.5 Memory footprint and release on drop

- Every CPU `Tensor` holds `Arc<Tensor_>` → `Arc<RwLock<Storage>>` → `CpuStorage::F32(Vec<f32>)` ([`tensor.rs#L24-L66`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/tensor.rs#L24-L66), [`cpu_backend/mod.rs#L22-L38`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu_backend/mod.rs#L22-L38)).
- **Lifecycle for a ~59 MB mixed FP16/FP32 `model.safetensors`:**
  - **During load (peak):** Raw `Vec<u8>` buffer (~59 MB inside `BufferedSafetensors`) + converted `F32` model tensors (~118 MB) + single temporary `F16` tensor during conversion (≤15 MB for a `20k × 384` embedding table) ≈ **~192 MB peak**.
  - **After `VarBuilder` drops (warm):** Raw `Vec<u8>` is freed immediately; resident weights drop to **~118 MB**.
  - **After model + `Tokenizer` drop (idle):** All weight `Vec<f32>` buffers and `tokenizers::models::unigram::Unigram`'s per-instance `Cache<String, Vec<String>>` ([`unigram/model.rs#L21`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/src/models/unigram/model.rs#L21)) are freed immediately to the OS allocator.
- **Residual process allocations:** `BARRIER_POOL` (and any `rayon` pool) are `OnceLock` statics whose worker thread stacks persist until process exit (a few MB, independent of model size). Additionally, OS allocators (Linux glibc `malloc`, macOS `libmalloc`, Windows Heap) may retain freed pages in free lists rather than immediately lowering RSS; prototype `#27` must measure real post-drop RSS across Windows, macOS, and Linux.

---

## 2. Pure-Rust `tokenizers` Dependency Audit and `deny.toml` Compatibility

### 2.1 Why `tokenizers 0.23.2` (not `1.0.1` or `kitoken`) is required

| Option | Version | License | Pure Rust? | SentencePiece Unigram `tokenizer.json` | Character/Byte Offsets | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `tokenizers` (`0.23.x`) | **`0.23.2`** | `Apache-2.0` | **Yes** (`default-features = false, features = ["fancy-regex"]`) | Yes (`Unigram` + `Precompiled` normalizer + `Metaspace`) | **Yes:** `Encoding::get_offsets() -> &[(usize, usize)]` (UTF-8 byte offsets aligned through normalization) | **Recommended** |
| `tokenizers` (`1.0.x`) | `1.0.1` | `Apache-2.0` | Yes (`tk-encode` + `tk-serialize` + `tk-convert`) | Yes | **No:** `Encoding.offsets`, `word_ids`, `char_to_token` are unimplemented ([`roadmap.mdx`](https://github.com/huggingface/tokenizers/blob/v1.0.1/docs/source-doc-builder/roadmap.mdx)) | **Blocked** until v1 adds offsets |
| `kitoken` | `0.11.1` | `BSD-2-Clause` | Yes | Yes (`convert-tokenizers`) | **No:** `Kitoken::encode` returns only `Result<Vec<TokenId>, EncodeError>` ([`kitoken/src/lib.rs#L283`](https://github.com/Systemcluster/kitoken/blob/main/src/lib.rs#L283)) | **Unusable** for span extraction |

Primary-source proof:
- Hugging Face `tokenizers v1.0.1`'s [`docs/source-doc-builder/roadmap.mdx`](https://github.com/huggingface/tokenizers/blob/v1.0.1/docs/source-doc-builder/roadmap.mdx) and [`tokenizers/src/lib.rs#L66-L69`](https://github.com/huggingface/tokenizers/blob/v1.0.1/tokenizers/src/lib.rs#L66-L69) explicitly instruct: *"Offsets and alignment: `Encoding.offsets`, `word_ids`, `sequence_ids`, `char_to_token` — Planned — Use `tokenizers` `0.23` when you need to map tokens back to the text."*
- **Zero-duplication Cargo unification:** [`candle-core 0.11.1/Cargo.toml#L38-L39`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/Cargo.toml#L38-L39) already declares on all non-wasm32 targets:
  ```toml
  [target.'cfg(not(target_arch = "wasm32"))'.dependencies]
  tokenizers = { workspace = true, features = ["fancy-regex"] } # version = "0.23.1", default-features = false
  ```
  (used by `candle-core/src/quantized/tokenizer.rs`). Declaring `tokenizers = { version = "0.23.2", default-features = false, features = ["fancy-regex"] }` in `receiver-core` unifies with `candle-core`'s requirement into a **single** `tokenizers 0.23.2` crate in `Cargo.lock`.

### 2.2 Verification of 100% pure-Rust build (zero C/C++ dependencies)

Inspecting [`huggingface/tokenizers@v0.23.2/tokenizers/Cargo.toml`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/Cargo.toml):

```toml
[dependencies]
onig = { version = "6.5.1", default-features = false, optional = true }
indicatif = { version = "0.18", optional = true }
hf-hub = { version = "0.4.1", features = ["ureq"], default-features = false, optional = true }
fancy-regex = { version = "0.17", optional = true }
esaxx-rs = { version = "0.1.10", default-features = false, features = [] }
spm_precompiled = "0.1.3"
daachorse = "3.0.0"
# ... pure-Rust crates (regex, rayon, serde, serde_json, unicode-*, ahash, dary_heap, compact_str)

[features]
default = ["progressbar", "onig", "esaxx_fast"]
esaxx_fast = ["esaxx-rs/cpp"]
progressbar = ["indicatif"]
http = ["hf-hub"]
```

With `default-features = false, features = ["fancy-regex"]`:
- `onig` (C Oniguruma) is **omitted**.
- `progressbar` (`indicatif`) is **omitted**.
- `http` (`hf-hub` / `ureq`) is **omitted** (preserving Core's single-stack `rustls` / zero-`native-tls` rule).
- `esaxx_fast` (`esaxx-rs/cpp`) is **omitted**.
- **Audit of `esaxx-rs 0.1.10` with `default-features = false`:** In [`Narsil/esaxx-rs/Cargo.toml`](https://github.com/Narsil/esaxx-rs/blob/main/Cargo.toml) and [`Narsil/esaxx-rs/build.rs`](https://github.com/Narsil/esaxx-rs/blob/main/build.rs), `cc` is optional behind `feature = "cpp"`. When `cpp` is off, `build.rs` compiles to `fn main() {}` (no C++ compiler invoked) and `src/lib.rs` compiles only safe Rust (`suffix_rs`). Furthermore, `esaxx_rs` is referenced exclusively in `UnigramTrainer` ([`unigram/trainer.rs#L228-L231`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/src/models/unigram/trainer.rs#L228-L231)) and is never executed during inference; `Unigram::tokenize` runs pure-Rust `daachorse` trie search + Viterbi `Lattice` ([`unigram/model.rs`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/src/models/unigram/model.rs)).
- **Audit of `spm_precompiled 0.1.3`:** Pure Rust (`Apache-2.0`; depends only on `base64`, `nom`, `unicode-segmentation`, optional `serde`) and maps SentencePiece `precompiled_charsmap` transformations back to original UTF-8 byte offsets via `NormalizedString::transform` ([`normalizers/precompiled.rs`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/src/normalizers/precompiled.rs)).
- **Exact offset semantics:** [`Encoding::get_offsets()`](https://github.com/huggingface/tokenizers/blob/v0.23.2/tokenizers/src/tokenizer/encoding.rs#L143) returns `&[(usize, usize)]` (UTF-8 byte start/end indices into the original input `&str`), enabling exact substring extraction (`&original[start..end]`) for BIO/CRF spans without re-decoding subwords.

### 2.3 Licenses and `deny.toml` (`cargo-deny 0.22.3`) compatibility

- **Licenses:** All direct and key transitive crates use permissive licenses: `candle-core` / `candle-nn` (`MIT OR Apache-2.0`), `tokenizers` (`Apache-2.0`), `gemm` (`MIT`), `safetensors` (`Apache-2.0`), `spm_precompiled` (`Apache-2.0`), `esaxx-rs` (`Apache-2.0`), `daachorse` (`MIT OR Apache-2.0`), `fancy-regex` (`MIT`).
- **RustSec advisory check (`deny.toml`):**
  - Both `gemm 0.19.0` ([`gemm/Cargo.toml`](https://github.com/sarah-quinones/gemm/blob/main/gemm/Cargo.toml#L18)) and `tokenizers 0.23.2` depend transitively on `paste` (`RUSTSEC-2024-0436`, unmaintained).
  - Repository [`deny.toml`](../../deny.toml) contains only `[advisories]\nignore = []` and CI runs pinned `cargo-deny 0.22.3` ([`scripts/quality/tools.lock.json`](../../scripts/quality/tools.lock.json)).
  - Verified in [`EmbarkStudios/cargo-deny@0.22.3/src/advisories/cfg.rs#L456`](https://github.com/EmbarkStudios/cargo-deny/blob/0.22.3/src/advisories/cfg.rs#L456) and [`src/advisories.rs#L144-L157`](https://github.com/EmbarkStudios/cargo-deny/blob/0.22.3/src/advisories.rs#L144-L157): the default `unmaintained` scope is `Scope::Workspace` (direct workspace dependencies only). Thus transitive `paste` does **not** fail `cargo deny --locked check advisories` under the existing `deny.toml`, while real security vulnerabilities and yanked crates still fail CI.
- **Minor version coexistence:** `tokenizers 0.23.2` brings `getrandom 0.3` alongside `receiver-core`'s `getrandom 0.4`, and `spm_precompiled 0.1.3` brings `base64 0.13` alongside `base64 0.23`. `deny.toml` does not enable `[bans]`, so Cargo resolves these without error. Live `cargo deny --locked check advisories` against the resolved `Cargo.lock` must still run in `#27`.

---

## 3. Cross-Platform Build, Binary Size, and Quality/FFI Gate Impact

### 3.1 Platform compatibility matrix

| Target | Build mode / constraints | Compatibility findings | Action required |
| --- | --- | --- | --- |
| **Windows** `x86_64-pc-windows-msvc` | `RUSTFLAGS="-C target-feature=+crt-static"` (`/MT`), `AWS_LC_SYS_PREBUILT_NASM=1` ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) | **Clean.** Zero C/C++ `build.rs` crates in the recommended `candle-core` + `candle-nn` + `tokenizers 0.23.2` (`fancy-regex`) graph, avoiding `/MD` vs `/MT` CRT link conflicts. `from_buffered_safetensors` reads bytes and closes handles immediately, preventing Windows file-lock errors during hot-update replacement. | Verify full `+crt-static` build and test run in `#27`. |
| **macOS** `aarch64-apple-darwin` (`XCFramework`) | `staticlib`, unstripped Release, `MACOSX_DEPLOYMENT_TARGET=14.0`, Swift 6 smoke test ([`scripts/ffi/build-apple.mjs`](../../scripts/ffi/build-apple.mjs)) | **Clean with default pure-Rust `gemm`.** `gemm 0.19.0` uses NEON SIMD and `sysctl` (no extra framework links). Objects inherit `MACOSX_DEPLOYMENT_TARGET=14.0`.<br>**If optional `accelerate` is enabled:** [`accelerate-src/build.rs`](https://github.com/blas-lapack-rs/accelerate-src/blob/main/build.rs) emits `cargo:rustc-link-lib=framework=Accelerate`, which is **dropped** in a `.a` `staticlib`; Swift/Xcode linking will fail with undefined `_sgemm_` / `_vDSP_*` symbols unless `"Accelerate"` is added to `LINK_FRAMEWORKS` in `scripts/ffi/build-apple.mjs`. | Default to pure-Rust `gemm`; optionally benchmark `accelerate` in `#27` before deciding whether to expand `LINK_FRAMEWORKS`. |
| **Linux** `x86_64` / `aarch64` | CI `ubuntu-24.04`, `cargo clippy -D warnings`, `cargo test --locked` | **Clean.** [`candle-core/src/cpu/features.rs`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/cpu/features.rs) detects AVX2/FMA/F16C/AVX-512 and NEON/dotprod/i8mm at runtime with standard `std::is_*_feature_detected!`. | Measure RSS and latency in `#27`. |
| **Future Android** `aarch64-linux-android` | Future UniFFI Kotlin/AAR target | **Clean.** Zero C++ build scripts avoids Android NDK `libc++_shared.so` packaging issues. Linux-only `pthread_setaffinity_np` in [`candle-core/src/utils.rs#L494`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/utils.rs#L494) is gated by `#[cfg(target_os = "linux")]`, which evaluates to `false` on `target_os = "android"`, avoiding Bionic mismatches. | Keep Android cross-compilation check optional until AAR pipeline lands. |

### 3.2 Binary-size impact

- **Weights are never embedded:** The ~59 MB `model.safetensors` and `tokenizer.json` are downloaded/stored separately in Host data storage and never enter binaries, Core Source Bundles, or `XCFramework` archives.
- **Code-size drivers:**
  - `candle-core` + `gemm 0.19.0` (multi-ISA AVX2/AVX-512/NEON microkernels across `f16`/`f32`/`f64`/`c32`/`c64`) + `tokenizers 0.23.2` (`daachorse`, `fancy-regex`, Unicode normalization/category tables) add noticeable compiled code size.
  - Because [`scripts/ffi/build-apple.mjs`](../../scripts/ffi/build-apple.mjs) builds an **unstripped** Release `libreceiver_core_ffi.a` so `uniffi-bindgen-swift --xcframework` can inspect embedded metadata, unused monomorphizations increase the `ReceiverCoreFFI-vX.Y.Z-macos-arm64.xcframework.zip` archive size even when the downstream Swift linker dead-strips them from the final macOS app.
  - **Omitting `candle-transformers`** (118+ unused model implementations) is the single highest-leverage compile-time and archive-size reduction available without sacrificing safety or maintainability.
- **Empirical measurement required:** Exact Release binary deltas (Windows `+crt-static`, Linux, unstripped macOS `libreceiver_core_ffi.a` + `.xcframework.zip`, and dead-stripped Swift smoke binary) must be recorded in prototype `#27`.

### 3.3 Repository quality gates, `api-parity.json`, and symbol hygiene

1. **Dependency allowlist ([`scripts/quality/check.mjs#L27-L59`](../../scripts/quality/check.mjs#L27-L59)):**
   - `DEPENDENCY_ALLOWLISTS["receiver-core"].normalRegistry` must be updated to allow `candle-core`, `candle-nn`, and `tokenizers` (plus `candle-transformers` only if adopted, and `rayon` only if Core directly constructs a bounded pool).
   - `DEPENDENCY_ALLOWLISTS["receiver-core-ffi"]` requires **zero** ML dependencies — all Candle/tokenizers usage stays strictly inside `receiver-core`.
   - The `native-tls` check in `validateDependenciesMetadata` passes because neither `candle-core`/`candle-nn` nor `tokenizers` (without `http`) depends on `native-tls` or `hf-hub`.
2. **Apple symbol hygiene ([`scripts/ffi/build-apple.mjs#L52-L74`](../../scripts/ffi/build-apple.mjs#L52-L74)):**
   - `ALWAYS_FORBIDDEN_SYMBOL_PATTERNS` checks `/development[_-]transport/i`, `/test[_-]support/i`, `/test_code/i`, and `/uniffi_bindgen/i`.
   - `candle-core` exports `pub mod test_utils;` ([`candle-core/src/lib.rs#L77`](https://github.com/huggingface/candle/blob/e3e84bdddd7166561f862054a54a82fa49bde1b8/candle-core/src/lib.rs#L77)), which does **not** match `test[_-]support` or `test_code`, and `tokenizers 0.23.2` has no matching symbols. Still, `#27` must run `node scripts/ffi/build-apple.mjs --release --smoke-test` to verify end-to-end.
3. **Bidirectional API parity ([`crates/receiver-core-ffi/api-parity.json`](../../crates/receiver-core-ffi/api-parity.json)):**
   - Keep all `candle` and `tokenizers` types strictly `pub(crate)` inside `receiver-core` so no third-party ML types enter the rustdoc JSON API surface or UniFFI contract.
   - Any new public Core types/commands/events for local model readiness or hot-update must be mapped 1:1 in `receiver-core-ffi` (no `_ =>` or `..` wildcards) and declared in `api-parity.json`.
4. **500-line file limit (`MAX_RUST_LINES = 500`):**
   - Split local extraction into focused modules (e.g., `encoder.rs`, `crf.rs`, `tokenizer.rs`, `runtime.rs`) so every handwritten `.rs` file stays well under 500 lines.

---

## 4. Concrete Recommendations for Downstream Tickets (`#27` and `#29`)

1. **Dependencies to adopt in `crates/receiver-core/Cargo.toml`:**
   ```toml
   candle-core = { version = "0.11.1", default-features = false }
   candle-nn = { version = "0.11.1", default-features = false }
   tokenizers = { version = "0.23.2", default-features = false, features = ["fancy-regex"] }
   ```
   *(Add `candle-transformers = { version = "0.11.1", default-features = false }` only if `#27` shows negligible archive-size impact vs. a ~200-line BERT encoder on `candle-core` + `candle-nn`.)*
2. **Model backbone:** Use **BERT** positional embeddings (`0..seq_len`, `pad_token_id = 0`, `type_vocab_size = 2`, `gelu_erf`), matching `microsoft/Multilingual-MiniLM-L12-H384/config.json` (`"model_type": "bert"`), paired with its pruned `XLMRobertaTokenizer` (`tokenizer.json`) via `tokenizers 0.23.2`.
3. **Prototype `#27` verification checklist:**
   - Verify logit parity against PyTorch `BertForTokenClassification` + 5×5 CRF.
   - Benchmark cold-start load + inference latency (`< 2s` target) with pure-Rust `gemm` (and optionally compare macOS `accelerate`).
   - Measure peak load RSS, steady warm RSS, and post-drop idle RSS on Windows, macOS, and Linux, plus `BarrierPool` idle CPU.
   - Record Release binary and unstripped `XCFramework.zip` size deltas, `cargo deny --locked check advisories`, Windows `+crt-static` build, and `scripts/ffi/build-apple.mjs --release --smoke-test`.
