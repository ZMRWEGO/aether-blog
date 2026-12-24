---
title: Java 并发 06：线程池——参数、队列与拒绝策略
date: 2027-02-27 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - 线程池
description: 从"线程为什么贵"讲起，走读 execute 的真实提交顺序（队列先于最大线程数的常见误解）、Worker 如何用 AQS 换皮、四种队列与拒绝策略的选型逻辑，回答核心线程数怎么定、shutdown/shutdownNow 差在哪三个高频问题，并说明为什么 Executors 工厂方法全是坑。
---

> 这是「Java 并发编程笔记」系列的第六篇。线程池表面上是"复用线程的工具"，实际是 AQS 的又一个换皮：每个 Worker 自己就是一把锁，`getTask` 的阻塞靠阻塞队列而非 wait/notify。这一篇回答三个高频问题——核心线程数怎么定（不是背 N+1）、拒绝策略怎么选、shutdown/shutdownNow 差在哪——并解释每个答案背后的机制。基线 JDK 17+。

---

## 一、先回答根本问题：线程为什么需要"池"

`new Thread()` 的真实成本远超直觉：

- **栈空间**：默认 1MB 的线程栈是**提交即占用的虚拟内存**（Linux 默认按需物理页，但 `-Xss1m` 的寻址空间已划走）；
- **内核对象**：每个 Java 线程对应一个内核线程（除非用虚拟线程），创建/销毁都要系统调用；
- **调度压力**：线程多了上下文切换（微秒级/次）吃掉 CPU，缓存也跟着遭殃。

线程池的答案不是"把线程存起来"这么简单，而是**把"任务的提交"与"线程的执行"解耦**：任务变成队列里的一个对象，线程变成队列的消费者——任务提交永远廉价（入队），线程数量则受控且长期复用。这个解耦视角是理解后面所有参数的钥匙：**池子的本质 = 一个阻塞队列 + 一组从队列里取活干的工人 + 一套工人数量管理规则**。

## 二、execute 的真实顺序：队列先于最大线程

四个核心参数人人都背过，但执行顺序经常被讲错：

```java
new ThreadPoolExecutor(
    corePoolSize,      // 常驻工人数
    maximumPoolSize,   // 工人总数上限
    keepAliveTime, unit, // 非核心工人的闲置裁员时间
    workQueue,         // 任务队列
    handler);          // 拒绝策略
```

`execute(task)` 的真实分支顺序（对照源码，ctl 三部曲）：

```text
1. workerCount < corePoolSize？
   → 直接 new Worker 起线程执行（即使现在有空闲线程，也新建！）
2. 否则 → workQueue.offer(task) 入队成功？
   → 完事，等某个 Worker 来取
3. 入队失败（队列满了）→ workerCount < maximumPoolSize？
   → 再起新线程（临时工）执行该任务
4. 都不行 → reject(task) 交给拒绝策略
```

**高频误解澄清：很多人以为"核心满 → 开临时线程 → 临时也满了才入队"，顺序恰好说反了**。真实顺序是**队列先于最大线程数**（第 2 步在第 3 步前）。推论：**如果你用的是无界队列（如 `LinkedBlockingQueue` 默认），第 3 步永远到不了，maximumPoolSize 形同虚设**——这正是 `Executors.newFixedThreadPool` 的坑（§4）。

还有个容易忽略的细节：第 1 步**即使有空闲线程也会新建**——只要 workerCount 不足 core，就优先扩到 core 数量。这保证常驻工人按需到位，而不是先让一个工人排长队。

## 三、Worker：线程池里的 AQS 换皮

第 05 篇的"阅读三问"（state 什么语义？tryAcquire 怎么写？几个 Condition？）现在用在 Worker 上：

```java
private final class Worker extends AbstractQueuedSynchronizer implements Runnable {
    final Thread thread;      // 这位工人自己的线程
    Runnable firstTask;       // 开工的第一个任务（后续任务从队列取）
    volatile long completedTasks;
}
```

| 阅读三问 | Worker 的答案 |
|---|---|
| state 什么语义？ | **0 = 空闲（可被 shutdown 中断），1 = 正在执行任务（锁住了）** |
| tryAcquire 怎么写？ | CAS 0→1，**不可重入**——故意的，见下 |
| 几个 Condition？ | 无——Worker 的锁不为 wait/notify 服务，只为"区分空闲" |

**为什么故意做成不可重入锁？** Worker 的锁只有两个使用方：① `runWorker` 执行任务时锁住（state=1）；② `shutdown()` 时代码调 `w.tryLock()` 判断"能否安全中断"（state=0 才说明空闲，可 interrupt）。如果它是可重入的，任务代码里反手又调了池子内部的加锁逻辑，重入成功，`tryLock` 就会误判"忙"，空闲工人永远关不掉。**不可重入 = 保证 tryLock 只在任务间隙成功**——一个精巧的防御性设计。

工人的主循环（简化）：

```java
final void runWorker(Worker w) {
    Runnable task = w.firstTask;
    w.firstTask = null;
    while (task != null || (task = getTask()) != null) {   // ① 取活：阻塞队列 take
        w.lock();                                          // ② 锁住 = 状态"忙"
        try { task.run(); }                                 // ③ 干活
        finally { w.unlock(); }                             // ④ 解锁 = "空闲"
        task = null; w.completedTasks++;
    }
    // getTask 返回 null（队列空且允许收缩）→ 走到这，工人线程自然退出
}
```

注意 ①：核心线程为什么能"一直活着"？`getTask` 里对核心 worker 用 `workQueue.take()` **阻塞式取任务**——不是 while 空转、也不是 wait/notify，就是第 08 篇要讲的阻塞队列。非核心 worker 用 `poll(keepAliveTime)`：等这么久没活，返回 null，线程退出——**keepAliveTime 的"裁员"机制就一行代码**。

## 四、队列与拒绝策略：选型就是选"过载时的行为"

### 队列选型

| 队列 | 特点 | 适合 |
|---|---|---|
| `ArrayBlockingQueue`（有界） | 固定容量，队列满触发第 3/4 步 | **默认正确选择**——过载可感知 |
| `LinkedBlockingQueue` | 不传容量 = **无界**（Integer.MAX_VALUE） | 只适合"任务量有硬上限"或可容忍堆积 |
| `SynchronousQueue` | 零容量，不存储：提交必须有工人立刻接手 | 配合较大的 maximumPoolSize（`newCachedThreadPool` 用它） |
| `DelayWorkQueue` | 延迟/定时取用 | `ScheduledThreadPoolExecutor` 专用 |

**为什么说 `Executors` 的工厂方法全是坑**（阿里规约禁用它们的原因，逐个看）：

- `newFixedThreadPool` / `newSingleThreadExecutor`：用**无界队列**——任务无限堆积直到 OOM，maximumPoolSize 根本不起作用（§2 的推论）；
- `newCachedThreadPool`：maximumPoolSize = **Integer.MAX_VALUE**——任务高峰期无限起新线程，线程 OOM；
- 共同病根：**过载行为失控**。池子设计的全部意义就是把"任务提交多快"和"资源消耗多快"解耦且**两边都有上界**，工厂方法把至少一边的上界拆了。

所以正解永远是自己 `new ThreadPoolExecutor(...)`，五个参数显式给出——参数显式 = 过载行为显式。

### 拒绝策略

| 策略 | 行为 | 语义 |
|---|---|---|
| `AbortPolicy`（默认） | 抛 `RejectedExecutionException` | **快速失败**：让提交方立刻知道过载 |
| `CallerRunsPolicy` | 由提交任务的线程自己执行 | **反压**：提交方被拖慢，天然限流 |
| `DiscardPolicy` | 静默丢弃 | 危险：任务消失无感知，几乎不该用 |
| `DiscardOldestPolicy` | 丢队列里最老的，塞新的 | 适合"只关心最新值"的场景（如行情快照） |

选型的本质是回答"**过载时该牺牲谁**"：

- 在线交互服务（用户在等响应）→ `Abort` 或自定义"记日志 + 落库补偿"——宁可报错不可静默丢；
- 可容忍延迟的后台同步 → `CallerRuns`——反压是免费的限流器，但注意它会让提交线程（可能是主线程/其他任务线程）被占住，有连锁风险；
- 实时性数据（旧值无意义）→ `DiscardOldest`；
- **自定义 handler 是一等公民**：记 metrics、持久化到 MQ、触发告警，生产环境通常都该自己写。

## 五、核心线程数怎么定：公式是起点，不是答案

最著名的公式：

```text
CPU 密集型：N + 1          （N = 核心数，+1 是防页缺失等暂停时 CPU 闲置）
IO 密集型：N × (1 + W/S)   （W = 等待时间，S = 计算时间）
```

先用机制视角拆穿它的适用边界：

1. 公式假设"**所有任务同质**"且"**CPU 是唯一瓶颈**"。现实服务里瓶颈可能是下游 RPC、数据库连接池、锁竞争——线程加再多也没用，反而加剧切换；
2. `W/S` 的比值你测不准：IO 等待随下游波动，公式算出的数上线第一天就过时；
3. 线程数**只是池子的一个维度**：队列容量、拒绝策略、下游容量共同决定实际吞吐——单独调线程数是在多维空间里拧一个螺丝。

**正确的实践顺序**：

1. 用公式取个初值（CPU 密集取 N+1；IO 密集粗估 2N 起步）；
2. **压测**：逐步加压，观察三个指标——CPU 利用率、队列积压速度、下游延迟；
3. CPU 打满 or 下游打满 = 到达该配置的天花板，停止加线程；
4. 上线后持续监控：`getActiveCount()`（活跃工人）、`getQueue().size()`（积压）、`getCompletedTaskCount()`（吞吐）——JDK 自带，接 metrics 即可；
5. 参数支持运行时调整（JDK 9+ `setCorePoolSize/setMaximumPoolSize` 生效即时），配合配置中心做动态调优。

一句话：**公式给数量级，压测定终值，监控保运行**。理解"公式 + 三个修正"，就不再依赖背 N+1。

## 六、生命周期：shutdown 与 shutdownNow 到底差在哪

池子的状态机藏在 `ctl` 这个原子 int 的高 3 位（低 29 位是线程数，一个字段两用）：

```text
RUNNING → SHUTDOWN → TIDYING → TERMINATED
   │
   └──→ STOP → TIDYING → TERMINATED
```

| | `shutdown()` | `shutdownNow()` |
|---|---|---|
| 状态切到 | SHUTDOWN | STOP |
| 队列里已提交的任务 | **继续执行完** | **被掏空**（drain 成 List 返回给你） |
| 正在跑的任务 | 让它跑完（不干预） | **interrupt 全部 Worker**（包括忙的） |
| 之后的新提交 | 拒绝 | 拒绝 |

本质区别一句话：**shutdown 是"停止接单、干完存量"；shutdownNow 是"停止接单、立即清场"**。

两个实践要点：

1. **优雅停机只靠 shutdown() 不够**——正在跑的任务若不响应中断（或写得死循环），`TERMINATED` 永远不达。标准姿势是组合拳：`shutdown()` → `awaitTermination(超时)` → 超时则 `shutdownNow()` 强制 → 对返回的未执行任务列表做持久化/补偿；
2. **被 shutdownNow 打断的任务要自己处理中断**：任务代码里若从不检查 `Thread.interrupted()` 或不抛 `InterruptedException`，中断对它无效——这也是"任务要可取消"的编写纪律（第 08 篇展开）。

### 使用示例：从构造到优雅停机的完整生命周期

把前面所有结论拼成一个可直接抄的生产级模板：

```java
import java.util.List;
import java.util.concurrent.*;

public class OrderProcessor {
    // ① 显式构造：五个参数全部写明——过载行为显式（§2、§4 的结论）
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(
            8,                                   // core：初值来自公式，压测后调（§5）
            16,                                  // max：队列满时的临时工上限
            60, TimeUnit.SECONDS,                // 非核心工人闲置 60s 裁员
            new ArrayBlockingQueue<>(500),       // 有界队列：过载可感知
            new ThreadFactory() {                // 命名线程：排查 jstack 时救命
                private final java.util.concurrent.atomic.AtomicInteger seq =
                        new java.util.concurrent.atomic.AtomicInteger();
                public Thread newThread(Runnable r) {
                    Thread t = new Thread(r, "order-worker-" + seq.incrementAndGet());
                    t.setDaemon(false);
                    return t;
                }
            },
            new ThreadPoolExecutor.CallerRunsPolicy()); // 反压：过载时提交方自己跑（§4）

    /** 提交：有返回值用 submit（拿 Future），纯副作用用 execute（省 Future 对象） */
    public Future<Boolean> submitOrder(Order order) {
        return executor.submit(() -> process(order));
    }

    /** 优雅停机组合拳（§6）：停接单 → 等存量 → 超时强停 → 补偿 */
    public void shutdownGracefully() throws InterruptedException {
        executor.shutdown();                                  // 1. 停止接单，存量跑完
        if (!executor.awaitTermination(30, TimeUnit.SECONDS)) { // 2. 等 30 秒
            List<Runnable> pending = executor.shutdownNow();   // 3. 强停 + 掏出没跑的
            pending.forEach(task -> saveForRetry(task));       // 4. 未执行任务落库补偿
        }
    }

    private boolean process(Order order) { /* 业务 + 内部响应中断 */ return true; }
    private void saveForRetry(Runnable task) { /* 持久化，稍后重投 */ }
}
```

几个注解对应前文：

- **线程命名**（`order-worker-N`）：jstack/日志里能对上是哪个池的哪个工人——排查死锁和积压的第一线索；
- **`submit` vs `execute`**：submit 返回 `Future`（第 08 篇的"拉模型"），异常被包进 Future 里**直到 get 才抛出**；execute 直接走 `UncaughtExceptionHandler`。不关心返回值用 execute，并配全局异常日志（`ThreadFactory` 里 `t.setUncaughtExceptionHandler(...)`），否则任务异常会被**静默吞掉**——线程池排查不到报错的最常见原因；
- **动态调参**（§5）：JDK 9+ 的 `setCorePoolSize/setMaximumPoolSize` 运行时生效，配合配置中心可在线调优；
- **监控三件套**（§5）：`getActiveCount()` / `getQueue().size()` / `getCompletedTaskCount()` 定期上报，积压增长就是过载预警。

## 七、小结与下一篇预告

1. 池子的本质 = 阻塞队列 + 工人 + 数量管理；提交与执行解耦是理解一切参数的钥匙；
2. execute 顺序：core → **入队** → max → 拒绝（队列先于最大线程，无界队列让 max 失效）；
3. Worker 是 AQS 换皮（state 0/1 空闲/忙），**故意不可重入**保证 shutdown 能正确识别空闲；keepAlive 裁员 = `poll(keepAliveTime)` 一行；
4. `Executors` 工厂全是坑：至少拆掉"任务量"和"资源量"一个上界；自己 new、参数显式；
5. 拒绝策略 = 选"过载牺牲谁"：在线服务快速失败，后台任务反压，实时数据丢旧；
6. 核心线程数：公式给数量级、压测定终值、监控保运行；
7. shutdown 干完存量、shutdownNow 清场返工单；优雅停机是组合拳。

下一篇讲**并发容器与原子类**：`ConcurrentHashMap` 为什么 JDK 8 改用 CAS + synchronized 锁桶（而不是分段锁）、扩容怎么做才能不停顿、`LongAdder` 的 Cell 如何用第 01 篇的缓存行知识打败 `AtomicLong`——第 01 篇埋的伪共享伏笔在那篇兑现。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · **06 线程池** · [07 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-07-cooperation-threadlocal-async/) · 08 虚拟线程
