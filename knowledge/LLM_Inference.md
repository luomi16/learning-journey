---
title: LLM Inference: The Complete Workflow
date: 2026-11-30
tag: Learning
---

LLM inference uses a pretrained model to generate output without updating its parameters. This guide assumes a decoder-only Transformer with 32 layers, hidden dimension 4096, 32 attention heads, head dimension 128, vocabulary size 32,000 and batch size 1. These are illustrative dimensions.

## 1. Overall pipeline

![Inference pipeline](images/pipeline.png)

Phase 1 - **Prefill**: Build KV Cache for all transformer layer

Phase 2 - Autoregressive **Decoding**: Repeat until EOS or a stopping condition is met

## 2. Tokenization and embedding

The first step is converting human-readable text into discrete token IDs.

![Tokenization](images/Tokenization.png)

The resulting input is a vector of integers:
$$
x=[791,6864,315,9822,374]
$$

Its tensor shape is: $[B,T]=[1,5]$, where $T$ is the sequence length.

Tokenization is typically performed on the CPU. Common tokenization methods include BPE、SentencePiece、Byte-level BPE.

Example: hypothetical 7B-parameter Transformer
|Parameter	| Example value |
|---|---|
|Transformer layers $L$	| 32 |
|Hidden dimension $d$ |	4096 |
|Attention heads $H$ |	32 |
|Head dimension $d_h$ |	128 |
|Vocabulary size $V$ |	32,000|
|Batch size $B$ |	1 |

![embedding](images/embedding.png)

## 3. Transformer forward pass

![Transformer block](images/transformer.png)

Each layer applies normalization, self-attention, a feed-forward network and residual connections. Attention exchanges information between token positions; the FFN transforms each position independently.

### Self-attention

Self-attention allows each token to retrieve relevant information from previous tokens.

#### Step 1：Compute Q、K、V

$$Q=XW_Q,\quad K=XW_K,\quad V=XW_V$$

Query (Q): What information am I looking for?

Key (K): What information can I be matched with?

Value (V): What information do I actually provide?

For standard multi-head attention, each projected tensor has shape $[B,H,T,d_h]=[1,32,5,128]$.

#### Step 2：Compute Attention Scores

$$A=\frac{QK^\top}{\sqrt{d_h}}$$

Decoder-only LLM 有一个限制：当前 token 不能看到未来的 token。-> causal mask

$$A=\operatorname{softmax}\left(\frac{QK^\top}{\sqrt{d_h}}+M\right)$$

The causal mask $M$ prevents access to future tokens. RoPE commonly encodes positional information in queries and keys.

![Causal attention](images/causal_attention.png)

这就是为什么 Prefill 可以把所有输入 token 并行处理，同时不破坏自回归模型的因果结构。

也是 Jupiter 可以将输入序列拆成多个 chunk 进行流水线处理的理论基础。

#### Step 3：对 Value 加权求和

$$\operatorname{Attention}(Q,K,V)=\operatorname{softmax}\left(\frac{QK^\top}{\sqrt{d_h}}+M\right)V$$

### Feed-forward network

$$\operatorname{FFN}(x)=W_2\sigma(W_1x)$$

Modern models often use gated variants such as SwiGLU. An illustrative FFN expands 4096 dimensions to 11008 and projects back. After all layers, the hidden tensor remains `[1, 5, 4096]`.

FFN 不需要不同 token 之间进行信息交互，因此非常适合并行化。

这也是 TPI-LLM 能够沿着 FFN 的 Intermediate Dimension 切分权重的原因。

## 4. LM head and token selection

The final token's contextualized hidden state is projected to vocabulary logits:

$$\ell=h_T W_{\mathrm{LM}},\qquad W_{\mathrm{LM}}\in\mathbb{R}^{4096\times32000}$$

$$p_i=\frac{\exp(\ell_i/\tau)}{\sum_j\exp(\ell_j/\tau)}$$

Temperature $\tau$ controls the sampling distribution. Lower temperature makes predictions more deterministic. Higher temperature makes the distribution more diverse.

The model then selects a token using a decoding strategy such as greedy decoding(选择概率最高的 token), temperature sampling(调整概率分布的尖锐程度), top-k sampling(只在概率最高的 K 个 token 中采样), or top-p sampling(在累计概率达到 P 的候选集合中采样).

## 5. Prefill and decoding

Prefill processes the entire prompt in parallel within each layer, initializes the KV cache and predicts the first output token. Decoding feeds the newly generated token back into the model, one step at a time.

$$P(y_{1:N}\mid x)=\prod_{t=1}^{N}P(y_t\mid x,y_{1:t-1})$$

![Prefill and decoding](images/kv_cache.png)


Phase 1: Prefill

Prefill 主要完成两件事：
1. 计算全部输入 token 在每层 Transformer 中的表示，并保存 K、V。
2. 使用最后一个位置的输出预测第一个新 token。

![Prefill](images/Prefill.png)

Phase 2: Decoding

After generating the first token, the model feeds that token back into itself to predict the next one. This process is called autoregressive generation.

![decoding](images/decoding.png)

## 6. KV cache

![kv_cache2](kv_cache2.png)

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

## 10. LLM Inference Optimization Map

- Model Loading

Offloading · Quantization · Weight Prefetch
TPI-LLM Sliding Window

- Prefill

FlashAttention · Chunked Prefill · Parallelism
Jupiter Intra-Sequence Pipeline

- KV Cache

PagedAttention · GQA · KV Quantization
降低缓存和内存管理开销

- Decoding

Speculative Decoding · Batching
Jupiter Outline-based Decoding

- Distributed Execution

Tensor Parallelism · Pipeline Parallelism
TPI-LLM Star-based AllReduce

15. Complete inference pseudocode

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
