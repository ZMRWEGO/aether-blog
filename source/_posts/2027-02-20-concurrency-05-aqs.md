---
title: Java 并发 05：AQS——ObjectMonitor 的 Java 重写版
date: 2027-02-20 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - AQS
description: 用第 03 篇的 ObjectMonitor 作对照物讲透 AQS：state 与 _owner、CLH 队列与 _EntryList、Condition 与 _WaitSet 的一一对应，完整走读 acquire/release 流程与公平/非公平的差别，最后看模板方法模式如何让 Semaphore、CountDownLatch 全部成为换皮。
---

> 这是「Java 并发编程笔记」系列的第五篇。第 03 篇埋的钩子现在兑现：**AQS 就是 ObjectMonitor 思想的 Java 重写版**——Doug Lea 把"同步状态 + 等待队列 + 挂起原语"三件套从 C++ 搬进 Java，换来可编程性。所以这一篇不需要从零理解任何概念：`state` 对照 `_owner`，CLH 队列对照 `_EntryList`，Condition 对照 `_WaitSet`。学 AQS 最大的门槛（"这队列怎么又像链表又像栈"）恰好被上一篇的先验知识化解。源码以 JDK 17+ 为准（JDK 9 后 AQS 重写过节点设计，但骨架概念不变，本文用简化版讲清机制）。

---

## 一、一句话理解 AQS

AQS（AbstractQueuedSynchronizer）是一个**同步器框架**，它自己不实现任何锁语义，只提供三样积木：

```text
① state：一个 volatile int     —— "资源被占用了多少"（语义由子类定义）
② 一条双向等待队列（CLH 变体）  —— 抢不到的线程在这排队
③ 挂起/唤醒原语                —— park/unpark（只外包最笨的活给内核）
```

它用**模板方法模式**把"如何判断获取/释放成功"（`tryAcquire/tryRelease`）留给子类，自己包办其余一切：排队、挂起、唤醒、中断、超时、传播。于是：

| 组件 | state 的语义 | tryAcquire 的含义 |
|---|---|---|
| ReentrantLock | 0 = 空闲，n = 被 同一线程持有 n 次 | CAS 0→1，或已持有则 state+1 |
| Semaphore | 剩余许可数 | CAS state-1，减完还 ≥ 0 就成功 |
| CountDownLatch | 还剩多少个计数 | CAS state-1，减到 0 才成功 |
| ReentrantReadWriteLock | 高 16 位读锁数，低 16 位写锁数 | 分别 CAS 两半 |

**一个字段 + 一个钩子方法，长出了 J.U.C 的半壁江山**——这就是 AQS 的设计价值。对照第 03 篇：ObjectMonitor 的 `_owner`/`_recursions` 也能拆成 state（0=空闲/n=重入数），但它的语义写死在 C++ 里；AQS 把这一层开放成抽象钩子，于是有了上面这张表的无限可能。

## 二、核心数据结构：三个字段撑起一切

```java
public abstract class AbstractQueuedSynchronizer {
    private volatile int state;          // ① 同步状态（语义由子类定义）

    private transient volatile Node head; // ② 等待队列头（哨兵，不存业务线程）
    private transient volatile Node tail; // ② 等待队列尾

    private transient Thread exclusiveOwnerThread; // ③ 当前持锁线程（继承自 AOS）
}

static final class Node {
    volatile Thread thread;       // 排队的线程
    volatile Node prev, next;     // 双向链表
    volatile int waitStatus;      // SIGNAL（后继需要我唤醒）/ CANCELLED / CONDITION / PROPAGATE
    Node nextWaiter;              // 挂到哪个 Condition 上（模式标记）
}
```

逐个对照 ObjectMonitor：

| AQS | ObjectMonitor | 说明 |
|---|---|---|
| `state` | `_owner` + `_recursions` | monitor 用两个字段（谁持有 + 重入几次），AQS 用一个 int + `exclusiveOwnerThread` 拆分：**state 本身就是重入计数** |
| `head/tail` 队列 | `_cxq` + `_EntryList` | monitor 两条队列（`_cxq` LIFO 快通道 + `_EntryList` 按队头唤醒、但入队序继承 LIFO）是为了减小内部锁争用；AQS 只有**一条 CLH 变体队列**——因为 Java 版没有"monitor 内部锁"这个包袱，单队列足够 |
| Condition 队列 | `_WaitSet` | 语义完全一致：曾持锁、主动让出、等 signal |
| `exclusiveOwnerThread` | `_owner` 的线程 ID | 归属权判断：重入检测、`isHeldByCurrentThread()` |

**CLH 是什么、为什么叫这个名字？** CLH = **C**raig、**L**andin、**H**agersten——三位瑞典乌普萨拉大学的研究者，1993 年论文提出这种队列锁算法。以作者姓氏首字母命名是算法界的传统，最著名的对照就是竞争者 **MCS 锁**（Mellor-Crummey & Scott）。

**原始 CLH 解决什么问题？** 多线程在同一个变量上自旋会"惊群"：锁释放时所有等待者的缓存行集体失效、集体重抢。CLH 的解法是**让每个等待者只盯自己的前驱**——申请时挂到队尾、拿着前驱的状态位自旋，前驱释放时只有后继一个人的缓存失效。竞争被串行化成一对一接力，消除了群体失效风暴。

**AQS 改了什么？** 借了"只与前驱交互"的血统，三处改造：自旋换成 **park 阻塞**（用户态锁不烧 CPU）；隐式队列换成**显式双向链表**（支持取消节点 O(1) 摘除）；前驱状态自旋换成 `waitStatus=SIGNAL` 标记 + 被前驱 unpark（配合 permit 防丢失唤醒）。所以准确的名字是 **"CLH 变体的阻塞队列"**。

**和 monitor 的等待队列比，"新"在哪？** 诚实地说，**唤醒机制完全相同**（取队头 → unpark → 重新竞争）——差异全在机制之外：

1. **队列秩序**：`_EntryList` 入队序继承 `_cxq` 的 LIFO，后到先得，公平性写死做不到；AQS 按到达顺序严格 FIFO，公平锁只是一行判断。**单队列 vs 双队列的本质差异不在唤醒动作，在"到达顺序是否被保留"**；
2. **节点可摘除**：monitor 没有公开的取消语义；AQS 节点标 CANCELLED、双向链表 O(1) 摘除——对应使用者能感知的两个 API：`lockInterruptibly()`（等锁可中断）和 `tryLock(timeout)`（可超时）。synchronized 阻塞在 monitor 上时这两样都没有；
3. **无内部锁**：monitor 的批量搬运/唤醒要碰它自己的内部互斥量；AQS 整条队列纯 CAS 无锁化。

> 一句话标准表述："AQS 用 CLH 变体队列，继承'只与前驱交互'的血统，但把自旋换成 park、隐式队列换成显式双向链表。相比 monitor 等待队列，唤醒机制相同，真正的差异是队列保序（所以能做公平锁）和节点可取消（所以能做可中断/可超时等待）。'CLH 变体'指血统和阻塞化改造，不是队列算法的新发明。"

## 三、获取流程：acquire() 的四步

独占获取的骨架（简化版，去掉了中断/超时变体）：

```java
public final void acquire(int arg) {
    if (!tryAcquire(arg)                       // ① 钩子：子类实现"怎么算抢到"
        && acquireQueued(addWaiter(Node.EXCLUSIVE), arg)) // ② 排队 → ③ 挂起循环
        selfInterrupt();                        // ④ 补中断标记
}
```

**① tryAcquire——快路径**，等价于 monitor 的 CAS `_owner`。以 ReentrantLock 的非公平实现为例：

```java
final boolean nonfairTryAcquire(int acquires) {
    int c = getState();
    if (c == 0) {                              // 无主
        if (compareAndSetState(0, acquires)) { // CAS 抢占——非公平：不管队列里有没有人
            setExclusiveOwnerThread(currentThread());
            return true;
        }
    } else if (currentThread() == getExclusiveOwnerThread()) {
        setState(c + acquires);                // 重入：state 直接累加（无竞争，纯写）
        return true;
    }
    return false;
}
```

注意重入分支**连 CAS 都不用**——只有持有者自己会走到这，纯写安全。这就是"state 即重入计数"的兑现。

**② addWaiter——入队**：CAS 把新节点怼到队尾（失败自旋重试），然后返回节点。

**③ acquireQueued——挂起循环**，这是 AQS 最精妙的一段：

```java
final boolean acquireQueued(Node node, int arg) {
    for (;;) {
        Node p = node.prev;
        if (p == head && tryAcquire(arg)) {    // 轮到我了：前驱是 head 就再试一次
            setHead(node); p.next = null;      // 出队：自己变成新哨兵
            return false;
        }
        if (shouldParkAfterFailedAcquire(p, node) && // 该不该睡？
            parkAndCheckInterrupt())               // 睡，醒来检查是否被中断
            interrupted = true;
    }
}
```

`shouldParkAfterFailedAcquire` 是"自旋还是挂起"的决策点，对照 monitor 的自适应自旋：

```java
// 前驱 waitStatus 的迁移：0 → SIGNAL
if (ws == 0)
    compareAndSetWaitStatus(p, 0, Node.SIGNAL);  // 先标记"前驱你负责唤醒我"
if (ws == Node.SIGNAL)
    return true;                                  // 标记完成，可以放心 park 了
```

**不直接 park 的原因**：park 之前必须确认"前驱承诺会唤醒我"，否则唤醒可能永远不来（前驱恰好在这时释放完了）。先 CAS 打标记再睡，就是防丢失唤醒——和 `LockSupport` 的 permit 记忆（unpark 可先于 park）配套，构成双保险。

**SIGNAL 到底防的是什么——丢失唤醒竞态**。park 是无限睡：挂起后不轮询、不自检，没人 unpark 就永远醒不来。假设不打标记、判断完"A 持有锁"就直接睡：

```text
时刻1  B：tryAcquire 失败（state=1，A 持有）→ 准备睡
时刻2  A：release → state=0 → 看一眼队列：B 还没挂上去/没打标记
                              → 认为没人在等 → 不 unpark，A 走了
时刻3  B：park → 永远睡死。state 明明是 0，没人叫它。
```

时刻 2 与 3 之间的窗口就是丢失唤醒（lost wakeup）。**先标记、后 park** 的顺序关死了窗口：标记在前（A 的 release 必然读到 SIGNAL、必然 unpark），park 在后——B 睡着的那一刻，承诺已经生效。再澄清一个容易混淆的点：释放锁时 `setState(0)` 只解决**内存可见性**，**内存变化叫不醒线程**——睡着的线程必须靠内核调度信号（unpark）才能回到 CPU。所以释放锁的两个动作缺一不可：`setState(0)` 管可见性，`unparkSuccessor` 管调度。且 unpark 只叫 head 后继一个（独占语义下叫醒多个必然惊群，只有一个能 CAS 成功），唤醒像接力，一次传一个。

**④ selfInterrupt**：`parkAndCheckInterrupt` 里 `Thread.interrupted()` 会吃掉中断标记，这里补回——AQS 的中断策略是"响应但不上抛"（对比 `lockInterruptibly` 是"直接抛"）。

## 四、释放流程与公平性

```java
public final boolean release(int arg) {
    if (tryRelease(arg)) {                     // 钩子：state 归零才算真释放
        Node h = head;
        if (h != null && h.waitStatus != 0)
            unparkSuccessor(h);                // 唤醒队头（哨兵）的后继——只唤醒一个
        return true;
    }
    return false;
}
```

ReentrantLock 的 tryRelease：

```java
protected final boolean tryRelease(int releases) {
    int c = getState() - releases;
    if (currentThread() != getExclusiveOwnerThread())
        throw new IllegalMonitorStateException();   // 没持有却释放 → 异常（对照 monitor 的 IMSE）
    boolean free = false;
    if (c == 0) {                              // 重入计数归零才真放
        free = true;
        setExclusiveOwnerThread(null);
    }
    setState(c);                               // volatile 写：happens-before 唤醒的线程
    return free;
}
```

**公平性的全部秘密在 tryAcquire 开头多的一行**：

```java
public final void acquire(int arg) {
    if (!tryAcquire(arg) && ...) ...
}
// 公平版：
protected final boolean tryAcquire(int acquires) {
    if (c == 0) {
        if (!hasQueuedPredecessors() &&        // ★ 唯一区别：队列里有人就让给他们
            compareAndSetState(0, acquires)) { ... }
    }
    ...
}
```

对照第 03 篇：monitor 唤醒后"重新竞争"（被唤醒者可能被新来的插队）是**写死的非公平**；AQS 把这一决策点开放成 `hasQueuedPredecessors()` 一个判断——这就是"可编程性"的具体样子。**非公平是默认**：插队成功率高（新来的线程正拿着 CPU 热着缓存），吞吐高；公平锁每次都要问队列，慢且有上下文切换开销。

### 使用示例：公平 / 非公平 / 可中断 / 可超时

```java
// ① 非公平（默认）：吞吐优先，允许插队
ReentrantLock lock = new ReentrantLock();
// 等价于 new ReentrantLock(false)

// ② 公平：按排队顺序获取，插队被禁止
ReentrantLock fairLock = new ReentrantLock(true);

// ③ 可中断：等锁期间被 interrupt 会抛异常返回（不再睡死）
try {
    lock.lockInterruptibly();
    try { /* 临界区 */ } finally { lock.unlock(); }
} catch (InterruptedException e) {
    // 等锁期间被打断：清理并退出，而不是拿着锁被叫醒
}

// ④ 可超时：拿不到就算了——synchronized 给不了的能力
if (lock.tryLock(1, TimeUnit.SECONDS)) {
    try { /* 临界区 */ } finally { lock.unlock(); }
} else {
    // 1 秒没等到：降级处理（走队列/返回失败/告警）
}
```

实测两把锁的差别（两线程竞争，各加 10 万次）：非公平锁吞吐明显更高——被唤醒的线程刚从 park 醒来，CPU 和缓存都是热的；新线程也可能直接插队成功，省掉一次 park/unpark 往返。公平锁每次获取都要查队列、唤醒严格按序，上下文切换更多。**生产环境默认非公平，只在"不允许饥饿"的业务约束下才选公平**（如交易撮合、任务按提交顺序执行）。

## 五、Condition：_WaitSet 的 Java 重写

```java
Condition notEmpty = lock.newCondition();   // 一把锁可以 new 多个——对照 monitor 永远只有一个 _WaitSet

// 生产者
lock.lock();
try {
    while (queue.isFull()) notEmpty.await();  // 释放锁 → 进 Condition 队列 → park
    queue.put(x);
    notFull.signal();                          // 把一个等待者挪回同步队列
} finally { lock.unlock(); }
```

`await()` 的内部动作，对照 monitor 的 `wait()`：

```text
await():  ① 完全释放锁（state 清零并记录）      ← wait() 也这么做
          ② 当前线程包装成 CONDITION 节点，挂到该 Condition 的队列
          ③ park 挂起
signal(): ① 把 Condition 队列头节点挪到 AQS 同步队列的尾部
          ② unpark 它（如果它已被标记 SIGNAL）
          ③ 它醒来后按 acquire 流程重新抢锁，抢到后才从 await() 返回
```

**三个必考细节**（和 monitor 的 wait/notify 同款陷阱）：

1. `await/signal` 必须持锁调用，否则 `IllegalMonitorStateException`——不持锁就没有"原子释放+入队"；
2. 被唤醒后**必须用 while 重新检查条件**（虚假唤醒 + 条件可能已被别人改掉）；
3. signal 只挪队列不抢锁——被唤醒者从 await 返回前还要走一遍 acquire。

AQS 用**两条队列**实现这套语义：同步队列（抢锁的）+ 每个 Condition 一条等待队列（让出锁的）——对照 monitor 的 `_EntryList/_cxq`（等锁）+ `_WaitSet`（让出的），一一对应。区别还是那个：monitor 只有一个 `_WaitSet`（一个对象只能有一组 wait/notify 语义），AQS 一把锁可以有任意多个 Condition，生产者-消费者可以分别 `notFull`/`notEmpty` 精准唤醒——`ArrayBlockingQueue` 的源码正是这么写的（第 08 篇展开）。

## 六、设计启示：模板方法 + 收拢竞争管理

回看整个框架，AQS 的优秀来自两个决策：

**① 模板方法模式隔离"策略"与"机制"**。机制（排队、挂起、唤醒、异常、超时）是最难写对的部分——丢失唤醒、竞态、内存可见性，普通人手写十个错九个。Doug Lea 把机制写死、只留 `tryAcquire/tryRelease/tryAcquireShared/tryReleaseShared/isHeldExclusively` 五个钩子。子类不碰任何队列代码，所以 Semaphore 三十行、CountDownLatch 二十行就能正确工作。

**② 把 ObjectMonitor 的"不可配置"变成"参数"**。第 03 篇列的 monitor 三大结构性劣势（写死非公平、单 WaitSet、零配置），在 AQS 里分别变成了 `hasQueuedPredecessors()` 判断、`newCondition()`、钩子方法——**同样的三件套，放在 Java 层就成了积木**。代价是队列节点都是堆上对象（Node 分配 + GC 压力）和更高的抽象开销，这就是它和 monitor 最终"打平"的原因：谁也没赢，各吃各的场景。

理解了 AQS，J.U.C 的阅读地图就打开了：看到任何同步器，先问三个问题——**state 什么语义？tryAcquire 怎么写？Condition 有几个？** Semaphore、CountDownLatch、线程池的 Worker（第 06 篇）、`ArrayBlockingQueue`（第 08 篇）全部用这套问答阅读。

### 附：为什么一个叫 wait、一个叫 await

三层原因叠出来 `await/signal` 的必然性：

1. **不能叫**：`Object.wait` 是 final 方法，每个 Java 对象都自带，Condition 的实现类无法覆盖同名方法；
2. **不敢叫**：同名会造成致命混淆——`condition.wait()` 到底等的是这个 Condition 对象的内置 monitor，还是它关联的 Lock？wait/notify 最经典的误用（对不上监视器，运行时才抛 `IllegalMonitorStateException`）会更容易发生；
3. **不屑叫**：await 家族补齐了 wait 时代欠下的能力——`awaitUninterruptibly()`（等待期间不响应中断，wait 做不到，连接池归还等"取消会导致状态不一致"的场景刚需）、`awaitNanos()` 精确纳秒且**返回剩余时间**（可循环续期）、`awaitUntil(deadline)`。

名字本身就是一行注释：**"我不是 Object.wait，我的搭档是显式 Lock。"**

## 七、小结与下一篇预告

1. AQS = `state` + CLH 变体队列 + park/unpark，是 ObjectMonitor 的 Java 重写；`state` 对照 `_owner + _recursions`，同步队列对照 `_EntryList/_cxq`，Condition 对照 `_WaitSet`；
2. acquire 四步：钩子快路径 → CAS 入队 → "先标记 SIGNAL 再 park"防丢失唤醒 → 补中断；
3. release：state 归零才真释放，volatile 写顺带完成 happens-before 交接；公平性 = `hasQueuedPredecessors()` 一行判断；
4. Condition 双队列语义，while 重查条件的老规矩照旧；
5. 模板方法隔离机制与策略——一个字段长出半壁 J.U.C。

下一篇讲**线程池**。它表面上是"复用线程的工具"，实际是 AQS 的又一个换皮：Worker 自己就是一把锁（state 0/1 表示是否空闲），`getTask` 的阻塞取任务靠的不是 wait/notify 而是阻塞队列——我们将回答三个高频问题：核心线程数怎么定（不是背 N+1）、拒绝策略怎么选、shutdown/shutdownNow 到底差在哪。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · **05 AQS** · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
