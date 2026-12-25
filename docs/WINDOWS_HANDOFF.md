# Windows 交接：在 RTX 4070 / 9700X3D / 32GB DDR5 上继续训练

- 交接时间：2026-12-25 14:18 CST
- 目标机器：Windows + RTX 4070（12GB）+ Ryzen 7 9700X3D（8 核 16 线程）+ 32GB DDR5
- 当前状态：训练由 owner 暂停（2026-12-25 14:05:55 CST，`pauseReason: owner asked to pause and reconsider Python/GPU training`）。Mac 上的训练进程已不在跑，**不要**把暂停当失败，也不要重新从零开始。

## 1. 当前训练进度（不要丢）

| run | 标签 | 最新 checkpoint | manifest reachedIteration | totalGames | totalSteps |
|---|---|---|---|---|---|
| `dragapult01-a` | 多龙01 · 模型A | `iter-040` | 40 | 320 | 68,890 |
| `dragapult01-b` | 多龙01 · 模型B | `iter-030` | 33 | 264 | 62,647 |

两个 run 的目标都是 **60 iterations**。配置（从 manifest 读取）：
`iterations 60, gamesPerIter 8, maxSteps 400, epochs 3, minibatch 256, lr 3e-4,
entropyBeta 0.01→0.004, valueCoef 0.5, clip 0.2, gamma 0.995, checkpointEvery 5,
hidden 64, hidden2 64, seed dragapult01-a-v1 / dragapult01-b-v1`。
算法：01 镜像自我对弈 PPO（A2C 风格 return，clipped objective）。

关键细节：

- A 已跑完 40 轮并在第 41 轮中途暂停：`games/iter-041/` 里有 6 个未完成轮次的记录。它们没有 checkpoint，恢复时会被回滚重打。
- B 的 manifest 显示到第 33 轮（8×33=264 局），但最后 checkpoint 是 `iter-030`：31–33 轮的权重从未保存。**只能从 30 恢复，31–33 会重打（24 局）**。
- 暂停时日志里最近的指标：A `policyLoss -0.00468 / valueLoss 0.24352 / entropy 1.27789`；
  B `policyLoss -0.0071 / valueLoss 0.17101 / entropy 1.48182`。这些是训练统计，不是强度结论。
- 已有独立评估（iter-025）：A vs B 25:15（40 局，A 62.5%，95%CI 47–75.8%）；
  A vs random 36:4（40 局，90%）；B vs random 26:14（65%）；
  A vs scripted 9:11（20 局，45%）；B vs scripted 5:15（25%）。
  样本小，别把这些当成稳定棋力结论。

## 2. 为迁移做的代码改动（已在本机测试）

这些改动都在 `practice/train/`，没有动正在暂停的训练数据：

1. **可移植的 checkpoint 路径**：manifest 里每个 checkpoint 存的是 Mac 的绝对路径
   （`/Users/kerglixue/.../checkpoints/iter-040.json`），复制到 Windows 后会全部失效。
   新增 `checkpointPath(root, runId, cp)`（`trainer.mjs`）：先找
   `training/runs/<runId>/checkpoints/<label>.json`，找不到才用 manifest 里的旧路径。
   `trainer.mjs` 的恢复、`viewer.mjs` 的模型对展、`eval.mjs` 的模型加载都改用它。
   旧 manifest 不需要手工改。
2. **恢复时自动清理 checkpoint 之后的半成品**：`trimToCheckpoint`（`trainer.mjs`）——
   以最新 checkpoint 为准，删除（移动到别处）该轮之后的 metrics / games index 行，
   把对应 `games/iter-XXX` 目录移到
   `training/runs/<runId>/rolled-back/<timestamp>/`（不删除，只是不再计入）。
   所以恢复不会出现重复的 iteration 行、重复的 totalGames，也不会读到旧轮次的脏文件。
   实际效果：A 会回滚 iter-041 的 6 局；B 会回滚 31–33 轮（24 局）。
3. **`--resume` 自动继承 manifest 配置**：`train.mjs` 在 `--resume` 且 manifest 存在时，
   未在命令行给的迭代数、seed、超参数、奖励权重都从 manifest 继承。
   直接 `bun practice/train/train.mjs --run dragapult01-a --resume` 就会继续到 60，
   不会因为忘了传 `--iterations 60` 而变成 30。
4. **Adam 优化器状态写进 checkpoint**：`model.mjs` 的 `toJSON/fromJSON` 增加了
   `optimizer: { adamT, gradSteps, adamM, adamV }`（checkpoint 由 1.5MB → ~2.5MB）。
   以后保存的 checkpoint 可以精确续训。**已有的 iter-040 / iter-030 是老格式，不含
   optimizer 状态**：恢复后权重正确，但 Adam 的 m/v 从 0 开始，所以恢复后的下一步更新
   与原本连续的轨迹不会逐位一致。这是可接受的，只是要知道。
   
   实测（临时副本）：B 从 iter-030 恢复重打 iter-031，rollout 的步数/胜负与原来完全相同
   （2294 步，2:4，trunc 2），但训练指标（`policyLoss -0.00678` vs 原来 `-0.00491`）不同，
   原因就是旧的 Adam 状态没法恢复。这是正常现象，不代表恢复失败。

新增/更新的测试：

- `practice/train-resume.test.mjs`：断点回滚去重、坏掉的旧绝对路径、Adam 状态精确续训。
- `practice/train-replay.test.mjs`：离线回放单文件导出（上一项工作）。
- 原有 `practice/train.test.mjs`。

迁移前最后一次完整运行（全部通过）：
`bun test practice/train.test.mjs practice/train-resume.test.mjs practice/train-replay.test.mjs` → 9 pass / 0 fail。

## 3. Git 交接（不用打包）

全部内容已提交到 `main` 并推到 origin，目标机直接 clone 即可：

```powershell
git clone git@github.com:KergliXue/ptcg-with-codex.git
cd ptcg-with-codex
```

仓库里已经包含：

- `practice/train/`、`practice/train*.test.mjs`（训练代码和测试）
- `training/runs/`（两个 run 的 checkpoints / metrics / games / manifest）
- `training/evaluations/`、`training/exhibitions/`、`training/exports/`（回放和评估用）
- 卡图：`packages/play/src/assets/practice-card-art/`（`index.json` + 116 张图，约 21MB）
  已从 `.gitignore` 移出并纳入 Git，clone 后不再需要离线卡图包

不需要（也没有）`node_modules`；训练和练牌只依赖 **Bun**。`practice/.local-*/` 仍被忽略
（对局私钥/本机存档，不应入 Git）。`.DS_Store`、`training/logs/*.pid` 是 Mac 的垃圾/旧 PID，可忽略。

## 4. Windows 上第一次启动

PowerShell（项目根目录）：

```powershell
# 1) 安装 Bun（只需一次；目标版本 1.3.14）
powershell -c "irm bun.sh/install.ps1 | iex"
bun --version

# 2) 确认代码与测试在 Windows 正常
cd C:\path\to\ptcg-with-codex
bun test practice/train.test.mjs practice/train-resume.test.mjs practice/train-replay.test.mjs

# 3) 启动训练监控（另开一个 PowerShell 窗口，保持运行）
bun practice/train/viewer.mjs --port 12100 --root training
# 浏览器打开 http://127.0.0.1:12100/
```

训练监控的三个 tab（仪表盘 / 模型对展 / 对局回放）和导出功能都不依赖 Mac。
回放可以直接打开 `http://127.0.0.1:12100/#replay=final-025-ab__000__a1`。

### 继续训练

两个 run 各占一个进程，分别开 PowerShell 窗口：

```powershell
bun practice/train/train.mjs --run dragapult01-a --resume
bun practice/train/train.mjs --run dragapult01-b --resume
```

不改参数时它们会读 manifest 的 seed / iterations 60 / 超参数。
预期：

- A 从 iter-041 开始到 60（20 轮）；开始时 iter-041 的旧半成品被移入
  `training/runs/dragapult01-a/rolled-back/.../iter-041/`。
- B 从 checkpoint 30 开始：metrics 暂时恢复为 1–30，31–33 被移入 `rolled-back/`，再打 31→60。
- M1 Max 上单独跑一轮 8 局约 12–20 秒（之前并行跑 validate 时更慢）；Windows 上应相近或更快。
  两个 run 分别约 5–10 分钟和 8–12 分钟。别同时跑大量 validate/eval 把单核吞吐压下去。
- 如果启动失败：`train.mjs` 会把 manifest 写成 `status: failed` 并留下 error。

完成后跑独立评估（示例）：

```powershell
bun practice/train/eval.mjs --a dragapult01-a:60 --b dragapult01-b:60 --games 10 --eval final-060-ab
bun practice/train/eval.mjs --a dragapult01-a:60 --b random --games 10 --eval final-060-a-random
bun practice/train/eval.mjs --a dragapult01-b:60 --b random --games 10 --eval final-060-b-random
```

## 5. 关于 RTX 4070：我的建议（先别急着转 PyTorch）

### 事实

- 当前网络：`870` 维状态 → `64` tanh → `64` tanh → `200` 维动作头 + value，
  **72,969 个参数**（`mlp2-tanh-64-64`），纯 JS 实现，权重 + Adam 全在 CPU。
- 本机实测（M1 Max，4 局 785 步，相同 seed）：
  - 不训练（epochs 0，只 rollout）：3.62 s
  - epochs 3：3.96 s
  → **PPO 更新只占约 0.34 s（<10%），rollout/环境模拟占 90% 以上**。
  8 局的一轮平均 21.4 s（约 97 steps/s；受并行 validate 干扰时更慢）。
- 所以现在把 trainer 直接搬到 GPU 收益很小：小 MLP 的 GPU 启动开销比计算还大；
  真正的瓶颈是 JS 引擎每步的模拟 + 特征编码，**是 CPU 的活**。

### 建议的顺序

1. **先不改算法**：Windows 上用 Bun 把 60 轮跑完，验证 checkpoint 续训、评估流程正常。
   这是当前成本最低、风险最小的路径。
2. **下一步做并行 rollout，而不是先上 GPU**：9700X3D 有 8 核 16 线程、32GB 内存，
   现在是 1 个 run 1 个进程 ≈ 1 核。把自行对弈的 rollout 拆成多个 JS worker
   （8–12 个进程/worker_threads 都可以），每轮把这些样本汇总做一次 PPO 更新，
   单策略的数据量和速度预计能提升数倍。这比 GPU 对现有模型的帮助大得多。
3. **如果要 GPU / PyTorch（值得做，但先想清楚边界）**：
   - **不要**为了 GPU 把模拟器/rules 重写到 Python（`practice/vendor` + `match.mjs` 的
     随机数、逐卡规则、回放校验都是资产，重写风险很大）。
   - 推荐边界：**JS 仍是环境和采样权威**（rollout、合法动作、特征、seed、回放）；
     **Python + PyTorch（CUDA）做 learner**：加载 JS 导出的权重 / 训练样本，
     在 GPU 上做 PPO 更新。需要给 rollout worker 加一个导出轨迹的接口
     （state 870 维、每个候选动作的 200 维特征、chosen index、oldLogp/value、reward）。
   - 先做 parity 测试（同一状态 JS 和 PyTorch 的 logits/概率一致），再换模型。
   - GPU 真正回本的点是**放大网络**（如 256–512 宽）或加历史 transformer / batched
     推理；RTX 4070 的 12GB 足以做这些。先小后大，并用 `eval.mjs` 的固定种子对局
     验证提升，不看 loss 自嗨。
   - 如果走这条路，建议 **WSL2 Ubuntu 24.04**：Windows 装 NVIDIA 驱动即可，PyTorch
     CUDA 装在 WSL 内；仓库放在 WSL 的文件系统里（不要放 `/mnt/c`，IO 慢）。
     Bun 在 WSL 里正常跑，Windows 浏览器通过 `127.0.0.1:12100` 访问（WSL 本地端口转发）。
     也可以原生 Windows 装 Python 3.12 + CUDA 版 PyTorch，但不是必需。
   - 建议在进入这一步前先记录基线吞吐与评估结果（见上），换 GPU 栈后逐项对比。

一句话：**现在 4070 不是瓶颈，先在 Windows 上把 Bun 续训跑通；然后做 CPU 并行
rollout；PyTorch/GPU 留到网络放大时做，JS 模拟器不动。**

## 6. 迁移验收清单

- [ ] `bun --version` = 1.3.14
- [ ] `bun test practice/train.test.mjs practice/train-resume.test.mjs practice/train-replay.test.mjs` 全过
- [ ] 监控 `http://127.0.0.1:12100/` 打开，回放页能打开一条历史对局
- [ ] `--run dragapult01-a --resume` 从 41 开始，`--run dragapult01-b --resume` 从 31 开始（从 cp30）
- [ ] `training/runs/*/rolled-back/` 出现被回滚的 iter-041 / iter-031..033
- [ ] 跑完 60 后 metrics 的 iteration 连续无重复，总 games = 480
- [ ] 用 `eval.mjs` 生成 final-060 评估，和 final-025 对比
