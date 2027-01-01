# Multilingual-MiniLM vocabulary pruning, RTX 2060 Super training stack, and FP16 safetensors export

Stage-1 offline training for Pin Glide's local verification-code extractor targets a vocabulary-pruned 12-layer, 384-hidden Multilingual MiniLM encoder with a 5-label BIO linear head and a 5x5 Conditional Random Field (CRF) trained on an NVIDIA RTX 2060 Super (8 GB VRAM, Turing `sm_75`). Primary-source verification of Hugging Face checkpoints, `candle-transformers`, `transformers`, `tokenizers`, `sentencepiece`, and PyTorch reveals four decisive engineering constraints: `microsoft/Multilingual-MiniLM-L12-H384` uses a BERT backbone (`candle_transformers::models::bert::BertModel`, 0-indexed positions) paired with an XLM-RoBERTa Unigram tokenizer (`pad_token_id` must be overridden from `0` to `1` before PyTorch fine-tuning); safe pruning from 250,037 rows to 20,000 Chinese, English, and ASCII tokens cuts total parameters from 117.5M to 29.2M (55.76 MiB mixed FP16/FP32 `model.safetensors`) while preserving exact SentencePiece Unigram scores and cross-runtime offset alignment; Turing `sm_75` lacks native BFloat16 Tensor Cores and silently emulates BF16 unless checked with `including_emulation=False`, requiring FP16 Automatic Mixed Precision (AMP) with `GradScaler` and Memory-Efficient Scaled Dot-Product Attention (SDPA); and CRF log-sum-exp plus R-Drop Kullback-Leibler (KL) loss must run in FP32 outside FP16 autocast to avoid overflow.

## Base checkpoint selection and Candle architecture compatibility

Multilingual MiniLM checkpoints on Hugging Face split across two incompatible Transformer architectures (`bert` versus `xlm-roberta`), so choosing the wrong Candle module either fails configuration deserialization or produces out-of-bounds position indices.

### Checkpoint comparison across primary Hugging Face configurations

Inspection of raw `config.json`, `tokenizer_config.json`, `special_tokens_map.json`, and model cards on Hugging Face establishes the exact differences across the three candidate 12-layer, 384-hidden multilingual checkpoints:

| Property | [`microsoft/Multilingual-MiniLM-L12-H384`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/config.json) | [`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/config.json) | [`nreimers/mMiniLMv2-L12-H384-distilled-from-XLMR-Large`](https://huggingface.co/nreimers/mMiniLMv2-L12-H384-distilled-from-XLMR-Large/raw/main/config.json) |
| :--- | :--- | :--- | :--- |
| Upstream lineage | MiniLMv1 distilled from XLM-R Base ([MiniLM paper](https://arxiv.org/abs/2002.10957)) | Mean-pooled sentence-similarity fine-tune of `microsoft/Multilingual-MiniLM-L12-H384` ([SBERT README](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/README.md)) | MiniLMv2 distilled from XLM-R Large ([`microsoft/unilm` README](https://github.com/microsoft/unilm/blob/master/minilm/README.md)) |
| `model_type` | `"bert"` | `"bert"` | `"xlm-roberta"` |
| `vocab_size` | `250037` | `250037` | `250002` |
| `max_position_embeddings` | `512` | `512` (`sentence_bert_config.json` caps inference at `128`) | `514` |
| `pad_token_id` | `0` (mismatches tokenizer `<pad>` ID `1`) | `0` (mismatches tokenizer `<pad>` ID `1`) | `1` (matches tokenizer `<pad>` ID `1`) |
| `type_vocab_size` | `2` | `2` | `1` |
| `layer_norm_eps` | `1e-12` | `1e-12` | `1e-5` |
| `hidden_size` / layers / heads / FFN | `384` / `12` / `12` / `1536` (`gelu`) | `384` / `12` / `12` / `1536` (`gelu`) | `384` / `12` / `12` / `1536` (`gelu`) |
| Shipped weight and tokenizer files | `pytorch_model.bin`, `sentencepiece.bpe.model` (no `tokenizer.json`, empty `tokenizer_config.json`) | `model.safetensors`, `pytorch_model.bin`, `tokenizer.json`, `sentencepiece.bpe.model` | `pytorch_model.bin`, `tokenizer.json`, `sentencepiece.bpe.model` |
| License metadata | `mit` (first-party Microsoft Hub repo) | `apache-2.0` | Unset in Hub metadata (upstream [`microsoft/unilm`](https://github.com/microsoft/unilm/blob/master/minilm/README.md) is MIT) |
| Matching Candle module | [`candle_transformers::models::bert::BertModel`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs) | [`candle_transformers::models::bert::BertModel`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs) | [`candle_transformers::models::xlm_roberta::XLMRobertaModel`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/xlm_roberta.rs) |

Use **`microsoft/Multilingual-MiniLM-L12-H384`** as the primary Stage-1 base checkpoint. Unlike `paraphrase-multilingual-MiniLM-L12-v2`, which collapses token representations toward sentence-level cosine similarity over 128-token inputs ([`sentence_bert_config.json`](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/sentence_bert_config.json)), Microsoft's checkpoint is task-agnostic and directly evaluated on span extraction (63.2 MLQA F1; [model card](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/README.md)). If an offline ablation later evaluates MiniLMv2 (`nreimers/mMiniLMv2-L12-H384-distilled-from-XLMR-Large`, 64.9 MLQA F1), treat it as a separate `xlm-roberta` architecture family because its position embeddings, `layer_norm_eps`, and `type_vocab_size` are not interchangeable with `BertModel`.

### Why `microsoft/Multilingual-MiniLM-L12-H384` requires Candle's `bert` module, not `xlm_roberta`

The [model card](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/README.md), [`convert_model.py`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/convert_model.py), and Microsoft's [`run_xnli.py`](https://github.com/microsoft/unilm/blob/master/minilm/examples/run_xnli.py) explicitly pair `BertConfig` and `BertModel` with `XLMRobertaTokenizer`. Loading those weights into [`candle-transformers/src/models/xlm_roberta.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/xlm_roberta.rs) fails in three concrete ways:

1. **Position embedding offset and out-of-bounds panic**: In Hugging Face [`BertEmbeddings.forward`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/bert/modeling_bert.py) and Candle's [`bert.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs), `position_ids` are 0-indexed (`0..seq_len`). In [`modeling_xlm_roberta.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/xlm_roberta/modeling_xlm_roberta.py) and Candle's [`xlm_roberta.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/xlm_roberta.rs), `XLMRobertaEmbeddings::forward` computes `position_ids = (mask.cumsum(1) * mask) + padding_idx`, shifting non-padding positions to `1..seq_len` (when `padding_idx = 0`) or `2..seq_len + 1` (when `padding_idx = 1`). On a `[512, 384]` `position_embeddings` matrix, every sequence position reads the wrong row and a 512-token input indexes `512` or `513`, causing a runtime out-of-bounds error.
2. **Deserialization failure on `position_embedding_type`**: `xlm_roberta::Config` declares `pub position_embedding_type: String` without `#[serde(default)]`, whereas `microsoft/Multilingual-MiniLM-L12-H384/config.json` (and `nreimers/mMiniLMv2-.../config.json`) omits that field. In contrast, `bert::Config` annotates `position_embedding_type` and `use_cache` with `#[serde(default)]`, so `microsoft/Multilingual-MiniLM-L12-H384/config.json` deserializes directly once `vocab_size` is updated.
3. **Activation function parity**: `bert.rs` dispatches `HiddenAct::Gelu` to exact `xs.gelu_erf()`, matching PyTorch's `BertModel` (`hidden_act: "gelu"`).

### Critical `pad_token_id: 0` fine-tuning trap and tensor naming conventions

Three subtle checkpoint details require explicit handling in the training script before fine-tuning or export:

- **Override `config.pad_token_id` from `0` to `1` in PyTorch**: `microsoft/Multilingual-MiniLM-L12-H384/config.json` sets `"pad_token_id": 0`, while `XLMRobertaTokenizer` maps `0` to `<s>` and `1` to `<pad>` ([`XLMRobertaConverter`](https://github.com/huggingface/transformers/blob/main/src/transformers/convert_slow_tokenizer.py)). Because [`BertEmbeddings.__init__`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/bert/modeling_bert.py) builds `nn.Embedding(config.vocab_size, config.hidden_size, padding_idx=config.pad_token_id)`, leaving `pad_token_id = 0` zeroes gradients on `<s>` (row 0) during backpropagation while leaving `<pad>` (row 1) trainable. Setting `config.pad_token_id = 1` before constructing the fine-tuning model aligns embedding gradient masking with `<pad>` without altering `BertEmbeddings.forward` position indices (which do not consult `pad_token_id`).
- **Avoid `AutoTokenizer` on the raw Microsoft checkpoint**: `microsoft/Multilingual-MiniLM-L12-H384` ships an empty [`tokenizer_config.json`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/tokenizer_config.json) and no `tokenizer.json`, so the [model card](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/README.md) warns that `AutoTokenizer` fails to resolve the tokenizer. Load `sentencepiece.bpe.model` explicitly via `XLMRobertaTokenizer` / `XLMRobertaConverter` during the offline pruning step, then save a self-contained `tokenizer.json` and `tokenizer_config.json` for both training and Rust inference.
- **Tensor naming compatibility with `candle_transformers::models::bert::BertModel`**: Bare `BertModel` checkpoints store unprefixed names (`embeddings.word_embeddings.weight`, `encoder.layer.{0..11}.*`), while `BertForTokenClassification` or a custom `BertCrf` wrapper prefixes backbone tensors with `bert.` (`bert.embeddings.*`, `bert.encoder.layer.{0..11}.*`) alongside `classifier.weight`, `classifier.bias`, `crf.transitions`, `crf.start_transitions`, and `crf.end_transitions`. In [`bert.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs), `BertModel::load` automatically resolves both unprefixed tensors and `{model_type}.embeddings` / `{model_type}.encoder` prefixes, and `candle_nn::layer_norm` accepts both `weight`/`bias` and legacy `gamma`/`beta` names ([`layer_norm.rs`](https://github.com/huggingface/candle/blob/main/candle-nn/src/layer_norm.rs)). Strip unused `pooler.dense.*` and non-persistent `embeddings.position_ids` buffers at export time.

## SentencePiece Unigram vocabulary pruning and offset-preserving `tokenizer.json`

Pruning `microsoft/Multilingual-MiniLM-L12-H384` from `250,037` rows down to `20,000` Chinese, English, and ASCII tokens eliminates 88.3M unused embedding parameters (75.2% of the model) without breaking special token IDs or cross-runtime character offset mapping, provided the Fairseq ID shift, single-character coverage, and unmodified Unigram log-probabilities are preserved.

### Exact Fairseq-to-SentencePiece ID mapping

Although the file is named `sentencepiece.bpe.model` for historical Fairseq reasons, XLM-RoBERTa's SentencePiece archive is a **Unigram** model (`byte_fallback = False`) containing 250,000 pieces (`proto.pieces[0..249999]`), as verified in [`XLMRobertaTokenizer`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/xlm_roberta/tokenization_xlm_roberta.py) and [`XLMRobertaConverter`](https://github.com/huggingface/transformers/blob/main/src/transformers/convert_slow_tokenizer.py):

| `sentencepiece.bpe.model` index (`spm_id`) | Piece in `ModelProto` | XLM-R model token ID (`old_model_id`) | Role |
| :--- | :--- | :--- | :--- |
| `0` | `<unk>` (`UNKNOWN = 2`) | `3` | Unknown token (`unk_id = 3`) |
| `1` | `<s>` (`CONTROL = 3`) | `0` | BOS / CLS token |
| `2` | `</s>` (`CONTROL = 3`) | `2` | EOS / SEP token |
| *(not in SentencePiece)* | N/A | `1` | `<pad>` inserted by Fairseq |
| `3 .. 249999` | Normal subwords (`NORMAL = 1`) | `spm_id + 1` (`4 .. 250000`) | Regular vocabulary pieces |
| *(not in SentencePiece)* | N/A | `250001` | `<mask>` appended at end |
| *(not in SentencePiece)* | N/A | `250002 .. 250036` | 35 unused trailing embedding rows in `microsoft/Multilingual-MiniLM-L12-H384` |

Every normal piece shifts by `+1` between `ModelProto.pieces` and `word_embeddings.weight` (`old_model_id = spm_id + 1`). Slicing `word_embeddings.weight` with raw `spm_id` instead of `spm_id + 1` silently misaligns every subword embedding by one row.

### Safe pruning algorithm and Unigram score invariant

Follow this deterministic procedure to prune `sentencepiece.bpe.model` to `V_new = 20,000` (a multiple of 8 for Turing FP16 Tensor Core alignment) and slice `word_embeddings.weight`:

1. **Parse the source protobuf**: Load `sentencepiece.bpe.model` via `sentencepiece.sentencepiece_model_pb2.ModelProto` ([SentencePiece Python README](https://github.com/google/sentencepiece/blob/master/python/README.md) and [`sentencepiece_model.proto`](https://github.com/google/sentencepiece/blob/master/src/sentencepiece_model.proto)). Verify `len(proto.pieces) == 250000` and `proto.pieces[0..3]` are `<unk>`, `<s>`, `</s>`.
2. **Build the guaranteed-coverage keep set (`spm_id >= 3`)**: Because XLM-R sets `byte_fallback=False`, any character absent as a single-character piece collapses to `<unk>` (ID `3`). Force-retain these normal pieces first:
   - The metaspace marker `▁` (`U+2581`) and every single printable ASCII character (`0x20`–`0x7E`), plus `▁`-prefixed single ASCII digits and letters (`▁0`–`▁9`, `▁A`–`▁Z`, `▁a`–`▁z`) so alphanumeric verification codes, URLs, and separators (`-`, `_`, `:`, `#`, `/`, `.`) never produce `<unk>`.
   - Fullwidth ASCII/digits (`０`–`９`, `Ａ`–`Ｚ`, `ａ`–`ｚ`), common CJK punctuation (`【`, `】`, `（`, `）`, `《`, `》`, `，`, `。`, `：`, `；`, `！`, `？`, `、`, `—`), and common SMS currency/symbol characters.
   - Single-character pieces for standard Simplified and Traditional Chinese characters (for example, GB2312 Level-1/Level-2 plus common Traditional forms, roughly 4,500 to 6,500 Hanzi present in XLM-R's vocab).
   - Multi-digit numeric pieces present in XLM-R (`00`–`99`, common 3–4 digit chunks) if desired, or retain single digits plus corpus-observed numeric pieces consistently between training and inference.
3. **Fill remaining slots up to `K = V_new - 5` (`19,995` normal pieces)**: Score remaining `proto.pieces[3:]` by frequency across a Chinese + English SMS and general text corpus (filtering out scripts outside Latin/CJK/ASCII/common symbols) and take the top entries until `len(kept_spm_ids) == 19995`, sorted in ascending `old_spm_id` order.
4. **Keep original Unigram log-probabilities unmodified**: Do not re-normalize surviving piece scores by subtracting `log(Z_kept)`. In Hugging Face `tokenizers` ([`unigram/lattice.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/tokenizers/src/models/unigram/lattice.rs)), Viterbi maximizes the sum of piece scores (`backtrace_score + rnode.score`). Because `Z_kept < 1`, adding the positive constant `-log(Z_kept)` to every piece rewards paths with more pieces (`+2C` for a two-piece split versus `+1C` for a one-piece match) and distorts segmentation toward over-splitting. Retaining original SentencePiece log-probabilities preserves the exact relative Viterbi preference among all surviving pieces.
5. **Rebuild `tokenizer.json` with exact pipeline components**: Construct the `Unigram` vocabulary list as `[("<s>", 0.0), ("<pad>", 0.0), ("</s>", 0.0), ("<unk>", 0.0)] + [(proto.pieces[i].piece, proto.pieces[i].score) for i in kept_spm_ids] + [("<mask>", 0.0)]` with `unk_id = 3` and `byte_fallback = False`. Preserve the exact `normalizers.Precompiled(proto.normalizer_spec.precompiled_charsmap)` normalizer (which handles SentencePiece NFKC-style normalization while tracking character alignments), `pre_tokenizers.Sequence([WhitespaceSplit(), Metaspace(replacement="▁", prepend_scheme="always")])` (or the equivalent `XLMRobertaConverter` pipeline from [`convert_slow_tokenizer.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/convert_slow_tokenizer.py)), `decoders.Metaspace`, `processors.TemplateProcessing(single="<s> $A </s>", pair="<s> $A </s> </s> $B </s>", special_tokens=[("<s>", 0), ("</s>", 2)])`, and `added_tokens` updating `<mask>`'s ID to `V_new - 1` (`19999`).
6. **Slice `word_embeddings.weight` atomically**: Build `keep_old_model_ids = [0, 1, 2, 3] + [i + 1 for i in kept_spm_ids] + [250001]`, gather `new_emb = old_emb[keep_old_model_ids].clone()`, update `config.vocab_size = len(keep_old_model_ids)`, and set `config.pad_token_id = 1`.

```python
import torch

keep_old_model_ids = [0, 1, 2, 3] + [i + 1 for i in kept_spm_ids] + [250001]
index = torch.tensor(keep_old_model_ids, dtype=torch.long)

with torch.no_grad():
    old_weight = model.embeddings.word_embeddings.weight.data
    new_weight = old_weight.index_select(0, index).clone()
    new_emb = torch.nn.Embedding(len(keep_old_model_ids), model.config.hidden_size, padding_idx=1)
    new_emb.weight.copy_(new_weight)
    model.embeddings.word_embeddings = new_emb
    model.config.vocab_size = len(keep_old_model_ids)
    model.config.pad_token_id = 1
```

This gather operation preserves rows `0` (`<s>`), `1` (`<pad>`), `2` (`</s>`), `3` (`<unk>`), maps every kept subword from `spm_id + 1` to its new sequential index `4 .. V_new - 2`, moves `<mask>` from row `250001` to `V_new - 1`, and discards the 35 unused rows `250002 .. 250036`.

### Python and Rust `tokenizers` offset mapping parity

Verification of the `huggingface/tokenizers` `v0.21.1` source code exposes a critical unit difference between the Python bindings and the Rust crate that affects BIO span extraction:

- **Python (`transformers` / `tokenizers`)**: Calling `tokenizer(text, return_offsets_mapping=True)` invokes Rust's `Tokenizer::encode_char_offsets` ([`bindings/python/src/tokenizer.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/bindings/python/src/tokenizer.rs)), returning **Unicode code point (character) offsets** `(start_char, end_char)` that slice Python `str` directly via `text[start_char:end_char]`.
- **Rust (`tokenizers` crate)**: Calling `Tokenizer::encode(text, true)` uses `OffsetType::Byte` ([`tokenizers/src/tokenizer/mod.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/tokenizers/src/tokenizer/mod.rs)), returning **UTF-8 byte offsets** `(start_byte, end_byte)` that slice Rust `&str` directly via `&text[start_byte..end_byte]` without O(n) char iteration. Calling `Tokenizer::encode_char_offsets(text, true)` returns Unicode scalar offsets matching Python.
- **Crate version pinning**: Pin the Rust `tokenizers` dependency to the `0.21.x`–`0.23.x` series. The upcoming `tokenizers` 2.0 prerelease roadmap explicitly notes that `Encoding.offsets` is not yet implemented in `2.0-rc0` and recommends `0.23` whenever token-to-text alignment is required ([`tokenizers` roadmap](https://github.com/huggingface/tokenizers/blob/main/docs/source-doc-builder/roadmap.mdx)).
- **Metaspace and normalization edge cases**: SentencePiece's `Precompiled` normalizer maps fullwidth digits (for example `１２３４５６`) to ASCII digits internally while `NormalizedString` maps offsets back to the original unnormalized SMS bytes/chars. Always run a cross-runtime parity test after pruning that compares Python `tokenizer(s, return_offsets_mapping=True)` against Rust `Tokenizer::encode(s, true)` on mixed Simplified/Traditional Chinese, emoji, fullwidth digits, leading/trailing spaces, and hyphenated OTP strings, asserting identical `input_ids`, zero `<unk>` tokens on covered scripts, and identical extracted substrings (`py_text[cs:ce] == &rust_text[bs..be]`).

## RTX 2060 Super CUDA training stack and mixed-precision export

Training the pruned 29.2M-parameter BIO+CRF+R-Drop model on an NVIDIA RTX 2060 Super (8 GB GDDR6, 448 GB/s, Turing `sm_75`, 272 Tensor Cores) fits comfortably in 8 GB VRAM at `max_length = 512` once FP16 AMP, Memory-Efficient SDPA, and FP32 CRF/KL isolation are configured correctly.

### Turing `sm_75` precision constraints and the silent BF16 emulation trap

NVIDIA Turing (`sm_75`) supports hardware-accelerated FP16 Tensor Core matrix multiplication with FP32 accumulation, while native BFloat16 and TF32 Tensor Cores were introduced in Ampere (`sm_80`) ([PyTorch FlashAttention kernel checks](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/transformers/cuda/flash_attn/flash_api.cpp)). PyTorch's [`torch.cuda.is_bf16_supported`](https://github.com/pytorch/pytorch/blob/main/torch/cuda/__init__.py) contains a subtle trap on Turing:

```python
def is_bf16_supported(including_emulation: bool = True):
    ...
    if torch.cuda.get_device_properties(device).major >= 8:
        return True
    if not including_emulation:
        return False
    return _check_bf16_tensor_supported(device)
```

Because `including_emulation` defaults to `True`, `torch.cuda.is_bf16_supported()` returns `True` on an RTX 2060 Super via software emulation, allowing `torch.amp.autocast("cuda", dtype=torch.bfloat16)` to execute silently without Turing Tensor Core acceleration. Training code must gate BF16 strictly on `torch.cuda.is_bf16_supported(including_emulation=False)` and use `torch.amp.autocast("cuda", dtype=torch.float16)` paired with `torch.amp.GradScaler("cuda")` on `sm_75`.

For attention kernels, PyTorch's [`sdp_utils.cpp`](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/transformers/cuda/sdp_utils.cpp) restricts FlashAttention-2 to `sm_80`–`sm_121`, while **Memory-Efficient Attention** (CUTLASS FMHA) supports `sm_50`–`sm_121`, including `sm_75`. Hugging Face `transformers` defaults `attn_implementation` to `"sdpa"` ([`modeling_utils.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/modeling_utils.py)), so `BertModel` automatically dispatches to Memory-Efficient Attention on RTX 2060 Super and avoids materializing O(S^2) attention probability matrices in VRAM.

### Exact parameter count, VRAM budget, batch size, and throughput

Using `V = 20,000`, `L = 12`, `H = 384`, `A = 12`, `I = 1536`, `max_position_embeddings = 512`, `type_vocab_size = 2`, a 5-label linear classifier (`384 x 5 + 5`), and a 5-label CRF (`5 x 5` transitions plus `5` start and `5` end transitions), exact parameter counts and memory footprints are:

| Metric | Unpruned (`V = 250,037`) | Pruned (`V = 20,000`) | Delta |
| :--- | :--- | :--- | :--- |
| Embedding parameters (word + pos + token_type + LN) | `96,212,352` | `7,878,144` | `-91.8%` |
| Transformer encoder parameters (12 layers) | `21,293,568` | `21,293,568` | `0%` |
| Classifier head + 5x5 CRF parameters | `1,960` | `1,960` | `0%` |
| Total parameters | `117,507,880` | `29,173,672` | `-75.2%` |
| Static training VRAM (FP32 weights, grads, AdamW moments, FP16 cache; ~18 B/param) | `2,017.2 MiB` | `500.8 MiB` | `-1,516.4 MiB` |
| Full FP32 `model.safetensors` size | `448.26 MiB` | `111.29 MiB` | `-75.2%` |
| Mixed FP16/FP32 `model.safetensors` size | `224.25 MiB` | `55.76 MiB` | `-75.1%` (`-87.6%` vs unpruned FP32) |

At worst-case `max_length = 512` with Memory-Efficient SDPA under FP16 AMP, estimated activation memory scales cleanly with micro-batch size `B`:

| Micro-batch `B` (`S = 512`) | Single-pass SDPA activations | R-Drop dual-pass (2x) SDPA activations | Estimated peak VRAM with static state + CUDA context (~1.2 GiB) | Status on 8 GB RTX 2060 Super |
| :--- | :--- | :--- | :--- | :--- |
| `8` | `~0.78 GiB` | `~1.55 GiB` | `~2.8 GiB` | Safe without checkpointing |
| `16` | `~1.55 GiB` | `~3.10 GiB` | `~4.4–5.0 GiB` | Recommended default (`grad_accum = 2` -> effective batch `32`) |
| `32` | `~3.10 GiB` | `~6.20 GiB` | `~7.5+ GiB` | Risks OOM on 512-token batches unless gradient checkpointing is enabled |

Three practical choices keep training fast and OOM-free across 20k to 50k SMS samples:

- **Use dynamic length-bucketed padding**: Real SMS messages average 40 to 160 tokens, far below `max_length = 512`. Group batches by sequence length and pad each batch to its longest sequence rounded up to a multiple of 8 (for FP16 Tensor Core alignment), retaining `512` as the hard truncation cap.
- **Target `micro_batch_size = 16`, `gradient_accumulation_steps = 2` (effective batch `32`)**: If a stress test with worst-case 512-token R-Drop batches exceeds 6.5 GiB, drop `micro_batch_size` to `8` (`gradient_accumulation_steps = 4`) or enable non-reentrant gradient checkpointing via `model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})` ([`transformers` `modeling_utils.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/modeling_utils.py)).
- **Follow PyTorch's `GradScaler` accumulation contract**: Divide each micro-batch loss by `iters_to_accumulate`, accumulate scaled gradients with `scaler.scale(loss).backward()`, and invoke `scaler.unscale_(optimizer)`, `clip_grad_norm_(model.parameters(), 1.0)`, `scaler.step(optimizer)`, `scaler.update()`, and `optimizer.zero_grad(set_to_none=True)` once per effective batch. Calling `unscale_` more than once between `step` calls raises `RuntimeError` ([PyTorch AMP examples](https://github.com/pytorch/pytorch/blob/main/docs/source/notes/amp_examples.md) and [`grad_scaler.py`](https://github.com/pytorch/pytorch/blob/main/torch/amp/grad_scaler.py)).
- **Expected wall-clock throughput**: On an RTX 2060 Super running FP16 Tensor Cores with length-bucketed SMS batches (mean ~128 tokens) and R-Drop dual forward passes, 50k samples takes roughly 2 to 4 minutes per epoch (10 to 20 minutes for 5 epochs); even with every sample padded to 512 tokens, 50k samples completes in roughly 10 to 18 minutes per epoch.

### Numerical stability for 5-label BIO, 5x5 CRF, and R-Drop under FP16 AMP

Running CRF log-likelihood or R-Drop KL divergence inside `autocast(dtype=torch.float16)` causes `Inf`/`NaN` overflow because `float16` saturates at `65504` and CRF forward recursion accumulates `logsumexp` terms across up to 512 timesteps. Isolate both computations in FP32:

```python
with torch.amp.autocast(device_type="cuda", dtype=torch.float16):
    # Batch-double [x, x] or run two forward passes for independent dropout masks
    h1 = encoder(input_ids=input_ids, attention_mask=attention_mask, token_type_ids=token_type_ids).last_hidden_state
    h2 = encoder(input_ids=input_ids, attention_mask=attention_mask, token_type_ids=token_type_ids).last_hidden_state
    e1 = classifier(dropout(h1))
    e2 = classifier(dropout(h2))

with torch.amp.autocast(device_type="cuda", enabled=False):
    e1_f32, e2_f32 = e1.float(), e2.float()
    mask_bool = attention_mask.bool()
    crf_loss = 0.5 * (-crf(e1_f32, tags, mask=mask_bool, reduction="token_mean")
                      -crf(e2_f32, tags, mask=mask_bool, reduction="token_mean"))
    log_p1 = F.log_softmax(e1_f32, dim=-1)
    log_p2 = F.log_softmax(e2_f32, dim=-1)
    kl_12 = F.kl_div(log_p1, log_p2, log_target=True, reduction="none").sum(dim=-1)
    kl_21 = F.kl_div(log_p2, log_p1, log_target=True, reduction="none").sum(dim=-1)
    kl_loss = (0.5 * (kl_12 + kl_21) * mask_bool).sum() / mask_bool.sum().clamp_min(1)
    loss = (crf_loss + rdrop_alpha * kl_loss) / grad_accum_steps
```

Observe four implementation constraints verified against [`pytorch-crf`](https://github.com/kmkurn/pytorch-crf/blob/master/torchcrf/__init__.py) and the [R-Drop paper (`arXiv:2106.14448`)](https://arxiv.org/abs/2106.14448) / [official R-Drop implementation](https://github.com/dropreg/R-Drop/blob/main/README.md):

1. **First-timestep mask invariant**: `pytorch-crf` asserts `mask[:, 0].all()` in both `_compute_normalizer` and `_viterbi_decode`. Keep `<s>` at index `0` unmasked (`attention_mask[:, 0] == 1`) and label both `<s>` and `</s>` as `O`, or slice off `<s>` before the CRF while guaranteeing non-empty sequences.
2. **Finite transition constraints**: If enforcing hard BIO grammar constraints (for example forbidding `O -> I-CODE` or `START -> I-CODE`) inside `transitions` / `start_transitions`, use a finite penalty such as `-1e4` in FP32 rather than `-inf`, which can trigger `NaN` gradients if a noisy label violates the constraint.
3. **Log-space KL divergence**: Pass `log_target=True` to `F.kl_div` in FP32 so probabilities never underflow to `0.0` before taking logs. Scale `rdrop_alpha` conservatively (`0.3` to `1.0`) because `crf_loss` uses `"token_mean"` normalization while token-level KL averages per valid token.
4. **Learning rate split**: Pair a standard Transformer learning rate (`3e-5` to `5e-5` with AdamW, weight decay `0.01`, linear/cosine warmup over 5%–10% of steps) with a higher learning rate (`1e-3` to `5e-3`, zero weight decay) on the randomly initialized linear head and 5x5 CRF transition parameters so transition scores converge within 5 epochs.

### Mixed-precision `model.safetensors` export and Candle loading implications

[`safetensors.torch.save_file`](https://github.com/safetensors/safetensors/blob/main/bindings/python/py_src/safetensors/torch.py) natively supports heterogeneous per-tensor dtypes inside one archive and requires every tensor to be dense and contiguous:

- **Cast to `torch.float16` (`29,111,040` params, `55.52 MiB`)**: `bert.embeddings.word_embeddings.weight`, `bert.embeddings.position_embeddings.weight`, `bert.embeddings.token_type_embeddings.weight`, and all 12 encoder layer `Linear` weights (`query.weight`, `key.weight`, `value.weight`, `attention.output.dense.weight`, `intermediate.dense.weight`, `output.dense.weight`).
- **Keep in `torch.float32` (`62,632` params, `0.24 MiB`)**: all `LayerNorm.weight` and `LayerNorm.bias` tensors, all encoder `Linear` biases, `classifier.weight`, `classifier.bias`, and CRF parameters (`crf.transitions`, `crf.start_transitions`, `crf.end_transitions`).
- **Total archive size**: **`55.76 MiB`** (plus ~10 KB JSON header), compared to `111.29 MiB` in pruned FP32 and `448.26 MiB` in unpruned FP32. Call `.detach().contiguous().cpu()` on every tensor before `save_file`, omit `bert.pooler.*` and `bert.embeddings.position_ids`, and populate `metadata` with `base_checkpoint`, `vocab_size`, `pad_token_id`, `label_schema`, `dtype_policy`, and `tokenizer_sha256`.

Two Candle-side loading behaviors verified in [`candle-nn/src/var_builder.rs`](https://github.com/huggingface/candle/blob/main/candle-nn/src/var_builder.rs) and [`candle-transformers/src/models/bert.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs) matter directly for the Stage-2 runtime contract:

1. **Automatic FP16-to-FP32 upcasting via `VarBuilder`**: `MmapedSafetensors::get` executes `self.load(name, dev)?.to_dtype(dtype)?`. Initializing `VarBuilder::from_mmaped_safetensors(paths, DType::F32, &dev)` loads the `55.76 MiB` mixed-precision file off disk and upcasts FP16 matrices to FP32 in memory (~111 MiB RAM) for fast, numerically exact CPU/Metal inference.
2. **Upstream Candle `bert.rs` FP16 mask NaN bug**: If Candle ever runs `BertModel` with `DType::F16` activations, `get_extended_attention_mask` in [`bert.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs) converts `f32::MIN` (`-3.4e38`) to `DType::F16`, which overflows to `-inf`; multiplying `(1.0 - 1.0) * (-inf)` produces `NaN` on every unmasked token. Keep Candle inference in `DType::F32` (loading from the FP16-compressed `model.safetensors`), or replace `f32::MIN` with a finite dtype-safe fill value (`-1e4` / `f16::MIN`) before enabling FP16 compute in Rust.

## Primary sources consulted

- Microsoft `Multilingual-MiniLM-L12-H384` configuration, conversion script, and model card: [`config.json`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/config.json), [`convert_model.py`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/convert_model.py), [`special_tokens_map.json`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/special_tokens_map.json), [`README.md`](https://huggingface.co/microsoft/Multilingual-MiniLM-L12-H384/raw/main/README.md), [`microsoft/unilm/minilm/README.md`](https://github.com/microsoft/unilm/blob/master/minilm/README.md), and [`run_xnli.py`](https://github.com/microsoft/unilm/blob/master/minilm/examples/run_xnli.py).
- Alternative checkpoints inspected: [`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` `config.json`](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/config.json), [`sentence_bert_config.json`](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/raw/main/sentence_bert_config.json), [`nreimers/mMiniLMv2-L12-H384-distilled-from-XLMR-Large` `config.json`](https://huggingface.co/nreimers/mMiniLMv2-L12-H384-distilled-from-XLMR-Large/raw/main/config.json), and [`FacebookAI/xlm-roberta-base` `config.json`](https://huggingface.co/FacebookAI/xlm-roberta-base/raw/main/config.json).
- Hugging Face Candle source: [`bert.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/bert.rs), [`xlm_roberta.rs`](https://github.com/huggingface/candle/blob/main/candle-transformers/src/models/xlm_roberta.rs), [`var_builder.rs`](https://github.com/huggingface/candle/blob/main/candle-nn/src/var_builder.rs), [`layer_norm.rs`](https://github.com/huggingface/candle/blob/main/candle-nn/src/layer_norm.rs), and [`safetensors.rs`](https://github.com/huggingface/candle/blob/main/candle-core/src/safetensors.rs).
- Hugging Face `transformers`, `tokenizers`, `sentencepiece`, and `safetensors` source: [`modeling_bert.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/bert/modeling_bert.py), [`modeling_xlm_roberta.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/xlm_roberta/modeling_xlm_roberta.py), [`convert_slow_tokenizer.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/convert_slow_tokenizer.py), [`tokenization_xlm_roberta.py`](https://github.com/huggingface/transformers/blob/main/src/transformers/models/xlm_roberta/tokenization_xlm_roberta.py), [`tokenizers` `mod.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/tokenizers/src/tokenizer/mod.rs), [`bindings/python/src/tokenizer.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/bindings/python/src/tokenizer.rs), [`unigram/lattice.rs`](https://github.com/huggingface/tokenizers/blob/v0.21.1/tokenizers/src/models/unigram/lattice.rs), [`sentencepiece_model.proto`](https://github.com/google/sentencepiece/blob/master/src/sentencepiece_model.proto), and [`safetensors/torch.py`](https://github.com/safetensors/safetensors/blob/main/bindings/python/py_src/safetensors/torch.py).
- PyTorch AMP, CUDA Turing `sm_75`, CRF, and R-Drop sources: [`torch/cuda/__init__.py`](https://github.com/pytorch/pytorch/blob/main/torch/cuda/__init__.py), [`torch/amp/grad_scaler.py`](https://github.com/pytorch/pytorch/blob/main/torch/amp/grad_scaler.py), [`docs/source/notes/amp_examples.md`](https://github.com/pytorch/pytorch/blob/main/docs/source/notes/amp_examples.md), [`sdp_utils.cpp`](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/transformers/cuda/sdp_utils.cpp), [`flash_api.cpp`](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/transformers/cuda/flash_attn/flash_api.cpp), [`kmkurn/pytorch-crf`](https://github.com/kmkurn/pytorch-crf/blob/master/torchcrf/__init__.py), and [R-Drop (`arXiv:2106.14448`)](https://arxiv.org/abs/2106.14448) / [`dropreg/R-Drop`](https://github.com/dropreg/R-Drop/blob/main/README.md).
