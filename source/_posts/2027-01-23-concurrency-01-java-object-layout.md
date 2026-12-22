---
title: Java 并发 01：Java 对象布局——对象头里藏着什么
date: 2027-01-23 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - JVM
description: 用 JOL 实测对象在内存里的真实布局，讲清 Mark Word 各状态位的含义与 JDK 版本差异，说明它为什么是 synchronized 锁升级、CAS、伪共享的物理地基。
---

> 这是「Java 并发编程笔记」系列的第一篇。写并发的文章容易变成 API 手册，我想反过来：先弄清"对象在内存里到底长什么样"。synchronized 锁升级、volatile、CAS、伪共享——这一系列概念全部踩在同一块 8 字节的内存上：**Mark Word**。看懂对象头，后面的并发知识就从"背概念"变成"看内存"。本文以 **JDK 25** 为基线（输出均为实测），涉及老版本行为时标注版本差异。

---

## 一、一个 Java 对象，占多少内存

先做个实验。引入 JOL（Java Object Layout，OpenJDK 官方工具）：

```xml
<dependency>
    <groupId>org.openjdk.jol</groupId>
    <artifactId>jol-core</artifactId>
    <version>0.17</version>
</dependency>
```

```java
public class ObjectLayoutDemo {
    public static void main(String[] args) {
        System.out.println(ClassLayout.parseInstance(new Object()).toPrintable());
    }
}
```

JDK 25（默认开启指针压缩）下的输出：

```text
java.lang.Object object internals:
OFF  SZ   TYPE DESCRIPTION               VALUE
  0   8        (object header: Mark)     0x0000000000000001
  8   4        (object header: Class)    0x0000d6c8
 12   4        (object header)           0x00000000  ← 无字段
Instance size: 16 bytes
```

一个最简单的 `new Object()` 占 **16 字节**，没有任何业务字段，全部开销来自**对象头**。它在 64 位 JVM 里的结构是：

```text
┌─────────────────────────────────────────────┐
│ 对象头 Object Header (12B，压缩指针开启时)      │
│   ├─ Mark Word   8B  ← 本篇的主角              │
│   └─ Klass Pointer 4B（指向类元信息，压缩后4字节）│
├─────────────────────────────────────────────┤
│ 实例数据 Instance Data（各字段，按类型对齐重排）   │
├─────────────────────────────────────────────┤
│ 对齐填充 Padding（补齐到 8 字节整数倍）          │
└─────────────────────────────────────────────┘
```

三部分的分工一句话讲清：

| 部分 | 大小 | 作用 |
|---|---|---|
| **Mark Word** | 8B | 对象自身的运行时状态：hashcode、GC 年龄、锁状态 |
| **Klass Pointer** | 4B（压缩）/ 8B | 指向方法区中的类元信息，`obj.getClass()` 的依据 |
| **实例数据** | 不定 | 你写的字段，注意字段会**重排**（后面 §5） |
| **对齐填充** | 0~7B | 对象起始地址按 8 字节对齐，方便寻址 |

> 版本注记：JDK 15 引入 `-XX:-UseCompressedClassPointers` 相关实验特性后，压缩指针默认开启到 JDK 16；JDK 17+ 在堆超过约 32GB 或显式关闭 `-XX:-UseCompressedOops` 时，Klass Pointer 变 8 字节，对象头 16B。

### 题外话：为什么叫 Klass Pointer，不叫 Class Pointer

因为 HotSpot 是用 **C++** 写的，而 `class` 是 C++ 的关键字——名字被语言本身占了。于是实现者把 Java 世界里的"类"概念统一改拼为 **klass**，指向它的指针就叫 Klass Pointer。HotSpot 源码里满地的 `markOop`、`instanceKlass`、`objArrayOop` 都是同一命名的遗迹。

这个词背后藏着 HotSpot 最核心的设计——**oop-klass 双世界模型**：

| 世界 | C++ 类型 | 是什么 |
|---|---|---|
| Java 对象世界 | `oop`（Ordinary Object Pointer） | 堆里那个对象本身：Mark Word + 字段数据 |
| 元信息世界 | `klass`（如 `instanceKlass`） | 类元信息：方法表、字段偏移、字节码，只存一份 |

你的 `new Object()` 是一个 oop；它通过 Klass Pointer 指向唯一的 klass，从而知道"我是谁、我有哪些方法、字段在哪个偏移"。分离的理由很经济：**元信息一万万个对象共享一份**（所以指针压缩后只需 4 字节）；**GC 只搬 oop 不搬 klass**（klass 住在元空间，生命周期完全不同）。

顺带澄清一个常见混淆：`obj.getClass()` 返回的 `Class` 对象**不是** klass 本体——它是 klass 在 oop 世界里的"发言人"，每个类一个，也是堆对象。元信息本体住在元空间（JDK 8+；JDK 7 及以前在永久代，这就是"类元信息在哪"答案随版本变化的原因）。

## 二、Mark Word：一个字段，五种人生

Mark Word 是 64 位的，但它**不是固定结构**——同样的 8 字节，在不同状态下含义完全不同。这就是理解并发的前提：**同一个位置，多复用**。

JDK 25 下的状态表（偏向锁已移除，只剩锁标志位 2 bit + 1 bit）：

![Mark Word 的五种状态：无锁存 hashcode 与 GC 年龄，加锁后变成指针](/images/concurrency/fig1-markword-states.svg)

| 锁状态 | 锁标志位（最后2bit） | Mark Word 存什么 |
|---|---|---|
| **无锁（Normal）** | `01` | `unused:25 | identity_hashcode:31 | unused:1 | age:4 | biased_lock:0 | lock:2`（合计 64 bit） |
| **轻量级锁** | `00` | 指向**栈帧中 Lock Record** 的指针 |
| **重量级锁** | `10` | 指向 ObjectMonitor（C++ 对象，含等待队列）的指针 |
| **GC 标记** | `11` | 被 GC 用作标记位 |
| **偏向锁**（JDK 15 前默认，JDK 24 移除） | `01` + biased=1 | 线程 ID + epoch |

**为什么这么设计？** 因为 8 字节很宝贵，锁状态其实是"少量 bit 的差异"。JVM 的思路是：平常这块存 hashcode 和 GC 年龄；一旦加锁，hashcode 先被挪走（挪去哪，轻量级锁挪到 Lock Record，重量级锁挪到 ObjectMonitor），腾出来的位置存锁信息。

> ⚠️ 网上流传最广的错误：直接背 JDK 8 的五状态表（含偏向锁）放到现代 JDK 上。JDK 15 起偏向锁默认禁用（JEP 374），JDK 24 彻底移除（JEP 450）——因为维护收益已低于成本（现代应用大多直接用 `ReentrantLock` / CAS）。所以本文的"锁升级"主线在 JDK 25 上实际是：**无锁 → 轻量级锁 → 重量级锁** 两级跳。偏向锁我会讲"它为什么被移除"，但不作为主线。

### identity hashCode 藏在哪里

注意无锁状态下有个 `identity_hashcode`。它指**你没有重写 `hashCode()`** 时 Object 生成的那个哈希值——第一次调用 `hashCode()` 时才算，**算出后就写进 Mark Word，对象一辈子不变**。

这个细节后面会变成一个漂亮的推论：轻量级锁要求 Mark Word 能整体复制到栈上恢复，但一旦 hashcode 被写入，锁膨胀路径会变。JDK 8 时代它直接导致"算过 hashCode 的对象不能进偏向模式"；偏向锁移除后，这个坑也就没了——但理解这条线索，你就明白了"为什么 Mark Word 要这么抠门地复用"。

## 三、GC 年龄：Mark Word 里最容易被误解的 4 个 bit

无锁状态下的 `age:4`，就是对象年龄，最大 15（4 bit），这就是 `-XX:MaxTenuringThreshold` 默认 15 的**物理原因**——想设 16 也设不了，bit 不够。

但要分清两件事：**"字段在那里" 和 "谁在用它"**：

| 收集器 | 分代？ | age 位的作用 |
|---|---|---|
| G1 | **仍然分代**（Young/Old，只是 Region 不物理连续） | **继续用**。Young GC 时存活对象年龄 +1，达到阈值晋升 Old Region |
| ZGC（JDK 21 前） | 不分代 | age 位闲置 |
| 分代 ZGC（JDK 21+，JEP 439） | 分 Young/Old | **不逐岁计数**：年轻对象活过一次 GC 就直接晋升，age 位闲置 |

所以"G1/ZGC 没有 Eden/Old 之分"是个常见误解：G1 一直分代，取消的是**物理连续的代空间**；真正不分代的是 JDK 21 之前的 ZGC。age 位本身永远在 Mark Word 里占着位置，只是语义由收集器决定。

## 四、锁升级在内存里发生了什么

有了对象头的视角，锁升级不再是"概念"，而是"这块 8 字节被改写的过程"。看一段 JOL 实测：

```java
Object o = new Object();
System.out.println("before lock:");
System.out.println(ClassLayout.parseInstance(o).toPrintable());

synchronized (o) {
    System.out.println("holding lock:");
    System.out.println(ClassLayout.parseInstance(o).toPrintable());
}
```

JDK 25 输出对比（简化）：

```text
before lock:  0x0000000000000001   → lock=01, 无锁
holding lock: 0x0000000000000000   → lock=00, 轻量级锁（stacked 形态）：
                                     锁信息转入持有线程私有的 lock stack，
                                     Mark Word 只留"被持有"的标记
```

> JDK 17~23 的经典形态下，holding 的值是 `0x00007f8a4c0xxxxx` 这类**栈地址**——Mark Word 直接存指向当前线程栈上 Lock Record 的指针。"锁的归属权记在持有者的栈上"这个语义两版一致，差别只是记录的位置。

注意 holding 时 Mark Word 的值变了——**从"状态描述"变成了"锁被持有"的标记**。锁的信息被转移到当前线程栈帧里预分配的 `Lock Record`（JVM 进入同步块时悄悄在栈上建的），原 Mark Word 的内容复制进去保存，解锁时 CAS 比对还原。这就是"轻量级锁"的本质：**用一次 CAS 把锁状态搬到栈上**，假设没有竞争，连操作系统内核都不用惊动。

一旦真的发生竞争（第二个线程来抢），锁膨胀为重量级锁：Mark Word 变成指向堆外 C++ 对象 **ObjectMonitor** 的指针，`lock=10`。这里才有等待队列（`_EntryList`）、挂起线程（park/unpark）、系统调用——这也是"重量级"三个字的物理含义：**从用户态的指针改写，变成可能涉及内核态的线程调度**。

锁标志位的变化轨迹：

```text
无锁(01) ──CAS──> 轻量级锁(00) ──竞争膨胀──> 重量级锁(10)
   (JDK8: 偏向锁(01,biased=1) ──竞争──> 轻量级(00) ──> 重量级(10))
```

## 五、实例数据：字段会被重排

对象布局不只关乎对象头。JVM 会**重排字段**以减少空间浪费，你在源码里写的声明顺序**根本不决定内存顺序**。实测验证：

```java
class FieldOrder {
    long a;
    boolean b;
    long c;
    boolean d;
}
// ClassLayout.parseInstance(new FieldOrder()).toPrintable()
```

JDK 25 实测输出：

```text
OFF  SZ  TYPE                     DESCRIPTION
  0   8  (object header: mark)
  8   4  (object header: class)
 12   1  boolean FieldOrder.b      ← 两个 boolean 被挪到了最前面
 13   1  boolean FieldOrder.d
 14   2  (alignment/padding gap)   ← 2 字节的洞
 16   8  long    FieldOrder.a      ← long 必须落在 8 的倍数偏移
 24   8  long    FieldOrder.c
Instance size: 32 bytes
Space losses: 2 bytes internal
```

解读这笔账：

- 头 12B + 字段 18B = 30B → 补齐到 8 的倍数，**32B 是理论下限**；
- JVM 自动做了**重排**（小类型前置填缝、long 组后置）和**对齐**（long 落 8 倍数偏移），只留了 2 字节的洞，接近最优；
- **你手动调整声明顺序改变不了什么**——重排规则（同类型聚拢、大致大类型在前）是 JVM 的职权，除非用 `@sun.misc.Contended` 显式干预。

所以"把同类型字段放一起"并不是让你手写优化，而是**理解 JVM 已经替你做了**。真正需要人出手的是另一件事：**缓存行对齐**。两个被不同线程高频写的变量如果碰巧落在同一条 64B 缓存行里（哪怕逻辑上毫无关系），每次写都会互相 invalidate 对方的缓存——这就是**伪共享（false sharing）**。`@Contended` 和 `LongAdder` 的 Cell 填充正是靠**人为填充字段**把热变量隔到不同缓存行。第 07 篇讲 `ConcurrentHashMap` 计数和 `LongAdder` 时会回来用它。

## 六、小结与下一篇预告

这一篇建立的地基：

1. 对象 = **对象头（Mark Word + Klass Pointer）+ 实例数据 + 对齐填充**；
2. **Mark Word 是多态复用的 8 字节**：无锁时存 hashcode + GC 年龄，加锁时变成栈指针或 Monitor 指针；
3. **锁升级 = Mark Word 被改写的过程**，轻量级锁在用户态完成，重量级锁才涉及内核；
4. age 位永远占着位置，但只有分代收集器使用它——G1 逐岁晋升，分代 ZGC 活过一次就走；
5. 字段会重排，缓存行对齐是并发容器性能优化的物理基础。

下一篇我们回答：**为什么一个 `while (flag)` 死循环永远退不出来？**——两个线程都能"看到" `flag`，为什么一个改了另一个却看不见？这就进入 JMM（Java 内存模型）的世界：可见性、重排序与 happens-before。

> 系列目录：**01 对象布局** · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · [03 synchronized 与锁升级](/2027/02/06/concurrency-03-synchronized-lock-inflation/) · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
