---
title: Python 实战 03：SQLite 与 SQLModel
date: 2026-12-18 18:00:00
updated: 2026-12-18 18:00:00
categories:
  - 编程
  - Python
tags:
  - Python 3.12
  - FastAPI
  - SQLite
  - SQLModel
description: 用 SQLite 和 SQLModel 替换 JSON 存储，拆分模型、数据库与路由，并通过独立测试数据库验证完整笔记接口。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-03-sqlmodel.jpg
comments: true
---

![笔记卡片经过转换后进入分层数据库](https://img.aether.spring-smart.com/covers/python-03-sqlmodel.jpg)

[上一章](/2026/12/11/2026-12-11-python-practice-02-fastapi-notes-api/)已经完成了 FastAPI 笔记接口，但数据仍保存在 `notes.json` 中。文件存储适合入门，却不擅长并发写入、条件查询和数据约束。

本章用 **SQLite＋SQLModel** 替换 JSON。接口地址和请求格式基本不变，底层则变成真正的数据库。你还将把代码拆成模型、数据库和路由三个部分，并用临时数据库完成自动化测试。

## 本章目标

完成后，你将能够：

- 解释 SQLite、SQLModel、Engine 和 Session 分别负责什么。
- 用 `table=True` 定义数据库表，用独立的请求模型校验输入。
- 使用 `select()`、`session.get()`、`commit()` 和 `refresh()` 完成增删改查。
- 使用依赖注入为每次请求提供数据库会话。
- 给 FastAPI 测试替换数据库依赖，不污染真实数据。
- 保留上一章的搜索、标签筛选、分页和 PATCH 局部更新。

> 本章代码在 Python 3.12.12、FastAPI 0.165.1、SQLModel 0.0.50 下实测，7 个测试全部通过。依赖会持续更新，复现时以你实际安装的版本和官方文档为准。

## 一、为什么不能一直把数据库当成 JSON 文件

JSON 文件的问题是：每次修改通常都要读取整个列表，再重写整个文件。数据少时很直观，数据变多或请求并发时就会出现几个风险：

1. 两个请求同时写入，后写入的内容可能覆盖先写入的内容。
2. 文件中没有主键约束，重复编号只能靠程序自己避免。
3. 搜索、排序和分页都要由 Python 手动处理。
4. 写入过程中断可能损坏文件；原子替换只能降低风险，不能替代事务。

SQLite 是一个嵌入式关系数据库：不需要单独安装数据库服务器，数据保存在一个 `.db` 文件中。SQLModel 则把 Python 类、Pydantic 校验和 SQLAlchemy 数据库操作连接起来。

本章仍保留一个适合学习的小项目取舍：标签列表使用 JSON 列保存，搜索和标签过滤在 Python 中完成。数据量大以后，应把标签拆成关系表，或使用数据库的 JSON 查询能力。

## 二、安装依赖并调整目录

进入第二章的 `python-notes` 目录并激活 `.venv`，然后执行：

```bash
python -m pip install sqlmodel
python -m pip freeze > requirements.txt
```

把项目调整为：

```text
python-notes/
├── .venv/
├── main.py             # FastAPI 路由
├── models.py           # 数据库表与 API 数据模型
├── database.py         # Engine、建表与 Session
├── test_main.py        # 使用独立 SQLite 文件的测试
├── notes.py            # 第一章命令行版本，可保留
├── notes.db            # 本地数据库，运行后生成
├── requirements.txt
└── .gitignore
```

在 `.gitignore` 中加入：

```gitignore
*.db
.pytest_cache/
__pycache__/
```

真实数据库通常包含业务数据，不应直接提交到公开仓库。项目需要演示数据时，可以另写初始化脚本。

## 三、定义表模型与 API 模型

新建 `models.py`：

```python
from datetime import UTC, datetime

from pydantic import field_validator
from sqlalchemy import Column, JSON
from sqlmodel import Field, SQLModel


def clean_title(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    if not value:
        raise ValueError("标题不能只包含空格")
    return value


def clean_tags(values: list[str] | None) -> list[str] | None:
    if values is None:
        return None
    return list(
        dict.fromkeys(
            value.strip() for value in values if value.strip()
        )
    )


class NoteBase(SQLModel):
    title: str = Field(min_length=1, max_length=100)
    content: str = ""
    tags: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        return clean_title(value) or ""

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, values: list[str]) -> list[str]:
        return clean_tags(values) or []


class Note(NoteBase, table=True):
    id: int | None = Field(default=None, primary_key=True)
    tags: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSON, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC)
    )
    updated_at: datetime | None = None


class NoteCreate(NoteBase):
    pass


class NoteUpdate(SQLModel):
    title: str | None = Field(
        default=None, min_length=1, max_length=100
    )
    content: str | None = None
    tags: list[str] | None = Field(default=None, max_length=10)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str | None) -> str | None:
        return clean_title(value)

    @field_validator("tags")
    @classmethod
    def validate_tags(
        cls, values: list[str] | None
    ) -> list[str] | None:
        return clean_tags(values)


class NotePublic(NoteBase):
    id: int
    created_at: datetime
    updated_at: datetime | None
```

这里有四个不同的角色：

| 类 | 用途 | 是否对应数据库表 |
| --- | --- | --- |
| `NoteBase` | 复用标题、正文、标签及校验规则 | 否 |
| `Note` | 数据库中的完整笔记记录 | 是 |
| `NoteCreate` | 创建笔记时允许的输入 | 否 |
| `NoteUpdate` | PATCH 中可选的输入字段 | 否 |
| `NotePublic` | 对外返回的字段结构 | 否 |

`id` 在创建前还是 `None`，数据库保存后才生成。`NoteCreate` 不暴露 `id` 和 `created_at`，客户端不能伪造这些服务端字段。

注意 `created_at` 使用了 `datetime.now(UTC)`。当前 SQLModel 的默认日期时间类型要求时间带有时区；如果只写不带时区的 `datetime.now()`，保存时会报错。接口返回的时间因此会带 `+00:00`，前端可以据此转换为用户所在时区。

## 四、建立数据库连接

新建 `database.py`：

```python
from collections.abc import Iterator

from sqlmodel import Session, SQLModel, create_engine

DATABASE_URL = "sqlite:///./notes.db"

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
)


def init_db() -> None:
    SQLModel.metadata.create_all(engine)


def get_session() -> Iterator[Session]:
    with Session(engine) as session:
        yield session
```

逐个理解这些对象：

- `DATABASE_URL`：SQLite 的相对路径，`sqlite:///./notes.db` 表示当前运行目录下的 `notes.db`。
- `engine`：管理数据库连接，通常在应用级别复用。
- `SQLModel.metadata.create_all()`：根据表模型创建尚不存在的表。
- `Session`：一次业务操作的数据库会话，负责查询、跟踪修改和提交事务。
- `yield session`：把 Session 交给 FastAPI，请求结束后由 `with` 自动关闭。

`check_same_thread=False` 是 SQLite 在 FastAPI 测试和请求线程中的常见配置，不意味着 SQLite 可以无限并发写入。

`create_all()` 只负责创建缺少的表，**不会自动修改已有表结构**。以后增加字段或修改约束，应学习 Alembic 数据库迁移，而不是反复删除生产数据库。

## 五、把路由改为数据库操作

用下面内容替换 `main.py`。上一章的 JSON 读写函数可以删除，但 `notes.py` 命令行版本仍可保留作对照。

```python
from collections.abc import Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated

from fastapi import (
    Depends,
    FastAPI,
    HTTPException,
    Query,
    Response,
    status,
)
from sqlmodel import Session, select

from database import get_session, init_db
from models import Note, NoteCreate, NotePublic, NoteUpdate


@asynccontextmanager
async def lifespan(app: FastAPI) -> Iterator[None]:
    init_db()
    yield


app = FastAPI(
    title="笔记 API",
    version="3.0.0",
    lifespan=lifespan,
)
SessionDep = Annotated[Session, Depends(get_session)]


def find_note(note_id: int, session: Session) -> Note:
    note = session.get(Note, note_id)
    if note is None:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return note


@app.get("/api/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.get("/api/notes", response_model=list[NotePublic])
def list_notes(
    session: SessionDep,
    q: str | None = None,
    tag: str | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[Note]:
    notes = session.exec(
        select(Note).order_by(Note.id.desc())
    ).all()
    if q:
        keyword = q.strip().casefold()
        notes = [
            note
            for note in notes
            if keyword
            in f"{note.title}\n{note.content}".casefold()
        ]
    if tag:
        expected = tag.strip().casefold()
        notes = [
            note
            for note in notes
            if expected in (item.casefold() for item in note.tags)
        ]
    return list(notes[offset : offset + limit])


@app.post(
    "/api/notes",
    response_model=NotePublic,
    status_code=status.HTTP_201_CREATED,
)
def create_note(payload: NoteCreate, session: SessionDep) -> Note:
    note = Note.model_validate(payload)
    session.add(note)
    session.commit()
    session.refresh(note)
    return note


@app.get("/api/notes/{note_id}", response_model=NotePublic)
def get_note(note_id: int, session: SessionDep) -> Note:
    return find_note(note_id, session)


@app.patch("/api/notes/{note_id}", response_model=NotePublic)
def update_note(
    note_id: int,
    payload: NoteUpdate,
    session: SessionDep,
) -> Note:
    note = find_note(note_id, session)
    changes = payload.model_dump(exclude_unset=True)
    if changes:
        for key, value in changes.items():
            setattr(note, key, value)
        note.updated_at = datetime.now(UTC)
        session.add(note)
        session.commit()
        session.refresh(note)
    return note


@app.delete(
    "/api/notes/{note_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_note(note_id: int, session: SessionDep) -> Response:
    note = find_note(note_id, session)
    session.delete(note)
    session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
```

### 创建数据为什么要经过三个步骤

```python
session.add(note)       # 把对象交给 Session 管理
session.commit()        # 提交事务，真正写入数据库
session.refresh(note)   # 重新读取数据库生成的 id 等字段
```

`commit()` 失败时，当前 Session 可能进入需要回滚的状态。本示例使用 `with Session(...)` 确保关闭；生产项目还应在异常处理中间件中记录错误，并避免把数据库内部错误直接返回给客户端。

### PATCH 为什么仍要 exclude_unset

`exclude_unset=True` 只保留请求中实际出现的字段。这样：

- 没提交 `title`，原标题不变。
- 提交 `"content": ""`，正文会被清空。
- 提交空对象 `{}`，不会无故刷新 `updated_at`。

### 为什么返回 NotePublic

`response_model=NotePublic` 会约束响应结构。即使以后数据库模型增加内部字段，也不会因为路由直接返回 ORM 对象就自动泄露给客户端。

## 六、启动并观察数据库

启动服务：

```bash
fastapi dev main.py --port 8000
```

打开 `http://127.0.0.1:8000/docs`，创建两条笔记，再尝试：

```text
GET /api/notes?q=数据库
GET /api/notes?tag=Python&limit=10&offset=0
PATCH /api/notes/1
DELETE /api/notes/2
```

完全停止服务并重新启动，再查询列表。数据仍在，说明它已经写入 `notes.db`，而不是只存在于进程内存。

不要在服务运行时直接删除 `notes.db` 来“修改数据”。需要清空本地练习数据时，先停止服务，确认文件路径，再删除这个练习数据库；下次启动会重新建表。

## 七、用依赖覆盖隔离测试数据库

新建 `test_main.py`。下面测试覆盖正常流程、过滤、分页、局部更新、异常输入，以及新 Session 能否读到已提交的数据。

```python
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, SQLModel, create_engine

from database import get_session
from main import app


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    engine = create_engine(
        f"sqlite:///{tmp_path / 'test.db'}",
        connect_args={"check_same_thread": False},
    )
    SQLModel.metadata.create_all(engine)

    def get_test_session() -> Iterator[Session]:
        with Session(engine) as session:
            yield session

    app.dependency_overrides[get_session] = get_test_session
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()
    engine.dispose()


def create_sample(
    client: TestClient,
    title: str = "学习 SQLModel",
) -> dict:
    response = client.post(
        "/api/notes",
        json={
            "title": title,
            "content": "用 SQLite 保存笔记",
            "tags": ["Python", "数据库", "Python"],
        },
    )
    assert response.status_code == 201
    return response.json()


def test_create_and_get_note(client: TestClient) -> None:
    created = create_sample(client, "  第一条数据库笔记  ")
    assert created["id"] == 1
    assert created["title"] == "第一条数据库笔记"
    assert created["tags"] == ["Python", "数据库"]
    assert created["created_at"]

    fetched = client.get(f"/api/notes/{created['id']}")
    assert fetched.status_code == 200
    assert fetched.json() == created


def test_list_search_filter_and_order(client: TestClient) -> None:
    create_sample(client, "FastAPI 与数据库")
    response = client.post(
        "/api/notes",
        json={
            "title": "买菜清单",
            "content": "牛奶和鸡蛋",
            "tags": ["生活"],
        },
    )
    assert response.status_code == 201

    notes = client.get("/api/notes").json()
    assert [note["title"] for note in notes] == [
        "买菜清单",
        "FastAPI 与数据库",
    ]
    assert len(
        client.get("/api/notes", params={"q": "sqlite"}).json()
    ) == 1
    assert len(
        client.get("/api/notes", params={"tag": "python"}).json()
    ) == 1
    assert client.get(
        "/api/notes", params={"q": "不存在"}
    ).json() == []


def test_pagination(client: TestClient) -> None:
    for index in range(3):
        create_sample(client, f"笔记 {index}")

    page = client.get(
        "/api/notes", params={"limit": 1, "offset": 1}
    )
    assert page.status_code == 200
    assert [note["title"] for note in page.json()] == ["笔记 1"]
    assert client.get(
        "/api/notes", params={"limit": 0}
    ).status_code == 422
    assert client.get(
        "/api/notes", params={"offset": -1}
    ).status_code == 422


def test_partial_update_preserves_omitted_fields(
    client: TestClient,
) -> None:
    note = create_sample(client)
    response = client.patch(
        f"/api/notes/{note['id']}",
        json={"content": "只修改正文"},
    )
    assert response.status_code == 200
    updated = response.json()
    assert updated["title"] == note["title"]
    assert updated["content"] == "只修改正文"
    assert updated["updated_at"] is not None

    unchanged = client.patch(
        f"/api/notes/{note['id']}", json={}
    ).json()
    assert unchanged["updated_at"] == updated["updated_at"]


def test_delete_note(client: TestClient) -> None:
    note = create_sample(client)
    response = client.delete(f"/api/notes/{note['id']}")
    assert response.status_code == 204
    assert response.content == b""
    assert client.get(
        f"/api/notes/{note['id']}"
    ).status_code == 404


def test_invalid_requests(client: TestClient) -> None:
    assert client.post(
        "/api/notes", json={"title": "   "}
    ).status_code == 422
    assert client.post(
        "/api/notes", json={"content": "缺少标题"}
    ).status_code == 422
    assert client.get("/api/notes/not-a-number").status_code == 422
    assert client.get("/api/notes/999").status_code == 404
    assert client.get("/api/notes").json() == []


def test_data_survives_new_session(
    client: TestClient,
    tmp_path: Path,
) -> None:
    from models import Note

    note = create_sample(client)
    # 重新连接同一个临时数据库，确认数据已真正落盘。
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}")
    with Session(engine) as session:
        stored = session.get(Note, note["id"])
        assert stored is not None
        assert stored.title == "学习 SQLModel"
    engine.dispose()
```

运行：

```bash
pytest -v
```

本章实测结果为：

```text
7 passed
```

关键不是 `tmp_path` 本身，而是这句依赖覆盖：

```python
app.dependency_overrides[get_session] = get_test_session
```

路由仍然声明依赖 `get_session`，测试却把它替换成临时数据库。这样不必修改业务代码，也不会读写项目根目录下的真实 `notes.db`。

## 八、JSON 迁移与数据库迁移不是一回事

如果第二章已经保存了重要笔记，可以写一次性脚本读取 `notes.json`，逐条执行 `NoteCreate` 校验，再保存为 `Note`。建议先备份原文件，并为迁移脚本使用单独数据库做演练。

不要把“把 JSON 数据导入 SQLite”和“以后修改数据库表结构”混为一谈：

- 数据迁移：把已有笔记搬到新存储。
- Schema 迁移：增加列、修改索引、建立新表。

后者推荐使用 Alembic。不要在每次启动时删除并重建表，那等于清空数据。

## 九、本章练习

1. 给 `title` 增加普通索引，并说明它对本章的 Python 过滤是否有帮助。
2. 新增 `GET /api/tags`，使用 Python 集合汇总并排序全部标签。
3. 写一个事务失败测试，确认失败后不会产生半条笔记。
4. 把搜索改为 SQL 的 `contains()`，比较中文搜索与大小写行为。
5. 把标签拆成 `Tag` 和关联表，这是进阶练习，不要求一次完成。

## 常见问题

### 创建笔记时提示 datetime 缺少时区

使用：

```python
from datetime import UTC, datetime

now = datetime.now(UTC)
```

不要用简单字符串替换数据库字段来掩盖问题；带时区的时间更利于跨时区展示和排序。

### 修改 models.py 后数据库没有新字段

`create_all()` 不会修改已有表。本地练习可以备份后重建数据库，真实项目应使用 Alembic 迁移。

### 测试通过了，但真实 notes.db 没有测试数据

这正是预期结果。测试应该与真实数据隔离；需要演示数据时，通过 Swagger 或专门的种子脚本创建。

### 数据库提示 locked

SQLite 适合学习和低到中等写入量应用，但不适合大量并发写入。先检查是否有未提交事务、是否打开了多个写入操作；业务确实需要更高写入并发时，再考虑 PostgreSQL 等数据库。

## 本章验收

- 服务重启后，笔记仍然存在。
- 能解释 `Note`、`NoteCreate`、`NoteUpdate`、`NotePublic` 的区别。
- 能说明 `add`、`commit`、`refresh` 的作用。
- 搜索、标签过滤、分页和 PATCH 均可用。
- 7 个测试通过，并且测试不会修改真实 `notes.db`。
- 知道 `create_all()` 不能替代 Alembic 迁移。

下一章日期为 **2026 年 12 月 25 日**：在笔记服务中接入大模型 API，完成结构化摘要、工具调用、流式响应和错误处理。

[继续阅读第 4 章：接入大模型 API](/2026/12/25/2026-12-25-python-practice-04-llm-api/)

*本章封面由 AI 辅助生成。*
