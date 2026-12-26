---
title: Java 并发 07：ConcurrentHashMap 与原子类——无锁化的两条路线
date: 2027-03-03 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - ConcurrentHashMap
  - LongAdder
description: 走读 ConcurrentHashMap 的 CAS+synchronized 锁桶设计（为什么 JDK 8 抛弃分段锁）、get 为什么不加锁、多线程扩容如何不停顿；再看原子类的 CAS 路线与 LongAdder 的 Cell 分桶——兑现第 01 篇埋下的伪共享伏笔。
---

> 这是「Java 并发编程笔记」系列的第七篇。前六篇的机制（JMM、锁、AQS）在这篇落地为两个最常用的并发组件：`ConcurrentHashMap` 和原子类。它们代表无锁化的两条路线——**CHM 用"更细粒度的锁"降低冲突概率，原子类用"CAS 自旋"消灭锁本身**；而 `LongAdder` 的 Cell 分桶则兑现第 01 篇埋的伪共享伏笔（缓存行隔离）。基线 JDK 17+。

---

## 一、全景：无锁化的两条路线

先建立地图。多线程访问共享容器，竞争的根源是"**大家写同一个位置**"。两条路线的思路截然不同：

```text
路线 A（锁的路线）：缩小锁的范围
   Hashtable 全表一把锁 → CHM 锁一个桶 → 理论极限：锁一个节点
   竞争概率 ∝ 1/桶数量

路线 B（无锁的路线）：CAS + 自旋重试
   AtomicInteger：失败就重来
   LongAdder：再加一层"分桶"——多个 Cell 分摊写热点
```

两条路线在 JDK 8 的 CHM 里**同框**：`put` 无冲突时用 CAS（路线 B），有冲突时锁桶头（路线 A）。理解这个框架，源码就不是散装的。

## 二、JDK 8 的 CHM：为什么抛弃分段锁

### 1. 结构：数组 + 链表/红黑树，锁的粒度是"桶"

```java
transient volatile Node<K,V>[] table;   // 桶数组，volatile 保证扩容可见
static class Node<K,V> {
    final int hash;
    final K key;
    volatile V val;                     // 值用 volatile：get 无锁可见
    volatile Node<K,V> next;
}
```

JDK 7 的分段锁（Segment，默认 16 段）把并发度上限写死在 16；JDK 8 改成**锁单个桶的头节点**——并发度 = 桶数量（默认 16384 个槽位），冲突概率大幅下降。为什么敢这么改？因为第 04 篇的结论：**JDK 15+ 无竞争 synchronized（CAS 级成本）比 ReentrantLock 更便宜**——锁一个桶头节点用 `synchronized` 而不是 Segment 里的 ReentrantLock，少一个锁对象的构造开销，还省 AQS 队列的内存。

### 2. put 流程：CAS → 锁桶 → 帮忙扩容

```java
final V putVal(K key, V value, boolean onlyIfAbsent) {
    for (Node<K,V>[] tab = table;;) {               // 自旋重试
        if (tab == null) initTable();               // 懒初始化
        else if (该桶为空)
            casTabAt(tab, i, null, new Node(...));  // ① 空桶：CAS 直接放，无锁
        else if (该桶 hash == MOVED)
            helpTransfer(tab, f);                   // ② 撞上扩容：帮着一起搬
        else {
            synchronized (f) {                      // ③ 非空桶：锁桶头节点
                // 遍历链表/树，key 存在则更新，不存在则尾插
            }
        }
    }
}
```

三个设计点：

- **⓪ 懒初始化：构造时不分配 table**。`new ConcurrentHashMap<>(64)` 只把换算后的容量（`tableSizeFor(96) = 128`）存进 sizeCtl，真正的数组到第一次 put 才由 `initTable()` 创建——并发下靠 `CAS sizeCtl → -1` 抢初始化权（抢到的建表并把 sizeCtl 设为阈值 `n×0.75`，抢不到的看到负数就 `Thread.yield()` 让路）。懒的理由：Map 使用频率极高，"new 了不用"太常见，16384 槽的引用数组 ≈ 128KB，每次构造都分配太浪费——同样的"按需分配"模式还出现在 HashMap（首 put 建表）、线程池 Worker、ZGC Page。
- **① 空桶 CAS**：绝大多数桶是空的（散列均匀时），所以绝大多数 put 走无锁 CAS——这是"锁桶"策略成立的前提；
- **② 撞上扩容标记**：正在扩容的桶头被替换为 ForwardingNode（hash=MOVED），写入者发现后**不阻塞等待，而是转身帮着搬数据**——多线程扩容不停写的秘诀之一；
- **③ 锁桶头 `synchronized(f)`**：锁的是"第一个节点"而非整段链表，锁粒度到桶；不同桶的写完全并行。

### 3. get 为什么完全无锁

`get` 全程不加锁：`val` 和 `next` 都是 volatile，读到的链表结构要么是修改前的、要么是修改后的（不变式：链表只会**头插新节点/替换值**，不会让已可见的引用悬空）。配合 `table` 的 volatile，扩容期间读也安全（MOVED 节点会引导读转到新表）。**"写加锁、读纯 volatile"是并发容器的标准范式**——比读写锁便宜得多，因为读根本不打架。

### 4. sizeCtl：一个字段管五种状态

CHM 把"初始化状态、扩容阈值、扩容线程数"全部塞进一个 volatile int——`sizeCtl`。它是读源码的第一道坎，各取值含义：

| sizeCtl 取值 | 含义 |
|---|---|
| `-1` | **table 正在初始化**（其他线程看到 -1 会 `Thread.yield()` 让路，防止重复建表） |
| `0` | 默认值，表示"还没初始化，用默认容量 16" |
| `> 0`（未初始化） | 记录**下次初始化的容量**（构造时传入的 initialTableSize，会被 tableSizeFor 向上取成 2 的幂） |
| `> 0`（已初始化） | **扩容阈值** = 当前容量 × 0.75（和 HashMap 的 threshold 语义一致） |
| `< -1` | **正在扩容**：高 16 位是**扩容戳**（标识这是哪一轮扩容），低 16 位 = **参与扩容的线程数 + 1**。两个线程帮扩，值就是 -(戳<<16) - 2 |

```java
private transient volatile int sizeCtl;
// 为什么一个字段能被多线程安全地读写/加减？
// —— 所有修改都走 CAS（Unsafe.objectFieldOffset），本质和 AtomicInteger 的 state 是同款思路
```

**扩容戳（resizeStamp）**解决"别把两轮不同容量的扩容混在一起"的问题：戳由当前容量 n 算出（`Integer.numberOfLeadingZeros(n) | 1 << 15`），帮扩线程会校验自己记的戳和 sizeCtl 里的一致——容量不匹配（说明扩容已经升级/结束）就不再参与。

### 5. 扩容全流程：transfer 的"分片搬家"

触发时机：`put` 后 `addCount` 发现元素数超过 sizeCtl 阈值 → 发起 `transfer(newTable)`（容量 2 倍）。全过程没有一把全局锁：

**第 1 步：建新表，写扩容标记**

```text
① CAS 尝试把 sizeCtl 改为负数（第一个到达的线程成功，成为"发起者"）
   sizeCtl = (resizeStamp(n) << 16) + 2      // 扩容戳 + 线程数1（+2 的 1 是偏移）
② 发起者创建 2 倍大的 nextTable，设 transferIndex = 旧表长度 n
③ 旧表所有桶头开始被替换为 ForwardingNode（hash = MOVED），作为"已搬走"的路标
```

**第 2 步：分片认领——每个线程领一段，从高位往低位搬**

```java
// stride = 每次认领的桶数，至少 16（MIN_TRANSFER_STRIDE）
while (transferIndex > 0) {
    // CAS 递减 transferIndex，认领 [bound, i] 这个区间（靠后的一段）
    // 逐桶搬迁……
}
```

按"从高位往低位"分配是刻意的：**新写入集中在低位的概率更高**，让高位的旧数据先搬走，减少和新写入的碰撞。

**第 3 步：逐桶搬迁——锁桶 + 拆两半**

```java
synchronized (f) {                     // 还是锁桶头（和 put 一把锁，互斥）
    // 按 hash & n 是否为 0，把链表拆成 low 和 high 两条
    //   hash & n == 0 → 留在新表原位置 i（低位）
    //   hash & n != 0 → 去新表位置 i + n（高位）
    // 拆分时保持相对顺序（JDK 8 用尾插保序，避免 JDK 7 HashMap 头插逆序成环的老问题）
    // 原桶位置放 ForwardingNode（hash = MOVED）
}
```

`hash & n` 就是"扩容后多出来的那个 bit"：容量翻倍后，这个 bit 决定节点落在原位置还是 +n 的位置——和 HashMap 扩容同一个数学，只是 CHM 在锁内做完并允许别人旁观（读走 ForwardingNode 路由到新表）。

**第 4 步：收尾与"帮忙"机制**

```text
put 线程碰到 MOVED 桶 → helpTransfer：校验扩容戳 → 认领分片 → 一起搬（这就是"帮扩容"）
get 线程碰到 MOVED 桶 → ForwardingNode.find：直接去 nextTable 查 → 读写都不阻塞
每个线程搬完自己分片 → CAS 把 sizeCtl 低 16 位减 1（退出名额）
最后一个退出的线程：再检查一遍有没有漏搬的桶 → 换表（table = nextTable）
                      → sizeCtl 设为新容量的 0.75 阈值
```

**一句话总结扩容设计**：发起者写"招牌"（负数 sizeCtl + ForwardingNode 路标），工人靠 CAS 自由认领分片，逐桶加锁搬迁并拆两半，读走路标到新表——**全程无全局锁，写写之间只在桶级互斥**。

### 高频追问：四个最容易被问错的细节

**Q1：sizeCtl 低 16 位的"线程数 + 1"有什么用？** —— 它是多线程扩容的**完成判定 + 准入控制**：每个线程搬完自己的分片就 CAS 把低 16 位减 1，减到等于"戳<<16"（低 16 位归零，即只剩最后一人）时，由**最后一个退出的线程**负责收尾（补漏检查、换表、设新阈值）；新线程帮扩容前也要 CAS 把计数 +1 才能"进门"。`+1` 偏移让"全员退出"有唯一哨兵值，不和 0 歧义。和线程池 `ctl`（高 3 位状态 + 低 29 位线程数）是同一个"一个 int 掰两半"的打包模式。

**Q2：碰到 MOVED 桶，是协助搬"当前这个桶"吗？** —— 不是。MOVED 路标在该桶**搬完之后**才放置，含义是"此处已搬完"，回手协助它无事可做。`helpTransfer` 实际做的是：校验扩容戳 → 计数 +1 → 从 `transferIndex` 认领**一段新分片**（和你在哪个桶碰到 MOVED 毫无关系）→ 搬完自己分片 → 回到 putVal 自旋重试自己的 put。语义是"碰到扩容的临时分工：先帮忙搬一批，搬完回来写"。

**Q3：桶正在搬迁中（还没放 MOVED），有线程 put 进来怎么办？** —— 两种到达顺序，靠**桶级 synchronized 串行化**，都不会丢节点：

- **put 抢先完成了插入**（时序巧合，无优先权）：put 拿到桶锁 → 插入节点 E → 放锁，任务结束；搬迁线程**随后**才拿到锁，读到的链表已包含 E → 把 E 连同其他节点一起搬进新表——**搬走 E 的是搬迁线程**，put 只负责插入。写入不丢；
- **搬迁先拿到锁**：put 阻塞在桶锁上（最坏等一个桶的搬迁时长），醒来后 sync 块内的双检查（`tabAt(i) == f`）发现头节点已变成 MOVED → 退出重读 → helpTransfer 帮扩容 → 最终在新表重试成功。

一句话：搬迁与写入在同一桶内互斥（保正确），跨桶完全并行（保吞吐）。

**Q4：分片是一个线程"同时"搬好几个桶吗？** —— 不是同时，是**串行批量**：一次认领一段（≥16 个桶，MIN_TRANSFER_STRIDE），把这段逐桶搬完再退出。批量认领的目的是减少 CAS 抢号的次数（16 桶一次认领，而不是每桶一次）。

![ConcurrentHashMap 并发扩容：T1/T2 从高位分片认领，桶内拆两半入新表，已搬桶放 MOVED 路标](/images/concurrency/fig7-chm-transfer.svg)

**与 HashMap 扩容的两个关键差异**（面试高频对比）：

| | HashMap | ConcurrentHashMap |
|---|---|---|
| 并发 | 单线程（多线程下扩容是著名事故源） | 多线程分片并发搬 |
| 阻塞 | 无（本来就没锁） | 读不阻塞（MOVED 路由），写短暂阻塞于桶级 |
| 触发 | `size > threshold` 且 table 非空 | `元素数 > sizeCtl`（元素数由 baseCount+Cells 弱一致统计） |

## 三、size 的麻烦：计数也是个并发问题

`size()` 不能简单 `return count`——多线程并发写时，单一计数器是热点。CHM 的方案是**分段计数**：

```java
@Contended static final class CounterCell {   // ★ 第 01 篇的注解出现了
    volatile long value;
}
private transient volatile CounterCell[] counterCells;
// size = baseCount + Σ counterCells[i].value
```

写操作优先 CAS 累加 `baseCount`；CAS 失败（说明有热点）就初始化/扩容 `CounterCell[]`，随机挑一个 Cell 累加——**把一个计数热点摊到多个缓存行上**。`@Contended`（JVM 会为标注类的前后填充 128 字节）保证每个 Cell 独占缓存行，杜绝伪共享——第 01 篇 §五 埋的伏笔在这里兑现：**Cell 填充不是玄学，是"不同线程高频写的变量隔离到不同缓存行"的物理隔离**。`size()` 是弱一致的估计值（遍历时刻的近似和），这也是无锁容器的通用代价：**强一致统计要么加锁，要么接受估计值**。

## 四、原子类：CAS 自旋路线

### 1. AtomicInteger：volatile + CAS

```java
public final int incrementAndGet() {
    int prev, next;
    do {
        prev = get();                     // volatile 读
        next = prev + 1;
    } while (!compareAndSet(prev, next)); // CAS 失败 → 重读 → 重试
    return next;
}
```

这就是第 04 篇"i++ 三姿势"里姿势 B 的内部：**volatile 保证看见，CAS 保证原子**——读-改-写被包成"旧值对不上就重试"的循环。注意两个边界：

- **高竞争下自旋浪费**：失败率随线程数上升，重试的 CPU 空转是纯浪费——LongAdder 的出场理由；
- **ABA 问题**：值从 A→B→A，CAS 察觉不到中间变化。`AtomicStampedReference` 用版本号（stamp）解决；普通计数/累加场景"值相同就是等价"没有 ABA 风险——别过度防御（详见下节展开）。

### 2. LongAdder：Cell 分桶的"最终升级版"

```java
public void add(long x) {
    Cell[] cs; long b, v; int m; Cell c;
    if (cs == null || (m = cs.length - 1) >= 0) { ... }
    else if (casBase(b = base, b + x))      // ① 无冲突：base 上 CAS
        return;
    else if (这个线程的 hash 能命中已存在的 Cell)
        casCell(c, v, v + x);               // ② Cell 上 CAS
    else
        longAccumulate(x, ...);             // ③ 建 Cell/扩 Cell 数组/自旋
}
public long sum() {                          // 读时才汇总——弱一致
    long sum = base;
    Cell[] cs = cells;
    if (cs != null) for (Cell c : cs) if (c != null) sum += c.value;
    return sum;
}
```

和 CHM 的计数器**一模一样的思想**（CHM 的 CounterCell 就是从 LongAdder 学的）：无冲突走 base、有热点分 Cell、读时汇总。选型照搬第 04 篇的结论：**统计高频写用 LongAdder，需要精确值参与控制流用 AtomicLong**（`sum()` 只是估计值）。

### 3. 原子引用与"原子复合操作"的边界

`AtomicReference` 解决的是"引用替换"的原子性，`AtomicReferenceFieldUpdater`/`VarHandle` 则让普通字段获得 CAS 能力（省掉包装对象）。但要记住第 04 篇的边界：**CAS 只原子化"单变量单次比较-交换"**——`if (map.get(k) == null) map.put(k, v)` 这种复合操作，原子类帮不了，得用 `putIfAbsent`（CHM 内部锁好了）或外部锁。**原子类是"单变量 CAS"的工具，不是"事务"的工具**。

## 五、展开：ABA 问题——CAS 的盲区

### 1. 本质：CAS 比较的是值，但正确性依赖的是历史

CAS 的判断逻辑只有一句：`当前值 == 期望值A → 替换`。它**只看"现在的值是不是 A"**，不管这个值经历过什么。时间线上，值可能 A → B → **A**——CAS 检查时看到 A，以为"没人动过"，实际上期间发生过两次修改。**"看起来没变"和"真的没变"是两回事。**

### 2. 经典事故场景：无锁栈的节点复用

ABA 最常见的翻车现场是**引用类型 + 内存复用**。用一个无锁栈演示：

```java
// 无锁栈：CAS top 指针
线程1 想 pop 节点 X：
  读到 top = X（期望值）
  准备执行 CAS(top, X, X.next)     // 计划把栈顶换成 X 的下一个节点

此刻线程2 抢先做了三步：
  ① pop X                          // 栈顶变成 X.next
  ② pop 掉 X.next                  // 两个节点都离开栈
  ③ push 回 X                      // 又把 X 放回栈顶！
     → 现在 top == X，和线程1 读到的一样

线程1 继续执行：
  CAS(top, X, X.next) 成功！       // 值确实是 X，CAS 认为"没变过"
```

但**世界已经变了**：`X.next` 指向的节点早就不在栈里了（被线程2 pop 掉），线程1 把一个"幽灵节点"当成栈顶——**栈结构直接损坏**。CAS 每一步都"成功"，结果却是错的。

关键在于：栈顶的**值**（X 这个地址）回到了旧值，但它背后的**语义状态**完全不同。对基本类型（计数 5→3→5）ABA 通常无害——计数就是计数，5 就是 5；对**引用类型**，同一个地址背后可能已经是完全不同的对象/结构，ABA 就是灾难。

### 3. 解法：版本号——把历史编码进比较

```java
// AtomicStampedReference：值 + 版本戳（stamp）作为整体参与 CAS
AtomicStampedReference<Integer> ref =
        new AtomicStampedReference<>(100, 0);   // 初始值 100，版本 0

int stamp = ref.getStamp();                      // 记下当前版本
Integer oldVal = ref.getReference();

// 其他线程可以随意改值再改回来——但每次改动 stamp 都会 +1

ref.compareAndSet(oldVal, 200, stamp, stamp + 1);
//              ↑ 期望值    ↑ 新值  ↑ 期望版本 ↑ 新版本
//                                ★ 版本对不上 → CAS 失败
//                                  A → B → A 被识破（stamp 已不是旧值）
```

原理：把"比较"从单变量升级为**值 + 版本的对**——中间被改过哪怕一次，stamp 就变了。JDK 内部的无锁数据结构（如 `ConcurrentLinkedQueue`）也用类似思路（标记引用/变更计数）自我防护。

### 4. 什么时候需要管 ABA

| 场景 | 要不要防 ABA |
|---|---|
| `AtomicInteger/LongAdder` 计数累加 | ❌ 不用——值单调递增，回不到旧值；"值相等"即"语义相等" |
| **引用型 CAS**（节点、指针、缓存条目） | ✅ 必须——地址复用是常态，同一地址背后对象可能已天差地别 |
| 值可逆的基本类型（状态位 0→1→0） | ⚠️ 看语义——如果"经历过 1"有副作用（如触发过清理），也要加版本戳 |

一句话：**ABA 的本质是"CAS 比较的是值，正确性依赖的是历史"——只要"值相同"推不出"状态相同"（引用复用、状态可逆），就必须引入版本号。**

## 六、选型速查

| 需求 | 选择 | 一句话理由 |
|---|---|---|
| 并发读多写少的 key-value | `ConcurrentHashMap` | 锁桶 + volatile 读，读写几乎不打架 |
| 需要遍历时的弱一致性快照 | CHM 的迭代器 | 迭代时允许并发修改（不抛 ConcurrentModificationException） |
| 键全表统计 | CHM + LongAdder 语义 | 分段计数 |
| 单变量高频累加 | `LongAdder` | Cell 分摊热点 |
| 单变量 CAS 且读要精确 | `AtomicInteger/Long` | 保留精确值 |
| 引用的原子替换 | `AtomicReference` (+版本号防 ABA) | stamp 解决 ABA |
| 子集合需要"写时复制"（读极多、写极少，如监听器列表） | `CopyOnWriteArrayList` | 写时整份复制，读无锁——写多的场景千万别用 |

## 七、小结与下一篇预告

1. 无锁化两条路线：**缩锁范围**（CHM 锁桶）与 **CAS 自旋**（原子类），JDK 8 的 CHM 两条同框；
2. CHM put：空桶 CAS、非空锁桶头、撞上扩容帮着搬；get 全程无锁（volatile val/next）；
3. 多线程扩容分片搬家 + ForwardingNode 引流——读写不停顿；
4. CHM 的 CounterCell 与 LongAdder 的 Cell 同思想：分桶摊热点 + `@Contended` 缓存行隔离（第 01 篇伏笔兑现）；
5. 原子类的边界：单变量 CAS，ABA 用版本号防，复合操作还得锁或专用 API。

下一篇**收官：虚拟线程（JEP 444，JDK 21 正式）**。它回答这一路埋下的最大伏笔——挂起线程必须进内核、每条线程 1MB 栈，"百万并发连接"怎么办？虚拟线程把"挂起"变成用户态操作、栈搬进堆里；同时第 03 篇的 synchronized 会在这里遇到一个新坑（pin 问题）——系列最后一块拼图。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · **07 ConcurrentHashMap 与原子类** · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
