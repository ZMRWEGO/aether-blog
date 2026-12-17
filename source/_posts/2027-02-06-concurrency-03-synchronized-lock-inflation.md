---
title: Java 并发 03：synchronized 与锁升级——Mark Word 的状态机
date: 2027-02-06 09:00:00
series: Java 并发编程笔记
categories:
  - 技术
tags:
  - Java
  - 并发编程
  - synchronized
description: 先回答"synchronized 还值得学吗"，再用 JOL 实测拆解锁升级全过程：无锁→轻量级锁→重量级锁的 Mark Word 状态机、ObjectMonitor 的等待队列、偏向锁为什么被移除，最后给 synchronized 与 ReentrantLock 的选型标准。
---

> 这是「Java 并发编程笔记」系列的第三篇。业务代码里 `synchronized` 确实写得少了，但它没有过时——JDK 自身重度依赖它，无竞争场景下它反而比 ReentrantLock 更快，而它的底层机制（Mark Word 状态机）是理解一切 Java 锁的地基。这一篇我们从上一篇留下的钩子出发：**Mark Word 那 8 字节加锁时到底发生了什么**。基线 JDK 17（偏向锁已移除，JEP 374/450）。

---

## 一、还要学 synchronized 吗：三个事实

先正面回答这个当代疑问。

**① JDK 内部在重度依赖它。** `ConcurrentHashMap` 的桶级锁（第 07 篇会看源码）、`Collections.synchronizedXxx` 包装器、类初始化（静态块）的加锁，全是 `synchronized`。JDK 的新代码也在继续选它，而不是换成自己家的 ReentrantLock——因为：

**② 无竞争时它是最便宜的锁。** `synchronized` 无竞争走用户态 CAS（下文详述），不创建锁对象、不涉及内核；而 `ReentrantLock` 无论有没有竞争，都要先 `new` 一个 AQS 实例、维护 CLH 队列的头尾指针。JDK 16+ 的基准中，无竞争 `synchronized` 快于 `ReentrantLock`；有竞争时两者差距也已很小（都做了自适应优化），不再是 JDK 5 时代那种数量级差距。

**③ 它不可替代的安全性：不会忘记解锁。** `synchronized` 由 JVM 管理进出，异常路径自动释放；`ReentrantLock` 忘了在 `finally` 里 `unlock()` 就是死锁事故。**除非你需要高级能力，否则默认 `synchronized` 是更不容易出错的选择。**

所以结论不是"淘汰了"，而是**收窄了**：简单互斥用它，需要 tryLock / 公平锁 / 多 Condition / 可中断加锁时才升级到 ReentrantLock。选型标准放在 §7。

## 二、现场：加锁前后，Mark Word 变了

上一篇 §2 我们卖了个关子。现在用 JOL 把它兑现——观察同一个对象加锁前后的对象头：

```java
Object o = new Object();

System.out.println("=== before ===");
System.out.println(ClassLayout.parseInstance(o).toPrintable());

synchronized (o) {
    System.out.println("=== holding ===");
    System.out.println(ClassLayout.parseInstance(o).toPrintable());
}
```

JDK 17 输出（简化，只看 Mark Word 那一行）：

```text
=== before ===
 0 8  (object header: Mark)  0x0000000000000001

=== holding ===
 0 8  (object header: Mark)  0x00007f8a4c0b2e9a
```

变化一目了然：

- **无锁时**：Mark Word 是 `0x0000000000000001`——低 8 位是 `00000001`，即状态位 `lock=01`（无锁），其余位全是 0（没有 hashCode，没有 GC 年龄，对象还很年轻）。
- **持锁时**：变成 `0x00007f8a4c0b2e9a`——低位 `00`（lock=00，轻量级锁），**其余 62 位是一个地址：当前线程栈上 Lock Record 的指针**。

同一块 8 字节，从"状态描述"变成了"一个指针"。这就是锁的全部秘密所在——**Mark Word 是一个 8 字节的状态机**。

## 三、状态机全景：五种状态

把上一篇的图正式摆上来。JDK 17 基线下，Mark Word 有四种现行状态和一种历史状态：

![Mark Word 的五种状态：无锁存 hashcode 与 GC 年龄，加锁后变成指针](/images/concurrency/fig1-markword-states.svg)

读这张图的钥匙是**低位的 2 个 bit**（`lock` 标志位）：

| 状态 | lock 位 | Mark Word 存什么 | 一句话概括 |
|---|---|---|---|
| 无锁 | `01` | hashcode + GC 年龄 | 谁都没碰它 |
| 轻量级锁 | `00` | 栈上 Lock Record 的指针 | 用一次 CAS 把锁"记在"当前线程栈上 |
| 重量级锁 | `10` | ObjectMonitor 指针 | 排队、挂起、内核态 |
| GC 标记 | `11` | 收集器临时占用 | 标记完恢复 |
| 偏向锁（历史） | `01`+biased | 线程 ID + epoch | 只等一个线程，已死 |

**为什么要设计成"复用"而不是单独特一块锁内存？** 对象头是每个对象都要付的固定开销。如果每个对象都自带锁结构，哪怕从未加锁，几十亿个对象每个多 16 字节，堆直接爆炸。所以 JVM 的思路是：**平时这块内存干别的，加锁时借来用**——借出去前，原住民（hashcode）得先搬家。这也是理解偏向锁废弃史的关键伏笔。

## 四、轻量级锁：一次 CAS 的进与出

无竞争路径的完整过程：

**加锁：**

1. JVM 在当前线程栈帧里悄悄压入一个 **Lock Record**（普通栈内存，就是两个字的槽位）；
2. 把 Lock Record 里预留的 `Displaced Mark Word` 槽填上对象 Mark Word 的**原始值**（`0x0000000000000001`）；
3. 用 CAS 把对象的 Mark Word 改成"指向 Lock Record 的指针"（低位变 `00`）；
4. CAS 成功 → 持锁。失败 → 说明有人竞争，进入膨胀流程（§5）。

**解锁：**

1. CAS 把 Mark Word 从"Lock Record 指针"换回 Displaced Mark Word 保存的原值；
2. 弹出 Lock Record。

注意整个过程**没有系统调用、没有内核参与、没有等待队列**——就是两次用户态的原子比较交换。这就是"轻量级"三个字的物理含义，也是无竞争场景 `synchronized` 便宜的原因。

**hashcode 的插曲**（呼应上一篇）：轻量级锁要求 Mark Word 能整体复制进 Lock Record 并原样还原。如果对象在无锁期已经被算过 identity hashCode（写进了 Mark Word），没问题——hashcode 跟着一起搬进 Lock Record，解锁时一起搬回来。真正出问题的是历史偏向锁：它没有地方安放 hashcode，所以 JDK 8 时代"算过 hashCode 的对象无法进入偏向模式"，膨胀路径也会被改写。偏向锁死后这个坑消失了，但这条"Mark Word 空间不够用"的线索值得记住。

## 五、膨胀：竞争出现之后

整条升级路径先看两个线程的真实场景——阶段①线程 A 独享锁，阶段②线程 B 来抢触发膨胀：

![锁升级线程视角：线程 A 经 CAS 持有轻量级锁，线程 B 抢锁失败触发膨胀，A、B 都挂在 ObjectMonitor 上](/images/concurrency/fig3-lock-upgrade-threads.svg)

整体路径速览（偏向锁旁路与不可逆性见 §6 和本节末尾）：

![锁升级路径：无锁 CAS 成功进轻量级锁，CAS 失败膨胀为重量级锁，运行期不可逆](/images/concurrency/fig2-lock-upgrade.svg)

第二个线程也来 CAS 同一把锁，轻量级锁的假设（无竞争）破产。此时发生**锁膨胀（inflation）**：

1. JVM 为这个对象**首次**创建一个 **ObjectMonitor**——堆外的 C++ 对象（不占 Java 堆，但占 native 内存，每个对象膨胀才创建，用完不马上回收）；
2. 对象的 Mark Word 改写为指向 ObjectMonitor 的指针，`lock=10`；
3. 原来的 Mark Word 值（包括可能的 hashcode）搬进 ObjectMonitor 保存；
4. 竞争失败的线程进入 ObjectMonitor 的等待队列。

ObjectMonitor 的核心字段（简化）：

| 字段 | 作用 |
|---|---|
| `_owner` | 当前持锁线程 |
| `_EntryList` | 阻塞等锁的线程队列（进不来时在这里 park） |
| `_cxq` / `_WaitSet` | 竞争瞬间的快速通道 / `wait()` 的等待集合 |
| `_recursions` | 可重入计数（`synchronized` 也是可重入锁） |

到这里就能回答"重量级"到底重在哪：**park/unpark 线程涉及操作系统的线程调度**，传统实现要陷入内核态，上下文切换微秒级——比一次 CAS（纳秒级）贵几个数量级。

但要打破第二个刻板印象：**JDK 15+ 的重量级锁并不总是进内核**。它引入了自适应自旋——竞争失败的线程先原地自旋几次赌持有者很快释放（大多数临界区真的很短），自旋几次没等到才 park。这也是现代有竞争 `synchronized` 与 ReentrantLock 性能接近的原因。**"synchronized 一有竞争就奇慢无比"是 JDK 5 时代的老黄历。**

还有一个常见疑问顺便回答：**膨胀是单向的**，Mark Word 一旦变成重量级状态，不会在竞争消失后自动降回轻量级。设计上"降级"需要再走一轮 CAS 换回，复杂度高而收益存疑，JVM 只在极特殊的 GC 时机做批量降级（JDK 15+ 仅针对闲置 monitor 的回收）。所以写代码时不要指望"偶尔竞争一下没关系的，会降回去"。

## 六、偏向锁兴亡史：一个优化是怎么死的

第 01 篇我们说过 Mark Word 里有 26 个"偏向锁的遗位"。这块历史值得单独讲，因为它是一部教科书级的**优化失效案例**。

**它为什么生（2002 年，JDK 1.6 默认开启）：** 当年的假设是——很多锁从头到尾只被一个线程获取（单线程代码也用 `Vector`/`Hashtable`）。既然没有竞争，连轻量级锁的两次 CAS 都可以省掉：第一次进入时把线程 ID 写进 Mark Word，之后同一线程再进出，**比对一下线程 ID 即放行，零原子操作**。在无竞争场景下，这是理论上的最优解。

**它为什么死（JDK 15 禁用，JDK 24 移除）：**

1. **前提消失了。** 现代 Java 里，"没有竞争却加锁"的代码被视为坏味道，被非阻塞容器淘汰。收益趋近于零。
2. **成本始终存在。** 偏向撤销必须在**安全点**遍历持有者线程栈，这是全局停顿；真有竞争时还要先撤销再升级，比直接轻量级更慢；它还占据 Mark Word 的状态位，JIT 的锁消除/粗化、GC、新的分代收集器全要为它设计兼容路径。
3. **JEP 374 的实测判决：** 禁用偏向锁后，多数现代应用性能持平或更好。负收益 + 高维护成本 + 无人受益 = 移除。

启示放在第 01 篇说过的那句话的对偶面上：**偏向锁的生，是因为那个年代无竞争锁多；偏向锁的死，是因为生态变了，最优解就换了。** 优化没有永恒的对错，只有与场景的匹配度。你今天写的"为了性能"的并发技巧，十年后可能就是下一个偏向锁。

## 七、选型：synchronized vs ReentrantLock

回到实用层面。ReentrantLock 的增量能力一共四样：

| 能力 | synchronized | ReentrantLock |
|---|---|---|
| 基本互斥 + 可重入 | ✅ | ✅ |
| 忘解锁风险 | 无（JVM 管理） | 需 `finally unlock()`，忘了就事故 |
| **tryLock / 超时获取** | ❌ | ✅ `tryLock(1, SECONDS)` |
| **可中断的等锁** | ❌（等锁时不响应中断） | ✅ `lockInterruptibly()` |
| **公平锁** | ❌ | ✅ 构造参数 |
| **多个等待集合** | 1 个（`wait()`/`notify()`） | ✅ 多个 `Condition` |
| 无竞争性能 | 更优（零对象开销） | 略优场景基本不存在 |

**选型一句话：不需要 tryLock / 可中断 / 公平 / 多 Condition，就用 `synchronized`。** 它是默认项，ReentrantLock 是按需升级项。这个原则的底层逻辑：`synchronized` 的功能子集 + 更强的错误安全性 + 相当的性能，构成默认值；显式锁用"多出来的能力"作为启用理由，而不是"看起来更专业"。

`wait()`/`notify()` 这对老搭档的可恨之处（虚假唤醒、必须包在 while 里）留到第 08 篇和 Condition 一起清算。

## 八、小结与下一篇预告

1. `synchronized` 没过时，是**收窄**了：无竞争时零成本、JVM 管解锁，是默认选项；
2. Mark Word 是 **8 字节状态机**：无锁存数据，轻量级锁存栈指针（一次 CAS），重量级锁存 ObjectMonitor 指针；
3. 轻量级锁的进与出 = Displaced Mark Word 的复制与还原，全程用户态；
4. 膨胀单向不可逆，但现代重量级锁有自适应自旋，竞争性能不再惨烈；
5. 偏向锁之死证明：**优化的价值由生态决定**，Mark Word 的 26 个遗位就是它的墓碑。

下一篇把最后一个语言级关键字讲完：**volatile**。它只管可见性和有序性，不管原子性——为什么 `volatile int i; i++` 依然是错的？内存屏障（内存栅栏）到底是什么？内存语义最强的 DCL 单例为什么必须那么写？

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · **03 synchronized 与锁升级** · 04 volatile 与内存屏障 · 05 AQS · 06 线程池 · 07 并发容器与原子类 · 08 协作工具与异步编程 · 09 虚拟线程
