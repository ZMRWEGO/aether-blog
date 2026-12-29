---
title: MySQL 04：锁机制与死锁治理——锁全景、三大死锁场景与三大解法
date: 2027-01-16 16:45:00
series: MySQL 深入笔记
categories:
  - 技术
tags:
  - MySQL
  - InnoDB
  - 锁机制
  - 死锁
description: 系统梳理 MySQL 的 MDL、意向锁、行锁与临键锁全景，拆解三大最常见死锁根因（AB-BA 加锁顺序、WHERE 未走索引、大事务长事务）及一一对应的三大工程解法，并补齐进阶死锁暗坑、死锁日志读法与正确的业务重试姿势。
---

上一篇 [《MySQL 03：事务与隔离性——ACID、MVCC 与锁的实现机制》](/2027/01/09/2027-01-09-mysql-03-transaction-isolation-acid-mvcc-locks/) 里我们讲过：**普通快照读和写互不阻塞靠的是 MVCC，一旦进入“当前读”和写操作（`UPDATE` / `DELETE` / `INSERT` / `SELECT ... FOR UPDATE`），真正出来维持秩序的就是锁。**

锁一多，线上最让人头大的事故就来了——**死锁（Deadlock）**。很多团队遇到死锁的第一反应是“把超时时间调短一点”或者“重试一下”，结果死锁日志隔三差五还是刷屏。事实上，线上绝大多数业务死锁都逃不出三个经典场景：

1. **AB-BA 问题**：两个事务以相反顺序锁定同一批资源；
2. **WHERE 语句没走索引导致大范围锁定（俗称“锁表”）**：改一行却锁住一大片不相干的行；
3. **大事务、长事务**：锁的行多、攥的时间久，把冲突窗口拉得无限长。

对应的治理药方也是三句最朴素的话：

1. **统一加锁顺序**；
2. **WHERE 语句必须走索引**；
3. **事务短、小、干净**。

这一篇我们就先把锁机制全景理清，再把这「三大问题 ↔ 三大解法」掰开揉碎配上演示 SQL，最后补齐进阶死锁暗坑、死锁日志读法和正确的业务重试代码。

---

## 一、锁机制全景：先分清“谁在哪一层锁住了谁”

说到锁，新手最容易混成一团：MDL、意向锁、行锁、间隙锁……它们根本不在同一层。MySQL 的锁体系严格分成两大层级：

![MySQL 锁机制全景：两个层级与三层锁](/images/mysql/lock-system-overview.png)

### 1.1 Server 层：MDL 元数据锁（管“表结构能不能变”）

MDL（Metadata Lock）锁的不是表里的数据，而是**表的定义（元数据）**。只要访问一张表，Server 层就会先拿 MDL：

- `SELECT` 拿 `MDL_SHARED_READ`（SR）；
- `INSERT` / `UPDATE` / `DELETE` 拿 `MDL_SHARED_READ_WRITE`（SRW）。

**第一个关键认知：SR 和 SRW 都是共享锁（Shared），彼此兼容！** 名字里虽然带个 `WRITE`，但多个事务同时 `UPDATE` 同一张表，MDL 层完全不互斥——大家互不干扰，真正互斥的是后面 InnoDB 的行 X 锁。

**第二个关键认知：MDL 随事务释放，而不是随语句释放。** 哪怕你 `autocommit=1`，只要显式 `BEGIN` 了一个事务跑了一句 `SELECT`，这句 `SELECT` 早就执行完了，MDL 依然攥在手里，直到 `COMMIT` 或 `ROLLBACK`。

而 DDL（如 `ALTER TABLE`）收尾阶段需要拿 **`MDL_EXCLUSIVE`（排他锁）**，它与一切锁互斥。由此引出线上最经典的“锁表”事故：

```text
会话 A：BEGIN; SELECT * FROM orders WHERE id = 1;   -- 事务没提交，攥着 MDL_SHARED_READ 不放
会话 B：ALTER TABLE orders ADD COLUMN ext VARCHAR(32); -- 等 MDL_EXCLUSIVE，状态变成 Waiting for table metadata lock
会话 C：SELECT * FROM orders WHERE id = 2;          -- 新请求也排在 B 后面！
会话 D：SELECT * FROM orders WHERE id = 3;          -- 全部排队，连接池迅速打满！
```

注意：MDL 队列是**公平排队**的，后面新来的 `SELECT` 哪怕拿的是共享锁，也不能插队绕过正在排队等 `EXCLUSIVE` 的 DDL（为了防止 DDL 被活活饿死）。这就是“一个小查询没关事务，最后把整张表卡死”的真相。

### 1.2 InnoDB 表级：意向锁（IS / IX，行锁的“预告牌”）

既然行锁在引擎层，表锁也在引擎层有兼容问题：事务 A 给第 10 行加了 X 锁，事务 B 想 `LOCK TABLES t WRITE`（锁整表），B 怎么知道表里有没有行被锁了？总不能让 B 把几万行逐行检查一遍吧。

InnoDB 的办法是在加行锁之前，先自动在表上加一个**意向锁**：

- 加行 S 锁前，先加 **IS（意向共享锁）**：告诉别人“我想锁某些行来读”；
- 加行 X 锁前，先加 **IX（意向排他锁）**：告诉别人“我想锁某些行来改”。

判断表锁和行锁冲不冲突，只看**表头意向锁**就行：

| 表锁申请 \ 已有意向锁 | IS | IX |
| :--- | :---: | :---: |
| **表级 S 锁** | 兼容 | **冲突**（有行被 X 锁，不能给你整表读锁） |
| **表级 X 锁** | **冲突** | **冲突** |

所以记住一句话：**IS 和 IX 之间永远互相兼容，改不同行的事务永远不会被意向锁卡住；意向锁只用来挡住“粗暴的整表锁”。** 普通快照 `SELECT` 连 IS 都不加（走 MVCC）。

另外提一句自增锁（`AUTO-INC`）：它是自增主键生成值时的表级锁，MySQL 5.7+ / 8.0 默认 `innodb_autoinc_lock_mode=2`（交错模式）下简单 `INSERT` 只在分配瞬间加极轻的互斥量，只有批量预分配大小不确定的 `INSERT ... SELECT` 才容易拿较重的表级 AUTO-INC 锁。

### 1.3 InnoDB 行级：S / X 与三种范围形态

行锁加在**索引记录**上，基础模式只有两种：

- **S（共享读锁）**：S 与 S 兼容，S 与 X 互斥；
- **X（排他写锁）**：与 S、X 全部互斥。

而在 RR（REPEATABLE READ，可重复读）隔离级别下，行锁还有三种“范围形态”（承接第 03 篇）：

| 锁形态 | 区间含义（假设已有记录 10、20、30） | 通俗理解 |
| :--- | :--- | :--- |
| **Record Lock**（记录锁） | 只锁记录本身，如 `[20]` | 锁某一行数据 |
| **Gap Lock**（间隙锁） | 纯开区间，如 `(10, 20)` | 不让别人往缝里插新行 |
| **Next-Key Lock**（临键锁） | 左开右闭，如 `(10, 20]` | 记录锁 + 前面那段间隙锁，RR 默认加锁单位 |

此外还有 **Insert Intention Lock（插入意向锁）**：它不是传统意义上的“锁”，而是 `INSERT` 真正插进间隙前向引擎“报到”的排队标记。**它和 Gap Lock 冲突，但多个事务之间的插入意向锁彼此不冲突**（前提是插入主键不重复），这也是后面“间隙锁死锁”的根源。

### 1.4 行锁什么时候加、什么时候放？（回应几个高频疑问）

很多人以为 `BEGIN` 一开启，或者写了一句 `WHERE id IN (1, 2)`，两行锁瞬间就一起加好了。错，遵守**两阶段锁协议（2PL）**的 InnoDB 是这样的：

1. **BEGIN 时不加任何行锁**，只标记事务开始；
2. **语句执行到、游标扫到哪一行，才给那一行加锁**。一条 SQL 更新 100 行，也是边扫边逐行加锁，直到整条语句执行完；
3. **语句执行完锁也不放**，必须等到整个事务 `COMMIT` 或 `ROLLBACK` 才统一释放。

这直接解释了我们之前聊过的两个问题：

- **普通 `SELECT`（不加 `FOR UPDATE` / `FOR SHARE`）是快照读，走 MVCC，不加任何 S/X 行锁**。所以事务 A 更新 id=1 没提交，事务 B 普通 `SELECT` 照样秒回不阻塞，读到的是 undo 链里的旧版本。
- **`CASE WHEN` 批量更新不会“原子地同时锁住两行”**：

  ```sql
  UPDATE account SET balance = CASE id WHEN 1 THEN 90 WHEN 2 THEN 110 END WHERE id IN (1, 2);
  ```

  它依然是一条语句里游标**逐行扫描、逐行加 X 锁**，先扫到谁先锁谁。但它和拆成两条 SQL 相比有两个好处：① 中间没有客户端网络往返和业务代码停顿，两步加锁间隔极短，别人很难插进来反向拿锁；② 如果优化器选择按主键扫描，多个并发执行相同 `CASE WHEN` 的事务加锁顺序天然趋同。所以**合并成一条 SQL 能减少交错窗口，但不能保证绝对不死锁**（优化器也可能走别的索引扫描），根治仍要靠后面的“统一加锁顺序”。

### 1.5 把口语里的“锁表”拆成三件完全不同的事

工作中大家说“锁表了”，其实是三种情况，危害和现象天差地别：

| 口语“锁表” | 真实加的锁 | 普通快照 SELECT 会不会卡？ | 根因 |
| :--- | :--- | :---: | :--- |
| **① 真·锁死全表（含查询）** | MDL `EXCLUSIVE` 排队堵塞 | **会卡！** 所有操作全排队 | 长事务占着 MDL + DDL 等排他 MDL，或显式 `LOCK TABLES ... WRITE` |
| **② 大范围行锁（俗称锁表）** | 大量 Record / Next-Key X 锁 | **不会卡**（MVCC 读旧版本），但改数据/加锁读全卡 | `UPDATE`/`DELETE` 的 `WHERE` 没走索引，全表扫描加锁 |
| **③ 显式表锁** | `LOCK TABLES t WRITE` / 表级 S/X | 视 READ/WRITE 而定 | 业务手动执行了 `LOCK TABLES`（存储过程或老代码偶见） |

**线上排查时第一件事就是分清楚是①还是②**：看 `SHOW PROCESSLIST` 里的 `State`——如果是 `Waiting for table metadata lock`，那是 MDL（问题①）；如果是 `Updating` 卡住不动，多半是大范围行锁等待（问题②）。

---

## 二、死锁是怎么发生的，InnoDB 怎么“断案”

死锁成立的四个经典必要条件：**互斥、持有并等待、不可剥夺、循环等待**。前三条在行锁模型里都是常态（X 锁天然互斥、事务持锁等锁、别人不能抢你的锁），所以 InnoDB 破死锁基本只抓第四条——**打破循环等待**。

### 2.1 等待图（wait-for graph）

把每个事务看成一个节点，A 等 B 手里的锁就画一条有向边 `A → B`：

- 没有环：只是普通的锁等待，慢慢排队总会轮到，不用干预；
- **出现了环**：说明大家都在等一个永远不可能轮到的人，不死不休，必须杀掉一个事务来破局。

### 2.2 两把“断案锤”：1213 死锁检测 与 1205 锁等待超时

InnoDB 处理死锁有两种机制，报错码和**回滚范围完全不同**，这一点面试和实战都极其重要：

| 对比项 | ERROR 1213（死锁检测） | ERROR 1205（锁等待超时） |
| :--- | :--- | :--- |
| 触发方式 | `innodb_deadlock_detect=ON`（默认开），加锁等待时自动检测等待图有环 | 等锁时间超过 `innodb_lock_wait_timeout`（默认 **50 秒**） |
| 报错信息 | `Deadlock found when trying to get lock; try restarting transaction` | `Lock wait timeout exceeded; try restarting transaction` |
| 回滚范围 | **回滚【整个事务】**（选回滚代价最小的那个事务牺牲，通常看修改行数/undo 量） | 默认 `innodb_rollback_on_timeout=0`：**只回滚当前报错的那一条 SQL，事务仍然开着，之前拿的锁也还在！** |
| 速度 | 毫秒级发现，立即报错 | 慢，往往要等满 50 秒；而且普通锁排队（非死锁）也会触发它 |

**重点提醒 1205 这个坑**：报错信息里写着 `try restarting transaction`，英文翻译过来好像是“让你重新发起事务”，于是很多程序员直接重试那句 SQL，或者接着在这个事务里跑后面的 SQL。结果因为**旧事务还没回滚、旧锁还攥在手里**，业务逻辑在残缺状态下继续跑，轻则再次死锁，重则数据错乱！**所以遇到 1205，必须显式执行 `ROLLBACK`，再从 `BEGIN` 开始重跑整个业务逻辑。**（关于 `innodb_rollback_on_timeout` 的默认值验证：`SHOW VARIABLES LIKE 'innodb_rollback_on_timeout';` 默认为 `OFF`。）

---

## 三、三大常见死锁问题与三大解法（核心）

下面先用一张表跑通所有演示：

```sql
CREATE TABLE account (
  id          BIGINT PRIMARY KEY AUTO_INCREMENT,
  name        VARCHAR(32) NOT NULL,
  phone       VARCHAR(20) NOT NULL,          -- 故意不加索引/或留作隐式转换演示
  balance     INT NOT NULL DEFAULT 100,
  status      VARCHAR(16) NOT NULL DEFAULT 'NORMAL', -- 无索引字段
  create_time DATETIME NOT NULL,
  KEY idx_phone (phone)                       -- 手机号字符串索引（后面演示隐式转换失效）
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO account (id, name, phone, balance, status, create_time) VALUES
(1, '张三', '13800000001', 100, 'NORMAL', '2026-12-01 10:00:00'),
(2, '李四', '13800000002', 200, 'NORMAL', '2026-12-01 10:05:00'),
(3, '王五', '13800000003', 300, 'NORMAL', '2026-12-02 11:00:00'),
(4, '赵六', '13800000004', 400, 'FROZEN', '2026-12-03 12:00:00');
```

把下面这张全景图收藏好，三大问题与三大解法一一对应：

![三大常见死锁场景与三大解法](/images/mysql/three-deadlock-causes-solutions.png)

### 3.1 问题①：AB-BA 加锁顺序不一致 → 解法①：统一加锁顺序

#### 原理与复现

两个事务要改同样的两行数据，A 先拿 1 再拿 2，B 先拿 2 再拿 1：

| 时刻 | 事务 A（终端 1） | 事务 B（终端 2） | 锁状态 |
| :--- | :--- | :--- | :--- |
| T1 | `BEGIN;` | | A 无锁 |
| T2 | | `BEGIN;` | B 无锁 |
| T3 | `UPDATE account SET balance=balance-10 WHERE id=1;` | | A 拿到 **id=1 的 X 锁** |
| T4 | | `UPDATE account SET balance=balance-10 WHERE id=2;` | B 拿到 **id=2 的 X 锁** |
| T5 | `UPDATE account SET balance=balance+10 WHERE id=2;` | | **A 卡住**：等 B 手里的 id=2 |
| T6 | | `UPDATE account SET balance=balance+10 WHERE id=1;` | **B 也卡住**：等 A 手里的 id=1 → **成环！** |

T6 执行后几乎瞬间，其中一个终端会收到：

```text
ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction
```

收到 1213 的那个事务被 InnoDB 整体回滚，另一个事务立刻解除阻塞继续执行。

**更隐蔽的 AB-BA 变体**：单条 SQL 里如果通过不同索引扫描也可能顺序不同，但最常见的还是业务代码里的：

- 转账：A 转给 B 先锁付款人再锁收款人；B 转给 A 也先锁付款人（恰好是刚才的 B）再锁收款人 → 顺序反了；
- 批量改多行：用户传来的 `idList = [30, 10, 20]` 不排序直接循环 `UPDATE` 或拼 `IN (30, 10, 20)`（如果优化器按 IN 列表顺序驱动或二次查找）；
- 跨表交叉：方法 M1 先更新 `orders` 再更新 `inventory`，方法 M2 先扣 `inventory` 再更新 `orders`。

#### 解法①：统一加锁顺序

核心思想：**让所有事务按同一个固定顺序去申请锁，环永远画不出来。** 因为“持有并等待”链条里每个节点都在等编号比自己大的资源，不可能回头指向小号资源，数学上保证了无环（相当于破坏了循环等待条件）。

落地手段按优先级排：

1. **代码层先对主键排序（最通用）**：

   ```java
   // 批量更新前，无论前端传什么顺序，统一按主键升序
   List<Long> sortedIds = idList.stream().sorted().collect(Collectors.toList());
   for (Long id : sortedIds) {
       jdbcTemplate.update("UPDATE account SET balance = balance - ? WHERE id = ?", amount, id);
   }
   ```

2. **转账场景固定“先小号、后大号”**：不管谁转给谁，永远先锁 `min(idA, idB)` 再锁 `max(idA, idB)`：

   ```java
   long firstId  = Math.min(fromId, toId);
   long secondId = Math.max(fromId, toId);
   // 先按统一顺序把双方账户行锁住（FOR UPDATE 当前读）
   jdbcTemplate.queryForList("SELECT id, balance FROM account WHERE id IN (?, ?) ORDER BY id FOR UPDATE", firstId, secondId);
   // 检查余额、执行双向 UPDATE
   ```

3. **多表操作约定全局固定顺序**：团队规约写死，例如所有涉及订单和库存的业务，一律“先更新 `inventory` 后更新 `orders`”，写进 Code Review 检查项。
4. **单条 SQL 合并 + 明确扫描顺序（辅助手段）**：单表批量更新优先用一条 `WHERE id IN (...)` 或 `CASE WHEN` 代替循环多次 SQL，减少中间停顿；但要注意 InnoDB 是按**实际扫描的索引顺序**加锁的，若 SQL 走了非主键二级索引，锁顺序由那个二级索引的键值顺序决定——所以统一顺序时，确保大家走同一个索引访问路径。

---

### 3.2 问题②：WHERE 没走索引导致“锁表” → 解法②：WHERE 语句必须走索引

#### 原理与复现

回到前面的表，`status` 字段**没有索引**，`id` 是主键：

| 时刻 | 事务 A（终端 1） | 事务 B（终端 2） | 结果 |
| :--- | :--- | :--- | :--- |
| T1 | `BEGIN;` | | |
| T2 | `UPDATE account SET status='VIP' WHERE status='FROZEN';` | | 表里只有 id=4 满足条件 |
| T3 | | `UPDATE account SET balance=999 WHERE id=1;` | **B 卡住了！明明改的是 id=1，跟 id=4 毫无关系！** |

#### 为什么改 id=1 也会被卡？（RR 与 RC 的关键差异）

很多人以为行锁就是“只锁命中的那几行”，其实不是。InnoDB 的执行过程是：

1. **先按扫描路径加锁，再看 WHERE 满不满足**。因为 `status` 没有索引，MySQL 只能走主键**全表扫描**（`type=ALL`）。游标从聚簇索引第一行开始扫，扫到 id=1、2、3、4，每一行都先给加上锁（RR 下扫描范围还会加临键锁/记录锁）。
2. 加完锁后判断 `status = 'FROZEN'`：发现 id=1、2、3 不满足条件，但**锁已经加上了**。

- **在 RR（可重复读）下**：为了防止幻读，**扫描过但不符合 WHERE 条件的记录锁/临键锁不会释放**（直到事务提交才放）！所以全表 4 行全被锁住，连 supremum 后面的间隙也锁住了，B 改 id=1 必卡，B 连插入新行都可能卡——这就是大家说的“改一行锁全表”。
- **在 RC（读已提交）下**：InnoDB 对普通查询/写扫描有“半一致读（semi-consistent read）”和释放不匹配行锁的优化：扫描发现某行不满足 WHERE 条件时，会把它的行锁**提前释放掉**（注意：事务内之前已确认匹配的行、以及间隙以外的其他行锁规则仍按当前读处理）。所以 RC 下无索引 `UPDATE` 锁范围小很多，**但如果整张表大部分行都满足条件，照样把大片行锁住，B 照样卡！**
- **普通 `SELECT` 会不会被这个事务卡死？** 不会！只要 B 执行的是不加 `FOR UPDATE` 的普通 `SELECT`，走 MVCC 读 undo 版本，RC 和 RR 都不阻塞。真正卡的是其他事务的 `UPDATE` / `DELETE` / `INSERT` 和 `FOR UPDATE`。

#### 更坑的是：你以为走了索引，其实索引失效了！

很多时候 SQL 明明带了 `WHERE`，甚至字段也建了索引，可 `EXPLAIN` 一看还是全表扫描。下面这几个坑占了失效案例的九成：

| 失效写法 | 为什么失效 | 正确写法 |
| :--- | :--- | :--- |
| **字符串列传数字**：`WHERE phone = 13800000001`（phone 是 VARCHAR） | MySQL 规则是“字符串与数字比较时，把**字符串列**转换成数字再比”，相当于对列用了 `CAST(phone AS DECIMAL)`，**列上索引作废**！注意反过来 `WHERE int_col = '123'` 是把常量 `'123'` 转成数字，**索引不失效**。 | `WHERE phone = '13800000001'`（带上引号） |
| **列上套函数**：`WHERE DATE(create_time) = '2026-12-01'` | 对索引列做了函数计算，B+ 树存的是原始值顺序，没法直接用函数结果定位 | 改写成范围：`create_time >= '2026-12-01' AND create_time < '2026-12-02'` |
| **左模糊查询**：`WHERE name LIKE '%张'` | B+ 树按字符串前缀排序，`%` 开头不知道从哪里找起，只能全扫 | 改成右模糊 `LIKE '张%'`，或全文索引 / Elasticsearch |
| **违反最左前缀**：联合索引 `(a, b, c)` 却 `WHERE b = 1` | 索引项先按 `a` 排序，跳过 `a` 直接找 `b` 就像不查字典部首直接翻页找偏旁 | 条件带上 `a`，或给 `b` 单独建索引 |
| **字符集/ collation 不一致的隐式转换**：表是 `utf8mb4` 列，JOIN 的另一列是 `utf8mb3` 或不同 collation | 比较时发生隐式转换，被转换的那一侧索引失效 | 统一表与字段字符集和 collation |
| **优化器自己放弃索引**：条件命中行数占比太大（比如全表 100 万行，条件命中 60 万行） | 回表 60 万次随机 I/O 比全表顺序扫描还慢，优化器评估后选全表扫描 | 评估 SQL 是否合理（是否真的需要一次改 60% 的数据），不要一看到 `ALL` 就盲目加索引 |

#### 解法②：WHERE 语句必须走索引

1. **所有上线 `UPDATE` / `DELETE` 强制 `EXPLAIN` 检查**（注意 `EXPLAIN UPDATE ...` 在 MySQL 5.7+ 直接支持）：

   ```sql
   EXPLAIN UPDATE account SET status = 'VIP' WHERE status = 'FROZEN';
   ```

   重点看三列：
   - `type`：出现 **`ALL`**（全表扫描）或 **`index`**（全索引扫描）直接打回！至少要是 `range` / `ref` / `eq_ref` / `const`。
   - `key`：确认真的用上了预期索引（不能是 `NULL`）。
   - `rows`：预估扫描行数。如果 `rows` 很大而实际只想改 1 行，说明索引选择性差或写错了条件。

2. **把“函数条件”改写成“范围条件”**（如上面表格中的时间范围改写）。
3. **高危写操作加“护栏”**：生产环境强制开启 **`sql_safe_updates=1`**（禁止不带索引键条件的 `UPDATE`/`DELETE`），或者使用 `SQLINES` / 数据库审计平台（如 Archery、Yearning）做上线前 SQL 审核拦截全表更新；实在需要临时绕过可走 DBA 审批。

---

### 3.3 问题③：大事务、长事务 → 解法③：事务短、小、干净

#### 为什么大事务、长事务是死锁的“温床”

一个事务持有 5 行锁、只活 2 毫秒，跟一个事务持有 50,000 行锁、活了 30 秒，死锁概率差了几个数量级：

1. **锁集合重叠率指数级上升**：假设事务 A 随机锁了全表 1% 的行，另一个事务 B 随机锁 5 行，B 撞上一行属于 A 的概率约 5%；如果 A 锁了全表 30% 的行，B 随便更新两行就几乎必撞上 A。两个锁集合一相交，只要拿锁顺序再有点交叉，就是死锁。
2. **持锁时间拉长并发交错窗口**：短事务锁 2ms 就放了，别人想插进来拿锁都没机会；长事务把锁攥 30 秒，这期间成百上千个并发事务进来拿锁、交叉等待，早晚凑出一个环。
3. **事务里夹杂外部 IO，锁时间完全失控**：最经典的烂代码是在 `@Transactional` 方法里调用第三方支付接口、RPC 服务、发 HTTP 请求、甚至让用户去支付页面付完钱回调后再提交（夸张案例真实存在）。外部服务抖动 3 秒，数据库里的行 X 锁和 MDL 就被你白白攥着 3 秒。
4. **回滚代价大 + 副作用连锁**：大事务一旦因为死锁被选中回滚（或本身执行慢），几千上万行 undo 回滚又耗时又占 I/O；同时长事务还会让 ReadView 长期不推进导致 undo 膨胀（history list 暴涨）、长期占用 MDL 阻塞 DDL（回到第一节的 MDL 排队堵全表）。

#### 解法③：事务短、小、干净

三个字的拆解：

- **短（时间短）——事务里只做数据库读写，严禁外部调用**：

  ```java
  // ❌ 错误示范：RPC 慢 2 秒，库存行锁和订单行锁就被多锁 2 秒
  @Transactional
  public void createOrder(OrderReq req) {
      deductStock(req.getSkuId(), req.getCount());     // 锁了库存行
      payClient.prePay(req);                           // 外部 RPC！网络一抖全表等着！
      saveOrder(req);
  }

  // ✅ 正确姿势：把 RPC 挪到事务提交之后（或用本地消息表 / MQ 异步解耦）
  public void createOrder(OrderReq req) {
      Long orderId = doCreateOrderInTx(req);           // 事务方法里只有纯 DB 操作，几毫秒提交
      mqProducer.sendCreateSuccessEvent(orderId);      // 事务提交后再发消息/调外部预支付
  }
  ```

- **小（范围小）——大事务拆小批，按主键游标翻页**：

  比如要把历史订单状态做批量迁移，一次 `UPDATE order_table SET status='ARCHIVED' WHERE create_time < '2025-01-01'` 改 500 万行，绝对是大忌（直接锁几十万行几分钟，undo 日志几个 G，回滚更难看）。改成循环小批提交：

  ```sql
  -- 每批独立一个小事务，每次只锁 500 行，提交即放锁
  UPDATE order_table SET status = 'ARCHIVED'
  WHERE status = 'PAID' AND id > #{lastMaxId} AND create_time < '2025-01-01'
  ORDER BY id ASC
  LIMIT 500;
  ```

  注意三个细节：
  ① **用 `id > lastMaxId` 游标式翻页，不要用 `LIMIT 100000, 500` 深 OFFSET 分页**（深分页每次都要先扫描并过滤前 10 万行，越翻越慢、扫过的行越多）；
  ② 每批之间 sleep 20~50ms，给其他正常业务留出抢锁和执行的窗口；
  ③ 每批单独一个事务（别把 100 个小批包在一个大 `BEGIN` 里，那等于没拆！）。

- **干净（逻辑干净）——用乐观锁减少悲观锁持有时间（非强冲突场景）**：

  如果冲突概率不高，可以不让事务长时间持 X 锁，改用 `version` 版本号乐观锁：

  ```sql
  -- 读取时普通快照读拿到 version（不加锁），真正更新时才短暂加锁
  UPDATE account SET balance = balance - 50, version = version + 1
  WHERE id = 1 AND version = #{oldVersion} AND balance >= 50;
  ```

  返回影响行数为 1 则成功；为 0 说明被别人改过了，重读重试（注意：乐观锁本质是**把冲突推迟到更新那一瞬间爆发**，适合低并发冲突场景；如果 100 个线程抢同一行库存，乐观锁会导致大量重试失败，反而不如直接 `FOR UPDATE` 或原子 `UPDATE stock = stock - 1 WHERE stock >= 1` 排队来得快——**原子减库存语句本身在 InnoDB 里就是单语句事务，自带行锁保护且无需先读后写**）。

**实战监控 SQL：定期揪出超过 10 秒的“长事务钉子户”**：

```sql
SELECT trx_id, trx_state, TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS alive_sec,
       trx_rows_locked, trx_rows_modified, trx_mysql_thread_id, LEFT(trx_query, 100) AS sql_snippet
FROM information_schema.innodb_trx
WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 10
ORDER BY trx_started ASC;
```

看到 `alive_sec` 几百秒、`trx_rows_locked` 几千行的，结合 `trx_mysql_thread_id` 用 `SHOW PROCESSLIST` 找到来源 IP 和应用，直接定位到责任人。

---

## 四、三大问题之外的进阶死锁“暗坑”

把三大问题管住，能消灭线上七八成的死锁。剩下两三成，往往是下面这几种 InnoDB 特有机制叠加出来的“暗坑”，了解一下它们的长相，遇到死锁日志时能一眼认出来。

### 4.1 间隙锁 + 插入意向锁死锁（RR 经典）

假设表里**没有 id=15** 这条记录（相邻记录是 10 和 20），隔离级别 RR：

| 时刻 | 事务 A | 事务 B | 锁状态解析 |
| :--- | :--- | :--- | :--- |
| T1 | `BEGIN;` | `BEGIN;` | |
| T2 | `SELECT * FROM account WHERE id=15 FOR UPDATE;` | | 15 不存在，退化为**间隙锁**：A 拿到 `(10, 20)` 的 Gap Lock |
| T3 | | `SELECT * FROM account WHERE id=15 FOR UPDATE;` | **间隙锁与间隙锁互相兼容！** B 也顺利拿到 `(10, 20)` 的 Gap Lock（都不阻塞） |
| T4 | `INSERT INTO account(id, ...) VALUES(15, ...);` | | A 要拿**插入意向锁**，跟 B 手里的 Gap Lock 冲突 → **A 等待 B** |
| T5 | | `INSERT INTO account(id, ...) VALUES(15, ...);` | B 也要插入意向锁，跟 A 手里的 Gap Lock 冲突 → **B 等待 A，死锁！** |

**原因**：两人都觉得“我只是锁一下缝隙防止别人插，回头我自己插”，结果缝隙锁彼此不互斥，真正插的时候都想进同一扇门，互不相让。

**解法**：能用唯一索引约束就别写“先查不存在再插入”的两步逻辑，直接裸 `INSERT` 让唯一索引去判重（撞上 `Duplicate entry` 就捕获处理或转 `UPDATE`）；或者在非必要场景不随便用 `SELECT ... FOR UPDATE` 锁不存在的键。

### 4.2 锁升级死锁：`FOR SHARE` 后 `UPDATE`、`ON DUPLICATE KEY UPDATE` 并发撞键

**场景 A**：事务 A、B 都对同一行加了 S 锁（`SELECT ... FOR SHARE` 或外键检查），接着都执行 `UPDATE` 想把 S 升级成 X。因为对方手里还有 S，谁都没法升 X → 死锁。

**场景 B**：并发执行 `INSERT ... ON DUPLICATE KEY UPDATE` 且插入的值撞上同一个唯一键。T1 先插入未提交，T2 撞唯一键冲突想给 T1 那行加 S 锁来读；T3 也撞上来加 S 锁。一旦 T1 回滚，T2 和 T3 同时拿到 S 锁，接着都要转成 X 锁去执行 `UPDATE` 分支 → T2 等 T3 放 S，T3 等 T2 放 S，死锁。

**解法**：普通插入冲突优先在代码里走“先正常 `INSERT` → 捕获 `DuplicateKeyException` → 再显式 `UPDATE`”的写法（或者重试整个事务），少用高并发下的 `INSERT ... ON DUPLICATE KEY UPDATE`；避免 `FOR SHARE` 后再改同一条数据。

### 4.3 外键约束带来的“隐身锁”

InnoDB 外键会自动帮你在子表插入/删除时去父表加 **S 锁**（校验父记录存在）。你代码里只写了一条子表 `INSERT`，死锁日志里却蹦出来一行你没操作过的父表锁记录——这就是外键在悄悄加锁。高并发互联网业务库通常**去掉数据库外键、改由应用层或分布式事务保证一致性**，既消除隐式锁死锁，也避免写操作时的跨表锁耦合。

---

## 五、死锁排查工具箱与正确的业务重试

预防做得再好，也做不到 100% 杜绝死锁，所以**“线上能查清楚 + 业务能自动恢复”**是最后一道保险。

![死锁裁决与业务重试指南](/images/mysql/deadlock-retry-guide.png)

### 5.1 第一要务：把所有死锁都记到日志里

默认情况下，`SHOW ENGINE INNODB STATUS` 里只能看到**最近一次**死锁，新死锁一来就把旧的覆盖了。生产环境务必开启：

```sql
-- 在线开启（同时建议写进 my.cnf 永久生效）
SET GLOBAL innodb_print_all_deadlocks = ON;

-- 查看错误日志文件路径
SHOW VARIABLES LIKE 'log_error';
```

开启后，**每一次**死锁的完整现场都会追加到 error log 里，配合 ELK / Loki 检索 `Deadlock found` 就能定期复盘哪些 SQL 在反复死锁。

### 5.2 读懂 `SHOW ENGINE INNODB STATUS` 的死锁段

执行 `SHOW ENGINE INNODB STATUS\G`，找到 `LATEST DETECTED DEADLOCK` 段，它固定分四块：

```text
------------------------
LATEST DETECTED DEADLOCK
------------------------
*** (1) TRANSACTION:
TRANSACTION 42129, ACTIVE 12 sec starting index read
mysql tables in use 1, locked 1
LOCK WAIT 3 lock struct(s), 2 row lock(s), undo log entries 2
MySQL thread id 101, OS thread handle ..., query id ...
UPDATE account SET balance = balance + 10 WHERE id = 2

*** (1) HOLDS THE LOCK(S):               -- 【1】事务 1 手里已经攥着什么锁
RECORD LOCKS space id 22 page no 4 n bits 72 index PRIMARY of table `test`.`account`
lock_mode X locks rec but not gap        -- 纯记录 X 锁（不带 gap 字样 = 锁行本身）
Record lock, heap no 2 PHYSICAL RECORD: n_fields 7; ...

*** (2) TRANSACTION:                     -- 【2】事务 2 正在执行哪条 SQL
...
UPDATE account SET balance = balance + 10 WHERE id = 1

*** (2) WAITING FOR THIS LOCK TO BE GRANTED: -- 【3】事务 2 在等哪把锁
RECORD LOCKS ... index PRIMARY ... lock_mode X locks rec but not gap

*** WE ROLL BACK TRANSACTION (2)         -- 【4】InnoDB 裁决：牺牲了事务 2
```

**读日志口诀：一看执行的 SQL（`query`），二看锁的是哪个索引（`index PRIMARY` 还是 `index idx_xxx`），三看锁类型**：

- `lock_mode X locks rec but not gap`：纯记录锁，说明是精确命中存在的行，优先查 AB-BA 顺序；
- `lock_mode X`（没有 `rec but not gap` 字样）或带 `locks gap before rec`：带间隙锁/临键锁，说明命中了范围条件或没命中记录，常和插入、范围更新有关；
- 结合 `space id`、`page no`、表名，再对照业务代码里这两条 SQL 的执行顺序，基本十拿九稳。

### 5.3 实时锁等待排查 SQL（MySQL 8.0）

如果是“还没死锁、但大面积卡死”的现场，用实时视图看当前谁挡着谁：

```sql
-- 1. 一键看行锁等待链（sys 库封装好，最直观）
SELECT * FROM sys.innodb_lock_waits\G

-- 2. 底层视图：谁持有锁、谁在等锁（MySQL 8.0 专属）
SELECT * FROM performance_schema.data_lock_waits;
SELECT * FROM performance_schema.data_locks WHERE OBJECT_NAME = 'account';

-- 3. MDL 元数据锁排队：谁挡着 DDL、DDL 挡着谁
SELECT * FROM sys.schema_table_lock_waits\G

-- 4. 当前还在跑的超长事务（前面给过）
SELECT * FROM information_schema.innodb_trx ORDER BY trx_started ASC;
```

> 注意：MySQL 5.7 时代的 `information_schema.INNODB_LOCKS` 和 `INNODB_LOCK_WAITS` 在 **MySQL 8.0 已被移除**，8.0 请用上面的 `performance_schema.data_locks` / `sys.innodb_lock_waits`。

### 5.4 业务重试的正确姿势（90% 的人都写错过一半）

死锁在数据库层面回滚了牺牲者，业务层面如果你不做处理，用户看到的就是一次操作失败。所以标准做法是加一层**有限次自动重试**，但必须满足四个铁律：

1. **只针对 1213（死锁）和 1205（锁超时）重试**：普通 SQL 语法错误、唯一键冲突等业务异常不要乱重试。
2. **重试前无条件先 `ROLLBACK`**：1213 回滚了整个事务，再调一次 `ROLLBACK` 是无害的（MySQL 只会返回一个警告）；而 1205 事务还开着，不调 `ROLLBACK` 就重试等于带着残锁裸奔！
3. **重试单位必须是【整个业务事务】，而不是报错的那一条 SQL**：牺牲者被回滚的是整个事务，之前执行的 10 条 SQL 修改全部作废了！如果你只重跑报错的那第 11 条 SQL，前 10 步的账就永远丢了！
4. **加随机退避抖动 + 限制重试次数 + 保证业务幂等**：
   - 两个事务刚撞完车，如果不等一下就立刻同时重试，大概率又在同一时间点撞第二次 → 每次重试前 `sleep(10~50ms 的随机值)` 错开节奏；
   - 最多重试 3~5 次，还不行就放弃并告警（说明冲突太激烈，得回去改架构或改 SQL，不能死循环）；
   - **重试的前提是整个事务内的业务是幂等的**：如果事务里调了外部接口、发了 MQ 消息、扣了第三方支付账户（没回滚的外部副作用），重试就可能重复扣款！外部副作用一定要用唯一流水号/请求号做幂等去重，或者挪到事务外。

标准重试伪代码（可直接套进 Java/Python/Go 的业务方法模板里）：

```java
int maxRetries = 3;
for (int attempt = 1; attempt <= maxRetries; attempt++) {
    try {
        // 注意：整个带事务的业务逻辑必须包在重试循环【里面】
        transactionTemplate.execute(status -> {
            doBusinessLogic(param);  // 内部 BEGIN → SQL 1 → SQL 2 → ... → COMMIT 一整段
            return null;
        });
        return; // 成功直接返回
    } catch (Exception e) {
        // Spring 等框架在捕获异常时通常已标记 rollback-only 并回滚，但保险起见确保回滚干净
        // 如果是裸 JDBC 编程，这里务必显式执行 connection.rollback()！
        boolean retryable = isDeadlockOrTimeout(e); // 判断错误码是否为 1213 或 1205（注意穿透包装异常找根因）
        if (!retryable || attempt == maxRetries) {
            log.error("事务执行失败（已重试 {} 次）", attempt - 1, e);
            throw e; // 非死锁异常或超限，直接抛给上层告警
        }
        try {
            // 随机退避 10~50ms，避免两个事务同步重试再次撞车
            Thread.sleep(10 + new Random().nextInt(40));
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw e;
        }
    }
}
```

> 裸 JDBC / 手动事务下，`catch` 块里的第一行一定要写 `try { conn.rollback(); } catch (...) {}`，把 1205 留下的未关闭事务彻底关掉。

---

## 六、总结：一张表 + 一段闭环口诀

把这一篇的内容浓缩成一张速查表：

| 三大常见死锁问题 | 一句话根因 | 一一对应的三大解法 | 工程落地抓手 |
| :--- | :--- | :--- | :--- |
| **① AB-BA 加锁顺序不一致** | 你拿 1 想要 2，我拿 2 想要 1，循环等待成环 | **① 统一加锁顺序** | 代码先对 ID 排序；转账固定 `min(id)` → `max(id)`；多表更新定死全局顺序 |
| **② WHERE 没走索引（锁表）** | 全表扫描先加锁再判断，RR 下不匹配的行锁也不放，锁一大片 | **② WHERE 必须走索引** | 上线前 `EXPLAIN` 查 `type != ALL`；警惕隐式转换/列上函数/左模糊；开 `sql_safe_updates` 护栏 |
| **③ 大事务、长事务** | 锁集合大重叠率高、持锁久并发交错多、夹杂 RPC 失控 | **③ 事务短、小、干净** | 事务内只做 DB 操作（禁 RPC/IO）；按 `id > lastMaxId` 每批 500~1000 行拆小事务；监控 `innodb_trx` |

再用四句话把整篇串起来：

- **分层看锁不迷路**：Server 层 MDL 防改表结构（共享 SR/SRW 互不挡，DDL 等 X 会排队堵死全表）；InnoDB 层意向锁只挡整表锁，行锁 S/X 加在索引上，RR 用临键锁（左开右闭）焊死范围。
- **时机记牢**：`BEGIN` 不锁行，游标扫到才逐行加锁，`COMMIT/ROLLBACK` 统一放锁；普通快照 `SELECT` 走 MVCC 不加行锁，永远别把它和加锁读混为一谈。
- **断案看码**：1213 回滚整个事务，1205 默认只回滚当前 SQL、事务还没关；死锁日志先开 `innodb_print_all_deadlocks` 留全量现场，实时卡死查 `sys.innodb_lock_waits` 和 `sys.schema_table_lock_waits`。
- **重试守铁律**：捕获 1213/1205 → 先 `ROLLBACK` → 随机退避 10~50ms → 从 `BEGIN` 完整重跑整个业务事务 → 限 3~5 次且保证幂等。

下一篇预告：回到数据本身——16KB 页内部结构、行格式（Compact / DYNAMIC 与行溢出）与 B+ 树索引的物理组织（聚簇与非聚簇、为什么联合索引遵循最左匹配、索引下推 ICP 与覆盖索引实战）。
