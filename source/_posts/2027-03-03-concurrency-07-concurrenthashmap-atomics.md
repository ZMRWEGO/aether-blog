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

- **① 空桶 CAS**：绝大多数桶是空的（散列均匀时），所以绝大多数 put 走无锁 CAS——这是"锁桶"策略成立的前提；
- **② 撞上扩容标记**：正在扩容的桶头被替换为 ForwardingNode（hash=MOVED），写入者发现后**不阻塞等待，而是转身帮着搬数据**——多线程扩容不停写的秘诀之一；
- **③ 锁桶头 `synchronized(f)`**：锁的是"第一个节点"而非整段链表，锁粒度到桶；不同桶的写完全并行。

### 3. get 为什么完全无锁

`get` 全程不加锁：`val` 和 `next` 都是 volatile，读到的链表结构要么是修改前的、要么是修改后的（不变式：链表只会**头插新节点/替换值**，不会让已可见的引用悬空）。配合 `table` 的 volatile，扩容期间读也安全（MOVED 节点会引导读转到新表）。**"写加锁、读纯 volatile"是并发容器的标准范式**——比读写锁便宜得多，因为读根本不打架。

### 4. 多线程扩容：transfer 的"分片搬家"

扩容（2 倍）时 CHM 不 STW 也不单线程搬：每个参与线程通过 CAS 认领一段桶区间（`transferIndex` 递减分配），各自搬各自的一段；搬完的旧桶放 ForwardingNode 引流。**put/get 遇到 ForwardingNode 就"帮着搬"或"去新表读"**——扩容期间读写不停顿。这是它比 Hashtable（一把全表锁，扩容时全部阻塞）质的飞跃。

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
- **ABA 问题**：值从 A→B→A，CAS 察觉不到中间变化。`AtomicStampedReference` 用版本号（stamp）解决；普通计数/累加场景"值相同就是等价"没有 ABA 风险——别过度防御。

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

## 五、选型速查

| 需求 | 选择 | 一句话理由 |
|---|---|---|
| 并发读多写少的 key-value | `ConcurrentHashMap` | 锁桶 + volatile 读，读写几乎不打架 |
| 需要遍历时的弱一致性快照 | CHM 的迭代器 | 迭代时允许并发修改（不抛 ConcurrentModificationException） |
| 键全表统计 | CHM + LongAdder 语义 | 分段计数 |
| 单变量高频累加 | `LongAdder` | Cell 分摊热点 |
| 单变量 CAS 且读要精确 | `AtomicInteger/Long` | 保留精确值 |
| 引用的原子替换 | `AtomicReference` (+版本号防 ABA) | stamp 解决 ABA |
| 子集合需要"写时复制"（读极多、写极少，如监听器列表） | `CopyOnWriteArrayList` | 写时整份复制，读无锁——写多的场景千万别用 |

## 六、小结与下一篇预告

1. 无锁化两条路线：**缩锁范围**（CHM 锁桶）与 **CAS 自旋**（原子类），JDK 8 的 CHM 两条同框；
2. CHM put：空桶 CAS、非空锁桶头、撞上扩容帮着搬；get 全程无锁（volatile val/next）；
3. 多线程扩容分片搬家 + ForwardingNode 引流——读写不停顿；
4. CHM 的 CounterCell 与 LongAdder 的 Cell 同思想：分桶摊热点 + `@Contended` 缓存行隔离（第 01 篇伏笔兑现）；
5. 原子类的边界：单变量 CAS，ABA 用版本号防，复合操作还得锁或专用 API。

下一篇**收官：虚拟线程（JEP 444，JDK 21 正式）**。它回答这一路埋下的最大伏笔——挂起线程必须进内核、每条线程 1MB 栈，"百万并发连接"怎么办？虚拟线程把"挂起"变成用户态操作、栈搬进堆里；同时第 03 篇的 synchronized 会在这里遇到一个新坑（pin 问题）——系列最后一块拼图。

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · **07 ConcurrentHashMap 与原子类** · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
