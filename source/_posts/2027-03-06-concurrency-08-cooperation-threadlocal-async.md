---
title: Java 并发 08：协作工具、ThreadLocal 与异步编程
date: 2027-03-06 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - ThreadLocal
  - CompletableFuture
description: 终审 wait/notify 的三大陷阱，用 AQS 三问读透 CountDownLatch/CyclicBarrier/Semaphore 的换皮差异，深入 ThreadLocal 的内存泄漏链与线程池传播断裂，最后用 CompletableFuture 把异步编排讲成"任务DAG"。
---

> 这是「Java 并发编程笔记」系列的第八篇。这一篇收拢"多线程协作"的全部工具：先给 `wait/notify` 下终审判决（还第 03 篇的账），再用第 05 篇的"阅读三问"三分钟读透 CountDownLatch/CyclicBarrier/Semaphore，然后深入 ThreadLocal 的原理与内存泄漏链，最后用 CompletableFuture 把异步编排讲成"任务 DAG"。基线 JDK 25。

---

## 一、协作问题的三种形态

前面六篇解决的是"互斥"（谁先谁后访问共享数据），这一篇解决"协作"——线程之间**等待、通知、传递**：

| 形态 | 问题 | 工具 |
|---|---|---|
| **闭门等待** | "等 N 件事都完成再继续" / "最多放行 M 个" | CountDownLatch / CyclicBarrier / Semaphore |
| **条件协作** | "条件不满足就睡，被唤醒后重查" | wait/notify（终审）· Condition（05 篇已讲） |
| **线程封闭与传递** | "这个状态只有我线程用" / "上下文传给下游线程" | ThreadLocal（及其坑） |
| **异步编排** | "A 的结果给 B，B 和 C 都完成再 D，超时怎么算" | CompletableFuture |

## 二、wait/notify 终审：为什么该被淘汰进博物馆

第 03 篇 §7 欠的账现在结清。wait/notify 本身没错，错在**用裸语言把三个致命陷阱交给了每一个使用者**：

```java
synchronized (lock) {
    while (queue.isEmpty()) {      // 陷阱① 为什么必须 while？
        lock.wait();               // 陷阱② 为什么会"虚假唤醒"？
    }
    queue.take();
}
// 别处：lock.notify() / notifyAll()  // 陷阱③ 用哪个？
```

1. **虚假唤醒（spurious wakeup）**：OS/JVM 层面允许被等待的线程无通知醒来（底层 futex/条件变量语义允许），JMM 也不保证唤醒与条件的原子绑定——所以醒来**必须 while 重查条件**。用 if 的代码在低负载机器上跑十年不出事，换个环境就偶发越界——最难排查的一类 bug；
2. **notify vs notifyAll**：notify 只唤醒一个，但如果唤醒的线程发现条件不满足（又睡回去），而其他线程才是条件消费者——信号丢失，全员永久睡眠。**除非所有等待者条件完全同质，否则一律 notifyAll**；
3. **锁与等待强绑定**：wait 必须持有同一把锁，一个对象只有一个等待集合（`_WaitSet`），无法区分"等空"和"等满"的线程——`notifyAll` 会把不该醒的也吵醒，代价随等待者数量放大。

**判决**：wait/notify 是"能用手写对但几乎没人手写对"的 API。Condition（05 篇）把它收进框架——精确唤醒、多条件集合、不响应中断的可选等待，加上 AQS 代管防丢失唤醒。**新代码不要手写 wait/notify；面试聊到它，聊的是陷阱而非用法。**

## 二点五、手写一版：生产者-消费者（含锁粒度的极限测试）

陷阱讲完了，正确的手写姿势长这样——链表版有界缓冲，生产者放满就等、消费者取空就等：

```java
import java.util.LinkedList;
import java.util.Queue;

public class SimpleBuffer {
    private final Queue<Integer> queue = new LinkedList<>();
    private final int capacity;

    public SimpleBuffer(int capacity) { this.capacity = capacity; }

    public synchronized void put(int x) throws InterruptedException {
        while (queue.size() == capacity)    // 满 → 等
            wait();
        queue.add(x);
        notifyAll();                        // 可能在等"非空"
    }

    public synchronized int take() throws InterruptedException {
        while (queue.isEmpty())             // 空 → 等
            wait();
        int x = queue.poll();
        notifyAll();                        // 可能在等"非满"
        return x;
    }
}
```

每一行都对应前面讲过的机制：`while` 重查（防虚假唤醒）、`wait()` 自动释放锁（从 `_owner` 退位进 `_WaitSet`）、`notifyAll`（生产者和消费者等的是**不同条件**却共享一个 `_WaitSet`，用 `notify` 会叫错人、丢信号）。注意 `LinkedList` 本身不是线程安全的，安全的前提是**所有访问都被锁保护、且不把队列引用暴露出去**。

这个版本的低效之处正是 §二的结论落地：`notifyAll` 广撒网，每次放/取叫醒全部等待者，大多数醒来发现条件不满足又睡回去。想精准唤醒？那就得动锁的粒度——这里正好做一个极限测试。

### 锁粒度的三层：synchronized 能走到哪一步

**① 缩小锁范围**：把锁只包住临界区那几行。本例方法体里全是临界区，没得削——此路不通。

**② 换锁对象**：synchronized 的下限不是"当前对象"——括号里锁谁就是谁，专用锁对象、跨实例共享都可以。但"锁 this"改"锁别的对象"不改变粒度，略过。

**③ 拆分锁**：生产者关心"满没满"，消费者关心"空不空"——争的本就不是同一资源，用两把锁：

```java
private final Object putLock = new Object();   // 生产者互斥（争队尾）
private final Object takeLock = new Object();  // 消费者互斥（争队头）
```

**生产者之间、消费者之间分别并行了**——这是 `LinkedBlockingQueue` 双锁算法（putLock/takeLock）的雏形。但立刻撞上一堵墙：

```java
public void put(int x) throws InterruptedException {
    synchronized (putLock) {
        while (size == capacity) putLock.wait();
        queue.add(x);
        takeLock.notifyAll();        // ✗ IllegalMonitorStateException！
                                     // notify 只能叫醒"同一把锁"上等待的线程
    }
}
```

**wait/notify 与 monitor 强绑定：想叫醒等在 `takeLock` 上的消费者，必须先持有 `takeLock`**。只能反手抢对方的锁硬叫：

```java
// put 尾部追加
synchronized (takeLock) {            // 反手抢另一把锁——并行度在这里串行化回来
    takeLock.notifyAll();
}
```

能工作，但代价明显：**每次跨条件唤醒都多抢一次对方的锁，put/take 在唤醒点重新串行化**，拆锁赢来的并行度被叫醒动作吃回去一半。老版 `LinkedBlockingQueue` 真就是这么干的（`signalNotEmpty()` 里 `takeLock.lock(); notEmpty.signal();`），JDK 9 重写才简化。

**④ 真正的正解需要两样 synchronized 给不了的东西**：数据结构配合读写分离（put 只动 tail、take 只动 head，共享计数用 `AtomicInteger`，两把锁就不用保护同一个 count）+ Condition 的定向唤醒（signal 指定 Condition，不需要抢对方的锁）。这正是现代 `LinkedBlockingQueue` 的实现。

一句话总结这轮极限测试：**synchronized 的粒度下限不是"当前对象"，但 wait/notify 与 monitor 强绑定，拆锁必撞墙；想真正拆锁，需要数据结构配合读写分离 + Condition 的定向唤醒**——也是生产环境直接用 `LinkedBlockingQueue` 而不手写的根本原因。

## 三、闭门三件套：用 AQS 三问三分钟读透

第 05 篇的公式（state 什么语义？tryAcquire 怎么写？几个 Condition？）直接套：

| | CountDownLatch | CyclicBarrier | Semaphore |
|---|---|---|---|
| state 语义 | 剩余计数（倒数） | 代数（0~parties 循环） | 剩余许可 |
| tryAcquire 含义 | state==0 才放行（一次性） | 最后一个到达者触发屏障动作，全员放行 | CAS state-1，≥0 放行 |
| 可否重用 | ❌ 倒到 0 就废 | ✅ 自动重置（还可换 nextGeneration 回调） | ✅ release 即补充 |
| 阻塞方向 | 等"事件发生"（1 等 N） | 互等（N 等 N，对齐） | 限流（同时最多 M 个进入） |
| 典型场景 | 服务初始化依赖、并行任务汇合 | 多人分段计算对齐、压测并发起跑 | 连接池限流、下游配额 |

**选型口诀**：等**事件**用 latch（一次性倒计时），等**彼此**用 barrier（周期性对齐），限**数量**用 semaphore（资源配额）。三个都是 AQS 换皮——latch 的 tryAcquire 是"state==0"，semaphore 是"state-1≥0"，barrier 最特殊（用的是 ReentrantLock + 两个 Condition，因为要"全员到齐再一起走"的条件唤醒）。

`CountDownLatch` 顺带一个易错点：`countDown()` 与 `await()` 没有顺序要求，但如果计数永远减不到 0（异常路径漏了 countDown），`await()` 永久阻塞——**务必用带超时的 `await(timeout)`**，生产代码零容忍无限等。

## 四、ThreadLocal：线程私有的正确打开方式与两个大坑

### 1. 原理：每个 Thread 自带一张 map

```java
static ThreadLocal<User> currentUser = new ThreadLocal<>();
currentUser.set(user);   // 在拦截器里绑定
currentUser.get();       // 任何该线程的下游代码都能取到
```

常见误解是"值存在 ThreadLocal 对象里"。真相：**每个 Thread 对象自带一个 `ThreadLocalMap`，`set` 是把 `this`（ThreadLocal 实例）作为 key、值作为 entry 存进当前线程的 map**——ThreadLocal 只是这张 map 的 key 生成器和访问入口。

```text
Thread 对象
└─ ThreadLocalMap
     Entry[0]: key=ThreadLocal实例A(弱引用) → value=user对象(强引用)
     Entry[1]: key=ThreadLocal实例B(弱引用) → value=... 
```

### 2. 坑一：内存泄漏链

key 是弱引用、value 是强引用——这个不对称是泄漏的根源：

```text
Thread 对象（长命，池化线程永不死）
   └─ map ─ Entry ─ value（强引用，GC 永远收不走）
                └ key（弱引用）→ ThreadLocal 实例（外部不再引用时，key 被 GC 置 null）
```

ThreadLocal 实例被回收后，entry 变成 `key=null` 的"陈旧条目"——map 的 `get/set/remove` 路径会顺手清理它们，但**如果线程之后再也不碰这个 ThreadLocal，value 就永远躺在池化线程的 map 里**。池化线程（线程池的工人）永不死亡 → value 泄漏直到进程结束，若 value 还引用了 connection/大对象，泄漏加倍。

**纪律就一条：用完必 `remove()`，且放在 finally**：

```java
try { currentUser.set(user); handle(); }
finally { currentUser.remove(); }   // 框架代码（拦截器/过滤器）的标准姿势
```

### 3. 坑二：线程池里"上下文串了/断了"

`InheritableThreadLocal` 能让子线程继承父线程的值（线程创建时拷贝 map），但**线程池里工人线程是复用的、创建一次就长命**——第一个任务设的上下文会被第二个任务"继承"到（串了），而提交任务的线程的上下文反而传不进去（断了）。解法是 `TransmittableThreadLocal`（阿里 TTL）：在任务提交时捕获快照、执行时重放——本质是装饰 Runnable。MQ 消费、异步日志链路追踪（traceId）凡是"线程池 + 上下文传播"，都在这个问题上。

**ThreadLocal 的正确使用清单**：跨层传递免参数（用户上下文/tracer）、非线程安全对象的每线程实例（SimpleDateFormat，JDK 17+ 有 DateTimeFormatter 后已不必要）、框架内部状态。**不要**用它做业务传参的捷径，不要忘了 remove，不要假设它在池化线程间自动传递。

## 五、CompletableFuture：把异步讲成任务 DAG

### 1. Future 的三宗罪

`ExecutorService.submit()` 返回的 `Future` 只能：`get()` 阻塞等、带超时等、cancel。三宗罪：**结果靠阻塞轮询、无法编排（B 依赖 A 的结果要手工嵌套）、无回调与异常组合**。五个任务的依赖关系用 Future 手写就是回调地狱。

### 2. CompletableFuture：链式 DAG

把"任务的依赖图"直接写成链：

```java
CompletableFuture<Order> orderF  = supplyAsync(() -> queryOrder(id));
CompletableFuture<User>  userF   = supplyAsync(() -> queryUser(orderF.join().uid()));
                                        // ↑ 编排写法见下，这里先展示依赖
CompletableFuture<Result> result = orderF
    .thenApply(o -> enrich(o))                  // 同步变换：拿到上一步结果
    .thenCombine(userF, (o, u) -> merge(o, u))  // 两条流汇合
    .exceptionally(ex -> fallback())            // 任何一步异常的兜底
    .orTimeout(2, SECONDS);                     // 超时兜底（JDK 9+）

Result r = result.join();                        // 只在最终出口等一次
```

**核心心智模型：每个 API 问自己三个问题——

1. 上一步的结果要不要参与？（`thenRun` 不要 / `thenAccept` 消费 / `thenApply` 变换）
2. 这一步在哪个线程跑？（`thenXxx` 默认可能复用完成线程 / `thenXxxAsync` 交给 executor）
3. 异常沿哪条路走？（异常像传纸条一样沿链传递，直到被 `exceptionally/handle` 接住）**

实操要点：

- **两个任务都完成再汇合**用 `thenCombine`；**任一完成即可**用 `applyToEither`；**全部完成**用 `allOf(...)`（返回 `CompletableFuture<Void>`，需要再 `join()` 一次取各自结果）；**最快者胜**用 `anyOf`；
- `thenApply` 与 `thenApplyAsync` 的区别：前者若上一步已完成就在**调用线程**执行，后者总是提交到线程池——**有耗时的下游调用必须 Async + 指定专用池**；
- **默认池是 `ForkJoinPool.commonPool()`**，它的并行度 = 核心数 - 1，且全 JVM 共享——IO 密集任务塞进去会饿死并行流和别的任务。**生产铁律：所有 IO 型 supplyAsync 显式传自己的线程池**；
- 异常处理三件套：`exceptionally`（只兜异常）、`handle`（正常+异常都过）、`whenComplete`（只旁观不改结果）。

### 3. 一眼看清：这和 FutureTask 有什么本质区别

`FutureTask`（AQS 换皮，state 记录运行状态）是"**你主动去问**"；CompletableFuture 是"**结果到位后回调推给你**"——从拉模型到推模型，编排才成为可能。它内部不再用 AQS 阻塞，而是树形的依赖栈 + 完成时触发后继（`postComplete`）。

## 六、小结与下一篇预告

1. wait/notify 终审：虚假唤醒、notify 丢失、单等待集合——收进 Condition 框架，新代码禁手写；
2. 闭门三件套一句口诀：等事件 latch、等彼此 barrier、限数量 semaphore；latch 记得 await 带超时；
3. ThreadLocal：值存在线程自带 map、key 弱引用 → 池化线程必 remove；线程池上下文传播断裂用 TTL；
4. CompletableFuture 三问法（结果参与？哪个线程？异常走向？），IO 任务必须指定专用池；
5. 从"拉"（Future.get）到"推"（完成回调）是编排成为可能的本质。

下一篇收官：**虚拟线程（JEP 444，JDK 21 正式）**。它要回答这一路埋下的最大伏笔——既然挂起线程必须进内核、每条线程 1MB 栈，那"百万并发连接"怎么办？虚拟线程的答案是：**把"挂起"变成用户态操作，栈搬进堆里**。Thread 的抽象被一分为二，我们写的 `synchronized`/线程池在虚拟线程世界会遇到什么新坑（pin 问题），收官篇见。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · **08 协作工具、ThreadLocal 与异步编程** · 09 虚拟线程
