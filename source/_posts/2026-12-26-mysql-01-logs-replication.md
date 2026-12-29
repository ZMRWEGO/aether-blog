---
title: MySQL 01：日志体系与集群同步——redo、undo、binlog、relay log 与数据复制
date: 2026-12-26 16:45:00
series: MySQL 深入笔记
categories:
  - 技术
tags:
  - MySQL
  - InnoDB
  - 事务日志
  - 主从复制
description: 一篇打通 MySQL 日志与复制主线：WAL 与脏页、redo log 的物理补丁与刷盘机制、undo log 的回滚与 MVCC、binlog 的复制与 PITR、内部 XA 两阶段提交、relay log 回放模型，以及异步/半同步/MGR/共享存储集群的数据同步取舍。
---

> 这是「MySQL 深入笔记」系列的第一篇，主题是**日志体系与集群同步**。很多人背得出"redo 管持久、undo 管回滚、binlog 管复制"，但真被追问一句"undo 提交时为什么不刷盘""从库为什么不能用主库的 redo 恢复""半同步是不是保证从库立刻读到新数据"就会卡壳。本文把 redo、undo、binlog、relay log 和集群同步放进同一条因果链里：从"为什么不能直接刷 16KB 数据页"出发，把所有机制推导出来。

---

## 一、先立全局：四种日志到底各管什么

全篇用同一张示例表贯穿：

```sql
CREATE TABLE account (
  id      BIGINT PRIMARY KEY,
  name    VARCHAR(32),
  balance INT NOT NULL
) ENGINE = InnoDB;

INSERT INTO account (id, name, balance) VALUES (1, 'Alice', 50);
```

假设要执行的事务是 `UPDATE account SET balance = 100 WHERE id = 1;`（把 balance 从 50 改成 100），并且随后 COMMIT。先看四种日志的总览，后面逐节展开：

| 日志 | 所在层级 | 记录内容（逻辑 vs 物理） | 存放形式 | 核心职责 | 生命周期 |
|---|---|---|---|---|---|
| **redo log** | InnoDB 引擎层 | **物理逻辑日志**：表空间号 + 页号 + 页内偏移 + 改成什么 | 固定容量的环形日志文件（`#innodb_redo`），顺序追加、循环复用 | **持久性（D）**：崩溃后重放恢复已提交修改 | 旧区对应的脏页刷盘后，空间被循环覆盖 |
| **undo log** | InnoDB 引擎层 | **逻辑旧值记录**：被改列的旧值（如 balance=50）、主键、trx_id、指针 | **undo 页**（16KB 特殊数据页，存在 undo 表空间，也在 Buffer Pool 里） | **原子性（A）**（回滚）+ **MVCC 快照读** | 事务回滚立即可弃；提交后等 purge 线程确认无 ReadView 引用才清理 |
| **binlog** | MySQL Server 层 | **逻辑日志**：行变更前后值（ROW）或 SQL 语句（STATEMENT） | 滚动追加的普通文件（`binlog.000001`…），不循环覆盖 | **主从复制 + 时间点恢复（PITR）** | 按保留策略（天数/大小）整文件清理，可异地归档 |
| **relay log** | 从库本地（Server 层） | **主库 binlog 事件的本地拷贝**（逻辑事件流） | 从库磁盘上的滚动追加文件 | 暂存主库推来的 binlog，解耦网络接收与本地回放 | 被 SQL/回放线程执行完毕后自动清理 |

用一句话串起来：**redo 是本机断电急救包，undo 是反悔凭据兼时光机，binlog 是可以寄给别人的录像带，relay log 则是从库把录像带先下载到本地硬盘的暂存队列。**

![四种日志在内存、磁盘与从库之间的全景关系](/images/mysql/fig1-four-logs-overview.png)

---

## 二、底层地基：为什么不能改完直接刷数据页（WAL 与脏页）

### 1. 页是磁盘 I/O 的最小单位，一行修改也要动一页

InnoDB 读写磁盘的单位不是一行记录，而是**页（Page）**，默认 **16KB**。表里的数据组织在 B+ 树上，B+ 树的每个节点就是一页；数据文件是 `.ibd`（开启 `innodb_file_per_table` 时一表一个文件），在文件内部第 N 号页的起始字节位置固定为 `N × 16384`。

假设 `balance` 从 50 改成 100，实际只改了 **4 个字节**，但刷回磁盘时必须以**整页 16KB** 为单位写入。为什么不在每次提交时直接把改过的 16KB 页同步刷进 `.ibd`？因为会同时踩中四个坑：

1. **随机写 vs 顺序写**：改 4 字节却要在固定位置随机覆盖 16KB。机械盘一次随机写伴随寻道 + 旋转延迟约 5~15ms（每秒仅百次上下）；SSD 虽无机械寻道，但闪存**不能原地覆盖写**（写按页、擦除按块），随机覆盖写会加剧垃圾回收与写放大。而往日志文件末尾追加几十字节是**顺序小写**，又快又省。
2. **同页热更新堵车**：秒杀扣库存一秒改同一页 1000 次，直接刷页就要把这 16KB 写 1000 次；先改内存页、记日志，1000 次修改在内存里合并成最终值，最后后台**只刷一次页**（写合并）。
3. **跨页原子性无解**：一次转账可能改 4 个页（张三数据页、李四数据页、索引页、undo 页）。若挨个直接刷 `.ibd`，刷完 2 个页断电，磁盘就停留在"一半改了一半没改"的状态，而且**没有任何完整记录告诉你剩下哪几个页还没刷**。redo 把所有修改集中成一条可完整恢复的记录，才能谈"要么全恢复、要么全回滚"。
4. **页撕裂（Torn Page）**：单次写 16KB 页本身不是原子的，写一半断电会让这一页一半新一半旧、校验和损坏。数据页落盘要靠双写缓冲（Doublewrite Buffer）保护，而 redo 记录的是几十字节的补丁、按组原子重放，补丁写一半（不完整组）直接丢弃即可，恢复逻辑干净得多。

于是 InnoDB 采用 **WAL（Write-Ahead Logging，预写日志）** 原则：**日志先于数据落盘**。改数据时先在内存页上改（把它变脏，称为**脏页 Dirty Page**），同时写 redo；提交时只强制刷 redo 到磁盘，脏页留给后台异步刷。

> 注意 WAL 是"规则/协议"，不是某个文件的专有名词。在 InnoDB 里它的实现就是 **redo log**；在 PostgreSQL 里这个日志直接叫 WAL（`pg_wal`）；在 RocksDB 里叫 `.log` WAL 文件。核心铁律只有一条：**脏页写回数据文件之前，保护它的日志必须先落盘。**

### 2. 单机下：事务提交了，脏页还没刷 `.ibd`，其他线程能读到新值吗？

**能，完全正常。** 因为 InnoDB 所有普通的读写都经过 **Buffer Pool**，其他线程不会去磁盘 `.ibd` 读那份旧页。

把一次 UPDATE 拆开看（这里先把 undo 和 redo 的精确关系补齐，下一节再细讲）：

```text
T1 执行 UPDATE account SET balance = 100 WHERE id = 1（原值 50）：
  ① 先改 Buffer Pool 里的【undo 页】：写入一条 undo 记录（旧值 50）
     └─ 修改 undo 页也会生成 redo！记为 redo A
  ② 修改 Buffer Pool 里的【数据页】：balance = 100，这页变脏
     └─ 修改数据页生成 redo B（页号 + 偏移 + 新值 100）
  ③ redo A、redo B 都进入 redo log buffer（内存）

T1 执行 COMMIT：
  ④ redo log buffer 整体 fsync 到磁盘（持久性在这一刻已经成立！）
     此时：磁盘 .ibd 里的 balance 仍是 50，undo 页的新记录也未必刷盘，
     但它们对应的 redo A + redo B 已经在磁盘上了。
```

此时另一个事务 T2 来读：

- 若 T2 是新开启的读（RC 隔离级别新语句，或 RR 在 T1 提交后创建的快照）：InnoDB 在 **Buffer Pool** 里直接找到这页，按 MVCC 规则看到该行 `trx_id` 属于已提交事务 → **读到 100**。
- 若 T2 是一个 **RR 隔离级别下早就开启、已建立快照**的老事务：它读到的还是旧值 50，但也**不是去磁盘读旧页**——它照样读 Buffer Pool 这一页，发现该行版本不可见，顺着指针去 **undo 记录里取旧值 50**。

关键结论：**脏页在 Buffer Pool 里是共享的内存状态；"别的事务看不到未提交数据"靠 MVCC（undo 版本链）+ 锁保证，"提交了断电不丢"靠 redo log 保证——两者都不靠"提交时把脏页刷进 .ibd"。**

### 3. 为什么 `write()` 了还不算落盘：OS Page Cache 与 `fsync()`

提到"刷盘"，必须区分两次动作，否则会看不懂 `innodb_flush_log_at_trx_commit` 和 `sync_binlog` 的参数含义：

```text
redo log buffer（MySQL 进程内存，用户态）
     │ ① write()：只是内存到内存拷贝（memcpy）
     ▼
OS Page Cache（操作系统内核管理的文件页缓存，物理内存 RAM，不是磁盘！）
     │ ② fsync()：强制内核把这批脏页写进物理磁盘硬件
     ▼
磁盘 / SSD（断电后数据仍在）
```

- **`write()` 只是把数据从 MySQL 内存拷进内核的 Page Cache（一块物理 RAM）**，并标记为"脏页"。OS 后台线程会在之后某个时刻（脏页过期、比例过高或内存紧张）把它刷进磁盘。
- **`fsync()` 是强制命令 OS 把指定文件的脏页立刻写到物理磁盘并等待完成确认**。
- 因此：只 `write()` 不 `fsync()`，**mysqld 进程崩溃（如 `kill -9`）不丢数据**（因为 OS 没死，Page Cache 还在）；但**整机断电或操作系统崩溃会丢**。

顺带理解一个相关现象——**双缓冲与 `O_DIRECT`**：如果用普通 `write()` 刷 `.ibd` 数据页，同一个 16KB 页会同时躺在 InnoDB 的 Buffer Pool 和 OS 的 Page Cache 里（数据存两份、刷盘时机部分失控）。生产上常配 `innodb_flush_method = O_DIRECT` 让数据文件绕过 OS Page Cache 直写磁盘（MySQL 在 Unix 上该参数出厂默认是 `fsync`，即普通带缓存写）。而 redo 日志这种短小顺序写，走内核 Page Cache 配合 `fsync` 是经典做法。

---

## 三、redo log：只记"物理补丁"的循环日志

### 1. redo 记的具体格式与五个具体例子

redo 不是记 SQL，也不是把整页 16KB 复制一遍，而是**物理逻辑日志（Physiological Logging）**——定位用物理位置，操作内容用逻辑动作：

```text
一条 redo 记录的核心结构（实际只几十字节）：
┌────────────────┬─────────────────┬───────────────┬────────────────────────────┐
│ 类型 type       │ 表空间 space_id  │ 页号 page_no   │ 参数（页内偏移 / 记录内容） │
└────────────────┴─────────────────┴───────────────┴────────────────────────────┘
```

`space_id` 对应哪个文件？InnoDB 每个表空间（每个 `.ibd` 文件）有一个空间编号，写在第 0 号页（FSP 头）里，数据字典维护 `space_id → 文件路径` 的映射（`space_id = 0` 是系统表空间 `ibdata1`）。

用 5 个真实类型（源码 `mtr0types.h` 中的枚举名）看实例：

**例 1：UPDATE 改 int 字段 → `MLOG_4BYTE`**

`balance` 从 50（`0x00000032`）改成 100（`0x00000064`）。假设这行在 `space_id = 3` 的第 `128` 号页，`balance` 距页头偏移为 `67`：

```text
type      = MLOG_4BYTE        （往某页写 4 字节）
space_id  = 3                 （account.ibd）
page_no   = 128               （第 128 页，文件内偏移 = 128 × 16384 = 2,097,152 处）
offset    = 67                （页内第 67 字节起）
value     = 0x00000064        （写入新值 100 —— 注意不存旧值 50！）
```

同一次 UPDATE 还会附带几笔小 redo：行内隐藏列 `DB_TRX_ID` 改成当前事务 ID（`MLOG_8BYTE`），`DB_ROLL_PTR` 指向新 undo 记录（`MLOG_4BYTE`）等。redo 只存新值，因为 redo 只负责**往前重做到最新状态**；往回退是 undo 的工作。

**例 2：INSERT 插一行 → `MLOG_COMP_REC_INSERT`**

记录 `space_id`、`page_no` 以及这行的字段个数、各字段长度、行头标志和实际列字节值等。恢复时重放它的页内处理函数，是**在这页重新执行一遍插入记录的动作**，而不是拿 16KB 覆盖整块。

**例 3：DELETE 删一行 → 先 `MLOG_1BYTE` 打删除标记**

InnoDB 执行 `DELETE` 第一步只做 delete-mark（把行头 `info_bits` 里的删除标志位置 1），所以业务事务删行产生的 redo 往往只是 **`MLOG_1BYTE`**。等后台 **purge 线程**真正物理摘除这条记录时，才产生 `MLOG_COMP_REC_DELETE` 的 redo。

**例 4：修改 undo 页 → 页字节写入类 redo**

往 undo 表空间（如 `space_id = 28`）的某号页偏移 `130` 处写入一条 undo 记录的字节流——这同样是一条普通的页修改 redo。**undo 页跟普通数据页在 redo 眼里没有特殊地位，都是"被改了字节的 16KB 页"。**

**例 5：页分裂（Page Split）→ 一组多页修改的 redo**

一页插满时要把一半记录搬到新页 B，同时修改原页 A、修改页头前后指针 `FIL_PAGE_NEXT/PREV`、往父节点页 P 插索引记录、改文件空间空闲链表。这一串修改分散在好几个页上，redo 用下面两个机制保证它们安全恢复：

- **MTR（Mini-Transaction，迷你事务）**：把同一次逻辑操作产生的多条 redo 包成一组，最后一条打上结束标志 `MLOG_MULTI_REC_END`。恢复时**只有找到完整结尾的 MTR 才整组重放，写了一半断电的残缺 MTR 整组丢弃**——绝不会出现页 A 指针改了、父页索引没插的断链状态。
- **Page LSN（幂等性保证）**：LSN（Log Sequence Number）是单调递增的 redo 字节序号（每写 N 字节 redo，LSN 前进 N）。每个页头有 `FIL_PAGE_LSN` 字段，记录这页最后一次被修改时的 LSN。重放一条 LSN=`1000` 的 redo 前，先看目标页的 `FIL_PAGE_LSN`：若页里已经是 `1200`（说明这页修改早就刷进 `.ibd` 了），**直接跳过**。所以同一条 redo 重放一遍和十遍效果一样（幂等）。

至于"新页刚建、`.ibd` 对应位置还没写过数据"的情况：创建空白页本身也有专门的页初始化 redo（写页头等），重放顺序严格按 LSN 从前往后——先执行初始化页 redo 把全 0 页变成合法空页，再重放后面的插入/修改补丁，自然一步步重建出崩溃前的状态。

### 2. 循环文件与 checkpoint：为什么 redo 会"绕圈"

redo 文件总容量是固定的（MySQL 8.0.30 起用 `innodb_redo_log_capacity` 统一管理，默认 100MB；更早版本由 `innodb_log_file_size × innodb_log_files_in_group` 决定）。它**不是无限往后追加**，而是逻辑 LSN 一直增长、物理位置在一个环里循环：

```text
逻辑 LSN：       8,600,000 ──────────────→ 9,500,000 ──────────────→ 一直增长，不回头
                     │                          │ 绕回文件开头
                     ▼                          ▼
物理 redo 空间：  [---------------------- 固定大小环形缓冲 ----------------------]
                  ↑                                      ↑
         Last checkpoint at                    Log sequence number
         （已刷脏覆盖到此，之前的旧空间可覆盖）     （当前已写到末尾）
```

`SHOW ENGINE INNODB STATUS` 的 `LOG` 段能看到四个关键水位：

| 指标 | 含义 |
|---|---|
| `Log sequence number` | 当前已产生的 redo 总字节位置（最新 LSN） |
| `Log flushed up to` | 已 fsync 刷到磁盘 redo 文件的位置（差值 = 还在 redo buffer 里没落盘的日志） |
| `Pages flushed up to` | 脏页刷盘已覆盖到的 LSN（落后 `Log sequence number` 越多，说明积压未刷脏页越多） |
| `Last checkpoint at` | checkpoint 推进到的位置，**之前的 redo 空间已经没用了，可以被循环覆盖** |

由此推出一条重要约束：**redo 想覆盖哪段旧空间，那段空间对应的脏页必须已经刷进 `.ibd`。** 如果 redo 容量太小、业务写入太猛、脏页刷不及，InnoDB 会触发积极刷脏甚至让用户写入停顿等待（checkpoint stall）——这就是线上"redo 太小导致周期性写入抖动"的根源。

### 3. redo 刷盘时机：`innodb_flush_log_at_trx_commit` 的 0 / 1 / 2

| 参数值 | 事务提交时 | 每秒后台任务 | `kill -9` mysqld 进程 | 整机断电 / OS 崩溃 |
|---|---|---|---|---|
| **`1`（默认）** | redo buffer **write + fsync** 落盘 | 也会 write + fsync | **不丢**已提交数据 | **不丢**已提交数据 |
| **`2`** | 只 **write** 到 OS Page Cache | 每秒统一 **fsync** | **不丢**（OS 缓存还在） | 最多丢约 **1 秒**的已提交事务 |
| **`0`** | **不 write 也不 fsync**（留在内存 buffer） | 每秒 write + fsync | 最多丢约 **1 秒**已提交事务 | 最多丢约 **1 秒**已提交事务 |

注意"不立即刷"不是"严格卡整秒才刷"，还有两个提前触发器：

1. **redo log buffer 快满时**：写到阈值空间不够，必须提前把 buffer 内容写出去腾地方；
2. **脏页要提前刷盘时（WAL 铁律）**：某页哪怕属于**还没提交**的事务，只要它作为脏页要被刷回 `.ibd`，**对应的 redo 必须先刷盘**（所以磁盘 redo 文件里本来就有未提交事务的记录——这正是为什么崩溃恢复必须先重放再用 undo 回滚未提交事务）。

---

## 四、undo log：存在页里的旧值账本，回滚与 MVCC 两用

### 1. 一条 undo 记录长什么样

undo 不是独立的流式日志文件，而是**以特殊行记录的形式存进 undo 页（16KB）**，undo 页属于 undo 表空间（MySQL 8.0 默认独立 undo 表空间文件 `undo_001`、`undo_002`），同样进 Buffer Pool，同样走刷脏和 redo。

一条 undo 记录里装的是**把这次修改撤回去所需的最小信息**：

| 操作类型 | undo 记录里记什么 | 回滚时干什么 | 提交后还要不要留着做 MVCC？ |
|---|---|---|---|
| **INSERT** | 主键值、trx_id、操作类型（不需要存整行字段值） | 拿主键去聚簇索引找到这行，**删掉它** | **不用**：插入前这行不存在，没人有旧版本可读 |
| **UPDATE** | 主键 + **只记被改列的旧值**（如 balance=50，没改的列不存）+ 旧 `roll_pointer` | 按主键找到行，把 `balance` 改回 50 | **要**：别的快照可能要读旧值 |
| **DELETE** | 主键 + **整行所有列的旧值** + 删除标记信息 | 找到打了删除标记的行，取消删除标记（旧值填回） | **要** |

回滚段（Rollback Segment，管理一组 undo 页的大管家）专门把 undo 分成 **insert undo** 和 **update/delete undo** 两条链，原因正是上表最后一列：insert undo 在事务提交后几乎可以直接释放复用；update/delete undo 提交后还要挂进全局 **History List（历史链表）**，等后台 **purge 线程**确认"当前没有任何活跃 ReadView 还需要读这些旧版本"后，才真正清理 undo 记录并物理清除打了删除标记的行。

> 线上故障串讲——为什么**长事务会把 undo 撑爆**？因为只要有一个事务开着 RR 快照一直不提交，它的 ReadView 就钉住了历史版本下界；purge 线程不敢清理这个下界之后的所有 undo 记录（无法确定长事务什么时候会回头顺着版本链读它们），update undo 只进不出、不断堆新页，undo 表空间和表空间体积一起膨胀。这条链把 undo、MVCC、ReadView 和 purge 四个概念串在了一起。

### 2. 核心问题：提交时 redo 刷盘了，为什么 undo 不用单独刷盘？

把第一节的时序再聚焦到"页"的视角：

- **undo 存在 undo 页里，undo 页本身就是页**。你往 undo 页写一条旧值记录，本质是**修改了一个 16KB 页的字节内容**。
- 只要修改了页，InnoDB 就会为这次页修改产生 redo（本文记作 **redo A**）；修改业务数据页产生 **redo B**。
- 提交时 `redo log fsync` 落盘的是**整个 redo log buffer**——里面**既有 redo B，也有 redo A**。

**所以不是"undo 没落盘"，而是"undo 记录的新增内容跟着 redo A 一起落盘了；只是存放 undo 的物理页本身，跟业务数据页一样留在内存里以后异步刷"。**

为什么不能学 redo 那样单独弄一个文件、提交时把 undo 直接顺序刷下去，而非得绕一圈放在页里靠 redo 保护？三个理由：

1. **undo 页是多个事务共享的热页**：一个 16KB 的 undo 页里挨着存着很多不同并发事务的 undo 记录。T1 提交时要求刷这页，T2、T3 还在往里写新记录，刷完马上又脏，下一毫秒又得为 T4 再刷一次同一个热页，造成严重的页写冲突与随机写放大。redo 是公共顺序文件，各事务各写各的一段区间，互不干扰。
2. **直接刷页是 16KB 随机写，写 redo 是小字节顺序写**：用几行几十字节的补丁记录保护整页的修改，远比分摊刷热页便宜。
3. **已提交事务自己不再需要 undo 来保命**：T1 一旦提交就永远不会回滚它，undo 剩下的唯一价值是给别人做 MVCC 快照。真正急需 undo 的场景是"**回滚还没提交的事务**"——正常运行时 `ROLLBACK`，undo 页就在内存里热乎着直接用；万一断电重启，重放 redo A 已经把所有磁盘上落后的 undo 页修补成了断电前的完整内容，未提交事务照样拿得到完整 undo 来回滚。

### 3. 崩溃恢复闭环：先 redo 后 undo，一步都不能反

如果服务器在 T1 提交后、刷脏页前突然断电，重启时 InnoDB 做两件事（顺序不能反）：

![undo 页与数据页如何靠 redo 一起恢复](/images/mysql/fig2-redo-undo-recovery.png)

1. **先重放 redo（向前滚，Redo Phase）**：把所有未刷进数据文件的页修改重做一遍——**既修数据页，也修 undo 页**（跳过页 LSN 已大于 redo LSN 的页，丢弃不完整 MTR）。重放完，数据页和 undo 页都恢复到了断电瞬间的最新内存状态（包括所有已提交和未提交事务的修改）。
2. **再处理事务状态（事务回滚阶段，Undo Phase）**：InnoDB 检查事务系统状态/undo 链表，找出**没有提交标记的事务**（未提交事务也有 redo 和数据页修改），顺着它们的 **undo 记录链逆序**执行逆操作——把刚才重放出来的未提交修改逐一改回去。

最终磁盘与内存状态：**已提交事务的数据全部在（持久性 D），未提交事务的数据一点不剩（原子性 A）**。MVCC 的快照读在正常运行时，则只是复用这条"沿 undo 版本链找可见版本"的同一套机制，再加一层 ReadView 判断可见性。

---

## 五、binlog：为什么有了 `.ibd` 和 redo，还要 binlog

### 1. 快照 vs 流水：`.ibd` 回答不了的两个问题

`.ibd` 存的是数据**现在的状态快照**，redo 是本机**短期、循环覆盖、绑定物理页号**的急救记录。但有两件事它们俩都干不了：

#### 用途一：主从复制——增量变更怎么传给另一台机器

主库有 2TB `.ibd` 数据，每秒几千次写入，要从库实时同步：

- 你**不能直接实时拷 `.ibd` 文件**给从库——里面有刚改一半还没提交的脏页、未回滚的中间状态，拷过去就是一堆不一致的物理页。
- 就算用 XtraBackup 等工具安全拷了一份全量初始化从库，**之后每天的新变更**也不可能反复重传 2TB 文件。
- **binlog 只把每次提交的变更流水推过去**，体积小、可排序、可断点续传（记录位点 file + position 或 GTID），从库晚到几个小时只要旧 binlog 还没清理就能追平。

#### 用途二：时间点恢复（PITR）——误删数据时 `.ibd` 也"变坏了"

设想：

```text
周一 03:00：做了全量备份（当时磁盘状态快照）
周二 10:00：程序员执行了 DELETE FROM account WHERE 1=1（忘写 WHERE 条件）
```

此时看 `.ibd`：**里面存的就是"刚被删光的最新状态"**。因为事务提交后脏页会被正常刷盘、redo 也会重放最新状态，undo 里的旧版本也在 purge 后清掉了——`.ibd` 不会替你保留周一的快照。

恢复方法 = **全量备份 + binlog 增量重放**：

1. 把周一 03:00 的全量备份恢复到一台机器上（回到周一 03:00 状态）；
2. 找到周一 03:00 到**周二 09:59:59** 之间的全部 binlog（跳过 10:00 那条删库事件），按顺序重放——相当于把中间 30 小时的真实业务写入快进重播一遍，在事故前一秒停下。

这就是为什么生产环境不仅要求开 binlog，还要求 **binlog 异地归档备份**（放到别的机器或对象存储）：如果 binlog 只跟数据盘放在一起，磁盘一起坏掉，PITR 一样断粮。

#### 为什么不能用 redo 代替 binlog 干这两件事？

| 维度 | redo log | binlog |
|---|---|---|
| 保存时长 | **固定容量环形文件**，循环覆盖（往往只够最近几十分钟） | 滚动新建文件，可长期保留归档（7 天、30 天） |
| 内容粒度 | **物理**：`space_id + 页号 + 页内偏移` | **逻辑**：`表 + 主键 + 列值`（ROW 格式）或 SQL |
| 能否在别的机器/备份上重放 | **不能**：别的库数据行不在同一个页号偏移，直接打物理补丁会改错页 | **能**：按逻辑行/主键重放，与物理页位置无关 |
| 是否含未提交数据 | 含（改页时写 redo，不管事务是否已提交） | **只记录提交的事务** |

一个简单判别法帮你记住"谁是物理、谁是逻辑"：**把这条日志拿到另一台机器上执行，能不能还原业务数据？** binlog 说"把 id=1 的 balance 改成 100"可以；redo 说"改第 128 页偏移 67 的字节"到别的库就改错行了——所以 **binlog 是逻辑日志，redo 是物理日志**。

### 2. binlog 的三种格式与 ROW 主流地位

通过 `binlog_format` 控制：

| 格式 | 记什么 | 优点 | 缺点 |
|---|---|---|---|
| `STATEMENT` | 原始 SQL 语句 | 日志量小、可读性好 | 遇到非确定性函数（`UUID()`、`NOW()`、`RAND()`）或无主键表更新，从库重放结果可能与主库不同 |
| **`ROW`（默认推荐）** | 实际改动的**行前后镜像值**（`WHERE` 找旧行 → `SET` 写新值） | **绝对精确可复制**，主从行内容严格一致，冲突可定位到具体行 | 批量改 100 万行会产生 100 万条行变更，**日志体积大** |
| `MIXED` | 默认 STATEMENT，遇到不安全函数自动切 ROW | 折中方案 | 特殊边界场景复杂，生产为稳妥多数直接用 ROW |

ROW 格式下有个非常实用的优化：**从库按主键找行**，不需要像 SQL 那样重新走优化器做全表扫描（前提是表有主键/非空唯一索引）。另外可以用 `--slave-rows-search-algorithms`（新版本由内部 hash scan 自动处理）缓解无主键表 ROW 复制慢的问题，但根上还是要给表建主键。

binlog 是二进制文件，用官方工具 `mysqlbinlog` 解析成可读文本（后面实验部分有具体命令）。

### 3. `sync_binlog`：决定 binlog 的 fsync 频率

与 `innodb_flush_log_at_trx_commit` 对应，`sync_binlog` 控制 binlog 从 OS Page Cache 刷到磁盘的时机：

- **`sync_binlog = 1`（默认）**：每次组提交把 binlog write + fsync，最安全；
- **`sync_binlog = 0`**：只 write 到 OS Page Cache，什么时候 fsync 全交给操作系统；
- **`sync_binlog = N`**：每积累 N 次组提交才 fsync 一次。

**一个容易答错的细节**：`sync_binlog = 0` 或 `N` 时整机断电，**主库本身的 InnoDB 数据不一定丢**（它有 redo 兜底），真正丢的是**磁盘上 binlog 比 InnoDB 实际提交的数据少了一截**——后果是**从库收不到这段 binlog 永久少数据、用 binlog 做 PITR 恢复少了一段变更**。所以它服务的是"下游复制与恢复的正确性"，跟 redo 保护"主库本地数据"的定位不同。

---

## 六、内部 XA 两阶段提交：redo 与 binlog 怎么对齐

### 1. 不做 2PC 会出什么乱子

redo 在 InnoDB 引擎层，binlog 在 Server 层——两份日志分开写，提交中途断电会出现"一个写了一个没写"：

- 假如先写 redo 并提交 InnoDB，再写 binlog：在写完 redo 后、写 binlog 前断电 → 主库重启靠 redo 恢复了这笔事务（主库数据有），但 **binlog 里没有 → 从库永远没有这笔数据**，PITR 也恢复不出它。
- 反过来先写 binlog 再写 redo：binlog 落盘后 redo 没写成，主库恢复时没这笔数据，但从库已经收到并执行了——还是主从不一致。

### 2. 三步时序与"崩溃裁决"

InnoDB 用**内部 XA（Internal XA）两阶段提交**把两份日志绑成一个原子整体，每笔事务带一个唯一的 **XID**：

![内部 XA 两阶段提交的三个阶段与崩溃裁决](/images/mysql/fig3-internal-2pc.png)

1. **PREPARE（准备）**：InnoDB 把本事务的 redo fsync 落盘，并在 redo 中标记为 `prepare` 状态、写入 XID。此时事务还没正式对外提交。
2. **写 binlog**：Server 层把该事务事件（带同一个 XID）写入 binlog 并（`sync_binlog=1` 时）fsync 落盘，多个并发事务在这里**组提交（Group Commit）**合并刷盘。
3. **COMMIT（提交）**：InnoDB 在 redo 里写入 `commit` 标记，释放行锁，事务正式对外可见，返回客户端成功。

**细节追问：第 3 步的 commit 标记不 fsync 就返回客户端，断电丢了怎么办？**

答案是**不用额外 fsync**。因为重启做崩溃恢复时，对处于 `prepare` 状态的 redo 事务，InnoDB 会拿着它的 XID 去 binlog 里查：

- **binlog 里查得到这个 XID** → 说明阶段 2 已经完整落盘了 → **替它补做 commit**（主库数据补齐，且 binlog 本来就有它，主从依然一致）；
- **binlog 里查不到这个 XID** → 说明没走到 binlog 落盘 → **用 undo 回滚这个未完整提交的事务**。

既然丢了 commit 标记也会在恢复时被"情况 A"补齐成一模一样的结果，就没必要为它多等一次昂贵的磁盘 fsync。

### 3. 两阶段提交可选吗？默认值是什么？

- **是否可选**：只要 **binlog 开启（`log_bin = ON`）**，InnoDB 的内部 XA 2PC **自动开启且必须执行**——普通 `BEGIN ... COMMIT` 就是，不需要加 `XA` 关键字。
  - MySQL 5.6/5.7 曾有一个参数 `innodb_support_xa`（默认 ON），**MySQL 8.0 已彻底移除该参数**，内部 XA 永远启用、不可关闭（因为关了就等于默许主库与 binlog 数据分裂）。
  - **什么时候不走 2PC**：把 binlog 整个关掉（`log_bin = OFF`）——没有第二份日志要协调，InnoDB 直接提交，连 prepare 阶段都省掉。
- **区分内部 XA 与显式/外部 XA**：内部 XA 是 InnoDB 与自身 binlog 的对齐，用户无感；显式外部 XA（`XA START 'x1' ... XA PREPARE ... XA COMMIT`）用于跨多个存储引擎或多个独立数据库实例的分布式事务协调，那是另一层机制。
- **生产标准默认组合（"双 1"）**：`innodb_flush_log_at_trx_commit = 1` + `sync_binlog = 1` + 内部 2PC 默认开启。虽然单次事务要经历两次 fsync（prepare 一次、binlog 一次），但组提交让几百个并发事务**共享这几次 fsync**，摊薄到单事务上的成本很低；如果把 `innodb_flush_log_at_trx_commit` 设为 2、`sync_binlog` 设为 0/大 N，虽然吞吐更高，但默认的前提就是你能接受主从故障切换时的少量数据丢失或做额外补偿。

---

## 七、relay log：从库为什么需要自己的"中转日志"

### 1. 为什么不能从库直接读主库 binlog 直接改数据？

假设从库 SQL 线程直接连主库读 binlog、一边收一边改本地数据，会有两个问题：

- **网络抖动卡住数据应用**：网络一抖，正在执行的回放线程被迫干等网络，把回放和数据页锁一起挂住；
- **主库一断立刻崩执行状态**：回放进度和网络读取死死绑在一个连接上，没法独立重连续传。

因此 MySQL 把"接收日志"和"执行日志"拆成**两个独立线程**，中间用磁盘上的 **relay log（中继日志）** 解耦：

![主从复制数据流：主库 dump、relay log 落盘与从库本地回放](/images/mysql/fig4-replication-sync-modes.png)

主从复制经典三线程分工：

| 线程 | 所在机器 | 干什么 |
|---|---|---|
| **binlog dump 线程**（主库为每个从库连接起一个） | 主库 | 按从库请求的位点（file + pos 或 GTID）读取主库 binlog，通过网络流式推给从库 |
| **IO 线程**（复制 IO 线程） | 从库 | 连接主库、接收 binlog 事件，**追加写入本地 relay log 文件并落盘**，向主库回报接收进度（以及半同步 ACK） |
| **SQL 线程 / 并行回放 Worker** | 从库 | 从 relay log 里读取事件，按顺序（或按并行规则）在本地重新执行，执行完提交本地事务 |

relay log 跟 binlog 长得几乎一样：也是**按固定大小滚动新建的纯追加文件**（如 `relay-bin.000001` → `relay-bin.000002`），内部事件格式就是 binlog 事件。区别在于**它是消耗品**——某段 relay log 已被回放线程执行完毕且没有其他线程需要，就会被自动清理删除；binlog 则面向长期归档，不会因为你执行完就立刻删。

### 2. 最关键的一个认知：从库重放时生成的是它自己的 redo 和 undo

从库回放一条 `UPDATE` 时，**不是把主库的脏页或 redo 补丁直接刷进自己的 `.ibd`**，而是**像本地客户端执行事务一样重新执行了一遍逻辑变更**：

- 主库的 `id=1` 可能在主库 `.ibd` 的第 128 号页，但在从库 `.ibd` 里这行数据可能在第 900 号页（因为两边插入顺序、页分裂、刷脏历史并不完全相同）——所以物理 redo 直接拿过去贴页号会贴错位置；
- 从库重新执行变更时，走完整的 InnoDB 本地路径：**修改本地 Buffer Pool（本地脏页）→ 写本地 undo → 写本地 redo log buffer → 提交时本地 redo fsync**（若从库也开了 binlog 且配了 `log_replica_updates`/`log_slave_updates`，还会写**从库自己的 binlog**，供级联的下一级从库或从库本地备份使用）。

顺带一个实践注意点：MySQL 8.0.22 起官方把术语 `MASTER/SLAVE` 更名为了 `SOURCE/REPLICA`（如 `SHOW REPLICA STATUS`、`START REPLICA`、`Seconds_Behind_Source`，旧命令仍作兼容别名保留），看新版文档和旧博客时知道对应关系即可。

### 3. 并行回放与 GTID：为什么从库容易跟不上

早期单线程 SQL 回放：主库 16 个核并行写入，从库 1 个线程串行执行，大促流量一来从库延迟立刻拉到几千秒。现代 MySQL 的解法：

- **并行复制（Parallel Replication）**：`replica_parallel_workers`（8.0.27 起默认 4）配置多个 Worker 线程同时回放 relay log。哪些事务能同时执行？不能乱序改同一行，MySQL 用依赖跟踪（`binlog_transaction_dependency_tracking`：`COMMIT_ORDER` 按主库同时提交组、`WRITESET` 按修改行的主键哈希值不冲突）把可并行的事务分派给不同 Worker。
- **GTID（全局事务标识）**：`server_uuid + 递增序号` 给每个事务一个全局唯一 ID，主从切换时新主库和从库只需要比对"我执行过哪些 GTID、还缺哪些 GTID"（`Executed_Gtid_Set`），不用再人工算 binlog 文件名加字节偏移，大幅减少切主接错位的运维事故。

---

## 八、集群环境下的数据同步：异步、半同步、多数派与共享存储

传统 MySQL 集群同步传的是 **binlog（逻辑日志）**，各节点本地各自维护 redo。核心矛盾是：**主库提交时等不等从库、等几个从库、等从库做到哪一步？**

### 1. 异步复制（Asynchronous，MySQL 默认）

- **流程**：主库完成本地内部 2PC（redo、binlog 本地落盘）后**立即返回客户端提交成功**；后台 binlog dump 线程什么时候把日志推给从库、从库什么时候回放完，主库一概不等。
- **优点**：主库写入延迟最低；从库慢、网络抖、甚至从库宕机都不影响主库继续写。
- **代价（RPO > 0）**：主库刚提交了一笔钱款转账，binlog 还没来得及推给从库，主库机器彻底宕机且磁盘救不回来 → 把从库提升为新主库后，**这笔已返回客户端成功的交易在新主库上不存在**（数据丢失）。
- **另一个常见现象：主从延迟导致"刚写完就读不到"**。客户端在主库写入后立刻路由到从库查询，从库 relay log 收到了但 SQL 线程还没执行完，查询返回旧值。**异步复制保证最终一致，不保证写完立即可读（read-your-writes）**。

业务解法：对强一致读请求强制读主库（或基于 GTID 位点 `WAIT_FOR_EXECUTED_GTID_SET` / `MASTER_POS_WAIT` 让从库等到指定事务回放完再返回查询）。

### 2. 半同步复制（Semi-synchronous，半同步插件）

半同步是插件机制（官方 `semisync_source` / `semisync_replica` 插件，老版本名为 `semisync_master` / `semisync_slave`），默认 MySQL 安装并未启用，需要手动 `INSTALL PLUGIN` 并配置参数开启。

- **流程**：开启半同步后，主库的提交多一步——在 binlog 写完并同步后，**至少等 1 个开启半同步的从库发回 ACK（确认收到 binlog 并已写入本地 relay log）**，才完成最后提交并返回客户端成功（可配 `rpl_semi_sync_source_wait_for_replica_count` 要求至少 N 个从库确认）。
- **关键细节一：ACK 确认的是 relay log 落盘，不是从库 SQL 执行完**
  从库只要确认"这批 binlog 已经躺在我的磁盘 relay log 里了"，就可以发 ACK。所以**半同步防的是主库宕机丢数据（降低 RPO），不保证从库立刻查得到新数据（不消除主从延迟）**——从库 SQL 线程可能还在慢慢追 relay log。
- **关键细节二：`AFTER_SYNC` 与 `AFTER_COMMIT` 的区别（`rpl_semi_sync_source_wait_point`）**
  默认且推荐值是 **`AFTER_SYNC`**（5.7.2 起默认）：
  - `AFTER_SYNC`：主库先写完 binlog → **等从库 ACK 收到 binlog** → **再执行 InnoDB 引擎层 commit（对其他会话可见）并返回客户端**。
  - `AFTER_COMMIT`（老模式）：主库先写完 binlog → **先完成 InnoDB commit（其他客户端会话已经能读到这笔新数据了！）** → 再等从库 ACK。
  为什么 `AFTER_COMMIT` 有坑？假设等 ACK 超时降级为异步，客户端收到提交成功；而在 ACK 等到的期间别的会话已经读到了这笔数据，若随后主库宕机切换到还没收到这笔日志的从库，**这笔"别人已经读到过"的数据在新主库上凭空消失**——产生幻读。`AFTER_SYNC` 在收到 ACK 前不让任何其他会话看到这笔未提交引擎记录，规避了这个问题。
- **关键细节三：超时自动降级为异步（Silent Fallback）**
  `rpl_semi_sync_source_timeout`（默认 10000ms = 10 秒）到期后，若还没等到 ACK，主库**不会报错拒绝写入，而是自动退化为异步复制**继续提交（状态变量 `Rpl_semi_sync_source_status` 变为 `OFF`；后续从库恢复连上后会自动重新切回半同步）。
  这意味着半同步的 RPO=0 只在"超时窗口内至少一个从库成功收到"的前提下成立——**做跨机房容灾设计时，一定要监控半同步状态变量，别以为开了半同步就永远零丢失**。

### 3. MGR（Group Replication）与 InnoDB Cluster：多数派共识同步

MySQL 官方把 Group Replication 包装进 **InnoDB Cluster**（= Group Replication + MySQL Shell 管理 + MySQL Router 路由）。它不是简单的"主库发 binlog 给从库"，而是组内基于 **Paxos 变体协议**的成员间共识：

- **多数派决定提交**：一个事务要提交，必须获得组内**过半数节点**同意（N 个节点容忍 F 个故障的条件是 `N ≥ 2F + 1`；例如 3 节点集群必须至少 2 个节点同意）。只要多数派存活，任何一笔已提交事务在幸存多数派里都有副本，**宕机切主不丢已提交数据（RPO = 0）**，也不会把少数派里的旧数据误当最新——少数派节点会被自动隔离或踢出组，防脑裂。
- **写集冲突认证（Certification）**：多主模式（Multi-Primary）下多个节点可同时接受写请求。节点把并发事务的**写集（修改了哪些主键行）**在组内广播，各节点独立运行确定性的冲突检测算法：如果两个并发事务改了同一行，后一个认证不通过，在本地**直接回滚**，保证组内所有节点数据一致。
- **代价**：每次写入都多轮网络通信 + 认证开销，提交延迟明显高于异步主从，写入吞吐受组内共识速度约束；网络分区导致多数派失联时整个组不能写（CAP 中选 CP）。

### 4. 例外架构：云原生存算分离——这里传的是 redo 而不是 binlog

前面说"跨机器不能用 redo 补丁，因为页号对不上"，这在**每个节点有自己独立存储**的主从架构下成立。但 **AWS Aurora、阿里云 PolarDB** 这类云原生数据库换了一个架构前提：**主写节点和多个只读节点共享底层同一套分布式存储里的数据页**。

```text
传统存算一体主从：主库一份 .ibd，从库各自独立一份 .ibd
   → 物理页位置不同 → 只能传逻辑 binlog，各执行各的

云原生存算分离（Aurora / PolarDB）：写节点 + N 个只读节点共享底层存储页
   → 物理页本来就是同一份 → 直接传物理 redo 补丁！
```

流程变成：

1. 主写节点修改页时，把修改产生的 **redo log 写入共享日志/存储层**（不必等脏页刷盘）；
2. 通过消息把最新 LSN 推给只读节点，或把 redo 流发给存储节点；
3. **只读节点在自己本地内存里重放 redo**，把内存中的页缓存更新到对应 LSN 版本（只读节点不做业务写，自然也不用写自己的 undo/redo）。

收益是只传几十字节的物理修改补丁，网络流量比逻辑 binlog 小得多，也不用重新做 SQL 解析/优化/加锁执行，主从延迟能压到毫秒甚至亚毫秒级。这正好说明：**传逻辑日志还是传物理日志，取决于目标节点跟源节点是否共享物理页布局。**

### 5. 四种同步方案横向选型

| 方案 | 同步介质 | 主库返回客户端前等什么 | 数据丢失风险（主库灾难宕机） | 主从延迟 | 典型适用 |
|---|---|---|---|---|---|
| **异步复制** | binlog | 只等本地提交 | 有，可能丢最后未传日志 | 大促时可能秒级~分钟级 | 对延迟敏感、可容忍少量丢数据的普通读扩展 |
| **半同步复制** | binlog | 至少 1 个从库 relay log 落盘 ACK（默认超时 10s 降级异步） | 超时未降级场景下趋近于 0；降级窗口仍有风险 | **仍有**（ACK 不代表已执行） | 传统主从架构下降低切主丢数据概率 |
| **MGR / InnoDB Cluster** | 写集 + binlog（组内共识分发） | Paxos 多数派同意 + 冲突认证通过 | 多数派存活则 RPO=0 | 节点基本同步提交（仍受回放进度影响读可见） | 强一致高可用、自动故障切换、防脑裂 |
| **存算分离（PolarDB / Aurora）** | **redo log（物理补丁）** | 本地 redo 写共享存储日志层（配合存储多副本持久化） | 由共享存储多副本持久化保证，极高 | 极低（共享页 + 内存重放 redo） | 云原生读写分离、海量弹性只读扩容 |

---

## 九、动手验证：四个可以直接跑的实验与排障命令

理论讲完用实验钉死。以下命令基于 MySQL 8.0（`performance_schema` 表名在 8.0 不同小版本若有个别差异，以本机 `SHOW TABLES FROM performance_schema LIKE '%replica%'` 为准）。

### 实验 1：用 LSN 证明"redo 已落盘、脏页还没刷"

在主库开两个终端，先执行：

```sql
SHOW ENGINE INNODB STATUS\G
```

找到 `LOG` 段落记下四个数字：

```text
Log sequence number          189345600
Log flushed up to            189345600
Pages flushed up to          189301200
Last checkpoint at           189301200
```

接着分别做两件事再 `SHOW ENGINE INNODB STATUS` 对比：

1. 执行纯读 `SELECT * FROM account WHERE id = 1;` → **`Log sequence number` 基本不动**（快照读不改数据，不写 redo）；
2. 执行 `UPDATE account SET balance = balance + 1 WHERE id = 1; COMMIT;` → 观察：
   - `Log sequence number` 和 `Log flushed up to` **同步上涨几十到几百字节**（一次小修改的 redo 补丁就这么大，而非 16KB）；
   - `Pages flushed up to` **原地不动或只小幅滞后**——证明磁盘 redo 已经写到了最新位置，但脏数据页还没刷进 `.ibd`。

### 实验 2：看 binlog 里到底存了什么（ROW 格式）

先找到当前 binlog 文件名：

```sql
SHOW BINARY LOG STATUS;    -- MySQL 8.0.23+ 推荐写法；旧版本用 SHOW MASTER STATUS
```

用本机 `mysqlbinlog` 工具解析：

```bash
mysqlbinlog -v --base64-output=DECODE-ROWS /var/lib/mysql/binlog.000001 | tail -n 80
```

你会看到类似这样的输出（ROW 格式记录的是列值映射，不是 SQL 文本）：

```text
### UPDATE `test`.`account`
### WHERE
###   @1=1
###   @2='Alice'
###   @3=100
### SET
###   @1=1
###   @2='Alice'
###   @3=101
```

`WHERE` 下面是**改前旧行镜像**（供定位行和 MVCC 无关，主要用于从库精确匹配/冲突检测），`SET` 下面是**改后新行镜像**——所以 ROW 格式 binlog 本身存了前后值，连闪回工具（解析反向 `UPDATE` 的 `WHERE`/`SET`）都能基于它写出来。

### 实验 3：亲手触发一次半同步超时降级

前提：已安装半同步插件且主从当前处于半同步工作状态（`SHOW STATUS LIKE 'Rpl_semi_sync_source_status';` 返回 `ON`）。

在主库执行：

```sql
-- 把超时时间从默认 10 秒缩短到 1 秒，方便观察
SET GLOBAL rpl_semi_sync_source_timeout = 1000;

-- 在从库执行 STOP REPLICA IO_THREAD;（断开 IO 接收，制造收不到 ACK 的环境）
-- 然后回到主库写入并计时：
SELECT NOW(3);
INSERT INTO account (id, name, balance) VALUES (2, 'Bob', 200); COMMIT;
SELECT NOW(3);

-- 看状态与降级次数计数器：
SHOW STATUS LIKE 'Rpl_semi_sync_source%';
```

观察结果：这次 `COMMIT` 会比平时**多花约 1000ms**（卡在那 1 秒超时上），随后返回成功；`Rpl_semi_sync_source_status` 变为 **`OFF`**，`Rpl_semi_sync_source_tx_no_tx`（半同步超时后转为异步提交的事务计数）加 1。恢复从库 `START REPLICA IO_THREAD;` 后再写几笔，它会自动切回 `ON`。这个实验直观证明：**半同步超时的代价不是拒绝写入，而是悄悄变成异步。**

### 实验 4：主从同步延迟/断流排查清单

在从库执行：

```sql
SHOW REPLICA STATUS\G
```

重点看 6 个字段，按链路分段定位：

| 字段 | 正常值 | 异常时说明哪一段出了问题 |
|---|---|---|
| `Replica_IO_Running`（旧版 `Slave_IO_Running`） | `Yes` | `No`/`Connecting`：从库 IO 线程连不上主库、主库 binlog 被清理或网络中断 |
| `Replica_SQL_Running`（旧版 `Slave_SQL_Running`） | `Yes` | `No`：回放中报错停止（典型如主从数据不一致导致主键冲突/找不到行），看下方 `Last_Error` |
| `Seconds_Behind_Source` | `0` 或很小 | 持续增大：回放速度跟不上接收速度；为 `NULL` 往往代表 SQL 线程停了 |
| `Relay_Log_Space` | 较小 | 持续增长：relay log 接收快、回放慢，积压大量未执行中继日志 |
| `Retrieved_Gtid_Set` vs `Executed_Gtid_Set` | 两者接近或相等 | Retrieved 远大于 Executed：**网络接收没瓶颈，瓶颈在本地回放**（长事务阻塞回放、大事务单线程执行或缺并行） |
| `Last_IO_Error` / `Last_SQL_Error` | 空 | 精确报错的日志行位置，先处理它再考虑 `RESET REPLICA` 类操作 |

高频踩坑总结：

- **`Seconds_Behind_Source = 0` 不代表绝对不延迟**：回放一个大事务期间计时逻辑可能滞后刷新，最好配合业务侧定期写心跳表（heartbeat）按时间戳比对主从差距。
- **大事务从库回放放大延迟**：主库 10 秒提交完一个 500 万行的删除，从库 SQL 线程可能回放更久（且大事务是主库全部执行完才写 binlog，从库要等主库提交完才开始收到回放——天然延迟至少等于主库执行时长 + 从库执行时长）。拆小批事务是治本手段。

---

## 十、总结：把四种日志装进同一张因果网

用一个 ASCII 图收束全篇的核心流向：

```text
客户端 UPDATE ... COMMIT
        │
        ▼
InnoDB 引擎层：
  ① 先写 undo（存进 Buffer Pool 的 undo 页）── 产生 redo A
  ② 再改数据页（存进 Buffer Pool 的数据页，变脏）── 产生 redo B
        │
        ▼
内部 XA 两阶段提交（log_bin=ON 默认开启）：
  【Prepare】redo A + redo B ──fsync──► redo log 文件（环形循环，LSN 递增）
  【Binlog 】事务逻辑事件     ──fsync──► binlog 文件（长期保留，sync_binlog 控制）
  【Commit 】redo 写 commit 标记，释放锁，返回成功（数据页和 undo 页稍后异步刷脏）
        │
        │ 集群同步时，传的是 binlog（不是 redo！）
        ▼
主库 binlog dump 线程 ──网络推送──► 从库 IO 线程 ──写入──► 从库本地 relay log（磁盘）
                                                              │
                                                              ▼
                                              从库 SQL / 并行 Worker 线程重放
                                              ├─ 修改从库自己的 Buffer Pool
                                              ├─ 生成从库自己的 undo 与 redo（本地落盘）
                                              └─ 已执行完的 relay log 段被自动清理
```

最后用四组对照锁死记忆，避开所有常见混淆：

| 容易混的点 | 正确结论 |
|---|---|
| redo 是逻辑还是物理？ | **物理逻辑日志**：定位物理页号+偏移，记录页修改补丁；binlog 才是逻辑日志（主键+行值） |
| 事务提交时为什么只刷 redo 就够持久？ | 脏数据页没刷盘没关系，提交后同一实例其他线程读 Buffer Pool 就能读到新值；断电重启靠 redo 把数据页和 undo 页都重放恢复 |
| undo 提交时不刷盘会丢吗？ | **不会**：undo 页的新增修改也写了 redo（redo A），提交时随 redo 一起 fsync 落盘了；未提交事务回滚用的是恢复后的 undo |
| 半同步能保证"写完主库立刻读从库是新值"吗？ | **不能**：半同步只保证至少一个从库的 **relay log 落盘**，不保证从库 SQL 线程已经回放完；它防丢数据，不防主从延迟 |

一句话收尾：**redo 保证这台机器断电后能爬起来接着干（持久性），undo 保证改错了或未提交能倒回去（原子性）并提供历史版本（MVCC），binlog 把已提交的变更编成逻辑流水发往外部（复制与 PITR），relay log 让从库先落袋为安再从容消化；而两阶段提交与同步策略，就是在性能和"丢不丢数据"之间选择你愿意付出的代价。**

下一篇预告：[《MySQL 02：常见问题处理——Online DDL、增量同步与集群一致性》](/2027/01/02/2027-01-02-mysql-02-common-issues-online-ddl/)。Online DDL 单独作为一篇展开：表结构变更期间 DML 为什么不长时间锁表、row log 与外部 binlog 增量同步各自追什么、以及最后的"无锁切换"为什么仍需要短暂加锁。
