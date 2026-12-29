---
title: MySQL 03：事务与隔离性——ACID、MVCC 与锁的实现机制
date: 2027-01-09 16:45:00
series: MySQL 深入笔记
categories:
  - 技术
tags:
  - MySQL
  - InnoDB
  - 事务
  - MVCC
  - 锁
description: 一篇打通 MySQL 事务与隔离性：ACID 各自由什么机制落地（纠正原子性靠 WAL 的常见误区）、undo 回滚原理、四档隔离级别多会话实验、MVCC 三件套（隐藏列、undo 版本链、ReadView）与可见性判定、MDL 元数据锁与意向锁与行锁三层体系、间隙锁与临键锁退化规则、MVCC 防幻读的边界以及死锁排查实战。
---

> 这是「MySQL 深入笔记」系列的第三篇。前两篇 [《日志体系与集群同步》](/2026/12/26/2026-12-26-mysql-01-logs-replication/) 与 [《常见问题处理：Online DDL》](/2027/01/02/2027-01-02-mysql-02-common-issues-online-ddl/) 讲了 redo、undo、binlog 以及变更期间如何用 row log 追增量。其中 undo log 一直扮演"管回滚和 MVCC"的双重角色，这一篇就把它彻底展开：事务的 ACID 四性分别由什么实现？四档隔离级别到底差在哪？MVCC 不加锁为什么能隔离？更新时普通查询为什么不阻塞？以及为什么 InnoDB 在 RR 下也不能保证 100% 没有幻读？全篇坚持用可运行的多会话 SQL 实验和因果链说话。

---

## 一、事务是什么：从转账问题看 ACID 的真实分工

事务（Transaction）是数据库操作的**最小逻辑工作单元**：一组 SQL 要么作为一个整体全部生效，要么全部撤销，不能只做一半。

经典转账案例：Alice（id=1，余额 1000）给 Bob（id=2，余额 500）转 200 元：

```sql
START TRANSACTION;
UPDATE account SET balance = balance - 200 WHERE id = 1;  -- Alice: 1000 → 800
UPDATE account SET balance = balance + 200 WHERE id = 2;  -- Bob:    500 → 700
COMMIT;
```

如果执行完第一句后系统断电或程序异常退出，没有事务的话 Alice 凭空少了 200 元。ACID 就是为了杜绝这类问题定义的四个属性。

### 先纠正一个流传很广的误区：原子性 A 主要靠 WAL 吗？

很多资料说"原子性通过 redo log / WAL 实现"，这不准确。先把四个特性各自的落地机制摆出来：

![ACID 四性在 InnoDB 中的实现分工](/images/mysql/acid-implementation-overview.png)

| 特性 | 核心机制 | 一句话因果 |
|---|---|---|
| **A：原子性（Atomicity）** | **undo log 为主**，redo 辅助崩溃恢复；MVCC/锁保证未提交不可见 | 中途失败或回滚时，undo 里存着修改前的旧值，按逆序执行反向操作退回原点；没提交成功的修改对别的快照读不可见 |
| **I：隔离性（Isolation）** | **MVCC（普通快照读）+ 锁机制（当前读与写）**，由隔离级别调节 | 普通读通过 ReadView 读对应快照版本不加行锁；写和加锁读通过行锁/间隙锁互斥排队 |
| **D：持久性（Durability）** | **redo log + WAL（预写日志）**，配合内部 XA 2PC 与双 1 | 提交时先强制 `fsync` redo 顺序日志，数据脏页稍后异步刷盘；断电后用 redo 重放恢复已提交修改 |
| **C：一致性（Consistency）** | **不是单一模块，而是最终目标** | 由 A、D、I 加上主外键/唯一/非空等约束以及应用层业务规则共同保证 |

WAL（Write-Ahead Logging，预写日志）的本职是：**"数据页刷盘之前，日志必须先落盘"**——它是为了解决"提交时同步刷多个随机数据页又慢又容易撕裂"的问题，让数据页可以安全地留在内存里稍后异步刷，所以它是**持久性（D）**的支柱。原子性（A）真正负责"做错了能撤回"的凭据是 **undo log**（01 篇讲过：undo 也存在页里，undo 页的修改由 redo 保护，所以 redo 在崩溃恢复里间接保护了回滚凭据，但它不是直接执行回滚的主角）。

### 事务控制与几个容易忽略的边界

```sql
START TRANSACTION;          -- 或 BEGIN;（注意：BEGIN 开始事务不代表立刻建立 ReadView！）
SELECT ... ;
COMMIT;                     -- 提交：内部走 XA 两阶段提交（redo prepare fsync → binlog fsync → commit）
ROLLBACK;                   -- 回滚：用 undo log 把本事务的所有修改逆操作撤销

SAVEPOINT sp1;              -- 保存点：可以 ROLLBACK TO SAVEPOINT sp1; 只回滚到指定点，不用退掉整个事务
```

两个重要工程事实：

1. **`autocommit` 默认是 1（开启）**：每条单独执行的 DML 语句如果不包在 `BEGIN` 里，执行完会自动提交。MySQL 客户端里"忘了加 `BEGIN` 直接执行 UPDATE 然后发现回滚没用"是最常见的新手事故。
2. **DDL 会触发隐式提交（Implicit Commit）**：事务还没结束时执行了 `CREATE TABLE`、`ALTER TABLE`、`DROP TABLE` 等 DDL，MySQL 会先**自动提交当前事务**再执行 DDL。所以别指望把 `ALTER TABLE` 包在 `BEGIN...ROLLBACK` 里回滚（DDL 本身的回滚靠 MySQL 8.0 原子 DDL 的崩溃恢复机制，跟业务事务 `ROLLBACK` 不是一回事）。另外 `START TRANSACTION` 隐式提交前一个未结束的事务。

---

## 二、原子性深入：一次 ROLLBACK 时 InnoDB 到底做了什么？

以一张主键为 `id` 的表执行以下事务（最后执行 `ROLLBACK`）为例：

```sql
BEGIN;
INSERT INTO account (id, name, balance) VALUES (10, 'New', 500);
UPDATE account SET balance = balance - 100 WHERE id = 1;
DELETE FROM account WHERE id = 2;
ROLLBACK;
```

事务执行期间，每一步修改**都是真实写进了 Buffer Pool 里的数据页（脏页）的**（不是先攒在内存里不执行）。之所以能"回滚"，是因为改之前先写了对应的 undo 记录。InnoDB 回滚时**按 undo 记录的逆序（后进先出）逐条执行逆操作**：

| 原操作 | 修改时的物理动作 | ROLLBACK 时的逆操作（undo 怎么救场） |
|---|---|---|
| **INSERT** `id=10` | 在聚簇索引插入一行新记录，`trx_id` 设为本事务 ID，产生 insert undo（只记主键） | **按主键 `id=10` 把这行物理删除**（插入前它根本不存在） |
| **UPDATE** `id=1` 的余额 | 修改数据页里的余额值，生成 update undo（记被改列旧值 1000）并更新 `roll_pointer` | **按主键找到这行，把 balance 改回旧值 1000**，恢复 `roll_pointer` |
| **DELETE** `id=2` | **不是立刻物理删除！** 只是把行头 `info_bits` 里的删除标记（delete-mark）置为 1，记 update undo | **找到打了删除标记的行，把删除标记清回 0** 即可 |

由此引出了 InnoDB 的一个重要事实：**`DELETE` 语句本身比想象快是因为第一步只打了个标记，真正物理清除要等后台 purge 线程（见第四章）。而 `ROLLBACK` 一个插入/修改了 500 万行的大事务，需要逆序逐条做反向 DML、重新加行锁、甚至又产生大量新的 redo/undo——所以大事务回滚往往比它正向执行还要慢好几倍！** 这也是为什么线上说"千万别一把删几千万行，小批量分批删、出问题也好控制"的底层原因。

此外，未提交事务的数据虽然已经在 Buffer Pool 脏页里，**为什么别人普通查询看不到？** 因为 InnoDB 的**原子性边界由"可见性"守护**：在提交前，这行的 `DB_TRX_ID` 指向未提交事务，别人的 ReadView 认为它不可见，会自动沿 `roll_pointer` 去 undo 链读旧值（详见第四章 MVCC）。如果崩溃重启时事务还没提交，InnoDB 在崩溃恢复末尾用磁盘上恢复好的 undo 把这部分已刷入 `.ibd` 的未提交修改**全部回滚掉**——持久性和原子性配合得严丝合缝。

---

## 三、并发带来的三大异常与四档隔离级别

多个事务并发读写同一张表，如果隔离不严会出现三种典型异常：

- **脏读（Dirty Read）**：读到了另一个事务**尚未提交**的修改（对方一回滚，你读的就是假数据）。
- **不可重复读（Non-Repeatable Read）**：同一事务内**两次读同一行**，中间被别的事务 **UPDATE / DELETE 并提交**了，结果不同。
- **幻读（Phantom Read）**：同一事务内**两次按同一范围查询**，中间被别的事务 **INSERT 并提交**了新满足条件的行，结果集多出了行（行集合变了）。

> 区分口诀：**不可重复读侧重"同一行的内容被改了"，幻读侧重"结果集的行成员变了"。**

### 统一实验准备

```sql
CREATE TABLE account (
  id INT PRIMARY KEY,
  name VARCHAR(20),
  balance INT NOT NULL
) ENGINE = InnoDB;

INSERT INTO account VALUES (1, 'Alice', 100), (2, 'Bob', 200);
```

查看与设置隔离级别（`SET SESSION` 对当前已开启事务不生效，影响之后新开启的事务）：

```sql
SELECT @@transaction_isolation, @@global.transaction_isolation;
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
-- 可选：READ UNCOMMITTED / READ COMMITTED / REPEATABLE READ / SERIALIZABLE
```

| 隔离级别 | 脏读 | 不可重复读 | 幻读（InnoDB） | 底层一句话 |
|---|---|---|---|---|
| `READ UNCOMMITTED`（RU） | 会出现 | 会出现 | 会出现 | 不加锁、不判 ReadView，直接读最新行 |
| `READ COMMITTED`（RC） | 解决 | 会出现 | 普通快照读会出现 | **每条 SELECT 生成新 ReadView** |
| `REPEATABLE READ`（RR，默认） | 解决 | 解决 | 纯快照读不出现；混用当前读特殊场景可见 | **一事务一份 ReadView** + 当前读加临键锁 |
| `SERIALIZABLE` | 解决 | 解决 | 解决 | 普通 SELECT 自动变成加共享锁 `FOR SHARE`，读写互斥 |

下面用 **Session A、Session B** 两个终端按序号交错执行看实际现象。

### 1. READ UNCOMMITTED：脏读现场

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
```

| 顺序 | Session A | Session B | 现象 |
|---|---|---|---|
| 1 | | `BEGIN; UPDATE account SET balance=200 WHERE id=1;`（未提交） | B 把 100 改成 200，持有行 X 锁 |
| 2 | `SELECT balance FROM account WHERE id=1;` → **200** | | **A 读到了未提交的 200（脏读）** |
| 3 | | `ROLLBACK;` | B 回滚，真实余额回到 100 |
| 4 | `SELECT balance FROM account WHERE id=1;` → **100** | | A 上一步读的是根本不存在的假数据 |

### 2. READ COMMITTED：解决脏读，挡不住不可重复读

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
```

| 顺序 | Session A | Session B | 现象 |
|---|---|---|---|
| 1 | `BEGIN;` | `BEGIN; UPDATE account SET balance=300 WHERE id=1;` | B 改未提交 |
| 2 | `SELECT balance FROM account WHERE id=1;` → **100** | | B 没提交，A 读旧值 100（**无脏读**） |
| 3 | | `COMMIT;` | B 提交 |
| 4 | `SELECT balance FROM account WHERE id=1;` → **300** | | 同一事务内第二次读同一行，值变了（**不可重复读**） |
| 5 | `COMMIT;` | | |

### 3. REPEATABLE READ：默认级别的两面性

```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
```

- **纯快照读（无幻读、无不可重复读）**：A `BEGIN;` 后第一次 `SELECT * FROM account WHERE id > 0`（读到 id=1,2）→ B `INSERT (3,'C',300); COMMIT;` → A 再执行同一条普通 SELECT **仍然只有 id=1,2**。第二次普通 SELECT 复用老 ReadView，新插入行的 `DB_TRX_ID` 对老 ReadView 不可见。
- **混用当前读的幻行（RR 的边界）**：A 普通 `SELECT * FROM account WHERE id=4`（空集）→ B `INSERT id=4` 并 `COMMIT` → A 执行 `UPDATE account SET balance=888 WHERE id=4`（**成功更新 1 行**）→ A 再普通 `SELECT * FROM account WHERE id=4` **查到了 id=4**！为什么？因为 `UPDATE` 是**当前读**，必须基于最新已提交数据修改，把 B 刚提交的行改到了自己事务下，所以随后再普通 SELECT 就能看见它（自己的事务 `DB_TRX_ID` 对 ReadView 可见规则里的 `creator_trx_id` 判定可见）。
- **纯当前读加锁（临键锁挡插入）**：A 执行 `BEGIN; SELECT * FROM account WHERE id BETWEEN 10 AND 20 FOR UPDATE;`（空结果也加锁）→ B 执行 `INSERT INTO account VALUES (15,'E',150);` → **B 被阻塞挂起**！直到 A `COMMIT` 释放锁，B 才能插入成功。这就是 RR 在当前读下用**临键锁锁间隙**防幻读的直观体现。

### 4. SERIALIZABLE：读写互斥串行排队

```sql
SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE;
```

| 顺序 | Session A | Session B | 现象 |
|---|---|---|---|
| 1 | `BEGIN; SELECT * FROM account WHERE id=1;`（普通 SELECT 自动加 S 共享锁） | | 返回 100 |
| 2 | | `BEGIN; UPDATE account SET balance=500 WHERE id=1;` | **B 阻塞！** 与 A 的 S 锁冲突 |
| 3 | `COMMIT;` | B 的 UPDATE 立刻执行成功 | A 释放锁后 B 才改得动 |

SERIALIZABLE 把 MVCC 的自由快照读退化成锁互斥，并发度最低，生产极少使用。

---

## 四、MVCC 深入：不加锁的普通 SELECT 为什么能隔离并发写？

MVCC（Multi-Version Concurrency Control，多版本并发控制）的核心思想是：**不给读操作上锁，而是给每行数据保留多个历史版本，让每个读事务根据自己的 ReadView 去读"自己该看的那个版本"。** 它的最大红利就是——**普通读不阻塞写，写也不阻塞普通读**。

### 1. 第一件套：行格式里的隐藏列

InnoDB 的聚簇索引叶子行里，除了你的业务字段和主键，还藏着三个系统字段：

| 隐藏列 | 大小 | 作用 |
|---|---|---|
| `DB_TRX_ID` | 6 字节 | **最近一次修改（或插入）这行的事务 ID**。每改一次，这个值就更新为当前事务的 ID |
| `DB_ROLL_PTR` | 7 字节 | **回滚指针**：指向这行上一次旧版本对应的 **undo log 记录**在 undo 页中的地址 |
| `DB_ROW_ID` | 6 字节 | 隐藏的聚簇主键计数器——仅当表没有显式主键也没有合适的 `UNIQUE NOT NULL` 索引时才用来建聚簇索引（见普通二级索引讨论） |

### 2. 第二件套：undo log 串起来的版本链

每次修改一行数据，InnoDB 在改数据页之前先把旧值写进 undo 记录，新行的 `DB_ROLL_PTR` 指向这条新 undo；下一次再改时，新的旧值 undo 的指针再指向前一次的 undo……于是形成一条按时间从新到旧排列的链表：

```text
聚簇索引数据页（当前行，在 Buffer Pool 里）        undo 页里的历史版本链
┌───────────────────────────────┐          ┌──────────────────────────┐
│ id=1, balance=300             │ roll_ptr │ id=1, balance=200        │ roll_ptr
│ DB_TRX_ID = 40（最后改它的事务）│ ───────► │ trx_id = 30（产生这版的） │ ───────► ... → 最早的 balance=100
└───────────────────────────────┘          └──────────────────────────┘
```

注意 undo 里记录的 `trx_id` 是**生成那个版本的事务 ID**（即那一次修改是谁做的），用来判断"那个版本是谁在什么时间点提交的"。

### 3. 第三件套：ReadView（读视图）

ReadView 是 InnoDB 在某个时刻为快照读拍的一张"**此刻事务世界快照**"的结构体，包含 4 个关键字段：

| 字段 | 含义 |
|---|---|
| `m_ids` | 生成 ReadView 这一刻，**系统中所有活跃（已开启但还没提交）事务的 ID 列表**（不含纯读事务，主要是活跃读写事务） |
| `min_trx_id` | `m_ids` 里最小的 ID（**最小活跃事务 ID**） |
| `max_trx_id` | **下一个即将分配给新事务的 ID**（即当前最大事务 ID + 1，是个上水位线，不包含 `max_trx_id` 本身） |
| `creator_trx_id` | **创建这张 ReadView 的事务自己的 ID**（自己改的数据自己当然能看见） |

**可见性判断算法**（拿到链条上一个版本的 `trx_id`，对照自己的 ReadView）：

```text
1. trx_id == creator_trx_id（是自己事务改的）         → 【可见】
2. trx_id < min_trx_id（在拍快照之前就已提交的老版本） → 【可见】
3. trx_id >= max_trx_id（在我拍快照之后才开启的新事务） → 【不可见】→ 顺着 roll_ptr 去下一个旧版本再判
4. min_trx_id <= trx_id < max_trx_id（夹在中间不确定）：
      在 m_ids 列表里吗？
      ├─ 在  → 说明拍快照时它还没提交 → 【不可见】→ 找下一个旧版本
      └─ 不在 → 说明拍快照时它早已提交 → 【可见】
```

### 4. 实战图：两张 ReadView 在同一时刻读出不同版本

下面这张图用一个具体例子演示完整判定过程。链上版本从新到旧分别是 `trx_id = 40（balance=300，未提交）`、`30（balance=200，已提交）`、`20（balance=150）`、`10（balance=100）`。同一时刻两张不同的 ReadView 读出不同结果：

![MVCC 版本链与两张 ReadView 的可见性判定](/images/mysql/mvcc-version-chain-readview.png)

这张图也直接解释了**为什么 RR 和 RC 只差一个 ReadView 生成时机**：

| 隔离级别 | 普通 SELECT 的 ReadView 策略 | 效果 |
|---|---|---|
| `READ COMMITTED`（RC） | **每次 SELECT 都新生成一张 ReadView** | 别人后提交的数据，下一次 SELECT 的新 ReadView 就能看到了 → 不可重复读 |
| `REPEATABLE READ`（RR） | **事务第一次普通 SELECT 时生成一张，后续一直复用** | 哪怕别人后来提交了，在这张老 ReadView 里它依然"未出现" → 可重复读 |

> 小技巧：如果希望 RR 事务在开启瞬间就固定快照（而不是等第一条 SELECT），用 `START TRANSACTION WITH CONSISTENT SNAPSHOT;`。注意 `BEGIN` 本身不会生成 ReadView，是在第一条普通快照 SELECT 执行时才生成——如果你 `BEGIN` 后没查，别人插入提交了，你第一条普通 SELECT 生成的 ReadView 依然能看到别人提交的插入。

### 5. 快照读 vs 当前读：一定要分清的两条路

| | 快照读（非锁定读） | 当前读（锁定读） |
|---|---|---|
| 典型 SQL | 普通 `SELECT ...`（RU/RC/RR 下） | `SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`（旧 `LOCK IN SHARE MODE`）、`UPDATE`、`DELETE` |
| 走什么机制 | MVCC（不加行锁） | **加锁**（行 S/X 锁、临键锁/间隙锁） |
| 读到什么版本 | ReadView 规则允许的历史/当前版本 | **总是读最新已提交版本**，然后加锁 |

**为什么当前读不能用历史快照改？** 因为如果允许 `UPDATE` 拿旧快照改，就会造成**丢失更新（Lost Update）**：A 在快照里看到 `balance=100`，与此同时 B 刚提交把它改成了 200；A 如果按旧快照算 `100+50=150` 覆盖回去，B 刚充的 100 元就凭空消失了。所以写和加锁读必须看最新版本、加锁排队。

### 6. 直接回答高频问题：A 正在 UPDATE 某行未提交，B 普通 SELECT 会阻塞吗？

**在 RC / RR 下：完全不阻塞！** 过程是这样的：

1. A 的 `UPDATE` 已经把这行在 Buffer Pool 里改成了新值（比如 300），挂上了行 X 锁，`DB_TRX_ID` 设为 A 的 ID，`roll_ptr` 指向存旧值 100 的 undo；
2. B 的普通 `SELECT` **根本不去申请行锁**，直接从 Buffer Pool 拿到这行；
3. 发现 `DB_TRX_ID` 属于未提交事务 A（不可见）→ 顺着 `roll_ptr` 到 undo 页里取出 `balance=100` 的旧版本返回。

普通 SELECT 只在两种常见情况下会"等锁/阻塞"：
- 你主动写了 `FOR SHARE` / `FOR UPDATE`（变成加锁读，要按锁兼容规则排队）；
- 隔离级别调到了 **`SERIALIZABLE`**（普通 SELECT 被强制改写成加共享锁读）；
- 表是 **MyISAM**（非事务引擎没有 MVCC 行级体系，写时表锁读阻塞）。在 InnoDB RC/RR 下普通快照读永远不碰行锁。

### 7. 版本链谁来清理：purge 线程与长事务灾难

undo 里的历史版本不是无限留着的。每条 update undo 在提交后依然可能被别人做 MVCC 读用到，直到后台 **purge 线程**确认：**"当前系统中已经没有任何活跃的 ReadView 需要读到这个历史版本了"**，它才会把旧 undo 记录清掉（并顺便把打了删除标记的 delete 行真正物理删除）。

由此引出**线上最经典的事务坑——长事务导致 undo 暴涨、磁盘撑爆**：
只要有一个事务开启 RR 后做了一次快照读、然后长时间不提交（比如报表查询跑半小时、或程序忘了关连接事务挂了一夜），它的老 ReadView 就钉住了 `min_trx_id` 下界。在它之后发生的**所有事务**产生的旧版本 undo，purge 都不敢删（因为无法保证长事务不会回头顺着版本链读到它们）。于是 undo 表空间和数据页版本链一路膨胀，读写链遍历越来越长，最终拖垮整个实例。

**黄金实践**：事务要短小精悍，事务内**严禁**做远程 HTTP/RPC 调用、文件 IO 或人工确认（把 RPC 放在事务外）；及时 commit，监控 `information_schema.innodb_trx` 里 `TIME_TO_SEC(TIMEDIFF(NOW(), trx_started))` 过大的事务。

---

## 五、锁体系实现：从 MDL、意向锁到行锁的三层结构

前面说当前读靠"锁"，InnoDB/MySQL 的锁不是只有行锁，而是**从上到下三层协同**的。执行一条 `UPDATE account SET balance=... WHERE id=1`，会依次加三层锁：

```text
第 1 层（Server 层）  ：表级 MDL 元数据锁   → 保护表结构不被 DDL 改掉
第 2 层（InnoDB 层）  ：表级意向锁 IS / IX → 给"表上有行锁"挂预告牌，协调行锁与表锁
第 3 层（InnoDB 层）  ：索引记录上的行锁   → S/X 行锁、Gap / Next-Key 锁，真正锁住数据行
```

### 1. 第一层：MDL 元数据锁（Metadata Lock）——表级还是库级？

日常 CRUD 和 `ALTER TABLE` 拿到的 MDL 是**表级**的（锁对象绑定到 `库名.表名`，`OBJECT_TYPE = 'TABLE'`）。但 MDL 是 Server 层的一套元数据锁框架，也能锁别的对象：`SCHEMA`（库级，`DROP DATABASE` 等）、`GLOBAL`（全局级，`FLUSH TABLES WITH READ LOCK` 全库只读锁）、`TABLESPACE`、函数/存储过程等。通过 `performance_schema.metadata_locks` 的 `OBJECT_TYPE` 列能直接看到这些粒度。

**表级 MDL 的主要锁类型与兼容关系**（为什么 SELECT 和 UPDATE 不互斥？）：

| 操作 | 获得的 MDL 类型 | 本质 | 互相兼容情况 |
|---|---|---|---|
| 普通 `SELECT` | `SHARED_READ` | 共享锁 | 与多个读兼容，与 DML 的 `SHARED_READ_WRITE` 也兼容 |
| `INSERT / UPDATE / DELETE` | `SHARED_READ_WRITE` | **共享锁**（名字带 WRITE 但它是共享的！） | **多个并发 DML 之间互相兼容**，具体冲突交给 InnoDB 行锁去管 |
| Online DDL 主阶段 | `SHARED_UPGRADABLE` | 可升级共享锁 | 主阶段允许并发读写，收尾时升级 |
| DDL 提交阶段 / 普通排他 DDL | **`EXCLUSIVE`** | **排他锁** | **与任何其他 MDL 都冲突** |

**为什么 MDL 锁会引发线上"一卡全卡"（公平锁队列）？**
1. 事务 1 执行了 `SELECT * FROM t` 后**没提交事务**——注意：**MDL 随事务生命周期释放，不是 SELECT 语句执行完就释放！** 所以 `SHOW PROCESSLIST` 里显示 `Sleep` 的空闲连接照样死死攥着 MDL；
2. 会话 2 执行 `ALTER TABLE t ADD COLUMN ...` 到收尾要升级 `EXCLUSIVE` MDL → 跟会话 1 冲突，进入锁队列 `PENDING`；
3. 会话 3 执行最简单的普通 `SELECT`（本来跟会话 1 兼容）——但 MySQL 为了防止排他请求被源源不断的新共享请求"饿死"，规定**排在排他请求后面的新请求不能插队** → 会话 3 也被堵在会话 2 后面！
4. 结果：一张表的读写瞬间全部排队卡死，`State` 显示 `Waiting for table metadata lock`。

**查询工具**：`SELECT * FROM sys.schema_table_lock_waits\G`（MySQL 8.0，直接给出 `blocking_pid`、`blocking_query` 和建议的 `sql_kill_blocking_connection`）。

### 2. 第二层：意向锁（Intention Lock）——什么时候加？加在哪？

意向锁是 **InnoDB 引擎层的表级锁**（不要跟上面的 Server 层 MDL 混淆），它不由用户显式指定，而是**在你给某一行加行锁之前，自动在整张表上先加好**：

| 你要加的行锁 | 自动先在表上加的意向锁 | 触发 SQL |
|---|---|---|
| 行级共享锁 S | **IS（意向共享锁）** | `SELECT ... FOR SHARE`（`LOCK IN SHARE MODE`） |
| 行级排他锁 X | **IX（意向排他锁）** | `INSERT`、`UPDATE`、`DELETE`、`SELECT ... FOR UPDATE` |

- 普通快照 `SELECT` 不加行锁，**也不会加意向锁**。
- 加锁顺序：**先表级意向锁 → 再拿到行级锁**。释放跟随事务提交/回滚，不是语句执行完就放。

**意向锁存在的目的——让加表级锁的冲突判断变成 O(1)**：
假设一张表 1000 万行，事务 A 锁了 `id=500` 的 X 行锁（表上自动有 IX 锁）。此时事务 B 想加一把**表级 X 锁或 S 锁**（锁全表）。如果没有 IX 锁，B 得遍历 1000 万行挨个看有没有行锁；有了 IX 锁，B **只看一眼表头挂着 IX 牌**就知道"表里有行被加了 X 锁"，直接排队，不用扫任何一行。

**意向锁兼容性矩阵**（最关键的点是：**IS 与 IX 互相兼容，所以意向锁之间从不互斥，只拦真正的表级 S/X 锁**）：

| 已持有 ↓ / 申请 → | IS | IX | 表级 S | 表级 X |
|---|---|---|---|---|
| **IS** | 兼容 | 兼容 | **兼容** | 冲突 |
| **IX** | 兼容 | **兼容**（两人改不同行可并发） | 冲突 | 冲突 |
| **表级 S** | 兼容 | 冲突 | 兼容 | 冲突 |
| **表级 X** | 冲突 | 冲突 | 冲突 | 冲突 |

注意第 1 行第 3 列：**你加了行 S（表上是 IS），别人加"表级 S"（整表读锁）依然允许**；只有别人要加跟你冲突的表级 X（或你持 IX 时别人加表级 S）才被意向锁拦下。意向锁本身从不直接阻塞任何行锁，行锁之间的冲突由行锁自己管。

### 3. 第三层：行级锁（Record Lock / S / X）——锁的是索引，不是物理行

- 共享锁 S（读锁）与排他锁 X（写锁）：S 与 S 兼容；S 与 X、X 与 X 互斥。
- **InnoDB 的行锁加在索引记录上**：走主键 `WHERE id=1` 加的是聚簇索引里那条索引项的锁。
- **警惕"无索引 UPDATE 近似锁全表"**：如果 `UPDATE` 的 `WHERE` 列没有索引（比如 `WHERE name='Alice'` 且 `name` 没索引），InnoDB 无法通过索引精确定位这一行，只能扫描聚簇索引，导致加锁范围大幅扩大（扫描过程命中行保留锁），其他会话更新/加锁读其他行大面积阻塞。**但即便在这种极端情况下，普通快照 `SELECT` 依然不阻塞**（MVCC 不看行锁脸色）。

### 4. 间隙锁（Gap Lock）与临键锁（Next-Key Lock）：RR 防当前读幻读的核心

在 `REPEATABLE READ` 下，普通 SELECT 用 MVCC 防幻读，而当前读（`FOR UPDATE` / `UPDATE` / `DELETE`）靠锁范围来防"别人往范围里插新行"——这就是间隙锁和临键锁的主场。

- **记录锁（Record Lock）**：锁某一条索引记录本身（点锁 `[20]`）。
- **间隙锁（Gap Lock）**：锁两条索引记录之间的**开区间 `(10, 20)`**——不锁 10、不锁 20 这两条行本身，只禁止别人往缝里插值。
- **临键锁（Next-Key Lock）**：`Gap Lock + Record Lock`，锁**左开右闭区间 `(10, 20]`**——锁了 `(10,20)` 的空隙，**同时锁住右端点 `20` 这条记录本身**（左端点 `10` 依然不锁）。

![记录锁、间隙锁与临键锁区间数轴对比](/images/mysql/record-gap-nextkey-locks.png)

**为什么 RR 默认以临键锁为基本单位，而不是间隙锁？** 因为如果只锁 `(10, 20)` 空隙，右端点 `20` 这行本身没锁住，别人可以并发 `UPDATE` 或 `DELETE` 掉 `20` 这行——范围查询的数据本身就动掉了。所以 InnoDB 默认用临键锁把"区间 + 右边界行"一起锁上，并针对特定情况做**退化优化**（即上图中下半部分表格）：

1. **主键 / 唯一索引等值查询且查到记录**：`WHERE id = 20 FOR UPDATE` → **退化为记录锁**，只锁 `20` 这一行（主键唯一，别人不可能再插第二个 20，最省锁）。
2. **主键 / 唯一索引等值查询但没查到**：`WHERE id = 15 FOR UPDATE`（表里有 10、20、30）→ **退化为间隙锁**，只锁 `(10, 20)` 空隙（没行可锁，但要防别人插入 15；注意此时 `10` 和 `20` 这两行本身不锁，别人更新它们不受影响）。
3. **非唯一普通索引等值查询查到记录**：`WHERE a = 20 FOR UPDATE` → **锁临键锁 `(10,20]` 并向右多锁一个间隙到下一个不同值 `(20,30)`**。因为 `a` 不唯一，别人完全可能再插一条 `a=20` 进来（无论是排在现有 20 前面还是后面），两边空隙都得防。
4. **范围查询（`<`、`>`、`BETWEEN`）**：按临键锁 `(前一条记录, 当前扫描记录]` 一段段拼起来锁——**左开右闭最容易让人算错边界，看下面专门澄清**。

#### 临键锁最反直觉的两个边界问题（很多人在这里栽跟头）

**问题 A：`WHERE id >= 20 FOR UPDATE` 锁得住 20 吗？为什么区间不是 `(20, +∞)`？**

假设索引里有 `10、20、30`：
- **`20` 锁得住，而且锁得很死！** 临键锁里的"左开右闭 `(a, b]`"指的是 **B+ 树里的相邻索引记录关系**：`a` 是 `20` 在索引里的**前一条记录（即 10）**，不是 SQL 里写的数字 20！包裹 `20` 的临键锁格子是 `(10, 20]`，20 在右端 `]` 里面 → 锁住！
- **为什么第一小段是 `(10, 20]` 而不是直接从 `(20, ...)` 开始？** 因为 InnoDB 加锁是**游标踩在一条记录上就给这条记录套一个固定模具（本条记录 + 它前面的间隙）**：游标第一脚踩在 `20` 上套上 `(10,20]`，第二脚踩在 `30` 上套上 `(20,30]`，第三脚踩到末尾 Supremum 伪记录套上 `(30,+∞]`——三段拼起来总效果是锁了 `(10, +∞]`（`10` 本身没锁，从 `10` 后面的缝隙开始一直锁到无穷）。
- **多锁 `(10,20)` 这段前间隙有什么用？** 在非唯一索引里它是刚需！假设索引列 `a` 允许重复，当前有一条 `(a=20, 主键id=50)` 的记录，别人并发插入一条 `(a=20, 主键id=30)`——因为 `a` 相同比主键，`id=30` 更小会排在 `(20,50)` **前面**（落在 10 和 20 之间的区域）！它同样满足 `a >= 20`，如果只锁 `20` 往后就会漏插幻行。锁上前面的间隙能连这种"插到队伍左前侧"的同值情况一并防住。

**问题 B：`WHERE id > 20 FOR UPDATE`（严格大于）呢？**
游标跳过 20 直接落在 `30` 上，第一个套上的临键锁区间是 `(20, 30]`——此时 `20` 恰好是区间的**左端点 `(`**，左开！所以 **`id=20` 这行本身不会被锁住**（别人还能改 `id=20`）。一句话：**别拿 SQL 数字去套"左开"，要去 B+ 树上找"游标前一条索引记录"——条件包含的值是右端点 `]`，条件严格大于排除掉的值恰好站在左端点 `(`。**

#### 一个反直觉补充：间隙锁之间是兼容的

事务 A 在 `(10,20)` 加了间隙锁，事务 B 也能在 `(10,20)` 加间隙锁——**两个间隙锁互不冲突同时存在**。那它们是怎么防住插入的？因为别人执行 `INSERT` 往这个空隙插新行时，需要先申请一个 **插入意向锁（Insert Intention Lock）** 表明插入位置意图——**插入意向锁与间隙锁冲突**，于是插入被阻塞。目的不是独占空隙，而是所有想往空隙里插的人都得等。

### 5. RC 为什么很少用间隙锁？

`READ COMMITTED` 隔离级别本身不要求防幻读，所以 InnoDB 在 RC 下把当前读加锁大幅简化成了**记录锁 Record Lock**（除唯一性约束冲突检查、外键检查等少量特殊场景保留间隙锁外，绝大多数范围修改只锁实际命中的行）。这也解释了为什么高并发业务选 RC 时死锁率和锁等待往往更低。

---

## 六、MVCC + 锁协同：为什么 MVCC"挡不住"幻读？

面试里常被问："RR 不是用 MVCC 吗，为什么还有幻读？" 先把前提摆正：

**MVCC 在 RR 下纯普通快照读场景【完全防得住幻读】。它防不住的是两种情况：① RC 下的快照读（ReadView 每次换）；② 当前读（`UPDATE` / `DELETE` / `SELECT ... FOR UPDATE`）或快照读与当前读混用。**

### 1. 本质原因：MVCC 是"挑版本的筛子"，不是"拦插入的墙"

MVCC 的工作依据只有行头的 `DB_TRX_ID` 和手里的 `ReadView`：它的决策是"**已经存在的这行记录我能不能看？不能看就去 undo 链找旧版本**"。它**不能阻止任何别的事务执行 INSERT 并提交**——新插入的行是一个全新的物理记录，什么时候 MVCC 会放行它？取决于你的规则和读法。

### 2. 场景一：RC 下为什么 MVCC 防不住幻读？

因为 RC **每次 SELECT 重新生成 ReadView**：
1. 事务 A 第一次 `SELECT WHERE id > 0` → 读到 id=1,2（此时 B 插入 id=3 还没提交，在 ReadView 的 `m_ids` 里 → 不可见）；
2. B `INSERT id=3` 并 `COMMIT`；
3. A 第二次 `SELECT WHERE id > 0` → **新 ReadView 里 B 已不在 `m_ids` 活跃名单** → id=3 满足 `trx_id < max_trx_id` 且不在 `m_ids` → 判定已提交**可见** → A 查出 id=1,2,3！
MVCC 每一步都没判错——按 RC 规则 B 提交了就该可见；只是换 ReadView 这个动作让结果集多了一行。而 RR 固定 ReadView 不换，id=3 永远卡在老 ReadView 的 `m_ids` 里不可见，所以纯快照读没幻读。

### 3. 场景二：RR 下当前读为什么故意不让 MVCC 挡？

当前读（如 `UPDATE`）要修改数据，**必须基于最新已提交的值**——如果让它拿 T0 老快照改，就会覆盖别人刚提交的更新（丢失更新）。所以在当前读里，InnoDB **主动放宽了快照可见性规则**（只要能读最新已提交版本就拿来处理），结果自然是"看得见快照之后才插入的行"。

串起 RR 下"快照读 + 当前读混用产生幻行"的完整实验：

| 顺序 | Session A（RR） | Session B | 结果 |
|---|---|---|---|
| 1 | `BEGIN; SELECT * FROM t WHERE id=4;` → 空集（普通快照读，建 ReadView） | | A 确认没有 id=4 |
| 2 | | `INSERT INTO t(id, name) VALUES (4, 'Bob'); COMMIT;` | B 插入 id=4 已提交 |
| 3 | `UPDATE t SET name='Alice' WHERE id=4;` → **更新成功 1 行** | | UPDATE 是当前读，必须看最新数据，把 B 刚插的行改掉了（且行上的 `DB_TRX_ID` 变成了 A 自己的 ID） |
| 4 | `SELECT * FROM t WHERE id=4;` → **查到 id=4！** | | 普通快照读看到这行最新的 `DB_TRX_ID` **等于自己的 `creator_trx_id`**（规则第 ① 条"自己改的可见"）→ 于是读到了它！ |

第 4 步是点睛之笔：A 最后还是普通快照读，为什么它这次能突破老 ReadView 看到 B 插的行？因为**这行被 A 自己 UPDATE 过，`DB_TRX_ID` 变成了 A 自己的事务 ID**，触发了可见性规则第 ① 条 `trx_id == creator_trx_id`！从第一次查不到、到自己 UPDATE、再到快照读查到——完整走通了 MVCC 的规则闭环。

而如果两次都是**当前读**（两次 `FOR UPDATE`），MVCC 同样管不住别人往中间插行——只能靠**临键锁 / 间隙锁把缝隙锁死**，让 B 的 INSERT 直接阻塞插不进去，这才叫真正的当前读防幻读。

### 4. 防幻读全景矩阵

| 场景 | 是否会出现幻读 | 由什么决定/保障 |
|---|---|---|
| RC 普通快照读 | 会出现 | ReadView 每次更新，后提交的新行对第二次可见 |
| RR 纯普通快照读 | 不出现 | **MVCC 固定 ReadView** |
| RR 快照读与当前读混用 | 特殊场景可见 | 当前读基于最新修改（`DB_TRX_ID` 变自己），快照读按"自己改的可见"读到 |
| RR 纯当前读（`FOR UPDATE` / `UPDATE`） | **不出现（临键锁保障）** | **间隙锁 / 临键锁阻塞范围插入**（注意正确用索引走范围加锁） |
| SERIALIZABLE | 不出现 | 普通 SELECT 强制加锁，全互斥串行 |

---

## 七、死锁：成因、检测与排查

锁带来互斥，互斥就可能带来死锁：事务 A 持有行 1 的 X 锁申请行 2 的 X 锁，事务 B 持有行 2 的 X 锁申请行 1 的 X 锁，形成环路等待。

```sql
-- 表初始有 id=1 和 id=2 两行
-- Session A：BEGIN; UPDATE t SET v=v+1 WHERE id=1;   -- 拿到 id=1 的 X 锁
-- Session B：BEGIN; UPDATE t SET v=v+1 WHERE id=2;   -- 拿到 id=2 的 X 锁
-- Session A：UPDATE t SET v=v+1 WHERE id=2;          -- A 等 B 释放 id=2
-- Session B：UPDATE t SET v=v+1 WHERE id=1;          -- 立即触发死锁检测！
```

执行最后一步时，MySQL 几乎立刻报错（而不是傻等 50 秒超时）：

```text
ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction
```

### 死锁怎么处理？两套机制

1. **死锁自动检测（Deadlock Detection）**：InnoDB 默认开启 `innodb_deadlock_detect = ON`（维护一个事务等待图，检测到环时自动选择**代价最小的事务——通常是最新插入/更新/删除行数最少的事务——回滚掉它**来解开环，并给受害者返回 1213 错误）。
   - 注意：如果一张热点表并发极高，检测等待图本身也有性能开销，高并发压测系统有时用 `SET GLOBAL innodb_deadlock_detect = OFF` 关掉检测，改为纯靠超时解决。
2. **锁等待超时兜底**：如果关了死锁检测或没被检测出来的间接等待，靠 `innodb_lock_wait_timeout`（默认 **50 秒**）超时后报错 `1205 Lock wait timeout exceeded`——超时默认只回滚**当前这一条 SQL 语句**（除非开启 `innodb_rollback_on_timeout`），不会回滚整个事务，后续手动处理时要小心。

### 怎么查最近一次死锁与当前锁等待（MySQL 8.0 准确命令）

```sql
-- 查看最近一次死锁的详细日志（LATEST DETECTED DEADLOCK 段，看事务各自持有和等待哪把锁、回滚了谁）
SHOW ENGINE INNODB STATUS\G

-- 查看当前未提交的事务（按持续时间排序找长事务）
SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started ASC;

-- MySQL 8.0 查当前数据行锁与锁等待（注意：8.0 已把旧的 INNODB_LOCKS / INNODB_LOCK_WAITS 移除，
-- 统一迁到了 performance_schema.data_locks 与 data_lock_waits）
SELECT * FROM performance_schema.data_locks\G
SELECT * FROM performance_schema.data_lock_waits\G

-- 更人性化的视图：直接告诉你谁等谁、建议 kill 哪个连接
SELECT * FROM sys.innodb_lock_waits\G
```

> 注：上面提到的 `information_schema.innodb_trx` 中 `trx_mysql_thread_id` 就是 `SHOW PROCESSLIST` 里的 `Id`，确认可以终止后执行 `KILL <id>`（终止该会话会回滚其未提交事务）。

### 降低死锁率的工程实践

- **固定加锁顺序**：多个事务需要更新多行时，业务代码统一按主键从小到大顺序更新（上面的 AB-BA 死锁正是因为一个先锁 1 再锁 2、另一个先锁 2 再锁 1）；
- **尽量用主键/唯一索引定位更新**：走唯一索引精确命中用记录锁，避免走无索引列大范围锁行；
- **减少事务粒度与事务内耗时**：别把 RPC 调用放进事务里，缩短持锁时间；必要时开启合适的隔离级别（RC 减少间隙锁冲突）；
- **应用层做好 1213 / 1205 自动重试**：死锁被回滚的是业务某一个事务，数据库不会帮你重放——业务代码捕获到 1213 后应有有限次数的安全重试机制（前提是业务逻辑幂等）。

---

## 八、综合动手实验清单（直接在本地 MySQL 8.0 验证）

准备两个终端会话，按顺序执行验证本文核心结论：

1. **验证"普通 SELECT 不被行 X 锁阻塞"**
   - A：`BEGIN; UPDATE account SET balance=111 WHERE id=1;`（不提交）
   - B（RR 默认隔离）：`SELECT balance FROM account WHERE id=1;` → **立刻返回旧值 100，秒回不卡**；
   - B：`SELECT balance FROM account WHERE id=1 FOR UPDATE;` → **立刻卡住等待**；回 A 执行 `COMMIT;` → B 立刻返回新值 111。
2. **验证 RR 与 RC 的 ReadView 时机差异**
   - 两边 `SET SESSION TRANSACTION ISOLATION LEVEL ...` 分别设 RR 和 RC；重复"A 先 SELECT → B 改并 COMMIT → A 再 SELECT"，RR 两次一样、RC 第二次变新值。
3. **验证唯一索引未命中时的间隙锁**
   - 表中有 `id=1` 和 `id=10`；A（RR）执行 `BEGIN; SELECT * FROM t WHERE id=5 FOR UPDATE;`（查不到 id=5）；
   - B 执行 `INSERT INTO t (id) VALUES (4);` → **B 阻塞**（`(1,10)` 间隙被锁）；
   - 同时 B' 执行 `UPDATE t SET name='x' WHERE id=10;` → **B' 不阻塞**（间隙锁没锁 10 这条行本身）！这一个对比直接证明"间隙锁锁缝不锁点"。
4. **验证非唯一索引等值锁两边**
   - `name` 普通非唯一索引有 `'Tom'` 和 `'Bob'`；A `WHERE name='Tom' FOR UPDATE`；
   - 别人插入一个新的 `'Tom'`（无论排在前后）→ **阻塞**，直观感受"非唯一等值必须连右间隙一起锁"。
5. **制造一个简单死锁并观察 1213**
   按第七节 AB-BA 顺序执行，观察第 4 步瞬间报错 1213；再执行 `SHOW ENGINE INNODB STATUS\G` 查看 `LATEST DETECTED DEADLOCK` 里的 `RECORD LOCKS` 记录详情，亲手读一次锁类型（比如 `X` / `GAP` 字样）。

---

## 九、总结：一张因果网记住事务与隔离性

```text
客户端 BEGIN ... COMMIT / ROLLBACK
   │
   ├─ ACID 落地分工
   │    A 原子性：undo 逆序回滚（INSERT 删、DELETE 取消标记、UPDATE 改回旧值）+ 崩溃后 undo 回滚未提交事务
   │    D 持久性：redo log + WAL（提交刷日志、脏页异步刷、崩溃重放 redo）——01 篇主线
   │    I 隔离性：MVCC（普通快照读） + 锁（当前读/写） + 隔离级别旋钮
   │    C 一致性：前三者 + 表约束 + 业务规则共同保证的最终状态
   │
   ├─ MVCC（管普通 SELECT 快照读）
   │    三件套：DB_TRX_ID（6B）+ DB_ROLL_PTR（7B）+ undo 版本链 + ReadView（四字段）
   │    判断：自己改→可见；< min_trx_id→可见；>= max_trx_id→不可见；中间看 m_ids 名单
   │    生命周期：RC 每条 SELECT 一张新 ReadView；RR 第一次快照 SELECT 一张用到事务结束
   │    并发特性：不申请行锁 → 别人持行 X 锁 UPDATE 未提交时，普通 SELECT 从 undo 读旧值，互不阻塞
   │    清理者：purge 线程（无活跃 ReadView 需要旧版本才清 undo 和物理删行）→ 长事务让 undo 只进不出！
   │
   └─ 锁（管当前读和写）
        三层体系：Server 层 MDL（表级共享/排他元数据锁）→ InnoDB 表级意向锁 IS/IX（行锁预告牌，IX 间兼容）
                  → 行级 S/X 锁 + 间隙锁 Gap / 临键锁 Next-Key（左开右闭）
        临键锁退化：唯一命中→记录锁；唯一未命中→间隙锁；非唯一等值→左开右闭加右间隙；范围→注意多锁右端点
        死锁治理：死锁检测（回滚小事务报 1213）+ 超时兜底（innodb_lock_wait_timeout 默认 50s）
```

最后用一组对照口诀收口：

- **A 靠 undo 能撤回，D 靠 redo 断电不丢；I 看读写类型选武器，C 是目标不是单个零件。**
- **普通快照读不加行锁看 ReadView，RC 一句一换所以能重复看到新值，RR 一事务一照所以重复可读；**
- **写和加锁读走当前读必须看最新（防丢失更新），只加行锁防同行互改，要防范围幻读插行就得靠临键锁焊死空隙；**
- **线上卡死先想两件事：是不是长事务攥着老 ReadView 不放（undo 暴涨），还是长事务攥着 MDL 不放（表结构变更排队堵全表）。**

下一篇预告：[《MySQL 04：锁机制与死锁治理——锁全景、三大死锁场景与三大解法》](/2027/01/16/2027-01-16-mysql-04-locks-deadlock-solutions/)。把锁机制单独拆透：从 Server 层 MDL、意向锁到行锁与临键锁的全景梳理，重点拆解线上最常见的三大死锁场景（AB-BA 顺序、WHERE 没走索引、大事务长事务）与一一对应的三大工程解法，并讲透死锁日志读法和正确的业务重试姿势。
