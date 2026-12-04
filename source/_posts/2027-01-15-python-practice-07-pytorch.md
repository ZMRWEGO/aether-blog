---
title: Python 实战 07：PyTorch 图像分类入门
date: 2027-01-15 18:00:00
updated: 2027-01-15 18:00:00
categories:
  - 编程
  - Python
  - 深度学习
tags:
  - Python 3.12
  - PyTorch
  - FashionMNIST
  - CNN
  - 模型训练
description: 从零完成 FashionMNIST 图像分类：Dataset、DataLoader、CNN、反向传播、评估和检查点，并实际训练两轮后验证保存与加载。
series: Python 3.12 实战入门
cover: https://img.aether.spring-smart.com/covers/python-07-pytorch.jpg
comments: true
---

![服装图片进入卷积神经网络并完成训练和评估](https://img.aether.spring-smart.com/covers/python-07-pytorch.jpg)

前面六章都在做应用工程。本章进入深度学习，但仍坚持同一个原则：**先跑通闭环，再理解每个部件。**

我们将用 PyTorch 训练一个小型卷积神经网络，识别 FashionMNIST 中的十类服装。最终不只得到一个训练脚本，还会得到可测试的数据管道、训练与评估函数，以及下一章可以直接部署的模型检查点。

## 本章目标

完成后，你将能够：

- 解释 Tensor、Dataset、DataLoader、模型、损失函数和优化器的关系。
- 读懂一次训练中的前向传播、损失计算、反向传播和参数更新。
- 构建一个接收 `1×28×28` 灰度图、输出十类 logits 的 CNN。
- 区分 `model.train()`、`model.eval()` 和梯度上下文。
- 计算测试损失与准确率，而不只观察训练损失。
- 保存模型权重、类别、图片尺寸和评估结果，并重新加载验证预测一致。

> 本章代码在 Python 3.12.12、PyTorch 2.8.0、torchvision 0.23.0 下实测。离线测试 3 项通过；随后使用完整 FashionMNIST 训练集在 CPU 上实际训练 2 轮，第 2 轮测试准确率为 88.07%。这不是生产级模型，也不代表其他机器会得到完全相同的数值。

## 一、先看懂数据与任务

FashionMNIST 包含 60,000 张训练图片和 10,000 张测试图片，每张是 `28×28` 的灰度图。类别为：

```text
0 T-shirt/top   1 Trouser   2 Pullover   3 Dress      4 Coat
5 Sandal        6 Shirt     7 Sneaker    8 Bag        9 Ankle boot
```

一张图片经过 `ToTensor()` 后变成形状为 `[1, 28, 28]` 的张量，三个数字分别表示通道、高度和宽度。DataLoader 取出一个批次后，形状变成：

```text
[batch_size, 1, 28, 28]
```

模型输出 `[batch_size, 10]`。每一行的十个数叫 **logits**，不是概率。`CrossEntropyLoss` 可以直接接收 logits，因此训练模型内部不要提前做 Softmax；只有展示预测概率时才单独计算。

## 二、安装与目录

创建独立环境：

```bash
mkdir pytorch-fashion
cd pytorch-fashion
python3.12 -m venv .venv
```

激活环境后安装依赖：

```bash
python -m pip install torch==2.8.0 torchvision==0.23.0 \
  Pillow==13.0.0 numpy==2.2.5 pytest==9.2.0
python -m pip freeze > requirements.txt
```

PyTorch 的安装包与操作系统、CPU/GPU 和 CUDA 环境有关。若上述源没有匹配包，应使用 PyTorch 官方安装页面生成的命令，不要盲目安装不适合自己显卡的 CUDA 版本。本章使用 CPU 也能完成。

目录如下：

```text
pytorch-fashion/
├── .venv/
├── model.py
├── data.py
├── engine.py
├── checkpoint.py
├── train.py
├── test_training.py
├── requirements.txt
├── data/               # 数据集下载后生成
└── fashion_mnist.pt    # 训练后生成
```

将 `.venv/`、`data/`、`*.pt`、`__pycache__/` 和 `.pytest_cache/` 加入 `.gitignore`。模型文件是否应该版本管理取决于项目策略；本章先不把它提交到博客仓库。

## 三、定义模型：model.py

```python
import torch
from torch import nn

CLASSES = (
    "T-shirt/top",
    "Trouser",
    "Pullover",
    "Dress",
    "Coat",
    "Sandal",
    "Shirt",
    "Sneaker",
    "Bag",
    "Ankle boot",
)


class SmallCNN(nn.Module):
    def __init__(self, num_classes: int = len(CLASSES)) -> None:
        super().__init__()
        self.features = nn.Sequential(
            nn.Conv2d(1, 16, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(16, 32, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2),
        )
        self.classifier = nn.Sequential(
            nn.Flatten(),
            nn.Linear(32 * 7 * 7, 64),
            nn.ReLU(),
            nn.Dropout(0.2),
            nn.Linear(64, num_classes),
        )

    def forward(self, images: torch.Tensor) -> torch.Tensor:
        return self.classifier(self.features(images))
```

尺寸变化如下：

```text
输入             [N,  1, 28, 28]
第一次池化后     [N, 16, 14, 14]
第二次池化后     [N, 32,  7,  7]
Flatten          [N, 1568]
输出             [N, 10]
```

`N` 是批次大小。卷积层提取局部图案，池化把边长减半，最后的线性层输出十类 logits。`Dropout` 只在训练模式按概率工作，评估时必须切换到 `eval()`。

## 四、组织数据集与批次：data.py

```python
from pathlib import Path

from torch.utils.data import DataLoader, Dataset, Subset
from torchvision import datasets, transforms


def limited(dataset: Dataset, limit: int | None) -> Dataset:
    if limit is None:
        return dataset
    if limit < 1:
        raise ValueError("limit 必须大于 0")
    return Subset(dataset, range(min(limit, len(dataset))))


def build_dataloaders(
    data_dir: str | Path = "data",
    batch_size: int = 64,
    limit: int | None = None,
    download: bool = True,
) -> tuple[DataLoader, DataLoader]:
    transform = transforms.ToTensor()
    train_data = datasets.FashionMNIST(
        root=data_dir,
        train=True,
        transform=transform,
        download=download,
    )
    test_data = datasets.FashionMNIST(
        root=data_dir,
        train=False,
        transform=transform,
        download=download,
    )
    train_loader = DataLoader(
        limited(train_data, limit),
        batch_size=batch_size,
        shuffle=True,
    )
    test_loader = DataLoader(
        limited(test_data, limit),
        batch_size=batch_size,
        shuffle=False,
    )
    return train_loader, test_loader
```

Dataset 负责“按索引取一条数据”，DataLoader 负责“组成批次并在训练时打乱”。`limit` 用于快速冒烟，例如只取 512 条检查流程；正式训练时不传它。测试集不需要打乱，因为不会据此更新参数。

首次运行会下载数据。网络受限时，先解决下载或按官方说明准备数据，不要把下载失败误判为模型代码错误。下载完成后可用 `--no-download` 检查本地数据；若 torchvision 尚未完成解压，先保留默认的下载模式让它完成校验与解压。

## 五、把训练和评估写成独立函数：engine.py

```python
import torch
from torch import nn
from torch.utils.data import DataLoader


def train_one_epoch(
    model: nn.Module,
    loader: DataLoader,
    optimizer: torch.optim.Optimizer,
    device: torch.device,
) -> float:
    model.train()
    loss_function = nn.CrossEntropyLoss()
    total_loss = 0.0
    total_items = 0

    for images, labels in loader:
        images = images.to(device)
        labels = labels.to(device)
        optimizer.zero_grad(set_to_none=True)
        logits = model(images)
        loss = loss_function(logits, labels)
        loss.backward()
        optimizer.step()
        total_loss += loss.item() * len(labels)
        total_items += len(labels)

    if total_items == 0:
        raise ValueError("训练集不能为空")
    return total_loss / total_items


@torch.no_grad()
def evaluate(
    model: nn.Module,
    loader: DataLoader,
    device: torch.device,
) -> dict[str, float]:
    model.eval()
    loss_function = nn.CrossEntropyLoss()
    total_loss = 0.0
    correct = 0
    total_items = 0

    for images, labels in loader:
        images = images.to(device)
        labels = labels.to(device)
        logits = model(images)
        loss = loss_function(logits, labels)
        total_loss += loss.item() * len(labels)
        correct += (logits.argmax(dim=1) == labels).sum().item()
        total_items += len(labels)

    if total_items == 0:
        raise ValueError("评估集不能为空")
    return {
        "loss": total_loss / total_items,
        "accuracy": correct / total_items,
    }
```

训练的五步顺序必须理解：

1. `zero_grad()` 清除上一个批次留下的梯度。
2. `model(images)` 前向传播，得到 logits。
3. `loss_function()` 比较预测与正确标签。
4. `loss.backward()` 反向传播，计算各参数梯度。
5. `optimizer.step()` 根据梯度更新参数。

平均损失使用“批次损失 × 批次样本数”累加，再除以总样本数。这样最后一个不足 `batch_size` 的批次也不会被错误地当成完整批次。

评估时使用 `model.eval()` 和 `@torch.no_grad()`：前者切换 Dropout 等层的行为，后者避免记录无用梯度。`eval()` 本身不会关闭梯度，两者不能互相替代。

## 六、保存的不只是权重：checkpoint.py

只有权重还不够。下一章必须知道类别顺序、输入尺寸和训练轮次，否则即使加载成功，也可能把第 3 类解释成错误名称。

```python
from pathlib import Path
from typing import Any

import torch

from model import CLASSES, SmallCNN


def save_checkpoint(
    model: SmallCNN,
    path: str | Path,
    epoch: int,
    metrics: dict[str, float],
) -> None:
    payload = {
        "format_version": 1,
        "model_state": model.state_dict(),
        "classes": list(CLASSES),
        "image_size": 28,
        "epoch": epoch,
        "metrics": metrics,
    }
    torch.save(payload, path)


def load_checkpoint(
    path: str | Path,
) -> tuple[SmallCNN, list[str], dict[str, Any]]:
    payload = torch.load(path, map_location="cpu", weights_only=True)
    if payload.get("format_version") != 1:
        raise ValueError("不支持的模型文件格式")
    classes = list(payload["classes"])
    if payload.get("image_size") != 28:
        raise ValueError("模型要求的图片尺寸不是 28×28")
    model = SmallCNN(num_classes=len(classes))
    model.load_state_dict(payload["model_state"])
    model.eval()
    metadata = {
        "epoch": int(payload.get("epoch", 0)),
        "metrics": dict(payload.get("metrics", {})),
    }
    return model, classes, metadata
```

`state_dict()` 保存模型参数。加载时先创建相同结构的 `SmallCNN`，再把参数填进去。`map_location="cpu"` 让 GPU 上训练的检查点也能在 CPU 机器加载。

`weights_only=True` 使用受限加载模式，避免把模型文件当作任意 Python 对象反序列化。**仍不要加载来源不可信的模型文件**；文件来源、哈希、格式版本和部署权限都应管理。

`format_version` 是本教程自定义的约定，不是 PyTorch 自动提供的功能。以后模型结构或预处理发生不兼容变化时，应升级版本并明确迁移策略。

## 七、完整训练入口：train.py

```python
import argparse
import random
from pathlib import Path

import torch

from checkpoint import save_checkpoint
from data import build_dataloaders
from engine import evaluate, train_one_epoch
from model import SmallCNN


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="训练 FashionMNIST 小型 CNN")
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--batch-size", type=int, default=64)
    parser.add_argument("--learning-rate", type=float, default=0.001)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--data-dir", type=Path, default=Path("data"))
    parser.add_argument("--output", type=Path, default=Path("fashion_mnist.pt"))
    parser.add_argument("--no-download", action="store_true")
    args = parser.parse_args()
    if args.epochs < 1 or args.batch_size < 1 or args.learning_rate <= 0:
        parser.error("epochs、batch-size 必须为正整数，learning-rate 必须大于 0")
    return args


def main() -> None:
    args = parse_args()
    random.seed(42)
    torch.manual_seed(42)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"使用设备：{device}")

    train_loader, test_loader = build_dataloaders(
        data_dir=args.data_dir,
        batch_size=args.batch_size,
        limit=args.limit,
        download=not args.no_download,
    )
    model = SmallCNN().to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.learning_rate)

    metrics: dict[str, float] = {}
    for epoch in range(1, args.epochs + 1):
        train_loss = train_one_epoch(model, train_loader, optimizer, device)
        metrics = evaluate(model, test_loader, device)
        print(
            f"epoch={epoch} train_loss={train_loss:.4f} "
            f"test_loss={metrics['loss']:.4f} "
            f"test_accuracy={metrics['accuracy']:.2%}"
        )

    cpu_model = model.to("cpu")
    save_checkpoint(cpu_model, args.output, args.epochs, metrics)
    print(f"模型已保存：{args.output.resolve()}")


if __name__ == "__main__":
    main()
```

先用小数据跑通：

```bash
python train.py --epochs 1 --limit 512 --output fashion_mnist_smoke.pt
```

再用完整训练集训练两轮：

```bash
python train.py --epochs 2 --output fashion_mnist.pt
```

本章在 CPU 上的实际输出为：

```text
使用设备：cpu
epoch=1 train_loss=0.6032 test_loss=0.3964 test_accuracy=85.81%
epoch=2 train_loss=0.3805 test_loss=0.3318 test_accuracy=88.07%
模型已保存：fashion_mnist.pt
```

训练损失下降表示模型在拟合训练数据；测试准确率用于观察未见数据上的表现。两轮模型仍有很大提升空间，但本章目标是一个可训练、可评估、可部署的基线，不是追求排行榜成绩。

固定随机种子有助于复现，但不保证不同硬件、算子和依赖版本之间完全逐值一致。更严格的可复现训练还要记录依赖、数据版本、配置和确定性算子设置。

## 八、测试训练逻辑，而不只盯着 loss 曲线

新建 `test_training.py`。测试用确定性的合成图片，因此无需每次下载 FashionMNIST。合成集只用于验证训练代码，不用来宣称服装识别效果。

```python
from pathlib import Path

import torch
from torch.utils.data import DataLoader, Dataset

from checkpoint import load_checkpoint, save_checkpoint
from engine import evaluate, train_one_epoch
from model import CLASSES, SmallCNN


class TinyImages(Dataset):
    def __init__(self, count: int = 30) -> None:
        generator = torch.Generator().manual_seed(7)
        self.labels = torch.arange(count) % len(CLASSES)
        base = self.labels.float().view(-1, 1, 1, 1) / 9
        noise = torch.rand((count, 1, 28, 28), generator=generator) * 0.02
        self.images = (base + noise).clamp(0, 1)

    def __len__(self) -> int:
        return len(self.labels)

    def __getitem__(self, index: int) -> tuple[torch.Tensor, torch.Tensor]:
        return self.images[index], self.labels[index]


def test_model_output_shape() -> None:
    model = SmallCNN()
    output = model(torch.rand(4, 1, 28, 28))
    assert output.shape == (4, 10)


def test_training_reduces_loss_on_tiny_dataset() -> None:
    torch.manual_seed(42)
    loader = DataLoader(TinyImages(), batch_size=10, shuffle=False)
    device = torch.device("cpu")
    model = SmallCNN()
    optimizer = torch.optim.Adam(model.parameters(), lr=0.003)

    before = evaluate(model, loader, device)["loss"]
    for _ in range(12):
        train_one_epoch(model, loader, optimizer, device)
    after = evaluate(model, loader, device)

    assert after["loss"] < before
    assert after["accuracy"] >= 0.8


def test_checkpoint_round_trip_preserves_predictions(tmp_path: Path) -> None:
    torch.manual_seed(3)
    model = SmallCNN()
    images = torch.rand(2, 1, 28, 28)
    model.eval()
    with torch.no_grad():
        expected = model(images)

    path = tmp_path / "model.pt"
    save_checkpoint(model, path, epoch=1, metrics={"accuracy": 0.5})
    restored, classes, metadata = load_checkpoint(path)
    with torch.no_grad():
        actual = restored(images)

    assert classes == list(CLASSES)
    assert metadata["epoch"] == 1
    assert metadata["metrics"]["accuracy"] == 0.5
    assert torch.equal(actual, expected)
```

运行：

```bash
pytest -v
```

本章实测：

```text
3 passed
```

第二个测试真正执行了 12 轮反向传播，验证损失下降且合成数据上的准确率达到至少 80%。第三个测试在保存前和加载后对同一输入做预测，并要求张量逐值相等，能发现模型结构、权重或模式切换错误。

## 九、训练完成后应该记录什么

除了终端里的准确率，至少保存：

- 代码版本和依赖版本。
- 数据集名称、划分方式与下载校验。
- 模型结构、类别顺序和输入预处理。
- epoch、学习率、批次大小、随机种子。
- 训练与测试损失、准确率。
- 模型文件哈希和创建时间。

当前 `fashion_mnist.pt` 已包含权重、类别、输入尺寸、轮次和最后一轮指标。下一章会再次检查 `format_version` 与 `image_size`，并在应用启动时加载一次模型。

## 十、本章练习

1. 给训练脚本增加验证集划分，不再每一轮都使用最终测试集调参。
2. 记录每个类别的准确率，找出最容易混淆的类别。
3. 把训练轮次增加到 5，比较收益、耗时与过拟合迹象。
4. 增加学习率调度器，并把它的状态一并保存，以支持断点续训。
5. 用 `torchinfo` 或手动打印中间张量，核对每层输出形状。

## 常见问题

### 为什么训练时不用 Softmax？

`nn.CrossEntropyLoss()` 已接收未归一化 logits。重复做 Softmax 不符合这里的损失函数用法。部署展示置信度时再单独计算 Softmax。

### 为什么评估后下一轮训练要重新 model.train()？

`evaluate()` 会切换到 `eval()`。下一次 `train_one_epoch()` 开头调用 `model.train()`，恢复 Dropout 等训练行为。

### 测试准确率已经不错，可以直接识别所有服装照片吗？

不可以。FashionMNIST 是灰度、低分辨率、背景简单的数据集。真实商品图的光照、背景、构图和类别范围都不同，需要重新评估和可能的数据训练。

### GPU 上训练的模型如何在 CPU 部署？

加载时使用 `map_location="cpu"`，模型和输入都保持在 CPU。若要把输入放到 GPU，模型也必须移动到同一设备。

### 为什么测试通过但数据下载失败？

离线测试使用合成数据，只验证模型和训练代码。网络、证书、磁盘空间和下载源属于另一层问题，需要单独解决；本章的真实两轮训练结果已明确单独记录。

## 本章验收

- 能解释 `[N, 1, 28, 28]` 和 `[N, 10]` 各维度的含义。
- 能按顺序说出 zero_grad、forward、loss、backward、step。
- 训练和评估分别切换正确模式，评估不记录梯度。
- 模型输出 logits，训练时没有提前 Softmax。
- 实际训练得到 `fashion_mnist.pt`，检查点含类别与预处理信息。
- 3 项离线测试通过，保存再加载后的预测逐值一致。
- 不把合成数据测试成绩当作 FashionMNIST 成绩，也不把本模型当成通用服装识别器。

下一章日期为 **2027 年 1 月 22 日**：把这个检查点加载到 FastAPI，提供图片上传、Top‑3 预测、健康检查和容器部署入口。

[继续阅读第 8 章：FastAPI 模型部署与总验收](/2027/01/22/2027-01-22-python-practice-08-model-deployment/)

*本章封面由 AI 辅助生成。*
