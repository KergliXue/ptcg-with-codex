# Python / PyTorch 多进程训练

在原 JS 训练器之外新增的 learner：**JS/Bun 仍是环境与采样权威，Python/PyTorch 做 PPO 更新与多 run 调度**。不改模拟器、特征或回放格式；产物仍是原生 `ptcg-train-run-v1`，可被 `viewer.mjs`、`eval.mjs`、`validate.mjs` 和 `train.mjs --resume` 读取。

## 架构

- **1 个 Python 进程 / 1 个 CUDA learner**：维护每个 run 的网络权重、Adam 状态、checkpoint 与 manifest，并串行提交 GPU 更新。
- **N 个常驻 Bun 子进程**（[`python_worker.mjs`](../train/python_worker.mjs)）：每个进程是独立的操作系统进程，负责 `TrainingEnv` 模拟、合法动作、特征、采样 RNG、奖励、PPO 轨迹和可回放对局落盘。
- **run 内同步、run 间交错**：一轮的所有对局必须来自同一个冻结策略快照；不同 run / 模型 / 卡组的对局任务轮流进入共享 worker 池。A 轮完成后立即用其样本做 GPU 更新，其他 run 的 rollout 可同时继续。
- **双精度 parity**：actor 和原 JS learner 都是 IEEE-754 double；PyTorch learner 也用 float64（仅 72,969 个参数）。实测同一随机初始化、同种子、两个 PPO 迭代后，所有参数最大绝对差 `<1e-10`，Adam 矩 `<1e-13`。对单候选的强制行动显式保持零梯度，避免浮点残差被 Adam 放大。
- **断点续训**：继承旧 manifest 的 seed、超参数、奖励权重和原始迭代预算；缺 Adam 的旧 checkpoint 从零矩继续（权重不变）。只保留最新 checkpoint 及之前的记录，较新迭代移入 `runs/<runId>/rolled-back/<timestamp>/`，不删除。
- **暖启动**：新 run 的 `initFrom: "run:iteration"` 等待源 run 到达该 checkpoint 后复制权重并**重置 Adam**，用于换对手后的新目标。

## 支持的模式

- `self-play`：同一策略坐两个座位（多龙镜像）。
- `asymmetric`：目前验证的是 `decks: [1, 9]`、`learnerDeck: 1`、`opponent: "scripted"`。模型只控制多龙席位，马长由固定规则脚本控制；每轮一半对局多龙在 1 号位、一半在 2 号位。只收集受控方决策。**对手不是训练出的马长模型。**

## 环境（Windows 实测）

- Bun 1.3.14（无全局 `bun` 时 `npx.cmd --yes bun@1.3.14 --version` 会把二进制放进 npm cache，`rollout.py` 会自动定位；也可用 `PTCG_BUN` 指向 `bun.exe`）。
- Python 3.12.14，PyTorch 2.16.0+cu132（CUDA 13.2），NumPy 2.5.5，pytest 9.2.0。
- 实测 GPU：NVIDIA GeForce RTX 5070，12GB，compute capability 12.0。
- 本仓库 venv 位于 `.venv/`（已忽略）：

```powershell
uv python install 3.12
uv venv --python 3.12 .venv
uv pip install --python .venv\Scripts\python.exe torch --torch-backend=auto
uv pip install --python .venv\Scripts\python.exe -r practice\train_py\requirements.txt
```

## 运行

```powershell
$env:PYTHONIOENCODING = 'utf-8'
.\.venv\Scripts\python.exe -u -m practice.train_py.train `
  --plan training\python_configs\quick_validation.json
```

也可用 `--workers N`、`--device cuda|cpu`、`--root <training root>` 覆盖计划。plan 格式为 `ptcg-python-plan-v1`，见 [`quick_validation.json`](../../training/python_configs/quick_validation.json)。

本轮计划：A/B 从各自最新 checkpoint 续训到 60；新 run `dragapult09-c` 等 A:060 完成后暖启动，以多龙方对固定脚本马长训练 60 轮。它是新 run、新 seed、新 Adam 轨迹，但**权重不是随机初始化**。

产物：

- `training/runs/<runId>/manifest.json`、`metrics.jsonl`、`games/index.jsonl`、`games/iter-XXX/*.json`、`checkpoints/iter-XXX.json`。
- `training/python_artifacts/last_train_summary.json`：本轮启动的耗时、硬件、各 run 汇总、各 worker 完成的局数。
- `training/python_artifacts/worker-logs/`：worker 诊断输出（已忽略）。

## 独立评估

镜像沿用原工具：

```powershell
bun practice/train/eval.mjs --a dragapult01-a:60 --b dragapult01-b:60 --games 10 --eval final-060-ab
```

非镜像/固定卡组使用 [`eval_matchup.mjs`](../train/eval_matchup.mjs)，每个 seed 打两局：多龙分别坐 1、2 号位，卡组随策略换位，使用原生 JS `PolicyModel` 确定性 argmax：

```powershell
bun practice/train/eval_matchup.mjs --learner dragapult01-a:60 --learner-deck 1 `
  --opponent scripted --opponent-deck 9 --games 20 --eval baseline-a60-vs-scripted-machamp
bun practice/train/eval_matchup.mjs --learner dragapult09-c:0 --learner-deck 1 `
  --opponent scripted --opponent-deck 9 --games 20 --eval baseline-c000-vs-scripted-machamp
bun practice/train/eval_matchup.mjs --learner dragapult09-c:60 --learner-deck 1 `
  --opponent scripted --opponent-deck 9 --games 20 --eval final-060-c-vs-scripted-machamp
```

训练中的 `learnerWinRate` 是不断变化的采样策略在训练对局中的滚动统计，**不能当作固定策略强度**。截至提交时上述独立评估尚未运行。

## 测试

```powershell
bun test practice/train.test.mjs practice/train-resume.test.mjs practice/train-replay.test.mjs
.\.venv\Scripts\python.exe -m pytest practice\train_py\tests -q
```

Python 测试覆盖：跨语言 RNG 逐值一致、回滚隔离、同种子 JS/双精度 CUDA PPO 的权重与诊断 parity、Python 对局的 JS 回放审计、Python checkpoint 被原生 JS 加载并由 JS `--resume` 接续。

## 已知性能问题（本轮未修）

多龙 vs 马长时，`legalActions` 有时仍返回会被引擎拒绝的进退/道具动作。worker 沿用原训练的“尝试 → 拒绝 → 排除再采样”；`Match.act` 的失败路径会从头重放历史，后期出现多次拒绝时单局可慢到数十秒（训练日志与指标里的长尾）。这只影响吞吐，不影响对局合法性与可回放性；后续可在派发前过滤引擎确定拒绝的动作，或让恢复用快照替代全历史重放。本轮保留原始行为，未在训练中途改算法。
