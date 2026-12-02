
# **TPI-LLM: Tensor Parallel Inference for Large Language Models**

TPI-LLM is a distributed LLM inference system designed to enable large language models to run collaboratively across multiple resource-constrained edge devices.

The fundamental problem it addresses is:

**How can we efficiently run an LLM when no individual device has enough memory to hold the entire model, and the network connecting these devices has limited bandwidth?**

Unlike conventional distributed inference in data centers, edge inference must deal with limited memory, heterogeneous computing capabilities, and relatively slow network connections.

**Paper:** [TPI-LLM: Serving 70B-scale LLMs Efficiently on Low-resource Edge Devices](https://arxiv.org/abs/2410.00531?utm_source=chatgpt.com)

**Authors:** Zonghang Li, Wenjiao Feng, Mohsen Guizani, and Hongfang Yu.

**Core contributions:**

- Tensor parallel inference across low-resource devices.
- Star-based AllReduce for latency-sensitive networks.
- Sliding-window memory scheduling for efficient weight offloading.
- Overlapping disk I/O, computation, and communication.

The paper demonstrates that Llama 2-70B can run across eight low-resource devices with a peak memory footprint of approximately 3.1 GB per device.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://arxiv.org\&sz=32)

arXiv+1



## **1. Background and motivation**

Consider running a 70B-parameter LLM.

The memory required just to store its parameters is:

\\[ M\_{\text{weights}}=N\_{\text{params}}\times s \\]

where \\(s\\) is the number of bytes per parameter.

| Precision | Model weight memory |
| --------- | ------------------- |
| FP32      | 280 GB              |
| FP16      | 140 GB              |
| INT8      | 70 GB               |
| INT4      | 35 GB               |

Even with quantization, running such a model on a laptop or mobile device can be difficult.

Suppose we have eight laptops, each with 8 GB of RAM.

Even if we combine all eight devices, their total memory is insufficient to store the entire FP32 model.

Therefore, we need to solve three problems simultaneously:

| Problem                     | Solution in TPI-LLM             |
| --------------------------- | ------------------------------- |
| Limited computational power | Tensor parallelism              |
| Limited network performance | Star-based AllReduce            |
| Insufficient memory         | Sliding-window memory scheduler |

## **2. Pipeline parallelism vs. tensor parallelism**

To understand TPI-LLM, we first need to understand the difference between these two distributed inference strategies.

### **2.1 Pipeline parallelism (PP)**

Pipeline parallelism partitions the model vertically, according to its layers.

For example, suppose an LLM has 32 Transformer layers and four devices.

Input embedding

**Device 1**

1

2

3

4

5

6

7

8

Transformer layers 1–8

Transfer hidden states

**Device 2**

9

10

11

12

13

14

15

16

Transformer layers 9–16

Transfer hidden states

**Device 3**

17

18

19

20

21

22

23

24

Transformer layers 17–24

Transfer hidden states

**Device 4**

25

26

27

28

29

30

31

32

Transformer layers 25–32

Output logits

Each device stores and executes a subset of the Transformer layers.

The computation follows:

\\[ h_1=f_1(x) \\]

\\[ h_2=f_2(h_1) \\]

\\[ h_3=f_3(h_2) \\]

\\[ y=f_4(h_3) \\]

The problem is that Device 2 cannot begin processing until Device 1 finishes.

For single-request autoregressive inference, this creates significant device idle time.

Computing

Idle

In this idealized example, device utilization is only:

\\[ U=\frac{1}{4}=25\\% \\]

Pipeline parallelism is effective when many independent requests can fill the pipeline. However, edge devices often serve only a single user with one active inference request.

### **2.2 Tensor parallelism (TP)**

Tensor parallelism partitions the model horizontally, splitting the weight matrices inside each Transformer layer.

Instead of assigning different layers to different devices, all devices collaboratively execute the same layer.

**Input hidden state**

Transformer layer 1

Device 1

\\(W_1^{(1)}\\)

Device 2

\\(W_2^{(1)}\\)

Device 3

\\(W_3^{(1)}\\)

Device 4

\\(W_4^{(1)}\\)

AllReduce / synchronization

Transformer layer 2

Device 1

\\(W_1^{(2)}\\)

Device 2

\\(W_2^{(2)}\\)

Device 3

\\(W_3^{(2)}\\)

Device 4

\\(W_4^{(2)}\\)

AllReduce / synchronization

Transformer layer 3

Device 1

\\(W_1^{(3)}\\)

Device 2

\\(W_2^{(3)}\\)

Device 3

\\(W_3^{(3)}\\)

Device 4

\\(W_4^{(3)}\\)

AllReduce / synchronization

Remaining Transformer layers ···

All devices perform computation simultaneously.

Computation

Communication

The advantage is higher computational parallelism. The disadvantage is that intermediate results must be exchanged between devices frequently.

### **2.3 Why does TPI-LLM choose tensor parallelism?**

Consider an LLM with \\(L\\) layers, \\(N\\) devices, and a computation time of \\(C\\) per layer on one device.

For pipeline parallelism, single-request latency is approximately:

\\[ T\_{\mathrm{PP}}\approx LC+(N-1)t\_{\mathrm{send}} \\]

For tensor parallelism, assuming balanced computation and ideal scaling:

\\[ T\_{\mathrm{TP}}\approx \frac{LC}{N}+Lk t\_{\mathrm{allreduce}} \\]

where \\(k\\) is the number of synchronization operations per layer.

### **Pipeline vs. tensor parallelism simulator**

Illustrative 32-layer model with two AllReduce operations per layer.

Number of devices

248

Single-device computation per layer

100 ms



Communication latency per operation

8 ms



Pipeline parallelism

3.224 s

Tensor parallelism

1.312 s

Tensor parallelism is 2.46× faster.

This simplified model excludes disk I/O, load imbalance and differences between point-to-point and collective communication.

The central observation is that low-resource devices have relatively slow computation. Therefore, distributing computation can save enough time to compensate for additional communication.

In contrast, powerful GPUs can make communication a much larger relative bottleneck.

## **3. How tensor parallelism works mathematically**

### **3.1 Column-wise partitioning**

Consider a linear layer:

\\[ Y=XW \\]

where:

\\[ X\in\mathbb{R}^{T\times d},\quad W\in\mathbb{R}^{d\times m} \\]

We partition \\(W\\) along its columns:

\\[ W=[W_1,W_2,W_3,W_4] \\]

Each device computes:

\\[ Y_i=XW_i \\]

The complete output is:

\\[ Y=[Y_1,Y_2,Y_3,Y_4] \\]

Each device produces a different portion of the output features.

### **3.2 Row-wise partitioning**

Alternatively, we can partition \\(W\\) along its rows:

\\[ W= \begin{bmatrix} W_1\\\W_2\\\W_3\\\W_4 \end{bmatrix} \\]

The input is also partitioned:

\\[ X=[X_1,X_2,X_3,X_4] \\]

Each device computes a partial result:

\\[ Y_i=X_iW_i \\]

The final output is the sum:

\\[ Y=\sum\_{i=1}^{4}Y_i \\]

This summation across devices requires a collective communication operation, usually **AllReduce**.

## **4. Tensor parallelism inside a Transformer layer**

A Transformer layer has two major computational components:

- Multi-head self-attention.
- Feed-forward network (FFN).

TPI-LLM distributes both components across devices.

### **4.1 Parallelizing multi-head attention**

Suppose the model has 32 attention heads and four devices.

Each device computes eight attention heads independently.

Input hidden state \\(X\\)

Device 1

H1

H2

H3

H4

H5

H6

H7

H8

\\(Q_1,K_1,V_1\\)Local attention\\(O_1\\)

Device 2

H9

H10

H11

H12

H13

H14

H15

H16

\\(Q_2,K_2,V_2\\)Local attention\\(O_2\\)

Device 3

H17

H18

H19

H20

H21

H22

H23

H24

\\(Q_3,K_3,V_3\\)Local attention\\(O_3\\)

Device 4

H25

H26

H27

H28

H29

H30

H31

H32

\\(Q_4,K_4,V_4\\)Local attention\\(O_4\\)

**AllReduce**\\(O=\sum\_{i=1}^{4}O_iW_i^O\\)

Residual addition

Each device calculates its own queries, keys, values, and attention outputs:

\\[ Q_i=XW_i^Q \\]

\\[ K_i=XW_i^K \\]

\\[ V_i=XW_i^V \\]

\\[ O_i= \operatorname{softmax} \left(\frac{Q_iK_i^\top}{\sqrt{d_h}}+M\right)V_i \\]

After the local output projection:

\\[ O=\sum\_{i=1}^{N}O_iW_i^O \\]

The devices synchronize to obtain the complete attention output.

An additional benefit is that each device can maintain the KV cache corresponding to its assigned KV heads, subject to the model's attention architecture.

### **4.2 Parallelizing the FFN**

Consider a standard two-layer FFN:

\\[ Y=\sigma(XW_1)W_2 \\]

The first matrix is partitioned column-wise:

\\[ W_1=[W\_{1,1},\ldots,W\_{1,N}] \\]

The second matrix is partitioned row-wise.

Each device computes:

\\[ Y_i=\sigma(XW\_{1,i})W\_{2,i} \\]

The final result is:

\\[ Y=\sum\_{i=1}^{N}Y_i \\]

Illustrative FFN with an intermediate dimension of 11,008, partitioned across four devices.

Critically, the intermediate FFN representations do not need to be gathered before the second projection.

Only the final partial outputs need to be aggregated.

Consequently, a typical tensor-parallel Transformer block requires two major AllReduce operations:

\\[ \boxed{ \text{Attention} \rightarrow\text{AllReduce} \rightarrow\text{FFN} \rightarrow\text{AllReduce} } \\]

For an 80-layer model, this means approximately:

\\[ 80\times2=160 \\]

collective communication operations per decoding step.

This creates the next major challenge.

## **5. Communication optimization: Star-based AllReduce**

### **5.1 What is AllReduce?**

Suppose four devices each have a vector:

\\[ Y_1=[1,2,3] \\]

\\[ Y_2=[4,5,6] \\]

\\[ Y_3=[7,8,9] \\]

\\[ Y_4=[10,11,12] \\]

AllReduce calculates:

\\[ Y=\sum\_{i=1}^4Y_i=[22,26,30] \\]

After the operation, every device receives the same result.

Device 1

[1, 2, 3]

Device 2

[4, 5, 6]

Device 3

[7, 8, 9]

Device 4

[10, 11, 12]

**AllReduce (SUM)**

## **[22, 26, 30]**

Device 1

[22, 26, 30]

Device 2

[22, 26, 30]

Device 3

[22, 26, 30]

Device 4

[22, 26, 30]

### **5.2 Ring vs. tree vs. star**

There are multiple ways to implement AllReduce.

**Ring**

\\(O(N)\\)Bandwidth-efficient, more rounds

**Tree**

\\(O(\log N)\\)Hierarchical aggregation

**Star**

\\(O(1)\\)Two logical communication rounds

TPI-LLM chooses the star topology because it reduces sequential communication rounds in relatively high-latency edge networks. The trade-off is additional traffic concentrated at the master node.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://arxiv.org\&sz=32)

arXiv+1



### **5.3 Bandwidth vs. link latency**

Communication time can be modeled using the alpha-beta model:

\\[ T\_{\mathrm{comm}}=\alpha+\frac{m}{B} \\]

where:

- \\(\alpha\\): communication startup or link latency.
- \\(m\\): message size.
- \\(B\\): effective network bandwidth.

For LLM decoding, the intermediate activation tensor is usually relatively small.

For example, consider a hidden dimension of 8192 and FP32 precision:

\\[ m=8192\times4=32768\text{ bytes} \\]

Only 32 KiB needs to be transferred for one hidden-state vector.

At 300 Mbps, the ideal transmission time is:

\\[ \frac{32768\times8}{300\times10^6} \approx0.874\text{ ms} \\]

If the link latency is several milliseconds, the startup latency can dominate the actual data transmission time.

### **AllReduce communication simulator**

Number of devices

8

Link latency

3 ms



Network bandwidth

300 Mbps



Message size

32 KiB

Ring

43.53 ms

Tree

23.24 ms

Star

18.23 ms

Illustrative alpha-beta model, assuming a shared master bandwidth bottleneck for the star topology. Actual implementation performance varies.

### **5.4 Mathematical comparison**

For ring-based AllReduce:

\\[ T\_{\mathrm{ring}}\approx 2(N-1)\alpha+ \frac{2(N-1)m}{NB} \\]

For a simple tree-based reduction and broadcast:

\\[ T\_{\mathrm{tree}}\approx 2\lceil\log_2N\rceil \left(\alpha+\frac{m}{B}\right) \\]

For a star-based design with a shared master bandwidth bottleneck:

\\[ T\_{\mathrm{star}}\approx 2\alpha+\frac{2(N-1)m}{B} \\]

These are simplified analytical models rather than exact performance equations for the implementation.

When messages are small and startup latency dominates:

\\[ T\_{\mathrm{ring}}\approx2(N-1)\alpha \\]

\\[ T\_{\mathrm{tree}}\approx2\log_2N\alpha \\]

\\[ T\_{\mathrm{star}}\approx2\alpha \\]

This explains why star-based AllReduce can outperform ring-based AllReduce in edge inference despite being less bandwidth-efficient.

**The important insight is that the optimal communication topology depends on the workload, not simply the available network bandwidth.**

## **6. Sliding-window memory scheduler**

This is another major contribution of TPI-LLM.

Tensor parallelism alone cannot solve the memory problem.

For a 70B FP32 model distributed across eight devices:

\\[ M\_{\mathrm{device}}\approx \frac{280}{8}=35\text{ GB} \\]

If each device only has 8 GB of RAM, the model still cannot fit.

However, Transformer layers are executed sequentially.

\\[ h^{(l+1)}=f_l(h^{(l)}) \\]

When executing layer \\(l\\), the weights of layer \\(l+10\\) are not immediately needed.

Therefore, instead of keeping all weights in RAM, TPI-LLM keeps only a small window of layer weights in memory and stores the remaining weights on disk.

### **6.1 Basic approach: Weight offloading**

&#x20;**Disk / SSD**

All model layers



L1

L2

L3

L4

L5

L6

L7

L8

L9

L10

L11

L12

L13

L14

L15

L16

Load required weights

**RAM**

Limited capacity



L1

L2

Free

Free

**CPU computation**

A naive offloading approach performs:

1. Load layer weights from disk.
2. Execute the layer.
3. Release its weights.
4. Load the next layer.

The problem is that disk I/O introduces blocking latency.

### **6.2 Sliding-window prefetching**

TPI-LLM uses asynchronous weight loading and eviction instead. While the current layer executes, future weights are loaded into RAM.

### **Sliding-window memory scheduler**

Window size

234

Model weights on disk

L1

L2

L3

L4

L5

L6

L7

L8

L9

L10

L11

L12

Active RAM window

**L3**

Executing

**L4**

Prefetched

**L5**

Prefetched

&#x20;Previous

Layer 3 / 12

Next&#x20;

Advance the layer to see how previously used weights are evicted and upcoming weights are prefetched. Layer numbers at the end of the RAM window wrap into the next token's forward pass.

The scheduler maintains a moving window of resident layer weights.

For \\(w\\) layers in the window, the approximate weight memory becomes:

\\[ M\_{\mathrm{weights}}\approx \frac{w}{L}\frac{P s}{N} \\]

Where \\(P\\) is the total parameter count.

The complete memory requirement also includes:

\\[ M\_{\mathrm{total}}= M\_{\mathrm{weights}}+ M\_{\mathrm{KV}}+ M\_{\mathrm{other}}+ M\_{\mathrm{buffer}} \\]

The above weight-memory expression assumes uniformly sized, fully partitionable layers. Real models also contain embedding matrices, output heads, and replicated parameters.

### **6.3 Memory calculator**

### **Sliding-window weight memory estimator**

Model size

7B13B70B

Number of devices

248

Precision

FP32

Window size

2 layers



Without scheduler

# **35.00 GB**

With scheduler

# **0.88 GB**

Idealized weight memory reduction: 97.5%

Assumes 80 equally sized layers. Excludes KV cache, replicated parameters, embeddings, and runtime overhead.

## **7. Overlapping disk I/O with computation and communication**

The key idea is not merely loading weights from disk. It is **hiding the cost of loading weights from disk**.

### **7.1 Without overlapping**

\\[ T=L(T\_{\mathrm{IO}}+T\_{\mathrm{compute}}+T\_{\mathrm{comm}}) \\]

Disk loading and computation happen sequentially.

The processor remains idle while it waits for the next layer's weights.

### **7.2 With overlapping**

Disk loading

Compute

Communication

Under ideal steady-state overlapping:

\\[ T\_{\mathrm{layer}}\approx \max(T\_{\mathrm{IO}}, T\_{\mathrm{compute}}+T\_{\mathrm{comm}}) \\]

Instead of summing both costs, we take their maximum.

Disk I/O can be completely hidden when:

\\[ T\_{\mathrm{IO}}\leq T\_{\mathrm{compute}}+T\_{\mathrm{comm}} \\]

Otherwise, the remaining unhidden I/O latency is approximately:

\\[ T\_{\mathrm{stall}}= \max\left( 0,T\_{\mathrm{IO}}- T\_{\mathrm{compute}}- T\_{\mathrm{comm}} \right) \\]

### **Disk I/O overlapping simulator**

Disk loading time

80 ms



Computation time

100 ms



Communication time

20 ms



Without overlapping

200 ms per layer

With overlapping — steady state

120 ms per layer

Ideal speedup

# **1.67×**

Unhidden I/O latency

# **0 ms**

Disk I/O is completely hidden during steady-state execution.

This is a classic systems optimization technique: using concurrency to overlap operations that consume different hardware resources.

## **8. Complete TPI-LLM system architecture**

We can now put all the components together.

Conceptual reconstruction of TPI-LLM's master-worker architecture, not the original paper figure. The master can also participate in distributed computation.

The complete inference workflow is:

### **Initialization**

The model is partitioned across devices. Each device receives its assigned portions of the model weights and stores them locally.

### **Prefill**

The master tokenizes the prompt, generates embeddings, and coordinates distributed Transformer execution. Workers compute their assigned attention and FFN partitions, synchronize intermediate results, and initialize their local KV caches.

### **Decoding**

For every new token:

1. Load or prefetch the required layer weights.
2. Compute local attention using the KV cache.
3. Aggregate attention outputs using AllReduce.
4. Compute the local FFN partition.
5. Aggregate FFN outputs using AllReduce.
6. Repeat across all Transformer layers.
7. Generate the next token on the master.

The process repeats until an end-of-sequence token or another stopping condition is reached.

## **9. Experimental results**

The authors evaluate TPI-LLM on emulated and physical edge-device testbeds, using model families including Llama 2, Llama 3.1, and Yi.

### **9.1 Latency improvement**

Latency reduction vs. Accelerate

# **Over 80%**

Latency reduction vs. Transformers and Galaxy

# **Over 90%**

The paper reports reductions in both TTFT and token latency under its experimental configurations.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://arxiv.org\&sz=32)

arXiv



### **9.2 Memory reduction**

### **Peak memory footprint per device**

Eight devices, FP32 models, memory window size of two

Without scheduler

With scheduler

Llama 2-3B

2.8 GB

1.4 GB

Llama 2-7B

4.5 GB

1.7 GB

Llama 2-13B

8.1 GB

2.1 GB

Llama 2-70B

34.9 GB

3.1 GB

Llama 3.1-8B

8.5 GB

5.4 GB

Llama 3.1-70B

42.3 GB

11.3 GB

Yi-34B

20.4 GB

4.9 GB

Source: Table 2 of the TPI-LLM paper.

For Llama 2-70B:

\\[ \text{Memory reduction} =\frac{34.9-3.1}{34.9} =91.1\\% \\]

However, notice that Llama 3.1-70B still requires 11.3 GB per device. The 3.1 GB result does not apply uniformly to every 70B model.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://openreview.net\&sz=32)

OpenReview



### **9.3 Memory-latency trade-off**

The following results are particularly important when evaluating the paper.

| FP32 model    | TPOT without scheduler | TPOT with scheduler |
| ------------- | ---------------------- | ------------------- |
| Llama 2-3B    | 1.0 s                  | 1.9 s               |
| Llama 2-7B    | 1.2 s                  | 2.6 s               |
| Llama 2-13B   | 1.9 s                  | 2.9 s               |
| Llama 2-70B   | OOM                    | 26.1 s              |
| Llama 3.1-8B  | 1.5 s                  | 4.3 s               |
| Llama 3.1-70B | OOM                    | 29.9 s              |
| Yi-34B        | OOM                    | 13.7 s              |

Source: Table 1 of the paper.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://openreview.net\&sz=32)

OpenReview



There is an important distinction between **making inference possible** and **making inference fast**.

Although the sliding-window scheduler enables inference of models that would otherwise produce out-of-memory errors, it can also increase latency when compared with fully memory-resident inference.

For example:

\\[ \text{Llama 2-70B speed} =\frac{1}{26.1} \approx0.038\text{ tokens/s} \\]

Generating 100 tokens would take approximately 43 minutes at that decoding rate.

Therefore, the 70B result primarily demonstrates feasibility under severe memory constraints, rather than real-time interactive performance.

## **10. Comparison with other inference systems**

| Feature                     | Pipeline parallelism   | Conventional tensor parallelism    | TPI-LLM                   |
| --------------------------- | ---------------------- | ---------------------------------- | ------------------------- |
| Model partitioning          | Across layers          | Within layers                      | Within layers             |
| Single-request utilization  | Relatively low         | High                               | High                      |
| Synchronization             | Between stages         | Within layers                      | Within layers             |
| Collective topology         | Not typically required | Ring/tree or optimized collectives | Star                      |
| Weight storage              | Usually RAM            | Usually RAM                        | Disk + RAM                |
| Asynchronous weight loading | Optional               | Optional                           | Core feature              |
| Target environment          | Distributed systems    | GPU clusters                       | Low-resource edge devices |

TPI-LLM is not proposing tensor parallelism itself as a new algorithm. Tensor parallelism, collective communication, and asynchronous prefetching are established techniques.

The contribution is adapting and combining these techniques for the particular constraints of edge LLM inference.

## **11. Limitations and potential research opportunities**

### **11.1 Master-node bottleneck**

A star topology concentrates communication at the master.

As the number of devices increases, the master's network traffic grows approximately as:

\\[ O(Nm) \\]

Therefore, the star topology may become inefficient for larger clusters or long-prompt prefill, where communication messages become much larger.

A possible research direction is **adaptive collective communication**, dynamically selecting star, ring, or tree according to message size, network conditions, and inference phase.

### **11.2 Heterogeneous device performance**

Tensor parallelism requires synchronization.

If devices have different execution speeds, the layer latency is constrained by the slowest participant:

\\[ T\_{\mathrm{layer}}\approx \max_i T\_{\mathrm{compute},i} +T\_{\mathrm{comm}} \\]

A possible improvement is adaptive tensor partitioning:

\\[ p_i\propto C_i \\]

where \\(p_i\\) is the fraction of computation assigned to device \\(i\\), and \\(C_i\\) is its computational capacity.

A robust solution must also account for memory capacity, disk throughput, communication performance, and attention-head partitioning constraints.

### **11.3 Repeated disk I/O during decoding**

For autoregressive inference, every generated token requires another forward pass through all Transformer layers.

If the model cannot fit into RAM, layer weights may need to be repeatedly loaded from disk.

For a 70B FP32 model, this can involve a substantial fraction of 280 GB of aggregate weight reads per decoding step.

Potential improvements include quantization, adaptive weight caching, speculative decoding, and compression-aware scheduling.

### **11.4 Different requirements for prefill and decoding**

Prefill and decoding have fundamentally different computational characteristics.

|                     | Prefill              | Decoding                        |
| ------------------- | -------------------- | ------------------------------- |
| Computation         | High parallelism     | Sequential generation           |
| Activation messages | Potentially large    | Relatively small                |
| Weight reuse        | Across prompt tokens | Limited at batch size 1         |
| Dominant bottleneck | Often computation    | Memory, disk I/O, communication |

A single execution strategy may not be optimal for both phases.

A phase-aware system could use different partitioning, scheduling, and communication strategies for prefill and decoding.

### **11.5 Privacy**

Keeping raw prompts and output tokens on the master reduces direct exposure of user data to workers.

However, workers still receive intermediate representations. These representations can potentially reveal information about the original prompt.

Avoiding raw-text transmission is not equivalent to providing a formal privacy guarantee.

## **12. The fundamental optimization problem**

TPI-LLM can be understood as jointly optimizing three different system bottlenecks.

Conceptually, the optimization objective is:

\\[ \min\_{\pi,w,\mathcal{G}} T\_{\mathrm{inference}} \\]

subject to:

\\[ M_i(\pi,w)\leq M_i^{\mathrm{available}}, \quad\forall i \\]

where:

- \\(\pi\\) represents the model partitioning strategy.
- \\(w\\) represents the memory window size.
- \\(\mathcal{G}\\) represents the communication topology.

An approximate steady-state latency model is:

\\[ T\_{\mathrm{token}}\approx \sum\_{l=1}^{L} \max\left( T\_{\mathrm{IO}}^{(l)}, T\_{\mathrm{compute}}^{(l)} +T\_{\mathrm{comm}}^{(l)} \right) \\]

This is a conceptual formulation of the system design, not a claim that the paper explicitly solves this joint optimization problem.

## **Summary**

TPI-LLM addresses three fundamental challenges in distributed edge LLM inference.

| Challenge              | Key insight                                     | Solution                  |
| ---------------------- | ----------------------------------------------- | ------------------------- |
| Slow computation       | All devices should work simultaneously          | Tensor parallelism        |
| Frequent communication | Link latency can dominate bandwidth costs       | Star-based AllReduce      |
| Insufficient memory    | Not all layer weights are needed simultaneously | Sliding-window scheduling |
| Expensive disk I/O     | Loading and execution can happen concurrently   | Asynchronous prefetching  |

The most important takeaway from this paper is that **the optimal LLM inference architecture depends on the characteristics of the deployment environment.**

In data centers, the primary objective is often maximizing throughput using powerful GPUs and high-speed interconnects.

In edge environments, the objective is different: enabling large-model inference despite limited computation, memory capacity, disk throughput, and network performance.

TPI-LLM demonstrates how computation parallelism, communication topology, and memory scheduling can be co-designed to achieve that objective.

The explanatory diagrams, simulators, and simplified equations above are reconstructed for intuition. The reported experimental measurements come from the paper; the proposed research extensions are my analysis rather than contributions claimed by its authors.