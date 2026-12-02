---
title: Notes on Jupiter
date: 2026-11-30
tag: LLM Inference systems / Edge Computing
paper: 
---

## why do we need Jupiter? Main motivations
1. Memory limitation: a single edge device may have too little memory to hold the full model.
2. Communication overhead: Limited network bandwidth between edge devices lower than data center. (make frequent tensor synchronization costly)
3. Low resource utilization: multiple devices cannot computer simultaneously even though distributed to many devices

The objective of Jupiter is to solve these three questions.

Four parallelism we already have:

1. Data Parallelism (DP)

   ![DP](images_jupiter/dp.png)

   Each device holds a full copy of the model and handles seperate requests independently. They improves throughput across requests, while the latency of an individual request stays the same.

2. Tensor Parallelism (TP)

   ![TP](images_jupiter/tp.png)

   Seperate computation to many devices, but they need synchronization.

3. Sequence Parallelism (SP)

   ![SP](images_jupiter/sp.png)

   Different devices process different token subsequnce, but still need model copy and synchronization across devices.

4. Pipeline Parallelisn (PP)

   ![PP](images_jupiter/pp.png)

   Seperate model based on transformer layer, pass through immediate features between adjacent devices.

   fewer synchronization points

Juipter choose PP as basic framework because the communication cost is the lowest.
PP problem: single request cannot fully use computation ability of all devices.

## Contribution 1: Intra-Sequence Pipeline Parallelism

![Contribution 1](images_jupiter/Contribution_1.png)

low hardware utilization


![Jupiter system overview](images_jupiter/system_overview.png)

