---
title: AgentRuntime 部署与实践 01：AI Agent 沙箱怎么选——Firecracker、E2B 与 CubeSandbox
date: 2026-12-06 19:00:00
updated: 2026-12-07 16:30:00
categories:
  - 编程
  - Agent
tags:
  - AgentRuntime
  - 沙箱
  - Firecracker
  - E2B
  - CubeSandbox
description: 部署 AgentRuntime 之前，先把 AI Agent 沙箱的三层技术栈理清：Firecracker 是引擎，E2B 与 CubeSandbox 是整车。本文对比三者定位、架构、性能口径与选型策略。
series: AgentRuntime 部署与实践
comments: true
---

> **总结**：三者不是同一层级的竞品。**Firecracker** 是 AWS 开源的 microVM 虚拟机监视器（VMM 原语），只提供"造虚拟机"的能力；**E2B** 是建立在 Firecracker 之上的商业化沙箱产品（托管 SaaS + Apache-2.0 开源基础设施）；**CubeSandbox** 是腾讯云 2026 年 4 月开源的自托管沙箱平台，基于 CloudHypervisor/rust-vmm 自研 VMM，协议级兼容 E2B SDK，瞄准的正是"私有化部署版 E2B"这个位置。一句话：Firecracker 是引擎，E2B 和 CubeSandbox 是两辆用它（或同类引擎）造出来的整车。

> 这是「AgentRuntime 部署与实践」系列的第一篇。在动手部署之前，先把地基摸清：AI Agent 要安全地运行代码，沙箱是绕不开的组件。本文梳理 Firecracker、E2B、CubeSandbox 三个主流选项的真实定位、架构差异与选型判断，作为后续部署实践的选型依据。

---

## 1. 定位差异：三者根本不在同一层

在比较功能之前，必须先厘清三者在虚拟化栈中的位置，否则一切对比都是错位的。Firecracker 是一个**用户态 VMM（Virtual Machine Monitor）**，它做的事非常单一：通过 Linux KVM 接口创建 microVM，提供一个 REST API 让你配置 vCPU、内存、块设备和网络，然后把客户内核引导起来。它**没有**多机调度、没有镜像构建管线、没有租户管理、没有面向开发者的 SDK、没有计量计费——这些"产品能力"全都不在它的范围内，官方也明确表示它是一个 building block 而非产品 。想把它用于生产，你需要自己（或借助别人的平台）补齐编排、网络、存储、安全审计等所有外围设施。

E2B 和 CubeSandbox 则都是**完整的"沙箱即服务"平台**：它们各自内置（或自研）一个 microVM 运行时，向上包装出模板构建、沙箱生命周期管理（创建/暂停/恢复/销毁）、文件与命令执行 API、网络出口管控、凭据注入、可观测性等一整套产品能力，并提供 Python/TypeScript SDK 供 AI Agent 直接调用。区别在于商业模式与归属：E2B 是美国公司 FoundryLabs 的商业产品，以托管云（E2B Cloud）为主，基础设施代码 Apache-2.0 开源；CubeSandbox 是腾讯云开源的项目，以自托管为主，直接兼容 E2B 的 SDK 协议 。

![三者在虚拟化栈中的层级定位](https://img.aether.spring-smart.com/agent-runtime/fig3-stack.svg)

上图概括了三者的层级关系：KVM 是 Linux 内核提供的硬件虚拟化能力；Firecracker 与 CubeSandbox 的 CubeHypervisor 都是调用 KVM 的用户态 VMM（前者独立项目，后者基于 CloudHypervisor/rust-vmm 系构建 ）；E2B 和 CubeSandbox 则是最上层的平台产品。值得注意的一个生态事实是：**E2B 是 Firecracker 具代表性的大规模用户之一**——E2B 的每个沙箱就是一个 Firecracker microVM ，所以"Firecracker vs E2B"本质上是"发动机 vs 整车"的对比。

## 2. Firecracker：microVM 这个品类的开创者

### 2.1 设计哲学：极端的极简主义

Firecracker 由 AWS 开发，2018 年开源（Apache-2.0，部分源自 crosvm 的代码为 BSD-3-Clause），最初就是为解决 AWS Lambda 和 AWS Fargate 的多租户隔离问题而生 。它的设计哲学是**删到不能再删**：整台虚拟机只模拟 5 种设备（virtio-net、virtio-block、virtio-vsock、串口、一个最小的键盘控制器），没有 BIOS、没有 ACPI、没有 PCI 总线、没有 USB、没有显卡，内核直接引导（direct kernel boot），跳过了传统虚拟机固件初始化的全部过程 。代码量约 5 万行 Rust，对比 QEMU 超过 140 万行 C 代码，按行数计算攻击面缩减约 96% 。

安全模型上，Firecracker 采用"双重防线"：第一道是 KVM 硬件虚拟化边界（guest 内核逃逸到宿主机需要突破硬件层）；第二道是配套的 **jailer** 进程，它在 VMM 启动前就通过 cgroup、Linux namespace 和 seccomp-BPF 系统调用白名单把 Firecracker 进程关进"监狱"，即使虚拟化边界被攻破，攻击者拿到的也是一个权限被极度压缩的进程 。这套设计经受了极其严苛的验证：AWS Lambda 每月处理超过 15 万亿次调用，几乎全部运行在 Firecracker microVM 之上 。

### 2.2 性能规格与硬限制

Firecracker 官方给出的是"规格级"承诺（由 CI 持续验证）：microVM 引导至 guest 用户态 **≤ 125ms**，每个 VMM 进程的内存开销 **≤ 5 MiB**（1 vCPU / 128 MiB 配置下），单台宿主机每秒最多可创建 **150 个 microVM** 。需要注意这 5 MiB 只是 VMM 进程本身的开销，实际运行一个可用沙箱还要加上 guest 内核和用户态工作负载的内存，因此第三方实测的"每实例总开销"会明显高于这个数。

它的硬限制同样明确：仅支持 Linux 宿主机且必须有 `/dev/kvm`（x86_64 与 ARM64），guest 只支持 Linux 4.14+；**没有 GPU 直通**（截至 v1.18 仍未发布 GPU/device passthrough 支持）；快照/恢复是内置核心功能，但 diff snapshot 仍处于开发者预览；2026 年 11 月发布的 v1.18.0 开始支持在 AWS Nitro Enclaves 内运行 。最重要的一点再次强调：**Firecracker 没有编排能力**——快照 API、网络命名空间、速率限制器都只是原语，如何把它们组织成一个多租户平台，是使用者自己的问题。firecracker-containerd 这个曾经的容器集成项目已于 2026 年 11 月归档，也从侧面说明"直接用 Firecracker 搭平台"远不如"用现成平台"流行 。

## 3. E2B：Firecracker 之上的沙箱产品（托管优先）

### 3.1 产品形态与架构

E2B（签约主体为美国特拉华州 FoundryLabs, Inc.）是 AI Agent 沙箱赛道事实上的先行者：每个沙箱是一个独立的 Firecracker microVM，跑在 GCP 上（E2B Cloud），对外提供 Python 和 JavaScript/TypeScript 两套 SDK；其中 `e2b-code-interpreter` 在沙箱内封装了 Jupyter 内核作为统一的代码执行通道，天然支持多语言 REPL、状态保持和中断，这也是它成为各类 Agent 框架默认集成对象的重要原因 。

E2B 的基础设施同样是 Apache-2.0 开源的（`e2b-dev/infra` 及 2026 年整理后的 `e2b-dev/runtime`），其架构有两个核心设计值得注意。其一，**"创建沙箱 = 恢复快照"**：模板本质是预先引导好的虚拟机快照（内存+磁盘+机器状态），存储在对象存储中；创建沙箱时通过 `userfaultfd` 按需懒加载内存页，rootfs 是只读镜像上的写时复制 overlay，因此冷启动、暂停后恢复、fork 走的是同一条快速路径 。其二，**控制面与数据面严格分离**：API 只决定沙箱在哪运行，节点上的 orchestrator 负责具体怎么运行（Firecracker 进程、网络命名空间、块设备、cgroup），沙箱流量从边缘直连节点，不经过 API 层 。调度层曾使用 HashiCorp Nomad + Consul；但需要注意 2026 年结构整理后的 `e2b-dev/runtime` 仓库中，开源自托管打包形态是**单机的 E2B Embed**（Docker Compose 一键起，附带 Terraform/Kubernetes manifest 但均为一机口径），多节点集群化部署已不在开源范围内——那属于面向 Enterprise 的 BYOC 托管交付（详见系列第 02 篇） 。沙箱内部还有一个 `envd` 守护进程，通过 Connect RPC/REST 暴露进程、PTY、文件系统、端口转发等能力，它就是 SDK "run code" 时实际对话的对象，且支持在运行中的沙箱内热升级 。

### 3.2 能力边界与定价

E2B 的会话模型围绕"暂停/恢复"设计：暂停保留完整内存与文件系统状态，恢复约 1 秒内完成且进程继续运行；暂停的沙箱无限期保留，每次恢复会重置"连续运行时长"计时——Hobby 档连续运行上限 1 小时、Pro 档 24 小时，但通过暂停/恢复可以让一个沙箱逻辑上无限期存在 。2026 年 E2B 还补上了 **fork** 能力：对运行中的沙箱原地打快照（含内存和进程状态），单次调用最多可分叉出 100 个（API 口径）继承完全相同状态的新沙箱，原沙箱几乎不受影响地继续运行 。网络上支持按 IP/CIDR/域名动态调整出口规则（无需重启沙箱），secret 注入保证凭据值不进入沙箱内部 。

定价为"订阅 + 按秒计量"：Hobby 免费（一次性 100 美元额度，10 并发，单沙箱最高 8 vCPU/8GiB）；Pro 每月 150 美元（100 并发，可按 $500/月加购 +500 并发至 1,100）；用量费率约 0.000014 美元/vCPU·秒 + 0.0000045 美元/GiB·秒（1 vCPU/1GiB 约 0.067 美元/小时）；Enterprise 为定制合同（月承诺 2,000 美元起，含 500 并发与 BYOC 部署）。硬限制包括：**不支持 GPU**（任何套餐都没有）、沙箱内不支持嵌套虚拟化、区域选择有限（默认美西，欧洲/亚太需 Pro 以上）、自托管路径已经收窄：开源的 E2B Embed 是**单机产品**（官方文档原话"Embed is one machine by design"），多节点扩展需走 Enterprise BYOC（E2B 用 Terraform 在你的云账号里托管部署），社区多机自托管方案已不再提供 。E2B 亦提供 SOC 2 Type II 合规报告。

## 4. CubeSandbox：腾讯云开源的"私有化 E2B"

### 4.1 项目背景与定位

CubeSandbox 是腾讯云于 **2026 年 4 月开源**的 AI Agent 沙箱基础设施，开源后 4 个月即积累 9,300+ Star，目前已超过 1.3 万 Star，并入选 CNCF Landscape（AI Native / Workload Runtime 类别），核心系统在开源前已在腾讯云生产环境规模化验证 。它的定位是 **E2B 的开源、可自托管替代品**——官方 README 明确写着"兼容 E2B SDK，Drop-in 替换"，迁移成本是改一个 `E2B_API_URL` 环境变量，业务代码零改动 。

与 E2B 基于 Firecracker 不同，CubeSandbox 的虚拟化层 **CubeHypervisor 基于 CloudHypervisor（rust-vmm 生态）自研**，同属"Rust 编写 + KVM"的技术路线 。它宣称的头部指标是：裸机端到端冷启动 **< 60ms**（单并发；50 并发下平均 67ms、P95 90ms、P99 137ms），单实例额外内存开销 **< 5MB**，单节点可运行 **2000+** 沙箱 。这组数字之所以比"裸 Firecracker 引导 125ms"还快，核心原因是它把"快照优先"做到了极致：沙箱不从零引导内核，而是从预制的模板快照恢复，配合资源池预置和 CoW 克隆，把创建路径压到最短 。

### 4.2 架构：无状态控制面 + 节点本地数据面

CubeSandbox 是一个完整的分布式系统，组件分工如下：控制面包含 **CubeAPI**（Rust/Axum 实现的高并发 REST 网关，协议兼容 E2B）、**CubeMaster**（Go 实现的集群编排调度器）、WebUI 与 Redis——控制面完全无状态，Redis 是沙箱元数据与生命周期事件的唯一事实来源，因此可以任意水平扩展 。数据面是节点本地的：**Cubelet** 管理单节点沙箱全生命周期，**CubeShim** 实现 containerd Shim v2 接口把沙箱接入容器运行时，**CubeHypervisor** 负责 microVM 的启停与快照恢复，**CubeCoW** 利用内核 `FICLONE` ioctl 实现 O(1) 零拷贝快照/克隆/回滚，**CubeProxy**（OpenResty）按 Host 头把请求路由到具体沙箱 。

安全与网络是它着墨最多的部分。**CubeVS** 是基于 eBPF 的内核态虚拟交换机，提供沙箱间网络隔离，默认拒绝私网网段和链路本地地址；**CubeEgress** 是基于 OpenResty 的 L7 出口网关，实行"零信任出口"——所有出站流量必须经过它，域名需显式放行，且支持**凭据保险库**模式（API 密钥由控制面注入到出口代理，密钥本身永不进入沙箱、模型上下文或日志），并提供完整的访问审计 。版本演进节奏很快：v0.1（2026.4）初始开源；v0.3 引入 CubeCoW 事件级快照引擎；v0.4 加入凭据保险库与 Dashboard；v0.5 加入 AutoPause/AutoResume 自动休眠唤醒、Terraform 集群部署与 ARM64 全栈支持；v0.7 起支持跨节点快照（经 S3 共享存储在任意节点恢复沙箱）；最新 v0.7.3（2026.10）将暂停操作优化约 41%（2GiB 沙箱 150ms → 88ms）。

### 4.3 部署门槛与当前局限

CubeSandbox 的自由是有代价的：它需要 **x86_64 或 ARM64 Linux 且支持 KVM**（裸金属最佳；云上需要支持嵌套虚拟化的实例，如 AWS `.metal`、腾讯 PVM、GCP 开启 nested-virt 的机型），macOS/Windows 只能作为 SDK 客户端 。Kubernetes 部署模式下，节点组件需要 privileged 权限、`hostPID`、`hostPath` 和 `/dev/kvm` 访问——相当于把一套虚拟化运行时注入宿主机，不应装进通用多租户集群；单机部署则相对友好，官方提供一键安装脚本与 Docker Compose 方式 。

功能层面的局限同样需要正视：当前版本以 **CPU 场景为主，GPU 直通仍在开发中**，因此沙箱内做模型推理/训练的需求暂时无法满足；事件级快照回滚等部分能力在早期版本中尚未完全开放，跨节点快照也到 v0.7 才以 Preview 形式落地；此外作为 2026 年 4 月才开源的年轻项目，其生态成熟度（模板市场、文档覆盖面、第三方框架集成）与深耕多年的 E2B 尚有差距，采用前建议按自身场景做 PoC 验证 。

## 5. 集中对比：一张表看清三者

下表汇总三者在关键维度上的差异（数据均来自前文引用的官方规格或公开基准；标"—"表示该维度不适用）：

| 维度 | Firecracker | E2B | CubeSandbox |
|---|---|---|---|
| **本质定位** | VMM 原语（发动机） | 托管沙箱 SaaS + 开源 infra（整车） | 开源自托管沙箱平台（整车） |
| **背后组织** | AWS（2018 开源） | FoundryLabs, Inc.（美国） | 腾讯云（2026.4 开源） |
| **许可证** | Apache-2.0（部分 BSD-3） | Apache-2.0（SDK + infra） | Apache-2.0  |
| **虚拟化技术** | 自研（源自 crosvm），KVM | Firecracker microVM  | CubeHypervisor（CloudHypervisor/rust-vmm + KVM） |
| **隔离级别** | KVM 硬件隔离 + jailer/seccomp | Firecracker microVM + nftables 出口防火墙 + SNI/Host 域名管控  | KVM 硬件隔离 + eBPF 网络隔离 + L7 零信任出口  |
| **冷启动** | ≤125ms（仅 VMM 引导规格） | 官方称亚秒级；社区实测约 150ms  | <60ms（单并发）；50 并发 P99 137ms  |
| **单实例额外内存** | VMM ≤5MiB（不含 guest） | 未公开（含 VMM + envd 等） | <5MB（官方基准，沙箱规格 ≤32GB 时） |
| **密度/吞吐** | 单机每秒创建 150 个 microVM  | 托管弹性；并发按套餐 10~1,100+  | 单节点 2000+ 沙箱  |
| **快照/暂停/恢复** | 有原生快照 API（原语，需自建编排） | 内存级暂停/恢复，恢复约 1s；暂停无限期保留  | CubeCoW 毫秒级快照/克隆/回滚；暂停 88ms（2GiB，v0.7.3） |
| **Fork（运行中分叉）** | 需自行实现 | ✅ 原生支持，单次最多 100 个分叉  | ✅ 克隆/回滚为一等能力（CubeCoW）；跨节点快照 v0.7+  |
| **SDK / 接入** | 无（只有 REST API over socket） | Python / TS SDK，Jupyter 内核执行通道  | 直接复用 E2B SDK（改 `E2B_API_URL` 即可） |
| **编排/控制面** | ❌ 需完全自建 | 开源 Embed 为单机形态；多节点属 BYOC 企业交付；托管版免运维  | 自研 CubeAPI/CubeMaster/Cubelet，Redis 协调，支持 K8s  |
| **出口安全 / 凭据** | 仅速率限制器原语 | 域名/IP 出口规则 + secret 注入  | CubeEgress L7 过滤 + 凭据保险库 + 审计  |
| **GPU** | ❌（无设备直通） | ❌（所有套餐均无） | ❌（当前 CPU 为主，直通在路线图中） |
| **宿主要求** | Linux + KVM（x86_64/ARM64） | 托管免操心；自托管（Embed）需一台支持 KVM 的 Linux 裸机/虚机  | Linux + KVM，裸金属或嵌套虚拟化实例  |
| **成本模型** | 免费软件，自担裸机成本 | $150/月起 + 按秒计费  | 免费软件，自担硬件/云成本 |
| **典型用户** | AWS Lambda/Fargate、E2B、Vercel、Fly.io  | 海外 Agent 产品与代码执行场景  | 国内 Agent 产品、合规要求自托管的团队  |

## 6. 性能数据的正确读法

把三方的"快"放在一起比，需要非常小心口径问题。Firecracker 的 125ms 是"从 VMM 进程启动到 guest 内核 init"的**纯虚拟化层规格**，不包含模板分发、网络配置、API 往返等任何平台开销；E2B 的约 150ms 是**托管云端到端**口径，包含了其控制面和快照恢复路径；CubeSandbox 的 60ms 则是**裸机、预热资源池 + 模板快照克隆**的端到端口径 。因此"60ms vs 125ms vs 150ms"并不构成严格同一基准下的排名——CubeSandbox 数字最优，部分得益于其基准条件（裸机、池化、快照优先），而 E2B 的数字包含了多租户云服务的全部真实路径。CubeSandbox 官方也坦承其数字基于裸机条件，"不能当成每套环境都能达到的保证" 。

![冷启动时间对比](https://img.aether.spring-smart.com/agent-runtime/fig1-coldstart.svg)

![单实例内存开销对比](https://img.aether.spring-smart.com/agent-runtime/fig2-memory.svg)

并发扩展性是另一个值得关注的维度。CubeSandbox 公布的快照启动基准显示：单沙箱启动约 64ms，20 并发时整体耗时约 119ms（均摊 5.9ms/个），50 并发约 180ms（均摊 3.6ms/个），展现出很强的批量创建能力——这对 RL 训练、批量评测（如 SWE-Bench）这类需要瞬间拉起成百上千个隔离环境的场景是决定性指标 。Firecracker 的"单机每秒 150 个 microVM"是 VMM 层的创建吞吐上限 ，而 E2B 作为托管服务则以套餐并发数（Pro 默认 100，可加购到 1,100+）和每秒新建数（Pro 5 个/秒）来约束 。三者衡量的其实是同一条链路上不同位置的吞吐。

## 7. 三者之间的真实关系：不是竞争，是嵌套与平替

E2B 与 Firecracker 是**构建关系**：E2B 的每个沙箱就是一个 Firecracker microVM，E2B 自己构建和维护内核镜像与 Firecracker 组件，其价值完全在 Firecracker 之上的那 95%——模板构建管线、快照懒加载、调度、envd、SDK、计量计费 。所以"用 Firecracker 还是 E2B"的正确问法是"我要不要自己造 E2B 已经造好的东西"。

CubeSandbox 与 E2B 是**平替关系**：CubeSandbox 没有去发明新的 SDK，而是让自己的 API 网关协议级兼容 E2B，已有的 E2B 业务代码改一个环境变量即可切换到自托管的 CubeSandbox 集群 。它甚至可以直接使用 E2B 官方 SDK 与 OpenAI Agents 等框架的 E2B 集成 。而 CubeSandbox 与 Firecracker 则是**同生态竞争关系**：两者都是 rust-vmm/KVM 系的 microVM 运行时，但 CubeSandbox 选择了 CloudHypervisor 作为底座并做了大量面向 Agent 场景的定制（池化、CoW 快照、eBPF 网络）。

成本关系上，曾流传一个测算："500 个并发会话、每天 8 小时，E2B 约 1,296 美元/月"。按 E2B 官方费率验算（1 vCPU/1GiB 沙箱 ≈ $0.0666/小时，500 × 8h × 30 天 = 120,000 沙箱·小时），用量费约 $7,992，加上 Pro 订阅与并发加购后超过 $8,600/月（约 ¥6.1 万），该流传数字低估了约 6 倍。选型时应按"沙箱·小时"口径、以官方费率自行验算，详细对比见系列第 02 篇。对应的自建参考：CubeSandbox 跑在一台约 $300/月的裸金属服务器（512GiB）上即可承载同等负载，当然这没有计入自行运维一套分布式系统的工程人力成本，这正是 E2B 托管费覆盖的部分 。

## 8. 选型建议

**什么时候选 Firecracker（裸用）**：只有当沙箱语义本身就是你的产品差异化、且你养得起一个懂虚拟化的平台团队时。比如你在做自己的云函数平台、自己的沙箱产品。你需要自行实现调度、网络、镜像、快照编排、审计——业内共识是这是"按月计"的工程投入，而不是"按周计" 。对绝大多数 Agent 开发者，直接用裸 Firecracker 属于过度工程。

**什么时候选 E2B**：需要最快上线、不接触基础设施、团队以海外技术栈为主，或需要 SOC 2 等合规凭证。Hobby 免费档足够原型验证；Pro 的 24 小时连续运行 + 暂停/恢复 + fork 能覆盖绝大多数 Agent 工作流。代价是按秒计费的成本随规模线性增长，且数据运行在第三方云上（BYOC 是缓解项，但属企业交付）。

**什么时候选 CubeSandbox**：数据不能出 VPC/出境（金融、政务、医疗等强合规场景）、并发量大到托管计费不划算、需要深度定制出口安全策略与凭据管理、或者已经在用 E2B 想平滑迁移到私有化。前提是：你有（或愿意采购）支持 KVM 的 Linux 机器，且能接受自己运维一套分布式系统；同时要注意它目前不支持 GPU、生态比 E2B 年轻 。一个务实的混合策略也被广泛采用：**开发期用 E2B Cloud 快速迭代，生产期切到自托管 CubeSandbox**——因为共享同一套 SDK，切换成本只是一个环境变量 。

## 附注与免责说明

- 本报告性能数字均来自各项目官方规格、官方基准或公开第三方实测，口径已在正文标注；不同基准条件（裸机/云、单并发/高并发、预热/冷池）差异很大，落地前建议在自己的硬件上复测。
- CubeSandbox 为 2026 年新开源项目，版本迭代极快（v0.1 → v0.7.3 仅用半年），文中特性以其 v0.7.x 版本为准，后续版本可能变化。
- 第三方关于"E2B 无 fork"的旧说法已过时：E2B 于 2026 年中上线了原生 fork 能力 。
- 2026-12-07 勘误：① §3 中 E2B 自托管描述已由"Nomad/Consul 多机"更新为"单机 Embed + BYOC 企业交付"的现状；② §7 中流传的"E2B $1,296/月"测算经手工验算量级有误，已就地更正并注明验算过程。详细成本对比见系列第 02 篇。
- 本报告仅供技术选型参考，不构成任何采购建议。

## 参考与延伸阅读

1. [Agent Sandboxes：《Firecracker: isolation, features and limits (2026)》](https://agentsandboxes.org/sandboxes/firecracker/)
2. awesome-microVM, https://github.com/awesome-llms-labs/awesome-microVM
3. [AWS Lambda Under the Hood](https://realproblem.me/blog/aws-lambda-under-the-hood)
4. [Daice Labs：《Inside the Hardware Wall Built for Agentic AI》](https://daicelabs.com/research/inside-the-hardware-wall-built-for-agentic-ai)
5. TencentCloud/CubeSandbox README (GitHub), https://github.com/tencentcloud/CubeSandbox
6. [Cube Sandbox is Now Open Source: Why We Built a Fast and Secure Sandbox for AI Agents](https://dev.to/jerrylin_0101/cube-sandbox-is-now-open-source-why-we-built-a-fast-and-secure-sandbox-for-ai-agents-d4k)
7. CubeSandbox v0.1.0 发布说明 (GitHub Discussion #14), https://github.com/TencentCloud/CubeSandbox/discussions/14
8. CubeSandbox Releases (v0.7.3), https://github.com/TencentCloud/CubeSandbox/releases
9. [CubeSandbox 实战指南：基于 KVM 与 eBPF 的毫秒级 AI Agent 安全沙箱服务](https://blog.gitcode.com/1753170aaae615513ba59240d6d4912c.html)
10. [腾讯云开发者社区：《腾讯开源 CubeSandbox：当 AI 开始替你动手，Sandbox 就不再是可选项》](https://cloud.tencent.com/developer/article/2708044)
11. CubeSandbox 官方文档, 架构概览, https://cubesandbox.com/zh/architecture/overview
12. [Beam Cloud：《How to Self-Host a Code Execution Sandbox for AI Agents (2026)》](https://www.beam.cloud/blog/how-to-self-host-code-sandbox)
13. e2b-dev/runtime (GitHub), https://github.com/e2b-dev/runtime
14. E2B Docs, Billing & limits, https://docs.e2b.dev/billing
15. E2B Docs, Sandbox forking, https://docs.e2b.dev/sandbox/fork
16. [Balázs Csorba：《E2B review: Firecracker sandboxes for agent code, billed per second》](https://balazscsorba.com/blog/e2b)
17. [稀土掘金：《CubeSandbox：腾讯云开源 AI Agent 安全沙箱》](https://juejin.cn/post/7659936646615892008)
18. [andrew.ooo：《CubeSandbox Review: Tencent's Sub-60ms AI Agent Sandbox》](https://andrew.ooo/posts/cubesandbox-tencent-e2b-alternative-review/)
19. [CubeSandbox 官方博客：《核心操作性能基准测试报告》](https://cubesandbox.com/zh/blog/posts/2026-06-01-cubesandbox-perf-benchmark.html)
20. [稀土掘金：《60ms 启动一个安全沙箱：深入解析腾讯云 CubeSandbox 的架构设计》](https://juejin.cn/post/7638898601737142308)
21. [CubeSandbox Kubernetes in Practice](https://aik8s.run/en/ai-k8s/rag-agent/cubesandbox-kubernetes-practice/)
22. [夜雨飘零：《Tencent CubeSandbox Open-Sourced》](https://blog.yeyupiaoling.cn/article/1785311463593?lang=en)
23. [AgentList：《E2B vs CubeSandbox》](https://www.agentlist.top/zh/compare/e2b-vs-cubesandbox/)
24. [Blaxel：《How gVisor vs Firecracker compare for sandboxing AI agent workloads》](https://blaxel.ai/blog/gvisor-vs-firecracker-agent-sandboxing)
25. [DailyAIWorld：《CubeSandbox vs E2B vs Firecracker: Best Agent Sandbox (2026)》](https://dailyaiworld.com/blogs/cubesandbox-vs-e2b-vs-firecracker-2026)
26. [E2B：《Best Code Execution Sandboxes for AI Agents in 2026》](https://e2b.dev/resources/best-code-execution-sandboxes-for-ai-agents)
27. [CSDN：《沙盒（三）：Firecracker、Jupyter Kernel、E2B、AIO、k8s-sigs、Agent-Sandbox》](https://blog.csdn.net/lonelymanontheway/article/details/162375431)
28. [AI 智习室：《TencentCloud/CubeSandbox 项目解读》](https://aizxs.com/ai-tool-recommendation/12905.html)
