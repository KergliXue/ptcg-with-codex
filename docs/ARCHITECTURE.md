# Architecture — As-Is Baseline (P0)

- Last verified: 2026-12-25, working tree at `ed70157b` plus local changes listed in `docs/AUDIT_REPORT.md` §2.
- Purpose: describe **what exists today** and mark the reuse/refactor boundary for P1. This is not the target architecture. The target direction is in `MASTER_PLAN.md` (currently at the repository root; pending D5 in `docs/P1_TASKS.md`).
- Evidence: `docs/audit/engine.md`, `docs/audit/practice-platform.md`, `docs/audit/legacy.md`; code references are included inline.
- Legend: **Verified** = executed in P0; **Static** = read from code; **Missing** = not found; **Unknown** = not established.

## 1. Executive view

The repository contains **two independent implementations** of the Pokémon TCG rules. They share the workspace manifest and some third-party lineage, but no runtime API, state model, card definition, server, or test suite is unified.

```mermaid
flowchart LR
  subgraph Legacy["Legacy RyuuPlay stack (@ptcg/*)"]
    Play["packages/play<br/>Angular UI"] --> Common["packages/common<br/>state, store, reducers, prompts,<br/>StateSerializer, Replay"]
    Play --> Server["packages/server<br/>Express + Socket.IO + TypeORM/MySQL"]
    Server --> Common
    Server --> SimpleBot["packages/simple-bot<br/>legacy heuristic bot"]
    Server --> Sets["packages/sets<br/>861 card classes<br/>old formats"]
    Common --> Sets
    SimpleBot --> Common
    Cordova["packages/cordova"] --> Play
  end

  subgraph Practice["Standalone practice room (Bun)"]
    Public["practice/public<br/>custom browser UI"] --> PServer["practice/server.mjs<br/>Bun HTTP + local JSON"]
    PServer --> Match["practice/match.mjs<br/>Match, projection, history,<br/>replay, RNG tape"]
    Match --> Vendor["practice/vendor<br/>modern engine fork<br/>Store, effects, prompts,<br/>StateSerializer, Replay, Simulator"]
    PServer --> Library["practice/library.ts + registry.ts + cards-chs.json<br/>116 cards / 9 presets"]
    PServer --> Chat["practice/chat.mjs<br/>Codex CLI + ephemeral MCP token"]
    Chat --> MCP["practice/chat-seat-mcp.mjs"]
    MCP --> PServer
    Seat["practice/seat.mjs / chat-seat-mcp.mjs"] --> PServer
  end
```

Consequences:

- Features and fixes do not propagate between the two stacks. Legacy has more cards and infrastructure; practice has modern cards and is the only currently runnable practice path.
- There is no shared environment, observation, legal-action, serialization, model, or evaluation interface.
- Neither stack is the target layout from Master Plan §5 (`configs/`, `src/ptcg_ai/{env,rules,features,search,models,training,evaluation,agents,opponents,live,llm}/`, `services/`, `web/`). No `src/ptcg_ai`, Python training code, neural model, or training pipeline exists.

## 2. Legacy stack (`@ptcg/*`)

Workspace packages (root `package.json` workspaces): `packages/common`, `packages/sets`, `packages/server`, `packages/simple-bot`, `packages/play`, `packages/cordova`.

| Package | Source footprint | Responsibility | Tests in P0 |
|---|---|---|---|
| `common` | 134 files, ~9.7k TS LOC | Core game state, store/reducers/effects, prompts, card base classes, `StateSerializer`, `Replay`, `Simulator`, bot interfaces | 28 spec files / 243 specs; **pass** in isolated copy |
| `sets` | 919 files, ~74.4k TS LOC; 861 registered card classes (runtime count; static exported card-class count 862) | Old-format card implementations: 3 formats (`Standard` 274 cards, `EX Sets` 325, `Base Sets` 262) | 120 spec files / 516 specs; **pass** in isolated copy |
| `server` | 73 files, ~5.8k TS LOC | Express + Socket.IO game service; auth; TypeORM/MySQL storage for users/decks/matches/replays | 7 spec files / 35 specs; **pass** in isolated copy |
| `simple-bot` | 52 files, ~3.9k TS LOC | Rule/heuristic bot for legacy | 7 spec files / 44 specs; **pass** in isolated copy |
| `play` | 671 files, ~16.9k TS LOC | Angular browser client and replay viewer | 105 spec files / 134 Karma specs executed with the repo's `ChromeDocker`: **131 pass, 3 fail** (missing `ActivatedRoute` providers); default `ChromeHeadless` blocked by sandbox; `ng build` succeeded |
| `cordova` | wrapper | Mobile packaging | Not built/tested |

The legacy server **is not database-free**. It is configured for MySQL through TypeORM (`packages/server/src/config.ts: storage.type = 'mysql'`); storage models cover users, decks, matches, replays, avatars, messages, conversations. `init.js` switches local runs to SQLite. The default MySQL setting is inconsistent with the declared dependencies (TypeORM 0.3.22 needs `mysql2`, which is not declared/locked). P0 installed dependencies with `--ignore-scripts`, so the native `sqlite3` binding was not built and `node start.js` failed before listening; the live service and DB paths were not exercised end-to-end. Server unit tests passed.

Evidence for test/build commands and isolation: `docs/audit/legacy.md`. The working repository has no `node_modules`, so these runs were performed in `/tmp/ptcg-legacy-audit` with `npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/ptcg-npm-cache3 --registry=https://registry.npmjs.org/` (1,894 packages; default attempts hit cache permissions and a Tencent mirror `E451`). Four legacy packages compile and lint; `ng build` succeeds. Root `npm test` is an intentional failure placeholder.

### Legacy runtime and data flow (static)

- `packages/play` talks to `packages/server` via REST and Socket.IO.
- `packages/server` creates a `Game` over `common`'s `State`/`Store`, dispatches actions through socket handlers, and persists replay/match data through TypeORM.
- `Game.onStateChange` calls `core.emit` for **all** connected core clients; `SocketClient.onStateChange` fans out to both core and game sockets. Sanitization is attempted in game-socket code, not in the game core.
- `CoreSocket.buildGameState` serializes the raw full state without the sanitizer and is used by game join/status paths.
- `State.cardNames` holds the union of both players' deck card names; `StateSerializer` needs it, and it is not removed by `state-sanitizer.ts`.
- Bot flow: `BotGameHandler`/`BotClient` receive the full `State` and call `ai.decodeNextAction(state)`; `SimpleBot` is a heuristic, not a learned policy, and has full-information access.

### Legacy information-isolation findings

These are **blocking** for any fair-play or evaluation use of the legacy server (details and line references in `docs/audit/legacy.md`):

1. `buildGameState` sends unsanitized state to any authenticated caller of join/status paths.
2. `state.cardNames` leaks the union of both decklists; subtracting one's own known deck reveals the opponent's deck.
3. Every connected client receives state/game updates for every live game; membership is not enforced.
4. Game join has no membership check; prompt resolution has no `prompt.playerId` ownership check; action dispatch/log paths also lack checks.
5. Replay endpoint returns arbitrary matches' full-state `replayData` to any authenticated user; `/replays/save` also copies arbitrary matches. Verify the intended public-replay policy; if replays are not public, this is a leak.
6. Authentication is MD5-based with a hardcoded default secret (`!secret!`), no revocation; password-reset tokens have only 10,001 preimages and the redeem endpoint is unthrottled; registration is open and the default bot password is `bot`; CORS is `*`. This is not a secure deployment baseline.
7. Medium findings include cross-game log injection, email disclosure, disconnect-abort awarding results, client-supplied game settings that can disable recording/rules, startup scan downloads before listening, and a legacy state sanitizer that hides `isSecret` card prompts even from the prompt owner. Full evidence: `docs/audit/legacy.md` §6.2 (L-01..L-14).

The legacy engine itself (rules, serializers, replay, test suites) is a valuable reference, but the legacy service is not a safe foundation without P1-09 fixes. Engine rules still depend on unseeded `Math.random`; bot state access is full-info; there is no action-stream/seed replay, although full-state diff replay and the serializer exist.

## 3. Practice stack (standalone)

| Module | Role | Verified facts |
|---|---|---|
| `practice/server.mjs` | Bun HTTP server on `127.0.0.1`; local persistence under `practice/.local-<port>/` (0700/0600, atomic table writes); routes for state/action/checkpoints/review/chat/library/editor/art | Host, Origin and Sec-Fetch-Site checks hold for browser CSRF, but **no `Authorization` defaults to seat 1** and a local process can supply the matching Origin (verified: read player view, `new`/`answer`, `/api/chat`). Static seat-2 token can call `rewind` and `concede` through `/api/action`; `/api/chat` with seat-2 token returns 403. `/api/review` seat access after finish is intentional (README/seat CLI), but is also readable tokenless and spans archives |
| `practice/match.mjs` | Match lifecycle, action parsing/validation, view projection, history, RNG tape, replay/restore, persistence serialization | 436 lines; `view()` projects private state and passes hidden-info spot checks; `reduce()` temporarily replaces global `Math.random`; `restore()` replays history; hardcoded, deck-specific setup heuristic used when the opponent is the built-in "Codex" and `quick=true` (default). `firstTurnUseSupporter=false` is a no-op/dead field; actual gates are hardcoded in the engine |
| `practice/vendor` | Modern engine fork (277 files): `game` (~130 files, 25.3k LOC), `sets` (126 files, 10.8k LOC), `simple-bot` (12 files, 651 LOC), plus utils/tests | 116 selected cards / 9 presets; Store/effects/prompts, `StateSerializer`, `Replay`, `Simulator`, `BotArbiter`; `Simulator` deep-clones via `deepClone(state, [Card])`; no server-level sanitizer in this fork. `simple-bot` has only scores/tactics, no runnable bot; there is no `GameEngine` API. Contains no package/tsconfig; Bun executes it, strict `tsc` would fail on type-only missing imports |
| `practice/core.ts`, `registry.ts`, `presets.mjs`, `library.ts` | Card imports, registration, preset decks, deck validation | 9 presets, all 60 cards; 116 card versions; `DeckAnalyser` enforces 60 cards, basics, 4-copy, ACE SPEC/Radiant/Star/Prism/Unown/Arceus rules; no rotation/format legality check |
| `practice/chat.mjs` | Codex CLI opponent and postgame review | `--sandbox read-only`, shell/multi_agent/memories/web_search disabled, `--ephemeral`, per-call allowlist/turn scope, 64-action/2-stall/150 s caps, failures pause rather than forcing pass; default model `gpt-6.3-astra` (override via env); P0 tests use stubs only. `cwd` is `.local-<port>` (contains seat token/table/reviews), env is inherited, permit is on CLI argv, timeout is SIGTERM-only |
| `practice/seat.mjs`, `practice/chat-seat-mcp.mjs` | CLI/MCP bridge for the opponent seat | MCP exposes `state` and `move`; uses the static persisted seat-2 token when started that way; `chat.seat()` enforces a command allowlist; the generic `/api/action` endpoint does not |
| `practice/public` | Custom browser practice UI; review export | Present; not browser-tested in P0. Optional Angular editor assets are not built (`editorAvailable:false`) |
| `practice/review.mjs` | Replays player history and exports a review from the player's view | Used by server review path; review is gated on a finished game at the HTTP layer |
| `practice/check.test.mjs`, `chat.test.mjs`, `chs.test.mjs` | 28 tests, 2075 `expect()` calls | **Pass** in P0 via Bun 1.3.14. `chat.test.mjs` and `chs.test.mjs` are untracked; `cards-chs.json` and `import-nodecg.mjs` are also untracked |
| `practice/vendor/game/serializer/card-list.serializer.ts` | Serializer card-list handling | Comments acknowledge that global `cardNames` can expose hidden deck/prize information after sanitization; the risk is known but not closed |

The practice stack is the only runnable modern practice path. It still lacks: a versioned environment/`legal_actions` API, a centralized `Observation` boundary independent of the UI, an information-history model, a general policy/bot, an evaluation harness, an explicit rules/format specification, and integration tests for HTTP/browser/real-CLI paths. It imports no `@ptcg/*` code; the optional Angular editor is the only cross-stack link and is unbuilt.

### Practice runtime flow

1. Browser/CLI creates a `Match` via `/api/action` → `Match` constructs the vendor `Store`/`State` and settles setup.
2. On each action, `Match` validates against the current prompt/player state, records the action, swaps `Math.random` for a crypto-derived tape generator (not a seed), dispatches through the vendor engine, records coin/shuffle outcomes, then restores the original RNG.
3. `view(seat)` projects the full state into UI-safe data: opponent hand is a count; decks/prizes/hidden slots are omitted; seat 1 receives its own deck lists for display; `question()` exposes only that seat's prompt and permitted choices.
4. History rows let `restore()` replay the action/roll sequence after restart or rewind. The tape covers `Math.random`; `Date.now` in logs/stats is not taped, so full-state serialization differs across delayed replays even when player views match. Restoring a pending prompt from a snapshot is not possible because callbacks live in the Store, not State.
5. The Codex adapter reads only `getPrivate()`/`getPublic()` and acts through the MCP `move` call into the scoped `chat.seat()` path. This is a **seat-bounded LLM opponent**, not an independent tactical-analysis service, and it is optional to engine operation.
6. Persistence: current table and rewind backups in `table`/`rewind-*.json`; finished-game reviews in `review-<timestamp>.json`; both written under `.local-<port>/`. Writes are atomic; archives are unbounded. Startup parsing of a corrupted table is unguarded; disk/rev consistency and retention are not covered by tests.

## 4. Cross-cutting capabilities vs. Master Plan

| Capability | Legacy | Practice | Notes |
|---|---|---|---|
| Deterministic rule execution | Verified by 838 unit specs/builds (not end-to-end game service) | Verified for 28 focused tests + 81 pairings + 20 pass-only games | Rule version/format specification absent |
| Full game state | Present in `common` | Present in vendor/`Match.s` | Two incompatible state models |
| `Observation(player)` | Not an engine boundary; sanitizer is partial and bypassed | `Match.view` projection; no engine-level interface | Master Plan requires engine-level hidden-info boundary |
| Information history / invalidation | Not found | Not found (log only) | Needed for imperfect-information search/RL |
| Legal-action interface | Prompt-based; play actions validated; prompt ownership missing | Prompt/parser-based; play actions validated; `view` includes playable cards but no complete action mask | Master Plan requires atomic action-list API |
| Clone | `Simulator` deep-clone; used by legacy bot | Vendor `Simulator` clone exists; `Match` exposes no clone; measured ~0.12 ms | Not exposed as a versioned environment method |
| Serialize/deserialize | `StateSerializer` + `Replay`; no schema version | Vendor serializer exists; `Match` stores replay history; 45.8 KB full state, ~0.93 ms serialize / ~8.8 ms deserialize | Must separate full-state from public export; version it |
| RNG | Scattered `Math.random`; unseeded; replay format records state/diffs | `Math.random` monkeypatch + recorded tape; view replay verified, including Iono random shuffles | No seed; global monkeypatch is process-wide; `Date.now` in logs/stats; full state not deterministic; tape roll count check is one-sided |
| Random self-play acceptance | SimpleBot exists; no 10k run found | No policy runner; no fuzz | P1-06 |
| State encoding / baselines | No ML features | No ML features | P2 |
| Neural models / training | None | None | P3+ |
| Evaluation harness | None found | None found | P1/P2 |
| LLM tactical analysis | None | Seat-2 Codex chat + postgame LLM review; no tool-backed independent analysis API; real CLI/model unverified | P6; do not treat as verified analysis |
| Training dashboard | None | None | PO requirement recorded in P1-08/P2/P3 |
| Security boundary | Critical leaks; default dev secret/CORS; open registration; weak reset tokens | Browser CSRF checks hold, but local-process seat-1 auth is absent; seat-2 token can rewind/concede; LLM cwd holds secret files | P1-02/P1-09 |
| Tests/build | 838 Node specs pass; 131/134 Karma specs pass (3 fail); 4 packages compile/lint; `ng build` pass; DB runtime not started | 28 tests pass; no HTTP/UI/real-CLI tests; vendor has no type-check setup | CI missing; many baseline files untracked |

## 5. Reuse / refactor boundary (recommendation, pending D1)

- **Reuse as canonical rules core (recommended default):** the modern `practice/vendor` engine and its card implementations for the frozen 116-card/9-preset scope. It is the only stack with those cards and a runnable modern practice suite. Wrap it behind a new versioned environment/observation/action layer; do not let the LLM adapter or UI define its API.
- **Keep as reference, not as the competitive service:** legacy `packages/{common,sets,simple-bot,server}`. Its engine/test suite/Serializers/Simulator are useful references for behavior and validation, but the 861 cards are old-format and the server's information-isolation failures are critical. Port specific patterns only after review; do not merge legacy card code into the modern engine.
- **Port/adapt deliberately:** legacy Replay and `Simulator` design ideas, legacy rule tests where the mechanic is shared, and the test/build discipline. Do not port `SimpleBot`'s full-state assumption; any ported policy must consume `Observation`.
- **Build new:** Python-side environment/state encoding, legal action protocol usage, runners, evaluation harness, training/telemetry/dashboard, canonical documentation and CI.
- **Do not use as-is:** any network service that sends full state to consumers; practice's static seat-2 token scope; `Match`'s hardcoded Codex setup heuristic as game rules.

## 6. Unknowns / not yet audited

- GPU/training environment: audit host is M1 Max (10 logical CPUs, 32 GiB RAM); no NVIDIA GPU evidence. CUDA/PyTorch availability not established.
- Real Codex CLI/model success, latency and sandbox enforcement (only stubs plus a non-validated launch side effect); default model `gpt-6.3-astra` was not verified. Installed CLI identities were observed but not exercised.
- Browser UI end-to-end behavior; the classic editor asset build is absent.
- Legacy live server + SQLite/MySQL integration, auth flow, replay privacy intent, socket exploitation, and end-to-end bot games; native `sqlite3` was not built under `--ignore-scripts` (install-dependent), and the default MySQL config has a static dependency mismatch (`mysql2` missing).
- Full card/effect correctness for all 861 legacy cards and all 116 practice cards beyond the tested paths; official rule/errata compliance and first-turn evolution.
- License/provenance chain for vendored engine and card media.
- Exact long-run memory/throughput and behavior of the chosen engine under search/self-play; only lower-bound P0 measurements exist; no legacy performance benchmark.
