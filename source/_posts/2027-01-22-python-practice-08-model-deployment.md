---
title: Python 实战 08：FastAPI 模型部署与系列总验收
date: 2027-01-22 18:00:00
updated: 2027-01-22 18:00:00
categories:
  - 编程
  - Python
  - 深度学习
tags:
  - Python 3.12
  - FastAPI
  - PyTorch
  - 模型部署
  - Docker
description: 将第七章的 PyTorch 检查点加载到 FastAPI，完成图片预处理、Top-3 推理、健康检查、异常处理、8 项测试与容器启动入口。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-08-model-deployment.jpg
comments: true
---

![训练完成的模型经过检查点进入 FastAPI 推理服务](https://img.aether.spring-smart.com/covers/python-08-model-deployment.jpg)

[上一章](/2027/01/15/2027-01-15-python-practice-07-pytorch/)已经训练并保存 `fashion_mnist.pt`。本章把它变成一个真正可请求的服务：启动时加载模型，上传 PNG/JPEG 后统一预处理，返回 Top‑3 类别和置信度，并用容器入口固定运行方式。

部署不是“把 `train.py` 放到服务器上”。推理服务不需要下载训练集、不需要优化器，也不应该在每个请求到来时重新加载模型。

## 本章目标

完成后，你将能够：

- 在 FastAPI `lifespan` 中加载一次模型，启动失败时给出明确错误。
- 把上传图片转换为模型需要的 `[1, 1, 28, 28]` 张量。
- 使用 `torch.inference_mode()` 和 Softmax 生成 Top‑3 结果。
- 限制上传类型和大小，并处理无效图片。
- 用 Pydantic 响应模型稳定 API 字段。
- 将同步预处理与推理放入工作线程，避免阻塞事件循环。
- 编写接口测试，并用真实训练模型做一次集成验收。
- 通过 Uvicorn 或 Docker 启动服务，理解生产部署还缺哪些保障。

> 本章代码在 Python 3.12.12、FastAPI 0.165.1、PyTorch 2.8.0、Pydantic 2.14.4 下实测，8 项测试全部通过。另用第 7 章训练 2 轮的模型和 FashionMNIST 第一张测试图完成真实接口推理，返回正确的 Ankle boot；单张结果只证明集成链路，不代表整体准确率。

## 一、部署目录与依赖

新建目录，激活一个独立 `.venv`，然后安装：

```bash
python -m pip install \
  fastapi==0.165.1 uvicorn==0.55.0 python-multipart==0.0.34 \
  torch==2.8.0 torchvision==0.23.0 \
  Pillow==13.0.0 numpy==2.2.5 pydantic==2.14.4 \
  pytest==9.2.0 httpx2==2.17.1
python -m pip freeze > requirements.txt
```

从第七章复制以下文件，内容保持不变：

```text
model.py
checkpoint.py
fashion_mnist.pt
```

最终目录：

```text
fashion-api/
├── .venv/
├── main.py
├── inference.py
├── checkpoint.py
├── model.py
├── fashion_mnist.pt
├── test_api.py
├── requirements.txt
├── Dockerfile
└── .dockerignore
```

生产环境通过 `MODEL_PATH` 指定模型位置；不设置时读取程序同目录下的 `fashion_mnist.pt`。模型路径属于部署配置，不要写死某台电脑的个人目录。

## 二、预处理与推理：inference.py

模型训练时使用 `ToTensor()`，得到 0～1 范围的灰度张量。上传图片必须经历兼容的变换：处理 EXIF 方向、转灰度、缩放到 28×28、归一化并增加批次和通道维度。

```python
from io import BytesIO
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageOps, UnidentifiedImageError

from checkpoint import load_checkpoint


class ImageInputError(ValueError):
    pass


def preprocess_image(contents: bytes) -> torch.Tensor:
    if not contents:
        raise ImageInputError("图片不能为空")
    try:
        with Image.open(BytesIO(contents)) as source:
            image = ImageOps.exif_transpose(source).convert("L")
            image = image.resize((28, 28), Image.Resampling.LANCZOS)
            array = np.asarray(image, dtype=np.float32).copy() / 255.0
    except (UnidentifiedImageError, OSError, ValueError) as error:
        raise ImageInputError("无法读取图片，请上传有效的 PNG 或 JPEG") from error
    return torch.from_numpy(array).unsqueeze(0).unsqueeze(0)


class Predictor:
    def __init__(self, model_path: str | Path) -> None:
        self.model, self.classes, self.metadata = load_checkpoint(model_path)

    def predict(self, contents: bytes) -> dict:
        images = preprocess_image(contents)
        with torch.inference_mode():
            probabilities = torch.softmax(self.model(images), dim=1)[0]
            values, indices = torch.topk(probabilities, k=min(3, len(self.classes)))
        top = [
            {
                "label": self.classes[index.item()],
                "probability": round(value.item(), 6),
            }
            for value, index in zip(values, indices, strict=True)
        ]
        return {
            "label": top[0]["label"],
            "confidence": top[0]["probability"],
            "top3": top,
            "model_epoch": self.metadata["epoch"],
        }
```

`unsqueeze(0)` 两次依次增加批次和通道维度：

```text
NumPy:  [28, 28]
第一次: [1, 28, 28]
第二次: [1, 1, 28, 28]
```

`load_checkpoint()` 中已经执行 `model.eval()`。`inference_mode()` 关闭推理时的梯度等记录，比训练后仍带着计算图更合适。

FashionMNIST 通常是深色背景上的浅色服装。本章不自动反相用户图片，因为不同图片不能靠一个固定规则可靠处理；真实产品应明确拍摄/上传规范，并用真实数据评估预处理。

还要注意：Softmax 输出的最大值在这里命名为 `confidence`，但它不必然是经过校准的真实正确概率。模型可能很自信地犯错，不能仅凭这个数做高风险决策。

## 三、FastAPI 服务入口：main.py

```python
import os
from collections.abc import Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from inference import ImageInputError, Predictor

MAX_IMAGE_BYTES = 2 * 1024 * 1024
ALLOWED_CONTENT_TYPES = {"image/png", "image/jpeg"}


class ClassProbability(BaseModel):
    label: str
    probability: float


class PredictionResponse(BaseModel):
    label: str
    confidence: float
    top3: list[ClassProbability]
    model_epoch: int


@asynccontextmanager
async def lifespan(app: FastAPI) -> Iterator[None]:
    default_path = Path(__file__).with_name("fashion_mnist.pt")
    model_path = Path(os.getenv("MODEL_PATH", str(default_path)))
    try:
        app.state.predictor = Predictor(model_path)
    except (OSError, ValueError, RuntimeError) as error:
        raise RuntimeError(f"模型加载失败：{model_path}") from error
    yield


app = FastAPI(title="服装图像分类 API", version="8.0.0", lifespan=lifespan)
ImageFile = Annotated[UploadFile, File(description="PNG 或 JPEG 图片，最大 2 MiB")]


@app.get("/api/health")
def health(request: Request) -> dict:
    predictor: Predictor = request.app.state.predictor
    return {
        "ok": True,
        "model_loaded": True,
        "model_epoch": predictor.metadata["epoch"],
    }


@app.post("/api/predict", response_model=PredictionResponse)
async def predict(request: Request, file: ImageFile) -> dict:
    if file.content_type not in ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="只支持 PNG 或 JPEG 图片")
    try:
        contents = await file.read(MAX_IMAGE_BYTES + 1)
    finally:
        await file.close()
    if len(contents) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="图片不能超过 2 MiB")

    predictor: Predictor = request.app.state.predictor
    try:
        return await run_in_threadpool(predictor.predict, contents)
    except ImageInputError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
```

### 为什么模型在 lifespan 中加载

每次请求读取模型会重复分配参数、读取磁盘并增加延迟。`lifespan` 在应用启动时创建一个 `Predictor`，所有请求通过 `request.app.state` 使用它。文件不存在、格式不兼容或权重不匹配时，应用直接启动失败，避免看起来“已部署”但每个请求都失败。

### 为什么读取 MAX_IMAGE_BYTES + 1

多读一个字节就能判断文件是否超限，而不必无上限地把上传内容全部读入内存。2 MiB 只是本章示例限制，还应由反向代理或平台配置请求体上限和超时。

### 为什么检查 Content-Type 后还要 Pillow 解码

客户端声明的 `image/png` 不可信。Content-Type 用于快速拒绝明显不支持的类型，Pillow 实际解码才能发现伪装或损坏文件。生产环境还要考虑图片解压炸弹、并发限制和更严格的安全扫描。

### 为什么使用 run_in_threadpool

图片解码和 CPU 推理是同步工作。在异步路由中直接执行可能阻塞事件循环；放入工作线程后，服务器能继续处理其他异步任务。这不等于无限扩展能力，生产环境仍需限制并发、测量队列和 CPU 使用率。

启动：

```bash
uvicorn main:app --reload
```

打开 `http://127.0.0.1:8000/docs`，可测试：

- `GET /api/health`
- `POST /api/predict`

命令行上传一张本地图片：

```bash
curl http://127.0.0.1:8000/api/predict \
  -F "file=@sample.png;type=image/png"
```

响应结构示例：

```json
{
  "label": "Ankle boot",
  "confidence": 0.955175,
  "top3": [
    {"label": "Ankle boot", "probability": 0.955175},
    {"label": "Sneaker", "probability": 0.04064},
    {"label": "Sandal", "probability": 0.004074}
  ],
  "model_epoch": 2
}
```

这是本章用第一张 FashionMNIST 测试图得到的实际结果，真实标签也是 Ankle boot。换成其他图片时，标签与数值都会变化。

## 四、完整接口测试：test_api.py

为了让测试自包含，fixture 会创建一个临时检查点，而不是依赖你机器上训练好的文件。它验证服务逻辑；真实模型质量由第七章评估和本章后面的集成验收负责。

```python
from io import BytesIO
from pathlib import Path

import pytest
import torch
from fastapi.testclient import TestClient
from PIL import Image

from checkpoint import save_checkpoint
from inference import ImageInputError, Predictor, preprocess_image
from main import MAX_IMAGE_BYTES, app
from model import CLASSES, SmallCNN


def make_png(color: int = 180) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (64, 40), (color, color, color)).save(buffer, format="PNG")
    return buffer.getvalue()


@pytest.fixture
def model_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    torch.manual_seed(9)
    path = tmp_path / "test-model.pt"
    save_checkpoint(
        SmallCNN(),
        path,
        epoch=2,
        metrics={"loss": 0.3, "accuracy": 0.9},
    )
    monkeypatch.setenv("MODEL_PATH", str(path))
    return path


def test_preprocess_converts_to_normalized_batch() -> None:
    tensor = preprocess_image(make_png())
    assert tensor.shape == (1, 1, 28, 28)
    assert tensor.dtype == torch.float32
    assert 0 <= tensor.min().item() <= tensor.max().item() <= 1


def test_health_and_prediction(model_path: Path) -> None:
    with TestClient(app) as client:
        health = client.get("/api/health")
        response = client.post(
            "/api/predict",
            files={"file": ("sample.png", make_png(), "image/png")},
        )

    assert health.status_code == 200
    assert health.json() == {"ok": True, "model_loaded": True, "model_epoch": 2}
    assert response.status_code == 200
    result = response.json()
    assert result["label"] in CLASSES
    assert 0 <= result["confidence"] <= 1
    assert len(result["top3"]) == 3
    assert result["model_epoch"] == 2


def test_invalid_image_returns_400(model_path: Path) -> None:
    with TestClient(app) as client:
        response = client.post(
            "/api/predict",
            files={"file": ("bad.png", b"not-an-image", "image/png")},
        )
    assert response.status_code == 400
    assert "无法读取图片" in response.json()["detail"]


def test_unsupported_media_type_returns_415(model_path: Path) -> None:
    with TestClient(app) as client:
        response = client.post(
            "/api/predict",
            files={"file": ("note.txt", b"hello", "text/plain")},
        )
    assert response.status_code == 415


def test_oversized_upload_returns_413(model_path: Path) -> None:
    with TestClient(app) as client:
        response = client.post(
            "/api/predict",
            files={
                "file": (
                    "large.png",
                    b"0" * (MAX_IMAGE_BYTES + 1),
                    "image/png",
                )
            },
        )
    assert response.status_code == 413


def test_missing_model_fails_at_startup(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("MODEL_PATH", str(tmp_path / "missing.pt"))
    with pytest.raises(RuntimeError, match="模型加载失败"):
        with TestClient(app):
            pass


def test_predictor_reloads_and_repeats_result(model_path: Path) -> None:
    first = Predictor(model_path).predict(make_png())
    second = Predictor(model_path).predict(make_png())
    assert first == second


def test_empty_image_is_rejected() -> None:
    with pytest.raises(ImageInputError, match="不能为空"):
        preprocess_image(b"")
```

运行：

```bash
pytest -v
```

本章实测：

```text
8 passed
```

这里覆盖了正常路径，也覆盖了无效图片、错误媒体类型、超限上传和模型缺失。`test_predictor_reloads_and_repeats_result` 使用同一个检查点创建两个 Predictor，确认预处理、加载和输出保持一致。

## 五、真实模型集成验收

单元接口测试使用临时随机模型，因此还要把第七章的真实检查点放回目录，并选一张真实测试图走完整 HTTP 路由。本章已实际完成这一步：

```text
健康检查：200，model_loaded=true，model_epoch=2
真实标签：Ankle boot
预测标签：Ankle boot
最高置信度：0.955175
```

如果要在自己的项目中重复，可以从测试集取第一张图片保存为 `sample.png`，再用上面的 `curl` 命令上传。不要预先规定你的模型也必须得到 0.955175；训练结果变化时，应记录自己的指标和输出。

一个样本预测正确只说明链路可用。服务验收仍应包含一批固定图片的准确率、预处理一致性、并发、延迟、内存和异常输入测试。

## 六、用 Docker 固定启动方式

新建 `Dockerfile`：

```dockerfile
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt

COPY main.py inference.py checkpoint.py model.py fashion_mnist.pt ./
RUN useradd --create-home appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8000
CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
```

新建 `.dockerignore`：

```dockerignore
.venv
__pycache__
.pytest_cache
data
*.pyc
test_api.py
```

在本机安装 Docker 后执行：

```bash
docker build -t fashion-api .
docker run --rm -p 8000:8000 fashion-api
```

这里使用非 root 用户运行，启动命令不启用 `--reload`。基础镜像和 PyTorch 依赖会让镜像体积较大；实际项目可按 CPU 环境选择匹配 wheel，并进行镜像漏洞扫描与依赖锁定。

`--reload` 只用于开发。生产部署还应配置 HTTPS、访问控制、日志脱敏、请求超时、资源限制、健康检查和回滚策略。若平台只提供短暂文件系统，不要把模型只保存在容器层里，应使用受控制品仓库或挂载卷，并记录模型版本。

## 七、整个系列的总验收

八章不是八个互不相干的示例，而是一条逐步增加能力的路线：

| 章节 | 核心能力 | 验证重点 |
| --- | --- | --- |
| 第 1 章 | 虚拟环境、Python 基础、JSON 笔记 CLI | 重启后数据仍在，异常输入有处理 |
| 第 2 章 | FastAPI、Pydantic、接口测试 | 6 项接口测试通过 |
| 第 3 章 | SQLite、SQLModel、依赖注入 | 7 项测试通过，数据落盘且测试隔离 |
| 第 4 章 | 大模型结构化输出、工具、SSE | 11 项模拟测试通过，真实调用单独配置 |
| 第 5 章 | LangGraph 状态、路由、中断、恢复 | 3 项测试通过，跨连接恢复成功 |
| 第 6 章 | Agent Framework 多智能体 | 3 项测试通过，三角色顺序正确 |
| 第 7 章 | PyTorch 训练、评估、检查点 | 3 项测试通过，真实训练两轮完成 |
| 第 8 章 | FastAPI 推理、上传约束、容器入口 | 8 项测试通过，真实样本集成成功 |

第 2～8 章合计 **41 项测试**。这个数字不是学习效果本身；真正需要带走的是定位问题的层次：

1. 输入是否合法？
2. 业务逻辑是否正确？
3. 数据是否真正持久化？
4. 外部模型响应是否完整、工具是否受限？
5. 流程失败后能否恢复？
6. 多角色编排是否按预期执行？
7. 训练与评估是否使用正确模式？
8. 部署时的预处理是否与训练一致？

## 八、毕业项目建议

不要马上堆更多框架。任选一个方向，把现有项目做完整：

### 方向 A：AI 笔记审核服务

把第 3～6 章连起来：用户创建笔记，模型生成摘要，LangGraph 暂停等待审核，批准后保存最终版本。补充用户认证、任务归属、操作审计和过期检查点清理。

### 方向 B：可复现的图像分类服务

把第 7～8 章连起来：固定数据版本和训练配置，保存指标与模型哈希，通过 CI 运行测试，再发布镜像。补充固定图片集回归测试、延迟监控和模型回滚。

### 方向 C：从演示走向生产

选择已有任一章做加固：Alembic 数据库迁移、PostgreSQL、对象存储、后台任务、鉴权限流、结构化日志、指标追踪。每增加一项都说明它解决了什么可观察的问题。

## 常见问题

### 为什么服务启动时没有报模型缺失，请求时才失败？

如果使用 TestClient，需要作为上下文管理器进入 `with TestClient(app)` 才会触发 lifespan。真实 Uvicorn 启动也会执行 lifespan。测试启动失败时，应检查异常链中的原始模型错误。

### 返回 400、413、415 分别是什么意思？

- 400：声明为图片但内容无法解码，或输入为空。
- 413：上传超过本章 2 MiB 限制。
- 415：媒体类型不是 PNG/JPEG。

这些都是客户端请求问题，不应笼统返回 500。

### 可以把 confidence 当作正确率吗？

不可以。单次 Softmax 最大值不是整个测试集准确率，也未必校准。整体质量要在有代表性的测试集上评估，置信度阈值也要单独验证。

### 多worker部署后模型会加载几份？

通常每个进程各自加载一份模型，内存也会按进程增加。worker 数量不能只按 CPU 核数盲目设置，要结合模型大小、内存、线程配置和实测吞吐决定。

### 为什么不在博客仓库提交训练数据和模型？

教程仓库主要承载文章。真实项目可以根据体积、许可证和发布流程选择模型制品仓库、对象存储或 Git LFS；无论哪种方式，都要保留版本和校验信息。

## 本章验收

- 服务启动时只加载一次模型，缺失或不兼容时启动失败。
- PNG/JPEG 被转换为 `[1, 1, 28, 28]` 的 float32 张量，数值在 0～1。
- 推理使用 `eval()` 与 `inference_mode()`，返回标签、置信度和 Top‑3。
- 无效图片、超限文件和不支持类型分别得到 400、413、415。
- 8 项测试全部通过，真实检查点和真实测试图片完成集成请求。
- 能用 Uvicorn 启动，并理解 Docker 启动命令和生产配置的差别。
- 不把单张预测正确当成整体质量，也不把 Softmax 置信度当成校准概率。

回到起点复习时，建议不看代码重新完成一个简化版本，再对照本系列查漏补缺：

[返回第 1 章：虚拟环境与笔记管理器](/2026/12/04/2026-12-04-python-practice-01-venv-notes-cli/)

*本章封面由 AI 辅助生成。*
