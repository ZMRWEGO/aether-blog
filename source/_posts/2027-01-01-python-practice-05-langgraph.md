---
title: Python 实战 05：LangGraph 有状态工作流
date: 2027-01-01 18:00:00
updated: 2027-01-01 18:00:00
categories:
  - 编程
  - Python
  - AI
tags:
  - Python 3.12
  - LangGraph
  - 有状态工作流
  - 人工审核
  - SQLite
description: 用 LangGraph 构建生成、质检、重写和人工审核流程，通过 SQLite 检查点验证关闭连接后仍能恢复中断任务。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-05-langgraph.jpg
comments: true
---

![笔记工作流沿图节点流转并在人工审核处暂停](https://img.aether.spring-smart.com/covers/python-05-langgraph.jpg)

[上一章](/2026/12/25/2026-12-25-python-practice-04-llm-api/)的一次模型调用已经能生成摘要或搜索笔记，但真实任务通常不是“一次请求就结束”：草稿可能不合格，需要重写；发布前需要人工批准；服务重启后，待审核任务也不能凭空消失。

本章使用 **LangGraph** 把流程画成图，再用 SQLite 保存检查点。最后会做一个关键实验：工作流暂停后关闭数据库连接，重新编译图，再用同一个 `thread_id` 成功恢复。

## 本章目标

完成后，你将能够：

- 区分普通函数调用链与有状态工作流。
- 用 `TypedDict` 定义图中共享的 State。
- 添加节点、固定边和条件路由。
- 用 `interrupt()` 暂停，并用 `Command(resume=...)` 恢复。
- 用 Pydantic 校验人工恢复输入。
- 使用 `SqliteSaver` 保存检查点，而不是只把状态放在内存里。
- 理解为什么中断节点恢复时会从节点开头重新执行。

> 本章代码在 Python 3.12.12、LangGraph 1.2.25、langgraph-checkpoint-sqlite 3.1.3、Pydantic 2.14.4 下实测，3 个测试全部通过。示例使用确定性的草稿函数，不消耗真实模型额度。

## 一、先画出流程，再写代码

本章流程如下：

```text
START
  → write_draft       生成草稿，attempts 加一
  → quality_check     检查长度
      ├─ 不合格且 attempts < 2 → write_draft
      └─ 其他情况             → human_review
  → human_review      暂停，等待批准或拒绝
  → finish            生成最终状态
  → END
```

状态不是某一个节点的私有变量，而是沿图传递、由节点返回值逐步更新的数据。本章 State 为：

| 字段 | 用途 |
| --- | --- |
| `source_text` | 原始笔记 |
| `draft` | 当前草稿或人工修改后的文本 |
| `attempts` | 已生成草稿的次数 |
| `passed` | 是否通过自动长度检查 |
| `approved` | 人工是否批准 |
| `final_text` | 批准后才保留的最终文本 |
| `status` | `approved` 或 `rejected` |

自动检查只用于演示流程，并不代表长度合格就等于内容正确。真实项目可以加入事实一致性、敏感信息和格式校验。

## 二、安装与目录

创建新目录并继续使用独立虚拟环境：

```bash
mkdir langgraph-notes
cd langgraph-notes
python3.12 -m venv .venv
```

激活环境：Windows PowerShell 执行 `.venv\Scripts\Activate.ps1`，macOS/Linux 执行 `source .venv/bin/activate`。然后安装：

```bash
python -m pip install \
  langgraph==1.2.25 \
  langgraph-checkpoint-sqlite==3.1.3 \
  pydantic==2.14.4 \
  pytest
python -m pip freeze > requirements.txt
```

目录只需要三个代码文件：

```text
langgraph-notes/
├── .venv/
├── workflow.py
├── demo.py
├── test_workflow.py
├── requirements.txt
└── checkpoints.db        # 演示运行后生成
```

把 `*.db`、`.venv/`、`__pycache__/` 和 `.pytest_cache/` 加入 `.gitignore`。

## 三、定义完整工作流：workflow.py

```python
from collections.abc import Callable
from typing import Literal, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt
from pydantic import BaseModel, Field


class ReviewDecision(BaseModel):
    approved: bool
    edited_text: str = Field(default="", max_length=2000)


class NotesState(TypedDict, total=False):
    source_text: str
    draft: str
    attempts: int
    passed: bool
    approved: bool
    final_text: str
    status: str


def build_graph(
    organize: Callable[[str], str],
    checkpointer=None,
):
    def write_draft(state: NotesState) -> dict:
        return {
            "draft": organize(state["source_text"]),
            "attempts": state.get("attempts", 0) + 1,
        }

    def quality_check(state: NotesState) -> dict:
        length = len(state["draft"].strip())
        return {"passed": 20 <= length <= 1000}

    def route_quality(
        state: NotesState,
    ) -> Literal["write_draft", "human_review"]:
        if not state["passed"] and state.get("attempts", 0) < 2:
            return "write_draft"
        return "human_review"

    def human_review(state: NotesState) -> dict:
        decision = interrupt(
            {
                "question": "是否批准这份笔记摘要？",
                "draft": state["draft"],
                "attempts": state["attempts"],
                "passed_automatic_check": state["passed"],
            },
            response_schema=ReviewDecision,
        )
        return {
            "approved": decision.approved,
            "draft": decision.edited_text.strip() or state["draft"],
        }

    def finish(state: NotesState) -> dict:
        approved = state["approved"]
        return {
            "final_text": state["draft"] if approved else "",
            "status": "approved" if approved else "rejected",
        }

    builder = StateGraph(NotesState)
    builder.add_node("write_draft", write_draft)
    builder.add_node("quality_check", quality_check)
    builder.add_node("human_review", human_review)
    builder.add_node("finish", finish)
    builder.add_edge(START, "write_draft")
    builder.add_edge("write_draft", "quality_check")
    builder.add_conditional_edges("quality_check", route_quality)
    builder.add_edge("human_review", "finish")
    builder.add_edge("finish", END)
    return builder.compile(checkpointer=checkpointer)
```

### 节点为什么只返回要更新的字段

`write_draft()` 不需要返回整个 State。它返回的 `draft` 和 `attempts` 会合并进当前状态。`total=False` 表示输入图时不必一次提供所有字段；但节点读取自己需要的字段前，仍要保证上游已经写入。

### 条件路由只决定下一步

`route_quality()` 不生成文本，只返回下一个节点名。这样“业务处理”和“流程转向”分开，测试也更容易定位问题。

### 人工输入也要校验

`interrupt(..., response_schema=ReviewDecision)` 声明了恢复输入的结构。恢复时传入：

```python
{
    "approved": True,
    "edited_text": "人工修改后的最终摘要。",
}
```

LangGraph 会按 Pydantic 模型处理恢复值，节点中因此可以使用 `decision.approved`，而不是完全信任一个任意字典。

> 恢复中断时，当前节点会从开头重新执行。`interrupt()` 之前不要放不可重复的扣款、发消息等副作用，也不要用宽泛的 `try/except` 把中断控制流当普通异常吞掉。需要副作用时，应把它们设计到合适的后续节点，并考虑幂等性。

## 四、运行命令行演示：demo.py

```python
import sqlite3
from uuid import uuid4

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command

from workflow import build_graph


def organize(text: str) -> str:
    # 真实项目中，这里调用第四章的大模型摘要函数。
    return "本章学习有状态工作流：生成草稿、自动检查、人工审核，最后决定是否发布。"


connection = sqlite3.connect("checkpoints.db", check_same_thread=False)
graph = build_graph(organize, SqliteSaver(connection))
thread_id = f"note-{uuid4()}"
config = {"configurable": {"thread_id": thread_id}}

paused = graph.invoke(
    {"source_text": "LangGraph 可以把多次模型调用组织成可恢复流程。"},
    config=config,
)

if "__interrupt__" in paused:
    pending = paused["__interrupt__"][0]
    print("线程编号：", thread_id)
    print("待审核内容：", pending.value["draft"])
    answer = input("批准吗？输入 y 批准，其他输入拒绝：")
    result = graph.invoke(
        Command(resume={"approved": answer.lower() == "y"}),
        config=config,
    )
    print("最终状态：", result["status"])
    print("最终文本：", result["final_text"])

connection.close()
```

执行：

```bash
python demo.py
```

输入 `y` 后，最终状态为 `approved`；其他输入会得到 `rejected`，且 `final_text` 为空字符串。拒绝并不删除草稿，便于之后审计或重新处理。

这里的 `thread_id` 是一次工作流实例的稳定标识，不是操作系统线程编号。同一实例恢复时必须使用同一个值；不同笔记任务不要共用一个线程编号。

若接入第四章，可把 `organize()` 内返回固定文本的部分替换为真实摘要调用，例如在外部创建配置和客户端后返回 `summarize_note(client, settings, text).summary`。模型异常处理与重试策略仍需保留，不能因为放进图里就自动消失。

## 五、用测试证明“跨连接恢复”，而不只是演示成功

新建 `test_workflow.py`：

```python
import sqlite3
from pathlib import Path

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command

from workflow import build_graph


def good_organizer(text: str) -> str:
    return "这是一份长度合格的笔记摘要，包含明确的主题和后续行动。"


def test_pause_reopen_database_and_resume(tmp_path: Path) -> None:
    database = tmp_path / "checkpoints.db"
    connection = sqlite3.connect(database, check_same_thread=False)
    checkpointer = SqliteSaver(connection)
    config = {"configurable": {"thread_id": "note-1001"}}

    first_graph = build_graph(good_organizer, checkpointer)
    paused = first_graph.invoke(
        {"source_text": "学习 LangGraph 的持久化和人工审核。"},
        config=config,
    )

    assert paused["attempts"] == 1
    assert paused["passed"] is True
    assert "final_text" not in paused
    pending = paused["__interrupt__"][0]
    assert pending.value["draft"] == paused["draft"]
    assert pending.response_schema["title"] == "ReviewDecision"

    # 模拟服务重启：使用同一个 SQLite 文件重新编译图，而不是从内存恢复。
    connection.close()
    reopened = sqlite3.connect(database, check_same_thread=False)
    second_graph = build_graph(good_organizer, SqliteSaver(reopened))
    result = second_graph.invoke(
        Command(
            resume={
                "approved": True,
                "edited_text": "人工修改后的最终摘要。",
            }
        ),
        config=config,
    )

    assert result["status"] == "approved"
    assert result["final_text"] == "人工修改后的最终摘要。"
    assert result["approved"] is True
    assert second_graph.get_state(config).next == ()
    reopened.close()


def test_short_draft_retries_once_before_review(tmp_path: Path) -> None:
    drafts = iter(["太短", good_organizer("ignored")])
    connection = sqlite3.connect(
        tmp_path / "retry.db", check_same_thread=False
    )
    graph = build_graph(lambda text: next(drafts), SqliteSaver(connection))
    config = {"configurable": {"thread_id": "retry-1"}}

    paused = graph.invoke({"source_text": "任意笔记"}, config=config)

    assert paused["attempts"] == 2
    assert paused["passed"] is True
    assert len(paused["draft"]) >= 20
    connection.close()


def test_rejection_does_not_publish_text(tmp_path: Path) -> None:
    connection = sqlite3.connect(
        tmp_path / "reject.db", check_same_thread=False
    )
    graph = build_graph(good_organizer, SqliteSaver(connection))
    config = {"configurable": {"thread_id": "reject-1"}}
    graph.invoke({"source_text": "需要人工审核的笔记"}, config=config)

    result = graph.invoke(
        Command(resume={"approved": False, "edited_text": "不应发布"}),
        config=config,
    )

    assert result["status"] == "rejected"
    assert result["final_text"] == ""
    assert result["draft"] == "不应发布"
    connection.close()
```

运行：

```bash
pytest -v
```

本章实测结果：

```text
3 passed
```

三个测试分别证明：

1. **持久化恢复**：首次执行停在人工审核，关闭连接后重新建图，仍能恢复并得到人工修改后的最终文本。
2. **有限重写**：第一份草稿太短，条件边返回 `write_draft` 一次，第二次进入审核，`attempts == 2`。
3. **拒绝不发布**：拒绝后状态为 `rejected`，最终文本为空，同时保留人工编辑过的草稿。

测试使用 `tmp_path`，每个用例都有自己的 SQLite 文件，不会污染演示的 `checkpoints.db`。

## 六、检查点数据库与笔记数据库不是一回事

本章的 `checkpoints.db` 保存的是图执行状态、待处理中断和恢复所需信息；第三章的 `notes.db` 保存业务笔记。它们可以都是 SQLite 文件，却承担不同职责。

生产系统还需要考虑：

- 如何清理过期或不再需要的检查点。
- 谁能读取、批准或拒绝某个 `thread_id`。
- 多个服务实例如何安全访问同一个持久化后端。
- 数据库备份中是否包含敏感笔记或模型上下文。
- 图代码升级后，旧检查点是否仍兼容。

SQLite 很适合本地学习和小规模验证；高并发、多实例部署时应选择适合生产环境的检查点后端，并做并发与故障测试。

## 七、为什么不用一串 if 就够了

简单流程当然可以用普通函数实现。引入 LangGraph 的价值在于流程开始具备以下需求时：

- 中间状态需要统一记录和检查。
- 条件路由、循环与人工中断组合出现。
- 服务重启后仍要恢复任务。
- 需要观察当前停在哪个节点、下一步是什么。
- 后续会扩展成多个智能体或工具协作。

它不是“只要调用大模型就必须使用”的依赖。若只是一次摘要请求，第四章的服务层更简单、更合适。

## 八、本章练习

1. 给 `ReviewDecision` 增加自定义校验：批准时若提供 `edited_text`，去除空格后不能为空。
2. 将 `quality_check()` 改为返回问题列表，并在审核中断中展示所有问题。
3. 为“两次都不合格”的情况写测试，确认它仍进入人工审核，而不是无限循环。
4. 给恢复流程增加 `GET` 查询接口，使用 `graph.get_state(config)` 查看待审核任务。
5. 把人工审核包装成 FastAPI 接口，并加入用户身份与任务归属校验；不要只凭 `thread_id` 授权。

## 常见问题

### 第一次 invoke 为什么没有 final_text？

因为图在 `human_review` 节点中断，尚未执行 `finish`。先读取 `__interrupt__` 中的待审核信息，再用 `Command(resume=...)` 恢复。

### 换一个新的 thread_id 能接着恢复吗？

不能。新的编号代表新的工作流实例，找不到原实例的检查点。恢复时必须使用原来的配置。

### 关闭并重新打开数据库后，图对象也必须复用吗？

不需要。本章测试恰恰重新调用了 `build_graph()`。持久化状态来自同一个 SQLite 文件和 `thread_id`，不是旧图对象的内存。

### 中断前已经执行过的整个图都会重跑吗？

本章从检查点恢复，并不是从 `START` 重新执行所有节点；但**包含 interrupt 的当前节点会从节点开头重新执行**。因此节点内副作用的位置和幂等性很重要。

### 自动检查失败两次后为什么还进入人工审核？

这是明确设计的安全上限：自动重写不能无限进行。两次后交由人工决定，避免持续消耗模型额度和时间。

## 本章验收

- 能画出本图节点、固定边和条件边。
- 能解释 State、`thread_id`、检查点和人工中断分别负责什么。
- 草稿太短时会重写一次，最多两次后进入人工审核。
- 批准可保留人工修改文本，拒绝不会发布最终文本。
- 关闭 SQLite 连接、重新建图后仍能恢复。
- 3 项测试全部通过，测试数据库与演示数据库隔离。
- 知道中断节点恢复时会从节点开头执行，不会把副作用随意放在 `interrupt()` 前。

下一章日期为 **2027 年 1 月 8 日**：使用 Microsoft Agent Framework 组建“资料员 → 编辑 → 审校员”的顺序多智能体工作流。

[继续阅读第 6 章：Microsoft Agent Framework 多智能体](/2027/01/08/2027-01-08-python-practice-06-agent-framework/)

*本章封面由 AI 辅助生成。*
