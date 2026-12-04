---
title: Python 3.12 实战 01：虚拟环境与笔记管理器
date: 2026-12-04 18:00:00
updated: 2026-12-04 18:00:00
categories:
  - 编程
  - Python
tags:
  - Python 3.12
  - 虚拟环境
  - 实战入门
  - JSON
description: 从创建隔离的 Python 3.12 虚拟环境开始，完成一个支持新增、搜索、修改、删除和 JSON 持久化的命令行笔记管理器。
series: Python 3.12 实战入门
comments: true
---

学习 Python 最容易陷入的误区，是看了很多语法，却没有完成过一个能反复使用的程序。

这个系列换一种方式：**从实战出发，只学当前项目需要的知识，再逐步补齐基础。**

第一阶段不使用 FastAPI、LangGraph 或 PyTorch，而是先完成一个命令行笔记管理器。它看起来简单，却会涉及后续后端开发反复使用的基本功：函数、数据结构、异常处理、文件读写、模块、类型标注和虚拟环境。

## 本章目标

完成后，你将拥有一个可以长期使用的 `notes.py`，支持：

- 新增笔记，并记录标题、内容、标签和创建时间。
- 查看全部笔记。
- 按标题、内容或标签搜索。
- 修改和删除指定笔记。
- 将数据保存到 `notes.json`，程序重启后不会丢失。
- 在独立的 Python 3.12 虚拟环境中运行，不污染电脑上的其他项目。

建议先亲手跑通，再修改功能。**不要一口气复制完全部代码后就结束。**

## 一、确认 Python 3.12

从 [Python 官方下载页](https://www.python.org/downloads/) 安装 Python 3.12。Windows 安装时建议勾选 **Add python.exe to PATH**。

打开新的终端，检查版本。

Windows 优先使用 Python 启动器：

```powershell
py -3.12 --version
```

macOS 或 Linux：

```bash
python3.12 --version
```

如果输出类似 `Python 3.12.x`，就可以继续。小版本号不必完全相同。

## 二、创建项目目录

选择一个用于存放代码的位置，然后执行：

```bash
mkdir python-notes
cd python-notes
```

后面的命令都默认在 `python-notes` 目录中执行。

## 三、创建并激活虚拟环境

### 为什么需要虚拟环境

不同项目可能依赖不同版本的第三方库。如果全部安装到系统 Python 中，项目之间很容易互相影响。

虚拟环境会为当前项目准备一套相对独立的 Python 和依赖目录。本项目将它命名为 `.venv`，放在项目目录中。

### Windows PowerShell

创建虚拟环境：

```powershell
py -3.12 -m venv .venv
```

激活：

```powershell
.venv\Scripts\Activate.ps1
```

如果 PowerShell 因执行策略拒绝运行脚本，可以只对当前终端窗口临时放宽限制，然后重新激活：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.venv\Scripts\Activate.ps1
```

这个设置只影响当前进程，关闭窗口后即失效。也可以改用命令提示符，执行 `.venv\Scripts\activate.bat`。

### macOS 或 Linux

创建并激活：

```bash
python3.12 -m venv .venv
source .venv/bin/activate
```

### 确认激活成功

激活后，命令行开头通常会出现 `(.venv)`。再执行：

```bash
python --version
python -c "import sys; print(sys.executable)"
```

第二条命令输出的 Python 路径应该位于当前项目的 `.venv` 目录中。以后安装依赖和运行程序，都先确认虚拟环境已经激活。

需要退出时执行：

```bash
deactivate
```

下次回来只需重新进入项目目录并激活环境，不必重新创建。

## 四、准备依赖管理文件

本项目的功能只使用 Python 标准库，因此不必为了学习而安装无关第三方库。不过，可以先熟悉几个常用命令：

```bash
python -m pip install --upgrade pip
python -m pip list
python -m pip freeze > requirements.txt
```

`pip freeze` 会把当前环境中明确安装的第三方依赖及版本写入 `requirements.txt`。由于本项目暂时没有第三方依赖，这个文件可能为空，这是正常现象。

以后安装 FastAPI 等依赖后，再执行一次导出命令。换电脑或重新创建环境时，可以使用：

```bash
python -m pip install -r requirements.txt
```

建议再新建 `.gitignore`，避免把环境和运行数据提交到 Git：

```gitignore
.venv/
__pycache__/
*.pyc
notes.json
notes.json.tmp
```

此时的项目结构如下：

```text
python-notes/
├── .venv/              # 本地虚拟环境，不提交到 Git
├── .gitignore
├── notes.py            # 接下来编写
├── notes.json          # 首次保存笔记后生成
└── requirements.txt
```

## 五、先理解数据如何保存

每条笔记用一个字典表示，所有笔记放在列表中：

```python
{
    "id": 1,
    "title": "我的第一条笔记",
    "content": "今天学会了创建和激活虚拟环境。",
    "tags": ["Python", "学习"],
    "created_at": "2026-12-04T18:30:00"
}
```

JSON 与这种结构很接近，适合完成第一个持久化项目。这里的“持久化”是指：**程序退出后，数据仍然保存在磁盘中。**

需要注意，JSON 适合学习和小型单机程序，不适合高并发写入。后续开发 FastAPI 服务时，会再换成 SQLite 等数据库。

## 六、完成笔记管理器

在项目中新建 `notes.py`。先观察每个函数的职责，再完整输入代码：

```python
import json
from datetime import datetime
from pathlib import Path


DATA_FILE = Path(__file__).with_name("notes.json")


def load_notes() -> list[dict]:
    """从 JSON 文件读取全部笔记。"""
    if not DATA_FILE.exists():
        return []

    with DATA_FILE.open("r", encoding="utf-8") as file:
        notes = json.load(file)

    if not isinstance(notes, list):
        raise ValueError("notes.json 的顶层结构必须是列表")

    return notes


def save_notes(notes: list[dict]) -> None:
    """将全部笔记写入 JSON 文件。"""
    with DATA_FILE.open("w", encoding="utf-8") as file:
        json.dump(notes, file, ensure_ascii=False, indent=2)


def parse_tags(raw_tags: str) -> list[str]:
    """把逗号分隔的标签转换成列表，兼容中文逗号。"""
    normalized = raw_tags.replace("，", ",")
    return [tag.strip() for tag in normalized.split(",") if tag.strip()]


def next_note_id(notes: list[dict]) -> int:
    """生成下一个笔记编号。"""
    return max((note["id"] for note in notes), default=0) + 1


def print_notes(notes: list[dict]) -> None:
    """打印一组笔记。"""
    if not notes:
        print("没有找到笔记。")
        return

    for note in notes:
        tags = "、".join(note["tags"]) or "无"
        print(f"\n#{note['id']} {note['title']}")
        print(f"标签：{tags}")
        print(f"内容：{note['content']}")
        print(f"创建时间：{note['created_at']}")


def add_note(notes: list[dict]) -> None:
    """新增一条笔记并保存。"""
    title = input("标题：").strip()
    if not title:
        print("标题不能为空，已取消新增。")
        return

    content = input("内容：").strip()
    tags = parse_tags(input("标签（用逗号分隔）："))

    note = {
        "id": next_note_id(notes),
        "title": title,
        "content": content,
        "tags": tags,
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }
    notes.append(note)
    save_notes(notes)
    print(f"已保存笔记 #{note['id']}。")


def read_note_id() -> int | None:
    """读取数字编号；输入无效时返回 None。"""
    raw_id = input("请输入笔记编号：").strip()
    try:
        return int(raw_id)
    except ValueError:
        print("编号必须是整数。")
        return None


def find_note(notes: list[dict], note_id: int) -> dict | None:
    """根据编号查找笔记。"""
    for note in notes:
        if note["id"] == note_id:
            return note
    return None


def search_notes(notes: list[dict]) -> None:
    """按标题、内容和标签搜索，不区分英文字母大小写。"""
    keyword = input("请输入搜索关键词：").strip().casefold()
    if not keyword:
        print("搜索关键词不能为空。")
        return

    matched = []
    for note in notes:
        in_title = keyword in note["title"].casefold()
        in_content = keyword in note["content"].casefold()
        in_tags = any(keyword in tag.casefold() for tag in note["tags"])
        if in_title or in_content or in_tags:
            matched.append(note)

    print_notes(matched)


def edit_note(notes: list[dict]) -> None:
    """修改笔记；直接回车表示保留原值。"""
    note_id = read_note_id()
    if note_id is None:
        return

    note = find_note(notes, note_id)
    if note is None:
        print(f"找不到笔记 #{note_id}。")
        return

    new_title = input(f"新标题（原值：{note['title']}）：").strip()
    new_content = input("新内容（留空则不修改）：").strip()
    new_tags = input("新标签（留空则不修改）：").strip()

    if new_title:
        note["title"] = new_title
    if new_content:
        note["content"] = new_content
    if new_tags:
        note["tags"] = parse_tags(new_tags)

    note["updated_at"] = datetime.now().isoformat(timespec="seconds")
    save_notes(notes)
    print(f"已更新笔记 #{note_id}。")


def delete_note(notes: list[dict]) -> None:
    """确认后删除指定笔记。"""
    note_id = read_note_id()
    if note_id is None:
        return

    note = find_note(notes, note_id)
    if note is None:
        print(f"找不到笔记 #{note_id}。")
        return

    confirmed = input(f"确定删除《{note['title']}》吗？输入 y 确认：").strip().casefold()
    if confirmed != "y":
        print("已取消删除。")
        return

    notes.remove(note)
    save_notes(notes)
    print(f"已删除笔记 #{note_id}。")


def print_menu() -> None:
    """显示主菜单。"""
    print(
        """

========== 我的笔记 ==========
1. 新增笔记
2. 查看全部
3. 搜索笔记
4. 修改笔记
5. 删除笔记
0. 退出
==============================
""".strip()
    )


def main() -> None:
    """程序入口。"""
    try:
        notes = load_notes()
    except (OSError, json.JSONDecodeError, ValueError) as error:
        print(f"读取数据失败：{error}")
        print("请先修复或恢复 notes.json，程序不会覆盖原文件。")
        return

    while True:
        print_menu()
        choice = input("请选择操作：").strip()

        try:
            if choice == "1":
                add_note(notes)
            elif choice == "2":
                print_notes(notes)
            elif choice == "3":
                search_notes(notes)
            elif choice == "4":
                edit_note(notes)
            elif choice == "5":
                delete_note(notes)
            elif choice == "0":
                print("再见！")
                break
            else:
                print("没有这个选项，请重新输入。")
        except OSError as error:
            print(f"保存数据失败：{error}")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\n已退出。")
```

## 七、运行并验证

确认虚拟环境仍然激活，然后运行：

```bash
python notes.py
```

按下面的顺序测试，不要只验证“新增成功”这一条顺利路径：

1. 新增两条笔记，标签分别填写 `Python, 学习` 和 `Python，实战`。
2. 查看全部笔记，确认中文没有乱码。
3. 搜索 `python`，两条笔记都应该出现。
4. 修改其中一条的标题，留空其他输入，确认未填写的内容没有被清空。
5. 删除另一条笔记，先测试取消，再测试确认。
6. 输入字母作为笔记编号，程序应该提示错误，而不是崩溃。
7. 退出后重新运行，确认保留下来的笔记仍然存在。
8. 打开 `notes.json`，观察列表、字典和标签是如何保存的。

## 八、这段代码涉及哪些 Python 基础

不必立即记住所有语法，但要能把代码和概念对应起来。

| 知识点 | 本项目中的位置 | 现在需要理解什么 |
| --- | --- | --- |
| 列表与字典 | `notes`、`note` | 列表保存多条记录，字典保存一条记录的字段 |
| 函数 | `add_note()`、`search_notes()` 等 | 每个函数负责一项相对独立的任务 |
| 参数与返回值 | `find_note(notes, note_id)` | 函数可以接收数据，也可以返回结果 |
| 条件与循环 | `if`、`for`、`while` | 用于判断、遍历和保持主菜单运行 |
| 类型标注 | `list[dict]`、`int \| None` | 说明预期数据类型；`int \| None` 表示整数或空值 |
| 异常处理 | `try`、`except` | 将可预期的输入或文件错误转换成可读提示 |
| 文件与 JSON | `Path.open()`、`json.load()`、`json.dump()` | 在 Python 数据与磁盘文件之间转换 |
| 模块 | `json`、`datetime`、`pathlib` | 直接复用标准库，不重复造轮子 |
| 程序入口 | `if __name__ == "__main__"` | 直接运行文件时启动 `main()`，被导入时不自动启动 |

其中有两个细节值得特别注意：

- `Path(__file__).with_name("notes.json")` 让数据文件始终位于 `notes.py` 旁边，不受启动命令所在目录影响。
- `json.dump(..., ensure_ascii=False, indent=2)` 保留中文，并将 JSON 格式化，方便直接阅读。

## 九、用一周完成，而不是一天抄完

### 第 1 天：环境与最小运行

安装 Python 3.12，创建并激活 `.venv`，运行只有一行 `print("Hello, Python")` 的程序。确认 `sys.executable` 指向项目环境。

### 第 2 天：新增与查看

只保留新增、查看和退出功能。理解列表、字典、函数和输入输出。

### 第 3 天：JSON 持久化

接入 `load_notes()` 和 `save_notes()`，测试退出重进后数据是否保留。

### 第 4 天：搜索与编号

完成搜索，理解 `casefold()`、`for` 和 `any()`，练习处理无效编号。

### 第 5 天：修改与删除

完成剩下两个功能，重点测试“找不到编号”“取消删除”和“留空不修改”。

### 第 6 天：离开教程重写

新建一个空白文件，不看本文，独立写出一个只有新增、查看、搜索和保存功能的简化版。卡住的地方就是下一次需要复习的内容。

### 第 7 天：做一次小扩展

从下面选择一个完成：

- 增加 `updated_at`，只显示最后修改时间。
- 支持按某个标签精确筛选。
- 按创建时间倒序显示。
- 保存前自动备份旧 JSON 文件。
- 将读写文件的函数拆到 `storage.py` 中。

只选一个，完成后重新运行全部测试。

## 十、常见问题

### 找不到 `python` 或版本不对

Windows 先尝试 `py -3.12`。激活环境后用 `python --version` 和 `sys.executable` 双重确认，不要只看终端是否显示 `(.venv)`。

### 每次打开终端都要重新激活吗

需要。虚拟环境的激活状态属于当前终端会话。关闭终端后，下次进入项目再激活即可。

### 可以把 `.venv` 复制到另一台电脑吗

不建议。不同操作系统和路径下的环境通常不能直接搬移。提交代码时忽略 `.venv`，在新机器上重新创建，再通过 `requirements.txt` 安装依赖。

### `notes.json` 报格式错误怎么办

先备份原文件，再检查是否有多余逗号、缺失引号或括号。不要在读取失败后直接保存空列表，否则可能覆盖原有数据。本章程序在启动读取失败时会直接停止，正是为了避免这种情况。

### 中文出现乱码

确认文件以 UTF-8 保存，代码中的文件读写也都显式使用 `encoding="utf-8"`。如果只有终端显示异常，再检查终端编码，不要急着修改 JSON 数据。

## 第一阶段验收

满足以下条件，就可以进入 FastAPI 阶段：

- 能独立创建、激活和退出虚拟环境。
- 能解释 `list`、`dict`、函数、异常和 JSON 在项目中的作用。
- 不看教程，能重写一个简化版笔记程序。
- 新增、搜索、修改、删除和重启后读取均经过实际测试。
- 遇到错误输入时，程序给出提示而不是直接崩溃。

下一篇会把业务函数保留下来，将命令行入口替换为 FastAPI 接口，并增加 Pydantic 数据校验和自动化接口测试。

[继续阅读第 2 章：FastAPI 笔记接口](/2026/12/11/2026-12-11-python-practice-02-fastapi-notes-api/)
