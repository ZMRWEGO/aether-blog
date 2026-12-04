---
title: Python 实战 04：给笔记接口接入大模型
date: 2026-12-25 18:00:00
updated: 2026-12-25 18:00:00
categories:
  - 编程
  - Python
tags:
  - Python 3.12
  - FastAPI
  - OpenAI SDK
  - 大模型 API
  - SSE
description: 在现有笔记服务中加入结构化摘要、笔记搜索工具调用和 SSE 流式回答，并用模拟客户端完成 11 项自动化测试。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-04-llm-api.jpg
comments: true
---

![笔记服务通过模型网关生成摘要、调用工具并流式输出](https://img.aether.spring-smart.com/covers/python-04-llm-api.jpg)

[上一章](/2026/12/18/2026-12-18-python-practice-03-sqlite-sqlmodel/)已经把笔记保存到 SQLite。本章让它具备三种 AI 能力：把一段笔记整理成结构化摘要、先搜索笔记再回答问题、把回答逐段推送给浏览器。

重点不是背某个供应商的接口，而是学会一层可复用的设计：**配置、模型调用和 Web 路由分开，密钥只从环境变量读取，测试不依赖真实模型。**

## 本章目标

完成后，你将能够：

- 使用 OpenAI Python SDK 的 Responses API，并通过 `base_url` 兼容支持该协议的网关。
- 用 Pydantic 模型接收结构化摘要，而不是解析一段约定格式的纯文本。
- 实现“模型请求工具 → Python 查询 SQLite → 工具结果交还模型”的闭环。
- 用 SSE 将文本增量返回客户端。
- 区分配置错误、上游连接错误和模型响应不完整。
- 用模拟客户端验证业务逻辑，不消耗真实 API 额度。

> 本章代码在 Python 3.12.12、FastAPI 0.165.1、OpenAI 3.63.0、Pydantic 2.14.4、SQLModel 0.0.50 下实测，11 个测试全部通过。测试使用模拟客户端；没有真实 API 凭据时，不应把测试通过写成“已验证线上模型效果”。

## 一、准备配置，但不要把密钥写进代码

沿用第三章项目，在激活的 `.venv` 中安装：

```bash
python -m pip install openai==3.63.0 python-dotenv uvicorn
python -m pip freeze > requirements.txt
```

新增文件：

```text
python-notes/
├── .venv/
├── .env                  # 仅本机使用，不提交
├── main.py               # 保留第三章接口，并注册 AI 路由
├── models.py             # 沿用第三章
├── database.py           # 沿用第三章
├── settings.py           # 模型配置与客户端
├── llm.py                # 摘要、工具调用、流式输出
├── ai_routes.py          # AI 接口
├── test_llm.py
├── test_api.py
└── requirements.txt
```

在本机 `.env` 中填写你所用服务实际提供的值：

```dotenv
LLM_API_KEY=请填写自己的密钥
LLM_MODEL=请填写服务支持的模型名
# 使用官方默认地址时删除下一行；使用兼容网关时填写其地址
LLM_BASE_URL=https://your-compatible-endpoint.example/v1
```

`.gitignore` 必须包含：

```gitignore
.env
*.db
.venv/
__pycache__/
.pytest_cache/
```

不要把真实密钥贴到教程、截图、测试或 Git 仓库中。若密钥曾经泄露，应立即到对应服务平台吊销并重新创建，而不是只删除文件。

## 二、集中管理配置：settings.py

新建 `settings.py`：

```python
import os
from dataclasses import dataclass

from openai import OpenAI


class LLMConfigurationError(RuntimeError):
    pass


@dataclass(frozen=True)
class LLMSettings:
    api_key: str
    model: str
    base_url: str | None = None

    @classmethod
    def from_env(cls) -> "LLMSettings":
        api_key = os.getenv("LLM_API_KEY", "").strip()
        model = os.getenv("LLM_MODEL", "").strip()
        base_url = os.getenv("LLM_BASE_URL", "").strip() or None
        missing = [
            name
            for name, value in {
                "LLM_API_KEY": api_key,
                "LLM_MODEL": model,
            }.items()
            if not value
        ]
        if missing:
            raise LLMConfigurationError(
                "缺少环境变量：" + "、".join(missing)
            )
        return cls(api_key=api_key, model=model, base_url=base_url)


def build_client(settings: LLMSettings) -> OpenAI:
    return OpenAI(
        api_key=settings.api_key,
        base_url=settings.base_url,
        timeout=30.0,
        max_retries=2,
    )
```

这里做了三个重要决定：

1. `frozen=True` 让配置对象创建后不被随意修改。
2. 模型名不写死，换模型不需要改业务代码。
3. 超时和重试只处理网络调用，不能替代自己的响应完整性检查。

## 三、实现结构化摘要、工具调用与流式输出

新建 `llm.py`。这个文件不知道 FastAPI 的存在，因此可以单独测试，也能被后面的 LangGraph 工作流复用。

```python
import json
from collections.abc import Callable, Iterator
from typing import Any

from openai import OpenAI
from pydantic import BaseModel, Field

from settings import LLMSettings


class LLMResponseError(RuntimeError):
    pass


class NoteSummary(BaseModel):
    summary: str = Field(description="不超过 120 字的中文摘要")
    tags: list[str] = Field(description="最多 5 个简短标签")
    action_items: list[str] = Field(description="笔记中明确提到的待办事项")


def summarize_note(
    client: OpenAI,
    settings: LLMSettings,
    text: str,
) -> NoteSummary:
    response = client.responses.parse(
        model=settings.model,
        input=[
            {
                "role": "system",
                "content": "你是笔记整理器。只依据原文，不要补充原文没有的事实或待办。",
            },
            {"role": "user", "content": text},
        ],
        text_format=NoteSummary,
        max_output_tokens=600,
    )
    if response.status != "completed" or response.output_parsed is None:
        raise LLMResponseError("模型没有返回完整、可解析的摘要")
    return response.output_parsed
```

`responses.parse()` 配合 `text_format=NoteSummary`，让 SDK 将结构化输出解析为 Pydantic 对象。提示词中的“不超过 120 字”是任务约束；若需要程序硬性保证长度，还应在 Pydantic 字段或后续校验中明确限制。

### 让模型搜索自己的笔记

继续在 `llm.py` 中加入：

```python
def ask_with_notes(
    client: OpenAI,
    settings: LLMSettings,
    question: str,
    search_notes: Callable[[str], list[dict[str, Any]]],
) -> str:
    tools = [
        {
            "type": "function",
            "name": "search_notes",
            "description": "按关键词搜索当前用户的笔记",
            "parameters": {
                "type": "object",
                "properties": {
                    "keyword": {
                        "type": "string",
                        "description": "搜索关键词",
                    }
                },
                "required": ["keyword"],
                "additionalProperties": False,
            },
            "strict": True,
        }
    ]
    input_items: list[Any] = [
        {
            "role": "system",
            "content": "回答笔记问题。需要事实时先调用 search_notes；找不到就明确说不知道。",
        },
        {"role": "user", "content": question},
    ]

    for _ in range(3):
        response = client.responses.create(
            model=settings.model,
            input=input_items,
            tools=tools,
            max_output_tokens=800,
        )
        if response.status != "completed":
            raise LLMResponseError("模型响应未完成")

        calls = [
            item for item in response.output if item.type == "function_call"
        ]
        if not calls:
            if response.output_text:
                return response.output_text
            raise LLMResponseError("模型没有返回答案或工具调用")

        input_items.extend(response.output)
        for call in calls:
            if call.name != "search_notes":
                output: list[dict[str, Any]] | dict[str, str] = {
                    "error": "不支持的工具"
                }
            else:
                try:
                    arguments = json.loads(call.arguments)
                except (json.JSONDecodeError, TypeError) as error:
                    raise LLMResponseError("模型返回了无效的工具参数") from error
                if not isinstance(arguments, dict):
                    raise LLMResponseError("模型工具参数必须是 JSON 对象")
                keyword = str(arguments.get("keyword", ""))[:50]
                output = search_notes(keyword)[:5]
            input_items.append(
                {
                    "type": "function_call_output",
                    "call_id": call.call_id,
                    "output": json.dumps(output, ensure_ascii=False),
                }
            )

    raise LLMResponseError("工具调用次数超过上限")
```

模型不会直接执行 Python 函数。它只返回一个工具调用请求；我们的代码检查名称和参数、查询数据库，再用相同的 `call_id` 把结果放回去。最多三轮、每次最多五条结果，是为了避免失控循环和无限扩大上下文。

这里的搜索函数由外部传入，所以 `llm.py` 不需要导入数据库。下一节由 FastAPI 依赖注入提供真正查询。

### 流式输出文本增量

继续在 `llm.py` 中加入：

```python
def stream_answer(
    client: OpenAI,
    settings: LLMSettings,
    prompt: str,
) -> Iterator[str]:
    with client.responses.stream(
        model=settings.model,
        input=prompt,
        max_output_tokens=800,
    ) as stream:
        for event in stream:
            if event.type == "response.output_text.delta":
                yield event.delta
```

生成器每次 `yield` 一小段文本。路由会把它编码为 SSE 事件，而不是等完整回答结束后一次性返回。

## 四、把能力暴露为 FastAPI 接口

新建 `ai_routes.py`：

```python
import json
from collections.abc import Callable, Iterator
from functools import lru_cache
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from openai import OpenAI, OpenAIError
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from database import get_session
from llm import (
    LLMResponseError,
    NoteSummary,
    ask_with_notes,
    stream_answer,
    summarize_note,
)
from models import Note
from settings import LLMConfigurationError, LLMSettings, build_client

router = APIRouter(prefix="/api/ai", tags=["AI"])


class SummaryInput(BaseModel):
    text: str = Field(min_length=1, max_length=12000)


class QuestionInput(BaseModel):
    question: str = Field(min_length=1, max_length=2000)


@lru_cache
def get_llm_settings() -> LLMSettings:
    try:
        return LLMSettings.from_env()
    except LLMConfigurationError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


SettingsDep = Annotated[LLMSettings, Depends(get_llm_settings)]
SessionDep = Annotated[Session, Depends(get_session)]


def get_llm_client(settings: SettingsDep) -> OpenAI:
    return build_client(settings)


ClientDep = Annotated[OpenAI, Depends(get_llm_client)]
NotesSearch = Callable[[str], list[dict[str, Any]]]


def get_notes_search(session: SessionDep) -> NotesSearch:
    def search(keyword: str) -> list[dict[str, Any]]:
        notes = session.exec(select(Note).order_by(Note.id.desc())).all()
        expected = keyword.strip().casefold()
        return [
            {
                "id": note.id,
                "title": note.title,
                "content": note.content,
                "tags": note.tags,
            }
            for note in notes
            if expected in f"{note.title}\n{note.content}".casefold()
        ]

    return search


SearchDep = Annotated[NotesSearch, Depends(get_notes_search)]


@router.post("/summary", response_model=NoteSummary)
def summary(
    payload: SummaryInput,
    client: ClientDep,
    settings: SettingsDep,
) -> NoteSummary:
    try:
        return summarize_note(client, settings, payload.text)
    except (OpenAIError, LLMResponseError) as error:
        raise HTTPException(status_code=502, detail="模型服务暂时不可用") from error


@router.post("/ask")
def ask(
    payload: QuestionInput,
    client: ClientDep,
    settings: SettingsDep,
    search: SearchDep,
) -> dict[str, str]:
    try:
        answer = ask_with_notes(
            client,
            settings,
            payload.question,
            search,
        )
        return {"answer": answer}
    except (OpenAIError, LLMResponseError) as error:
        raise HTTPException(status_code=502, detail="模型服务暂时不可用") from error


@router.post("/stream")
def stream(
    payload: SummaryInput,
    client: ClientDep,
    settings: SettingsDep,
) -> StreamingResponse:
    def events() -> Iterator[str]:
        try:
            for delta in stream_answer(client, settings, payload.text):
                data = json.dumps({"delta": delta}, ensure_ascii=False)
                yield f"data: {data}\n\n"
        except (OpenAIError, LLMResponseError):
            data = json.dumps({"error": "模型连接中断"}, ensure_ascii=False)
            yield f"event: error\ndata: {data}\n\n"

    return StreamingResponse(events(), media_type="text/event-stream")
```

状态码分工如下：

| 情况 | 状态或行为 |
| --- | --- |
| 请求文本为空或过长 | FastAPI 返回 422 |
| 未配置密钥或模型 | 503，服务尚未具备 AI 调用条件 |
| 上游连接失败、响应不完整或工具参数无效 | 502 |
| 流式响应已经开始后失败 | 输出 SSE `error` 事件 |

流式响应一旦开始，就不能再可靠地把 HTTP 状态从 200 改为 502，所以错误要放到事件流中，由客户端处理。

在第三章 `main.py` 中加入：

```python
from ai_routes import router as ai_router

# app 创建之后注册
app.include_router(ai_router)
```

保留原有笔记增删改查路由，并把版本号改为 `4.0.0`。`lifespan` 中继续调用 `init_db()`。这样 `/api/notes` 与 `/api/ai/*` 会同时出现在 Swagger UI 中。

启动服务：

```bash
uvicorn main:app --reload --env-file .env
```

`--env-file` 让 Uvicorn 读取本机 `.env`；也可以由操作系统或部署平台直接注入环境变量。打开 `http://127.0.0.1:8000/docs`，先通过 `POST /api/notes` 创建一条笔记，再测试 AI 接口。

## 五、不调用真实模型，也能测试核心逻辑

测试的目标不是证明模型“聪明”，而是证明：**我们的代码能正确传递输入、处理工具结果、限制循环、检查响应并映射异常。**

新建 `test_llm.py`：

```python
from types import SimpleNamespace

import pytest

from llm import (
    LLMResponseError,
    NoteSummary,
    ask_with_notes,
    stream_answer,
    summarize_note,
)
from settings import LLMConfigurationError, LLMSettings

SETTINGS = LLMSettings(api_key="test-key", model="test-model")


def completed(**kwargs):
    return SimpleNamespace(status="completed", **kwargs)


def test_structured_summary_returns_pydantic_object() -> None:
    expected = NoteSummary(
        summary="记录 SQLite 学习进度",
        tags=["Python", "数据库"],
        action_items=["完成迁移测试"],
    )
    client = SimpleNamespace(
        responses=SimpleNamespace(
            parse=lambda **kwargs: completed(output_parsed=expected)
        )
    )

    result = summarize_note(client, SETTINGS, "学习 SQLite；下周完成迁移测试。")

    assert result == expected
    assert isinstance(result, NoteSummary)


def test_incomplete_structured_response_is_rejected() -> None:
    client = SimpleNamespace(
        responses=SimpleNamespace(
            parse=lambda **kwargs: SimpleNamespace(
                status="incomplete", output_parsed=None
            )
        )
    )
    with pytest.raises(LLMResponseError, match="完整"):
        summarize_note(client, SETTINGS, "测试")


def test_tool_call_searches_notes_then_answers() -> None:
    call = SimpleNamespace(
        type="function_call",
        name="search_notes",
        arguments='{"keyword":"SQLite"}',
        call_id="call-1",
    )
    responses = [
        completed(output=[call], output_text=""),
        completed(output=[], output_text="你计划在周五复习 SQLite。"),
    ]
    captured_inputs = []

    class FakeResponses:
        def create(self, **kwargs):
            captured_inputs.append(kwargs["input"])
            return responses.pop(0)

    searched = []

    def search(keyword: str) -> list[dict]:
        searched.append(keyword)
        return [{"title": "学习计划", "content": "周五复习 SQLite"}]

    answer = ask_with_notes(
        SimpleNamespace(responses=FakeResponses()),
        SETTINGS,
        "我什么时候复习 SQLite？",
        search,
    )

    assert answer == "你计划在周五复习 SQLite。"
    assert searched == ["SQLite"]
    assert len(captured_inputs) == 2
    tool_output = captured_inputs[1][-1]
    assert tool_output["type"] == "function_call_output"
    assert tool_output["call_id"] == "call-1"
    assert "周五复习 SQLite" in tool_output["output"]


def test_tool_loop_has_a_limit() -> None:
    def make_call(**kwargs):
        return completed(
            output=[
                SimpleNamespace(
                    type="function_call",
                    name="search_notes",
                    arguments='{"keyword":"测试"}',
                    call_id=f"call-{len(kwargs['input'])}",
                )
            ],
            output_text="",
        )

    client = SimpleNamespace(responses=SimpleNamespace(create=make_call))
    with pytest.raises(LLMResponseError, match="上限"):
        ask_with_notes(client, SETTINGS, "一直搜索", lambda keyword: [])


def test_invalid_tool_arguments_are_rejected() -> None:
    call = SimpleNamespace(
        type="function_call",
        name="search_notes",
        arguments="{not-json}",
        call_id="call-invalid",
    )
    client = SimpleNamespace(
        responses=SimpleNamespace(
            create=lambda **kwargs: completed(output=[call], output_text="")
        )
    )

    with pytest.raises(LLMResponseError, match="无效的工具参数"):
        ask_with_notes(client, SETTINGS, "搜索笔记", lambda keyword: [])


def test_stream_yields_only_text_deltas() -> None:
    events = [
        SimpleNamespace(type="response.created"),
        SimpleNamespace(type="response.output_text.delta", delta="你好"),
        SimpleNamespace(type="response.output_text.delta", delta="，世界"),
        SimpleNamespace(type="response.completed"),
    ]

    class FakeStream:
        def __enter__(self):
            return iter(events)

        def __exit__(self, *args):
            return None

    client = SimpleNamespace(
        responses=SimpleNamespace(stream=lambda **kwargs: FakeStream())
    )

    assert "".join(stream_answer(client, SETTINGS, "打招呼")) == "你好，世界"


def test_missing_environment_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    with pytest.raises(LLMConfigurationError) as error:
        LLMSettings.from_env()
    assert "LLM_API_KEY" in str(error.value)
    assert "LLM_MODEL" in str(error.value)
```

再新建 `test_api.py`，验证真正的 FastAPI 路由：

```python
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from ai_routes import (
    get_llm_client,
    get_llm_settings,
    get_notes_search,
    router,
)
from llm import NoteSummary
from settings import LLMSettings

SETTINGS = LLMSettings(api_key="test-key", model="test-model")


def make_client(fake_openai) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_llm_settings] = lambda: SETTINGS
    app.dependency_overrides[get_llm_client] = lambda: fake_openai
    app.dependency_overrides[get_notes_search] = lambda: lambda keyword: []
    return TestClient(app)


def test_summary_endpoint() -> None:
    expected = NoteSummary(summary="摘要", tags=["测试"], action_items=[])
    fake = SimpleNamespace(
        responses=SimpleNamespace(
            parse=lambda **kwargs: SimpleNamespace(
                status="completed", output_parsed=expected
            )
        )
    )
    with make_client(fake) as client:
        response = client.post("/api/ai/summary", json={"text": "原始笔记"})
    assert response.status_code == 200
    assert response.json() == expected.model_dump()


def test_invalid_model_response_returns_502() -> None:
    fake = SimpleNamespace(
        responses=SimpleNamespace(
            parse=lambda **kwargs: SimpleNamespace(
                status="incomplete", output_parsed=None
            )
        )
    )
    with make_client(fake) as client:
        response = client.post("/api/ai/summary", json={"text": "原始笔记"})

    assert response.status_code == 502
    assert response.json()["detail"] == "模型服务暂时不可用"


def test_missing_configuration_returns_503(monkeypatch) -> None:
    from ai_routes import get_llm_settings as real_settings

    real_settings.cache_clear()
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        response = client.post("/api/ai/summary", json={"text": "原始笔记"})
    assert response.status_code == 503
    assert "LLM_API_KEY" in response.json()["detail"]


def test_stream_endpoint_uses_sse() -> None:
    events = [SimpleNamespace(type="response.output_text.delta", delta="你好")]

    class FakeStream:
        def __enter__(self):
            return iter(events)

        def __exit__(self, *args):
            return None

    fake = SimpleNamespace(
        responses=SimpleNamespace(stream=lambda **kwargs: FakeStream())
    )
    with make_client(fake) as client:
        response = client.post("/api/ai/stream", json={"text": "打招呼"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert 'data: {"delta": "你好"}' in response.text
```

运行：

```bash
pytest -v
```

本章实测结果：

```text
11 passed
```

还可以用 `curl` 观察流式事件；此命令需要有效配置并会实际调用模型：

```bash
curl -N http://127.0.0.1:8000/api/ai/stream \
  -H "Content-Type: application/json" \
  -d '{"text":"用三句话解释什么是数据库事务"}'
```

响应类似下面的形式，具体内容取决于模型：

```text
data: {"delta": "数据库事务"}

data: {"delta": "是一组操作……"}
```

不要把示例输出当成固定答案。真实模型验证还要检查结构化输出支持情况、延迟、费用、失败重试和回答是否符合笔记原文。

## 六、三个容易混淆的概念

### 结构化输出不等于提示模型输出 JSON

只写“请返回 JSON”仍可能收到多余说明或不符合字段要求的内容。`responses.parse()` 与 Pydantic 模型把目标结构显式交给 SDK，并在程序中得到类型明确的对象。

### 工具调用不等于模型直接访问数据库

模型只提出调用请求。真正执行查询的是你的 Python 代码，因此可以也必须实施权限、参数、条数和轮次限制。真实多用户系统还要按当前用户过滤数据，不能把所有人的笔记都交给模型。

### SSE 不等于 WebSocket

本章是服务器持续向客户端推送文本，SSE 足够简单。WebSocket 更适合双向高频通信。不要因为“AI 聊天”就默认需要 WebSocket。

## 七、本章练习

1. 给 `NoteSummary` 增加 Pydantic 校验器，去除空标签并限制标签数量。
2. 给 `/api/ai/ask` 增加一个模拟测试，断言工具输出包含 `call_id`。
3. 让搜索工具支持标签过滤，但保留最多五条结果和三轮调用上限。
4. 写一个浏览器 `fetch()` 示例，读取 SSE 并处理 `event: error`。
5. 记录一次真实调用的延迟与 token 用量，不要记录密钥或隐私正文。

## 常见问题

### 缺少配置时为什么不是 500？

缺少必要配置表示当前部署尚未具备提供 AI 服务的能力，本章明确返回 503。这样比暴露堆栈或将它混为代码异常更容易排查。

### 模型返回了无效 JSON，为什么接口返回 502？

工具参数来自上游模型响应，不是客户端提交的 JSON 请求体。`json.loads()` 失败后被包装为 `LLMResponseError`，路由将它映射为 502，同时隐藏内部细节。

### 模拟测试通过，真实接口仍然失败怎么办？

按顺序检查环境变量是否被进程读取、模型名是否受支持、网关是否实现 Responses API、结构化输出与流式功能是否可用，以及网络和额度状态。模拟测试只覆盖自己的控制逻辑，不能代替服务兼容性验证。

### 可以把 `.env` 提交到仓库吗？

不可以。可以提交只含变量名和占位值的 `.env.example`，真实 `.env` 必须忽略。生产环境优先使用部署平台的密钥管理功能。

## 本章验收

- 三个 AI 接口出现在 Swagger UI，原有笔记接口仍可使用。
- 密钥、模型名和可选网关地址均来自环境变量。
- 摘要返回 `summary`、`tags`、`action_items` 三个字段。
- 问答可以先调用 `search_notes`，且工具结果最多五条、循环最多三轮。
- 流式接口返回 `text/event-stream`，逐段输出 `data:` 事件。
- 无效工具参数不会变成未处理的 `JSONDecodeError`。
- 11 项模拟测试通过，并能解释它们不等于真实模型验收。

下一章日期为 **2027 年 1 月 1 日**：用 LangGraph 把生成、质检、重写和人工审核组织成可恢复的有状态工作流。

[继续阅读第 5 章：LangGraph 有状态工作流](/2027/01/01/2027-01-01-python-practice-05-langgraph/)

*本章封面由 AI 辅助生成。*
