---
title: Python 实战 06：Microsoft Agent Framework 多智能体
date: 2027-01-08 18:00:00
updated: 2027-01-08 18:00:00
categories:
  - 编程
  - Python
  - AI
tags:
  - Python 3.12
  - Microsoft Agent Framework
  - 多智能体
  - OpenAI SDK
  - 工具调用
description: 用 Microsoft Agent Framework 构建资料员、编辑、审校员顺序工作流，以最小权限工具搜索笔记，并通过模拟客户端验证执行顺序。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-06-agent-framework.jpg
comments: true
---

![资料员、编辑和审校员三个智能体依次协作](https://img.aether.spring-smart.com/covers/python-06-agent-framework.jpg)

[上一章](/2027/01/01/2027-01-01-python-practice-05-langgraph/)解决了流程状态、循环和人工恢复。本章换一个角度：让三个角色分别负责查资料、写摘要和审校，再组成顺序工作流。

本系列的新项目采用 **Microsoft Agent Framework**。你会学到 Agent、ChatClient、工具和 SequentialBuilder 的基本协作方式，也会看到一个重要事实：**多智能体并不天然比单智能体更好，角色越多，成本、延迟和调试难度也越高。**

## 本章目标

完成后，你将能够：

- 创建具有不同名称、指令和工具的 Agent。
- 使用 `OpenAIChatClient` 接入兼容聊天模型。
- 用普通 Python 函数定义带参数说明的工具。
- 使用 `SequentialBuilder` 按固定顺序运行多个智能体。
- 从工作流事件中提取最后一条文本结果。
- 用模拟 ChatClient 测试编排顺序，不消耗真实模型额度。
- 按“最小权限”原则，只给资料员开放只读笔记搜索。

> 本章代码在 Python 3.12.12、agent-framework-core 1.26.0、agent-framework-openai 1.18.2、agent-framework-orchestrations 1.4.2 下实测，3 个测试全部通过。模拟客户端验证了编排、结果提取和工具截断；真实模型效果仍需使用自己的凭据单独验收。

## 一、三个角色分别做什么

```text
用户任务
  ↓
Researcher 资料员
  独占 search_notes 只读工具
  输出有笔记依据的事实
  ↓
Writer 编辑
  把资料整理成简短中文摘要
  不添加资料之外的事实
  ↓
Reviewer 审校员
  检查简洁性与忠实度
  直接输出最终文本
```

这是一种**顺序编排**，不是三个智能体自由聊天。它适合职责清晰、上游输出是下游输入的任务。若需要动态选择角色、共享黑板或复杂人工审批，应进一步设计图结构或混合编排，而不是堆更多 Agent。

本章与上一章也不矛盾：LangGraph 更强调显式状态和图控制，Agent Framework 这里用于快速定义角色与模型客户端。真实项目可以只选其一，也可以按边界组合，没必要为了“用了两个框架”而重复实现同一层。

## 二、安装最小依赖

创建目录与虚拟环境：

```bash
mkdir agent-notes
cd agent-notes
python3.12 -m venv .venv
```

激活环境后安装：

```bash
python -m pip install \
  agent-framework-core==1.26.0 \
  agent-framework-openai==1.18.2 \
  agent-framework-orchestrations==1.4.2 \
  openai==3.63.0 \
  sqlmodel==0.0.50 \
  python-dotenv==1.2.4 \
  pytest==9.2.0 \
  pytest-asyncio==1.5.0
python -m pip freeze > requirements.txt
```

Agent Framework 的子包各自发布版本，**不要把所有子包都机械地写成同一个版本号**。本章直接安装所需的 core、OpenAI 集成和 orchestrations；`agent-framework` 元包虽然方便，但会带入许多本教程不需要的集成。

当前顺序构建器的导入路径是：

```python
from agent_framework.orchestrations import SequentialBuilder
```

不要假设它能从顶层 `agent_framework` 导入。依赖更新后，应以你实际安装版本的官方文档和导入检查结果为准。

目录如下：

```text
agent-notes/
├── .venv/
├── .env
├── multi_agent.py
├── demo.py
├── test_multi_agent.py
├── pytest.ini
├── models.py           # 从第三章复制
├── database.py         # 从第三章复制
├── notes.db            # 可复用第三章数据，也可重新创建
└── requirements.txt
```

`.env` 沿用第四章的三个变量：

```dotenv
LLM_API_KEY=请填写自己的密钥
LLM_MODEL=请填写服务支持的模型名
LLM_BASE_URL=https://your-compatible-endpoint.example/v1
```

使用默认服务地址时可省略 `LLM_BASE_URL`。确认 `.env`、`.venv/` 和 `*.db` 已加入 `.gitignore`。

为避免异步测试配置的弃用警告，新建 `pytest.ini`：

```ini
[pytest]
asyncio_default_fixture_loop_scope = function
```

## 三、实现多智能体工作流：multi_agent.py

```python
import json
import os
from collections.abc import Callable
from typing import Annotated, Any

from agent_framework import Agent
from agent_framework.openai import OpenAIChatClient
from agent_framework.orchestrations import SequentialBuilder
from pydantic import Field


class AgentConfigurationError(RuntimeError):
    pass


def create_client() -> OpenAIChatClient:
    api_key = os.getenv("LLM_API_KEY", "").strip()
    model = os.getenv("LLM_MODEL", "").strip()
    if not api_key or not model:
        raise AgentConfigurationError("请配置 LLM_API_KEY 和 LLM_MODEL")
    return OpenAIChatClient(
        model=model,
        api_key=api_key,
        base_url=os.getenv("LLM_BASE_URL", "").strip() or None,
    )


def make_search_tool(
    search: Callable[[str], list[dict[str, Any]]],
):
    def search_notes(
        keyword: Annotated[str, Field(description="用于搜索笔记的关键词")],
    ) -> str:
        """搜索当前用户的笔记，返回最多五条结果。"""
        return json.dumps(search(keyword)[:5], ensure_ascii=False)

    return search_notes


async def run_digest(
    client,
    task: str,
    search: Callable[[str], list[dict[str, Any]]],
) -> str:
    researcher = Agent(
        client=client,
        name="Researcher",
        instructions=(
            "你是资料员。先用 search_notes 查找相关资料，"
            "再列出有笔记依据的事实；找不到就明确说明。"
        ),
        tools=[make_search_tool(search)],
    )
    writer = Agent(
        client=client,
        name="Writer",
        instructions=(
            "你是编辑。把资料员给出的事实整理成简短中文笔记摘要，"
            "不得添加资料中不存在的事实。"
        ),
    )
    reviewer = Agent(
        client=client,
        name="Reviewer",
        instructions=(
            "你是审校员。检查最终摘要是否简洁、是否忠于资料。"
            "直接输出审校后的最终文本，不描述你的工作过程。"
        ),
    )
    workflow = SequentialBuilder(
        participants=[researcher, writer, reviewer],
    ).build()
    events = await workflow.run(task)
    outputs = events.get_outputs()
    if not outputs or not outputs[-1].messages:
        raise RuntimeError("多智能体工作流没有返回结果")
    return outputs[-1].messages[-1].text
```

### 工具函数为什么同时写 docstring 和 Field

`search_notes` 的函数名、docstring、参数类型和 `Field(description=...)` 会成为模型理解工具用途的重要依据。工具返回 JSON 字符串，而不是直接把 Python 对象交给模型；`ensure_ascii=False` 保留中文，`[:5]` 限制上下文大小。

真正的数据查询函数由 `run_digest()` 外部传入。因此工作流不绑定某一种数据库，也能在测试中传入简单的 lambda。

### 为什么编辑和审校员没有工具

它们只处理上游给出的文本，不需要再查数据库。只给资料员工具，可以减少无关查询和越权风险。若某个角色需要写入笔记，应单独设计权限、参数校验和审计，而不是把数据库连接随意暴露给所有角色。

### 为什么检查 outputs

`workflow.run()` 返回事件集合，不应把事件对象直接当字符串。`events.get_outputs()` 取出工作流输出，再从最后一组输出的最后一条消息读取 `.text`。若结构为空，明确抛出异常，比返回 `None` 或难以理解的索引错误更好。

## 四、连接 SQLite 并运行真实工作流

新建 `demo.py`：

```python
import asyncio

from dotenv import load_dotenv
from sqlmodel import Session, select

from database import engine, init_db
from models import Note
from multi_agent import create_client, run_digest

load_dotenv()
init_db()


def search_notes(keyword: str) -> list[dict]:
    expected = keyword.strip().casefold()
    with Session(engine) as session:
        notes = session.exec(select(Note)).all()
    return [
        {"title": note.title, "content": note.content, "tags": note.tags}
        for note in notes
        if expected in f"{note.title}\n{note.content}".casefold()
    ]


async def main() -> None:
    async with create_client() as client:
        result = await run_digest(
            client,
            "根据我的学习笔记，整理本周 Python 学习摘要。",
            search_notes,
        )
    print(result)


if __name__ == "__main__":
    asyncio.run(main())
```

先确认数据库中已有几条学习笔记，再执行：

```bash
python demo.py
```

这一步会使用真实模型配置并可能产生费用。若资料员找不到匹配笔记，应允许它明确回答“没有找到”，而不是为了生成漂亮摘要而补造事实。

`async with create_client() as client` 负责客户端资源的异步清理；`asyncio.run(main())` 创建并管理本次命令行程序的事件循环。FastAPI 等已有事件循环的环境中，不要再随意嵌套调用 `asyncio.run()`。

## 五、用模拟客户端验证顺序和输出

新建 `test_multi_agent.py`：

```python
import json

import pytest
from agent_framework import BaseChatClient, ChatResponse, Message

from multi_agent import (
    AgentConfigurationError,
    create_client,
    make_search_tool,
    run_digest,
)


class RoleAwareFakeClient(BaseChatClient):
    def __init__(self) -> None:
        self.calls: list[str] = []

    async def _inner_get_response(
        self, *, messages, stream, options, **kwargs
    ) -> ChatResponse:
        system_text = options["instructions"]
        if "你是资料员" in system_text:
            role, answer = "researcher", "资料：周五复习 SQLite。"
        elif "你是编辑" in system_text:
            role, answer = "writer", "摘要：本周安排复习 SQLite。"
        else:
            role, answer = "reviewer", "最终：本周五复习 SQLite。"
        self.calls.append(role)
        return ChatResponse(messages=Message("assistant", [answer]))


@pytest.mark.asyncio
async def test_three_agents_run_in_order() -> None:
    client = RoleAwareFakeClient()

    result = await run_digest(
        client,
        "整理学习摘要",
        lambda keyword: [{"title": "计划", "content": "周五复习 SQLite"}],
    )

    assert result == "最终：本周五复习 SQLite。"
    assert client.calls == ["researcher", "writer", "reviewer"]


def test_search_tool_limits_results() -> None:
    tool = make_search_tool(
        lambda keyword: [{"title": f"笔记 {index}"} for index in range(8)]
    )

    results = json.loads(tool("Python"))

    assert len(results) == 5
    assert results[0] == {"title": "笔记 0"}


def test_missing_model_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    with pytest.raises(AgentConfigurationError):
        create_client()
```

运行：

```bash
pytest -v
```

本章实测结果：

```text
3 passed
```

模拟客户端从 `options["instructions"]` 读取当前 Agent 指令，用“你是资料员”“你是编辑”等明确标记判断角色，并记录实际调用顺序。不要只凭消息列表位置或一个过宽的关键词猜角色，否则编辑指令中提到“资料员”时也会误判。

这个测试证明了：

- 工作流依次调用 researcher、writer、reviewer。
- 最终返回文本来自最后一个审校消息。
- 八条搜索结果会被工具截断为五条。
- 缺少模型配置时在发起请求前就给出明确错误。

它没有证明：真实模型一定会按预期调用搜索工具、三个角色一定比单个模型更好，或真实服务的兼容性已经验收。这些需要单独的真实调用与质量评估。

## 六、多智能体系统的工程边界

### 角色分工不是提示词越长越好

每个角色只承担一种清晰职责，说明输入、输出和禁止事项。重复堆叠“你必须非常认真”不会替代数据约束、输出校验和测试。

### 固定顺序不需要自由群聊

本例用 `SequentialBuilder` 就够了。自由对话会增加轮次、成本和不可预测性。只有当问题确实需要动态协商时，才引入更复杂模式。

### 所有输出仍是不可信输入

上游 Agent 的文本可能包含错误、遗漏或提示注入内容。下游不应因为它来自“另一个智能体”就放松检查。工具参数、数据库权限和最终发布仍需程序控制。

### 评估必须覆盖整条链路

至少记录各角色输入摘要、输出、工具调用次数、耗时和失败原因；敏感正文要先脱敏并控制日志权限。评估集应包含有资料、无资料、冲突资料、模糊问题和工具失败等情况。

## 七、本章练习

1. 给 Writer 增加 Pydantic 结构化输出，并让 Reviewer 接收明确字段。
2. 为搜索工具增加当前用户 ID 参数，由可信后端注入，而不是让模型自行指定。
3. 在测试中加入“搜索无结果”，确认资料员指令允许明确说不知道。
4. 对比“单 Agent 一次生成”和“三 Agent 顺序执行”的延迟、成本与摘要质量。
5. 将最终审校结果接入上一章人工审核节点，批准后才能保存或发布。

## 常见问题

### 从 agent_framework 导入 SequentialBuilder 失败

使用本章实测路径：

```python
from agent_framework.orchestrations import SequentialBuilder
```

并确认安装了 `agent-framework-orchestrations`。仅安装 core 不包含这个模块。

### 子包为什么不能全部写成 1.26.0？

因为 core、OpenAI 集成和 orchestrations 的版本线不同。本章实测分别为 1.26.0、1.18.2 和 1.4.2。安装前查看包依赖解析结果，不要凭主版本号猜测。

### 测试没有联网，为什么还能验证多智能体？

它验证的是编排层：框架是否按顺序向客户端提交不同角色、代码是否提取最终输出。模型本身被替换为模拟客户端，所以不验证语言质量和真实工具决策。

### 三个 Agent 是否必须各用一个模型？

不是。本章共享一个客户端，减少配置。真实项目可以按任务选择不同模型，但会增加成本、兼容性和评估复杂度。

## 本章验收

- 能解释资料员、编辑、审校员的输入和输出。
- 只有资料员持有只读 `search_notes` 工具。
- 工具返回 JSON 中文文本，并限制最多五条记录。
- `SequentialBuilder` 按 researcher → writer → reviewer 顺序执行。
- 能从 `events.get_outputs()` 中提取最终消息文本。
- 3 项测试通过，且能说明模拟测试与真实模型验收的区别。
- 不把“多智能体”当成质量保证，知道需要评估成本、延迟和事实一致性。

下一章日期为 **2027 年 1 月 15 日**：进入 PyTorch，完成图像分类的数据集、训练、评估、保存与加载闭环。

[继续阅读第 7 章：PyTorch 图像分类](/2027/01/15/2027-01-15-python-practice-07-pytorch/)

*本章封面由 AI 辅助生成。*
