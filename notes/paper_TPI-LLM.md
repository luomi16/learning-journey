---
title: TPI-LLM: Tensor Parallel Inference for Large Language Models
---

TPI-LLM runs large language models across low-resource edge devices that cannot fit the full model individually. It splits the work within each Transformer layer, uses star-based AllReduce to synchronize partial results, and prefetches weight shards from disk as inference progresses.

In the paper's eight-device testbed, Llama 2-70B ran with a **peak memory footprint of 3.1 GB per device** and a **decoding latency of 26.1 s/token**. [Paper, §4.1](https://arxiv.org/html/2410.00531v1#S4.SS1)

Zonghang Li, Wenjiao Feng, Mohsen Guizani, and Hongfang Yu. [TPI-LLM: Serving 70B-scale LLMs Efficiently on Low-resource Edge Devices](https://arxiv.org/abs/2410.00531)

## 1. Background and motivation

A model with $P$ parameters requires approximately $P s$ bytes for its weights, where $s$ is the number of bytes per parameter. The table estimates weight memory for a 70B-parameter model.

| Precision | Weight memory |
| --- | ---: |
| FP32 | 280 GB |
| FP16 | 140 GB |
| INT8 | 70 GB |
| INT4 | 35 GB |

These estimates use decimal GB and exclude quantization metadata, the KV cache, activations, and runtime overhead. Even an ideal eight-way FP32 split leaves **35 GB of weights per device**.

| Constraint | Design choice |
| --- | --- |
| A single device computes too slowly | Split each layer across devices with tensor parallelism. |
| Frequent synchronization adds network latency | Reduce the number of sequential communication rounds with star-based AllReduce. |
| Weight shards still exceed RAM | Keep a sliding window of weights in memory and prefetch upcoming shards from disk. |

## 2. Pipeline parallelism vs. tensor parallelism

### Pipeline parallelism (PP)

PP assigns consecutive layers to different devices. A 32-layer model on four devices could pass a token's hidden state through the following stages:

| Stage | Transformer layers |
| --- | --- |
| Device 1 | 1–8 |
| Device 2 | 9–16 |
| Device 3 | 17–24 |
| Device 4 | 25–32 |

Each stage waits for the previous one to produce its output. With one active request, four equal stages, and negligible transfer time, each device computes for about **25%** of the forward pass. Independent requests or microbatches can fill those idle slots.

### Tensor parallelism (TP)

TP splits the weight matrices **within each layer**. For layer $\ell$, the devices compute with their respective shards $W_1^{(\ell)}, \ldots, W_N^{(\ell)}$ in parallel and combine partial results before proceeding. This gives each device work during a single request and introduces frequent synchronization.

### Illustrative latency comparison

Let $L$ be the layer count, $N$ the number of devices, and $C$ the single-device compute time per layer. With equal stages for PP and ideal compute scaling for TP:

$$
T_{\mathrm{PP}} \approx LC + (N-1)t_{\mathrm{send}}
$$

$$
T_{\mathrm{TP}} \approx \frac{LC}{N} + Lk\,t_{\mathrm{allreduce}}
$$

Here $k$ is the number of AllReduce operations per layer. For 32 layers, four devices, 100 ms of single-device compute per layer, and two AllReduce operations per layer, assume each transfer or collective takes 8 ms.

| Strategy | Estimated latency |
| --- | ---: |
| Pipeline parallelism | 3.224 s |
| Tensor parallelism | 1.312 s |

TP is about **2.46× faster** in this example. The model omits disk I/O and load imbalance. The result depends on how much compute time TP saves and how much communication it adds.

## 3. How tensor parallelism works

Consider a linear projection $Y=XW$, where $X\in\mathbb{R}^{T\times d}$ and $W\in\mathbb{R}^{d\times m}$.

### Column-wise partitioning

Split the columns of $W$ across devices. Every device receives the same $X$ and computes a distinct part of the output features.

$$
W=[W_1,\ldots,W_N], \qquad Y_i=XW_i
$$

The complete output is the concatenation $Y=[Y_1,\ldots,Y_N]$. A following operation can keep those features sharded if it consumes them in the same layout.

### Row-wise partitioning

Split the rows of $W$ and the matching input features of $X$.

$$
W=\begin{bmatrix}W_1\\ \vdots\\ W_N\end{bmatrix},
\qquad X=[X_1,\ldots,X_N]
$$

Each device computes $Y_i=X_iW_i$. Its result has the full output shape and contains only that shard's contribution. A sum AllReduce gives each device the full projection.

$$
Y=\sum_{i=1}^{N}Y_i
$$

## 4. Tensor parallelism inside a Transformer layer

### Multi-head attention

With 32 attention heads on four devices, a simple split assigns eight heads to each device. Device $i$ computes its local queries, keys, values, and attention output.

$$
Q_i=XW_i^Q,\qquad K_i=XW_i^K,\qquad V_i=XW_i^V
$$

$$
O_i=\operatorname{softmax}\!\left(\frac{Q_iK_i^\top}{\sqrt{d_h}}+M\right)V_i
$$

Here $d_h$ is the head dimension and $M$ is the attention mask. Each device applies its shard of the output projection. An AllReduce sums the projected contributions before the residual addition.

$$
O=\sum_{i=1}^{N}O_iW_i^O
$$

Each device can also hold the KV cache for its assigned KV heads, subject to how the model groups query and KV heads.

### Feed-forward network (FFN)

In the simplified two-projection FFN $Y=\sigma(XW_1)W_2$, the first projection is column-sharded and the second is row-sharded. For an intermediate width of 11,008 on four devices, each device processes 2,752 intermediate features. It can pass those features directly into its shard of the second projection.

$$
Y_i=\sigma(XW_{1,i})W_{2,i},\qquad Y=\sum_{i=1}^{N}Y_i
$$

The devices use one AllReduce after the attention output projection and another after the FFN output projection. An 80-layer model therefore performs **160 layer-level AllReduce operations per decoding step**.

## 5. Star-based AllReduce

### What each device receives

A sum AllReduce adds vectors element by element and returns the sum to every participating device. If the four local vectors are $[1,2,3]$, $[4,5,6]$, $[7,8,9]$, and $[10,11,12]$, each device receives $[22,26,30]$. [All-Reduce example](knowledge/all_reduce.md)

### Ring, tree, and star

| Topology | How results move |
| --- | --- |
| Ring | Neighbors pass chunks around a ring. Each link carries a share of the data over multiple rounds. |
| Tree | Partial results move up the tree, then the aggregate moves back down. |
| Star | Workers send their contributions to the master, which sums them and sends the result back. The two logical phases concentrate traffic at the master. |

The paper uses a star because sequential communication rounds are costly on the tested links. The advantage depends on the network and the message size. [Paper, §3.2](https://arxiv.org/html/2410.00531v1#S3.SS2)

### Bandwidth and link latency

In the simple alpha–beta model, $\alpha$ is startup latency, $m$ is message size, and $B$ is effective bandwidth in matching units.

$$
T_{\mathrm{comm}}\approx \alpha+\frac{m}{B}
$$

An FP32 hidden-state vector with 8,192 elements occupies **32 KiB**. At 300 Mbps its ideal transfer time is about **0.87 ms**. A startup latency of several milliseconds can already exceed the transfer time.

For $N$ devices, the following equations approximate the time for a ring, a simple balanced tree, and a star with shared bandwidth at the master.

$$
T_{\mathrm{ring}}\approx 2(N-1)\alpha+\frac{2(N-1)m}{NB}
$$

$$
T_{\mathrm{tree}}\approx 2\lceil\log_2N\rceil\left(\alpha+\frac{m}{B}\right)
$$

$$
T_{\mathrm{star}}\approx 2\alpha+\frac{2(N-1)m}{B}
$$

The estimates below assume eight devices, a 3 ms startup latency, 300 Mbps of bandwidth, and a 32 KiB message.

| Topology | Estimated AllReduce time |
| --- | ---: |
| Ring | 43.53 ms |
| Tree | 23.24 ms |
| Star | 18.23 ms |

These are illustrative calculations. With larger messages, the total traffic through the master can outweigh the savings from fewer rounds.

## 6. Sliding-window memory scheduling

### Weight offloading and prefetching

Tensor parallelism reduces each device's share of the weights, but staying within RAM may still require offloading. Transformer layers execute in order, so the scheduler keeps only the weights in use and the shards it needs soon in RAM. Each device stores its assigned shards on disk.

In a three-layer window, the device can execute layer 3 while layers 4 and 5 are ready or being prefetched. Once layer 3's weights can be evicted, the scheduler can bring layer 6 into the window. The window can advance from the last layer into the next token's forward pass.

### Worked memory estimate

Suppose a model with $P$ parameters and $L$ uniformly sized layers is split evenly across $N$ devices. With $s$ bytes per parameter, keeping $w$ layers resident retains a fraction $w/L$ of each device's weight shard.

$$
M_{\mathrm{weights}}\approx \frac{w}{L}\frac{Ps}{N}
$$

A 70B-parameter FP32 model with 80 layers split across eight devices illustrates the change in weight memory.

| Resident weights per device | Idealized footprint |
| --- | ---: |
| All layers | 35.00 GB |
| Two-layer window | 0.88 GB |

The window retains about **2.5%** of the idealized fully resident weight memory. Actual peak memory also includes the KV cache, activations, I/O buffers, and any resident embeddings, output heads, or replicated parameters.

## 7. Overlapping disk I/O with computation and communication

With sequential offloading, the device loads weights, computes the layer, and communicates its results before loading the next layer. Prefetching lets the device read upcoming weights while processing the current layer.

$$
T_{\mathrm{serial}}\approx T_{\mathrm{IO}}+T_{\mathrm{compute}}+T_{\mathrm{comm}}
$$

$$
T_{\mathrm{overlap}}\approx \max\!\left(T_{\mathrm{IO}},T_{\mathrm{compute}}+T_{\mathrm{comm}}\right)
$$

In steady state, the device stalls for about $\max(0,T_{\mathrm{IO}}-T_{\mathrm{compute}}-T_{\mathrm{comm}})$ if prefetching falls behind. Initial loading still costs time.

Consider a layer with 80 ms of disk I/O, 100 ms of compute, and 20 ms of communication.

| Schedule | Estimated time per layer |
| --- | ---: |
| Sequential | 200 ms |
| Overlapped, steady state | 120 ms |

The idealized speedup is **1.67×**. The 120 ms compute-and-communication window is long enough to hide the 80 ms read.

## 8. Inference workflow

1. **Initialization.** The master partitions the backbone weights and distributes shards. Each device stores its shards locally and starts its memory scheduler.
2. **Prefill.** The master tokenizes the prompt and broadcasts the embeddings and attention metadata. Devices compute their attention and FFN shards, synchronize partial outputs, and populate their local KV caches.
3. **Decoding.** Each new token triggers another pass through the layers. Devices load or prefetch weights, update their KV caches, and AllReduce the attention and FFN outputs. The master uses the final hidden state to sample the next token. The loop continues until a stopping condition is reached.

The master can also participate in the sharded computation. [Paper, §3.1](https://arxiv.org/html/2410.00531v1#S3.SS1)

## 9. Experimental results

The paper evaluates TPI-LLM on emulated edge devices and physical laptops. Across its comparisons, the authors report reductions in both time to first token (TTFT) and token latency of over **80%** against Accelerate and over **90%** against Transformers and Galaxy. [Paper abstract](https://arxiv.org/abs/2410.00531)

### Peak memory per device

The paper reports the following measurements for eight devices, FP32 models, and a memory window of two layers when the scheduler is enabled. [Paper, Table 2](https://arxiv.org/html/2410.00531v1#S4.T2)

| Model | Scheduler off | Scheduler on |
| --- | ---: | ---: |
| Llama 2-3B | 2.8 GB | 1.4 GB |
| Llama 2-7B | 4.5 GB | 1.7 GB |
| Llama 2-13B | 8.1 GB | 2.1 GB |
| **Llama 2-70B** | **34.9 GB** | **3.1 GB** |
| Llama 3.1-8B | 8.5 GB | 5.4 GB |
| Llama 3.1-70B | 42.3 GB | 11.3 GB |
| Yi-34B | 20.4 GB | 4.9 GB |

The reported peak for Llama 2-70B fell by about **91%**. Llama 3.1-70B still needed **11.3 GB** per device in the same comparison.

### Decoding latency

Offloading lets larger models finish inference under the testbed's memory limits, at the cost of longer decoding for models that could already run with resident weights. OOM means the run failed to complete because it ran out of memory. [Paper, Table 1](https://arxiv.org/html/2410.00531v1#S4.T1)

| Model | Scheduler off | Scheduler on |
| --- | ---: | ---: |
| Llama 2-3B | 1.0 s/token | 1.9 s/token |
| Llama 2-7B | 1.2 s/token | 2.6 s/token |
| Llama 2-13B | 1.9 s/token | 2.9 s/token |
| **Llama 2-70B** | **OOM** | **26.1 s/token** |
| Llama 3.1-8B | 1.5 s/token | 4.3 s/token |
| Llama 3.1-70B | OOM | 29.9 s/token |
| Yi-34B | OOM | 13.7 s/token |

At 26.1 s/token, generating 100 tokens would take about **43.5 minutes of decoding**. The test demonstrates that the model can run within a much smaller memory footprint while also showing the gap to interactive latency.

## 10. Comparison with other inference designs

- **Pipeline parallelism.** Each stage holds its assigned layers in RAM and passes hidden states to the next stage.
- **Memory-resident tensor parallelism.** Each device holds its weight shards in RAM and can synchronize through collectives such as ring or tree AllReduce.
- **TPI-LLM.** Each device stores its full shard on disk, holds the active window in RAM, and synchronizes through star-based AllReduce.

## 11. Limitations and research opportunities

- **Master bottleneck.** The master's traffic scales with $O(Nm)$ for $N$ devices and a message of size $m$. Larger clusters or longer prefill sequences can favor a topology that spreads traffic more evenly.
- **Device heterogeneity.** A collective waits for its slowest participant. Shard sizes could account for compute speed, RAM, disk throughput, network links, and attention head boundaries.
- **Repeated disk reads.** Each generated token requires another pass through the layers. Quantization, adaptive caching, or speculative decoding could reduce weight traffic per generated token.
- **Prefill and decoding.** Prefill can process many input tokens together and reuse weights across the prompt, but it can produce larger activation messages. Decoding at batch size one has smaller messages and repeated weight reads. The two phases may benefit from different schedules.
- **Privacy.** The master handles the raw prompt and generated tokens. Workers still receive embeddings and intermediate states that may carry information about the input.

## 12. System design objective

The design can be viewed as a latency minimization problem over the model partition $\pi$, memory window size $w$, and communication topology $\mathcal{G}$.

$$
\min_{\pi,w,\mathcal{G}} T_{\mathrm{inference}}
$$

$$
M_i(\pi,w)\leq M_i^{\mathrm{available}}\qquad\text{for every device }i
$$

With ideal steady-state overlap, a rough latency model sums the exposed cost of each layer.

$$
T_{\mathrm{token}}\approx \sum_{\ell=1}^{L}
\max\!\left(T_{\mathrm{IO}}^{(\ell)},T_{\mathrm{compute}}^{(\ell)}+T_{\mathrm{comm}}^{(\ell)}\right)
$$

This formulation summarizes the trade-offs discussed in the note. The worked examples use simplified models, and the experimental tables report the paper's testbed results.
