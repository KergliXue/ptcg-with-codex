# P1 Task Breakdown (Proposed)

- Status: **proposed**, pending project-owner review of P0 audit.
- Basis: `docs/AUDIT_REPORT.md`, `docs/audit/*.md`, `MASTER_PLAN.md` (root copy) §7 and §19.
- Scope: make the simulator trustworthy before any trained model or large training run. P1 does **not** train a neural network, finalize a neural architecture, or claim competitive strength.
- Owners use the role letters from `MASTER_PLAN.md`: A = architect, B = game-engine engineer, C = algorithm researcher, D = ML engineer, E = LLM engineer, F = independent QA/reviewer, G = frontend engineer, PO = product owner.

## 0. Decision gate before P1 implementation

These decisions change the public engine boundary, supported card pool, or compute plan. They need an explicit PO decision and an ADR before P1 coding starts.

| ID | Decision | Evidence from P0 | Recommended default | Blocking |
|---|---|---|---|---|
| D1 | Which rules core is canonical? | Two divergent engines: modern `practice/vendor` (116 cards, passing focused tests) and legacy `packages/{common,sets}` (861 cards, 838 specs, no modern SV printings). Legacy server has critical information leaks. | Make `practice/vendor` the canonical modern rules core. Keep legacy packages as reference/archive; do not merge old card code. Revisit only if P1 discovers a blocking rule defect in the modern engine. | P1-01..P1-06 |
| D2 | First-version rules profile and card pool | 9 presets / 116 cards / 60-card decks. No formal rule version, no rotation/format enforcement. `Rules.firstTurnDrawCard=true`, `firstTurnUseSupporter=true` and `attackFirstTurn=false` are defaults; `firstTurnUseSupporter` and the `Match` override are dead code—Supporter is blocked by a hardcoded gate. Evolution is blocked on the first turn; a going-second-evolution helper is unused. No first-turn rule test. | Freeze the 116-card / 9-preset practice scope for P1. Write `RULE_SPEC.md` against the official current rulebook and confirm first-turn draw, Supporter, attack, evolution and setup rules. Do not expand the card pool in P1. | P1-01, P1-05 |
| D3 | Legacy server disposition | Unsanitized full state via join/status; `cardNames` decklist leak; non-member broadcasts; prompt ownership not enforced; default MD5 secret; weak reset tokens/open registration; replay access; live server start unverified (native sqlite binding + MySQL driver mismatch). Practice also has a local-process seat-1 trust gap and seat-2 rewind/concede bypass. | Quarantine legacy server from any fair-play, evaluation or public use. Either fix under P1-09 or mark it archival and never expose it. Do not use it as the training service. Treat the practice HTTP seat split as UX/CSRF protection, not authentication. | P1-02, P1-09 |
| D4 | Target compute | Current audit host: Apple M1 Max, 10 logical CPUs, 32 GiB RAM, no NVIDIA GPU reported. Master Plan assumes a later training GPU budget. | P1 is CPU-only and must fit this host. Record target training hardware separately before P3; do not assume a GPU exists. | P1-06, P3 |
| D5 | Documentation locations | `MASTER_PLAN.md` was supplied at repository root during P0, while the plan and startup instruction refer to `docs/MASTER_PLAN.md`. `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md`, ADRs and specs were absent at audit start. | Move or symlink the plan to the canonical `docs/MASTER_PLAN.md` with one source of truth. Accept this P0 audit's `docs/ARCHITECTURE.md` and `docs/PROJECT_STATUS.md`. | P1-01 |
| D6 | License and provenance | `practice/vendor/NOTICE` says the source came from twinleaf.gg and that the upstream license was not retrieved; `practice/README.md` cites Delthin/ptcg-yiqi. Card art/scans are third-party. | Independent provenance and license review before redistribution or public deployment. Keep third-party media out of Git where already excluded. | P1-01 |
| D7 | Training observability/dashboard | PO requested (2026-12-25) a visual training-results site showing training iteration/count, concurrency, and results. Master Plan §11.4 requires real training metrics; none exists today. | Record the requirement now. Deliver the metrics contract and dashboard design in P1; implement the live dashboard before the first real training run (P2/P3 gate). Never use demo numbers. | P1-08 |

## 1. P1 tasks

### P1-01 — Governance, specs and canonical-engine ADR
- **Priority:** blocking.
- **Owner:** A; reviewers F + PO.
- **Depends on:** D1, D2, D4, D5, D6.
- **Work:**
  - Resolve D1–D7 in `docs/adr/`; add ADR for the canonical rules core and format.
  - Put the single source of truth for the plan at the agreed path; update startup instructions/AGENTS so a fresh agent can find it.
  - Write `RULE_SPEC.md`, `STATE_SPEC.md`, `ACTION_SPEC.md`, `EVALUATION_SPEC.md` (initially only the parts needed by P1); version every protocol (`schema_version`).
  - Publish a reuse/refactor boundary: which legacy modules are reference-only, which modern modules are reused, and what must be new.
  - Account for maintainability: `practice/vendor` has no package/tsconfig; strict `tsc` would fail on type-only missing imports. Define how the chosen engine is type-checked/versioned before P1 code relies on it.
- **Acceptance:** PO-signed ADR; canonical files exist and agree with each other; no code path can confuse "legacy" with "canonical"; every P0 capability has a target owner and status.
- **Evidence to preserve:** P0 findings F-01..F-12 in `docs/AUDIT_REPORT.md`.

### P1-02 — Observation and information-isolation boundary
- **Priority:** blocker for any AI/LLM consumer.
- **Owner:** B; independent reviewer F.
- **Depends on:** P1-01.
- **Work:**
  - Define a versioned `FullGameState` (engine-only) and `Observation(player)` (consumers only) boundary. Observation must include own hand, public board/history, legally acquired private knowledge, and an explicit information-history/invalidation model (e.g. shuffle invalidates known deck order). Prizes and deck order remain hidden unless the rules expose them.
  - Add a projection layer for the chosen engine; do not rely on ad-hoc fields in a UI adapter.
  - Provide adversarial/oracle tests: two full states that differ only in hidden zones must produce identical observations; observations must never contain hidden cards/decklists/prize identities; log entries, prompt IDs, action IDs, debug fields and card-name arrays must not leak.
  - Fix legacy leaks if any legacy code remains reachable (or quarantine it, per D3): unsanitized `buildGameState`, `cardNames`, broadcast to non-participants, prompt ownership, log injection, replay authorization.
  - Define the practice trust boundary: `no Authorization` currently defaults to seat 1, and local processes can supply Origin; static seat-2 token can `rewind`/`concede` through `/api/action` despite the chat/MCP allowlist. Either authenticate the player seat or explicitly scope the application as trusted-local-only and remove the multi-seat enforcement claim.
  - Treat `/api/review` seat access as intentional post-game player-perspective sharing (README/`seat.mjs review`), but decide and document whether tokenless callers and all history archives should reach it; add tests.
  - Keep the Codex process out of the secret store: its `cwd` is currently `.local-<port>` (seat token, full table, reviews), it inherits the environment, and the permit is on argv. Pass only what it needs and minimal env.
- **Acceptance:** automated isolation suite passes (including the P0 static findings as regression tests); hidden-information invariance test passes; no raw `State`/`Card` object is serializable to a consumer; HTTP authorization tests cover browser, static seat token, ephemeral MCP token and tokenless/local clients; player-seat auth and seat-2 rewind/concede policy are explicit and tested.
- **Do not:** pass a full state to an LLM, a search world, or an exported replay by default.

### P1-03 — Deterministic RNG, state lifecycle and replay versioning
- **Priority:** high.
- **Owner:** B; reviewer F.
- **Depends on:** P1-01.
- **Work:**
  - Replace process-global `Math.random` monkeypatching with an injected, seeded RNG owned by the match/engine. Separate environment RNG (shuffles/coin flips) from search sampling RNG.
  - Audit every reachable random/time/UUID source and record whether it affects game state. Environment randomness must be reproducible from a seed or an explicit tape; non-gameplay IDs must not make state equality/replay unstable.
  - Define a versioned serialization and replay format (seed + action log or snapshot + diffs) with schema version and card-data version. Keep full-state replay separate from any public/player-view export.
  - Treat `Date.now`-based logs and `GameStatsTracker.__uniqueId` as state-determinism hazards; isolate or make deterministic. Test full-state equality, not only view equality, for replay.
  - Make the tape round-trip strict (all recorded rolls consumed; version/cards/rules hash); document that pending-prompt callbacks live outside `State`, so a snapshot/deserialize cannot resume an in-progress decision. `StateSerializer` also requires `setKnownCards` and `Match` does not use it; decide the restore mechanism explicitly.
  - Test: same seed/action sequence → identical observations, legal actions and terminal outcome; `clone` does not mutate the parent; serialize→deserialize round-trip; rejected actions roll back state and history; replay after save/restart; cross-seat view equality in existing tests.
  - Use the P0 baseline: replay is ~2.5–3.0 ms/step, full-state deserialize ~8.8 ms; decide snapshot vs replay deliberately and benchmark the chosen design.
- **Acceptance:** deterministic replay over fixed seeds and >= 1,000 generated games; no remaining gameplay dependence on global RNG; version mismatch fails closed with a clear error; rollback test passes.
- **Reference:** Master Plan §7.1–7.2, §7.5.

### P1-04 — Legal-action / environment interface and headless runner
- **Priority:** high.
- **Owner:** B (engine) + C (interface use); reviewer F.
- **Depends on:** P1-02, P1-03.
- **Work:**
  - Implement/expose an environment API in the spirit of Master Plan §7.2: reset, observe, legal_actions, step, clone, serialize, deserialize, is_terminal, outcome. Decisions must be atomic actions plus pending-decision responses, with stable IDs and a legal-action mask.
  - Make a headless runner that can drive both seats from policy objects (random/pass/rule policies) with no LLM, UI, database or network. Remove the hardcoded "Codex" setup heuristic (`quick=true` defaults to it: always first, title-regex starters) from the rules layer; make setup a policy choice or an explicit practice option.
  - Close validation gaps: `Match.view.playable` covers only playable hand cards; direct `Store` prompt validation is incomplete for several prompt types; `reorder-*` bypass the active-player guard. The environment layer must own complete validation.
  - Define error semantics: illegal action, out-of-turn action, stale question, truncated/episode-limit termination vs real draw/win. A truncation must never be recorded as a draw.
- **Acceptance:** for a set of test states (all 9 decks, setup/turn/attack/prompt states), `legal_actions` exactly matches what the engine accepts; invalid actions are rejected without mutation; the runner can complete games with a random policy and never calls the LLM; policy code receives only `Observation`.
- **Reference:** Master Plan §7.3.

### P1-05 — Rules and 116-card effect coverage
- **Priority:** high; can start from P0 findings but must wait for D1/D2 to freeze scope.
- **Owner:** B; independent QA F.
- **Depends on:** P1-01, P1-02.
- **Work:**
  - Write the rule specification for the frozen P1 scope: setup/mulligan, going first/second (draw, Supporter, attack, evolution), prizes, turn structure, energy/evolution/retreat, supporters/items/tools/stadiums, abilities, attacks, damage counters, weakness/resistance, special conditions, knockouts, simultaneous knockouts, deck-out, win conditions. Resolve the current first-turn draw/evolution uncertainty explicitly and remove dead rule flags or make them authoritative.
  - Make clear that `GameSettings.format=STANDARD` is currently a label: no rotation, ban list, errata or regulation-mark enforcement; presets pass only 60-card + `DeckAnalyser` checks.
  - Build a coverage matrix for all 116 cards: card implementation, effect test(s), known limitation/errata. Every supported card must have at least one positive effect test and one negative/boundary test. Complex interactions get scenario tests (e.g. bench damage vs damage counters, prize routes, energy acceleration, evolution, trainers). Today 28 tests include 19 representative check scenarios and no special-condition tests; 116 cards are not per-card covered.
  - Add invariant/property tests for zones, counts, prizes, legal actions; fuzz illegal/cancel/empty choices.
  - Record every known unsupported/stubbed/uncertain rule; do not claim full Standard legality.
- **Acceptance:** all 9 presets validate; coverage matrix has no "supported but untested" row; first-turn tests exist; P0 sample scenarios are retained as regression tests; report states exactly what is not covered.
- **Reference:** Master Plan §7.4.

### P1-06 — 10,000-game acceptance run and performance report
- **Priority:** high; end-of-P1 gate.
- **Owner:** B; independent QA F.
- **Depends on:** P1-04, P1-05.
- **Work:**
  - Run at least 10,000 random auto-games with fixed seed sets; record crashes, illegal states, deadlocks/truncations, game lengths, outcomes, timeouts; triage every failure. Exclude no failing seeds silently.
  - Add machine-readable benchmark output (the P0 benchmark script is the starting point). Measure: actions/s, full pass-only games/s, clone cost, serialize/deserialize cost, replay cost, RSS/heap, and a state-size proxy. Include host/runtime.
  - Compare against the P0 baseline; state whether throughput is adequate for P2/P3 and set a target with the PO. P0 baseline on this M1 Max was roughly 300–376 actions/s, 3.2–4.0 pass-only games/s and 2.5–3.0 ms/replay step; that is below the Master Plan's illustrative 20 games/s and needs a deliberate decision/optimization plan.
  - Do not call random-play health a rules-correctness proof. Use an explicit setup policy, not the default `quick` heuristic, for throughput/strength comparisons. Record pass-only vs random-policy vs effect-heavy-game numbers separately.
- **Acceptance:** a reproducible 10,000-game command and summary; zero unexplained failures (or a documented, owned exception list); performance report with method, variance and hardware; decision on optimization work.
- **Reference:** Master Plan §7.5, §11.4, §18.

### P1-07 — Build, CI and repository reproducibility
- **Priority:** blocking for reproducibility; low effort, high value.
- **Owner:** D; reviewer F.
- **Depends on:** none (can start immediately).
- **Work:**
  - Commit the currently untracked/modified practice work needed by the baseline (tests, CHS data/import script, card-art list) or explicitly document what is intentionally local. A fresh clone must reproduce the audited test/benchmark results.
  - Add a root test entry point for the canonical scope (`bun test` for practice and, if legacy remains, the tested legacy commands). Do not leave `npm test` as a guaranteed failure for the project's primary CI.
  - Resolve/record the 3 failing Angular Karma specs (`ActivatedRoute` provider errors), the unbuilt optional editor, the legacy `start.js`/sqlite + MySQL driver mismatch, and the vendor's missing type-check setup.
  - Pin the tool versions; document the legacy dependency-install issue observed in P0 (default mirror failed; explicit npm registry + `--ignore-scripts` worked in an isolated copy) and add a CI job that runs from a clean checkout.
  - Add the P0 benchmark as a non-gating smoke benchmark, then a stable hardware-tagged benchmark job.
  - Review and fix stale path references (`docs/MASTER_PLAN.md` vs root copy; `AGENTS.md` only covers the practice room).
- **Acceptance:** CI green from a fresh clone for canonical tests; P0 benchmark reproduces; no production dependency on untracked files; Node/Bun versions and lockfile policies documented.

### P1-08 — Training observability contract and dashboard design (PO request)
- **Priority:** design now; implementation before first real training run (P2/P3).
- **Owner:** D + G; PO acceptance.
- **Depends on:** P1-01 (and P1-04 for the runner event model).
- **Work:**
  - Define a real, append-only run telemetry contract: run/model ID, phase, start/end time, total games/steps, completed vs in-flight games, configured and active workers/concurrency, decisions/s, games/s, CPU/GPU/memory, losses/entropy/value error, evaluation games and outcomes, win-rate matrix/Elo with confidence intervals, failures/restarts, checkpoint/version. Only values produced by the runner/trainer are recorded.
  - Specify run history and comparison (multiple seeds, training vs evaluation curves, model promotions); distinguish training metrics from holdout evaluation; never show demo data as if real.
  - Design the dashboard pages for the PO: live status (iterations, active concurrency, throughput, ETA), trends, evaluation results, failure list, run metadata. P0/P1 has no training to display; do not fabricate a chart.
  - Deliverable in P1: contract + wireframe + implementation task for P2/P3. Full training-site implementation is not part of P1 unless the PO explicitly expands scope.
- **Acceptance:** schema reviewed; every displayed field has a source and update frequency; dashboard acceptance criteria ready for the pre-training gate; PO sees training count, concurrency and results "from the first real run".

### P1-09 — Legacy server disposition and practice LLM adapter hardening
- **Priority:** high if legacy/practice chat remains reachable.
- **Owner:** B (legacy fixes) + E (practice adapter); QA F.
- **Depends on:** D1, D3.
- **Work:**
  - If legacy server is kept: sanitize `buildGameState` and all join/status paths; stop serializing hidden card names; enforce game membership; enforce prompt ownership; stop broadcasting every game to every client; fix replay authorization; remove default MD5 secret/CORS wildcard; fix reset tokens/password hashing/open registration; validate client game settings; fix the DB dependency/startup path; add integration/security tests. This list follows L-01..L-14 in `docs/audit/legacy.md`. If not kept: mark it archival/unsupported and ensure it is not exposed for evaluation or public use.
  - Practice adapter: enforce the seat-2 role at the HTTP layer (no `rewind`/`concede`; review is an intentional post-game sharing rule to document, not a hidden-info leak); decide player-seat authentication vs explicit trusted-local-only scope; remove secret files from the LLM's `cwd`; minimize env; avoid argv secrets; test HTTP auth; keep the ephemeral MCP token; ensure prompt-injection attempts cannot reach shell/files/network tools; document that the LLM opponent/review is not a verified tactical-analysis layer.
  - The legacy server was never started end-to-end in P0; native `sqlite3` was not built under `--ignore-scripts`, and the default MySQL config needs `mysql2`. A fix acceptance must include a real startup test, not only static claims.
  - Keep LLM integration optional; an engine test must pass with the Codex CLI absent.
- **Acceptance:** an adversarial API test suite; no cross-seat or hidden-info exposure; LLM failure does not block engine/training; real Codex CLI behavior is separately smoke-tested (P0 only used stubs).

### P1-10 — Independent QA gate and known-limitations register
- **Priority:** end-of-P1 gate.
- **Owner:** F (independent of B); PO acceptance.
- **Depends on:** P1-01..P1-09.
- **Work:** review code/tests, rerun the acceptance commands independently, verify the claim matrix, inspect the hidden-information and random-control tests for false confidence, and publish a known-limitations register. No "all rules correct" claim without scope.
- **Acceptance:** signed P1 review; P0 risk register updated with closed/open items; P2 entry conditions met.

## 2. P1 exit mapping (Master Plan §7.5)

| P1 exit condition | Task(s) | P0 state |
|---|---|---|
| Same version, seed, action sequence is replayable | P1-03, P1-06 | Partial: practice RNG tape works on tested paths; global monkeypatch; legacy replay unseeded/untested here |
| `clone` does not pollute the original | P1-03 | Partial: vendor Simulator clone measured (~0.12 ms); no public Match clone API; hidden-isolation untested |
| Illegal actions rejected; legal actions executable | P1-04, P1-05 | Partial: practice parser/engine validation and 28 tests; legacy prompt ownership bug |
| >= 10,000 random auto-games without unexplained crash/deadlock/illegal state | P1-06 | Missing: only 81 setup/pass pairings + 19 targeted effect tests; no random fuzz |
| Hidden-information invariance tests | P1-02 | Practice spot checks only; legacy critical leaks |
| Throughput, latency, memory report | P1-06 | P0 lower-bound benchmark exists; no stable benchmark/CI |
| Known-limitations list | P1-05, P1-10 | Scattered TODOs; no register |

## 3. Suggested sequencing

1. **Day 0–2:** PO decisions D1–D7; commit current work; P1-01 ADR/specs; repair test entry points (P1-07). Quarantine legacy server immediately.
2. **Week 1:** P1-02 observation boundary and information-isolation tests; P1-03 RNG/replay; P1-09 practice-adapter fixes.
3. **Week 2:** P1-04 environment/runner; P1-05 rule/card coverage; P1-08 metrics contract; start P1-06 benchmark/fuzz.
4. **Week 3:** P1-06 10,000-game gate; P1-10 independent QA; update `PROJECT_STATUS.md` and the P0 risk register.
5. **Only after P1 exit:** P2 state encoding/baseline AI; training dashboard implementation before P3 training.

## 4. Explicitly out of P1

- Final neural-network architecture, PPO/ISMCTS training runs, hyperparameter search, or claims of competitive strength.
- Expanding beyond the frozen 116-card/9-preset scope; full Standard rotation enforcement.
- A production LLM tactical-analysis layer (P6); P1 only hardens the existing practice adapter and records its boundaries.
- Public internet deployment of the practice/legacy servers.
