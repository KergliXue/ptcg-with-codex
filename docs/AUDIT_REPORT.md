# P0 现有项目审计报告

- 日期：2026-12-25
- 状态：**P0 审计已执行并交付，等待项目 owner 评审与技术决策；本报告不自行宣告 P0 通过，也不授权 P1 重构、训练或选定神经网络架构。**
- 仓库：`/Users/kerglixue/Documents/Code/ptcg-with-codex`
- Git 基线：`main` @ `ed70157b`；工作区含审计开始前已有的本地修改（见 §2）。审计没有 commit、revert 或 stage。
- 计划：`MASTER_PLAN.md`（当前在仓库根目录，未跟踪；计划与启动说明引用 `docs/MASTER_PLAN.md`；路径决策 D5 待定）。
- 证据等级：`已验证` = 实际执行或观测；`静态` = 阅读代码/配置；`缺失` = 未发现；`未知` = 本轮无法确认。详细证据见 `docs/audit/engine.md`、`docs/audit/practice-platform.md`、`docs/audit/legacy.md`。
- 约束遵守：未进行大规模重构；未训练、未引入 RL/神经网络；未删除已有功能；未修改测试标准；未修改其他 Agent 负责的产品模块；未操作玩家正在使用的服务/存档。

## 0. 结论摘要

**一句话：** 仓库已有可运行的现代练牌器和大量规则/测试资产，但还不是一个“可训练、可公平评估”的模拟器。当前最重要的工作不是选网络，而是先确定唯一规则核心，补齐观察/合法动作/确定性/信息隔离边界，并把 legacy 服务的阻断级信息暴露隔离掉。

| 关键问题 | 审计结论 |
|---|---|
| 现在能训练吗？ | **不能。** 没有 Python/RL/神经网络、状态编码、训练循环、评估 harness、训练遥测或可视化。 |
| 当前模拟器可信到能打竞技 AI 吗？ | **不能。** 28 个 practice 测试、838 个 legacy Node specs 只证明被覆盖路径；无正式规则/赛制版本，116 卡中绝大多数无专属测试，未跑 10,000 局随机自对弈。 |
| Legacy 服务能用于公平对战/评估吗？ | **不能按现状使用。** 存在完整手牌/牌库/奖赏暴露、提示越权、全员广播、弱默认鉴权等缺陷；建议隔离，修复列为 P1，详见 F-01/F-02。 |
| 当前 LLM 是战术分析层吗？ | **不是。** 只是练习室里的 Codex 对手与赛后复盘；真实 CLI/模型未有效验证，无独立工具数据支撑的战术分析。 |
| 有两套引擎怎么办？ | 建议以现代 `practice/vendor` 为规则核心候选，legacy 保留为参考/基础设施来源；**不在 P0 合并**，需 owner 在 P1-01 确认 D1。 |
| 有没有任何可宣称的竞技能力？ | **没有。** 无评估 harness、无胜率/Elo；P0 数字全部是吞吐/延迟，不是棋力。 |
| 下一步是什么？ | Owner 审阅本报告与 ADR-0001，确认 D1–D7；然后执行 `docs/P1_TASKS.md`。P0 退出由 owner 签字，不由本报告自行认定。 |

**推荐路线（待确认）：** 现代 `practice/vendor` 作为目标现代卡池的规则核心；legacy 作为参考/归档并隔离服务；新建统一的环境/观察/动作/训练边界；先做 P1 的隔离、确定性、合法动作、规则/卡效覆盖和 10k 局门禁，再进入 P2/P3。若 owner 的第一阶段目标是 legacy 老赛制，则规则核心选择需要重新评估；无论哪种选择，F-01/F-02/F-05/F-06 的问题都成立。

### P0 交付物清单

| 交付物 | 位置 | 状态 |
|---|---|---|
| 主审计报告 | `docs/AUDIT_REPORT.md` | 本文件 |
| 详细证据（现代引擎） | `docs/audit/engine.md` | 已交付（407 行） |
| 详细证据（练习平台/LLM） | `docs/audit/practice-platform.md` | 已交付（646 行） |
| 详细证据（legacy） | `docs/audit/legacy.md` | 已交付（525 行） |
| 当前架构与依赖图 | `docs/ARCHITECTURE.md` | 本轮新建 |
| 项目状态 | `docs/PROJECT_STATUS.md` | 本轮新建 |
| P1 具体任务拆分 | `docs/P1_TASKS.md` | 本轮新建，共 10 项任务 + 决策门 |
| ADR | `docs/adr/0001-p0-audit-baseline.md` | 本轮新建，状态 Proposed |
| 可复现基准脚本 | `scripts/benchmark_p0.mjs` | 本轮新增 |
| 基准结果 | `docs/audit/benchmark-p0.json` | 本轮生成 |
| 规则/状态/动作/评估规范 | — | **缺失**；P1-01/P1-05 产出 |

审计开始时 `docs/` 整个缺失，`docs/MASTER_PLAN.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT_STATUS.md` 均不存在；`MASTER_PLAN.md` 由 owner 在审计过程中提供到仓库根目录。因此本报告中的架构/状态文档是**审计后补建**的现状记录，不是审计开始的输入。

## 1. 目标、范围与方法

### 1.1 任务目标

按 `MASTER_PLAN.md` §6，先回答现状问题，再允许进入 P1：现有引擎/规则/状态/合法动作/隐藏信息/随机数/对局记录/性能/LLM 耦合分别是什么状态；哪些可复用、哪些要重构；P1 应该具体做什么。治理约束是：**P0 完成前不进行大规模重构、训练或最终神经网络选型。**

### 1.2 做法

1. 阅读要求文档：`AGENTS.md`、`README.md`、`practice/README.md`、根目录 `MASTER_PLAN.md`，并确认 `docs/` 的缺失情况。
2. 静态阅读两套实现：`packages/{common,sets,server,simple-bot,play}` 与 `practice/{match,server,chat,seat,review,library,registry,presets,vendor}`；重点检查状态复制、观察投影、提示/动作、随机数、重放、持久化、LLM 输入边界、鉴权。
3. 动态验证（practice，当前工作区）：运行 3 个测试文件；在隔离端口启动临时服务探测 HTTP 边界；运行本轮新增 benchmark；通过临时脚本验证状态序列化、隐藏字段、确定性。
4. 动态验证（legacy）：复制到 `/tmp/ptcg-legacy-audit` 后安装、测试、编译、构建；不修改工作区；legacy 服务/数据库未做端到端启动。
5. 并行审计由三位 teammate 完成详细笔记；Lead 复核关键结论、做交叉验证、统一严重度与 P1 任务。证据和行号见 `docs/audit/*.md`。

### 1.3 本轮明确没有做的事

- 没有重构、合并两套引擎、改动规则代码、删除/修改测试、改产品配置。
- 没有启动训练、没有实现评估 harness、没有选神经网络/搜索算法、没有使用训练数据。
- 没有真实 Codex CLI 成功运行验收、没有浏览器 UI 手工测试、没有 10,000 局随机对局、没有 legacy 服务端到端安全复现。
- 没有把“计划中的能力”写成“已验证能力”。

## 2. 基线、仓库状态与可复现性

### 2.1 工作区不是 HEAD 的干净快照

审计开始时已有 **11 个修改的已跟踪文件**：`package.json`、`packages/play/src/practice-editor.ts`、`practice/README.md`、`practice/chat.mjs`、`practice/editor-catalog.mjs`、`practice/library.ts`、`practice/match.mjs`、`practice/public/app.js`、`practice/public/index.html`、`practice/public/style.css`、`practice/server.mjs`。另有 **6 个未跟踪的基线文件**：`practice/card-art-list.md`、`practice/cards-chs.json`、`practice/chat.test.mjs`、`practice/chs.test.mjs`、`practice/import-nodecg.mjs`（以及审计中 owner 提供的 `MASTER_PLAN.md`）。

`practice/library.ts` 直接导入未跟踪的 `cards-chs.json`，而 `chat.test.mjs`/`chs.test.mjs` 也是未跟踪的。**从当前 `HEAD` 全新 clone 不能复现被审计的 28 个测试和 116 卡池**；这是阻断级可复现性问题（F-04），不是文档措辞问题。

### 2.2 本轮实际新增/修改的文件

本轮新增（均为审计文档/工具；**未修改上述既有产品文件**）：

- `docs/AUDIT_REPORT.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT_STATUS.md`、`docs/P1_TASKS.md`
- `docs/adr/0001-p0-audit-baseline.md`
- `docs/audit/engine.md`、`docs/audit/practice-platform.md`、`docs/audit/legacy.md`、`docs/audit/benchmark-p0.json`
- `scripts/benchmark_p0.mjs`
- 根目录 `MASTER_PLAN.md` 由 owner 提供，未由本审计编辑。

临时副作用：审计在隔离端口 12029 创建的 `practice/.local-12029/` 已删除；`.local-12023` 未触碰；teammate 的 12099–12101 临时目录已清理。一次 tokenless `/api/chat` 探测返回 202 并在后台启动了配置的 Codex CLI（见 §9.2），其输出未被读取、完成状态与配额影响未知。

### 2.3 环境

- macOS 27.3.0（Darwin arm64），Apple M1 Max，10 个逻辑 CPU，32 GiB RAM。
- Bun 1.3.14；系统 Node v22.22.3（benchmark 在 Bun 内执行）。
- 工作区没有根 `node_modules`。legacy 测试在 `/tmp/ptcg-legacy-audit` 的独立副本中进行。
- 没有发现/验证 NVIDIA CUDA 设备；当前不是训练硬件预算的确认依据（D4）。

### 2.4 已运行的测试与真实结果

| 范围 | 命令（实际） | 结果 | 没覆盖什么 |
|---|---|---|---|
| Practice | `bun test practice/check.test.mjs practice/chat.test.mjs practice/chs.test.mjs` | **28 pass, 0 fail；2,075 个 expect()；约 1.4 s**（check 19 / chat 6 / chs 3） | HTTP 鉴权/回溯/持久化、浏览器 UI、真实 Codex CLI/模型、全部卡效、随机 fuzz、10k 局 |
| Legacy Node（隔离副本） | 按 `docs/audit/legacy.md` §5.3：`npm test -w packages/<pkg>`，common/sets/simple-bot/server | **243 / 516 / 44 / 35 specs，全部通过；共 838** | 服务端到端、socket/鉴权、状态脱敏、replay 访问、数据库运行时 |
| Legacy Play（隔离副本） | Karma ChromeDocker（repo 自带 `--no-sandbox`） | **134 executed：131 pass，3 fail**（`MessageComponent`、`DeckEditComponent`、`SetNewPasswordComponent`，缺 `ActivatedRoute` provider）；默认 ChromeHeadless 被 sandbox 阻止、无断言 | 不是“全部通过”；3 个失败未与父提交对照，未修复 |
| Legacy 构建 | 4 个 Node 包 compile + lint；`ng build -w packages/play` | 4 包 compile/lint 成功；Angular build 成功（8.71 MB raw initial） | `node start.js` 未启动（--ignore-scripts 未构建 sqlite3 原生绑定）；MySQL 配置声明与依赖不匹配；未跑数据库 |
| 根测试 | `npm test` | **失败占位脚本**（`Error: no test specified`） | 项目主入口没有可用测试命令 |

Legacy 安装实际使用：`npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/ptcg-npm-cache3 --registry=https://registry.npmjs.org/`，1,894 个包、约 20 s；默认镜像/缓存尝试曾报 EPERM/Tencent E451。Play 的 `ChromeHeadless` 失败是 sandbox 限制；`ChromeDocker` 下的 3 个 DI 失败是已验证的测试套件缺陷（未确认是否为父提交已有）。`node start.js` 失败是安装方式导致 sqlite3 原生绑定未构建，**不等同于产品启动缺陷**；但 MySQL 默认配置缺 `mysql2` 是静态配置/依赖缺陷，服务运行时整体仍为未知。

### 2.5 Practice 隔离 API 探测

在临时端口上：

- Host 不匹配 → 403；浏览器跨站 `Sec-Fetch-Site: cross-site` 的 `/api/state` → 403；非法 `Origin` 的 `new` → 403。**浏览器 CSRF 层有效。**
- 无 `Authorization` 的本地 `/api/state` → 200（**默认是 seat 1**）；seat-2 token 的 view 不含 `deckLists`、对手手牌是数量；seat-2 token 的 `/api/chat` → 403。
- 独立探测（12101）：无 Authorization + 本地伪造匹配 Origin 的进程可读玩家手牌/牌组、`POST /api/action` `new`/`answer`、`POST /api/chat`（202）。这证明这是**本地进程信任边界**，不是身份认证。
- 静态 seat-2 token 直接 POST `/api/action` 的 `["rewind",1]` 和 `["concede"]` 均 → 200（与 `chat.seat()`/MCP 的白名单矛盾）；`/api/action` 的 `new`/`close` 仍仅 seat 1。
- 终局后 `/api/review` 对 seat-2 token 返回 200；这是 README/`seat.mjs review` 设计的一部分，未泄露 RNG/未来/对手隐藏牌，**不是玩家隐藏信息泄漏**；但它也可无 token 读取，且覆盖历史归档。
- 以上是本地隔离探测，不是远程可利用性证明。

### 2.6 本轮 P0 benchmark（最新一次）

脚本：`bun scripts/benchmark_p0.mjs`；结果：`docs/audit/benchmark-p0.json`。使用 pass-only 随机策略，**测吞吐/延迟，不测棋力**；设置 `quick=true`，所以结论包含练习室的开局启发式影响。机器为共享环境，单次运行、样本小，先前重复运行出现过约 20% 波动。

| 指标 | 最新结果 |
|---|---|
| Setup，200 局（9 预设轮换） | 550.54 ms；2.75 ms/局；363.3 局/s |
| `view`，20,000 次 | 104.49 ms；5.22 µs/次 |
| 完整状态 clone（`new Simulator(state)`，100 次） | 0.119 ms/次（含 Store 构造） |
| 完整状态序列化（20 次） | 45,799 B；serialize 0.931 ms；deserialize 8.755 ms |
| Pass-only 完整对局（20 局） | 4,970.32 ms；1,871 actions；376.4 actions/s；4.02 局/s；平均 96.3 条 history/局 |
| 上述对局重放 | 1,926 steps；2.51 ms/step；241.75 ms/局；0 个 view mismatch |
| 保留对象后的内存 | heap 73.7 MiB / RSS 480.9 MiB（保留 200 setup matches + 20 full games + 100 simulators；不是每局稳态内存） |

结论：单进程 pass-only 约 3–4 局/s、约 300–376 actions/s；相对 Master Plan 的示意性 20 局/s 目标偏低，需在 P1-06 明确目标并优化/并行化。`StateSerializer` 的完整状态**包含双方私密区域**，绝不能发送给玩家或 LLM；`Date.now` 也会使完整状态序列化在不同时间点不一致（见 F-07）。

## 3. 架构与模块依赖现状

详见 `docs/ARCHITECTURE.md` 和 Mermaid 图。核心事实：

- 仓库由**两套互不调用、状态模型不兼容的实现**构成：
  - Legacy RyuuPlay：`packages/common`（状态/Store/reducer/effect/prompt/序列化/Replay）、`sets`（861 个运行时注册卡，15 个老系列，3 个格式：Standard 274 / EX 325 / Base 262）、`server`（Express + Socket.IO + TypeORM/MySQL）、`simple-bot`（启发式全信息 bot）、`play`（Angular 客户端）、`cordova`。
  - Practice：Bun HTTP 服务 + `practice/match.mjs` + `practice/vendor` 现代 fork（Store/effect/prompt/序列化/Replay/Simulator）+ 116 张选用卡/9 套预设 + Codex 对手适配层。
- Practice 对 `@ptcg/*` **零导入**；可选 Angular 编辑器（`packages/play`）是唯一旧栈连接，但资产未构建（`/api/library` 返回 `editorAvailable:false`）。两栈的卡、规则、测试、服务均不共享。
- Legacy 服务不是“无数据库”：配置使用 TypeORM + MySQL（`config.ts`），`init.js` 本地切 SQLite；模型含 users/decks/matches/replays/avatars/messages/conversations。Practice 无数据库，使用 `.local-<port>/` 下的 JSON（目录 0700、文件 0600、原子 rename）。
- 9 套预设全部 60 张、116 张卡通过 `DeckAnalyser`（60 张、基础宝可梦、4 张同名上限、ACE SPEC/Radiant/Star/Prism/Unown/Arceus 规则）；**没有赛季/轮换/禁卡/勘误/regulation mark 的赛制校验**。`GameSettings.format=STANDARD` 只是标签。
- Legacy 卡池：861 运行时卡（639 宝可梦 / 181 训练家 / 41 能量；15 个系列；静态导出卡类 862，差 1 为 Fossil Ditto 被注释停用）。Practice 116 = 115 个 vendor 卡 + 本地 `MeowthCN`；与 legacy **0 个 fullName 重合**，24 个 plain name 重合（不同印刷/实现，如 Ultra Ball、Rare Candy、基础能量、Gardevoir ex 等），不能据此复用代码。
- 115 张 vendor 选用卡来自 126 个卡文件/24 个 set group；11 个文件未被选用。Vendor 无 package.json/tsconfig，Bun 直接执行；严格 `tsc` 会因仅类型缺失的 import 失败，需在 P1 处理。
- 无 `src/ptcg_ai`、无 Python 文件、无训练/评估代码、无神经网络；没有 Master Plan 目标布局（`configs/`、`src/ptcg_ai/{env,rules,features,...}`、`services/`、`web/`）。

**复用/重构边界（建议，非最终决定）：**

- **优先复用为规则核心：** `practice/vendor` 的现代规则/card 实现 + 116 卡/9 预设范围；需要在其外建立版本化环境层，而不是让 UI/LLM 定义接口。
- **保留为参考/基础设施来源：** legacy 的 engine 行为测试、Replay/Serializer/Simulator 设计、测试纪律；**不要整体合并 legacy 卡代码**（861 老卡 vs 116 现代卡，零 fullName 重合）。
- **必须新建：** 统一 `FullGameState` / `Observation(player)`、`legal_actions`、原子动作/pending decision 协议、注入式种子 RNG、版本化序列化/回放、信息历史、无 LLM runner、评估 harness、训练遥测/可视化。
- **不得按现状复用：** 完整状态直发消费者的任何服务；legacy 的提示/广播/鉴权路径；practice 静态 seat-2 token 的破坏性动作；`quick` 开局启发式作为规则或评估策略。

## 4. 现有能力基线矩阵

标签：**已验证** = 有执行证据；**部分** = 存在但覆盖/边界不足；**缺失** = 未发现；**未知** = 本轮未建立。

| 能力 | Legacy | Practice | 证据与未覆盖项 |
|---|---|---|---|
| 规则执行独立于 LLM/UI/网络 | **已验证（单元）** | **已验证** | Legacy 838 Node specs、4 包编译；服务端到端未运行。Practice 28 测试、无 server/Codex/network；见 `engine.md` §1。 |
| 规则/赛制版本 | **缺失** | **缺失** | 无规则版本、轮换/禁卡/勘误/regulation 校验；`format` 仅标签；先攻规则细节见 F-05。 |
| 卡牌清单 | **已验证**：861 卡/15 系列 | **已验证**：116 卡/9 预设 | 0 fullName 重合；24 name 重合；vendor 126 文件/11 未选用；本地 MeowthCN。 |
| 卡效正确性/逐卡覆盖 | **部分** | **部分** | Legacy 仅 120/861 有专属 spec（FRLG 116 + BW 2 + Jungle 2），无大量组合/负面用例。Practice 19 个 check 场景、无逐卡矩阵；特殊状态未覆盖。 |
| 完整状态模型 | **已验证存在** | **已验证存在** | 两套不兼容 State；Callback/pending prompt 不在 State，无法从快照恢复进行中的决策。 |
| 状态复制/clone | **部分** | **部分** | Vendor `Simulator` 0.119 ms/clone（含 Store）；Match 无公开 clone API；`Simulator.clone()` 丢失 bot arbiter 选项；隐藏隔离未测。 |
| 序列化/反序列化 | **部分** | **部分** | Full-state、unversioned；practice 的 vendor serializer 需 `setKnownCards` 且未被 Match 使用；45.8 KB，deserial 8.8 ms。不能作为公共/玩家输出。 |
| 确定性重放（seed） | **部分/未知** | **部分** | Practice 是 RNG tape + history replay；view 级通过，但无 seed；未检查全部 rolls 消费；完整状态因 `Date.now` 不确定；无 schema/rules/card 版本。Legacy 只有未测的 state diff replay，无种子。 |
| RNG 控制 | **缺失** | **部分** | Practice 全局 `Math.random` monkeypatch；coin/shuffle/Iono/Snorunt 等可重放；`Date.now` 日志/`__uniqueId` 不在 tape；进程级替换，不能并发/重入。Legacy 散落 `Math.random`，无种子。 |
| `Observation(player)`/隐藏信息 | **缺失（严重缺陷）** | **部分** | Practice `Match.view` 在 116 卡/测试范围有效：对手手牌数量、牌堆/奖赏隐藏、slot `isSecret` 处理；但 log ID 缺口（Pokegear 探测 seat1=1,2,4,5 / seat2=1,2,3,5,6）、prompt ID 全局、无引擎级观察边界。Legacy 见 F-01/F-02。 |
| 信息历史/记忆失效 | **缺失** | **缺失** | 无 `InformationHistory`、无“看到后何时失效（洗牌/回牌库）”模型；LLM 仅拿当前 view + 最近 log；训练/搜索所需不完全信息状态不存在。 |
| 合法动作枚举/验证 | **部分** | **部分** | 两栈都基于 prompt/parser；`view.playable` 只有手牌可出牌；`legal_actions`/mask 缺失。Store 直接调用时若干 prompt 类型校验不完整；`reorder-*` 不检查当前行动者；legacy 提示归属缺失。 |
| 对局记录/复盘/持久化 | **部分** | **部分** | Legacy：状态 diff/gzip replay + MySQL，保存完整未脱敏状态；无断线恢复；`/match/:id` 可读任意 replay。Practice：history+rolls 写 `.local`；重启/回溯靠重放；review 由重放产生；无 schema/版本/保留策略。 |
| 测试/构建/CI | **部分** | **部分** | Legacy 838 Node 通过、Karma 131/134、3 失败、build 通过；服务/DB 未启动；根 `npm test` 失败。Practice 28 通过；无 HTTP/UI/真实 CLI 测试；vendor 无 type-check；无 CI。 |
| 性能 | **未知** | **已测量** | 只有 practice 的 P0 基准（pass-only）；legacy 无 benchmark；无多环境/并发/搜索展开/effect-heavy 对局。 |
| 10,000 局随机自动对局 | **缺失** | **缺失** | 无 fuzz/随机策略 runner；现有 81 pairings 仅验证开局和 pass。 |
| 基线 bot/AI | **部分** | **缺失** | Legacy SimpleBot 是启发式且拿完整 State；当前评分主要用计数，但 API 允许隐藏信息。Practice 只有 Codex 席 2 的 `quick` 开局硬编码/默认策略，非通用 bot。 |
| 评估 harness/胜率/Elo | **缺失** | **缺失** | 无对局 runner、无对手池、无置信区间、无强度报告；不能宣称任何胜率或优于人类。 |
| RL/神经网络/训练 | **缺失** | **缺失** | 无 Python、无模型、无训练循环、无搜索/学习代码。 |
| LLM 战术分析/对战边界 | **无** | **部分（只是对手/复盘）** | Practice 可选 Codex 对手（seat 2）与赛后复盘；MCP 仅 `state`/`move`，命令白名单，64 次/2 stall/150 s 上限，失败不强制 pass；测试全部 stub；无独立工具数据支撑的分析服务。 |
| 训练遥测/可视化 | **缺失** | **缺失** | 无 run registry、无 dashboard；owner 2026-12-25 的可视化要求已记录（D7/P1-08），尚未实现。 |
| 安全/鉴权 | **严重缺陷** | **部分/本地信任** | Legacy F-01/F-02；Practice 浏览器 CSRF 有效但无玩家身份认证、seat-2 可 rewind/concede、CLI cwd 含秘密/归档。 |
| 文档/许可/CI | **部分** | **部分** | P0 已补架构/状态/审计/ADR/P1 任务；Rule/State/Action/Eval specs 缺失；MASTER_PLAN 路径不一致；vendor 上游许可链/卡图版权未审计；CI 缺失。 |

## 5. 关键发现

### F-01 [Critical] Legacy 服务的信息边界与授权可在默认配置下被绕过

**证据（静态；未真实攻击服务）：** `packages/server/src/backend/socket/core-socket.ts:136-148` 的 `buildGameState` 将完整 `game.state` 直接交给 `StateSerializer`；`game-socket.ts:74-83,96-103` 的 `joinGame`/`getGameStatus` 使用它且不校验 game 成员；`core.ts:126-128`、`game.ts:48`、`socket-client.ts:56-58` 把状态更新发给所有已连接客户端；`game-socket.ts:149-173` 的 `resolvePrompt` 不检查 `prompt.playerId`；`auth-token.ts:8-29` 使用 `MD5(secret + userId + expire)`，`config.ts` 默认 `secret='!secret!'`、CORS `*`、开放注册；`replays.ts:73-87` 允许任意已认证用户读取任意 match 的 replayData；`setup`/`appendLog` 等路径也缺少成员校验；`state-sanitizer.ts` 未清理 `cardNames`；`ChooseCardsPrompt.isSecret` 会对 prompt owner 也隐藏牌（过度隐藏）；客户端可提交的 gameSettings 未被校验（可影响 recording/rules）；启动时先下载 scans 再监听；MySQL 默认配置缺少 `mysql2`（TypeORM 0.3.22 的要求），`config` 与 lockfile 不一致。完整清单 L-01..L-14 与证据见 `docs/audit/legacy.md` §6。

**影响：** 任何已认证 socket 客户端可以通过 `game:join`/`game:getStatus` 获取双方手牌、牌库、奖赏和活动 prompt ID；即使只连接不加入，也能收到所有对局的 stateChange/gameInfo；提示归还可越权；replay 可能含完整未脱敏状态。默认签名密钥/重置 token/开放注册使“已认证”本身不可信。Legacy 的 bot 还获得完整 State。**这不是“以后再说”的整洁性问题，而是不能用于公平对战/评估/公网的状态。**

**处置：** 立即隔离 legacy 服务（D3/P1-09）；若必须保留服务，修复所有 L-01..L-14 并补集成/安全测试（成员、提示归属、脱敏、cardNames、replay、鉴权、重置、DB、startup），另做真实启动验收。不要用 legacy 服务采集训练/评估数据。

### F-02 [High/Critical] `cardNames` 让脱敏后的状态仍泄漏双方牌组

**证据：** Legacy `State.cardNames` 是双方牌组的 fullName 并集/列表；`StateSerializer` 需要它并把它写入序列化状态（`state-serializer.ts`）；`state-sanitizer.ts:22-38` 只处理 secret card lists，不清 `cardNames`。Practice 同一风险：本轮在 setup 状态序列化中实测 payload 含 `"cardNames"`，长度 120（含双方牌组全部名称）；vendor 的 `card-list.serializer.ts:36-38` 注释已承认“全局 cardNames 会暴露隐藏牌组/奖赏卡版本信息”。Practice 当前 `Match.view` 不发送完整状态，所以线上 view 未因此泄漏；但任何“复用 StateSerializer 作为 observation/服务端响应/LLM 输入”的方案都会中招。

**影响：** 去掉自己的已知牌组即可还原对手 60 张与数量；即使隐藏手牌/牌库卡面，牌组信息仍泄漏。Legacy 的脱敏广播、join/status、replay、LLM/观战路径均受影响。

**处置：** P1-02 在规范中明确：玩家/LLM/公共导出载荷不得含 `cardNames` 或等价全量 deck 名称；需要卡名时由服务端用 ID/映射解析，或将卡名视为全状态私有字段。必须先写“隐藏信息变化、观察不变”的 oracle 测试，再改投影。

### F-03 [High] 两套引擎并存，基线、卡池与维护成本分裂

**证据：** Legacy 861 卡/15 老系列/3 格式（Standard 274、EX 325、Base 262）；practice 116 卡/9 现代预设，0 个 fullName 重合，24 个 plain name 重合。Practice 不导入任何 `@ptcg/*`；两者各自有 Store/effect/prompt/Serializer/Replay/Bot 概念，但状态结构和卡类不兼容。Legacy 有 838 个通过的 Node specs、Angular 客户端和服务端；practice 只有 28 个测试且现代引擎没有可运行 bot、无 `GameEngine` 接口、无包/tsconfig。Vendor 无 tsc 校验，严格类型检查会落在只读/仅类型 import 上。

**影响：** 任何“用现有 bot/评估/训练”的计划都必须先决定规则核心；否则会出现双份实现、修复不同步、卡池/规则语义漂移。861 张卡不是目标卡池的现成资产；vendor 的 28 个测试也不足以证明 116 卡正确。

**处置：** D1；推荐现代 vendor 为候选核心，legacy 参考/归档，不合并；P1-01 记录 ADR、确定 type-check 和版本策略；P1-05 补规则/卡效；P1-06 重新 benchmark。

### F-04 [High] 当前基线不能从 Git 干净复现

**证据：** 11 个修改的已跟踪文件 + 6 个未跟踪基线文件；`practice/library.ts` 导入未跟踪 `cards-chs.json`；测试文件 `chat.test.mjs`/`chs.test.mjs` 未跟踪；`package.json` 的 `test:practice` 指向这 3 个文件；根 `npm test` 固定失败占位；`docs/MASTER_PLAN.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT_STATUS.md` 在审计开始时不存在；MASTER_PLAN 在根目录未跟踪；README 声称约 1000 卡（实际 861）、部分工作区路径/启动脚本与实际不一致；无 CI。Play Karma 有 3 个已确认的 DI 失败。

**影响：** 新 Agent/CI 从 `HEAD` 开始无法运行测试、无法复现 116 卡池/28 测试；后续基准、缺陷修复和 PR 难以验证。未跟踪文件也可能在清理/切换分支时丢失。

**处置：** P1-07：提交或明确排除基线文件；把 practice、legacy（如保留）测试和 benchmark 纳入 CI；修/记录 Karma 3 失败、vendor type-check、legacy 启动/DB 路径、文档路径/README 漂移；保留 `test:practice` 作为真实入口。

### F-05 [High] 规则/赛制版本未建立，先攻规则关键细节未验证

**证据（engine.md §8）：** `Rules` 默认 `firstTurnDrawCard=true`、`firstTurnUseSupporter=true`、`attackFirstTurn=false`；`firstTurnUseSupporter` 及 `Match.restore()` 的设置**没有读取者**（死配置）；先攻支援者实际由 `play-card-reducer.ts:121-122` 硬编码阻止；攻击由 `game-effect.ts` 阻止；先攻进化由 `play-pokemon-effect.ts` 阻止；存在未被调用的 `CAN_EVOLVE_ON_FIRST_TURN_GOING_SECOND` 辅助，故“后攻是否可在第一回合进化”未定；`Match` 只设置 Supporter 字段（无效）。没有任何先攻规则测试。`GameSettings.format` 默认 STANDARD 但仅为标签；`DeckAnalyser.isValid(format?)` 在 practice 调用时未传格式；无轮换/禁卡/勘误/regulation mark 校验。9 套预设只满足 60 张 + 116 卡支持 + DeckAnalyser。README 也承认不检查轮换。

**影响：** 即使 28 tests 通过，也可能在正式规则下产生错误对局（先攻抽牌、先攻进化、支援者/攻击限制、赛制合法性）；这会影响 AI 学习目标，不能拿“能跑”当“规则正确”。本轮无法联网核对官方规则书，官方合规性标注为**未知**。

**处置：** D2；P1-01/P1-05 以官方规则书 + 版本/勘误为准写 `RULE_SPEC.md`，明确先攻抽牌、支援者、攻击、进化与 setup；移除或使死字段生效；补先攻/赛制测试；在 owner 确认前不要扩大卡池。

### F-06 [High] 缺少引擎级观察边界、`InformationHistory` 与 `legal_actions`

**证据：** `practice/vendor` 没有 `Observation`/`InformationHistory`/`legal_actions`；`Match.view` 是 UI DTO，通过 `question()` 投影 prompt；对手手牌数量、隐藏 slot/prize 省略等实测有效。仍有：全局 log ID 过滤后留下缺口（Pokegear 探测 seat1 IDs 1,2,4,5；seat2 1,2,3,5,6；内容隐藏但元数据可见）；prompt ID 全局；`view.playable` 仅手牌可出牌；Store 的若干 prompt 校验不完整；`reorder-*` 不受 active-player 门控；pending prompt 回调不在 `State` 中，序列化/反序列化不能恢复进行中的决策；`Question` 协议靠 UI 投影，不是可验证的动作空间。没有任何“隐藏信息变但观察不变”的测试。Legacy 更严重（F-01/F-02）。

**影响：** 无法保证 RL/搜索/LLM 只得到玩家可见信息；无法枚举完整合法动作；不能可靠 clone/恢复搜索中的状态；LLM/UI 与引擎边界不清，未来修改容易泄漏。

**处置：** P1-02/P1-04：独立 `FullGameState`/`Observation(player)`、显式私有字段、`InformationHistory`（含洗牌失效）；稳定动作 ID + pending decision + mask；无 LLM runner；以 oracle/taint 测试锁死边界；仅允许 Observation 进入策略/LLM。将 `view` 降为与规范一致的投影实现之一。

### F-07 [Medium-High] 重放只达到“视角级”确定，随机源与状态版本未统一

**证据：** `Match.reduce` 在每个 action 外替换全局 `Math.random`，用 `node:crypto.randomInt` 生成并记录 tape（约 `match.mjs:253-267`）；无 seed。已验证 pass-only、Iono 随机洗牌等视角重放完全一致（0 mismatch；Iono 行最多 23 rolls），但：`Date.now` 进入 `State.logs` 与 `GameStatsTracker.__uniqueId`，延迟 1.2 s 后完整状态序列化不同（views 相同）；重放只检查“新随机调用不超过 tape”，不检查 tape 是否全部消费；无 rules/cards/code 版本；全局 monkeypatch 使并发/重入不可用；legacy 无种子。全状态 clone/serialize 在“稳定状态”下可用，但 pending prompt 不可从快照续跑，`StateSerializer` 需 `setKnownCards`；Match 不用 vendor serializer，只靠 history replay。

**影响：** 对局复盘/训练数据可复现性依赖调用时序；多环境并行训练/搜索容易相互污染；同 seed 复现和跨版本比较无保证；完整状态 replay 与公开导出容易混淆。

**处置：** P1-03：注入式 RNG（environment 与 search 分开）、seed/tape 规范、严格消费检查、版本和 card/rules hash、跟 `Date.now`/UUID 隔离、状态与 prompt 生命周期设计；P1-06 以固定种子做 10k 局；legacy 如保留则替换随机源。

### F-08 [Medium] 单进程吞吐低于计划假设，性能基准未稳定/未覆盖 effect-heavy 对局

**证据：** §2.6 最新结果：setup 363 局/s；pass-only 4.02 局/s / 376 actions/s；replay 2.51 ms/step；serialize/deserialize 0.93/8.76 ms；clone 0.119 ms；保留 220 局后 RSS 480.9 MiB。更早一次 run 为 3.22 局/s / 301 actions/s / 3.00 ms/step（约 20% 波动）。引擎每次非 prompt action 都做全状态 `deepClone`；每次手牌计算 playability；失败 action 触发 history 全重放；`Match.act` 失败/重启/复盘也重放；checkpoint 只有 metadata 不是状态。无 legacy benchmark、无多环境/搜索分支/真实 effect-heavy 对局、无 CI 稳定基准。`quick=true` 还混入了开局启发式。相对 Master Plan 的 20 局/s 示意值偏低。

**影响：** 10k 局、PPO/搜索展开、评分/训练数据生成的时间预算可能严重超预期；不能仅凭 3–4 局/s 估算训练时长或选择网络；单次结果易受共享机器影响。

**处置：** P1-06：固定种子/策略/策略比例多轮测量，记录方差；区分 pass-only/随机/effect-heavy；明确目标与硬件；性能优化（快照、增量状态、减少 clone/重放、并行 worker）作为 P1/P2 决策，不以“先训练再说”替代。D4 当前硬件是 M1 Max（无已确认 NVIDIA GPU）。

### F-09 [High，本地信任模型内] Practice 的席位隔离是 CSRF 防护，不是认证；seat-2 可执行破坏性动作

**证据（platform.md §3–§4）：** `server.mjs:81-86` 无 Authorization 即 seat 1；`Origin` 是玩家写入的唯一门；本地进程可伪造 Origin。独立探测验证了读取玩家手牌/牌组、`new`/`answer`、`/api/chat`（202）。（2）静态 seat-2 token 直接 POST `/api/action` 可 `rewind`、`concede`，而 `chat.seat()` 白名单与 MCP 明确阻止；`seat.mjs` 也可触达 rewind。`concede` 在 `match.mjs` 中位于回合检查之前。（3）`checkpoints`、`/api/state`、`/api/review` 等无认证；`/api/review` 的 seat-2 读取是 README/seat CLI 设计的**有意**赛后玩家视角分享，不应误报为对局中的隐藏信息泄漏；但无 token 调用者也可读取且覆盖全部历史归档。（4）Codex CLI 以 `.local-<port>` 为 cwd（含 seat token、完整 table、review、rewind 备份），继承环境，permit 出现在 CLI argv；超时是 SIGTERM-only；沙箱/参数兼容性未做真实 e2e。（5）启动时 table JSON 解析无保护、磁盘写入失败时内存/磁盘可能不一致、归档无保留上限/清理；无 schema version。以上是本地/Agent 边界问题，不是远程利用结果。

**影响：** 在单机练习的“信任所有本地进程”假设下可接受；但一旦作为多 Agent、LLM 或评估环境，任何本地进程（包括未来的训练 worker）都能扮演玩家或回退/认输；seat-2 权限与文档不一致；Codex 即使当前沙箱禁用 shell，cwd 中的秘密文件是高风险设计。训练/评估需要一个明确、不可伪造的边界。

**处置：** P1-02/P1-09：明确“本地可信”还是“需认证”；修复 seat-2 破坏性动作（至少 rewind；concede 是否允许需拍板）；给 seat CLI/MCP 同一白名单并在 HTTP 层执行；决定并文档化 review/tokenless/archive 策略；将 Codex cwd 移出密钥目录、最小化 env、避免 argv 秘密；补坏 JSON/重启/磁盘失败/超时/归档测试。不要把它当作远程安全实现。

### F-10 [Medium] Codex 适配层是有边界的对手/复盘实验，不是已验证的独立战术分析层

**证据：** 每次调用新 CLI、`--sandbox read-only`、禁用 shell/multi_agent/memories/web_search、`--ephemeral`；permit 每次 UUID；turn 路径只能通过 MCP `state`/`move`，允许动作白名单、最多 64 次、2 次 stall、150 s；普通聊天不挂载 MCP，move 路径不带聊天历史；review 仅终局；失败不伪造 pass。真实 CLI/模型兼容性未验证：P0 测试只用 stub；默认 `gpt-6.3-astra` 未确认；仅探测到已安装 CLI 的身份。一次无 token 的 `/api/chat` 探测返回 202 并异步启动了配置的 CLI，输出未读、完成/配额未知。`cwd`/env/argv 风险见 F-09；沙箱参数与 `web_search="disabled"` 实际是否被当前 CLI 接受未实测。当前没有 win-rate/搜索路线/模型决策依据的工具化输出，不能宣称“独立 LLM 战术分析层”。

**影响：** 若在评估、训练或对外功能中把该适配层当分析/裁判层，会得到不可验证的建议或隐藏信息暴露；LLM 失败/超时/版本漂移可能影响体验；模型默认值未验证。

**处置：** 保持 LLM 为可选外层（P6）；P1 仅做隔离/测试/权限；P1-08/后续如果要做分析，必须强制其只读工具数据（真实 state/搜索/评估结果），禁止自由编造胜率/搜索结论，并记录模型/CLI 版本；真实 CLI 验收放到受控、可重置环境，避免再意外消耗额度。

### F-11 [High，范围/进度] 不存在训练/评估/训练可视化；owner 的可视化要求已记录为前置门禁

**证据：** 未发现 Python、torch/RL 库、训练循环、评估 harness、胜率/Elo 报告、run registry、指标 schema 或 dashboard；`practice/vendor` 只有 `Simulator`/`BotArbiter` 与评分辅助，没有通用 bot；legacy SimpleBot 是全信息启发式；没有 10k 局结果。`practice` 的默认 `quick` 只是 Codex 开局启发式。`MASTER_PLAN.md` 还要求训练单次指标、状态、隐藏信息和评估规范，均未实现。

**Owner 要求（2026-12-25 原文含义）：** 开始训练后希望有一个可视化训练结果网站，能看到训练了多少次、并发多少、结果如何。已记录为 D7 / P1-08：P1 交付遥测 schema、运行清单、页面 wireframe 与实现任务；P2/P3 在首次真实训练前交付可访问的 dashboard，显示真实训练次数/iteration、完成与在跑对局、worker 并发、吞吐、loss/entropy/value、评估胜率/Elo（含置信区间）、CPU/GPU/内存、失败/重启、run/模型/checkpoint 版本与历史。**不得用演示数据冒充真实结果**；P0/P1 没有训练，故不现在造 dashboard。

**处置：** D7；P1-08 设计、P2/P3 实现；所有训练/评估以 P1 门禁为前置；不开始训练前不宣称任何棋力。

### F-12 [Medium] 文档、许可、CI 与开发流程仍有缺口

**证据：** 审计开始时要求文档全部缺失（`docs/` 不存在；`MASTER_PLAN.md` 后由 owner 放到根目录且未跟踪）；`AGENTS.md` 只包含练习室操作说明，不包含新审计/架构/训练流程；README 的卡数、工作区路径、`start.js` 描述与实际不符；vendor 上游许可/来源链与卡图版权没有独立结论（NOTICE 说上游许可未取回；README 提到 Delthin/ptcg-yiqi）；无 CI；3 个 Angular 测试失败；vendor 无 package/tsconfig/type-check；legacy 遗留 120/861 的卡牌专属测试覆盖率与 3 个 Karma 失败。P0 已补 ARCHITECTURE/PROJECT_STATUS/AUDIT_REPORT/P1_TASKS/ADR/审计附录，但这不等于规则/状态/动作/评估规范已完成。

**影响：** 新 Agent 按错误路径找不到计划/状态；许可风险可能阻止分发/上线；未跟踪文件和分裂文档让审计结论漂移；CI 缺失使 P1 的 10k 局与回归不可持续。

**处置：** P1-01/P1-07：移动/确认计划路径、更新 AGENTS/README、补 specs/ADR、许可证与卡图来源审查、建立 CI/type-check、清理/提交未跟踪基线文件。P0 不擅自改变计划文件位置或删除媒体。

## 6. 风险清单

| 编号 | 等级 | 风险（触发 → 影响） | 处置 | P1 |
|---|---|---|---|---|
| F-01 | Critical | 默认/弱鉴权 + 任意 join/status/replay + 全员广播 → 双方完整隐藏牌与 prompt 暴露、对局被操控 | 立即隔离 legacy 服务；P1-09 全量修复并做真实启动/安全测试 | P1-09 |
| F-02 | High/Critical | 状态序列化带 `cardNames` → 脱敏后仍泄漏双方牌组 | P1-02 从所有消费者载荷移除；oracle 测试 | P1-02 |
| F-03 | High | 两套引擎、0 重合卡池、无统一接口 → 选择/实现分裂、返工 | D1；现代 vendor 候选；legacy 仅参考；P1-01 ADR | P1-01 |
| F-04 | High | 未跟踪基线/无 CI/根测试失败 → 全新 clone 无法复现、回归不可验证 | P1-07 提交/排除、CI、修测试入口 | P1-07 |
| F-05 | High | 先攻/赛制未定义或错误、无规则版本 → 训练目标错误、对局不合规 | D2；RULE_SPEC 与规则测试；官方规则核对 | P1-01/05 |
| F-06 | High | 无引擎级 Observation/legal_actions/InformationHistory → RL/搜索/LLM 可能看到隐藏信息、动作空间不完整 | P1-02/04 边界、mask、oracle/taint 测试 | P1-02/04 |
| F-07 | Medium-High | 全局 RNG 替换、无 seed、Date.now 进入状态、无版本 → 不可复现、并发污染、full-state 漂移 | P1-03 注入式 RNG/严格 tape/版本/状态设计 | P1-03 |
| F-08 | Medium | 单进程 3–4 局/s、无 effect-heavy/并发基准、无 legacy 基准 → 训练/搜索时间预算失控 | P1-06 固定策略、多轮、目标与优化；D4 硬件 | P1-06 |
| F-09 | High（本地） | 无双席认证、seat-2 rewind/concede、review 无 token、CI cwd 含秘密 → 本地进程/LLM 可越权，评估污染 | P1-02/09 明确信任边界、统一白名单、环境隔离、HTTP 测试 | P1-02/09 |
| F-10 | Medium | 真实 CLI 未验证、cwd/env/argv 暴露、LLM 无工具化分析 → 不可靠建议/隐藏信息风险 | 可选 LLM；P1 隔离测试；真实环境受控验收；禁止编造指标 | P1-09/P6 |
| F-11 | High（范围） | 无训练/评估/dashboard，owner 要求未排期 → 进度错位或“先训练再说” | D7；P1-08 先行设计；P2/P3 训练前交付；不训练/不宣称棋力 | P1-08 |
| F-12 | Medium | 文档/CI/许可/README 漂移 → 新 Agent 迷路、分发风险、回归不可持续 | P1-01/07 路径、AGENTS、specs、许可审查、CI | P1-01/07 |

## 7. 复用/重构边界与待决策（D1–D7）

边界建议见 §3；它同时满足 Master Plan P0 “能力状态 + 复用/重构边界”的退出要求，但**最终 D1 由 owner 决定**。

| 决策 | 需要确认的内容 | 建议默认 | 影响的 P1 |
|---|---|---|---|
| D1 | 唯一规则核心：现代 vendor / legacy / 其他 | 现代 vendor 候选；legacy 参考/归档；不合并 | P1-01..06 |
| D2 | 首版规则/赛制/卡池：116 卡、9 预设、60 张；先攻抽牌/进化/支援者/攻击；是否按当前官方规则与轮换 | 冻结当前 116/9；先写 RULE_SPEC 按官方规则核对；P1 不扩卡池 | P1-01/05 |
| D3 | Legacy 服务与 practice 本地信任模型 | Legacy 隔离；practice 明确“仅本地可信”还是加认证；seat-2 禁止 rewind（concede 单列决定）；review 赛后分享保留但文档化 | P1-02/09 |
| D4 | 目标训练硬件/预算 | 当前 M1 Max；无已确认 CUDA；P1 CPU-only；训练硬件另定 | P1-06/P3 |
| D5 | 计划与状态文档唯一路径 | 将 `MASTER_PLAN.md` 移至/链接到 `docs/MASTER_PLAN.md`，单一来源 | P1-01/07 |
| D6 | Vendor/卡图/媒体许可与来源 | 独立 provenance/license 审查后再分发/上线；不要把未授权媒体提交进 Git | P1-01 |
| D7 | 训练可视化/遥测要求 | 记录为训练前置门禁；P1 设计，P2/P3 首次真实训练前实现；真实数据、可追溯 | P1-08 |

**不建议在 P0/P1 初段做：** 合并两套引擎；把 legacy 服务直接当评估服务；先跑训练再看模拟器；为 861 张旧卡补测试；先选网络结构；公网部署。**可以做（P1 起点）：** 隔离 legacy、固定现代 vendor 的 116/9 范围、补 spec、建立 CI、修 observation/action/seed/隔离、跑 10k 局。

## 8. P1 任务与下一阶段

完整任务（10 项 + 决策门）见 `docs/P1_TASKS.md`；这里只给路线摘要：

| ID | 主题 | 优先级 | 建议 owner | 主要出口 |
|---|---|---|---|---|
| P1-01 | 决策门、工程规范、计划路径、type-check | 阻断 | A + PO | D1–D7、specs/ADR、复用边界 |
| P1-02 | Observation / 信息隔离 / 安全边界 | 阻断 | B + F | 隐藏信息 oracle、HTTP 鉴权、观察 API |
| P1-03 | 确定性 RNG / 状态生命周期 / 版本化 replay | 高 | B + F | seed/tape、严格回放、clone/serialize、版本 |
| P1-04 | legal_actions / 环境接口 / 无 LLM runner | 高 | B + C + F | 动作空间、原子决策、非法拒绝、策略接口 |
| P1-05 | 规则与 116 卡覆盖 | 高 | B + F | RULE_SPEC、逐卡矩阵、先攻/交互测试 |
| P1-06 | 10,000 局 + 性能报告 | 高（P1 末） | B + F | 无未解释崩溃/死锁、稳定 benchmark |
| P1-07 | 构建/CI/仓库可复现 | 阻断（可并行） | D + F | 新 clone 可复现、CI、3 失败/vendor type-check 处理 |
| P1-08 | 训练遥测契约 + dashboard 设计（owner 要求） | 设计期 | D + G + PO | 指标、wireframe、P2/P3 实现门禁 |
| P1-09 | Legacy 处置 + practice LLM 适配层加固 | 高 | B + E + F | 修复或归档；seat 权限/环境隔离；测试 |
| P1-10 | 独立 QA 与已知限制注册 | P1 末 | F | 独立复跑、签字、P2 入口 |

**P1 退出映射（Master Plan §7.5）：** 同版本/seed/动作序列可重放、clone 不污染原状态、非法动作被拒绝且合法动作可执行、>=10,000 局随机自对弈无未解释崩溃/死锁/非法状态、隐藏信息变化但观察不变的测试、吞吐/延迟/内存报告、已知限制清单。当前能力对照见 `docs/P1_TASKS.md` §2；**P0 状态为“部分/缺失”，不是通过。**

**强制顺序：** Owner 审阅 → D1–D7 → P1-01/P1-07 → P1-02/03/09 → P1-04/05 → P1-06 → P1-10 → P2（状态编码/基线 AI）→ P3（首个竞技神经网络 + 独立评估）→ 训练前 dashboard 门禁。P1 结束前不开始训练、不选最终网络、不宣称竞技能力。

## 9. 未验证事项、限制与审计副作用

### 9.1 未验证/未知

- 真实 Codex CLI 的可用性、参数兼容性、沙箱有效性、默认模型 `gpt-6.3-astra` 的可用性、端到端延迟；P0 测试只用 stub。
- 浏览器 UI 的手工/端到端交互；可选 Angular 编辑器资产未构建；practice 前端只做了静态/代码阅读。
- Legacy 服务真实启动、SQLite/MySQL 运行时、socket/数据库完整鉴权矩阵、真实漏洞利用、回放数据与 DB blob 的往返。`node start.js` 在我们 `--ignore-scripts` 的安装下因 sqlite3 原生绑定未构建而未启动；MySQL 默认配置存在 `mysql2` 缺失的静态缺陷。服务端安全结论来源为静态阅读 + 单元测试，不是对运行服务的攻击验证。
- Legacy 性能（actions/s、games/s、clone、内存）未测。
- 10,000 局随机对局、所有 116 卡/861 卡的完整效果正确性、官方规则/勘误/赛制合规性、先攻抽牌/进化官方规则：未验证；未联网核验官方规则书。
- 完整隐藏信息安全矩阵：仅做既定测试/定向探测，并非对全部卡效/所有通道的穷尽证明；F-02/F-06 的 oracle 测试是 P1 必需项。
- Vendor tsc/type-check 当前不可用；其包/许可/上游版本未独立验证；NOTICE 自述上游许可未取回；卡图版权未审。
- 没有真实训练/评估/棋力结果；没有 dashboard。P0 benchmark 仅吞吐，且 pass-only/quick 开局/单机共享环境限制了解释力。
- 没有 NVIDIA GPU/训练硬件结论；没有 P0 owner 签字。

### 9.2 审计副作用与清理

- 一次 tokenless `/api/chat` 探测（隔离端口 12101）返回 **202** 并异步启动了配置的 Codex CLI；未读取输出、未完成真实 CLI 验收，完成状态和订阅配额影响未知。这是意外探测副作用，不是功能验证；后续真实 CLI 测试应在受控且可重置环境中进行，避免再次触发。
- 隔离端口数据：本审计创建的 `practice/.local-12029/` 已删除；用户既有的 `.local-12023` 未触碰；teammate 的 12099–12101 临时目录已清理。未修改玩家 12022/12023 数据或正在运行的服务。
- `/tmp/ptcg-legacy-audit` 及临时 benchmark/测试文件仍在 `/tmp`；不属于仓库，可清理。当前仓库没有因为 legacy 安装而新增 `node_modules`。
- 检测到并保留（未修改）审计开始前已有的产品修改/未跟踪文件；详见 §2.1。

## 10. 复现与证据索引

```bash
# Practice tests (current workspace)
bun test practice/check.test.mjs practice/chat.test.mjs practice/chs.test.mjs

# P0 benchmark (write JSON as needed)
bun scripts/benchmark_p0.mjs > docs/audit/benchmark-p0.json

# Legacy evidence (isolated copy; no workspace install)
# 详见 docs/audit/legacy.md §5/§11，包括 npm ci 参数、每个包的 test/compile/lint、Karma 的
# ChromeHeadless 限制与 ChromeDocker 的 3 个失败、以及 861 张卡的运行时清点命令。
```

- 主要证据：`docs/audit/engine.md`（现代引擎、RNG、观察、动作、规则、性能、benchmark 复核）；`docs/audit/practice-platform.md`（HTTP/席位/LLM/持久化/测试）；`docs/audit/legacy.md`（861 卡、模块、测试/构建、安全 L-01..L-14）。
- 架构：`docs/ARCHITECTURE.md`；状态：`docs/PROJECT_STATUS.md`；P1：`docs/P1_TASKS.md`；ADR：`docs/adr/0001-p0-audit-baseline.md`。
- 计划：`MASTER_PLAN.md`（根目录；D5 待定）。
- P0 未修改任何产品源码；本轮只新增上述文档与 `scripts/benchmark_p0.mjs`。审计后请 owner 审阅并确认 ADR/D1–D7；在此之前不进入 P1 实现、不训练、不选网络。
