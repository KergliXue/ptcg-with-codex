# Legacy RyuuPlay Stack Audit

- **Audit date**: 2026-12-25 (Asia/Shanghai)
- **Repository**: `/Users/kerglixue/Documents/Code/ptcg-with-codex`
- **Baseline**: branch `main`, HEAD `ed70157b8791671e29f2737cd1f0d428b10e3109` (2026-12-24 23:30:11 +0800, `12-24-windows上gpt改了改`); parent `f780f50e` added the practice room.
- **Scope**: `packages/common`, `packages/sets`, `packages/server`, `packages/simple-bot`, `packages/play`, `packages/cordova`, root `package.json` / `init.js` / `start.js` / tsconfigs / lockfile / deployment files; `practice/` and `practice/vendor` only where needed to compare lineage and overlap.
- **This auditor wrote only this file**: `docs/audit/legacy.md`. No product code, config, or lockfile was changed. All installs/builds/tests ran in an isolated copy at `/tmp/ptcg-legacy-audit`; the real checklist copy had no `node_modules` or `dist` before or after. Other team artifacts (`docs/audit/benchmark-p0.json`, `scripts/benchmark_p0.mjs`, root `MASTER_PLAN.md`) were created by teammates, not by this audit.
- **Evidence labels**:
  - **[V]** verified by executing a command or test in the isolated copy / reading a generated artifact.
  - **[S]** static code/config read at HEAD; not concurrently executed end-to-end.
  - **[U]** unknown / not verified; needs an integration environment or experiment.
- **Required documents**: at audit start `docs/` did not exist. `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, and `docs/PROJECT_STATUS.md` named by `README`/the brief are **missing**. A root `MASTER_PLAN.md` (untracked, created during this audit) was supplied by the Lead; it is a planning input, not baseline repository evidence. `docs/` now contains team-written `docs/audit/benchmark-p0.json` and an empty `docs/adr/`.
- **P0 status vocabulary** (per `MASTER_PLAN.md` §6): `verified`, `missing`, `unknown`; reuse/refactor boundary is in §3.7.

---

## 0. Executive Summary

The legacy stack is a functional RyuuPlay-era card-game web server + Angular client + greedy heuristic bot, with 861 runtime-registered cards from 15 old sets. It has **no LLM/neural coupling** and **no training or evaluation harness**. Its engine, serializer, and bot unit tests are green, but its information boundary, server authorization, authentication, replay access, and database deployment have serious gaps.

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| L-01 | **Critical** | Any authenticated socket client can fetch the **complete unsanitized state** (both hands/decks/prizes, live prompt IDs) for any game via `game:join` / `game:getStatus`; game IDs are broadcast to everyone. | `core-socket.ts:136-148`; `game-socket.ts:74-83,96-103`; `core.ts:50-73`; `core-socket.ts:42-60` |
| L-02 | **Critical** | Even sanitized state leaks `state.cardNames`: every state payload contains the union of both decklists, allowing the opponent's 60 to be reconstructed by subtracting one's own. | `state-sanitizer.ts:22-38`; `state-serializer.ts:69,161-175`; `state.ts:16`; `setup-reducer.ts:201,246`; vendor warning `practice/vendor/game/serializer/card-list.serializer.ts:36-38` |
| L-03 | **High** | Every connected user receives `game[id]:stateChange` for every live game and `core:gameInfo` for every game; no game-membership check. Also a fan-out/serialization cost. | `game.ts:48`; `core.ts:126-128`; `game-socket.ts:61-71`; `core-socket.ts:54-60` |
| L-04 | **High** | Prompt resolution is not tied to the prompt owner: any client that knows a prompt ID can resolve another player's prompt; `ResolvePromptAction` carries no player ID. | `game-socket.ts:149-173`; `store.ts:141-146` |
| L-05 | **High/Critical on default config** | Authentication token is `MD5(!secret! + userId + expire)` with a published default secret (`config.ts:9`; root `init.js` never overrides it) and no revocation; an unconfigured server has a publicly known signing key, so tokens can be forged. WS tokens travel in the handshake query string. | `config.ts:6-10`; `auth-token.ts:8-29`; `auth-middleware.ts:10`; `init.js` (never overrides `secret`) |
| L-06 | **High** | Password reset token is `MD5(secret + Math.round(10000*Math.random()))`, only 10,001 preimages, stored in memory, and the redeem endpoint has no rate limit; new password may be 3 chars. Registration is open and bot password is `bot` by default. | `reset-password.ts:67-130`; `config.ts:6-7`; `init.js:16`; `login.ts:16-69` |
| L-07 | **High** | Any authenticated user can fetch any match's **full replay history** via `/v1/replays/match/:id` (saved state diffs contain both hands/decks), and can copy any match into their own replay via `/v1/replays/save`; only `/v1/replays/get/:id` checks ownership. | `replays.ts:73-87,89-104,106-161`; `match-recorder.ts:22-33,63`; `replay.ts:64-85,98-145` |
| L-08 | **Medium** | `game:action:appendLog` has no game-membership check and no `return` after the length error, so any authenticated user can inject text into any game's logs. | `game-socket.ts:196-203`; `store.ts:72-75` |
| L-09 | **Medium** | Email addresses of users are exposed to all authenticated users and broadcast over sockets (`core:join`, `core:getInfo`, `core:usersInfo`) and via profile/match-history HTTP endpoints. | `core-socket.ts:31-35,73-93,103-118`; `controller.ts:26-42`; `profile.ts:29-84` |
| L-10 | **Medium** | Server has no game-state persistence or reconnection; a player disconnect triggers `AbortGameAction`, which can award a win/draw based on prizes, and only finished matches with a winner are recorded. Ranked results can be affected by disconnect; no resume. | `core.ts:39-48,105-124`; `game.ts:94-105`; `abort-game-reducer.ts:11-70`; `match-recorder.ts:31-39` |
| L-11 | **Medium** | **Static config defect (MySQL runtime not exercised):** default `config.storage.type='mysql'` is incompatible with the declared dependency set — `mysql` is installed but TypeORM 0.3.22's MySQL driver requires `mysql2`, which is neither declared nor in the lockfile. `init.js` switches to SQLite; SQLite startup was blocked in this audit only by our skipped install scripts. | `config.ts:23-30`; `packages/server/package.json`; installed `typeorm/driver/mysql/MysqlDriver.js:937-940`; lockfile has no `mysql2` |
| L-12 | **Medium** | Server startup depends on DB and external scan downloads before listening; missing scans are downloaded sequentially from `https://ptcg.ryuu.eu/scans`; failure exits; URL/path strings embed card names/sets without encoding. | `start.js:21-45`; `scans-downloader.ts:12-48`; `init.js:19-20` |
| L-13 | **Medium** | Unvalidated client `gameSettings` (including `rules`, `recordingEnabled`, `timeLimit`) are passed straight into `Game`; disabling recording bypasses match/ranking records; custom rules/time limits can be chosen by the game creator. | `core-socket.ts:96-100`; `game.ts:26-31,42-44`; `game-settings.ts:3-11` |
| L-14 | **Low/Info** | Missing docs; `README` claims ~1000 cards (runtime 861); `packages/server` `start` script points to a missing file; README workspace build examples say `package/common` instead of `packages/common`; no CI config; 3 failing client unit tests; only 120 of 861 cards have card-specific specs. | `README.md:74-85,183,205-237`; `packages/server/package.json`; test run below |

**Environment/install-dependent vs verified product defects.** Two observed failures must not be read as legacy product defects:
- The `node start.js` bootstrap failure was caused by this audit installing with `--ignore-scripts`, which skipped building the native `sqlite3` binding. That is an **environment/install choice**; SQLite startup with a normally built binding was not verified (so server runtime remains **[U]**). Separately, the checked-in default MySQL config vs. missing `mysql2` dependency is a **static config defect** (L-11), not a runtime-observed one.
- The `ChromeHeadless` launch failure is a **sandbox environment limitation** (no Karma assertions ran). By contrast, the **3 Karma DI failures** observed under the repo's `ChromeDocker` launcher are **verified test-suite defects at HEAD**.
- All L-01–L-13 server/security findings are **static code reads**; no server process or socket exploit was run.

**Headline architectural conclusion**: the legacy server cannot be reused as-is for a self-play/RL engine or a competitive service. The card/effect engine and store patterns are reusable; the information boundary, socket authorization, RNG determinism, authentication, replay access, persistence, and bot state isolation need redesign or replacement. The practice vendor fork is closer to modern card mechanics but is also not a hostable training engine today.

---

## 1. P0 Exit-Criteria Mapping (`MASTER_PLAN.md` §6)

| P0 checklist item | Legacy status | Evidence / note |
|---|---|---|
| Inventory cards, rule coverage, state, actions, RNG | **Verified (inventory) / Missing (RNG seed control)** | Runtime: 861 cards, 15 sets, 861 unique `fullName`, 639 Pokémon / 181 Trainer / 41 Energy; state/actions/prompts are large TypeScript modules. RNG uses unseeded `Math.random()` in `Arbiter` (`packages/server/src/game/core/arbiter.ts:28,46`) and `BotArbiter` (`packages/common/src/game/bot-arbiter.ts:76,101`). No RNG injection/seed API was found. |
| State copy, serialization, restore, deterministic replay | **Partial / Unknown** | State clone + serializer + replay state-diff format exist and serializer specs pass. No deterministic action-stream re-simulation: stored replays are state snapshots/diffs, not seeds/actions. No `replay*.spec`; server specs do not cover recorders. See §5, §9. |
| Complete state vs player observation vs LLM input isolation | **Missing (Critical)** | L-01/L-02/L-03/L-04. No LLM input exists in legacy. |
| Run without LLM, UI, network | **Engine: verified; Server: missing** | Unit tests for common/sets/simple-bot/server run offline once dependencies are installed. Engine/bot tests require no server/UI/network. Full server startup requires a DB and performs outbound scan download before `app.start()` (`start.js:29-35`); no network = startup fails unless all scans already exist. |
| Per-second actions, full games, copy cost, memory | **Unknown (not measured)** | No legacy benchmark was run by this auditor. The team's `docs/audit/benchmark-p0.json` is explicitly a **practice/vendor** baseline (`"benchmark": "p0-practice-engine-baseline"`), not legacy. Design-level cost risks are in §9; a legacy benchmark harness must be built after fixing state exposure and getting a working DB/browser environment. |
| Replay format, test coverage, known bugs | **Verified format / partial tests / known bugs** | Replay = gzip(JSON) of serialized state diffs (`replay.ts:98-145`); no replay spec; no sanitizer/socket authorization tests; 3 Angular unit tests fail; Fossil Ditto is disabled and incomplete; see §7.4. |
| First decks, rules version, card list, hardware budget | **Missing** | No legacy preset deck package; formats are hard-coded in `init.js:27-49`; hardware budget not specified in the legacy repo. Practice has 9 presets and 116 cards, out of this audit's scope. |

No database-backed legacy server test was possible with `--ignore-scripts` because the native `sqlite3` binding was not built; all server/auth/security findings are therefore static reads unless stated otherwise.

---

## 2. Package / Module Dependency Map

### 2.1 One-line map (with source-file counts)

> **root** (`package.json`, `init.js`, `start.js`: 3 entry files; wires `@ptcg/server`, `@ptcg/sets`, `@ptcg/simple-bot`) → **@ptcg/server** (66 non-spec TS) → `@ptcg/common` (96 import sites) · **@ptcg/sets** (919 non-spec TS; 861 runtime cards + set indexes) → `@ptcg/common` (1037 import sites) · **@ptcg/simple-bot** (45 non-spec TS) → `@ptcg/common` (74 import sites) · **@ptcg/play** (202 non-spec + 105 specs) → `@ptcg/common` (121 import sites); **@ptcg/cordova** (1 JS wrapper; build invokes play) · **@ptcg/common** (106 non-spec TS; no workspace deps); **practice/** (Bun; 275 vendor TS + 4 non-vendor TS + 12 `.mjs`; **no `@ptcg/*` imports**).

Counts are TS files under `src` (specs listed separately) and `grep` import sites, not package edges. Source counts include the two practice integration files inside `packages/play` (`practice-editor.ts`, `practice-table.service.ts`) added by HEAD; those are not legacy engine code.

### 2.2 Packages

| Package | Role | Entry | Workspace dependencies (declared + verified import edges) | Key runtime deps | Build amount / tests |
|---|---|---|---|---|---|
| `@ptcg/common` | Engine: Store, reducers, effects, prompts, cards base classes, serialization, replay, `Simulator`, bot interfaces | `src/index.ts` → main `dist/cjs/index.js`; dual CJS/ESM `exports` (`package.json`) | none in workspace | `@progress/pako-esm` (gzip replay) | 134 src TS (106 non-spec + 28 specs); `nyc`/jasmine-ts; 243 specs |
| `@ptcg/sets` | 15 set definitions, 861 runtime cards, format exports, test utilities | `src/index.ts` exports `* as baseSets/exSets/standardSets` | `@ptcg/common` (1037 imports) | none beyond common | 919 src TS; 120 test spec files / 516 specs; tests need common built first |
| `@ptcg/server` | Express API, socket.io game server, auth, TypeORM storage, bot manager, ranking, replays, scans | `src/index.ts` exports `config/app/bot-manager` | `@ptcg/common` (96 imports) | express, socket.io, typeorm, mysql, sqlite3, jimp, nodemailer, body-parser | 73 src TS (66 non-spec + 7 specs); 35 specs; no socket/game integration tests |
| `@ptcg/simple-bot` | Greedy heuristic `SimpleBot` AI + prompt resolvers + simulators/scores | `src/index.ts` exports bot/definitions/options | `@ptcg/common` (74 imports) | none | 52 src TS (45 non-spec + 7 specs); 44 specs (all prompt-resolver specs) |
| `@ptcg/play` | Angular 16 web client (standalone-ish app module), lobby, table, practice editor entry | built by Angular CLI to `dist/ptcg-play` | `@ptcg/common` (121 imports) | Angular/Material/CDK, ng-dnd, ngx-translate, socket.io-client, core-js, imgcache | 307 src TS (202 non-spec + 105 specs); 134 karma tests; e2e 1 spec (not run); `ng build` verified |
| `@ptcg/cordova` | Cordova shell for the play client | `index.js`; `www/` generated by play build | none | cordova + plugins | build script `cd ../play && npm run build -- --configuration=cordova ...`; `test` is a placeholder (`echo`); 0 tests |

Root `package.json` workspaces: `packages/*`; root runtime deps `@ptcg/server`, `@ptcg/sets`, `@ptcg/simple-bot`; root scripts: `practice`, `opponent`, `test:practice`, `practice:import-chs`, `start`, placeholder `test` (`echo "Error: no test specified" && exit 1`). Lockfile has 1,930 package entries and links all six workspaces; installed dependency tree was 1,894 packages / 672 MB **[V]**.

### 2.3 Wiring and boundaries

- `init.js` loads sets and registers four formats (`Standard` = DP/OP9/HGSS/BW/BW2/BW3/BW4/SWSH; `EX Sets` = RS/Sandstorm/FRLG; `Base Sets` = Base/Jungle/Fossil/Team Rocket) and the `SimpleBot('bot')`. `CardManager.defineFormat` is what populates runtime cards; it rejects duplicate `fullName` across sets and registers format membership. **[V]** runtime count from running `require('./init.js')` in the isolated copy: see §7.1.
- `start.js` requires the `--init` module first, calls `StateSerializer.setKnownCards(cardManager.getAllCards())`, creates avatar/scan directories, connects DB, then bot manager, web UI, **downloads missing scans**, then starts HTTP. The server package itself does not import `@ptcg/sets` or `@ptcg/simple-bot`; those are injected by root `init.js`/`start.js` and resolved through root dependencies. This is a clean-ish injection point for a future engine host, but it also means the server's `start` script (`node start.js` inside `packages/server`) points at a non-existent file; only the root `npm start` works (`README.md:85`).
- `practice/` is a **separate stack**: `bun practice/server.mjs` → `practice/*.mjs` / local `.ts` → relative imports under `practice/vendor/`. Grep found no `@ptcg/*` or `packages/*` imports in practice. It has no package.json/tsconfig of its own; `practice/vendor` ships only `game/`, `sets/`, `simple-bot/`, `utils/`, config/index, LICENSE/NOTICE. The only integration surface is the practice-added Angular entry and services inside `packages/play` (HEAD `ed70157b` adds 11 play files, +615/-7: `angular.json` `practice-editor` build config, `practice-editor.ts`, `practice-table.service.ts`, board/prompt UI tweaks) and HTTP/assets served by the practice server. Practice uses vendor card classes directly via `practice/registry.ts` imports; it does not go through the legacy `CardManager`/sets.
- **Module-system risk [S]**: `@ptcg/common` (and sets/server/simple-bot) publish `dist/esm/index.js` with `"exports".import` but do not declare `"type": "module"`; Node ESM consumers would interpret those files as CJS. Angular/webpack consumed them fine in the verified build; direct Node ESM import is untested.
- **TS config [V/S]**: common base is `target es2017`, `module commonjs`, `strict`, `noUnusedLocals`, `noEmitOnError`; sets/server/simple-bot extend it; ESM configs use `module es2015` with `moduleResolution nodenext`. All four legacy packages compile (see §4). TS is `~4.9.5` in all packages. Play has its own Angular tsconfig (`target ES2022`, `module es2020`). `packages/common` eslint/`nyc`/`jasmine-ts` are relied on from hoisted root `node_modules`; `nyc` is only declared in the server package, so single-workspace installs can fail at `npm test` even though the root install worked **[S]**.

### 2.4 Documentation / packaging inconsistencies

- Missing: `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` (and the broader docs tree proposed in MASTER_PLAN §4). The current root `MASTER_PLAN.md` is untracked and was supplied during the audit.
- `README.md:144` states "about 1000 cards"; runtime is **861** (see §7). `README.md:183` refers to `ptcg-server/start.js`; no such directory/file exists (root `start.js` is the entry). `README.md:205,217,237` use `-w package/common` / `package/play` / `package/cordova`; the workspace paths are `packages/...` (npm would report no matching workspace) **[S]**.
- `packages/server` `scripts.start` = `node start.js`; there is no `packages/server/start.js`; root `npm start` is the working entry. `server` `start:dev` uses nodemon but only runs `tsc && npm run start` in the server workspace (same missing-file problem) **[S]**.
- No `.github/workflows`, no other CI config in the tracked tree **[V]**; no test automation. Docker deployment is external (`docker/`); not rebuilt or verified here.

---

## 3. Engine / Cards / Bots: Legacy vs `practice/vendor` Fork

### 3.1 Shared lineage (verified)

- Root `LICENSE` is MIT, Copyright (c) 2020 keeshii; the legacy engine is RyuuPlay (`README` describes the same project; `packages/*` history goes back to keeshii commits). 
- `practice/README.md:57` states the practice rules use the **Delthin/ptcg-yiqi** RyuuPlay derivative engine, with only runtime-required source and LICENSE/NOTICE retained from `vendor/`.
- `practice/vendor/NOTICE:3-19`: public upstream `twinleaf.gg` (`github.com/ploober/twinleafgg`), "Foundation: Keeshii + TheEPSD / Based on: `github.com/keeshii/ryuu-play`", MIT declared in README, but upstream had no tracked standalone LICENSE/COPYING; the NOTICE explicitly says the legal permission chain was not independently audited. Do not treat the vendor fork as license-cleared beyond that warning.
- Structural lineage: same concepts and names (`Store`, reducers, effect-reducers, effects, prompts, `StateSerializer`, `StateSanitizer`, `CardManager`, `Replay`, `Simulator`, score-based bot helper). Legacy `common` has 134 src TS; vendor has 275 TS total (130 in `game/`, 126 card files, 12 bot files, 4 utility/config/index). File layout remains parallel (e.g., `store/card/card-types.ts`, `game/card-manager.ts`, `store/state/state.ts`).
- Verification of vendor mechanics [`bun -e` import probe in the real checkout, read-only]: `getCardTarget` and `attack-effect` load successfully under Bun. This is runtime loading, not a type-check; vendor has no tsconfig/package.json and references missing modules by name (`practice/vendor/simple-bot/simple-bot-options.ts`, `practice/vendor/backend/interfaces/cards.interface`). Those are type-only imports stripped by Bun; a strict `tsc` would fail. **[V/S]** 

### 3.2 Engine capabilities

| Capability | Legacy (`packages/common` + `sets`) | Practice vendor (`practice/vendor`) |
|---|---|---|
| Core engine | Store/reducers/effects/prompts/state utils/serializer/replay/Simulator, CardManager singleton, DeckAnalyser | Same lineage, expanded |
| CardTag values | **6**: `POKEMON_SP`, `POKEMON_EX`, `POKEMON_GX`, `POKEMON_LV_X`, `ACE_SPEC`, `FOSSIL` (`common/src/store/card/card-types.ts:2-9`); actual card usage counts: EX 66, ACE_SPEC 5, FOSSIL 4, SP 2, LV_X 1, GX 0 | **62** values including `POKEMON_V/VMAX/VSTAR/VUNION`, `POKEMON_ex`, `POKEMON_TERA`, Radiant, Prism Star, Star, BREAK, LEGEND, MEGA, Ancient/Future, Team Plasma/Fusion/Strike, Tag Team, Dual Legend/Stadium, owner tags (N's, Iono's, Lillie's, etc.) (`practice/vendor/game/store/card/card-types.ts`) |
| Stage values | `NONE, RESTORED, BASIC, STAGE_1, STAGE_2` (`card-types.ts:30-36`) | adds `VMAX, VSTAR, VUNION, LEGEND, MEGA, BREAK, LV_X` |
| Rules | `formatName`, `firstTurnDrawCard`, `firstTurnUseSupporter`, `noPrizeForFossil` (`common/src/store/state/rules.ts:1-15`) | additionally `firstTurnDrawCard`, `firstTurnUseSupporter`, `attackFirstTurn`, `supporterCleanupAtEndTurn`, `unlimitedEnergyAttachments`, `alternativeSetup` (`practice/vendor/game/store/state/rules.ts`) |
| Format legality | Manual format lists in `init.js:27-49`; `Format` holds cards/ranges; duplicate fullName rejected; no release-date check | Adds `format/printing-release-date.ts` and `store/card/any-printing-allowed.ts`; practice decks intentionally do not enforce rotation (`practice/README.md` test note) |
| Newer helpers | none | `dual-legend-utils`, `dual-stadium-utils`, `game-stats-tracker`, `self-play-focus`, `prefabs`, modern prompts (starting Pokémon, mulligan, discard energy, select option, wait, etc.), sandbox modify actions, concede, card-effect overrides, free-basic-energy/unknown-card |
| Modern cards | none in set index | 126 card files / 24 set groups (mostly Scarlet & Violet, Mega Evolution, plus a few older reprints); 11 vendor files not imported; `other-prints.ts` defines 24 art variants of which only `GrassEnergyArt` is selected |
| Bot | Full `SimpleBot` + 14 tactics + 13 prompt resolvers + state scores + Simulator; legacy cards only | Only 12 files: `simple-tactics/simple-tactics.ts` + `state-score/*`. **No** `SimpleBot`, options, prompt resolvers, or AI factory. `game/store/effect-reducers/attack-effect.ts` imports `getCardTarget` from the helper. Missing option modules are type-only imports (Bun loads, strict tsc would not). Practice has no built-in bot; the opponent is the external Codex seat. |

### 3.3 Legacy card mechanics vs modern support

- Legacy cannot load any of the 116 practice cards: **0 exact fullName overlap** (§7.3). 24 plain names overlap but are different printings/implementations (e.g., `Ultra Ball`, `Gardevoir ex`, `Mewtwo ex`, `Rare Candy`, basic energies including `Grass Energy`); sharing a name does not make code reusable.
- Legacy has no lowercase `ex`, `V/VMAX/VSTAR/V-UNION`, `Tera`, Radiant, Ancient/Future, or modern trainer/rule handling; its Stage/Rules enums cannot express the needed semantics. Adding modern cards requires engine changes (tags/stages/rules/printing-date legality/prompt actions), not just more card classes.
- Legacy has no `legacyFullName` support; vendor's CardManager adds `legacyFullName` indexing and `validateAllSets` duplicate checking (`practice/vendor/game/cards/card-manager.ts:18-77`), useful for migration compatibility.
- Evidence that the fork is not type/build ready: vendor contains no package manifest/tsc config; missing modules are referenced by type-only imports; the engine was only exercised through Bun. This is a maintainability/reproducibility risk for reusing the stack in a Python/Node training pipeline.

### 3.4 Card effect fidelity / tests

- 861 runtime cards; 15 set groups. Per-set runtime counts (verified via `init.js`): Base 102, Jungle 48, Fossil 46, Team Rocket 66, EX Ruby & Sapphire 109, EX Sandstorm 100, EX FireRed & LeafGreen 116, Diamond & Pearl 28, HGSS 23, BW 45, BW2 81, BW3 53, BW4 18, OP9 15, SWSH 11.
- Only 120 card-specific specs exist: 116 FRLG, 2 BW, 2 Jungle. The rest of the 861 have no per-card effect tests; the sets test utils exercise a handful of synthetic test cards and a deterministic bot arbiter. Therefore "implemented" does not equal "verified in play".
- Known incomplete card: Fossil Ditto is commented out of the Fossil set index (`packages/sets/src/base-sets/set-fossil/index.ts`, `// import { Ditto }` / `// new Ditto()`), while `ditto.ts` contains two `TODO` comments (copy abilities; copy passive Abilities; lines ~172 and ~193). It is therefore not registered at runtime. This is the only `TODO` found in sets/common/server during a broad grep, and is the source of the static-862 vs runtime-861 difference (all other apostrophe-name cards were verified present; runtime `FO` = 46 vs static 47).
- Other card gaps/stubs: broad inspection did not find explicit "not implemented" card classes. The earlier "empty reduceEffect" heuristic was unreliable because it captured helper functions; do not report those cards as stubs. Several cards rely on prompts and engine features; their correctness for edge cases is unverified.

### 3.5 Bot lineage

- Legacy `SimpleBot` is tightly coupled to legacy engine APIs (`BotAiFactory` in `common/src/game/bot-ai.interface.ts`, `Simulator` in `common/src/game/simulator.ts`, `BotArbiter` in `common/src/game/bot-arbiter.ts`). Vendor does not ship those bot interfaces/factories and has no prompt-resolver directory; its `simple-tactics.ts` imports missing `../simple-bot-options` and prompt-resolver types. Thus legacy `SimpleBot` cannot be dropped into vendor without an adapter/port.
- Conversely, vendor's modern card set and modern rules are what a competitive AI needs. The realistic reuse boundary is: take vendor's modern engine + card set and port/rewrite a bot against its API (or build a new agent interface), while using legacy's bot only for regression tests of legacy cards.

### 3.6 Run-without-network/UI/LLM matrix

| Component | Runs without LLM/UI? | Runs without network? | Evidence |
|---|---|---|---|
| `@ptcg/common`, `@ptcg/sets`, `@ptcg/simple-bot` unit tests | Yes | Yes, once dependencies are installed | **Verified** by running tests offline against local `/tmp` install |
| Engine state/serializer/replay code | Yes | Yes | Static + unit specs; replay not directly tested |
| Server runtime | Yes (no LLM/UI required except static web UI optional) | **No** by default: DB required and missing scans are fetched from `ptcg.ryuu.eu` before listening | `start.js:21-35`; `scans-downloader.ts:12-48`; **not runtime verified** — sqlite native binding was skipped by this audit's `--ignore-scripts` install (environment-dependent) |
| Play UI build | Yes (no LLM) | Build needs registry/deps; runtime needs server + assets | build verified |
| Practice | No (designed for local human/Codex seat) | Local only by default | out of scope, README |

### 3.7 Reuse / refactor boundary (P0 exit criterion)

**Reuse (with tests):**
- Card effect patterns and card data model from legacy sets for historical formats (Base–BW/DP) and the FRLG test harness; `TestUtils`/`Simulator` testing approach.
- Store/reducer/prompt architecture as a design reference; bit-for-bit behavior can be validated against existing specs.
- StateSerializer/JsonPatch/Replay concepts for inspection tools, though not as the hidden-information boundary.
- Practice vendor's modern cards and modern rules as the likely forward rule set; legacy format definitions only for old-format regression.

**Refactor or replace (do not carry forward):**
- Any network state delivery built on `StateSanitizer` + shared `cardNames`; replace with per-player observation views and a minimal public state.
- Socket action handling and authorization (membership, prompt ownership, invitation enforcement, rate/size limits, validation).
- Authentication (password hashing, reset tokens, session/revocation, secret management, token transport), CORS, registration defaults.
- Replay storage/access and database deployment; persistence of in-progress games only if needed.
- Bot/agent state access: agents must receive only their player's observation, not the full `State`; training/eval APIs need explicit observations/actions.
- RNG: replace unseeded `Math.random()` with injectable deterministic RNG (seed per game/episode) for reproducible self-play and eval.
- Legacy SimpleBot for modern cards; vendor currently has no bot. Build a new agent interface and evaluate the existing heuristic only against legacy cards.

**Unknowns before P1:** no legacy full-game throughput/copy-cost measurements; no server startup test with native sqlite3; no MySQL test; no play test at parent commit; no type-check of vendor; no proof that legacy card effects are correct beyond the 120 covered cards.

---

## 4. LLM / Neural Coupling Check

**Result: none in the legacy stack.** No LLM/ML/neural dependencies or code were found in `packages/common`, `packages/sets`, `packages/server`, `packages/simple-bot`, root manifests, or the lockfile.

Evidence:
- All six package manifests' dependencies were enumerated; no `openai`, `anthropic`, `langchain`, `tensorflow`, `onnx`, `torch`, `transformers`, `ollama`, etc. (counts of AI-ish terms in `package-lock.json`: **0**).
- Grep of legacy source for `openai|anthropic|langchain|tensorflow|onnx|llm|chatgpt|gpt-4|claude` returned only false positives in `scansDownloader`/`downloadAllMissingCards` (the substring "llM" inside "AllMissing"). No actual matches.
- The only "Codex" strings in `packages/play` are practice integration UI labels: `packages/play/src/practice-table.service.ts:235` (`author: 'Codex'`) and `packages/play/src/practice-editor.ts:155` (`TABLE_LOGS: '对局与 Codex'`), plus root README/AGENTS workflow text. These are practice-added files from the practice commit/worktree, not legacy engine code and not model inference.
- Practice is intentionally driven by an external Codex "seat" (`practice/seat.mjs`; AGENTS.md/practice README), not an embedded neural/LLM model. The legacy server has no LLM API, no prompt/model configuration, no training data, and no feature encoder.
- The legacy server's only outbound network dependencies found are: scan image downloads (`scans-downloader.ts`), SMTP mail (`email/mailer.ts`), and the database; none are LLM endpoints.

Therefore, **P2/P3/P5-style AI capability is missing in the legacy stack**, and the P0 "LLM input isolation" concern has no legacy LLM consumer to isolate (it must be designed in P6/P1 for the future analysis layer).

---

## 5. Test and Build Infrastructure — Verified Run

### 5.1 Environment

- macOS Darwin arm64 (`uname -sm`); Node `v22.22.3`; npm `10.9.8`; Bun `1.3.14` **[V]**. `README.md:60-64` requires Node 18.19+/npm 7+, so Node 22 is outside the stated test baseline but all legacy suites ran.
- Real workspace: **no `node_modules`, no `packages/*/node_modules`, no `packages/*/dist`, no `docs/` at start** **[V]**.
- Environment npm config pointed to a mirror (`mirrors.cloud.tencent.com`) and `~/.npm` cache contained root-owned files; both caused install failures until overridden (see below). This is environment-specific, not a repo defect.

### 5.2 Safe install attempts (all in `/tmp/ptcg-legacy-audit`, copied from the repo)

| Attempt | Command (in `/tmp/ptcg-legacy-audit`) | Result | Wall time |
|---|---|---|---|
| 1 | `npm ci --ignore-scripts` (default cache/registry) | **exit 255** — `npm error code EPERM` on root-owned `/Users/kerglixue/.npm/_cacache/...` | 26.87 s |
| 2 | `npm ci --ignore-scripts --cache /tmp/ptcg-npm-cache` | **exit 1** — `npm error code E451` fetching `https://mirrors.cloud.tencent.com/npm/@angular/language-service/-/language-service-16.2.12.tgz` | 31.88 s |
| 3 | `npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/ptcg-npm-cache3 --registry=https://registry.npmjs.org/` | **exit 0** — `added 1894 packages in 20s` | 20.55 s |

- I used `npm ci --ignore-scripts` (the lockfile-pinned equivalent of the requested safe install) rather than `npm install --ignore-scripts`. Lifecycle scripts were intentionally skipped. Consequence: `sqlite3` native bindings were not built. `node -e "require('sqlite3')"` fails with `Could not locate the bindings file`; `node start.js` then logs `Unable to connect to database. SQLite package has not been found installed. Try to install it: npm install sqlite3 --save`. Server end-to-end runtime is therefore **[U]**. This bootstrap failure is **install-dependent** (caused by this audit's `--ignore-scripts` choice), not a verified legacy product defect; a normal install that builds the native binding was not attempted.
- Lockfile: 1,930 entries; 1,894 packages installed; 672 MB. Logs: `/tmp/ptcg-legacy-npmci.log`, `/tmp/ptcg-legacy-npmci2.log`, `/tmp/ptcg-legacy-npmci3.log`.
- No repository files were changed by these operations. Tests/builds ran in `/tmp/ptcg-legacy-audit` only.

### 5.3 Test results

Commands: `npm test -w packages/<pkg>` (jasmine-ts + nyc in the four Node packages; Karma for play). Test counts are executed specs.

| Package | Spec files | Specs executed | Result | Jasmine test time | Wall time |
|---|---|---|---|---|---|
| `@ptcg/common` | 28 | **243** | **243 specs, 0 failures** | 0.186 s | 5.36 s |
| `@ptcg/sets` | 120 | **516** | **516 specs, 0 failures** | 0.952 s | 9.82 s |
| `@ptcg/simple-bot` | 7 | **44** | **44 specs, 0 failures** | — | 2.47 s |
| `@ptcg/server` | 7 | **35** | **35 specs, 0 failures** | 0.043 s | 2.93 s |
| `@ptcg/play` | 105 | **134** | **131 passed, 3 FAILED** | — | 24.85 s (ChromeDocker) / 46.45 s (ChromeHeadless launch failure) |
| **Total** | **267** | **972** | **969 pass / 3 fail** | | |

- The four Node test runs total **838 specs, 0 failures**; they were run after `common`, `sets`, `server`, `simple-bot` had been compiled and with the isolated `node_modules`.
- **Play tests**:
  - `CI=true npm test -w packages/play -- --watch=false --browsers=ChromeHeadless` compiled the bundle but failed to start Chrome: sandbox errors (`sandbox initialization failed: Operation not permitted`), `ChromeHeadless failed 2 times (cannot start)`; exit 1. **Environment limitation, not a product defect**; no Karma assertion ran.
  - Retried with the repo's custom `ChromeDocker` launcher (`karma.conf.js:37-41`, flags `--disable-gpu --no-sandbox`): bundle compiled, **134 of 134 executed, 3 failed, 131 success** (Karma `TOTAL: 3 FAILED, 131 SUCCESS`), exit 1, wall 24.85 s.
  - Failures (**verified product/test-suite defects at HEAD**, executed under Karma — not environment-caused): `MessageComponent should create`, `DeckEditComponent should create`, `SetNewPasswordComponent should create`; all `NullInjectorError: R3InjectorError(DynamicTestModule)[ActivatedRoute -> ActivatedRoute]: No provider for ActivatedRoute!`. These are Angular test-setup defects in specs that this audit did not modify; the components are legacy, not the practice-editor/table service. Not verified against the parent commit. Log: `/tmp/audit-play-test2.log`.
  - Play e2e: 1 spec exists (`packages/play/e2e`), not run (needs dev server + browser). 
- Test-file coverage: sets specs cover 116 FRLG, 2 BW, 2 Jungle cards (plus three helper test cards) out of 861 runtime cards. `common` has serializer/prompt/state/bot-arbiter specs but **no replay spec**. `server` has login/messages/profile/ranking/logger/md5/scheduler specs; **no socket, game, state-sanitizer, replay access, storage, or auth-middleware specs**. There are no security tests. `common` and `sets` package `build` scripts run lint + test + compile; coverage thresholds are not configured.
- Environment-dependent (not product defects): the `ChromeHeadless` launch failure and the server DB bootstrap failure caused by skipped install scripts. Verified product/test-suite defects: the 3 Karma DI failures (at HEAD). See §5.6.

### 5.4 Compile / lint / build results

| Command (in `/tmp/ptcg-legacy-audit`) | Result | Wall time |
|---|---|---|
| `npm run compile -w packages/common` | exit 0 | 5.21 s |
| `npm run compile -w packages/sets` | exit 0 | 13.25 s |
| `npm run compile -w packages/simple-bot` | exit 0 | 4.36 s |
| `npm run compile -w packages/server` | exit 0 | 6.72 s |
| `npm run lint -w packages/common` | exit 0 | 2.23 s |
| `npm run lint -w packages/sets` | exit 0 | 5.30 s |
| `npm run lint -w packages/server` | exit 0 | 1.65 s |
| `npm run lint -w packages/simple-bot` | exit 0 | 1.36 s |
| `npm run build -w packages/play` (`ng build`, default optimized=false dev config) | exit 0; initial total 8.71 MB raw (vendor 6.68 MB, main 1.80 MB, styles 121.69 kB, polyfills 106.92 kB, runtime 6.35 kB); Angular build Time 20,812 ms; dist 46 MB | 23.29 s |
| `npm test` (root) | **exit 1**, `echo "Error: no test specified" && exit 1` (placeholder) | 0.13 s |
| `node start.js` (root, after four compiles, sqlite config) | did not start: `Unable to connect to database. SQLite package has not been found installed...` — **install-dependent** (native binding skipped by `--ignore-scripts`), not a verified product defect | killed after 5 s; exit code not captured |

`npm run build --workspaces` was not run as one command; the component compiles/lint/test/play build above cover the steps it composes. Running it would also invoke play `ng build` and cordova's Angular build, and the root order matters (common must build before sets/server/simple-bot). No Angular production build (`--configuration=production`) or cordova build was attempted. The play source includes the practice-added `practice-editor` build configuration (`angular.json:41-44`), not exercised by the default `ng build`.

### 5.5 Coverage / CI gaps

- No CI workflow, no coverage gate, no test for hidden-information leaks, authorization, replay ownership, socket rate limiting, or native DB integration.
- The only tested server logic is utilities and a few controllers; the game/socket layer is untested.
- Test-utils for sets are deterministic (`BotArbiter` ALL_HEADS + REVERSE shuffle), so they do not exercise random shuffle/coin branches.

### 5.6 Unverified runtime items

- Native `sqlite3` binding and DB initialization; TypeORM schema creation; MySQL startup.
- Socket server end-to-end behavior and exploitability (all security findings are static reads; the state flows are clear from code but no packet was captured).
- Replay blob round-trip through TypeORM/sqlite/MySQL. `blob` transformer's `from` converts DB value with `Buffer.from(databaseValue).toString()` (`storage/transformers/blob.ts:3-7`); replay data is a gzip binary string (`replay.ts:137-145`). Whether Pako's binary string and the DB driver round-trip losslessly is **[U]** and needs an integration test. (`serialize()` and DB persistence semantics differ by driver.)
- Real Chrome UI flows and e2e.

---

## 6. Server / Auth / Database / Replay / WebSocket Architecture and Security

### 6.1 Architecture (static)

**Boot**: root `start.js` → `--init` module (default `init.js`) → `App` (Express app + HTTP server) → `connectToDatabase()` (TypeORM) → `configureBotManager()` → static play UI (if `webUiDir`) → scan download → `app.start()`.

**HTTP**: controllers, all JSON except static scans/avatars; auth via `Auth-Token` header (`auth-token.ts:32-64`); game logs/player stats, profile, decks, messages, ranking, replays, avatars, cards. Registration/login/reset endpoints are public. CORS enabled with origin `*` by default (`config.ts:8`; `cors.ts`; socket.io in `websocket-server.ts:20-22`). The server binds `localhost:12021` in `init.js:6-7`; the Docker deployment was reported earlier to bind `0.0.0.0` (not re-verified in this run).

**WebSocket**: socket.io on the same HTTP server; handshake auth checks `token` from `socket.handshake.query` (`auth-middleware.ts:10`); on connection `Core.connect(SocketClient)` → `CoreSocket`/`GameSocket`/`MessageSocket` listeners. Events:
- `core:getInfo`, `core:createGame` (`core-socket.ts:27-28`)
- `game:join`, `game:leave`, `game:getStatus`, `game:action:{ability,attack,stadium,trainer,play,playCard,resolvePrompt,retreat,reorderBench,reorderHand,passTurn,appendLog,changeAvatar}` (`game-socket.ts:35-50`)
- `message:send`, `message:read` (`message-socket.ts`)
- Server→client: `core:join/leave/createGame/deleteGame/gameInfo/usersInfo`, `game[id]:stateChange/join/leave`, message events.

**Core**: in-memory `Core.clients`, `Core.games`, IDs from `generateId` linear scans; `BotClient`s are regular clients; `Core.emit` broadcasts callbacks to every connected client (`core.ts:126-128`). `Game` holds a `Store` (state machine), `MatchRecorder`, timer, player stats. `Game.onStateChange` handles arbiter prompts, recording, time stats, emits to all clients, and starts both the 1 s timer and finish cleanup (`game.ts:37-58`). `Arbiter` auto-resolves coin flips/shuffles with unseeded `Math.random` (`server/src/game/core/arbiter.ts`). Bots resolve via `BotGameHandler` with `config.bots.actionDelay` 250 ms.

**Persistence** (TypeORM, `storage.ts:12-28`): entities `User, Deck, Match, Replay, Avatar, Conversation, Message`; `synchronize: true` (auto schema, no migrations). `init.js` selects SQLite at `database.sq3` (`init.js:12-13`); default config says MySQL (`config.ts:23-30`). `Match.replayData` and `Replay.replayData` are blobs (`match.ts:41-42`, `replay.ts:32-33`). Avatars/scans are files in configured directories served statically. In-flight game state is memory-only; no crash recovery/reconnect. Background scheduler: ranking decay, match cleanup (31 d), user cleanup (7 d), optional bot games (config `core`/`bots`). `initialize`/`finalize` not reviewed in depth.

**Replay**: `MatchRecorder` (created per game) records full state diffs for every non-waiting state while `recordingEnabled` (default true) into `Replay`; at game end it saves `Match` (if winner ≠ NONE) with `replayData = replay.serialize()` and updates rankings in a transaction (`match-recorder.ts:17-93`). `Replay` stores `turnMap` + serialized diffs, compressed with gzip at serialization (`replay.ts:64-145`); `MatchRecorder` uses `indexEnabled:false`. Stored replay data contains both players' full states (all hands/decks), because it records the raw `State` before sanitization.

**Bot accounts / bot games**: `BotManager` registers `SimpleBot('bot')` and creates a DB user with `Md5(config.bots.defaultPassword)`; `init.js:16` sets `defaultPassword='bot'`. Bot-vs-bot games can be scheduled every N scheduler ticks; default `botGamesIntervalCount: 0` = disabled (`config.ts:56-65`); when enabled, `BotGamesTask` picks random bots and random valid decks, creates a `Game`, records/ranks like a human game (`bot-games-task.ts`, `bot-client.ts:93-110`). Actions delayed 250 ms. Bot accounts can be logged into with the default password if the server is not reconfigured.

### 6.2 Finding details (evidence and confidence)

**L-01 — Unsanitized state over socket [S, Critical].**
`CoreSocket.buildGameState` builds a `GameState` by calling `new StateSerializer().serialize(game.state)` directly (`core-socket.ts:136-148`). `GameSocket.joinGame` finds any game by ID and returns that state (`game-socket.ts:74-83`); `getGameStatus` does the same (`96-103`); `createGame` returns it to the creator (`core-socket.ts:96-100`). `Core.joinGame` only checks that the client and game exist, not that the client is a participant/invitee (`core.ts:76-88`); the handler uses the client's own ID for actions but never enforces membership before joining or reading. `GameState` includes serialized hands, decks, prizes, prompts and logs. Game IDs are broadcast to all clients (`CoreSocket.onGameAdd` → `core:createGame`; `onStateChange` → `core:gameInfo`, lines 42-60; `Core.createGame` emits to all at `core.ts:68`). Thus any authenticated socket can enumerate live games and obtain complete hidden information. `joinGame` resets `lastLogIdCache[game.id] = 0`, so the new joiner then receives full log history as well.
*Limitation*: not runtime-exploited; requires a socket connection and a game to exist. The code path is direct.

**L-02 — `cardNames` leaks decklists in every state [S, Critical].**
`StateSanitizer.sanitize` deep-clones, filters prompts/logs, and calls `hideSecretCards` (`server/src/backend/socket/state-sanitizer.ts:22-38`). `hideSecretCards` replaces secret `CardList.cards` with `Unknown` placeholders, but `State.cardNames` (all `fullName`s encountered in setup) is never cleared or filtered. `StateSerializer.serialize` serializes `[state.players, state]` (`state-serializer.ts:69`); `State` declares `cardNames: string[]` (`common/src/store/state/state.ts:16`); setup pushes each card's `fullName` (`setup-reducer.ts:201,246`). `deserialize`/`restoreContext` relies on `parsed[1].cardNames` (`state-serializer.ts:161-175`), so removing it requires client changes. Each client's state contains the union of both players' decks; subtracting one's own known 60 yields the opponent's decklist (basic energies may need accounting for). The vendor fork's `card-list.serializer.ts:36-38` includes a comment explicitly warning that global `cardNames` "would expose hidden deck/prize editions to opponents after state sanitization" — independent corroboration that this is a known design incompatibility. *Aggravator*: L-03 sends these states to every client, not just participants.

**L-03 — Broadcast to all clients / no membership checks [S, High].**
`Game.onStateChange` calls `this.core.emit(c => c.onStateChange(this, state))` for every client (`game.ts:48`); `Core.emit` iterates `this.clients` (`core.ts:126-128`). `SocketClient` forwards to `GameSocket.onStateChange`, which sanitizes and emits `game[game.id]:stateChange` to its own socket without checking whether that client belongs to the game (`game-socket.ts:61-71`). Even if L-01/L-02 were fixed, every connected spectator/user could see board state (and `cardNames` currently) and game-content update volume of all live games. CoreSocket's per-state `gameInfo` broadcast (`core-socket.ts:54-60`) also goes to every client. On top of information disclosure this is O(active games × state changes × connected clients) serialization work.

**L-04 — Prompt resolution cross-player [S, High].**
`resolvePrompt` finds the game and prompt by `gameId`/prompt `id`, decodes/validates the result, dispatches `ResolvePromptAction(params.id, params.result)` (`game-socket.ts:149-173`) with no `prompt.playerId === this.client.id` check. `ResolvePromptAction` has no player/client field (`common/src/store/actions/resolve-prompt-action.ts`; `store.ts:141-146` finds by prompt ID). Game state's prompts are exposed via L-01 (`join`/`getStatus` return raw state with prompt IDs); prompt IDs are also present in normal `stateChange` for a participant's own prompts, and an opponent's prompt ID can be obtained from the unsanitized join state. A participant can therefore resolve another player's prompt (e.g., choose which card the opponent searches / accept effects), manipulating the game. Prompt `id`s are assigned in-store; `AlertPrompt` replacements have id 0, so sanitized state alone doesn't reveal them — L-01 makes them available. No membership enforcement in `dispatch` either (`game-socket.ts:105-117`), though the reducer often rejects wrong-player actions; prompt resolution is uniquely bypassed because its action carries no player ID.

**L-05 — Auth token / secret [S, High; Critical for default config].**
Token format `userId,expire,MD5(secret + userId + expire)` (`auth-token.ts:8-29`); default `secret='!secret!'` (`config.ts:9`) and `init.js`, the default run config, never overrides it. Secret comparison is string inequality (not constant-time). There is no server-side session/revocation (logout only returns ok; `login.ts:105-107`), and token expiry defaults to 24 h. With default config, anyone knowing a user ID can forge a valid token for that user; user IDs are small integers. WS auth takes the token from the query string (`auth-middleware.ts:10`), exposing it to access logs/proxies; HTTP uses `Auth-Token` header. `config.backend.tokenExpire` is global. (A custom operator secret reduces forgery risk to offline brute force of MD5-based MAC; no rate/constant-time protection.)

**L-06 — Reset password, open registration, bot credentials [S, High/Medium].**
- `reset-password.ts`: `generateToken` uses `random = Math.round(10000 * Math.random())` and `hash = `${userId},${MD5(secret + random)}`` (`:103-114`); tokens live in an in-memory array, are single-use, expire with `tokenExpire`, and are filtered on use. `/sendMail` increments an IP rate limit (`:30-37`) but `/changePassword` has **no** rate limit and requires only the token (`:67-101`). With default known secret, an attacker can try up to 10,001 `MD5(secret + n)` values for a target `userId`; the endpoint is unthrottled. New password validation allows length 3 (`:69-71`), weaker than a normal password policy. Tokens are not persisted, so distributed servers/restarts lose them.
- Registration is enabled by default and `serverPassword` is empty (`config.ts:6-7`); `init.js` does not override either. `onRegister` only checks duplicates/rate limit/IP (`login.ts:16-69`); no email verification. Passwords are stored as unsalted `Md5.init(password)` (`login.ts:64`, `profile.ts:98-104`, `reset-password.ts:91`); the MD5 implementation is hand-written (`server/src/utils/md5.ts`). A DB leak enables fast rainbow/brute-force attacks.
- Bots: default password `bot` (`init.js:16`); bot users are ordinary DB users and can be logged into if not changed; bots also participate in ranking when bot games are enabled. Default bot games are disabled (`config.ts:65`), but the account/password risk remains.
- In-memory `RateLimit` (per-IP array; `common/rate-limit.ts`) is per-process, reset on restart, keyed by IP, and applied only to auth/failed login/registration/mail; no rate limiting on game actions. It also increments on successful registration (fine) but cannot stop distributed attacks.

**L-07 — Replay and game-log access control [S, High].**
- `GET /v1/replays/match/:id` is authenticated but loads `Match` by id and returns its `replayData` base64 with no ownership/participation check (`replays.ts:73-87`); match IDs are auto-increment. `Replay` data is full-state diffs (both hands/decks) — see §6.1. A finished match's hidden information can be inspected by any account. `POST /v1/replays/save` likewise loads any `Match` by id and copies it into the caller's replay (no source ownership check; `:106-161`); `GET /v1/replays/get/:id` *does* check owner (`:89-104`). `/v1/replays/list` presumably filters by user (not fully reviewed).
- `GET /v1/game/:id/logs` and `/v1/game/:id/playerStats` are authenticated but have no game-membership check (`controllers/game.ts:9-33`); logs are the live state logs. Game IDs are broadcast (L-03). Logs are not stripped of hidden information by the sanitizer's `removeLogs` (it only removes already-delivered logs from client payloads); whether any log text reveals hidden cards was not fully audited.
- Replays stored in the DB are not signed; trust boundary is the server. If replay files are ever shared/imported, integrity must be considered.

**L-08 — Append log injection / missing return [S, Medium].**
`appendLog` takes arbitrary message, checks length, sets error on 0 or >256 **without returning** (so an oversized message still dispatches), then dispatches `AppendLogAction(client.id, LOG_TEXT, {text})` (`game-socket.ts:196-203`); `dispatch` has no game-membership check; `Store.dispatch` appends log and calls `onStateChange` (`store.ts:72-75`), which broadcasts to all. Any authenticated client can inject spoofed text into any game's log history (and trigger state-change broadcasts). `AppendLogAction`'s `id` is the client ID, which appears as log author metadata; the UI may show it.

**L-09 — Email disclosure [S, Medium].**
`CoreSocket.buildUserInfo` includes `email` (`core-socket.ts:103-118`); it is sent in `core:join` to all clients on every connect (`:31-35`), in `core:getInfo` (`:80-93`), and in `core:usersInfo` (`:62-78`). HTTP `Controller.buildUserInfo` also includes `email` (`controller.ts:26-42`), used by `GET /v1/profile/me`, `/v1/profile/get/:id`, and returned in `matchHistory` users list (`profile.ts:16-84`). Any authenticated user can read any user's email; listings/broadcasts expose all connected users' emails. Match history and profile data are otherwise largely public/authenticated.

**L-10 — No game persistence / disconnect abort [S, Medium].**
`Storage` persists users/decks/matches/replays/messages/avatars/conversations, but in-progress games are only in `Core.games`; there is no state snapshot/reconnect/resume. On socket disconnect, `Core.disconnect` leaves each game (`core.ts:39-48`), `leaveGame` calls `handleClientLeave` (`:105-124`), which dispatches `AbortGameAction(player.id, DISCONNECTED)` for a player (`game.ts:94-105`). `abortGameReducer` logs and, depending on phase/turn/prizes, can declare the opponent winner or a draw (`abort-game-reducer.ts:40-69`); `MatchRecorder` saves the match at FINISHED when winner ≠ NONE (`match-recorder.ts:35-39`). Thus a disconnect mid-game can be recorded as a ranked result (with winner based on remaining prizes if not first turn/setup), and no resume is possible. Also single-process: server restart loses all active games.

**L-11 — Default DB config mismatch [S, static config defect; MySQL runtime unverified].**
`config.storage.type = 'mysql'` (`config.ts:24`); `packages/server/package.json` declares `mysql@^2.18.1` and `typeorm@^0.3.22`; installed TypeORM 0.3.22 `MysqlDriver.loadDependencies` requires `'mysql2'` (`node_modules/typeorm/driver/mysql/MysqlDriver.js:937-940`); `mysql2` is not declared and not in `package-lock.json` (`node_modules/mysql2` absent). This is a **verified static config/dependency defect**: with the checked-in default MySQL config and no extra `mysql2` install, a MySQL connection cannot load its driver. Actual MySQL startup was **not runtime-tested** here. `init.js` overrides to sqlite (`init.js:12-13`), so local default startup uses sqlite; the observed sqlite bootstrap failure in this audit was due to our `--ignore-scripts` install skipping the native binding (**environment/install-dependent**, not evidence of an L-11 runtime failure). MySQL is the documented alternative (`README.md:129-138`), unverified as checked in. `synchronize: true` auto-creates/alters schema; no migrations. `sqlite3` is a native package and needs install scripts (skipped here), so its runtime is unverified.

**L-12 — Startup scan download / external dependency [S, Medium].**
`start.js:29` calls `app.downloadMissingScans()` before `app.start()` (`:35`); failure is caught and exits (`:30-34`). `ScansDownloader` iterates all card manager cards, checks local files, and downloads each missing scan sequentially from `config.sets.scansDownloadUrl` (`:12-41`; `init.js:19-20` points to `https://ptcg.ryuu.eu/scans`). URL/path are built by string replacement of `{name}`/`{set}` with `card.fullName`/`card.set` without URL/path encoding (`:43-48`); card data is developer-controlled (not end-user input), so this is not classic SSRF, but it is an outbound dependency, startup latency/availability risk, disk-growth vector, and path/URL-encoding robustness issue (apostrophes/spaces/slashes in names). No size limit, redirect policy, or integrity check is present in the downloader. With no local scans, startup can download hundreds of images before listening.

**L-13 — Client-supplied game settings [S, Medium].**
`core:createGame` passes `params.gameSettings` straight into `core.createGame` (`core-socket.ts:96-100`), which puts it on `Game` (`core.ts:50-62`); `Game` sets `state.rules = gameSettings.rules` and uses `gameSettings.recordingEnabled` and `.timeLimit` (`game.ts:26-29,42,140,183`). There is no shape/value validation or server-side enforcement of ranked rules. A client can disable recording (no `MatchRecorder`, no Match/ranking) or set arbitrary time limits/rules. If ranked play must be authoritative, recording/rules/timer must be server-controlled. Also note `Core.createGame` dispatches `AddPlayerAction` with client-provided deck; deck/format checks happen in reducers (not re-audited here).

**L-14 — Secondary issues [S/V].**
- `GameSocket.dispatch` responds `error` in `catch` and then always responds `ok` after the try/catch (`game-socket.ts:111-116`); `SocketWrapper` response may resolve first call only, but double responses are sent on error paths.
- `gameSettings`/socket parameters have no runtime schema validation; only `@Validate` on HTTP routes. Malformed/hostile payloads rely on `try/catch` in dispatch.
- `ResolvePromptAction` has no player ID; `Game.dispatch` invalid-move accounting ignores non-players (`game.ts:107-130`), so non-participants can spam actions without the illegal-move limit (if they do not throw).
- CORS `*` for HTTP (`config.ts:8`) and socket.io (`websocket-server.ts:20-22`); token in query (L-05); no CSRF cookies (tokens in headers/queries).
- `GET /v1/replays/match/:id` etc. return base64 full replay; size checks? `replayFileSize` config is only used elsewhere (not audited).
- Scans/avatars are served as static directories; avatar upload uses Jimp and size checks (`avatars.ts`); not deeply audited.
- Messages/chat, rankings, avatars, card-info HTTP controllers were only spot-checked; decks and profile endpoints enforce ownership/current-password checks where expected (`decks.ts:41,94,141,172,213`; `profile.ts:87-114`). A full per-endpoint authz matrix is still needed.
- `docs` missing and README drift (L-14 header).
- Force-handling of `userId` via `req.body.userId` assigned by `AuthToken` decorator (`auth-token.ts:61`): HTTP client-provided `userId` is overwritten, so ownership checks work; verified by reading the decorator ordering only (not runtime tested).

### 6.3 Hidden-information flow (summary)

```
Store.state (both players' full data, cardNames, prompts, logs)
  ├─ Game.onStateChange → Core.emit → every SocketClient
  │     └─ GameSocket.onStateChange → StateSanitizer.sanitize → serialize+base64 → game[id]:stateChange
  │           (cardNames never scrubbed; recipient not filtered by game membership)
  ├─ Game.onStateChange → every BotClient → BotGameHandler → SimpleBot.decodeNextAction(full state)
  ├─ GameSocket.joinGame / getGameStatus → CoreSocket.buildGameState (NO sanitizer) → caller
  ├─ Game.onStateChange → MatchRecorder → Replay (full-state diffs) → DB Match.replayData
  │     └─ /v1/replays/match/:id → any authenticated user (no ownership check)
  └─ REST /v1/game/:id/logs → any authenticated user (no membership check)
```

---

## 7. Card Inventory, Test Coverage, and Practice-Library Overlap

### 7.1 Legacy inventory — **runtime verified**

Method: in `/tmp/ptcg-legacy-audit`, run `node -e "require('./init.js'); ... CardManager.getInstance().getAllCards()"` after compiling the four packages and installing dependencies. This mirrors the root `start.js`/`init.js` boot path (formats registered as in `init.js:27-49`). The list is what the server actually loads, not merely class definitions.

- **Runtime-registered cards: 861**; unique `fullName`s: **861**; distinct plain `name`s: **581**.
- By base class: **639 Pokémon, 181 Trainer, 41 Energy**.
- **15 set codes** with counts: BS 102, JU 48, FO 46, TR 66, RS 109, SS 100, RG 116, DP 28, HGSS 23, BW 45, BW2 81, BW3 53, BW4 18, OP9 15, SSH 11.
- **Static** scan of `packages/sets/src` finds **862** card classes with `fullName`; the one difference is `Ditto FO` (`packages/sets/src/base-sets/set-fossil/ditto.ts`), which is commented out of the Fossil set index (`set-fossil/index.ts`, `// import { Ditto }` and `// new Ditto()`). All other 861 static classes load. (The naive regex-driven diff showed 15 "missing" because of apostrophes in names; manual checking confirmed those are present; only Ditto is truly absent.)
- Test: 861 runtime cards; 120 card-specific spec files (FRLG 116, BW 2, Jungle 2) → **13.9%** of cards have any dedicated spec. This measures presence of specs, not correctness coverage.
- README says "about 1000 cards" (`README.md:144`); actual runtime is 861.

### 7.2 Practice library (for overlap)

- `practice/registry.ts` selects **116 card classes** = 115 imported from `practice/vendor/sets` + 1 local class `MeowthCN` (`practice/meowth.ts`, `fullName` "Galarian Meowth CN"). Verified by parsing imports and array entries. (`new C97()` is absent; aliases run C0–C111 excluding C97, plus four unaliased imports.)
- All 116 selected have unique `fullName`s; **112 distinct plain `name`s at runtime** (verified by importing `practice/registry.ts` under Bun). A file-level static regex gives 111 because `GrassEnergyArt` in `practice/vendor/sets/10-scarlet-and-violet/set-scarlet-and-violet-energy/other-prints.ts` only declares `set`/`fullName` and inherits `name = 'Grass Energy'` from `GrassEnergy`; name extraction must resolve inheritance.
- Vendor ships **126 card `.ts` files across 24 set groups**; `registry.ts` imports 115 files. **11 vendor card files are not imported** (listed below), and `other-prints.ts` (imported only for `GrassEnergyArt`) defines **24 art-variant classes**, so the number of unselected classes is larger than the count of unselected files. The vendor is mostly Scarlet & Violet/Mega Evolution, plus a few older cards.
- The practice README states 116 kinds and 9 presets; practice tests are outside this legacy-focused audit's execution and were not run here.

Unselected vendor card files (11): Master Ball [Master Ball DX], Great Ball [Great Ball RG], Rare Candy [Rare Candy HP], Pokémon Catcher [Pokemon Catcher EPO], Pokémon Fan Club [Pokémon Fan Club UPR], Great Ball [Great Ball PAL], Pokémon Catcher [Pokemon Catcher SVI], Grass Energy [Grass Energy SVE], Water Energy [Water Energy SVE], Master Ball [Master Ball TEF], Pokémon Fan Club [Pokémon Fan Club P4]. Among unselected vendor files, the only `fullName` that exists in the legacy runtime set is **Great Ball RG**.

### 7.3 Overlap with the 116-card practice library

- **Shared exact `fullName`: 0.** Legacy runtime fullNames ∩ practice selected fullNames = ∅. No practice card can be loaded by the legacy `CardManager` without code/data changes, and no practice card implementation is shared with legacy.
- Shared plain names (different printings/implementations): **24** (verified by importing the 116 selected cards under Bun and comparing each `.name` with legacy runtime names). These are names only, not code reuse:
  `Crushing Hammer, Darkness Energy, Ditto, Dunsparce, Dusclops, Dusknoir, Duskull, Energy Switch, Fighting Energy, Fire Energy, Gardevoir ex, Grass Energy, Hawlucha, Kirlia, Lightning Energy, Metal Energy, Mewtwo ex, Psychic Energy, Ralts, Rare Candy, Shaymin, Super Rod, Superior Energy Retrieval, Ultra Ball`.
  - **Grass Energy reconciliation**: selected `GrassEnergyArt` (imported from `other-prints.ts`, `fullName` "Grass Energy SVE") inherits `name = 'Grass Energy'` from `GrassEnergy`; legacy has `Grass Energy BS`, `Grass Energy EVO`, and `Grass Energy RS`. A file-level static name scan that does not resolve inheritance misses it, yielding 23 names/111 distinct selected names; the runtime-resolved values are **24 names/112 distinct selected names**. Exact `fullName` overlap remains **0**.
  - Corrections from earlier notes: practice's `Black Belt's Training` is not legacy's `Black Belt`; practice's `N's ...` cards are not legacy's `N`; neither is an exact-name overlap. The vendor's `Great Ball RG` is the only vendor `fullName` shared with legacy, and it is **not** among the 116 selected practice cards.
- Practice's modern staples (Dragapult ex, Raging Bolt ex, Terapagos ex, Teal Mask Ogerpon ex, Iono, Boss's Orders, Lillie's Determination, Arven, etc.) are absent from legacy (verified: `Iono`, `Boss's Orders`, `Lillie`, `Arven` have no legacy fullName; legacy has `N NV`). This confirms the 116-card practice library is modern and does not rely on legacy card implementations.
- Implication: the two stacks share concepts and old names, not a usable card library. Reusing practice cards in a future server requires the vendor engine/card set (or porting the missing tags/mechanics into legacy), not merely importing legacy sets.

### 7.4 Stubs / disabled / TODO

- Fossil **Ditto** is disabled (index comments) and has two TODO comments for copied abilities/passive abilities (`ditto.ts:172,193`). It is the only explicit TODO found in `sets/common/server`; it is not registered.
- No other explicit "TODO/not implemented" card classes were confirmed. The earlier heuristic that flagged 8 empty-looking `reduceEffect` bodies was a false positive (matched helper boundaries); those cards have real logic. Do not list them as stubs.
- 741 of 861 cards have no dedicated effect test; no card-level oracle exists for them. Card implementation correctness (beyond FRLG/BW/Jungle samples) is **[U]**.
- The legacy format names/contents are hand-defined and not standard-legal (e.g., `Standard` includes DP/OP9/HGSS/BW/SWSH); no rotation/release-date legality. Practice explicitly does not enforce rotation.

---

## 8. SimpleBot: Algorithm, Self-Play/Eval Harness, Limitations

**What exists**
- `SimpleBot extends BotAiFactory` (`packages/simple-bot/src/simple-bot.ts:8-25`) with default options: 14 tactics, 13 prompt resolvers, state scores, bot arbiter (`simple-bot-definitions.ts`). `createBotAi` returns `SimpleTacticsAi`.
- Decision loop (`simple-tactics-ai.ts:22-96`):
  1. Find own player; if there is an unresolved prompt for the bot, resolve it with prompt resolvers in order (or cancel unknown prompts) (`:34-45,65-86`).
  2. If unresolved prompts remain for others, return (wait).
  3. On its own turn, try tactics in the fixed order: Evolve, PlayBasic, PlayFossil, AttachEnergy, AttachTool, UseDiscardAbility, PlayTrainer, PlayStadium, PlaySupporter, UseAbility, UseStadium, UseTrainerInPlay, Retreat, Attack (`simple-bot-definitions.ts:121-136`). It returns the first tactic that yields an action passing `isValidAction`; otherwise `PassTurnAction`.
- `isValidAction` constructs `new Simulator(state)` and dispatches the action merely to check legality (`simple-tactics-ai.ts:88-96`); it always clones state. Tactics/options use weighted state scores (hand, active, bench, damage, energy, tools, opponent, player, special conditions) to choose or score actions; `defaultStateScores` includes opponent deck/hand counts as numbers, not identities (`state-score/opponent-score.ts:9-18`; `player-score.ts:25`).
- Bots receive the **full unsanitized `State`** (see L-01/L-03 and §8.2); `BotGameHandler` calls `this.ai.decodeNextAction(state)` on every state change (`server/src/game/bots/bot-game-handler.ts:22-34`).
- It is greedy/one-action-at-a-time with simulator validation. No MCTS/tree search, neural net, trained model, learned value, experience buffer, or training loop exists in the 52 simple-bot source files or its dependencies. `common`'s `Simulator` + `BotArbiter` only simulate a candidate action; the real server `Arbiter` uses random flips/shuffles. Defaults for bot simulation: `flipMode: ALL_HEADS`, `shuffleMode: NO_SHUFFLE`, `flipResults: []` (`simple-bot-definitions.ts:99-103`); this can mask random outcomes.
- Bot unit tests: 7 spec files, all prompt-resolver specs (44 specs); no tests for tactics choice, state scores, or full SimpleBot play.

**Self-play / evaluation harness**
- `BotManager` registers bot factories (init registers `SimpleBot('bot')`), schedules bot-vs-bot games via `BotGamesTask` (`server/src/game/bots/bot-games-task.ts`), and creates/uses DB bot users with default password. `BotClient.loadDeck` selects a random valid deck (`bot-client.ts:93-110`); tasks pick random bots and shuffle deck positions. Games go through the normal `Game`/`MatchRecorder` path and update rankings; action delay is 250 ms (`config.ts:61`). Bot-vs-bot scheduling is **disabled by default** (`botGamesIntervalCount: 0`, `config.ts:63-65`; `init.js` does not change it).
- There is **no** dedicated evaluation harness: no win-rate report, Elo/arena, fixed-seed evaluation, scenario suite, benchmark command, or dataset/training export. `MatchRecorder`/rankings are a production scoreboard, not an ML eval. The only reproducible verification vehicle is the sets/common/simple-bot unit tests. A benchmark of legacy was not run.
- Fairness concern: because the bot AI receives full state, any future bot policy (or a modified SimpleBot) could use opponent hand/deck identities; current SimpleBot's opponent score uses only counts, so the built-in heuristic does not currently appear to exploit identities, but the API makes it possible. Bot-vs-bot self-play is symmetric (both see all), so it would not expose strong hidden-information play and is not equivalent to human-information self-play. This must be fixed before using bot games as training/eval data.
- Server bot game creation may bypass invitations? Not in scope here; bot-vs-bot uses `BotClient.createGame` with both bots.

**Capability verdict for P0/P1**: SimpleBot is a usable **legacy-format baseline opponent** for rule/engine tests, not an evaluation-capable or training-capable agent. It is not compatible with the modern vendor card set; vendor has no bot. The missing evaluation harness, unseeded RNG, and bot full-state access are blocking for P2/P5.

---

## 9. Performance-Relevant Design and Known Risks

No legacy performance measurements (actions/s, full games, state-copy cost, memory) were taken; those remain **[U]**. The following are design-level risks from static analysis:

1. **All-client fan-out on every state change** (L-03): `Game.onStateChange` → `Core.emit` for every connected client, including spectators and unrelated users; each `GameSocket.onStateChange` deep-clones + serializes + base64-encodes per recipient, and `CoreSocket.onStateChange` builds/diffs gameInfo. Cost scales with state transitions × connected clients, not participants. This is both a security and scalability problem.
2. **Serialization hot path**: `StateSerializer.serialize` uses a linear `refs.find` per object (O(objects²); `state-serializer.ts:39-69`); `deserialize` rebuilds known-card objects with `knownCards.find` per card name (`:161-175`, O(names × knownCards), known cards = 861); `deepClone` uses a linear `refMap.find` per object (`utils.ts:55-81`, O(objects²)). Every update, every client, every bot simulation and `Simulator` construction pays these costs. `getCardByName` deep-clones a card per lookup; deck validation constructs `DeckAnalyser` and looks up each deck card (e.g., 60 lookups per `DeckAnalyser` creation) — observed in source, not benchmarked.
3. **Replay recording**: every state change with `recordingEnabled` (default) serializes the full state and a JSON diff into the in-memory `Replay`; `Replay.appendState` runs synchronously inside the game update path (`match-recorder.ts:22-33`; `replay.ts:64-95`). gzip happens only at match end (`replay.ts:98-145`), so in-progress memory grows with every state change. `indexEnabled:false` in `MatchRecorder` means replay jumps seek by applying all diffs sequentially (`replay.ts`). Finished replays are stored as blobs in `Match`/`Replay` and can be large (config `replayFileSize` exists for saved replays; match recording itself isn't gated by that).
4. **Bot cost**: candidate-action validation and scoring build full-state `Simulator`s; a 14-tactic turn with multiple actions can perform many full-state clones/serializations on the single Node event loop; per-game bot decision latency includes `actionDelay=250ms`. Could block other games during heavy games; no worker isolation.
5. **Card text/scan startup**: startup can serially download many missing scans from a third-party host before listening; if the host is slow/unavailable, startup is delayed/fails (L-12). Once scanned, static serving; no CDN/encoding caching analysis here.
6. **Single process / memory**: all game state, logs, replays, and bot states live in one Node process; `State.logs` grows for the game's duration; replays keep every state diff; no horizontal scale story or backpressure. `Scheduler` background jobs (ranking decay, cleanup, bot games) run on the same event loop.
7. **DB access pattern**: `synchronize:true` at startup can be slow/destructive on schema drift; no migrations/indexes were audited. Match history queries (`profile.ts:53-59`) paginate; leaderboard queries not reviewed. Ranking calculation/updates in a transaction at match end (`match-recorder.ts:77-87`) can contend under load. 
8. **RNG**: unseeded `Math.random()` in Arbiter prevents reproducible training/eval and exact action-stream replay. However, recorded replay playback from stored state diffs is deterministic; replay generation from actions/seeds is not available.
9. **Client**: state payload includes full `cardNames` (L-02) and is base64-encoded without application-level compression; base64 adds ~33%. Play bundle initial 8.71 MB raw (dev build); Angular dev build is not a production size measure.
10. **Module/build**: no CI; vendor fork not type-checked; legacy tests need common compiled first; native `sqlite3` install scripts needed for runtime; default MySQL deps mismatch (L-11) will fail; npm mirror issues are environment-specific.

---

## 10. Prioritized Recommendations / P1 Seeds

1. **Stop the leaks before any networked play/training**: remove unsanitized `game:join`/`getState` responses (return sanitized, player-specific views); scrub/replace `state.cardNames` in wire payloads (use server-issued card IDs/indices or per-observation card tables); restrict state broadcasts to game participants (or public-spectator fields only); enforce prompt ownership in `resolvePrompt` and game membership on all game events; add tests that assert hidden cards never appear in payloads.
2. **Rebuild the action/observation boundary**: define `Observation` (own hand/deck/prizes, public board, legal actions) and `Action` APIs separate from full `State`; make bots/LLM/tools consume only observations. Add an explicit `--spectator`/admin view if needed.
3. **Fix auth and access control**: require a strong operator-configured secret (no default), use HMAC or better, add constant-time compare, revocable sessions, token in a secure header/WS auth message (not query), TLS/reverse-proxy baseline; replace unsalted MD5 with argon2/bcrypt/scrypt; make reset tokens unpredictable, short-lived, rate-limited, persisted or server-side, and enforce a real password policy; disable open registration/bot-login by default or document secure setup; fix `/v1/replays/match/:id` and game log/stat endpoints to require ownership/participation; audit messages/avatars/ranking endpoints.
4. **Persistence/ranking integrity**: server-authoritative rules/recording/time limits; define ranked vs casual; validate `gameSettings`; persist in-progress games if resume/spectating is needed; define disconnect policy and decide whether aborted games affect rankings; add DB integration tests and migrations (turn off `synchronize` in production).
5. **RNG/determinism**: inject a seeded PRNG through server, arbiter, bot simulator, and bot-vs-bot scheduler; record seeds/actions for reproducible episodes; add a replay test that reconstructs states.
6. **Server/runtime fixes**: resolve DB defaults (mysql2 or sqlite-only with optional mysql2), add CI (install, compile, tests, play tests with headless Chrome/no-sandbox, security tests), and provide an offline startup mode (`--no-scans` or pre-seeded scans) with startup timeout. Add rate/size limits to sockets/game actions.
7. **Engine consolidation for modern cards**: choose vendor's modern engine/card set as the forward rules base (modern tags/stages/rules); port a small set of legacy tests for regression; make vendor type-checkable/self-contained (add package/tsconfig, fix missing imports); port only necessary legacy sets.
8. **Bot/eval**: build an observation-only agent interface; keep legacy SimpleBot as a legacy-rules regression opponent; build a fixed-seed full-game/eval harness with win-rate and per-scenario metrics; do not treat bot-vs-bot rankings as training data until state isolation and RNG are fixed.

---

## 11. Reproducibility Appendix

### 11.1 Isolated copy and install

```bash
# copy made from the repo (no node_modules/.git) to avoid modifying the workspace
# /tmp/ptcg-legacy-audit was used for all runs
cd /tmp/ptcg-legacy-audit
npm ci --ignore-scripts --no-audit --no-fund \
  --cache /tmp/ptcg-npm-cache3 --registry=https://registry.npmjs.org/
# -> added 1894 packages in 20s, exit 0 (20.55 s wall)
```

Failed attempts (documented above): `npm ci --ignore-scripts` (EPERM, default cache), and with `--cache /tmp/ptcg-npm-cache` (E451, Tencent mirror `@angular/language-service`).

### 11.2 Test/build commands run

```bash
cd /tmp/ptcg-legacy-audit
npm test -w packages/common          # 243 specs, 0 failures
npm run compile -w packages/common   # exit 0
npm run compile -w packages/sets     # exit 0
npm test -w packages/sets            # 516 specs, 0 failures
npm run compile -w packages/simple-bot
npm test -w packages/simple-bot      # 44 specs, 0 failures
npm run compile -w packages/server
npm test -w packages/server          # 35 specs, 0 failures
npm test                             # placeholder, exit 1
# lint, all exit 0:
npm run lint -w packages/common
npm run lint -w packages/sets
npm run lint -w packages/server
npm run lint -w packages/simple-bot
# play:
npm run build -w packages/play       # exit 0, 20.8 s build, 8.71 MB initial
CI=true npm test -w packages/play -- --watch=false --browsers=ChromeHeadless
#   exit 1: bundle compiled, Chrome could not start (sandbox)
CI=true npm test -w packages/play -- --watch=false --browsers=ChromeDocker
#   134 executed, 131 success, 3 failed (ActivatedRoute provider errors)
# server bootstrap attempt (install-dependent failure; native sqlite3 skipped):
node start.js                        # failed: sqlite3 native binding missing
```

Logs: `/tmp/audit-*.log` (test/build/lint), `/tmp/ptcg-legacy-npmci*.log` (install), `/tmp/audit-play-test2.log` (ChromeDocker Karma run). Test files: 267 spec files / 972 executed specs (838 Node specs all pass; 134 Karma specs, 3 fail).

Runtime card count command (isolated copy, after compiles):

```bash
cd /tmp/ptcg-legacy-audit
node -e "require('./init.js'); const c=require('@ptcg/common'); const a=c.CardManager.getInstance().getAllCards(); console.log(a.length, ...)"
# 861 cards; 861 unique fullName; 581 unique name; 639 Pokemon / 181 Trainer / 41 Energy; 15 set codes
```

### 11.3 Workspace hygiene

- `git status --short` before this file: pre-existing practice changes (`package.json`, `packages/play/src/practice-editor.ts`, `practice/*`; untracked `MASTER_PLAN.md`, `docs/`, `practice/*`, `scripts/`). HEAD `ed70157b` adds practice UI files under `packages/play` (11 files, +615/-7); `packages/common`, `sets`, `server`, `simple-bot` were not touched by that commit's play integration.
- I added only `docs/audit/legacy.md`; `/tmp` artifacts are disposable. No `node_modules`/`dist` were installed into the repo.
- Team artifacts currently in `docs/audit/`: `benchmark-p0.json` (practice baseline). Root `MASTER_PLAN.md` is untracked and supplied during this audit.

### 11.4 Remaining unknowns (must be resolved before claiming P0 complete)

- Native DB runtime (sqlite3 build, TypeORM schema, MySQL with mysql2) and replay blob round-trip. The observed `node start.js` failure was install-dependent (native binding skipped); retry with lifecycle scripts enabled and pre-seeded scans. L-11's config/dependency mismatch remains statically verified but MySQL runtime-untested.
- Actual legacy throughput/copy-cost/memory (no benchmark run).
- Full response/authorization matrix for messages/rankings/avatars/cards controllers (decks/profile reviewed; sockets reviewed).
- Runtime exploit reproduction of L-01–L-08 (all are static; no server process was run because sqlite native build was skipped — an install-dependent limitation). 
- Correctness of the 741 untested cards; play UI behavior; Angular e2e; production/cordova builds.
- Whether the 3 Karma failures exist on the parent commit (they are independent of practice files by inspection, but not re-run).
- Vendor `tsc` buildability and downstream licensing review (NOTICE says not independently audited).

---

*End of `docs/audit/legacy.md`.*
