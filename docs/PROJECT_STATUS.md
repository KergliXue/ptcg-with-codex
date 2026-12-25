# Project Status — P0 Audit

- Date: 2026-12-25
- Phase: **P0 — Existing-project audit delivered; awaiting owner review and P1 decision gate**
- Repository: `/Users/kerglixue/Documents/Code/ptcg-with-codex`
- Git baseline: branch `main`, `HEAD` `ed70157b`; working tree has local changes (see §2). The audit did not commit, revert, or stage anything.
- Governing plan: `MASTER_PLAN.md` at repository root (the plan itself and startup instructions refer to `docs/MASTER_PLAN.md`; path decision D5 is open).
- No training, RL, neural architecture, large refactor, or new product feature was started in P0.

## 1. Current position

The repository is in the **P0 audit gate**. The audit is complete; the project must not move to P1 implementation until the owner reviews the report and confirms the decision gate in `docs/P1_TASKS.md` §0.

| Question | Answer |
|---|---|
| Can the current project be trained? | **No.** No RL, neural model, training loop, state encoding, evaluation harness or training telemetry/dashboard exists. |
| Is the simulator trustworthy for competitive AI? | **Not yet.** Modern practice engine runs focused tests, but the rule/coverage baseline is narrow and the observation/legal-action/information-history boundaries required by the Master Plan do not exist. |
| Is the legacy server usable for fair play/evaluation? | **No, not as-is.** Critical hidden-information and authorization defects; see F-01/F-02. |
| Is there any verified competitive strength? | **No.** No evaluation harness or strength benchmark exists. P0 numbers are throughput only. |
| Is the LLM layer a tactical analysis product? | **No.** It is a seat-2 Codex opponent plus postgame review in the practice room; real CLI/model success was not validly tested. A probe may have launched the CLI once (output not read). |
| Can Capability claims be made? | Only the verified items in the capability matrix in `docs/AUDIT_REPORT.md`; everything else is missing/unknown/partial. |

P0 exit decision needed from the owner:

1. Accept or amend `docs/adr/0001-p0-audit-baseline.md`.
2. Resolve D1–D7 in `docs/P1_TASKS.md` §0 (canonical engine, rules profile/card scope, legacy server disposition, compute, docs path, licensing, training observability), and record D5 plan location.
3. Confirm the first-version target: frozen 9 presets / 116-card modern practice scope and the official rules profile (including the first-turn draw question).
4. Approve P1 task order and owners.
5. Confirm the training-dashboard requirement (D7) is a pre-training gate (design P1, implementation P2/P3); it is recorded below.

## 2. Baseline at audit start

Before this audit's additions, the working tree had **11 modified files**: `package.json`, `packages/play/src/practice-editor.ts`, `practice/README.md`, `practice/chat.mjs`, `practice/editor-catalog.mjs`, `practice/library.ts`, `practice/match.mjs`, `practice/public/app.js`, `practice/public/index.html`, `practice/public/style.css`, `practice/server.mjs`.

The tree also had untracked baseline files: `practice/card-art-list.md`, `practice/cards-chs.json`, `practice/chat.test.mjs`, `practice/chs.test.mjs`, `practice/import-nodecg.mjs`. `practice/cards-chs.json` is imported by `practice/library.ts`; the current baseline therefore **cannot be reproduced from a clean checkout of `HEAD`**. `MASTER_PLAN.md` was supplied during P0 and is also untracked.

P0 added: `MASTER_PLAN.md` (owner-supplied), `docs/audit/*`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md`, `docs/AUDIT_REPORT.md`, `docs/P1_TASKS.md`, `docs/adr/0001-p0-audit-baseline.md`, and `scripts/benchmark_p0.mjs`. No product runtime code was changed by the audit. The only executable audit addition is the benchmark script.

Environment: macOS 27.3.0 (Darwin), Apple M1 Max, 10 logical CPUs, 32 GiB RAM, Bun 1.3.14, Node v22.22.3. The working repo has no root `node_modules`; legacy tests/builds were run in an isolated `/tmp/ptcg-legacy-audit` copy.

## 3. Verified tests and benchmark

### Practice (current workspace, Bun 1.3.14)

Command:

```bash
bun test practice/check.test.mjs practice/chat.test.mjs practice/chs.test.mjs
```

Result (P0): **28 pass, 0 fail; 2,075 `expect()` calls; 1.396 s (final P0 run)**. Coverage: 81 setup pairings, private-view spot checks, replay/restore, 19 representative effect tests, and stub-based chat tests. Not covered: HTTP server integration, browser UI, real Codex CLI/model, full card effects, random fuzz, 10k games.

### Legacy (isolated copy only, not the working repo)

In `/tmp/ptcg-legacy-audit`, after `npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/ptcg-npm-cache3 --registry=https://registry.npmjs.org/` (1,894 packages; default attempts hit cache permissions and a Tencent mirror `E451`): **243/516/44/35** specs passed for `common`/`sets`/`simple-bot`/`server` respectively (838 total), 4 packages compiled and linted, `play` `ng build` succeeded. Angular tests: default `ChromeHeadless` was blocked by the sandbox; with the repo's `ChromeDocker` launcher **134 executed: 131 pass, 3 fail** (`MessageComponent`, `DeckEditComponent`, `SetNewPasswordComponent`, all missing `ActivatedRoute` providers). Those failures are not verified against the parent commit. Root `npm test` is an intentional failure placeholder. `node start.js` did not start because the `--ignore-scripts` install has no native `sqlite3` binding; the default MySQL config is also inconsistent with declared dependencies (TypeORM 0.3.22 requires `mysql2`). No legacy end-to-end server/DB test was run. Detailed commands/evidence are in `docs/audit/legacy.md`.

### P0 benchmark

Command (from repository root):

```bash
bun scripts/benchmark_p0.mjs
```

Saved result: `docs/audit/benchmark-p0.json`. Latest run on the audit host (wall-clock; small samples; single run; expect run-to-run variance):

| Metric | Latest run | Earlier run observed |
|---|---|---|
| Setup, 200 games (9 presets rotated) | 2.75 ms/game; 363 games/s | 3.34 ms/game; 300 games/s |
| View projection, 20k calls | 5.22 µs/call | 6.62 µs/call |
| Full-state clone via vendor `Simulator`, 100 samples | 0.119 ms/clone | 0.138 ms/clone |
| Full-state serialize/deserialize, 20 samples | 0.93 / 8.76 ms per call; 45.8 KB | 1.14 / 11.22 ms; 47.5 KB |
| Pass-only games, 20 games | 4.02 games/s; 376 actions/s; 96.3 history rows/game | 3.22 games/s; 301 actions/s; 96.3 rows/game |
| Replay of those games | 2.51 ms/step; 242 ms/game; 0 view mismatches | 3.00 ms/step; 289 ms/game; 0 mismatches |
| Retained memory after setup-200 + pass-20 | heap 73.7 MiB / RSS 480.9 MiB | heap 74.2 / RSS 515.7 MiB |

Interpretation: **throughput only, not play strength or rule correctness**. Pass-only games have ~96 action rows; actual decks/policies will differ. The observed 3.2–4.0 pass-only games/s is below the Master Plan's illustrative 20 games/s target; P1-06 must revisit it. The P0 benchmark retains 200 setup matches and 20 full games, so RSS is not a steady-state per-game memory figure; per-match heap growth after setup-200 was about 42 MiB (approximately 0.21 MiB per retained setup match) on this host. `StateSerializer` includes both players' private cards; it must never be sent to a player/LLM.

### Isolated API probe (practice server, port 12029, temporary local data)

Confirmed on port 12029: Host mismatch → 403; browser cross-site `Sec-Fetch-Site: cross-site` `/api/state` → 403; invalid `Origin` on `new` → 403; unauthenticated local `/api/state` → 200; seat-2 token view has no `deckLists` and opponent hand is a count; seat-2 token `/api/chat` → 403. **Confirmed defect:** static seat-2 token POST `/api/action` `["rewind",1]` and `["concede"]` both → 200. The static seat token is stored in `.local-<port>/seat`; the Codex MCP gets a short-lived token, but a local process that reads the file can use the static one.

A separate isolated probe (port 12101) confirmed the larger boundary issue: with **no `Authorization` header** and a locally supplied matching `Origin`, a local process could GET the player's state (hand, decklists), POST `new` and `answer`, and POST `/api/chat` (HTTP 202; this probe asynchronously launched the configured Codex CLI, output not read, completion/quota unknown). No-auth defaults to seat 1 by design; Host/Origin/Sec-Fetch checks are browser CSRF protection, not authentication. Also: GET `/api/review` after a finished game returns 200 for seat 2. This is **intentional** (README/`seat.mjs review` design, player-perspective, finished-only; no RNG/future/opponent hand), but it is also available tokenless and across historical archives. These are local trust-boundary findings (F-09), not remote-exploit evidence. Probe data dirs were cleaned; user's 12022/12023 state was not modified.

## 4. Capability snapshot (summary)

Full matrix and evidence are in `docs/AUDIT_REPORT.md` §4.

| Area | Status |
|---|---|
| Deterministic rules execution | Legacy: tested by 838 unit specs, old formats; Practice: tested on 28 cases/81 pairings/19 effects, modern 116 cards. Neither has a complete rule spec or full coverage. |
| Hidden-information isolation | Practice: UI projection and spot tests; no centralized observation boundary/information history. Legacy: **critical defects**. |
| Legal actions | Practice: parser + engine validation; no complete legal-action enumeration. Legacy: prompt ownership missing. |
| State copy/serialize/replay | Primitives exist in both; versioned environment API missing; replay determinism only sample-verified; RNG architecture weak. |
| Random self-play / 10k acceptance | **Missing.** |
| State encoding / baselines / evaluation | **Missing.** |
| Neural models / RL / training | **Missing.** |
| LLM tactical analysis | **Missing** as a grounded product; current practice chat/review is an opponent/reviewer, stubs only in tests. |
| Training dashboard | **Missing.** Owner requirement recorded; P1 design, P2/P3 implementation before training. |
| CI/reproducibility | **Missing/partial**; baseline files untracked; no root `test` that passes; legacy install needs explicit registry. |

## 5. Top risks

Detailed risk register: `docs/AUDIT_REPORT.md` §6. Summary:

1. **F-01 legacy server hidden-information/authorization exposure** (critical) — do not expose for fair play; fix or quarantine (P1-09).
2. **F-02 legacy `cardNames` decklist leak** (high) — follows from F-01; must be removed from all consumer paths.
3. **F-03 two divergent engines/no canonical decision** (high) — every P1 estimate depends on D1; do not merge during P0.
4. **F-04 baseline not reproducible from Git** (high) — commit or explicitly exclude untracked baseline files; P1-07.
5. **F-05 unverified first-turn/rules profile and narrow coverage** (high) — Supporter is blocked by a hardcoded gate; `Rules.firstTurnUseSupporter`/the Match override are dead code; `firstTurnDrawCard=true` by default and no first-turn rule is tested; no format/rotation/errata enforcement; freeze/verify scope.
6. **F-06 no environment-level observation/legal-action/information-history boundary** (high) — UI projection is not the trainer boundary.
7. **F-07 process-global RNG monkeypatch / unseeded legacy replay** (medium-high) — injected seeded RNG required.
8. **F-08 low single-process throughput / no stable benchmark** (medium) — P0 pass-only games ~3.2–4.0/s; deliberate target/optimization needed; benchmark must be repeated/stabilized.
9. **F-09 practice trust boundary** (high within local-agent model) — no-auth defaults to seat 1 (any local process can play/read player seat); static seat-2 token can `rewind`/`concede` despite chat/MCP allowlist; review access is intentional but tokenless/archive-wide; Codex CLI runs with `cwd` in the secret/archive directory, full env, permit on argv. Restrict and test HTTP.
10. **F-10 LLM not a verified tactical layer; unverified real CLI/model** (medium) — keep optional; no fake metrics; harden its process context and add controlled CLI tests; real CLI success and quota effects unknown.
11. **F-11 no training/evaluation or dashboard; owner request recorded** (scope risk) — P1 design, P2/P3 delivery gate.
12. **F-12 process/docs/licensing/provenance gaps** (medium) — plan path, AGENTS, vendor license chain, card-art rights; resolve before public distribution.

## 6. Owner request recorded: training visualization

Owner said (2026-12-25): if training starts, they want a visual training-results website showing how many training iterations, how much concurrency, and the results.

Status: **recorded as a pre-training requirement; not implemented** (training has not started). Requirement details are in `docs/P1_TASKS.md` P1-08:
- Show real run metrics only: total games/steps/iterations, completed vs in-flight games, configured and active workers/concurrency, actions/s or games/s, losses/entropy/value metrics, evaluation outcomes/win rates/Elo with confidence, failures/restarts, CPU/GPU/memory, run/model/checkpoint versions and run history.
- Distinguish training metrics from holdout evaluation; no synthetic/demo data presented as real results.
- P1: telemetry contract, wireframe and implementation task; P2/P3: live dashboard delivered before the first real training run.
- Current P0/P1 has no training to display; do not invent a dashboard now.

## 7. Planned next phase

1. Owner review of `docs/AUDIT_REPORT.md` and ADR-0001; resolve D1–D7.
2. P1-01 decisions/specs; P1-07 repo/CI hygiene; quarantine legacy server.
3. P1-02 observation/isolation; P1-03 RNG/replay/state versions; P1-04 environment/runner; P1-05 116-card/rule coverage; P1-06 10k games + performance; P1-08 metrics contract/dashboard design; P1-09 legacy/practice security; P1-10 independent QA.
4. Only after P1 exit: P2 state encoding/baseline AI, then P3 first competitive neural model with independent evaluation and dashboard.
5. Do not begin training or claim competitive ability until the P1 gate is passed.

## 8. Documents and reproduction

- Main audit: `docs/AUDIT_REPORT.md`
- Detailed evidence: `docs/audit/engine.md` (modern engine), `docs/audit/practice-platform.md` (platform/LLM), `docs/audit/legacy.md` (legacy)
- Benchmark result: `docs/audit/benchmark-p0.json`; run with `bun scripts/benchmark_p0.mjs`
- Architecture as-is: `docs/ARCHITECTURE.md`
- P1 tasks: `docs/P1_TASKS.md`
- ADR: `docs/adr/0001-p0-audit-baseline.md`
- Plan: `MASTER_PLAN.md` (root; canonical path pending D5)
- Detailed legacy test command/evidence: `docs/audit/legacy.md` (isolated copy `/tmp/ptcg-legacy-audit`; not the working repo).

Next update trigger: owner decision on ADR-0001/D1–D7, or any P1 change to the verified baseline above.
