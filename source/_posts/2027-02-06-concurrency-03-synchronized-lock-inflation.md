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

> 这是「Java 并发编程笔记」系列的第三篇。业务代码里 `synchronized` 确实写得少了，但它没有过时——JDK 自身重度依赖它，无竞争场景下它反而比 ReentrantLock 更快，而它的底层机制（Mark Word 状态机）是理解一切 Java 锁的地基。这一篇我们从上一篇留下的钩子出发：**Mark Word 那 8 字节加锁时到底发生了什么**。基线 **JDK 25**（偏向锁已移除，JEP 374/450），涉及老版本行为时标注。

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

JDK 25 实测输出（只看 Mark Word 那行，其他略）：

```text
=== before ===
 0 8  (object header: Mark)  0x0000000000000001 (non-biasable; age: 0)
                             ← 低 2 位 = 01：无锁；biased 位恒 0（偏向锁已移除）；
                               其余位全 0（无 hashcode、age=0）

=== holding ===
 0 8  (object header: Mark)  0x0000000000000000 (thin lock: 0x0000000000000000)
                             ← 新轻量级锁的 stacked 形态：锁信息转移到当前线程
                               私有的 lock stack 里，Mark Word 只留"被栈上持有"
                               的标记位（低 2 位 = 00），不再存指针值
```

变化一目了然：同一块 8 字节（JOL 用 16 个十六进制位打印一个机器字），从"状态描述"变成了"锁被持有的标记"——**Mark Word 是一个 8 字节的状态机**，这就是锁的全部秘密所在。

> 版本注记（JDK 17~23 经典形态）：新实现（JDK 24/25）之前，持锁时 Mark Word 存的是**指向当前线程栈上 Lock Record 的指针**，如 `0x00007f8a4c0b2e98`（低 2 位 = 00；栈地址 8 字节对齐，低 3 位恒 0，腾出低位放状态标志）。新旧两种形态的语义一致——"锁的归属权记在持有者的栈上"——差别只是"记在 Mark Word 里"还是"记在线程私有的 lock stack 里"。下文讲解机制时两者通用，以 JDK 25 形态为准、经典形态帮助理解指针语义。
>
> 竞争后的膨胀形态两版一致：`fat lock: 0x0000000705146922`——低 2 位 = 10，其余位指向堆外 ObjectMonitor。且实测直接演示膨胀不可逆：两个线程先后锁同一对象，竞争发生一次后，即使全部释放，Mark Word 也停在 `fat lock` 不再回退。

## 三、状态机全景：五种状态

把上一篇的图正式摆上来。JDK 25 基线下，Mark Word 有四种现行状态和一种历史状态：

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

### Mark Word 为什么存一个指针，而不是存"已锁定"标志

如果只存一个 bit 表示"锁住了"，JVM 得回答两个问题——而指针一次性都解决了：

1. **谁持着锁？** 指针指向谁的栈，锁就是谁的。竞争者 CAS 失败后顺着指针一看：指向的不是我的栈 → 已有主，走膨胀。归属权不需要任何额外的表，就编码在"指针指向哪条栈"里；
2. **原来的 hashcode 和 GC 年龄去哪了？** 复制进 Lock Record 的 Displaced 槽保存，解锁时原样换回，一个 bit 不丢。

物理基础也在这里：栈地址 8 字节对齐，低 3 位恒 0，所以一个字里能同时装下 62 位指针 + 2 位锁标志。反过来看代价：一个机器字只能存一个地址，轻量级锁**结构上就是单持有者的**——第二个线程没法"把 Mark Word 也指向自己的栈"。这就是膨胀的必然性：等待需要所有线程都能访问的公共场所（堆外 ObjectMonitor），线程栈只有持有者自己够得着。**轻量级锁 = 把锁塞进持有者的栈；重量级锁 = 塞不下了，放进公共候车室。**

### Lock Record：栈上的位置、作用与大小

**位置**——先分清两层：《JVM 规范》定义的栈帧四件套（局部变量表/操作数栈/动态链接/返回地址）是协议；Lock Record 是 HotSpot 的**实现私货**，不在四件套清单里。物理上它嵌在当前方法栈帧的固定槽位区域，是 JVM 生成的代码手动挪 SP 压出来的——Java 字节码层面完全不可见，方法返回时随帧一起作废，**不需要任何清理逻辑**（放在栈上的根本理由）。

**作用**——三条，缺一不可：

1. **保管原 Mark Word**（displaced header）：CAS 改写前把 hashcode、GC 年龄等备份进来，解锁恢复；
2. **归属权证明**：配合 Mark Word 的指针完成"这把锁是谁的"的判定；
3. **支持可重入**：线程重入同一把锁时不再 CAS，而是**每进一层再压一条记录**（displaced 槽为空做标记），解锁逐条弹出，弹到最后一条才真正还原 Mark Word。重入计数就藏在"栈里有几条记录"里。

**大小**——解释器使用的完整条目 `BasicObjectLock` 是**两个机器字（64 位机 16 字节）**：8B 对象引用 + 8B displaced header（`BasicLock` 本体）。这个"抠"是刻意的：压一条 = 挪 16 字节 SP + 一次 CAS，就是无竞争 synchronized 的全部成本；对比重量级锁侧几十上百字节、带两个等待队列的堆外 ObjectMonitor——**轻/重的差距，本质就是"16 字节的栈槽 vs 几百字节的堆外对象 + 队列"**。它在线程栈上不在堆里，所以 JOL 看不到它。

> 版本注记（JDK 15+）：新实现的快路径给每条线程加了私有的 **lock stack**（固定数组，记录自己持有的轻量级锁对象，每条也约 2 个字），加锁先查它，O(1) 判断"是不是我持有的"。Mark Word 存指针、备份还原、重入弹压的核心机制未变。

**追问一：偏向锁都移除了，BasicObjectLock 怎么还在？**

移除的是 **Mark Word 里的"偏向状态"**——biased_lock 位、线程 ID 布局、批量重偏向/撤销的逻辑（`biasedLocking.cpp` 被整个删掉）。BasicObjectLock/Lock Record 是**轻量级锁**的零件，不在删除清单里：三级锁（偏向/轻量/重量）共用"栈上压记录"这套基础设施，偏向锁砍掉的只是"连 CAS 都不做的线程 ID 比对"那条快路径。历史上 BasicObjectLock 比"三级锁"更早——它源自更原始的笨锁时代，偏向锁 2006 年（JDK 1.6）才来、2024 年（JDK 24）走了，它一直在。**偏向锁死的是"状态"，不是"锁记录这个器官"。**

**追问二：16 字节？Mark Word 本身不才 8 字节吗？**

16B 不是从 Mark Word 算出来的，是这个结构自己装了两样东西、每样一个机器字：

```text
BasicObjectLock = 16B
├─ _obj（8B）                       ← 被锁对象的引用：这条记录在给谁记账
└─ BasicLock（8B）
     └─ _displaced_header（8B）     ← 原 Mark Word 的完整备份
```

- **displaced_header 必须是 8B**：要原样装下整个 Mark Word——hashcode(31) + age(4) + 各状态位，解锁时整体 CAS 换回，一个 bit 不能丢。Mark Word 是 8B，这个备份槽的下限就是 8B；
- **_obj 也必须是 8B**：Mark Word 的指针指向锁记录（归属性），锁记录也要拿 `_obj` 反向定位对象（记账性）——否则重入场景弹到中间一条记录时，不知道该去恢复哪个对象。

结构是双向的：**对象指向记录（归属性）+ 记录指回对象（记账性）**，缺一条腿可重入就不工作。8 + 8 = 16 是"备份 + 记账"的最小完整结构，不是"Mark Word 8B + 备份 8B"的简单相加。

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

### ObjectMonitor 深入：一张图看懂竞争的生命周期

把四个字段的协作展开成一次完整的竞争过程（这是理解 `wait/notify` 和 `jstack` 输出的共同基础）：

![ObjectMonitor 内部结构：_owner 与 _recursions、_cxq 竞争通道、_EntryList 等锁队列、_WaitSet 的 wait 房间，及解锁/notify 的流转路径](/images/concurrency/fig4-objectmonitor.svg)

```text
线程 B 尝试加锁的旅程：

  B: CAS 改 Mark Word 失败 ──┐
                             ▼
                  ① 自适应自旋（原地忙等几次）
                             │ 还没等到
                             ▼
                  ② CAS 压入 _cxq（竞争快速通道）
                             │
                             ▼
                  ③ park 挂起 → 进入 _EntryList 排队
                             ▼
  A: 解锁 → 从 _EntryList/_cxq 唤醒一个线程（unpark）
                             ▼
                  ④ 被唤醒者重新竞争 CAS _owner（非公平：可能被新来的插队）
                             ▼
                  ⑤ 成功：_owner = 自己，_recursions = 0
```

几个字段的关键细节：

- **`_cxq` 与 `_EntryList` 是两条队列，不是一条**。`_cxq`（ContentionList）是竞争瞬间的 LIFO 快速通道——失败者先用 CAS 把自己怼到链表头，无需拿 monitor 内部锁，成本极低；持有者解锁时把 `_cxq` **按现有顺序（即 LIFO）原样**搬进 `_EntryList` 头部，再从队头挑人唤醒。注意这意味着 `_EntryList` 的成员排列实际继承了 LIFO——**最晚来排队的线程最先被唤醒**（它的缓存还热、恢复成本最低，性能优先、牺牲 FIFO 公平）。两段式设计的动机：让"排队的注册"和"唤醒的挑选"都尽量短，减少对 monitor 内部锁的争用。
- **`_WaitSet` 是 `wait()` 的房间，不是等锁的队列**——这是最容易混的一点。调用 `wait()` 的线程是**已经拿到过锁、主动放弃**的：它从 `_owner` 退位、进入 `_WaitSet`，直到别的线程 `notify()` 把它挪回 `_EntryList` 重新排队抢锁。`_EntryList` 里的线程是"从没拿到过"，`_WaitSet` 里的线程是"拿到过又让出去了"——两者的觉醒时机完全不同（一个等解锁，一个等 notify）。这套机制第 08 篇讲 Condition 时会再次出现，结构几乎照搬。
- **`_recursions` 让重量级锁支持重入**：轻量级锁靠"栈里有几条 Lock Record"计数（§4），膨胀后这些记录不再增长，重入次数改记在 `_recursions` 里——加一次锁 +1，解锁 -1，归零才真正放锁。
- **`_owner` 的空值语义**：`_owner == null` 表示无主；自旋的线程本质是在反复读这个字段赌它变 null，然后 CAS 抢占。monitor deflation（安全点回收）也是拿"`_owner == null` 且队列为空"当回收条件。

**它的内存与识别**：ObjectMonitor 是 C++ 对象，分配在 **native 内存（CHeap）**，不占 Java 堆——所以膨胀不增加堆占用，但增加 native 开销（这也是 `-XX:MonitorUsedDeflationThreshold` 这类参数存在的理由：膨胀泛滥会吃 native 内存）。`jstack` 里 `waiting to lock <0x…>` + `waiting on <0x…>` 的地址就是它对应的 Java 对象——排查死锁、锁竞争时你看到的锁信息全来自这里。

**它的开销边界**：一次加锁 = CAS `_owner`（成功路径）；一次解锁 = CAS 清空 `_owner` + 可能的队列搬运与 unpark（有等待者时）。最坏路径 = park/unpark 的内核往返（微秒级）。理解这个边界，就能理解为什么 §7 的选型原则成立——临界区越短、竞争越少，留在轻量级/自旋的概率越大。

到这里，"轻/重"的物理含义就完整了：**轻量级锁的全部状态是 16 字节的栈槽 + 一次 CAS；重量级锁是一个堆外对象 + 两条队列 + 可能的内核往返**。Java 的锁优化史（自旋、自适应、偏向、lock stack），就是不断把竞争从右边往左边赶的历史。

顺带留一个钩子：这套"_owner + 等锁队列 + 条件等待集合"的结构是不是有点眼熟？它语义上就是一个**不可配置的非公平 ReentrantLock**——下一篇之后的 AQS 篇会看到，Doug Lea 把同样的三件套用纯 Java 重写了一遍，换来了公平模式、多个 Condition、tryLock 这些可配置能力。

但要打破第二个刻板印象：**JDK 15+ 的重量级锁并不总是进内核**。它引入了自适应自旋——竞争失败的线程先原地自旋几次赌持有者很快释放（大多数临界区真的很短），自旋几次没等到才 park。这也是现代有竞争 `synchronized` 与 ReentrantLock 性能接近的原因。**"synchronized 一有竞争就奇慢无比"是 JDK 5 时代的老黄历。**

还有一个常见疑问顺便回答：**膨胀是单向的**，Mark Word 一旦变成重量级状态，不会在竞争消失后自动降回轻量级。设计上"降级"需要再走一轮 CAS 换回，复杂度高而收益存疑，JVM 只在极特殊的 GC 时机做批量降级（JDK 15+ 仅针对闲置 monitor 的回收）。所以写代码时不要指望"偶尔竞争一下没关系的，会降回去"。

### "重量级"正名：一个历史包袱

很多读者会疑惑：都说 synchronized 重量级，可膨胀到 monitor 之后，它的实现逻辑（CAS + 自旋 + 队列 + park/unpark）不就和 ReentrantLock/AQS 一样吗？——直觉完全正确，这正是当代的事实。

**"重量级"曾经是字面意思**：JDK 1.0~1.3 时代的 monitor 实现非常朴素，直接 `pthread_mutex`（OS 互斥量），每次加解锁都是真正的系统调用、内核态往返，基准显示比"自己写的 Java 层队列锁"慢一个数量级——Doug Lea 的 util.concurrent（J.U.C 前身）因此诞生，标签也从那时贴进所有教材。

**今天两者已经趋同到同一个套路**：

```text
AQS:           CAS state → 失败入 CLH 队列 → park（LockSupport → Unsafe.park → OS futex）
ObjectMonitor: CAS _owner → 自适应自旋 → _cxq/_EntryList → park（ParkEvent → OS futex）
```

注意最后一层：**两者最终都调用同一个 OS 挂起原语**——ReentrantLock 的 `LockSupport.park()` 底层就是 `Unsafe.park`，一样要进内核。挂起线程没有任何纯 Java 的办法，这是所有锁共享的物理底边。所以单次无竞争加锁，monitor 的 CAS `_owner` 和 AQS 的 CAS `state` 成本同量级，甚至快路径 synchronized 更便宜（不用 new 锁对象）。

**今天的"重"，重的是机制不是操作**——monitor 是一台每个对象都背着、永远拆不掉的全自动机器：

| 差异 | ObjectMonitor | AQS/ReentrantLock |
|---|---|---|
| 管辖范围 | 每个对象都可能膨胀，JVM 必须为全宇宙对象准备膨胀/回收/和 GC 协作的全套机制 | 只服务显式锁，opt-in，用几个建几个 |
| 状态存放 | Mark Word——8 字节里抠出来，要处理 hashcode 搬家、状态位编码、膨胀不可逆 | `state` 就是普通 int 字段，随便用 |
| 假设条件 | 必须正确处理一切场景（wait/notify、hashCode、异常路径），通用性即复杂度 | 假设简单，Java 层代码好改好验证 |
| 可配置性 | 零配置，行为写死 | 公平性、Condition、tryLock 全是参数 |

**那为什么不干脆用 AQS 实现 monitor？** 三个原因：

1. **鸡生蛋问题**：Java 类初始化本身要加锁（`<clinit>` 的 monitor）——AQS 是 Java 类，它自己被初始化之前锁系统必须已经能用。锁机制必须比 Java 库更底层；
2. **隐式全量附着**：`synchronized` 锁任意对象，monitor 必须能附着到任何对象头。若照搬 AQS 模式（每把锁一个 Java 对象持一个 state），几十亿对象的堆直接爆炸——Mark Word 复用是被迫的，也是聪明的；
3. **park/unpark 本身就是 native**：AQS 的"纯 Java"只覆盖队列管理和自旋，挂起那一步永远在 native。"Java 重写"省下的是队列管理的可维护性，不是内核成本。

历史脉络一句话：**monitor 曾因实现简陋而"重"→ J.U.C 用更聪明的纯 Java 队列反超 → JDK 15+ 反过来把 J.U.C 的思路（自旋、lock stack）吸收回 monitor**。两者在实现逻辑上已经趋同，差距只剩"通用机器 vs 专用工具"的结构性成本。

### park 与 pthread_mutex：挂起原语的两个时代

上面反复出现 park，值得把这对概念掰清——它们经常被混为"都是 OS 的锁"，语义角色完全不同：**`pthread_mutex` 是一把"锁"，`Unsafe.park` 是一个"线程开关"**。

`pthread_mutex` 是**抢锁原语**："我要进去，让我等到能进去为止"——调用方把排队、竞争、唤醒全部委托给内核，线程一进 `lock()`，何时醒来由内核的 mutex 结构决定。`Unsafe.park` 是**挂起原语**："让我睡，有人叫我再醒"——它根本不知道锁为何物，没有资源、没有队列、没有归属权，只是"挂起当前线程 / 定向唤醒指定线程"。谁先谁后、怎么排，全靠调用方在用户态自己排队。

| | pthread_mutex（老 monitor 用法） | Unsafe.park（AQS/现代 monitor 用法） |
|---|---|---|
| 语义 | 抢一把锁，阻塞到拿到 | 挂起自己，等定向唤醒 |
| 竞争队列在谁那 | 内核的 mutex 结构里 | 用户态（AQS 的 CLH 队列 / monitor 的 _cxq） |
| 唤醒谁 | 内核决定，不可控不可配置 | 调用方指定线程，定向 `unpark(t)` |
| 公平性 | 内核实现说了算 | 用户态队列策略可编程（公平/非公平） |
| 唤醒记忆 | 无——unlock 唤醒的是"正在等的" | **有 permit 记忆**——unpark 先于 park，park 立即返回（防丢失唤醒） |
| 中断/超时 | Java 老封装没接上 | 原生支持（`parkNanos`、中断响应） |

Java 全面转向 park 路线的原因就在表里：排队策略被锁死在内核里，就做不出公平锁、中断响应、多 Condition——这些都需要**自己控制队列**。park 路线把问题拆成两半：

```text
排队/竞争判断：用户态（CAS + 自维护队列）→ 快、可编程
挂起/唤醒：    只在真需要睡时调用一次 park → 内核只干最笨的活
```

这就是 AQS 的全部秘密：**它不是比 pthread_mutex 更好的锁，它是"把锁的排队逻辑从内核搬回用户态，只借用内核的线程挂起开关"**。Linux 底层两者其实殊途同归于 futex——无竞争时都在用户态 CAS 解决，竞争时都 `futex_wait`；区别在语义层：mutex 的 futex 等"锁可用"，park 的 futex 等"某个地址被改"——前者队列在内核锁结构，后者在用户态任意地址上等信号。

> 一句话总结：pthread_mutex 把"排队+竞争+唤醒"整套外包给内核，Java 失去一切控制权；Unsafe.park 只外包"挂起/唤醒"一个动作，排队自己排——这是 AQS 可编程、能实现公平锁和 Condition 的根源，也是下一篇的入口。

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

> 系列目录：[01 对象布局](/2027/01/23/concurrency-01-java-object-layout/) · [02 可见性与 JMM](/2027/01/30/concurrency-02-jmm-visibility/) · **03 synchronized 与锁升级** · [04 volatile 与内存屏障](/2027/02/13/concurrency-04-volatile-memory-barriers/) · [05 AQS](/2027/02/20/concurrency-05-aqs/) · [06 线程池](/2027/02/27/concurrency-06-thread-pool/) · [07 ConcurrentHashMap 与原子类](/2027/03/03/concurrency-07-concurrenthashmap-atomics/) · [08 协作工具、ThreadLocal 与异步编程](/2027/03/06/concurrency-08-cooperation-threadlocal-async/) · 09 虚拟线程
