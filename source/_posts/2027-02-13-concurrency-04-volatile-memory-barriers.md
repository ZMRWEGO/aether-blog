---
title: Java 并发 04：volatile 与内存屏障——可见性是如何被强制的
date: 2027-02-13 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - volatile
description: 从 volatile i++ 为什么依然是错的讲起，拆解 volatile 的两条语义、四种内存屏障与 JVM 插入策略，实测 x86 上的真实现象，完整推导 DCL 双重检查锁与静态内部类单例，最后给 volatile / 原子类 / synchronized 的选型表。
---

> 这是「Java 并发编程笔记」系列的第四篇。第 02 篇我们建立了 JMM 的完整框架（抽象结构 + happens-before 判据），这一篇把 volatile 当作**JMM 规则的第一个实战应用**：它如何用内存屏障强制"副本刷回"和"缓存失效"，为什么只解决可见性和有序性、不解决原子性，以及最经典的 DCL 单例为什么必须那么写。基线 JDK 25，输出均为实测或源码级事实。

---

## 一、开场：`volatile int i; i++` 为什么依然是错的

第 02 篇结尾预告过这个问题。先看错误代码：

```java
static volatile int count = 0;

public static void main(String[] args) throws Exception {
    for (int t = 0; t < 2; t++) {
        new Thread(() -> {
            for (int k = 0; k < 100_000; k++) {
                count++;                     // volatile 也救不了
            }
        }).start();
    }
    Thread.sleep(1000);
    System.out.println(count);               // 期望 200000，实测大概率 < 200000
}
```

两台机器跑出来的典型结果：`173892`、`189455`……**加了 volatile，结果照样丢**。

原因回到第 02 篇的框架：`count++` 不是一步操作，JMM 语言里是三步——

```text
use（读 count 的副本）  →  assign（副本 +1）  →  store / write（刷回主内存）
```

volatile 只保证"use 是最新的、store/write 会立刻刷回"，但**不保证这三步连续执行**。时间线：

```text
线程 A：use（读到 5）  ────── assign（6） ── store/write（写入 6）
线程 B：      use（也读到 5）── assign（6）── store/write（写入 6）
                                                      ↑ 两次 ++，结果只加了 1
```

A、B 都基于旧值 5 计算，后写的覆盖先写的（**丢失更新**，lost update）。volatile 的可见性保证让 B"能及时看到" A 的写入，但防不了"A 和 B 同时读旧值"。**可见性 ≠ 原子性**——这是 volatile 最核心的一句话：**它只保证读到的值是最新、写出去的值立刻可见，不保证"读-改-写"不被打断**。

## 二、volatile 的两条语义：就是 happens-before 的两种兑现

第 02 篇说过 JMM 对 volatile 的抽象规定，这里把"规定"翻译成"语义"：

| 语义 | 对八动作的规定 | happens-before 规则 |
|---|---|---|
| **可见性** | 写：use 之后立即 store + write 刷回；读：先作废副本再 load | **volatile 规则**：对一个 volatile 变量的写，happens-before 任何后续对它的读 |
| **有序性** | 禁止把 volatile 操作与相邻操作重排 | **程序顺序 + volatile 规则 + 传递性** 组成禁止重排的屏障 |

第一条在第 02 篇的链条图里演示过了（死循环加 volatile 后退出）。第二条的价值更隐蔽但更重要：**volatile 写之前的所有读写，对 volatile 读之后的所有读写可见**。利用传递性，volatile 写相当于"把之前全部操作的可见性打包发布"：

```java
data = loadConfig();          // ① 普通写
ready = true;                 // ② volatile 写

// 另一个线程
if (ready) {                  // ③ volatile 读，看到 true
    use(data);                // ④ 保证看到 ① 的写入！
}
```

链条：① hb ②（程序顺序）→ ② hb ③（volatile 规则）→ ③ hb ④（程序顺序）→ 传递性 ⇒ ① hb ④。**这就是"一次性安全发布"模式**：发布时用 volatile 写一个标志，消费者读到标志就能安全看到全部内容。

## 三、内存屏障：语义是怎么被强制的

JMM 的抽象规定要落到 CPU 上，靠的是**内存屏障（memory barrier）**——插在指令序列里的"栅栏"，禁止编译器和 CPU 越过它重排、并强制某些读写真正发生。

### 1. 四种屏障

按"屏障两侧的读写组合"分类：

| 屏障类型 | 禁止的重排 | 作用 |
|---|---|---|
| **LoadLoad** | 读1 ⊄ 读2 | 读1 完成前，读2 不能开始 |
| **StoreStore** | 写1 ⊄ 写2 | 写1 刷出前，写2 不能刷出 |
| **LoadStore** | 读1 ⊄ 写2 | 读1 完成前，写2 不能开始 |
| **StoreLoad** | 写1 ⊄ 读2 | 写1 全局可见前，读2 不能开始——**四种里唯一的全能且最贵的** |

StoreLoad 之所以贵：它要求把本地 store buffer 排空（写入对其他核心可见）之后才允许后续读——这正是第 02 篇"物理落点"表里说的"排空写缓冲"。

### 2. JVM 的插入策略

volatile 变量读写时，JMM 要求的"保守而正确"的插入策略（`Ⓥ` 表示 volatile 操作）：

```text
volatile 写：
    [普通写]                    ← 被 StoreStore 挡住，不能飘到 volatile 写之后
    StoreStore Ⓥ写 StoreLoad
    [后续读]                    ← 被 StoreLoad 挡住，不能提前到 volatile 写之前

volatile 读：
    [普通读]                    ← LoadLoad：不能提前
    Ⓥ读 LoadLoad LoadStore
    [普通写]                    ← LoadStore：不能提前
```

记忆要点：**写用"前后夹击"（StoreStore + StoreLoad），读用"尾随双卫"（LoadLoad + LoadStore）**。为什么 volatile 写前后都要挡？因为发布语义要求"之前的全部操作可见"（StoreStore 保证前面的写先刷出），同时"写完立刻全局可见"（StoreLoad）。

### 3. x86 上的真相：只有 StoreLoad 是真屏障

x86 的内存模型本身很强（TSO，Total Store Order）：硬件保证 StoreStore、LoadLoad、LoadStore 天然成立——**这三种屏障在 x86 上是空操作（no-op）**，编译器只需要防止编译期重排。

所以 x86 上 volatile 写的实际开销只有一条指令：

```asm
movl $1, flag(%rip)        ; 普通写
lock addl $0, (%rsp)       ; volatile 写 = 多一条带 lock 前缀的指令
```

`lock` 前缀让这条指令独占缓存行、排空 store buffer——效果等同 `mfence` 但更便宜。**"volatile 慢十倍"是 ARM 等弱内存模型平台或远古 JVM 的老黄历**；在 x86 上无竞争场景，volatile 读的开销接近普通读。别因为这个谣言绕开它。

### 读那一侧为什么"看起来什么都没做"

一个常见误解是"volatile 读会让缓存失效、强制读主存"。**失效动作发生在写侧，读侧是被动的**：

```text
核心 A（写侧）                          核心 B（读侧）
volatile 写
  └─ lock 指令
      └─ 排空 store buffer
      └─ MESI RFO ── Invalidate ──→  B 的副本被动标为 I（B 此刻什么都不用做）
        （获得独占权，写入生效）
                                        volatile 读
                                          └─ LoadLoad（x86 空操作，仅约束编译器
                                             不许 hoist/提前，程序必须真读）
                                          └─ mov 读 → 副本是 I = 未命中
                                          └─ 总线嗅探 → 从 A 的缓存直传新值
                                             （M→S 缓存间传输，通常不回 DRAM）
```

三个推论：

1. **失效的主语是写者**：MESI 的 Invalidate 广播让其他核心副本作废；读者只是"受害者"，读时发现行是 I 状态才触发未命中重取；
2. **未命中 ≠ 读主存**：最新值大概率还在写核心的缓存里（M 状态），缓存到缓存直传比访问 DRAM 快一个量级；只有该行已被淘汰时才真正回 DRAM；
3. **开销几乎全在写侧**：RFO 广播 + 等全核确认 + 排空 store buffer 是跨核心同步；读侧只是普通 mov 加一次可能的缓存未命中——这就是下文代价表"读接近普通 mov"的硬件根据。

## 四、i++ 的三种正确姿势

回到开场的丢失更新，三种修复各有适用场景：

```java
// A. 加锁：正确性最强，顺带保护关联数据
synchronized (lock) { count++; }

// B. 原子类：CAS 自旋，无锁
AtomicInteger count = new AtomicInteger();
count.incrementAndGet();              // 内部：CAS 失败就重来，直到成功

// C. LongAdder：热点分离，分段累加
LongAdder count = new LongAdder();
count.increment();                    // 内部多个 Cell 分摊竞争，sum() 时汇总
```

| 方案 | 无竞争 | 低竞争 | 高竞争（多线程狂加） | 适合 |
|---|---|---|---|---|
| synchronized | 快 | 中 | 差（膨胀 + park） | 计数只是顺带，还要保护别的状态 |
| AtomicInteger | 快 | 快 | 中（CAS 失败率升高，自旋浪费） | 一般计数、序列号 |
| LongAdder | 快 | 快 | **最好**（Cell 分摊，写几乎无竞争） | 统计类高频计数（QPS、字节数） |

选型一句话：**统计计数用 LongAdder，需要精确值参与控制流用 AtomicInteger，多变量联动用锁**。AtomicInteger 和 LongAdder 的 CAS/Cell 机制在第 07 篇展开——它们恰好都是"CAS + 无锁"路线，和 volatile 的关系是"volatile 保证看见，CAS 保证原子"。

## 五、DCL：volatile 最著名的必答题

双重检查锁（Double-Checked Locking）单例——正确写法和错误写法只差一个词：

```java
public class Singleton {
    private static volatile Singleton instance;   // 没有 volatile 就是错的！

    public static Singleton getInstance() {
        if (instance == null) {                   // 第一次检查（无锁，走快路径）
            synchronized (Singleton.class) {
                if (instance == null) {           // 第二次检查（锁内，防重复创建）
                    instance = new Singleton();
                }
            }
        }
        return instance;
    }
}
```

**为什么没有 volatile 就是错的？** 看 `new Singleton()` 在字节码层面是三步：

```text
① 分配内存（堆里划出一块，成员还是默认值/垃圾值）
② 调用构造函数（初始化成员）
③ 把内存地址赋给 instance（引用生效）
```

② 和 ③ **没有数据依赖**（② 写的是堆内存，③ 写的是引用槽位），按 as-if-serial 单线程看结果不变，**允许重排成 ①③②**。时间线：

```text
线程 A：① 分配 → ③ instance 指向半成品（构造还没跑！）→ ② 初始化
线程 B：第一次检查发现 instance != null → 直接 return → 拿到半成品对象
```

B 没加锁、通过了第一次检查，返回了一个字段还是默认值的"半成品"。volatile 写在 ③ 处插入 StoreStore 屏障，禁止 ③ 排到 ② 之前——**一行注解，堵死重排**。

**追问：为什么静态内部类单例不需要 volatile？**

```java
public class Singleton {
    private static class Holder { static final Singleton I = new Singleton(); }
    public static Singleton getInstance() { return Holder.I; }
}
```

因为类初始化的同步是 **JVM 内置的**：`Holder` 首次被主动引用时触发 `<clinit>()`，JVM 保证类初始化全程持锁且只执行一次（这正是第 03 篇说"类初始化锁是 synchronized 底层依赖"的那个场景）。别的线程访问 `Holder.I` 会阻塞等待初始化完成，拿到的一定是完整对象——**初始化完成 happens-before 后续任何线程的使用**，这是 JMM 专门为 final static 类初始化提供的保证。所以：能写成 Holder 或 enum，就不需要手写 DCL；必须延迟初始化非 static 资源时，才用 volatile DCL。

## 六、使用场景与代价

volatile 适合的三类场景（共同特征：**写少读多、单一变量、不参与复合操作**）：

1. **状态标志**：`volatile boolean running`（02 篇的死循环修复）——最经典用法；
2. **一次性安全发布**：上面的 `data + ready` 模式、DCL；
3. **独立观察**：定期发布统计值供其他线程读取（如心跳时间戳、当前配置快照）。

**代价的准确描述**（修正流行谣言）：

| 常见说法 | 实际情况（JDK 17+/x86） |
|---|---|
| "volatile 比普通变量慢 10 倍" | 读：x86 上几乎零开销（普通 mov）；写：多一条 lock 前缀指令（~十几 ns） |
| "volatile 变量读写都要走主内存" | 有 MESI 在，读通常命中本核心缓存行即可，只是要确认行有效；不是每次都去 DRAM |
| "volatile 会导致缓存全部失效" | 失效的是**这一个缓存行**，不是整个缓存；且失效动作是**写侧** MESI 广播做的，读侧只是被动未命中重取（见 §三"读那一侧"） |
| "volatile 读要读主内存" | 通常走**缓存间直传**（写核心的 M 行 → 读核心），比访问 DRAM 快一个量级 |
| ARM 等弱内存模型平台 | 屏障代价确实更高，但那是平台特性不是 Java 语义问题 |

真正的代价是**能力边界**：它不能做复合操作、不能保护多个变量的联动（要么加锁，要么只发布"不可变快照"）。把 volatile 用在需要原子的地方（如 i++），比不用它更危险——因为代码"看起来加了保护"。

## 七、选型速查：volatile vs 原子类 vs synchronized

| 需求 | 用什么 | 理由 |
|---|---|---|
| 开关/标志，写少读多 | **volatile** | 最便宜，无锁无对象 |
| 单变量计数/累加 | **AtomicInteger / LongAdder** | CAS 提供原子性 |
| 一句话发布（写一次读多次） | **volatile** | 发布语义天然匹配 |
| 多变量联动（状态+数据成组） | **synchronized / lock** | 需要把一组变量的可见性绑在一起 |
| 复合检查-再执行（check-then-act） | **锁** | volatile 防不了竞态条件（TOCTOU） |
| 等待/通知 | **synchronized + wait/notify**（或 JUC） | volatile 无挂起能力 |

记忆锚点：**volatile 管"看得见"，原子类管"改得对"，锁管"整体不被拆开"**。三种手段都构建 happens-before 链（02 篇的母题），差别是链条的保护范围。

## 八、小结与下一篇预告

1. `volatile i++` 依然错：三步不连续，丢失更新——**可见性 ≠ 原子性**；
2. volatile 两条语义 = happens-before 的兑现：volatile 规则 + 传递性实现"发布打包"；
3. 内存屏障四种，volatile 写"前后夹击"、读"尾随双卫"；x86 上只有 StoreLoad 是真屏障（`lock` 前缀），"慢十倍"是谣言；
4. DCL 的病根是 `new` 的 ①③② 重排，volatile 堵死；能写 Holder/enum 就别手写 DCL；
5. 选型锚点：volatile 管看见、原子类管改对、锁管整体。

下一篇进入 J.U.C 的地基：**AQS（AbstractQueuedSynchronizer）**。第 03 篇埋的钩子兑现——AQS 就是 ObjectMonitor 思想的 Java 重写版，`state` + CLH 队列 + Condition 三件套，ReentrantLock、Semaphore、CountDownLatch 全是它的换皮。看完这篇再看 AQS，你会觉得每个概念都有对照物。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · **04 volatile 与内存屏障** · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
