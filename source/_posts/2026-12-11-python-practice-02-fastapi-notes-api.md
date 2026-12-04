---
title: Python 实战 02：FastAPI 笔记接口
date: 2026-12-11 18:00:00
updated: 2026-12-11 18:00:00
categories:
  - 编程
  - Python
tags:
  - Python 3.12
  - FastAPI
  - Pydantic
  - Pytest
description: 将命令行笔记程序升级为 FastAPI 服务，完成增删改查、Pydantic 数据校验、Swagger 文档和自动化接口测试。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-02-fastapi.jpg
comments: true
---

![笔记通过 API 网关转换为结构化数据](https://img.aether.spring-smart.com/covers/python-02-fastapi.jpg)

[上一章](/2026/12/04/2026-12-04-python-practice-01-venv-notes-cli/)完成了命令行笔记管理器。但它只能在终端里由一个人操作，网页、手机应用或其他程序都无法直接调用。

本章在同一个项目中加入 FastAPI，把笔记能力变成一组 HTTP 接口。JSON 仍然用于本地数据保存，这样可以把注意力集中在 **请求、响应、数据校验和测试** 上。数据库留到下一章处理。

## 本章目标

完成后，服务将提供：

| 方法 | 路径 | 功能 | 成功状态码 |
| --- | --- | --- | --- |
| GET | `/api/health` | 健康检查 | 200 |
| GET | `/api/notes` | 查询笔记列表，支持关键词和标签筛选 | 200 |
| POST | `/api/notes` | 新增笔记 | 201 |
| GET | `/api/notes/{note_id}` | 查询单条笔记 | 200 |
| PATCH | `/api/notes/{note_id}` | 局部修改笔记 | 200 |
| DELETE | `/api/notes/{note_id}` | 删除笔记 | 204 |

同时完成三个工程化动作：

- 用 Pydantic 约束请求和响应数据。
- 用 Swagger UI 直接调用接口。
- 用 Pytest 覆盖正常请求、无效输入和 404。

## 一、进入项目并安装依赖

进入上一章的 `python-notes` 目录，激活 `.venv`。如果尚未创建环境，先回到上一章完成环境准备。

安装本章依赖：

```bash
python -m pip install "fastapi[standard]" pytest httpx
python -m pip freeze > requirements.txt
```

这里三个依赖分别负责：

- `fastapi[standard]`：Web 框架、数据校验以及开发服务器等常用组件。
- `pytest`：组织和运行自动化测试。
- `httpx`：FastAPI 的 `TestClient` 使用它发送测试请求。

新增 `.gitignore` 条目：

```gitignore
.pytest_cache/
```

## 二、理解一次 API 请求

以新增笔记为例，浏览器或客户端发送：

```http
POST /api/notes
Content-Type: application/json

{
  "title": "学习 FastAPI",
  "content": "把命令行程序改造成接口服务",
  "tags": ["Python", "FastAPI"]
}
```

FastAPI 和 Pydantic 会依次完成：

1. 读取 JSON 请求体。
2. 检查 `title` 是否存在、是否为字符串、是否为空。
3. 将合法数据转换成 `NoteCreate` 对象。
4. 执行新增的 Python 函数。
5. 按 `Note` 响应模型整理返回值，并发送 `201 Created`。

如果标题缺失或只包含空格，接口返回 `422 Unprocessable Entity`，不会执行保存操作。

## 三、编写 FastAPI 服务

在项目根目录新建 `main.py`。这一版继续使用 JSON，但将读写文件、输入校验和路由分开组织。

```python
import json
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator


DATA_FILE = Path(__file__).with_name("notes.json")

app = FastAPI(
    title="我的笔记 API",
    version="0.2.0",
    description="Python 3.12 实战系列的 FastAPI 笔记服务",
)


class NoteCreate(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    content: str = ""
    tags: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("title")
    @classmethod
    def clean_title(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("标题不能只有空格")
        return value


class NoteUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=100)
    content: str | None = None
    tags: list[str] | None = Field(default=None, max_length=10)

    @field_validator("title")
    @classmethod
    def clean_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        if not value:
            raise ValueError("标题不能只有空格")
        return value


class Note(NoteCreate):
    id: int
    created_at: str
    updated_at: str | None = None


def load_notes() -> list[dict]:
    if not DATA_FILE.exists():
        return []

    try:
        with DATA_FILE.open("r", encoding="utf-8") as file:
            notes = json.load(file)
    except json.JSONDecodeError as error:
        raise HTTPException(status_code=500, detail="笔记数据文件格式错误") from error

    if not isinstance(notes, list):
        raise HTTPException(status_code=500, detail="笔记数据文件顶层必须是列表")

    return notes


def save_notes(notes: list[dict]) -> None:
    temp_file = DATA_FILE.with_name(DATA_FILE.name + ".tmp")
    with temp_file.open("w", encoding="utf-8") as file:
        json.dump(notes, file, ensure_ascii=False, indent=2)
    temp_file.replace(DATA_FILE)


def next_note_id(notes: list[dict]) -> int:
    return max((note["id"] for note in notes), default=0) + 1


def find_note(notes: list[dict], note_id: int) -> dict | None:
    for note in notes:
        if note["id"] == note_id:
            return note
    return None


def find_note_or_404(notes: list[dict], note_id: int) -> dict:
    note = find_note(notes, note_id)
    if note is None:
        raise HTTPException(status_code=404, detail=f"找不到笔记 {note_id}")
    return note


@app.get("/api/health")
def health_check() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/notes", response_model=list[Note])
def list_notes(
    q: str | None = Query(default=None, description="搜索标题、内容和标签"),
    tag: str | None = Query(default=None, description="按标签精确筛选，不区分大小写"),
) -> list[dict]:
    notes = load_notes()

    if q:
        keyword = q.strip().casefold()
        notes = [
            note
            for note in notes
            if keyword in note["title"].casefold()
            or keyword in note["content"].casefold()
            or any(keyword in item.casefold() for item in note["tags"])
        ]

    if tag:
        expected = tag.strip().casefold()
        notes = [
            note
            for note in notes
            if any(expected == item.casefold() for item in note["tags"])
        ]

    return notes


@app.post("/api/notes", response_model=Note, status_code=201)
def create_note(payload: NoteCreate) -> dict:
    notes = load_notes()
    note = {
        "id": next_note_id(notes),
        **payload.model_dump(),
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "updated_at": None,
    }
    notes.append(note)
    save_notes(notes)
    return note


@app.get("/api/notes/{note_id}", response_model=Note)
def get_note(note_id: int) -> dict:
    notes = load_notes()
    return find_note_or_404(notes, note_id)


@app.patch("/api/notes/{note_id}", response_model=Note)
def update_note(note_id: int, payload: NoteUpdate) -> dict:
    notes = load_notes()
    note = find_note_or_404(notes, note_id)

    changes = payload.model_dump(exclude_unset=True)
    note.update(changes)
    note["updated_at"] = datetime.now().isoformat(timespec="seconds")
    save_notes(notes)
    return note


@app.delete("/api/notes/{note_id}", status_code=204)
def delete_note(note_id: int) -> Response:
    notes = load_notes()
    note = find_note_or_404(notes, note_id)
    notes.remove(note)
    save_notes(notes)
    return Response(status_code=204)
```

### 这一版的关键变化

- `NoteCreate` 和 `NoteUpdate` 分开，避免修改接口把未填写的字段全部覆盖成空值。
- `exclude_unset=True` 只保留客户端明确提交的字段，适合 `PATCH` 局部更新。
- `response_model=Note` 既约束响应，也让自动文档展示返回结构。
- 保存时先写 `notes.json.tmp`，再替换正式文件，避免写入中断直接留下半个 JSON 文件。
- 路由使用普通 `def`。当前文件操作是同步的，FastAPI 会在工作线程中运行这些函数。

这仍然是适合本地学习的单进程示例，没有实现多实例协调、用户权限或复杂并发控制。下一章改用 SQLite，正是为了解决 JSON 存储的边界。

## 四、启动服务并使用自动文档

确保虚拟环境已经激活，在项目根目录运行：

```bash
fastapi dev main.py
```

打开：

- 接口文档：`http://127.0.0.1:8000/docs`
- 健康检查：`http://127.0.0.1:8000/api/health`
- 笔记列表：`http://127.0.0.1:8000/api/notes`

在 Swagger UI 中依次测试：

1. 展开 `POST /api/notes`，点击 **Try it out**。
2. 修改请求示例并点击 **Execute**，确认返回 201 和笔记编号。
3. 打开 `GET /api/notes`，确认刚才的数据已经出现。
4. 使用 `q=fastapi` 搜索，大小写不应影响结果。
5. 使用 `PATCH` 只提交 `content`，确认原标题没有改变。
6. 删除笔记，再查询同一编号，确认返回 404。

开发服务器的自动重载只用于本机开发。生产部署、进程管理和反向代理暂时不用在这一章展开。

## 五、编写接口测试

手动点击文档适合探索，自动化测试才能保证修改代码后没有破坏原有功能。

新建 `test_main.py`：

```python
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[TestClient]:
    """每个测试使用独立数据文件，避免污染真实笔记。"""
    monkeypatch.setattr(main, "DATA_FILE", tmp_path / "notes.json")
    with TestClient(main.app) as test_client:
        yield test_client


def create_sample(client: TestClient) -> dict:
    response = client.post(
        "/api/notes",
        json={
            "title": "学习 FastAPI",
            "content": "完成第一个接口",
            "tags": ["Python", "FastAPI"],
        },
    )
    assert response.status_code == 201
    return response.json()


def test_health_check(client: TestClient) -> None:
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_create_list_and_search(client: TestClient) -> None:
    created = create_sample(client)
    assert created["id"] == 1
    assert created["title"] == "学习 FastAPI"
    assert created["updated_at"] is None

    listed = client.get("/api/notes")
    assert listed.status_code == 200
    assert len(listed.json()) == 1

    searched = client.get("/api/notes", params={"q": "fastapi"})
    assert searched.status_code == 200
    assert len(searched.json()) == 1

    by_tag = client.get("/api/notes", params={"tag": "python"})
    assert by_tag.status_code == 200
    assert len(by_tag.json()) == 1


def test_get_and_partial_update(client: TestClient) -> None:
    note_id = create_sample(client)["id"]

    response = client.patch(
        f"/api/notes/{note_id}",
        json={"content": "已经跑通创建、查询和修改"},
    )
    assert response.status_code == 200
    updated = response.json()
    assert updated["title"] == "学习 FastAPI"
    assert updated["content"] == "已经跑通创建、查询和修改"
    assert updated["updated_at"] is not None

    fetched = client.get(f"/api/notes/{note_id}")
    assert fetched.status_code == 200
    assert fetched.json()["content"] == "已经跑通创建、查询和修改"


def test_delete_note(client: TestClient) -> None:
    note_id = create_sample(client)["id"]

    deleted = client.delete(f"/api/notes/{note_id}")
    assert deleted.status_code == 204
    assert deleted.content == b""

    missing = client.get(f"/api/notes/{note_id}")
    assert missing.status_code == 404


def test_invalid_title_returns_422(client: TestClient) -> None:
    blank = client.post("/api/notes", json={"title": "   "})
    missing = client.post("/api/notes", json={"content": "没有标题"})

    assert blank.status_code == 422
    assert missing.status_code == 422
    assert client.get("/api/notes").json() == []


def test_missing_and_invalid_note_id(client: TestClient) -> None:
    missing = client.get("/api/notes/999")
    invalid = client.get("/api/notes/not-a-number")

    assert missing.status_code == 404
    assert invalid.status_code == 422
```

运行：

```bash
pytest -v
```

预期看到 **6 个测试通过**。测试中的 `tmp_path` 和 `monkeypatch` 会把数据文件替换到临时目录，因此不会修改项目根目录下真实的 `notes.json`。

## 六、理解 200、201、204、404 和 422

| 状态码 | 本项目中的含义 |
| --- | --- |
| 200 | 查询或修改成功，并返回数据 |
| 201 | 新增成功，并返回刚创建的资源 |
| 204 | 删除成功，不需要返回响应体 |
| 404 | 路由存在，但指定编号的笔记不存在 |
| 422 | 请求格式或字段校验失败，例如标题为空、路径编号不是整数 |
| 500 | 服务端异常，例如 JSON 数据文件损坏 |

不要给所有错误都返回 200，再只在响应正文里写 `success: false`。正确的状态码能让浏览器、客户端和监控系统更容易理解结果。

## 七、当前项目结构

```text
python-notes/
├── .venv/
├── main.py             # FastAPI 服务与数据模型
├── notes.py            # 第一章的命令行版本，可以保留对照
├── test_main.py        # 接口测试
├── notes.json          # 本地运行数据
├── requirements.txt
└── .gitignore
```

`main.py` 目前仍然偏长，但还不急着拆成复杂的目录结构。先理解每一段的职责，等下一章加入数据库后，再拆分为模型、存储和路由模块。

## 八、本章练习

按顺序完成，不要一次增加太多功能：

1. 给列表接口增加 `limit` 查询参数，只允许 `1～100`。
2. 让列表默认按编号倒序返回。
3. 新增 `GET /api/tags`，返回去重后的全部标签。
4. 给“标签数量超过 10”的请求补一个 422 测试。
5. 尝试把存储函数移动到 `storage.py`，并确保 6 个测试仍然通过。

完成标准是：**先写一个会失败的测试，再实现功能，最后让全部测试通过。**这就是后续项目开发中非常有用的反馈闭环。

## 九、常见问题

### 提示找不到 `fastapi` 命令

先确认虚拟环境已激活，并检查 `python -m pip show fastapi`。不要在没有确认环境的情况下重复全局安装。

### 端口 8000 已被占用

可以换一个端口：

```bash
fastapi dev main.py --port 8001
```

随后访问 `http://127.0.0.1:8001/docs`。

### 修改代码后测试失败

先读 pytest 输出中的失败断言，再对照实际响应和预期响应。不要为了通过测试而直接修改断言，除非需求确实发生了变化。

### 为什么更新使用 PATCH 而不是 PUT

本章更新允许只提交部分字段，因此使用 `PATCH`。`PUT` 通常表达整体替换，两种语义不应混用。

## 本章验收

- 能独立启动服务，并通过 Swagger UI 完成增删改查。
- 能解释 `NoteCreate`、`NoteUpdate` 和 `Note` 的区别。
- 能说明 201、204、404 和 422 分别在什么时候出现。
- 6 个自动化测试全部通过，并且测试不会修改真实笔记。
- 不看示例，能独立增加一个只读接口和对应测试。

下一章日期为 **2026 年 12 月 18 日**：引入 SQLite 和 SQLModel，把 JSON 文件替换为真正的数据库，并进一步拆分项目结构。

[继续阅读第 3 章：SQLite 与 SQLModel](/2026/12/18/2026-12-18-python-practice-03-sqlite-sqlmodel/)

*本章封面由 AI 辅助生成。*
