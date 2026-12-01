---
title: LLM Inference
date: 2026-11-30
tag: Learning
---

# LLM Inference: The Complete Workflow

LLM inference uses a pretrained model to generate output without updating its parameters. This guide assumes a decoder-only Transformer with 32 layers, hidden dimension 4096, 32 attention heads, head dimension 128, vocabulary size 32,000 and batch size 1. These are illustrative dimensions.

## 1. Overall pipeline

![Inference pipeline](images/pipeline.png)

## 2. Tokenization and embedding

The prompt `The capital of France is` is split into tokens, then mapped to integer IDs. Assuming five tokens, the input shape is `[1, 5]`. A learned embedding matrix of shape `[32000, 4096]` maps each ID to a vector. The resulting tensor has shape `[1, 5, 4096]`.

## 3. Transformer forward pass

![Transformer block](images/transformer.png)

Each layer applies normalization, self-attention, a feed-forward network and residual connections. Attention exchanges information between token positions; the FFN transforms each position independently.

### Self-attention

$$Q=XW_Q,\quad K=XW_K,\quad V=XW_V$$

For standard multi-head attention, each projected tensor has shape `[1, 32, 5, 128]`.

$$\operatorname{Attention}(Q,K,V)=\operatorname{softmax}\left(\frac{QK^\top}{\sqrt{d_h}}+M\right)V$$

The causal mask $M$ prevents access to future tokens. RoPE commonly encodes positional information in queries and keys.

![Causal attention](images/causal_attention.png)

### Feed-forward network

$$\operatorname{FFN}(x)=W_2\sigma(W_1x)$$

Modern models often use gated variants such as SwiGLU. An illustrative FFN expands 4096 dimensions to 11008 and projects back. After all layers, the hidden tensor remains `[1, 5, 4096]`.

## 4. LM head and token selection

The final token's contextualized hidden state is projected to vocabulary logits:

$$\ell=h_T W_{\mathrm{LM}},\qquad W_{\mathrm{LM}}\in\mathbb{R}^{4096\times32000}$$

$$p_i=\frac{\exp(\ell_i/\tau)}{\sum_j\exp(\ell_j/\tau)}$$

Temperature $\tau$ controls the sampling distribution. Greedy decoding selects the largest logit; top-k and top-p sampling restrict candidate tokens. Suppose the first generated token is ` Paris`.

## 5. Prefill and decoding

Prefill processes the entire prompt in parallel within each layer, initializes the KV cache and predicts the first output token. Decoding feeds the newly generated token back into the model, one step at a time.

$$P(y_{1:N}\mid x)=\prod_{t=1}^{N}P(y_t\mid x,y_{1:t-1})$$

![Prefill and decoding](images/kv_cache.png)

## 6. KV cache

The KV cache stores keys and values for previous token positions at every Transformer layer. Instead of recomputing all previous hidden states, each decoding step computes only the new position's projections and appends its keys and values to the cache.

$$o_t=\operatorname{softmax}\left(\frac{q_tK_{\mathrm{cache}}^\top}{\sqrt{d_h}}\right)V_{\mathrm{cache}}$$

The new query still attends to the cached keys and values. For an uncompressed cache:

$$M_{\mathrm{KV}}=2BLTH_{\mathrm{KV}}d_hs$$

Here $B$ is batch size, $L$ is layer count, $T$ is cached sequence length, $H_{\mathrm{KV}}$ is the number of KV heads, $d_h$ is head dimension and $s$ is bytes per element. With 4096 tokens and FP16, the illustrative model uses 2 GiB of KV cache. GQA with 8 KV heads reduces this to 0.5 GiB.

## 7. Hardware and performance

![GPU hardware](images/hardware.png)

A 7B-parameter FP16 model requires approximately 14 GB of weight storage, excluding KV cache and runtime buffers.

| Characteristic | Prefill | Decoding |
|---|---|---|
| Input | Entire prompt | One new token per sequence |
| Parallelism | High | Sequential across generation steps |
| Typical operation | GEMM | GEMV at batch size 1 |
| Common bottleneck | Compute | Memory bandwidth |
| KV cache | Initialized | Expanded |
| Metric | TTFT | TPOT |

These bottlenecks depend on hardware, batch size and context length. Distributed inference additionally incurs inter-device communication overhead.

## 8. Latency and throughput

TTFT is time to first token; TPOT is average time per subsequent output token. Throughput is the number of tokens processed per second across requests.

$$T_{\mathrm{total}}\approx\mathrm{TTFT}+(N-1)\mathrm{TPOT}$$

For TTFT = 500 ms, TPOT = 30 ms and 200 output tokens, latency is 6.47 seconds and decode speed is about 33.3 tokens/s.

![Latency example](images/latency.png)

## 9. Inference optimization techniques

| Technique | Objective |
|---|---|
| Quantization | Reduce weight memory and bandwidth |
| FlashAttention | Reduce attention memory I/O |
| PagedAttention | Improve KV cache allocation |
| Continuous batching | Improve utilization and throughput |
| Speculative decoding | Verify multiple candidate tokens per target-model step |
| Tensor parallelism | Distribute matrix operations |
| Pipeline parallelism | Distribute layers |
| Prefix caching | Reuse shared prompt KV states |
| Prefill-decode disaggregation | Optimize phases separately |
| KV cache compression | Reduce long-context memory |

## 10. Inference pseudocode

```python
model = load_model()
tokenizer = load_tokenizer()
tokens = tokenizer.encode(prompt)
logits, cache = model.forward(tokens, use_cache=True)
next_token = sample(logits[-1])
output = [next_token]
while next_token != EOS_TOKEN and len(output) < max_new_tokens:
    logits, cache = model.forward([next_token], past_key_values=cache, use_cache=True)
    next_token = sample(logits[-1])
    output.append(next_token)
response = tokenizer.decode(output)
```

This is conceptual pseudocode, not a runnable implementation.

## Summary

LLM inference is iterative conditional next-token prediction. Its principal systems costs are computation, memory access and communication. Prefill is generally compute-intensive, decoding is often memory-bandwidth-intensive, and KV caching trades memory capacity for reduced redundant computation.

The diagrams are static illustrations; interactive calculators from the chat are represented by formulas and worked examples.
