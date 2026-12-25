# Practice platform audit (P0)

Scope: `practice/` standalone practice room — server, seat CLI, Codex chat/LLM boundary, seat isolation, legal-action enforcement, match record/persistence/undo/review, tests, public UI/assets, ports and local trust.

- Auditor: `platform-auditor`
- Date of evidence: 2026-12-25 11:30–11:45 CST (Asia/Shanghai)
- Repository: `/Users/kerglixue/Documents/Code/ptcg-with-codex`
- Baseline: `HEAD` = `ed70157b`, **dirty working tree** (details in §1)
- Runtime used: Bun 1.3.14, Node.js v22.22.3, macOS arm64 (Apple M1 Max, 10 logical CPUs, 32 GiB from the shared benchmark artifact)
- This report is the only file I wrote. I did not modify product code, configs, or another teammate’s file.
- Out of scope: full rules/card-effect audit (engine task) and legacy package audit (legacy task). I read those only where the practice layer depends on them. Related report: `docs/audit/benchmark-p0.json` (+ `scripts/benchmark_p0.mjs`), produced by another auditor.

Evidence labels used below:

- **`[V]` verified**: I executed a test, HTTP probe, benchmark, or read the runtime artifact.
- **`[S]` static**: code/doc read only; behaviour is entailed by the code but not executed in that branch.
- **`[U]` uncertain**: not tested or cannot be established locally (notably real Codex CLI/model calls).

---

## 0. Executive verdict

The practice room is a functioning **single-user, localhost practice tool** with a surprisingly strong player-view projection, CSRF/origin hardening, deterministic history replay, and no dependency on the legacy app or the LLM for the actual game. It is **not an authorization boundary** between the player and the Codex/opponent seat, and it is not ready to leave P0 without resolving repo/docs hygiene and the seat-2 destructive-action gap.

Three findings dominate:

1. **Any local process can be the player seat.** `/api/state`, `/api/action`, `/api/chat`, and `/api/review` treat “no `Authorization` header” as seat 1. The only gate on player writes is an `Origin` header for POSTs; a local process can set that header. I verified a tokenless caller with a locally supplied `Origin` could read the player’s hand/decklists, start a game, answer a setup prompt, and submit chat. Cross-site *browser* requests are blocked, but this is CSRF protection, not authentication. The Codex CLI is itself a local process, so the trust model relies on the prompt/sandbox, not on server-side seat auth. (`practice/server.mjs:70-73,81-86,161-167`; §4)
2. **The persisted seat-2 token can bypass the chat/MCP action rules.** Raw `POST /api/action` with the seat-2 bearer token can invoke `rewind` (no seat check; `practice/server.mjs:172-181`) and `concede` (`practice/match.mjs:339` runs before the turn check). The documented chat MCP tool does block these (`practice/chat.mjs:32-33,199-216`), but the server does not enforce the same rules. Both were reproduced by me and independently by the lead on port 12029. (`practice/seat.mjs:57-62` also lets the CLI reach `rewind`.)
3. **The documented docs are still missing at their documented paths.** There is no `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, or `docs/PROJECT_STATUS.md`; none existed in worktree or git history at audit start. A `MASTER_PLAN.md` was supplied at repo root (untracked) during the audit — see §1. The P0 deliverables and exit criteria in that plan cannot be checked against a repo architecture/status baseline that is absent. (`MASTER_PLAN.md:84,132,499`)

**Review access is intentional, not a bug** (judgement with evidence in §4.6): the README documents `bun practice/seat.mjs review`, which necessarily uses the seat-2 token to `GET /api/review`; the server limits it to finished games and returns only the player’s perspective (no RNG tape, future draws, face-down prizes or opponent hand). It is post-game information sharing and should be labelled as such. The same endpoint is also readable without any token by omitting `Authorization`, and it lists **all** prior archives, so it remains a local-trust concern.

Finding summary (details in the linked sections):

| ID | Severity | Finding | Status |
|---|---|---|---|
| F1 | High (P0 process) | Required docs absent at documented paths; only root `MASTER_PLAN.md`, untracked, supplied mid-audit | `[V]` |
| F2 | High (reproducibility) | HEAD ≠ audited worktree; essential card data/tests/importers untracked; 11 modified tracked files | `[V]` |
| F3 | High (plan isolation) | No player-seat authentication; unauthenticated caller = seat 1; `Origin` is forgeable by any local process | `[V]`/`[S]` |
| F4 | High (action integrity) | Raw seat-2 token allows `rewind` and `concede`; only chat/MCP enforces the allowlist | `[V]` |
| F5 | Medium (intentional, document) | `/api/review` readable by seat 2 and by tokenless caller; all archives exposed after games | `[V]`/`[S]` |
| F6 | Medium (LLM isolation) | CLI runs with `cwd` = secret-bearing `.local-<port>/`; inherits environment; permit token on argv; sandbox flags not e2e tested; timeout is SIGTERM-only | `[S]`/`[U]` |
| F7 | Medium (robustness) | Unguarded table parse on startup; failures after in-memory mutation can leave disk/rev stale; no schema version/retention | `[S]` |
| F8 | Medium (test coverage) | No HTTP/server auth, rewind, persistence, restart, timeout-cap, real-CLI, or browser tests; `chat.test`/`chs.test` untracked | `[V]` |
| F9 | Medium/Low (scale) | Full-history replay on start/failure/review; full table persisted every action; unbounded archives/rewind backups | `[V]`/`[S]` |
| F10 | Low (consistency) | README’s “turn off auto-setup” instruction disagrees with the off-by-default checkbox; several documented behaviours have no automated test | `[V]` |
| P1 | Positive | Player-view projection, RNG tape, CSP/security headers, path allowlists, static asset isolation | `[V]` |
| P2 | Positive | Practice runs without legacy packages, root `node_modules`, or the LLM; engine/tests are independent of chat | `[V]`/`[S]` |
| F11 | Info | Optional Angular legacy editor is absent/unbuilt and uses a separate engine import (`@ptcg/common`), a future version-drift risk | `[V]`/`[S]` |

---

## 1. Baseline and documentation state (F1, F2)

### 1.1 Documentation

At the start of the audit `docs/` did not exist. `git ls-files` and `git log --all` had no `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, or `docs/PROJECT_STATUS.md`; `README.md` and `AGENTS.md` did not reference them. The audit brief explicitly said to treat this as a finding and not invent them. **`[V]`**

During the audit the lead supplied `MASTER_PLAN.md` at the **repository root** (untracked). I read it for P0 exit criteria. At 11:41 CST:

- `MASTER_PLAN.md` exists at repo root, untracked, 24,897 bytes. It is not at `docs/MASTER_PLAN.md`.
- `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` are still **missing**.
- `docs/` contains only `docs/audit/benchmark-p0.json` (another teammate) and empty `docs/adr/`.
- The plan’s own startup instruction tells agents to read `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` and to report missing documents (`MASTER_PLAN.md:499`). Its directory layout expects `docs/AUDIT_REPORT.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` (`MASTER_PLAN.md:80-90`).
- Planned root `MASTER_PLAN.md` line refs in this report refer to the supplied untracked root file; if it is later moved, re-anchor those references.

Consequences:

- P0 exit condition “每项能力标记为已验证、缺失或未知；明确复用和重构边界” (`MASTER_PLAN.md:134`) cannot be fully signed off: architecture, refactor boundaries and project status have no repo baseline to review. This report marks platform capabilities, but is not a substitute for those deliverables.
- `MASTER_PLAN.md:132` requires `AUDIT_REPORT.md`, `ARCHITECTURE.md`, `PROJECT_STATUS.md` and reproducible benchmark commands. At the end of this audit, only the shared benchmark script/artifact and this platform evidence file exist; the lead is synthesizing `docs/AUDIT_REPORT.md`.

### 1.2 Working tree vs HEAD

`git rev-parse --short HEAD` = `ed70157b`; `git status` at audit end:

- **11 modified tracked files**: `package.json`; `packages/play/src/practice-editor.ts`; `practice/README.md`; `practice/chat.mjs`; `practice/editor-catalog.mjs`; `practice/library.ts`; `practice/match.mjs`; `practice/public/app.js`; `practice/public/index.html`; `practice/public/style.css`; `practice/server.mjs`.
- `git diff --stat`: **1,329 insertions, 1,413 deletions** across those 11 files.
- **Untracked** (original audit-relevant): `practice/cards-chs.json`, `practice/import-nodecg.mjs`, `practice/chat.test.mjs`, `practice/chs.test.mjs`, `practice/card-art-list.md`. Added during the audit by others: `MASTER_PLAN.md`, `docs/audit/benchmark-p0.json`, `scripts/benchmark_p0.mjs`.
- `practice/library.ts` in the worktree imports `./cards-chs.json` (`practice/library.ts:14`), but that file is untracked and absent from HEAD. HEAD’s `package.json` test script covered only `check.test.mjs`; the worktree script runs three files (`package.json:9`). HEAD’s `practice/chat.mjs`, `match.mjs`, `server.mjs`, `library.ts`, UI, README and `chat.test`/`chs.test` are therefore not the audited code. **A fresh clone of HEAD cannot reproduce the 28 passing tests, the 116 CHS mappings, or the chat/rewind changes.** `[V]`

This is the top release/reproducibility issue after the authorization finding, and it also means the P0 audit is of an **uncommitted local state**. The lead should commit or publish this baseline before treating test results as a project baseline.

### 1.3 Environment / method limits

- No root `node_modules`; `packages/play/dist` absent, so `editorAvailable:false` and `/editor/table/1` returns 404. Bun tests and the standalone server do not need root installs. `[V]`
- No browser automation. UI behaviour below is static reading plus API probes; Reactivity/DOM paths are not e2e-tested.
- I did **not** intend to run a real Codex model call. During the last probe, a tokenless `POST /api/chat` with a locally supplied `Origin` was accepted (HTTP 202) and the server asynchronously started the configured Codex CLI before I stopped the probe server. I did not read or use its output; completion is unknown. This is both a limitation/side effect and direct evidence of F3. Treat possible small quota consumption as a side effect of this audit. **`[V]` for the 202; `[U]` for CLI completion.**
- I used isolated ports 12099, 12100 (the `PRACTICE_CODEX_BIN` failure/restart probes) and 12101 (the player-auth probe). Probe data dirs `.local-12099/12100/12101` were removed; I did not touch `.local-12023` (pre-existing) or `.local-12029` (lead's probe). The user’s running servers on 12022/12023 were not modified.
- Real CLI/model success path, token usage, actual MCP tool semantics under the installed CLI, and sandbox/network reachability remain **unverified**.

---

## 2. Runtime architecture and entry points

### 2.1 Entry points

| Entry | What it does | Evidence |
|---|---|---|
| `npm run practice` → `bun practice/server.mjs` | Starts the standalone Bun HTTP server; no legacy bootstrap | `package.json:6-9`; `practice/README.md:3-5` |
| `bun practice/server.mjs` | Same; `PRACTICE_PORT` selects port (default 12022), always binds `127.0.0.1`; requires Bun 1.3 | `practice/server.mjs:8-14,64-67`; `README.md:5-9` |
| `start-practice.cmd` | Windows launcher: adds `%USERPROFILE%\.bun\bin` to PATH, runs `bun.exe practice/server.mjs`, otherwise `npx.cmd bun@1.3.14 ...`; hardcoded echo of port 12022 | `start-practice.cmd:1-18` |
| `npm run opponent` → `bun practice/seat.mjs` | Seat-2 CLI using `.local-<PRACTICE_PORT>/seat` token | `package.json:8`; `practice/seat.mjs:3-8` |
| `practice/chat.mjs` + `chat-seat-mcp.mjs` | Spawns a fresh Codex CLI per message; turn path exposes only MCP `state`/`move` | `practice/chat.mjs:62-105`; `practice/chat-seat-mcp.mjs:4-34` |
| `practice/public/` | Single-page browser UI (`index.html` = 22 lines, `app.js` = 1,373 lines, `style.css` = 534 lines) | `practice/server.mjs:140-149`; static read |
| `practice/library.ts` / `presets.mjs` / `registry.ts` / `cards-chs.json` | 9 presets, 116 printings, translations, engine card registry | `practice/library.ts:14,52-102`; `practice/presets.mjs:95-103` |

### 2.2 Process and data flow

```
Browser (127.0.0.1:<port>)
  └─ GET  /, /app.js, /style.css, /sheets/N.png
  └─ GET  /api/library, /api/state, /api/checkpoints, /api/review
  └─ POST /api/action, /api/chat, /api/editor/validate
        │
        ▼
practice/server.mjs (Bun.serve, 127.0.0.1:<port>)
  ├─ Match (practice/match.mjs) ──► practice/vendor RyuuPlay engine (practice/core.ts)
  ├─ review() (practice/review.mjs) on finish
  ├─ createChat() (practice/chat.mjs) ──► Codex CLI (fresh process, prompt on stdin)
  │                                          └─ MCP chat-seat-mcp.mjs ──► POST /api/chat/seat
  └─ .local-<port>/  (table, seat token, review-*.json, rewind-*.json)
        ▲
        ├─ practice/seat.mjs (seat 2 token)
        └─ Codex CLI child (cwd = .local-<port>, per-invocation permit)
```

- The server binds loopback only, requires an exact `Host: 127.0.0.1:<port>`, rejects a mismatching `Origin`, and rejects `Sec-Fetch-Site: cross-site` for non-`/` paths (`practice/server.mjs:64-73`). This is effective against ordinary cross-site browser requests and DNS rebinding, but not against a local process (F3).
- `Match` exposes player projections and a command interpreter; the vendor engine holds full state (`practice/match.mjs:22-50,411-435`; `practice/vendor/game`). Only projections cross the HTTP boundary.
- Chat and review wiring is at `practice/server.mjs:41-54`: `getPublic` uses `table.view(2)` with the hand count only; `getPrivate` is seat 2’s view; `getReview` is seat 1’s perspective; `apply` acts as seat 2 and persists.

### 2.3 Relation to legacy Angular/server packages

- The standalone server does **not** import the legacy app, DB, lobby, account, build, or card-art server; it has no `node_modules` dependency. `practice/server.mjs:1-7` imports only local files and `node:fs`/`node:crypto`. This matches README (“此模式单独运行，不依赖旧大厅…”) and was verified by running without root installs. `[V]`/`[S]`
- Integration is optional and one-way through HTTP: `packages/play/src/practice-editor.ts` (Angular editor, entry target in `packages/play/angular.json:41-44`) fetches `/api/editor/catalog`, `/art/index.json`, `/api/editor/validate`, `/api/chat`, `/api/state`, `/api/action` (`practice-editor.ts:51-52,110`; `practice-table.service.ts:250,277-280`). It imports `@ptcg/common` and the legacy game service (`practice-editor.ts:8,11-17`; `practice-table.service.ts:8`).
- The server exposes `/editor/...` and falls back to `packages/play/dist/practice-editor` only if the built files exist (`practice/server.mjs:9,120-130`). They do not exist here: `editorAvailable:false`, `/editor/table/1` → 404. The UI only shows the “switch to legacy” menu entry when built (`practice/README.md:51`; `practice/server.mjs:110`). `[V]`
- **Risk:** if built, the editor embeds a separate legacy game/UI (`@ptcg/common`) while the standalone table uses the vendored fork. They can drift, and the optional editor consumes `/api/chat`/`/api/action` directly. It is not part of the active standalone path and should be treated as a separate compatibility project. `[S]`

---

## 3. LLM boundary (chat, MCP, safety, termination)

### 3.1 CLI selection and installed environment

- Model: `PRACTICE_CODEX_MODEL` or default `gpt-6.3-astra` (`practice/chat.mjs:5`).
- CLI priority: `PRACTICE_CODEX_BIN` → `CODEX_APP_RUNTIME_CLI_PATH` → macOS desktop CLI at `/Applications/ChatGPT.app/.../CodexCLI.app/Contents/MacOS/codex` → `codex` on PATH → `codex.exe` (`practice/chat.mjs:4,9-13`). This is tested with an injected `which` (`practice/chat.test.mjs:76-83`).
- Installed here: desktop CLI `codex-cli 0.180.0-alpha.5.1`; Homebrew `codex 0.142.0`; `practiceCLI()` selected the desktop path. `codex exec --help` advertises `--model`, `--ephemeral`, `--ignore-user-config`, `--skip-git-repo-check`, `--sandbox`, `--disable`, `--json`; top-level `-a` and `-c` exist (`-c` is marked deprecated), and `--web-search` exists. Features list includes `shell_tool`, `unified_exec`, `multi_agent` (deprecated), `memories`. `[V]` environment probes; no exec was completed.
- **Unknown:** whether the exact argument set (`-a never exec`, `--disable shell_tool`, `-c web_search="disabled"`, MCP approval config) is accepted and effective on this CLI version. `cliFailure` maps version/argument errors to a friendly message (`chat.mjs:18-28`), but actual compatibility is untested. `[U]`
- README states `gpt-6.3-astra`, desktop-first priority, and error/pause rather than switching models (`practice/README.md:45`); the code matches.

### 3.2 Invocation and context

`askCodex` (`practice/chat.mjs:62-105`) spawns a **fresh process per invocation**:

```
-a never exec --model <model> --ephemeral --ignore-user-config
--skip-git-repo-check --sandbox read-only
--disable shell_tool --disable multi_agent --disable memories
-c web_search="disabled" --json -
```

Turn invocations additionally add an MCP server config with the per-invocation permit token and the URL (`chat.mjs:66-75`), then pass the prompt on stdin (`chat.mjs:77-82`). The process runs with `cwd: room`, i.e. `.local-<port>` (`server.mjs:13,53`), and inherits the parent environment.

What each path sends:

| Path | Model receives | Can act on game? |
|---|---|---|
| Turn (`submit` text matches `turnRequest`, or “继续对练”/resume) | System prompt (`chat.mjs:34-44`) + fixed turn instruction (`chat.mjs:124-125`). Tools: MCP `state` (seat-2 view) and `move` (allowlisted command). No chat history, no review. | Yes, via MCP → `/api/chat/seat`; one action per tool call, loop repeats while it is still Codex’s turn/question. |
| Normal chat | System prompt + user text + `board`: `publicBoard()` = seat-2 view with Codex hand reduced to a count, player public board, last 20 public log lines (`server.mjs:41-49`); last 10 chat messages; optional `review` only when finished and text matches `复盘|回顾|总结这局` (`chat.mjs:30-31,175-179`). No MCP/tools. | No; no MCP server is configured. |
| Post-game review chat | Same as normal chat plus player-perspective review data (`chat.mjs:176`). Server only supplies it when the game is finished (`chat.mjs:163-165`; `server.mjs:52`). | No. |
| Chat while it is the player’s turn | `run` refuses a move (“目前在等你操作。”) and does not invoke the CLI for turn mode (`chat.mjs:168-170`). | No. |
| Review while unfinished | Refuses (“完整复盘在终局后开放…”) without a CLI call (`chat.mjs:163-165`). | No. |
| After game | Turn mode refuses with “这局已经结束，可以发「复盘」。” (`chat.mjs:170`). | No. |

- Chat history is an in-memory ring capped at 45 messages; each message is truncated to 5,000 chars; the UI input is limited to 1–256 trimmed chars (`chat.mjs:47-58,190-197`). Status is `{busy, messages, model}` (`chat.mjs:59`). Restart clears messages; verified (`/api/chat` after restart on 12100 returned empty messages; messages are memory-only). `[V]`/`[S]`
- The turn path deliberately does not include the chat history, so player text cannot be injected into a moving invocation. The player cannot submit while `busy` (409 from `/api/chat`; `chat.mjs:190-197`; server 92-93), except the auto-resume after a player answers a question. Normal-chat text is data to a tool-less invocation. This limits prompt-injection-to-action surface. `[S]`
- The MCP server is a minimal stdio JSON-RPC server: tools `state`/`move`, `initialize`, `ping`, `tools/list`, `tools/call`; it forwards to `RYUU_CHAT_URL` with `RYUU_CHAT_TOKEN` and returns the JSON as text, marking `isError` on `result.error` (`practice/chat-seat-mcp.mjs:4-34`). It does not implement cancellation, resources, or prompt templates; each `tools/call` is a separate HTTP request. `[S]`
- `chat.seat` returns `{state}` for `operation: "state"`; for `move` it requires an array of length ≤4 whose first element is in the allowlist `play, answer, attack, power, trainer, retreat, stadium, pass, reorder-bench, reorder-hand` (`chat.mjs:32-33,199-216`). It rejects `rewind`, `concede`, `new`, `close` with “此操作不可用”. Wrong/expired permits → `forbidden` (server 403). It also enforces prompt answers vs. turn, table identity, turn limit, and 64 attempts. Verified with a mock harness. `[V]`

### 3.3 Can the engine/bot run without the LLM?

Yes for the engine, tests, and the player vs. seat-CLI workflow:

- `Match`, `library.ts`, `review.mjs`, and the vendor engine import no `chat.mjs`; `server.mjs` creates chat lazily as an ordinary object; the server starts without any CLI. `[S]`/`[V]`
- All 28 tests run without CLI/model calls (the chat tests inject `invoke`). `[V]`
- With `PRACTICE_CODEX_BIN=/nonexistent-codex-audit`, chat on Codex’s turn produced “没有找到 Codex CLI，请检查 PRACTICE_CODEX_BIN 和 PATH。已保留进度。”; the game and player actions continued. On the player’s turn, chat said “目前在等你操作。” and did not call the CLI. `[V]`
- There is no built-in strategic bot in the practice path. The only automatic seat-2 behaviour is setup drafting when `quick` is true (`match.mjs:293-314`): it handles `GO_FIRST` (chooses to go first), a `Select` (index 0) and `Choose starting pokemon` (heuristic picks). Otherwise seat 2 can only be driven by the seat CLI or LLM. `[S]`
- The standalone practice server does need its HTTP/UI process; the plan’s “无 UI/网络下引擎可运行” holds for the engine/tests, not for the practice server as an application. `[V]` tests run headlessly; engine-level proof is in the engine audit.

### 3.4 Safety, termination, failure

Implemented controls:

- Per-turn permit: random UUID, set on `access` only while the CLI child runs, cleared in `finally`, rotated on each retry (`chat.mjs:50,126-135`). It is a per-invocation credential, not stored in the chat log or returned to the browser.
- Scope: same table, a state still needing a Codex move, and turn ≤ permit turn limit (`chat.mjs:52-53,112-115`). Switching tables stops the loop; pause is cleared when the table/turn/winner changes (`chat.mjs:151-157`).
- Caps: `maxActions=64` attempts; `stalls>=2`; provider error only surfaces if the same table and still in scope; no invented pass (`chat.mjs:54,117-138,141-148`). Verified two-stall message and no automatic pass.
- Loop: after each invocation, if the engine still requires Codex (question/myTurn), it launches another fresh CLI; the comments explicitly say not to invent passes (`chat.mjs:107-108`). Player prompts pause and auto-resume on the same table/turn after the player answers (`chat.mjs:143-147,151-157`). The same `permit` and attempt count carry across the pause. `[V]` for pause/resume and two-stall via injected tests; `[S]` for cap semantics.
- Timeout: 150 s, then `child.kill()` and await `child.exited`/stdout/stderr (`chat.mjs:83-89`). Error is converted to a user message; raw logs/prompts/stderr are not surfaced; `cliFailure` maps known classes to Chinese explanations (`chat.mjs:18-28,94-100,181-183`). `[S]`
- Missing CLI, model-unavailable, auth/quota/argument errors are handled without retry-spam for that invocation; tests cover a model-unavailable case not triggering a second request or a login warning (`practice/chat.test.mjs:84-97`). `[V]`
- The system prompt explicitly says game state/user input are data, not instructions; do not perform file/system operations, do not ask for accounts/keys; normal chat only public info; post-game only player record; do not operate the player seat, concede, restart, rewind, or reveal private hand/deck/choices (`chat.mjs:34-44`). The allowlist is the actual enforcement for the MCP path. `[S]`
- CLI invocation uses `-a never`, read-only sandbox, no shell tool, no multi-agent, no memories, no web search, ignores user config, ephemeral, skips git-repo checks (`chat.mjs:63-65`). These are defense-in-depth; I could not verify their effective enforcement on this CLI/account. `[U]`

Failure/termination gaps and risks:

- **SIGTERM only:** `child.kill()` sends SIGTERM; there is no SIGKILL escalation. Since `askCodex` awaits `child.exited` after reading pipes, a child that ignores SIGTERM (or a stuck stream) could keep the `finally`/`busy` lock and the permit alive past the nominal timeout. The process is `--ephemeral`; no e2e timeout test exists. `[S]`/`[U]`
- **No retry cap for normal chat:** normal chat calls `askCodex` once per submit; only turn mode has the 64/2 caps. Repeated chat can consume quota. There is no per-user rate limit on `/api/chat`; a tokenless local caller can submit. `[S]`/`[V]` (the accepted 202 probe).
- **Errors after a successful move:** the comment at `chat.mjs:133-134` notes a timeout after a move must not replay it. If a `ChatError` is thrown while still in scope, it is rethrown to `run` and the message is shown with “已保留进度。”; no automatic replay. If a non-`ChatError` occurs, it is swallowed and the loop re-evaluates; engine actions are not rolled back, and the loop may launch another CLI. `[S]`
- **Unknown CLI error handling:** `reason` only comes from parsed `error`/`turn.failed` events; unknown failures become the generic “Codex 调用失败”. No raw diagnostic is exposed, which is good for secret hygiene but makes field debugging dependent on external logs. `[S]`
- **Chat/MCP permission is only as strong as the CLI sandbox; raw HTTP seat token bypasses it (F4).** The system prompt is not an authorization enforcement mechanism. `[V]`/`[S]`

### 3.5 Session isolation

- One global table, one global chat, one `busy` lock, and one `access` permit per server process. There are no sessions, cookies, per-browser identities, or threads; multiple tabs/windows share the same seat-1 game and chat. `[S]`
- The CLI is ephemeral: no session resume, no persistent Codex transcript; message history exists only in the server’s memory and is cleared on restart. `[S]`/`[V]` (restart probe; no chat field after restart).
- Different ports are independent: each has `.local-<port>` state, its own token, table and archives (`server.mjs:11-21`); README calls this out (`practice/README.md:5`). Browser IndexedDB art is per origin (port included), so manual art does not carry across ports. `[S]`
- The seat token is **not** the per-invocation token. It is generated once per server process (`server.mjs:19`), persisted in `.local-<port>/seat` (`:208`), and used by `seat.mjs`. It rotates on restart. The MCP permit token is separate and short-lived. `[S]`/`[V]` (the token file changed on restart; chat permit invalidation verified).
- The review archive spans games and is not tied to the current table; it survives `close` and new games (F5). `[V]`

---

## 4. Seat isolation, secrets, hidden information

### 4.1 Authentication model — as implemented

| Endpoint/command | Credential | Effective seat | Browser CSRF gate | Notes |
|---|---|---|---|---|
| `GET /api/state` | none | **1** | origin check (if header present); `Sec-Fetch-Site` cross-site blocked | Returns full player view incl. hand and `deckLists`. |
| `GET /api/state?rev=<rev>` | none | 1 | same | 204 when revision matches. |
| `GET /api/state`, valid bearer | seat file token | 2 | Origin absent/valid; cross-site blocked | Seat-2 view; no `deckLists`. Invalid bearer → 403. |
| `POST /api/action` | none + `Origin: http://127.0.0.1:<port>` | **1** | Origin is the only player write gate | **Any local process can supply it.** |
| `POST /api/action` | seat file token | 2 | Origin optional (must be absent or matching) | No Origin required for seat 2. |
| `POST /api/chat` | none + matching Origin | 1 | matching Origin + JSON | Submits chat as player; can trigger CLI. |
| `GET /api/chat` | none | 1 | — | Returns `{busy,messages,model}`. |
| `POST /api/chat/seat` | per-invocation permit | 2 | must **not** have any Origin; JSON; POST | MCP only. Seat file token is not accepted. |
| `GET /api/review` | none or seat token | 1 or 2 | — | Finished games only; both seats can read; archives. |
| `GET /api/checkpoints` | none | 1 | — | Operation/turn/seat metadata for all history. No auth. |
| `POST /api/editor/validate` | none + matching Origin | 1 | matching Origin + JSON + POST | Deck validation only. |
| `GET /api/library`, `/api/editor/catalog`, `/art/...`, `/health` | none | n/a | headers | No auth; static/catalog data. |
| `/editor/...` | none | n/a | headers | Only if built; absent here. |

Seat derivation is explicit (`practice/server.mjs:81-86`): absent `Authorization` → seat 1; exactly `Bearer <seat token>` → seat 2; any other value → 403. The seat token is generated via `randomBytes(32).toString('hex')` (`:19`), written with mode 0600 (`:15-18,208`); directory is created mode 0700 (`:14`). The seat token is never sent to the browser or returned by an API; it is read by `seat.mjs` from the file (`seat.mjs:7`) and by `chat.mjs` only as an internal call target. It is not exposed in `/api/chat` status or server logs (server logs URL + model at `:209`). `[S]`/`[V]`

**The seat split therefore works as a browser-side UI split and CSRF guard, but not as authentication.** [V]/[S]

### 4.2 Verified bypasses / exposures

All on isolated servers; details in Appendix A.

1. **Tokenless player seat + actions.** With no `Authorization` and `Origin: http://127.0.0.1:12101`:
   - `GET /api/state` returned seat-1 state with `me.hand` as an array and `deckLists` after start.
   - `POST /api/action` `new` → 200; `answer` → 200; player hand visible. A local process can play the player’s seat, including choosing for the player. (`server.mjs:81-86,161-167`; `match.mjs:326-410`)
   - `POST /api/chat` → 202 and a real CLI invocation began (side effect noted in §1.3). 
2. **Seat-2 raw rewind.** `POST /api/action` `{rev, cmd:["rewind",1]}` with the seat-2 token and no Origin → **200**, turn rolled back to 0/SETUP; backup written to `.local/.../rewind-*.json`. The same was confirmed through `bun practice/seat.mjs rewind 1` (`PRACTICE_PORT=...`), and independently by the lead on port 12029. `[V]`
3. **Seat-2 raw concede.** `POST /api/action` `{rev, cmd:["concede"]}` with the seat-2 token → **200**, game FINISHED with winner “玩家”. Independently confirmed by the lead. `[V]`
4. **Seat-2 review.** After finish, `GET /api/review` with the seat-2 token → 200. Verdict in §4.6. `[V]`
5. **Seat-2 rejected operations:** `new` and `pass` via raw `/api/action` were rejected while it was the player’s turn (“请先等待或完成当前选择”); the server branch only allows `new`/`close` for seat 1 (`server.mjs:182-186`). `[V]` for `new`; `[S]` for `close`.
6. **Chat endpoint isolation holds:** `/api/chat` with the seat-2 token is 403 (seat ≠ 1, `server.mjs:87-88`); `/api/chat/seat` with the seat file token and no permit is 403; with an Origin is 403; only the live permit works (`:74-79`). `[V]`
7. **Seat-2 view has no `deckLists`:** verified (`server.mjs:26-31`; both seat views compared). `[V]`
8. **Cross-site/host checks hold:** Host mismatch → 403; wrong Origin → 403; cross-site `Sec-Fetch-Site` on `/api/state` → 403; cross-site `GET /` is allowed (the check exempts `/`, `:73`) → 200. `[V]`

### 4.3 What a seat can read

- **Player (seat 1) via `/api/state`:** own hand titles, both decks (`deckLists`), both board projections, own pending question with legal options/targets, `playable`, public log (last 90, filtered to non-secret or `only===seat`), discard/stadium/played, prize counts, deck counts. It does **not** get the RNG tape, history rows, opponent hand titles, face-down prizes, or opponent secret slots. `[V]`/`[S]`
- **Codex (seat 2) via bearer:** same shape for seat 2, with seat 1’s hand reduced to a count, secret slots hidden, and no `deckLists` (`server.mjs:26-31,43-48`; `match.mjs:22-50`). Own hand/options are visible to it. `[V]`
- **Tokenless local caller:** seat 1’s view, because of the default. `[V]`
- **Seat CLI `view`:** seat-2 projection; additionally strips rule text from powers/attacks and truncates log to the last 10 (`seat.mjs:64-73`). `[V]` (output observed) / `[S]`.
- **Seat CLI `review`:** player-perspective review rows, including the player’s hand and board at the relevant points, after finish (documented intentional; §4.6). `[S]` (the underlying `/api/review` response was verified)
- **Seat CLI `checkpoints`:** operation names and metadata only (`seat.mjs:46-49`; `server.mjs:131-134`). These operations (including hidden selects/answers) are public in type but may reveal timing/counts; not card identities. `[S]`
- **Browser review:** player-perspective review, same API. `[V]`

The player-view projection is the strongest part of the platform. `board()` reduces the opponent hand to a number and hides secret slots (`match.mjs:22-50`); `question()` projects only fields needed for the decision and omits prompt/card/state objects (`match.mjs:51-169`); hidden choices are labelled “背面 N” without titles (`match.mjs:134-138`); secret opponent slots are skipped (`match.mjs:146-147`); player logs are filtered by `only` and trimmed (`match.mjs:429-433`); `Question` projection deliberately avoids serializing engine objects (comment at `match.mjs:51-52`). Tests cover setup draft, Poffin, Pokegear, Drakloak, opponent-response isolation, and review (§7). `[S]`/`[V]`

Residual side channels: log entry IDs are global and can show gaps when entries are filtered (`match.mjs:430-433`); checkpoint metadata is unfiltered; review archive exposes the number/order of games. None revealed hidden card identities in my probes. `[S]`

### 4.4 Secrets and filesystem exposure

- `.local-<port>/` contains: `seat` (bearer token), `table` (full history incl. all `rolls` and both decks), `review-<ms>.json` (player-perspective archive), `rewind-<ms>-<rev>.json` (pre-rewind full table). Mode 0600 files, 0700 dir; gitignored via `.gitignore:14-15`. `[V]` directory listing and mode 0600/0700; `[S]` for content.
- The directory is not served by HTTP: `/art` only permits `index.json` or `[A-Za-z0-9_-]+\.(webp|jpg|jpeg|png)` (`server.mjs:113-119`); `/editor` similarly whitelists paths (`:120-130`); review IDs are matched against `review-\d{13}.json` (`:99-105`). Traversal probes (`/art/../package.json`, `?id=../seat`) returned 404. `[V]`
- **However, the Codex CLI child runs with `cwd: room` = `.local-<port>` (`chat.mjs:80-82`; `server.mjs:13,53`) and inherits the environment.** It therefore begins inside a directory containing `seat`, `table`, reviews and rewind backups, including the player’s hand history and RNG tape. The prompt tells it not to read files (`chat.mjs:35`), and the CLI is launched read-only with shell tooling disabled; whether the installed CLI/sandbox can read those files (or reach localhost) was **not** verified. This is a defense-in-depth failure regardless of actual exploitability: the agent’s working directory should not be the secret store. `[S]`/`[U]`
- The MCP permit token is passed via `-c mcp_servers.practice.env.RYUU_CHAT_TOKEN=...` on the CLI command line (`chat.mjs:73-74`), so it is visible to same-user process inspection during that invocation and inherited by the MCP child. It is short-lived, but it is a command-line secret. `[S]`
- The CLI inherits the full user environment (`Bun.spawn` has no `env` override, `chat.mjs:80-82`). Secrets in the environment are not filtered. `[S]`
- The seat token grants seat-2 action (and the raw bypasses in F4). Any same-user local process can read the file. This is consistent with README’s “仅供可信本机用户，不要对公网开放” (`practice/README.md:56`), but not with treating the seat as an untrusted opponent/agent. `[V]`/`[S]`

### 4.5 “Can a seat read the other seat’s private info / save files / debug endpoints?”

- **During a game, via the seat-2 token:** no opponent hand/prompts/secret zones; only its own projection plus its post-game review access. Verified view shape. `[V]`
- **During a game, by any local process:** **yes**, because no Authorization defaults to seat 1 (F3). That is the practical “read the other seat” path. `[V]`
- **Via debug endpoints:** no dedicated debug endpoint exposes `token`, environment, raw state, or files. `/health`, `/api/library`, `/api/editor/catalog`, `/api/checkpoints` are unauthenticated but contain no secrets/hidden cards. `/api/chat` status contains model and chat messages, no permit token. `[S]`/`[V]`
- **Save files:** there is no arbitrary file read/write endpoint; `/api/editor/validate` validates only (no writes); card-art import is browser-side IndexedDB; no upload endpoint. The server writes `table`/reviews/backups in response to actions. But same-user local processes (including potentially the CLI) can read those files directly; see §4.4. Rewind/reviews produce unbounded files (F9). `[S]`
- **Secrets trace:** seat token → generated at startup, file, `seat.mjs`/`chat.apply`; permit token → generated per turn, MCP env, one-shot; no API response includes a token; server logs don’t include tokens. The main exposure is the token file and command line. `[S]`/`[V]`
- **Post-game review:** intentional sharing; see §4.6. `[V]`/`[S]`

### 4.6 Is `/api/review` access intentional? — Yes, with caveats

Evidence that seat-2 review is **intentional**:

- `practice/README.md:65`: “赛后用 `bun practice/seat.mjs review` 读取最近一局简表”; AGENTS.md tells the Codex agent to review after the game.
- `practice/seat.mjs:19-20` requests `/api/review` with the **seat-2 token**; that endpoint must accept seat 2 for the documented workflow to work.
- The chat system prompt and postgame review path also give Codex the player-perspective record only after finish (`chat.mjs:34-36,163-165,175-177`).
- `practice/server.mjs:97-108` blocks unfinished reviews (409) and serves files; it intentionally does not restrict `seat`. The review is player-perspective only (`review.mjs:1-2,87-113`); it is not a “god view” and excludes RNG/future/opponent hidden inputs. The master plan’s separate god-view/perspective distinction (`MASTER_PLAN.md:358-363`) is therefore respected in substance.
- There is no test asserting this authorization; it is documented, not locked.

Caveats to record:

- It is a **post-game information-sharing decision**: after a game, the opponent/Codex can read the player’s hand history (as known to the player) through `/api/review`; that is what “按玩家当时已知的信息解释” requires. It should be labelled as intentional in the architecture/status docs.
- Any local caller can read it **without a token** (default seat 1), including old archives; seat-2 token is not required for review access. If the design wants “only the player’s browser and the explicitly reviewed agent”, this needs authentication/policy, not just the finished-game gate.
- Archive listing ignores table association and survives `close`/new games; the API returns all `review-\d{13}.json` IDs (`server.mjs:99-107`). The README’s “历史复盘” makes this intended for the player; the same applies to the Codex seat.
- The server stores reviews as plaintext JSON in `.local`, readable by same-user processes (`server.mjs:35`; README:63 says “按私人记录保管”). No encryption is claimed. `[S]`

**Verdict:** seat-2 `/api/review` access is intentional and appropriately restricted to finished games and player perspective; it is not a hidden-info leak to the player. It is, however, part of the local-trust boundary and should be documented as an explicit post-game sharing rule rather than treated as an enforcement border.

---

## 5. Legal-action enforcement and question protocol

### 5.1 Enforcement layers

1. **HTTP route** (`practice/server.mjs:68-206`): exact Host, Origin (if present must match), `Sec-Fetch-Site` non-`/`, content type JSON, 16 KiB body cap, method/path routing, revision match, seat derivation. Player write requires Origin; seat 2 does not. `rewind` intercepts before seat checks; `new`/`close` are seat-1-only; everything else goes to `table.act(seat, cmd)`.
2. **Command interpreter** (`practice/match.mjs:326-410`): must have a player for the seat and game not finished; `concede` dispatches immediately; `answer` must have an unresolved prompt owned by the seat; all other operations require no unresolved prompts, the engine’s active player = that seat, and phase `PLAYER_TURN`; slot/arg type and target checks; operation-specific validation; unknown op → error. It then constructs an engine action and dispatches it. `[S]`
3. **Engine**: the final arbiter validates the action (e.g., playable cards, energy costs, effects). Not re-audited here; the practice tests cover representative effects and Match-level invalid target tests exist. `[S]`
4. **LLM/MCP layer**: the allowlist and scope checks in `chat.seat` (`chat.mjs:199-216`) apply only to the chat path. `[V]`
5. **Browser UI**: constructs commands from clicks; the server never trusts them; prompt panel validates locally and the server re-validates. `[S]`/`[V]` (invalid answer probes).

### 5.2 Operations

| Command shape | Who/turn | Validation highlights |
|---|---|---|
| `["start"]` | internal seat 0 in `Match` constructor | Starts the game with decks. Not reachable from HTTP route (`new` creates Match). |
| `["new", id1, id2, quick, decks?]` | seat 1 only, content-type+Origin | Integer preset IDs (`server.mjs:182-185`); cannot replace an unfinished game (`table.view(1).winner` check). Presets resolved by `library.ts:52-88`; custom decks go through `validateDeck`. |
| `["close"]` | seat 1 only | Sets table null; persisted; no review for unfinished game. |
| `["rewind", index]` | **any seat** | `Match.rewind`: integer 0 < index < history.length; backup + restore; new rev (`server.mjs:172-181`; `match.mjs:237-240`). No Origin requirement for seat 2. |
| `["concede"]` | any seat, any non-finished time | `match.mjs:339` before the turn assertion. This is how the player concedes; raw seat 2 can too. |
| `["answer", value]` | seat whose prompt is unresolved | `decode` validates value type/target/choice, then `p.validate` (`match.mjs:171-208`); no answer when no prompt; answer only if own prompt. Used both in setup and effects. |
| `["play", handIndex, slot]` | own `PLAYER_TURN`, no prompts | integer hand index, valid card; target m0..bench; engine checks legality. |
| `["attack", name]` | own turn | name must match an attack on active card or its tools; engine validates cost/effects. |
| `["power", name, slot]` | own turn | name must match an in-play power (`useWhenInPlay`) on the selected own Pokémon; slot validated 0..bench. |
| `["trainer", name, slot]` | own turn | tool ability via `UseTrainerAbilityAction`; no imported card currently uses it (grep), so effectively unused in this 116-card set. |
| `["retreat", benchIndex]` | own turn | integer, target bench slot present; engine validates cost. |
| `["stadium"]` | own turn | engine validates. |
| `["pass"]` | own turn | engine ends turn. |
| `["reorder-hand", permutation]` | own turn | permutation of 0..hand.length-1, unique; no prompt condition issues. |
| `["reorder-bench", from, to]` | own turn | both in bench range. |
| Unknown op | — | `match.mjs:405-406` → “未知动作”. |

- **Question protocol:** prompts are engine `Prompt` objects; `unresolved(s)` are pending prompts. `Match.view(seat)` selects `pending.find(p => p.playerId === seat)` and returns only a projected `question` (`match.mjs:416-425,53-169`). The projection emits `id,type,message,allowCancel,options,min,max,step,peek,active,choices,targets,sources,destinations,cost,energy,...` and uses current-player perspective; only own pending prompt is returned. `answer` resolves the first unresolved prompt owned by that seat (`match.mjs:341-345`). A player cannot answer the opponent’s prompt; a seat’s answer is validated and decoded from that prompt. Types handled by `decode` include Confirm, values-based Select/SelectOption, Alert/Confirm cards/Show cards/Show mulligan/WaitPrompt, Choose attack, Choose pokemon, Put damage, Move/Discard/Attach/Remove energy/damage, Choose prize/energy, and array card choices; `null` is allowed only when `allowCancel` (`match.mjs:171-208`). `settle()` auto-resolves coin flips, WaitPrompt, Show cards/mulligan (logging private `only` for the recipient), and quick setup picks; it caps its loop at 250 and errors if exceeded (`match.mjs:274-325`). `[S]`/`[V]`
- **Tested invalid answers** (no state/rev change): a `Choose starting pokemon` prompt answered with scalar `999` → 400 “请检查选择的数量和目标”; `[999]` → 400 `INVALID_TARGET`; `play 0 0` while prompt pending → 400 “请先等待或完成当前选择”; `answer []` → 400 `INVALID_TARGET`; `cmd:null` → 400 generic; invalid `rewind` → 400 “找不到可回溯的操作”. `[V]`
- **Revision semantics:** every successful server action/persist generates a new `rev` (`server.mjs:191-192,32-39`); stale rev → 409 “牌桌已更新，请重试” (`:170`). Polling with `?rev=` returns 204 (`:135-138`). Failed actions do not change rev and the Match rolls back its in-memory state on engine errors (`match.mjs:241-252`). `[V]` for stale/rev on errors; `[S]` for rollback.
- **Browser action surface:** the UI sends `answer`, `play`, `attack`, `power`, `retreat`, `stadium`, `pass`, `concede`, `new`, `close`, `rewind`, `start`; no direct `trainer`/`reorder-*` command handler was found (`app.js` cases; reorder names only appear in checkpoint labels at `:944`). Prompt handling supports the projected question types (`app.js:555-716,1366+`). It validates enough to render but the server is authoritative. `[S]`
- **Seat CLI action surface:** generic: any `op` in argv becomes `[op,...args]` with numeric conversion; only `answer` parses JSON (`seat.mjs:57-62`). It can therefore send `rewind` and `concede` (both observed), does not offer a JSON-array path for `reorder-hand` (and cannot express its array through the numeric conversion), and is not subject to the MCP allowlist. `[V]`/`[S]`
- **LLM/MCP surface:** only `state`/`move`, `move` commands ≤4 elements, allowlist as above, must be `answer` while a prompt exists and non-answer when none, only in-scope turn; 64 attempts. This is the narrowest and best-enforced agent surface. `[V]`
- **Debate/edge:** the server treats `concede`/`rewind` as universal, and `new`/`close` as player-only. `rewind` can be called while a prompt or Codex turn is pending; `Match.rewind` requires an index and does not validate whose turn or whether it would break a pending prompt (it reconstructs history at an earlier row). That is intended for the player’s undo but is an integrity hazard for seat 2. No seat-2 allowance should be inferred from UI availability. `[S]`/`[V]`
- No rate limiting exists for any action/chat path; a local caller can spam actions, churn `rewind` backups, submit chat and consume quota. `[S]`

**Conclusion:** the browser and MCP/CLI paths enforce the rules they intend, and prompt handling/validation is layered. The server does **not** enforce the seat-2 prohibition that the prompt/MCP advertise, and player identity is not authenticated. Those are the P0 action-integrity findings.

---

## 6. Match record, persistence, undo and review

### 6.1 Storage layout and lifecycle

`.local-<port>/` (`server.mjs:11-21`) contains:

| File | When written | Content |
|---|---|---|
| `seat` | On server start (`server.mjs:208`) | 64-hex random seat-2 bearer, mode 0600, rotates each restart. |
| `table` | After every successful action/`new`/`close`/chat move and at `persistTable` (`server.mjs:32-39,191`); rewind writes it directly (`:175-176`) | JSON of `{ids,quick,history,decks}` or `"null"`. No current state, no schema version, no timestamp. |
| `review-<created>.json` | When `table.view(1).winner` during `persistTable` (`server.mjs:33-36`) | Player-perspective review. Remains after close/new game. |
| `rewind-<ms>-<rev>.json` | Before each rewind (`server.mjs:175`) | Full serialized current table as of the pre-rewind state, including history/rolls/decks. |

- Writes use `writeFileSync(...'.new')` then `renameSync` (`server.mjs:15-18`), with mode 0600; directory creation uses `mode: 0o700` (`:14`). This gives atomic replacement under normal conditions; on-disk format is not checksummed/versioned. `.gitignore:14-15` excludes `.local-*` and the art dir. `[V]`/`[S]`
- On startup, the server reads `table` if present and reconstructs a `Match` by replaying `history` (`server.mjs:20-21`; `match.mjs:224-233`). It does **not** restore a snapshot. Chat messages are not persisted. `[S]`/`[V]` (restart probe on 12100 restored table turn/active/hand and rotated the seat token; chat messages were empty).
- State changes in memory are persisted after the action. `persistTable` writes a review on finish, then `table`, then rotates `rev` (`server.mjs:32-39`). `close` writes `table`=`null`; the current review remains. `rewind` writes a backup, then `table`, and rotates rev itself; it does not write a review. `[S]`
- The table format is the **history plus RNG tape and both decks**, not the full engine state. `Match` does not implement a `serialize`/`clone`/`deserialize` API; restore is replay (`match.mjs:210-240`). This is deterministic but O(n) per restore, and it is not the same as the vendor `StateSerializer`/`Simulator` clone; the shared benchmark measured those separately. `[S]`/`[V]`

### 6.2 Determinism and replay

- Each action row is `{seat,cmd,rolls:[]}` (`match.mjs:242`). During non-replay `reduce`, `Math.random` is monkey-patched to push sampled values from `randomInt(2**46)/2**46`; during replay the recorded tape is consumed exactly and restoration asserts that enough tape exists (`match.mjs:253-270`). This preserves draws/shuffles across refresh, restart, failed moves and rewind, and avoids rerolling. `[S]`
- `act` rebuilds history; on error it restores from history (`match.mjs:241-252`). Review replays from the first row and filters logs to player-visible entries (`review.mjs:87-113`). `[V]`: replay determinism check on a 12-row finished game: history 12, review steps 12, identical serialized review across a fresh `Match`, `hasRolls:false`, no deck objects in steps. The shared benchmark: 20 pass-only games, 1,926 replayed steps, 0 view mismatches, 2.51 ms/step (`docs/audit/benchmark-p0.json`).
- The review JSON contains ids, winner, turns, steps, created; each step has `turn,active,me,other,options,actor,action,events`; `other.hand` is a count, `me.hand` is titles; no RNG tape/future/face-down/opponent hand. Verified structurally and via the shared 2-step review probe. `[V]`/`[S]`
- Known limits: no schema/version field; row validation is only implicit by replay; an engine/card update can make old history un-replayable; review file `created` is wall-clock (not deterministic), used for archive ID; startup replay is O(n) and blocks the server; no snapshotting. `[S]`

### 6.3 Review generation and timing

- On finish, `persistTable` calls `review(table)` and saves it, then saves the table (`server.mjs:32-38`). `review()` requires finished, replays from the first row and calls `match.view(1)` for each step (`review.mjs:87-113`). This makes finish + review O(n) extra replay while the action request waits. `[S]`
- `GET /api/review` serves the latest or requested archive statically; it does not recompute (except the chat path’s `getReview`, which replays from the live table; `server.mjs:52`). `[S]`
- My ad-hoc benchmark (96-action pass-only game, 97 history rows, single run; not the shared artifact): review 365.87 ms and 65,201 bytes; replay of the same history 335.35 ms; serialized table 5,899 bytes; `new Match` 15.59 ms. An earlier 91-row replay in the same environment was ~551.76 ms (variance/warm-up). These confirm that finish/review is expensive for longer games. `[V]` ad hoc, not committed; shared artifact is the reproducible baseline (versioned command `bun scripts/benchmark_p0.mjs`).
- Archive/retention: every finished game writes a review; every rewind writes a full backup; nothing prunes them; no UI deletes them. The README says “直到自行清理” (`practice/README.md:63`) and “重新选牌可清除当前存档” (current table only; reviews remain). `close` leaves archives; `/api/review` still returns 200 after close. `[V]`/`[S]`
- Review and rewind backups are full-history/full-record plaintext; for long games this grows linearly per write and quadratically over repeated rewinds. `[S]`; my simulated rewind verified backup file creation. **Risk F9.**

### 6.4 Persistence failure/robustness (F7)

- `const cached = existsSync(...) && JSON.parse(readFileSync(...))` at module top level (`server.mjs:20`) has no `try/catch` or schema validation. A truncated/corrupt `table` (e.g., crash during manual edit, older format) throws at startup and the server will not boot. `[S]`
- `persistTable` does the review write first, then table write, then rotates `rev` (`server.mjs:32-39`). If `save('table')` or the review write throws (disk full, permissions, malformed data), the in-memory `table`/history may already be mutated/`act` returned successfully, but the HTTP error is returned and `rev` is not rotated; the client can retry with the same rev while memory differs from disk. On restart, disk state may be older. `[S]`
- `/api/review` reads and `JSON.parse`s a review file inside the request without a try/catch (`server.mjs:106`); a corrupt review file yields a 500 rather than a clean error. `[S]`
- Error messages from `/api/action` are sanitized to ASCII codes or Chinese text, otherwise a generic message (`server.mjs:194-205`); good for not leaking internal details, but it can hide the fact that a persistent write failed. `[S]`
- No durability fsync; `rename` atomicity on same filesystem is used. No backup rotation policy; no file-size cap; no schema version. `[S]`
- `.local` mode relies on initial mkdir; existing files/dirs with other permissions are not corrected by `writeFileSync` (its mode applies at creation). `[S]`

### 6.5 Undo semantics and integrity

- `Match.rewind(index)` asserts 0 < index < history.length and constructs a new `Match` from history.slice(0,index) with the same ids/decks, returning a restored match (`match.mjs:237-240`). The server writes a pre-rewind backup and replaces the table, rotates rev; the branch is reachable by any seat (F4). `[V]`/`[S]`
- The UI lists checkpoints excluding the start (`table.checkpoints.slice(1)`), reversing them and sending the selected index; after confirmation it warns that both sides’ actions after the selection will be withdrawn (`server.mjs:131-134`; `app.js:936-958,1299-1303`). The warning is accurate: both seats’ actions in the truncated tail are removed. `[S]`
- `rewind` at the first action is rejected; `rewind` must be < history.length, so the latest row itself cannot be “undone” via index equal to length; the UI checkpoint indexes correspond to rows 1..; verified valid rewind to index 1 and invalid index 0. `[V]`/`[S]`
- Player’s own rewind is a supported feature (README:49-51). There is no undo-a-rewind operation; backups are only manual recovery files, not surfaced in the UI. `[S]`
- Because the seat-2 token can rewind, an opponent agent could erase its own mistakes or, by rewinding to an earlier player action, obtain hidden information/replay advantages in a competitive setting. Within the single-player training context it can also erase the player’s moves; this violates the prompt’s “don’t rewind” and the plan’s action-integrity principle. `[V]`/`[S]`

### 6.6 Local trust/security of records

- Records are plaintext JSON in the repo-local `.local-<port>` dir, 0600 files/0700 dir, ignored by Git. Any process running as the same user can read/modify them; the Codex CLI may be such a process with its cwd there (F6). No encryption, integrity signature, or retention policy. `[V]`/`[S]`
- Review export via the browser download contains the player’s hand history; README warns it is a private record (`practice/README.md:63`). `[S]`
- `.local` is per-port, so two ports are independent; README’s warning to use the same port for seat CLI is essential (`practice/README.md:5`; `seat.mjs:3-8`). If `PRACTICE_PORT` is omitted, a seat CLI on another port reads `.local-12022/seat` and may hit a stale/other server; this is a usability footgun, not a remote threat. `[S]`

---

## 7. Tests and README claims

### 7.1 Exact executed commands and results

```
$ cd /Users/kerglixue/Documents/Code/ptcg-with-codex
$ bun test practice/check.test.mjs practice/chat.test.mjs practice/chs.test.mjs
...
 28 pass
 0 fail
 2075 expect() calls
Ran 28 tests across 3 files. [1217.00ms]
EXIT:0
```

Per file: `check.test.mjs` 19 pass (including the 81-pairing test, ~904 ms), `chat.test.mjs` 6 pass, `chs.test.mjs` 3 pass. Full log: `/tmp/practice-tests-full.txt` (not a repo deliverable). **`[V]`**

```
$ npm run test:practice
...
 28 pass
 0 fail
 2075 expect() calls
Ran 28 tests across 3 files. [1.67s]
EXIT:0
```

Both commands used Bun 1.3.14 and no root `node_modules`/built editor. **`[V]`**

### 7.2 Mapping tests to README/test claims

README claim (`practice/README.md:55`): “`npm run test:practice` 验证卡组、所有配对的开局、信息隔离、存档重放、代表性效果及侧栏连续行动。”

| Claim | Tests | Limits |
|---|---|---|
| Decks (9×60), 116 printings, 27 alternates | `check.test.mjs:18-24`; `chs.test.mjs:10-48`; our data count | No validation that every card has a unique print/art match beyond tests; no browser import test. `[V]` |
| All 81 pairings support setup, passing, private views, replay | `check.test.mjs:25-45` (81 pairings, one setup + one pass) | Setup + a single pass, not a full game; no card effects/turn complexity. `[V]` |
| Info isolation | `check.test.mjs:46-63` (opponent can’t see draft/answer), `:64-75` (Poffin), `:130-139` (Drakloak), `:209-220` (Iron Bundle), `:221-237` (Pokegear), review lock `:254-269` | Game-state projections only. **No HTTP seat-auth tests, no review-access tests, no log/side-channel tests.** `[V]` |
| Replay/persistence | `check.test.mjs:25-45`; review `:254-269` | No restart test, no corrupt-store test, no failed-write test, no cross-restart review equality. Our probes fill some gaps. `[V]` |
| Representative effects | `check.test.mjs:76-253,270-297`: Meowth, Dragapult, Drakloak, Gholdengo, Raging Bolt, Gardevoir, Grimmsnarl, N’s Zoroark, knockout/promotion, Iron Bundle, Pokegear, Munkidori/Froslass, Shaymin, plus Poffin | Not all 116 cards; README explicitly says “代表性效果” and “卡组通过不等于全部效果均已实战验证”. `[V]` |
| Sidebar continuous action | `chat.test.mjs:27-74`: one action per CLI invocation, player prompt pause/resume, no progress/illegal/switched table never force pass, setup going first; `:76-83` CLI priority; `:84-97` model-unavailable | All chat tests inject `invoke`; no real CLI, no 64-attempt boundary, no 150 s timeout, no SIGTERM/hang, no server `/api/chat` route, no MCP stdio integration. `[V]` |
| Card-art/CHS import | `chs.test.mjs:49-69` offline import (disguised WebP, keeps old index on failure) | No HTTP art serving, no browser IndexedDB/import folder, no 86/30 file-count assertion, no art UI test. My probes verified counts/serving. `[V]` |
| Models/CLI selection | `chat.test.mjs:76-83` injected `which`; README claims model/default | No actual model invocation; no test that installed CLI accepts the flag set. `[U]` |

Additional verified facts not covered by tests:

- 116 art entries: 86 PNG + 30 WebP, 116 files; `/art/index.json` served; `/api/library` returns 9 presets/116 library entries; `/art/../package.json` and review traversal IDs 404; `/api/library` etc. (`[V]`; counts from environment).
- Server security: Host/Origin/Sec-Fetch-Site, invalid bearer, no-permit `/api/chat/seat`, seat-2 view/no deckLists, review state transitions, missing CLI, restart clear chat, etc. — all were manual probes, not tests. `[V]`
- Rewind/concede bypass was not tested by the suite and would currently fail any expectation that seat 2 cannot do them.

### 7.3 Test/coverage conclusion

The suite is meaningful for **rules/setup/projection/replay** and for the chat state machine with injected model. It is **not** a platform test suite: no test starts `server.mjs`, exercises HTTP auth/CSRF, calls the seat CLI against HTTP, upgrades/restarts, corrupts state, simulates timeout/64 attempts, or drives the browser. `practice/chat.test.mjs` and `practice/chs.test.mjs` are untracked, so HEAD’s `npm run test:practice` would not include them. `[V]`

Recommended tests (P0/P1): HTTP authorization matrix (no auth/Origin, seat tokens, permits), seat-2 rewind/concede rejection, review access policy, restart/persistence, corrupt `table`/review handling, persistence failure paths, attempt/timeout caps and child kill, full MCP stdio flow with a fake CLI, browser smoke for new/prompt/rewind/review/art import, and deterministic cross-restart review equality. Also commit the test files and baseline.

---

## 8. UI, public assets, dependencies, ports and trust

### 8.1 UI behaviour and assets

- Vanilla HTML/CSS/JS no framework/build; `index.html` loads `/style.css` and module `/app.js`; favicon is a data URI. UI calls only same-origin `/api/*`, `/art/*`, `/sheets/*`. No external URLs, CDNs, WebSocket/EventSource, or trackers were found (`grep` over `public/`; style has only inline data URIs). `[V]`/`[S]`
- Features read statically: lobby with 9 preset galleries, swapped sides, deck picker, `sessionStorage` selection defaults `ids=[9,1]`, `quick=false` (`app.js:14-19`), deck editor with 60-card validation via `/api/editor/validate` (not a server-side persistence of edits; edits live in the tab/session and are sent with `new`), card detail, prompt panel for projected question types, drag/click play, attack/power/retreat, checkpoints/rewind, concede/close/restart, review viewer/archive/turn selector, review export, chat sidebar with busy/resume, local art import. `[S]` (partially `[V]` via API).
- Review UI uses `?id=<archive>` (`loadReview` `app.js:718-727`), step slider, per-step hand/boards/options, export. It trusts server data and escapes text; no obvious DOM XSS found. `q.message` unknown fallback is escaped; card keys from local data; token values not inserted. `[S]`
- Card art:
  - Local art dir `packages/play/src/assets/practice-card-art/` is gitignored (`.gitignore:15`); README says 116 images = 86 PNG + 30 WebP (300×419), 27 alternate printings, plus `index.json`; verified 116 files (86 PNG/30 WebP), `/art/index.json` served, and 27 alternates in `cards-chs.json`. `[V]`
  - Browser `app.js` loads `/art/index.json` and maps engine code → filename, validates names, falls back to preset screenshots (`/sheets/N.png`) when no art; manual imports are stored as data URLs in IndexedDB `ryuu-art`, are validated as PNG/JPEG/WebP data URLs, and CSS uses them via `--scan-*` custom properties; `setScan` accepts only data URLs (`app.js:93-157`). CSP allows `img-src 'self' data:`, so data-URL custom-property backgrounds work; blob URLs are not used. `[S]`/`[V]`
  - Nine preset sheet PNGs are tracked (23 MB total; 1.png 2.5 MB), a significant repo-size dependency. `[V]`
  - Art import from folders (`importArt`) trusts browser files but only stores matched keys as data URLs; `index.json` JSON parse has no try/catch in the UI (a malformed client-chosen manifest can throw an unhandled rejection). `[S]`
- No card art/UI image is required for game logic; without the local art dir `/art/index.json` returns `{}` and sheets are used. `[S]`/`[V]`
- The public UI cannot access Codex internals or tokens; it only sees `/api/chat` status/messages and seat-1 state. It has no direct seat-2 capability. **The browser-vs-seat split is clean from the browser’s side.** `[S]`/`[V]`
- UI gaps: no setup automation by default (see docs mismatch); no browser tests; no visual verification here; no UI to delete archives; review history dropdown uses archive IDs; no indication that review data is plaintext/private beyond the dialog note; manual art Import is per browser/port. `[S]`

### 8.2 Ports, startup and trust boundary

- Default port 12022; `PRACTICE_PORT` env supports e.g. 12023 (`practice/server.mjs:11-12`; `practice/README.md:5`). The server always binds `127.0.0.1`, so it is not LAN-exposed by the code; start script says open `127.0.0.1:12022` (`start-practice.cmd:4`). `[V]`/`[S]`
- `PRACTICE_PORT` is not validated (non-numeric/`0`/out-of-range produce confusing Host/port behavior); `seat.mjs` and server derive the data dir independently from the same env (`server.mjs:11-13`; `seat.mjs:3-7`). If they disagree, seat CLI fails or talks to another port. `[S]`
- `start-practice.cmd` echoes 12022 even if `PRACTICE_PORT` is set; it does not validate Bun version; it falls back to `npx.cmd bun@1.3.14` (requires network) (`start-practice.cmd:4-17`). `[S]`
- Single-user local trust: README explicitly says “仅供可信本机用户，不要对公网开放” (`practice/README.md:56`); may consume Codex quota; chat messages aren’t persisted; `.local` stores secrets/records. Within that model, the code is coherent. It must not be treated as a multi-user or untrusted-agent boundary, especially given the plan’s isolation principle (`MASTER_PLAN.md:18-19,126,145,334,461`). `[V]`/`[S]`
- Browser origins include the port; IndexedDB and `sessionStorage` are per origin, so 12022/12023 selections/art are isolated; README states this (`practice/README.md:5,41`). `[S]`

---

## 9. Performance, scalability, and P0 criteria

### 9.1 Performance evidence

Shared reproducible benchmark (created by another teammate, untracked at audit end): `bun scripts/benchmark_p0.mjs` → `docs/audit/benchmark-p0.json`. It is an audit instrument explicitly *not* a competitive benchmark; pass-only games measure a lower bound. I reviewed the script (sets up 200 matches, 20 pass-only games, view calls, clone via `Simulator`, vendor StateSerializer, replay). It has **no server/HTTP, persistence, review, or browser component**; my ad hoc runs supplement those. `[V]`/`[S]`

Selected numbers (Bun 1.3.14, Apple M1 Max/10 CPU/32 GiB, wall-clock, shared machine):

- Setup: 200 games in 550.54 ms; 2.753 ms/game; 363.3 games/s.
- View: 20,000 calls in 104.49 ms; 5.22 µs/call.
- Full-state clone (`new Simulator(state)`): 0.119 ms/sample (100).
- Full-state serialization: 45,799 bytes; 0.931 ms serialize; 8.755 ms deserialize (20). *This full state includes both players’ private zones; it is not what practice sends to a player/LLM.*
- Pass-only games: 20 games, 1,871 actions, 4,970.32 ms; 376.4 actions/s; 4.02 games/s; avg 96.3 history rows/game (max 400).
- Replay: 1,926 steps, 4,834.99 ms; 2.51 ms/step; 241.75 ms/game; 0 view mismatches.
- Memory: heap 1.6→43.7 MiB after 200 setup matches; 73.7 MiB heap/480.9 MiB RSS after pass games (retained matches/clones).
- Caveats: pass-only policy, shared machine, retained benchmark objects, clone includes store construction. `[V]` artifact.

Platform-level ad hoc observations:

- 96-action synthetic pass-only game: review ~365.87 ms (65,201 bytes), replay ~335.35 ms, serialized table 5,899 bytes; earlier ~552 ms for 91-row replay. Single-run/variance, unreproducible script (not committed; my temp file). Confirms O(n) replay at finish/restore. `[V]` ad hoc.
- Every successful action persists the full history/tape/decks (`server.mjs:23-24,32-37,191`); every failed engine action replays all prior history (`match.mjs:241-252`); each restart replays all history (`server.mjs:20-21`); each finish builds a review by replaying again (`review.mjs:87-113`). With ~96 rows/game, this is manageable, but long games/archives and repeated rewinds are O(n²) disk/time; no caps or pruning. `[S]`/`[V]`
- The browser polls `/api/state` every 1 s and `/api/chat` every 1.25 s (`app.js:1007,1373`); state is DTO-only; acceptable for local use but untested under long games. `[S]`
- LLM latency dominates the chat path (real CLI untested); normal chat has no retry cap. `[U]`/`[S]`

### 9.2 P0 audit checklist mapping (`MASTER_PLAN.md:120-134`)

| P0 requirement | Status for the practice platform | Evidence |
|---|---|---|
| Inventory cards/rules/state/actions/RNG | **Partial**: 116 printings/9 presets; command set and question types enumerated; RNG tape design documented; full rules/card coverage belongs to the engine audit and is not established here | `library.ts`, `presets.mjs`, `registry.ts`; `match.mjs:253-270`; §5; engine report |
| State copy/serialize/restore/deterministic replay | **Verified for Match history replay** (0 view mismatches on 20 games); **no snapshot copy/serialize API in Match**; restore is full replay; shared `Simulator` clone and vendor full-state serialization are measured; format has no schema/version | `match.mjs:210-270`; `docs/audit/benchmark-p0.json`; §6 |
| Full state/player observation/LLM input isolation | **Partial; authorization not met**: game-state projections isolate hidden cards and tests cover key effects; but no player authentication, seat-2 raw rewind/concede, secret-store `cwd`, post-game archive access | §3, §4; F3–F6 |
| Run without LLM/UI/network | **Verified** for engine/tests/seat path: 28 tests run without CLI; server starts and game proceeds with missing CLI; no external network in standalone app; the practice *server* needs its local HTTP/UI | §3.3; tests; probes |
| Measure actions/sec, complete games, clone cost, memory | **Verified baseline** by shared benchmark (376.4 pass-only actions/s; 4.02 games/s; clone/serialization/memory above); **missing** full non-pass game, browser, persistence, LLM latency, long-game memory | `docs/audit/benchmark-p0.json`; §9.1 |
| Replay format, test coverage, known bugs | **Partial**: history/rolls format; tests mapped; rewind/concede auth bug, prompt-injection boundaries and archive growth documented. Missing many platform tests | §7; F4, F8, F9 |
| First decks/rules version/card list/hardware | **Partial/unknown**: 9 presets/116 cards known; vendor fork commit cited in README (not re-verified externally); no P0 decision on first deck/rules version/hardware budget found; benchmark host recorded | `practice/README.md:57`; `presets.mjs`; `MASTER_PLAN.md:130,501+`; `docs/audit/benchmark-p0.json` |
| Deliverables and exit condition | **Not ready**: `ARCHITECTURE.md`, `PROJECT_STATUS.md`, `docs/MASTER_PLAN.md` absent; root `MASTER_PLAN.md` untracked; report set only partly present; “every capability verified/missing/unknown” not yet assembled outside this platform report | §1; `MASTER_PLAN.md:132-134` |

### 9.3 Risks / known gaps (prioritized)

1. **F3 player-seat auth / local trust** — highest integrity/plan-isolation risk; any local process (including an agent) can read/play the player seat. `[V]`
2. **F4 seat-2 raw rewind/concede** — direct violation of role rules and plan integrity; high priority to fix server-side. `[V]`
3. **F6 LLM secret store/cwd/sandbox** — defense-in-depth gap; actual exploitability untested. `[S]`/`[U]`
4. **F1/F2 docs and uncommitted baseline** — blocks P0 exit and reproducibility, independent of runtime bugs. `[V]`
5. **F5 review policy** — intentional but should be documented/authorized; tokenless/archive exposure. `[V]`/`[S]`
6. **F7/F9 durability and growth** — corrupt state can prevent startup; failures can leave rev/disk inconsistent; no retention. `[S]`
7. **F8 tests** — platform security and persistence are currently untested. `[V]`
8. **CLI compatibility and timeout** — no real-CLI e2e, SIGTERM-only kill, no hang test. `[U]`/`[S]`
9. **UI/UX gaps** — no automated browser checks, review retention UI, docs default mismatch. `[S]`
10. **Legacy editor drift** — duplicate engine import if built; not on active path. `[S]`

### 9.4 Recommended next steps (no product code changed by me)

P0/P1 order:

1. **Freeze the audited baseline**: commit the 11 modified files and the untracked `cards-chs.json`/tests/importer/art list (or publish a branch); move/supply `MASTER_PLAN.md` under `docs/` and produce `docs/ARCHITECTURE.md`/`PROJECT_STATUS.md`; reconcile the plan’s `docs/` paths. `[V]`
2. **Authenticate the player seat** (or explicitly drop the multi-seat trust claim): do not default unauthenticated requests to seat 1 for private state/actions/chat. Use a player-only browser session/credential (e.g., HttpOnly cookie bound to loopback), keep Origin/Sec-Fetch as CSRF, and treat the seat-2 token as a distinct credential. `[V]` finding; implementation is P1 design.
3. **Enforce seat-2 restrictions at the server**: reject `rewind` (and `concede` if the role rule is “never concede”) for seat != 1, or apply a single server-side allowlist matching the documented role; add an explicit “player-only ops” table. Do not rely on `chat.seat` or the prompt. `[V]`
4. **Make the review policy explicit**: document that `/api/review` is post-game player-perspective sharing for the player/Codex; decide whether archives should require player auth, whether seat 2 should read all archives, and add tests. `[V]`/`[S]`
5. **Separate secrets from the agent working directory**: do not set the CLI `cwd` to `.local-<port>`; pass only the MCP config/token; avoid putting `RYUU_CHAT_TOKEN` on argv if possible; verify the sandbox's filesystem/network reachability; inherit a minimal environment. `[S]`/`[U]`
6. **Harden persistence**: validate/version `table` with a safe startup error; ensure disk failures cannot leave `rev`/memory/disk inconsistent; catch corrupt review reads; add retention/pruning or at least document manual cleanup; consider snapshot/serialized state for replay speed. `[S]`
7. **Add platform tests** (§7.3) and a reproducible server benchmark; commit `scripts/benchmark_p0.mjs` and test files. `[V]`
8. **Resolve documentation/UI mismatches** (auto-setup default, port echo, archive deletion, card-art privacy) and record the real model/CLI acceptance test in a controlled environment. `[S]`/`[U]`

### 9.5 Open questions for the lead

- Is the threat model only “trusted single user’s browser” (README), or is the Codex opponent an untrusted agent requiring server-enforced role rules (MASTER_PLAN principle 3 / P6)? F3/F4 are High under the latter, acceptable-by-design only under the former; either way F4 contradicts the documented role and should be fixed.
- Should seat 2 ever be allowed to `rewind`/`concede`? Current prompt/MCP say no; server says yes. Need a single decision and tests. (My recommendation: no for rewind; concede only if explicitly a role feature.)
- Is `/api/review` intended to be available to seat 2 and to all archives? My reading of README/seat CLI says yes for seat 2, and the archive history is intentional for the player; confirm and document. 
- Is a real-CLI/model acceptance run acceptable for P0/P1? I did not complete one; the 202 side effect noted above may have started one.
- What are the P0 decisions on first deck/rules version/hardware budget and the requirements for `ARCHITECTURE.md`/`PROJECT_STATUS.md`? The plan lists them as open (`MASTER_PLAN.md:130,501+`).

---

## Appendix A — selected dynamic probes (for reproducibility / lead synthesis)

Environment/probe setup: isolated ports; `PRACTICE_PORT=<port> bun practice/server.mjs`; no product files modified. User servers on 12022/12023 untouched.

| Probe | Result |
|---|---|
| `GET /` (Host correct) | 200 |
| `GET /` with `Host: localhost:<port>` | 403 |
| `GET /api/state` with evil `Origin` | 403 |
| `GET /api/state` with `Sec-Fetch-Site: cross-site` | 403 |
| `GET /` with `Sec-Fetch-Site: cross-site` | 200 (path `/` exempt) |
| `GET /api/state` no auth, matching Origin | 200; player view; after new `deckLists` present, `me.hand` array, `other.hand` number |
| `POST /api/action` no auth, **no** Origin | 403 |
| `POST /api/action` no auth + locally supplied `Origin: http://127.0.0.1:<port>`: `new`, then `answer` | **200, 200**; player game started and setup prompt answered (`hasDeckLists:true`, `myTurn:false`, question advanced) |
| `POST /api/chat` no auth + matching Origin | **202**, `{busy:true,messages:[…],model:'gpt-6.3-astra'}`; CLI invocation started asynchronously (see side-effect note) |
| `POST /api/chat` no auth, no Origin | 403 |
| `GET /api/state` with bad bearer | 403 |
| `GET /api/state` with seat token | 200; seat-2 view; `deckLists` absent |
| `POST /api/action` seat-2 token + `rewind 1` (no Origin) | **200**, turn 0/SETUP; `.local/rewind-*.json` created |
| `bun practice/seat.mjs rewind 1` with `PRACTICE_PORT` | succeeded; generic seat CLI path |
| `POST /api/action` seat-2 token + `concede` | **200**, `winner:'玩家'`, `phase:'FINISHED'` |
| `POST /api/action` seat-2 `new`/`pass` (player turn) | 400 “请先等待或完成当前选择” |
| `POST /api/chat/seat` no permit (seat file token) | 403 |
| `POST /api/chat/seat` with matching Origin | 403 |
| `POST /api/chat/seat` wrong/old permit | forbidden/403 |
| `POST /api/chat` with seat-2 token | 403 |
| `/api/review` no game | 404 |
| `/api/review` game in progress | 409 “请在终局后查看复盘” |
| `/api/review` after finish | 200; keys `ids,winner,turns,steps,created,archive`; no `rolls`; `other.hand` number, `me.hand` array |
| `/api/review` after close | 200 (archive) |
| `/api/review?id=../seat` | 404 |
| `/art/../package.json`, `/jet` | 404 |
| `/editor/table/1` (no build) | 404 |
| `/api/library` | 200; 9 presets; 116 library; `editorAvailable:false` |
| `/api/checkpoints` | 200; metadata only |
| Missing CLI (`PRACTICE_CODEX_BIN=/nonexistent-codex-audit`, port 12100): chat “到你了” on Codex turn | final message “没有找到 Codex CLI，请检查 PRACTICE_CODEX_BIN 和 PATH。已保留进度。”; game unchanged; player can act |
| Missing CLI: chat “到你了” on player turn | “目前在等你操作。”; no CLI call |
| Restart 12100 | table restored (turn/active/hand), new rev; `seat` token rotated; chat messages empty |
| Invalid player answer (`answer 999`, `[999]`, `answer []`, prompt-pending `play`), `cmd:null`, invalid rewind | 400 validation errors; state/rev unchanged (for invalid-answer cases) |
| Review determinism (12-row finished game; replay from history) | deterministic true; hasRolls false; step keys `turn,active,me,other,options,actor,action,events`; no deck objects |
| MCP chat harness (mock invoke) | illegal `rewind`/`concede`/`new`/too-long → “此操作不可用”; wrong/previous token forbidden; state works; 64/attempts and 2-stall messages as specified; token invalid after run |
| Security headers | CSP default-src self, img-src self data:, style-src self unsafe-inline, frame-ancestors none, base-uri none; X-Frame-Options DENY; Cross-Origin-Resource-Policy same-origin; Cache-Control no-store; `maxRequestBodySize:16384` |
| Tests | 28 pass / 0 fail / 2075 expect / 3 files; `npm run test:practice` same |

Environment probes: `practiceCLI()` → desktop `codex`; desktop version `0.180.0-alpha.5.1`; Homebrew `codex 0.142.0`; flag/feature listings as in §3.1. Not a model call.

## Appendix B — exact working-tree inventory at audit end

```
 M package.json
 M packages/play/src/practice-editor.ts
 M practice/README.md
 M practice/chat.mjs
 M practice/editor-catalog.mjs
 M practice/library.ts
 M practice/match.mjs
 M practice/public/app.js
 M practice/public/index.html
 M practice/public/style.css
 M practice/server.mjs
?? MASTER_PLAN.md
?? docs/audit/benchmark-p0.json
?? practice/card-art-list.md
?? practice/cards-chs.json
?? practice/chat.test.mjs
?? practice/chs.test.mjs
?? practice/import-nodecg.mjs
?? scripts/benchmark_p0.mjs
```

`docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` were absent at the end of the audit; `MASTER_PLAN.md` is at root and untracked. The audit-probe runtime dirs `.local-12099/12100/12101` were removed; `.local-12023` (pre-existing) and `.local-12029` (lead's probe) were left untouched.

---

*Prepared by platform-auditor for the P0 audit; evidence labels are deliberate. The lead should synthesize across the engine, platform, and legacy reports and own the final P0 exit decision.*
