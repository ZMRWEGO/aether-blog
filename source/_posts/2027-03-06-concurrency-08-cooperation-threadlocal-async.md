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
description: 终审 wait/notify 的两大陷阱，用 AQS 三问读透 CountDownLatch/CyclicBarrier/Semaphore 的换皮差异，深入 ThreadLocal 的内存泄漏链与线程池传播断裂，最后用 CompletableFuture 把异步编排讲成"任务DAG"。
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

第 03 篇 §7 欠的账现在结清。wait/notify 本身没错，错在**用裸语言把两个致命陷阱交给了每一个使用者**：

```java
synchronized (lock) {
    while (queue.isEmpty()) {      // 陷阱① 为什么必须 while？（虚假唤醒是原因之一）
        lock.wait();               // 附：wait 内部干了什么？（释放锁 + 挂起，见本节末尾）
    }
    queue.take();
}
// 别处：lock.notify() / notifyAll()  // 陷阱② 为什么必须持锁调用？用哪个？
```

1. **陷阱①详解：为什么必须 while？（虚假唤醒只是原因之一）——先搞清 wait 的"执行位置"**。很多人卡在这里，是因为没意识到两件事：

   **（a）挂起 = 卡在 wait() 方法内部，唤醒 = wait() 返回、接着往下走。** `wait()` 是个普通的方法调用：挂起时线程的程序计数器停在 wait 内部（栈、局部变量原样封存），被唤醒后**原位恢复**——wait 收尾返回，然后**自然地继续执行下一行代码**。

   **（b）if 的判断是"过去时"**。看 if 版在"两个消费者 + 一个元素"下的必挂时间线：

   ```java
   public synchronized int take() throws InterruptedException {
       if (queue.isEmpty())     // 只检查一次，且发生在很久以前
           wait();
       return queue.poll();     // ← wait 返回后无条件执行！
   }
   ```

   ```text
   初始：队列空，C1、C2 都在 wait，P 是生产者
   时刻1  P：put(100) 放入 1 个元素 → notifyAll
   时刻2  C1、C2 都被挪回竞争队列
   时刻3  C1 先抢到锁 → wait() 返回 → 直接 poll() → 取走 100 → unlock
   时刻4  C2 抢到锁 → wait() 返回 → 直接 poll()  ← 队列是空的！！
          → NoSuchElementException / 返回 null
   ```

   注意时刻 4：**wait() 返回后，程序不会回头重新执行 if**——C2 的 if 判断是它 wait 之前做的，那时队列确实空；醒来后世界变了（元素被 C1 消费），但 if 不会重判。而 while 版在时刻 4 会回到循环头重新判断 `isEmpty == true` → 再次 wait，回去继续等下一个元素——poll 永远不会在空队列上执行。

   再看 while 到底解决了什么——三个独立的坑，都源于同一个事实：**`wait()` 返回时只保证一件事：你拿到了锁。它从不保证你的条件成立**：

   - **条件可能在"你被叫醒"和"你拿到锁"之间被抢掉**（上面的时刻 3→4）：被 notify 后线程要先重新竞争锁才能从 wait 返回，期间条件可能被别人消费掉。你被正确唤醒、条件也确实成立过，但成立的那一瞬间不属于你；
   - **notifyAll 叫醒的人里本来就有条件不成立的**：`put` 后的 `notifyAll` 会把等"非满"的生产者也吵醒（它们醒来时条件当然是 false）。这是设计内行为，靠每个线程自己重查、不满足就睡回去来消化；
   - **虚假唤醒（spurious wakeup）**：OS/JVM 层面允许被等待的线程无通知醒来（底层 futex/条件变量语义允许），JMM 不保证唤醒与条件的原子绑定——概率低但真实存在，while 把它当作"普通的一次失败重查"消化掉。

   所以 `while` 不是防御某一种情况，而是**结构上的必然**：`wait()` 返回 = "轮到你拿锁了"，条件的真假必须由你在持锁状态下亲自判定——不成立就继续睡。用 if 的代码在低负载机器上跑十年不出事，换个环境就偶发越界——最难排查的一类 bug。
2. **陷阱②详解：为什么必须持锁调用？notify 和 notifyAll 用哪个？——锁与等待强绑定**。wait/notify 的所有规则都源于一个设计：**锁与等待集合绑定在同一个对象上**——wait 必须持有该 monitor（不持锁调用直接抛 `IllegalMonitorStateException`），且一个对象只有**一个** `_WaitSet`，等"非空"和等"非满"的线程混居在同一间房。由此推出三个后果：

   - **不持锁调 wait/notify = IMSE**：不持锁就没有"原子释放锁 + 入队"的前提（释放和入队必须原子，否则丢失唤醒——见本节末尾的内部五步）；
   - **notify 可能叫错人**：只唤醒一个（队头 = 最晚 wait 的），如果它发现条件不满足又睡回去，而真正等条件的线程还在房里——信号丢失，全员死等。**除非所有等待者条件完全同质（如都消费同一队列），否则一律 notifyAll**；
   - **notifyAll 必然惊群**：把房里所有线程（含条件不相关的）全吵醒，醒来重查、不满足再睡——正确性有了，代价随等待者数量放大。

   这个"单房间 + 必须持锁"的设计就是 wait/notify 的全部局限，也是 Condition 存在的理由：**多房间（按条件分居）让 signal 精准投递，不再惊群**（§三、§四展开）。

### 附：wait() 的内部五步——挂起时线程在哪，锁发生了什么

`wait()` 返回前线程"让位去睡觉"，内部流程（HotSpot `ObjectSynchronizer::wait`）：

```text
① 资格检查：当前线程必须持有该 monitor，否则抛 IllegalMonitorStateException
② 记账：把 _recursions（重入计数）和原 Mark Word 存进 ObjectWaiter 节点
③ 完全释放锁：循环 exit 直到 _owner 清空（重入几层退几层）
     —— ③④ 必须在 monitor 内部锁保护下原子完成：
        若"刚释放锁还没入队"的间隙里 notify 飞过 → 丢失唤醒
④ 头插进 _WaitSet
⑤ park：ParkEvent::park() → POSIX 层 pthread_cond_wait（futex 家族）
```

所以**是的，⑤ 和 `Unsafe.park` 是同一个家族**（都走 OS 挂起原语，jstack 显示 `WAITING`），但有三个语义级差别：

| | `Object.wait()` | `Unsafe.park` |
|---|---|---|
| 资格 | 必须持有该 monitor | 无条件，谁都能睡 |
| 挂起前 | **释放锁 + 入 `_WaitSet`**（原子） | 只看 permit |
| 唤醒 | 同 monitor 的 notify → 挪回竞争队列 → **重新抢到锁才返回** | 任意线程定向 unpark，醒来就跑 |

一句话：**wait = "带条件的、释放锁的、可被 notify 点名的 park"**；`Unsafe.park` 是无条件的裸挂起——AQS 用裸 park 是因为排队账本（SIGNAL 标记）它自己在 Java 层记。

**反证：如果 wait 不释放锁会怎样？**

```text
假设 wait() 抱着锁睡：
消费者 C：队列空 → wait() → 攥着锁睡
生产者 P：想 put → 拿不到锁 → 等待
→ C 等"队列非空"，P 等"C 放锁" → 互相等，双双卡死
```

这就是为什么 wait 必须设计成"自动释放锁"——它不是特性，是协作场景的生存前提。对照 `sleep()`：抱着锁睡（在 synchronized 内 sleep，锁不释放），所以 sleep 永远不能用于协作等待。

**判决**：wait/notify 是"能用手写对但几乎没人手写对"的 API。Condition（05 篇）把它收进框架——精确唤醒、多条件集合、不响应中断的可选等待，加上 AQS 代管防丢失唤醒。**新代码不要手写 wait/notify；它的价值在于理解陷阱，而非模仿用法。**

### 对照：同一生产者-消费者，多 Condition 版本

把上一节手写的 `SimpleBuffer` 用 ReentrantLock + 双 Condition 重写，对比着看差距：

```java
import java.util.LinkedList;
import java.util.Queue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

public class BetterBuffer {
    private final Queue<Integer> queue = new LinkedList<>();
    private final int capacity;
    private final ReentrantLock lock = new ReentrantLock();
    private final Condition notFull  = lock.newCondition();   // 生产者的房间
    private final Condition notEmpty = lock.newCondition();   // 消费者的房间

    public BetterBuffer(int capacity) { this.capacity = capacity; }

    public void put(int x) throws InterruptedException {
        lock.lock();
        try {
            while (queue.size() == capacity)
                notFull.await();                    // 只睡"等非满"的线程
            queue.add(x);
            notEmpty.signal();                      // ★ 只叫醒"等非空"的消费者，
                                                    //   生产者同伴一个都不吵
        } finally {
            lock.unlock();
        }
    }

    public int take() throws InterruptedException {
        lock.lock();
        try {
            while (queue.isEmpty())
                notEmpty.await();
            int x = queue.poll();
            notFull.signal();                       // ★ 只叫醒"等非满"的生产者
            return x;
        } finally {
            lock.unlock();
        }
    }
}
```

对比手写版（wait/notify + 单 `_WaitSet`）逐项兑现承诺：

| 手写版的问题 | 多 Condition 版的解法 |
|---|---|
| `notifyAll` 广撒网，醒来大多白醒 | `signal` 只叫醒**条件对应的房间**，零无效唤醒 |
| 只有一个 `_WaitSet`，等满/等空混居 | `notFull`/`notEmpty` 两间房，按条件分居 |
| 唤醒错人 → 信号丢失 → 死等 | 每个条件的消费者互不干扰，不漏不吵 |
| 无法带超时等条件 | `notFull.await(1, SECONDS)` 可超时、可 `awaitUninterruptibly` |

再叠加一个生产环境的增强：等待也**带超时**——`notFull.await(1, TimeUnit.SECONDS)` 替代无限等，配合返回 boolean 判断是否真的等到了条件，避免下游故障导致生产者线程永久挂死。这个双 Condition 结构就是 `ArrayBlockingQueue` 的内部实现（`notEmpty`/`notFull` 两个 Condition 的名字都一样），也是下一节"直接用现成队列"的底气来源。

## 三、手写一版：生产者-消费者（含锁粒度的极限测试）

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

这个版本的低效之处正是上一节陷阱分析的结论落地：`notifyAll` 广撒网，每次放/取叫醒全部等待者，大多数醒来发现条件不满足又睡回去。想精准唤醒？那就得动锁的粒度——这里正好做一个极限测试。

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

## 四、闭门三件套：用 AQS 三问三分钟读透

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

## 五、ThreadLocal：线程私有的正确打开方式与两个大坑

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

## 六、CompletableFuture：把异步讲成任务 DAG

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

## 七、小结与下一篇预告

1. wait/notify 终审：虚假唤醒、notify 丢失、单等待集合——收进 Condition 框架，新代码禁手写；
2. 闭门三件套一句口诀：等事件 latch、等彼此 barrier、限数量 semaphore；latch 记得 await 带超时；
3. ThreadLocal：值存在线程自带 map、key 弱引用 → 池化线程必 remove；线程池上下文传播断裂用 TTL；
4. CompletableFuture 三问法（结果参与？哪个线程？异常走向？），IO 任务必须指定专用池；
5. 从"拉"（Future.get）到"推"（完成回调）是编排成为可能的本质。

下一篇收官：**虚拟线程（JEP 444，JDK 21 正式）**。它要回答这一路埋下的最大伏笔——既然挂起线程必须进内核、每条线程 1MB 栈，那"百万并发连接"怎么办？虚拟线程的答案是：**把"挂起"变成用户态操作，栈搬进堆里**。Thread 的抽象被一分为二，我们写的 `synchronized`/线程池在虚拟线程世界会遇到什么新坑（pin 问题），收官篇见。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · **08 协作工具、ThreadLocal 与异步编程** · 09 虚拟线程
