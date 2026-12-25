# P0 Engine Audit — `practice/vendor`, registry, `Match` wrapper

- Auditor: `engine-auditor` (teammate), for the P0 repository audit.
- Date: 2026-12-25. Host: macOS arm64, Apple M1 Max (10 logical CPUs, 32 GiB), Bun 1.3.14.
- Scope: `practice/vendor/**` (vendored RyuuPlay/PTCG engine fork), `practice/registry.ts`, `practice/library.ts`, `practice/match.mjs`, `practice/review.mjs`, relevant tests, and the parts of `practice/server.mjs` needed to verify the observation boundary. `practice/chat.mjs`/`seat.mjs` are covered only where they touch hidden information.
- Method: static reading with `file:line` evidence, plus ad-hoc probes in `/tmp` (Bun) and the shared benchmark artifact. No product code or configs were modified. Only this file was written.
- Evidence labels used below: **[V] verified** = executed and observed; **[S] static** = read from code/config, not executed; **[U] unknown/unverified** = not established.
- The shared benchmark data is in `docs/audit/benchmark-p0.json`; the script is `scripts/benchmark_p0.mjs` (run `bun scripts/benchmark_p0.mjs`). I did not rerun that full benchmark, but my smaller independent probes were consistent (see §9).

Document status at audit time: `MASTER_PLAN.md` was supplied untracked at the repository root during the audit (I read it, incl. §6 P0 and §7 P1); `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` were still absent. `docs/audit/benchmark-p0.json` exists. P0 exit criteria require every capability to be labelled verified/missing/unknown and a reuse-vs-refactor boundary to be stated; this note marks evidence, and §12 proposes the boundary and P1 slicing.

---

## 1. Bottom line

1. **The rules engine itself is independent of LLM, UI, and network. [V]** `practice/check.test.mjs` runs the engine through `Match` with no server, Codex CLI, or network. The vendored tree contains no `fetch`/HTTP client, no child-process spawning, and no LLM calls; its only `node:` import is `node:zlib` in the unused `Replay` class. Legacy `config.ts` URLs are only referenced by unused logger/scheduler modules. The LLM is an optional practice opponent through `practice/server.mjs`/`chat.mjs`, not a dependency of rule execution.
2. **The engine can execute the 116-card pool without an LLM, but it is not a rule-versioned simulator. [V/S]** Cards, setup, prompts, turn legality, KO/prize logic and most of the modern mechanics exist. There is no declared rules version, and no format legality (rotation, ban list, errata) enforcement. First-turn rules are partly hard-coded and one `Rules` field is dead. Most of the 116 cards have no dedicated test, and only 81 setup/pass pairings + a subset of effect scenarios are covered.
3. **Practice replay is deterministic for player observations, but not seeded and not bit-for-bit for the full state. [V]** All `Math.random` calls reached during an action are replaced by a private crypto-derived tape recorded in `history[].rolls`; replaying the tape reproduces the views exactly (probes: full pass-only game and Iono-heavy game). However there is no seed input, `Date.now` enters `State.logs` timestamps and `GameStatsTracker.__uniqueId`, and the tape only covers `Math.random`. The full state serialization differs after a delayed replay even while both player views are equal.
4. **Player observation isolation is implemented only in the practice wrapper. [V/S]** `Match.view`/`question` are a careful per-seat projection. The vendored `StateSerializer` and `Replay` serialize the **entire** full-information state (both hands, deck order, prize identities, logs) and must not be exposed to a player/LLM; practice does not use them. There is no `Observation`, `InformationHistory`, or `legal_actions` API in the engine.
5. **Server-side action validation is layered but incomplete as an action interface. [V/S]** `Match.decode` + prompt `validate`, and engine reducers, reject many illegal actions; but `Store` itself only live-validates a subset of prompt types, and `Match.view.playable` lists only playable hand cards, not the full legal-action set (attack/power/retreat/stadium/pass). There is no legal-action mask and no fuzz/10k-game validation.
6. **`quick` mode contains a hard-coded, deck-specific seat-2 setup heuristic. [V/S]** It always chooses first (if it wins the flip), picks starters using a Chinese-title regex, and skips post-mulligan bench placement. It is not an AI/policy; the served table defaults to `quick=true`. This biases setup in the default practice and any benchmark that uses the default wrapper.
7. **A P0 performance baseline exists. [V]** Pass-only lower-bound throughput, setup, view, clone, serialization, replay and memory are in `docs/audit/benchmark-p0.json`. It is a pass-only baseline, not competitive play; 10k random games, memory-per-live-environment, and multi-environment throughput are missing.

### P0 checklist mapping (see §12 for recommendations)

| P0 item (`MASTER_PLAN.md:122-130`) | Status | Evidence |
|---|---|---|
| Card/rule coverage inventory | **Partial — verified count/static implementation; correctness and official rule coverage unknown** | §7. 116 registered cards; all non-vanilla registered cards have `reduceEffect`; no per-card tests; special conditions untested. |
| Rules execution without LLM/UI/network | **Verified** | §2. Standalone tests pass; no network/LLM in vendor. |
| Game state and action enumeration | **State: verified; action enumeration: missing** | §3, §6. Full `State`/zones exist; no `legal_actions`; `playable` is hand-only. |
| RNG mechanism | **Verified sources and tape; missing seed/version control** | §4. `Math.random` tape works; no seed; `Date.now` leaks into state. |
| State copy / serialize / restore | **Partial** | §5. `deepClone` and full-state serializer work at stable points; in-progress prompts cannot be restored without the Store callbacks; practice restores by history replay. |
| Deterministic replay | **Verified for views; not bit-exact for full state; not seeded** | §4. Probes + benchmark (0 view mismatches). |
| Full state / player observation isolation | **Partial: practice view verified; engine-level observation model missing; vendor serializers unsafe** | §6. Log-ID metadata leak; `isSecret` partial; no `Observation`; no same-observation adversarial tests. |
| LLM input isolation | **Verified for engine; practice LLM gets its own seat view** | §2, §6. `chat.mjs` uses `table.view(2)` for the opponent model (its own hand), not the player's. |
| Replay format, tests, known bugs | **Format exists; versioning missing; baseline tests pass; gaps listed** | §5, §11. Two formats (practice history tape; vendored full-state gzip/JSON diff). |
| Benchmarks (actions/s, games, clone, memory) | **Baseline verified; saturation/10k games missing** | §9. `benchmark-p0.json`; pass-only caveat. |
| First deck / rules version / supported list / hardware budget | **Supported list + presets exist; rules/format version missing; hardware budget missing** | §8. 9 presets, 116 supported names; no rule version pin; environment recorded but no budget. |

---

## 2. Entry points, architecture, and LLM independence

**Layering [S]**

- `practice/core.ts` re-exports `./vendor/game`, `Arbiter`, and the 116 `cards` from `registry.ts`.
- `practice/library.ts` defines the set in `CardManager`, maps Chinese titles/effects, validates the 9 presets at module load, and exposes `Match`-facing metadata (`library.ts:89-102`).
- `practice/registry.ts` imports 111 `C*` classes + `MeowthCN`, `IceSnorunt`, `IronBundle`, `Shaymin`, `Pokegear30`; `cards` array at `registry.ts:117-233` has 116 instances, 116 distinct `fullName`s. **Verified** via `bun -e ...cards.length` → `116 116`; `C97` is absent.
- `practice/match.mjs` wraps the engine `Store` in a game lifecycle, view projection, action decoder, deterministic tape, quick setup, checkpoints and review hooks (`match.mjs:212-436`).
- `practice/server.mjs` is the HTTP/local UI and optional Codex-chat host, not part of rule execution. `practice/review.mjs` rebuilds a player-view review by replaying history.
- No `GameHandler` class exists in the vendored tree (grep: zero hits). Only `StoreHandler { onStateChange; getPlayerCoinId? }` (`vendor/game/store/store-handler.ts:3-9`), `StoreLike` and `Store`. The upstream network/game handler/server and sanitizer are not part of this fork. This is consistent with `practice/README.md:57` ("未启动该项目的网络服务。对入口做了精简").
- Engine structure: `State`/`Player`/`CardList`/`PokemonCardList`/`Rules`/`GameSettings`; actions (`AddPlayerAction`, `PlayCardAction`, `AttackAction`, `UseAbilityAction`, `UseTrainerAbilityAction`, `RetreatAction`, `PassTurnAction`, ...); synchronous `Store.reduceEffect` pipeline; cards call `store.prompt(state, prompt, callback)`; `Arbiter` resolves automatic prompts (shuffle/coin); `Store` stores pending `promptItems`/`waitItems` callbacks. `State.prompts` stores prompt objects, but continuation closures live in the Store, not in `State`.
- Entry points for the engine in this repo are therefore imperative: construct `Store` or `Match`, dispatch actions, resolve prompts. There is no `GameEngine.reset/step/observe/legal_actions` implementation matching `MASTER_PLAN.md:140-160`.

**GameSettings/rules [S, verified by defaults]**

- `GameSettings` defaults: `format = Format.STANDARD`, `rules = new Rules()`, `timeLimit=1200`, `recordingEnabled=true`, sandbox switches false (`vendor/game/core/game-settings.ts:5-23`). `State.gameSettings` is initialized to a new `GameSettings` (`vendor/game/store/state/state.ts:55`).
- `Match` creates `new G.Store({onStateChange(){}})` and does not set `gameSettings`, so the default `STANDARD` label and default rules apply. `Match.restore` mutates only `state.rules.firstTurnUseSupporter = false` (`match.mjs:225-226`). That field is dead (§8).
- `GameSettings.recordingEnabled` is not read anywhere in the vendored tree (grep), so it does not drive replay in this fork; `timeLimit` likewise is not enforced by the engine here.

**LLM / network independence [V/S]**

- Vendored grep for `fetch(`, `http://`, `https://`, `openai`, `codex`, `chatgpt`, `api_key`, `node:http`, `node:net`, `axios`, `child_process`, `Bun.spawn`, `process.env` found: `config.ts` URL constants; one documentation URL in a comment; no runtime network/spawn/LLM code. `config.ts` is imported only by unused `utils/scheduler.ts` and `utils/logger.ts`, which have no importers.
- Only `node:` import in vendor: `node:zlib` at `vendor/game/core/replay.ts:1`.
- `practice/chat.mjs` integrates the Codex CLI; `practice/server.mjs` hosts it. The engine tests run without either. The optional opponent LLM is given `table.view(2)` (its own seat) via `chat.mjs` `getPrivate`, and public info via `getPublic` (`chat.mjs:46, 111-117, 176`); the player's seat-1 hand is not passed during play. After completion, the review endpoint and `getReview` expose the player-perspective review, by design for post-game analysis (see §6 cross-boundary note).

**Bots/simulator [S]**

- `vendor/game/bots/bot-arbiter.ts`: automatic shuffle/coin policy; default `flipMode=ALL_HEADS`, every 10th flip is inverted (`:69-77`); random modes use `Math.random`.
- `vendor/game/bots/simulator.ts`: `Simulator implements StoreHandler`; wraps a `Store`; requires no unresolved prompts (throws `ERROR_SIMULATOR_NOT_STABLE`, `:17-20`); deep-clones state (`:23`); handles automatic prompts from `BotArbiter` (`:47-57`).
- `Simulator.clone()` calls `new Simulator(this.store.state)` without forwarding `botArbiterOptions`, so clone loses configured flip/shuffle modes (`simulator.ts:26-28`).
- No `SimpleBot`/bot entrypoint exists; `bots/simple-bot/` has only `simple-tactics/simple-tactics.ts` and `state-score/*`. `attack-effect.ts:1` imports only `getCardTarget` from simple-tactics. `simple-tactics.ts` imports `SimpleBotOptions` from a non-existent `../simple-bot-options` (type-only, so Bun erases it), confirming the bot layer is incomplete/unshipped. **Not used by `practice`** (no references outside vendor); bots are not exported from `vendor/game/index.ts` (direct-path imports only). `BotArbiter`/`Simulator` RNG is outside the Match tape.

---

## 3. State model and information surface

**Full state [S, verified via serializer probe]**

- `State` (`vendor/game/store/state/state.ts`): `rules`, `prompts`, `phase`, `turn`, `activePlayer`, `winner`, `players`, `skipOpponentTurn`, `lastAttack`, `playerLastAttack`, `isSuddenDeath`, `benchSizeChangeHandled`, `gameSettings`, `abilityLockOrderCounter`, `promptControllerId`; `gameSettings` at `:55`.
- `Player` (`vendor/game/store/state/player.ts`): `deck`, `hand`, `discard`, `lostzone`, `stadium`, `supporter` (alias `playZone`), `active`, `bench[5]`, `prizes[6]`, plus turn/effect markers, `gameStats`, play locks, etc. (`:25-46`). All are full card objects, including deck order and prize contents.
- `PokemonCardList` extends `CardList`: `cards` (stack incl. attached energy/tools), `damage`, `hp`, `specialConditions`, `poisonDamage=10`, `burnDamage=20`, `confusionDamage=30`, `pokemonPlayedTurn`, `sleepFlips`, `boardEffect`, `hpBonus`, `tools`, `energies`, etc. (`pokemon-card-list.ts:43-81`).
- `CardList`: `isPublic=false`, `isSecret=false`, `faceUpPrize=false` (`card-list.ts:18-22`); `player.prizes` are created with `prize.isSecret=true` and setup slots also get `isSecret=true` during setup (`setup-reducer.ts:617-643`, `:83-93`). `isSecret` is set false when setup reveals in-play Pokémon (`setup-reducer.ts:567-573`). However this flag is only a partial marker: hidden zones such as hand/deck are not comprehensively marked, and after setup `isSecret` is not set true for most hidden prompt options. The authoritative isolation in this repo is `Match.view`, not `isSecret`.
- `GameStatsTracker` mutates the state with `__uniqueId` strings and stats maps (`player.gameStats` in `player.ts:272`; unique id at `game-stats-tracker.ts:176-180`). This is full state, not observable by players.

**`Match.view` projection [V/S]**

`view(seat)` (`match.mjs:411-436`) returns only:
`ids`, `turn`, `phase`, `winner`, `myTurn`, `active`, `question`, `me`, `other`, `playable`, `log`.

- `board()` (`match.mjs:23-50`): own hand = titles; opponent hand = count; deck/prizes = counts; discard/stadium/played public; slots null if `slot.isSecret && !own`, otherwise `{key, hp, damage, stack, attacks, powers, conditions}` where `stack` includes attached energy/tools. No lost zone is exposed at all (also true for own view); this is a UI/observation gap for the 116-card pool if a card ever uses lost zone (none in current pool appear to).
- `view` builds `log` from `this.log` (the wrapper log), not `state.logs`; filters `only` to the seat, then takes the last 90, and re-emits global `id`s (`match.mjs:429-435`).
- `question()` (`match.mjs:53-169`) translates prompts. It hides setup slots (`:147`), uses `me` from `p.getPerspectivePlayerId()` (`:71`), derives choices with `blocked`/`matchesFilter`, and filters `isSecret` labels (`:127-141`). It exposes:
  - `q.values` (Select/Confirm-like option labels with values);
  - `Choose prize` labels as `奖赏卡 N`, count from prize zone (counts are public);
  - `q.targets`/`sources`/`destinations` with secret-slot filtering (`:143-165`);
  - `q.cost`/`q.energy` for `Choose energy` (own energy);
  - `q.hands` for `Show mulligan` (public mulligan reveal, §6);
  - `q.peek` for Pokegear (owner-only top cards, §6).
- `playable` is only `me.playableCardIds` intersected with hand index positions (`match.mjs:433`), i.e. which hand cards can be played; it is not a complete legal action set.

**Direct probes [V]**

- `StateSerializer.serialize` of a mid-setup state was ~45.9 KB; parsed payload included both full hands, both deck orders (top 5 shown), all 6 prize card identities, stats/logs. `JSON.stringify(m.view(2))` did not contain the opponent's hand or deck titles. This confirms the full-vs-view separation in principle and the exact danger of the vendor serializer.
- `Match.view(2)` keys: `ids, turn, phase, winner, myTurn, active, question, me, other, playable, log`; `other` keys: `name, deck, prizes, hand (number), discard, stadium, played, slots`. No history, rolls, full decks, or prize identities.
- 81-pairing test checks `typeof v.other.hand === 'number'`, prize counts, hand+deck+6+slots=60, setup draft concealed, and seat cannot answer another seat's prompt (`check.test.mjs:25-55`). `review` test checks player hand equality and no `'rolls'` substring (`check.test.mjs:254-268`).

**What is missing**

- No `Observation(player)`/`InformationHistory`: known deck top/bottom after search, prior peeks, shuffle invalidation, revealed hands, etc. are not modeled consistently. The Pokegear peek is reconstructed by a text/condition hack (§6), and other info effects (e.g. Hoothoot's reveal) only create ephemeral prompt/log events.
- No observation-level legal action encoding, no per-player sealed state, no "same observation, different hidden state" adversarial test.
- No schema version in the view/question/action/history protocols.
- `Match.view` does expose global log IDs (metadata leak, §6).

---

## 4. RNG, seeding, and determinism

**Complete RNG inventory [S/V]**

Reachable from a normal `Match` game:

1. `Arbiter.resolvePrompt` — deck shuffle and coin flip via `Math.random` (`vendor/game/core/arbiter.ts:23-48`; coin `:29`, Fisher-Yates `:47`). `Match.settle` installs `new G.Arbiter()` (`match.mjs:275`). **Verified** in probes: initial start row carried 119 rolls = 2×59 shuffle calls + 1 coin flip.
2. Card-level direct `Math.random`:
   - `Iono` hand shuffles (`set-paldea-evolved/iono.ts:59-60, 92-97`), registered as C12; **verified** in the Iono probe (each play row carried 23–89 rolls and replay matched).
   - `Snorunt` TWM random discard from opponent's hand (`set-twilight-masquerade/snorunt.ts:36-42`, registered as C74); **static**; RNG calls would be captured by the tape like Iono.
   - `attack-coin-reflip` prefab (`prefabs/attack-coin-reflip.ts:98,176`) and sandbox deck shuffle (`prefabs/deck-shuffle-animation.ts:30-40`) use `Math.random`, but no registered card imports `attack-coin-reflip` and the sandbox shuffle is only reached via sandbox actions — **not reachable from a normal Match**.
3. `GameStatsTracker.assignUniqueIdToCardList` — `Date.now()` + `Math.random()` (`game-stats-tracker.ts:176-180`). **Reachable in play**: a fixture Dragapult 200-damage attack produced exactly **1** `Math.random` call (the attack itself has no random text), created `__uniqueId` on the attacker, and recorded stats. The stats fields are not used by rules (`grep` shows stats reads only in tracker/state serialization); `view` excludes them. So it is a determinism/noise issue for full-state replay, not a competitive-decision input.
4. `Store.log` timestamps — `new Date().toLocaleTimeString('en-US', {hour12:...})` embedded in `StateLog.params` (`store.ts:247-252`). **Reachable**: turn draw/end logs call `store.log` on every turn (`game-phase-effect.ts:58,70,114`), and card effects such as Ultra Ball, Arven, Secret Box, Super Rod, Pal Pad and Earthen Vessel log too (grep: `set-scarlet-and-violet/ultra-ball.ts:51`, `arven.ts:74`, `secret-box.ts:117`, etc.). `State.logs` is written by `Store` and is not read by rule code; `Match.view` does not use it. It does cause full-state serialization differences.
5. `Match` itself uses only `node:crypto.randomInt(2**46)` to generate tape values (`match.mjs:3, 256-259`); no `Math.random` outside the override.

Not reached from `Match`: `BotArbiter`/`Simulator` (direct imports only, and no practice usage), server `randomBytes`/`crypto.randomUUID` (`server.mjs:19,22,38`), and unused logger/scheduler `Date.now` or `format/printing-release-date` `new Date` (no legality path).

**How the tape works [S/V]**

- `Match.act` creates `{seat, cmd, rolls: []}`, calls `reduce`; on any error it calls `restore()` and rethrows (`match.mjs:241-251`).
- `reduce` saves the original global `Math.random`, replaces it with a function that (non-replay) pushes `randomInt(2**46)/2**46` into `row.rolls` and (always) asserts `n < row.rolls.length` and returns `row.rolls[n++]`, then runs `apply`+`settle`, restoring `Math.random` in `finally` (`:253-267`).
- `settle` loops at most 250 resolutions; uses `Arbiter` for coin/shuffle, auto-answers `WaitPrompt`/`Show cards`/`Show mulligan` for both seats, and auto-answers setup prompts for seat 2 only in `quick` mode (`:274-321`).
- `apply` dispatches actions; non-answer actions assert no unresolved prompt, active player, `PLAYER_TURN`, and integer slot bounds; answers find the first unresolved prompt for that seat; `decode` validates result shape and calls prompt `validate` (`:326-409`, `:171-207`).
- `restore` constructs a fresh `Store`, resets log/checkpoints, and replays all history rows with the recorded rolls (`:224-233`). `rewind` is `new Match(..., history.slice(0,index))` (`:237-240`). The initial constructor with a non-empty history also replays; `new Match` calls `act(0,['start'])` only when history is empty (`:213-222`).
- Because `apply`/`settle` are synchronous, the global override cannot interleave with another Match's reduce in the JS event loop. The `Store` is not thread-shared. **The override is still process-global and fragile**: any new async/timer-based RNG, worker, or direct crypto/time-based decision inside those code paths would escape the tape.

**Determinism findings**

- **[V] View-level replay works.** Pass-only full game (`[9,1]`, quick): 96 history rows, 95 turns, 119 rolls in the start row; 14 sampled history prefixes checked every 7 snapshots — 0 mismatches; final full replay views equal. Iono-heavy game (`[1,2]`, quick): 117 history rows and 6 Iono plays, each play row carrying rolls (up to 23); a second run produced 5 Iono plays and up to 89 rolls in one play row. Both runs produced identical final views and log lines after replay. These cover both setup RNG and card-level RNG, not only deterministic passes.
- **[V] Full state is not deterministic across replays.** After a 1.2 s delay, `StateSerializer.serialize(m.s)` and the replay's serialization were not equal; `state.logs` timestamps were `11:43:09 AM` vs `11:43:10 AM`; both player views were equal. `GameStatsTracker.__uniqueId` embeds `Date.now` and is created on damaging attacks. If a consumer hashes/compares full serialized states or uses the vendor Replay's diffs as a determinism check, it will see false differences. Practice's tests and review compare views, not full states.
- **[V] No seed exists.** A new game's setup shuffle/coin outcomes come from fresh crypto values (`Math.random` → recorded tape); there is no API to create the same game from a seed without carrying the full history. `Match` has no seed parameter; `history` is the only reproducibility artifact. This does not meet `MASTER_PLAN.md:174` ("相同版本、种子、动作序列可重放") as written, although the tape satisfies an action-sequence replay after the first run.
- **[S] Roll-count check is one-sided.** Replay asserts that no *new* random call exceeds the recorded tape, but never asserts that all recorded rolls were consumed. If an implementation change removes a random call, replay would silently ignore the extra roll and could still pass view tests (or change outcomes without an RNG error).
- **[S] No rules/code version in the tape.** `history` has only `{seat, cmd, rolls}`; `review` adds `created`; neither records engine/rules version or a state hash. There is no schema version in `Match.view`, `question`, server state, or `Replay`. A replay after a code change is not guaranteed to be meaningful and has no explicit compatibility failure mode beyond `"无法重放随机事件"`.
- **[V] Match can catch direct action errors** by restoring and rethrowing; rejected actions are not appended (`act` pushes only on success, `:245-247`). The 81-pairing test confirms an opponent pass throws and leaves views equal (`check.test.mjs:36-39`).
- **`Match.apply`/`settle`/`reduce` are public methods.** Tests and probes call `m.apply`/`m.settle` directly (fixtures), bypassing the tape; that is fine for unit fixtures, but a production caller must use `act`/`rewind` to get determinism. The server does use `act` (`server.mjs:53, 185+`), `review` uses `reduce(row,true)` on a replayed copy.

---

## 5. Copy, serialize, restore, JSON patch, replay

**There are two different replay mechanisms [S/V].**

### 5.1 Practice mechanism (used by the app)

- Persistence/recovery unit is `history` (`{seat, cmd, rolls}`) plus deck ids/decks; no snapshots. `Match.restore` and `new Match(...)` rebuild by replaying; `rewind` replays a prefix; `review` replays history (`match.mjs:224-240`, `review.mjs:87-112`; server persistence `server.mjs:20-24, 33-38`).
- This is **restore-by-re-execution**, not full-state copy/restore. It avoids storing hidden state but costs O(history length) on construction, rejected actions, restart, and review; and it cannot restore an in-progress prompt without the engine re-creating it.
- `deepClone` is used internally by `Store` for rollback (`store.ts:337`), not by Match for checkpoints. `deepClone` (`vendor/utils/utils.ts:55-86`) preserves object prototypes via `Object.create(source)`, tracks references with `refMap.find` (linear search, `:72`), ignores `Card` instances, and does not handle Map/Set/private fields. `Card` objects are shared between original and clone. No Map/Set fields were observed in the State/Player/CardList model, but sharing Cards means clone isolation depends on Card immutability; the `CardSerializer` comments mention mutating `superType` for Pokémon-as-energy (`card.serializer.ts:84-93`), which would be a shared-Card hazard if such cards are added.
- **Verified** clone cost (my direct `deepClone(m.s,[Card])`, 200 iterations, mid-game state): 0.19 ms/clone; benchmark via `new Simulator(state)` reports 0.119 ms/clone because it also builds a Store (`benchmark-p0.json`). `deepClone`'s `refMap.find` is O(refs) per object → O(n²) in the number of cloned state objects; at the current state size this is small, but it is a scalability concern.
- `Store.reduce` creates the backup before every non-prompt action and restores it on a reducer error (`store.ts:336-357`). Prompt resolution (`reducePrompt`, `:261-317`) has no state snapshot; it validates only a subset live (below) and throws after removing prompt entries, so direct `Store` callers can be left with partially mutated state. `Match` always restores from history on any error.
- `Store.dispatch` handles `ResolvePromptAction` outside the normal `reduce` path (`store.ts:117-130`); `checkState` runs after all prompt callbacks are resolved.

### 5.2 Vendored full-state serializer / Replay (not used by practice)

- `StateSerializer` serializes `[state.players, state]` with custom serializers, reference tracking and `cardNames` (`state-serializer.ts:21-74`). **It includes every zone, full deck order, prizes, hands, logs and stats.** Our probe and `benchmark-p0.json` confirm both hands and all 6 prizes; benchmark payload ~45,799 bytes, serialize ~0.93 ms, deserialize ~8.76 ms.
- `deserialize` reconstructs cards by fullName from the static `StateSerializer.knownCards` (`state-serializer.ts:163-178`). `knownCards` is empty by default and is never initialized in `practice` (grep: only `setKnownCards` definition). **Verified**: after recording a Replay, `rep2.getState(0)` without setting known cards throws `GameError: Unknown card 'Dreepy TWM'`. This makes the vendored serializer/Replay unusable by a new consumer without setup work.
- `Replay` (`vendor/game/core/replay.ts`) stores full serialized states as diffs; `appendState` computes both a full serialization and a diff, skips diff `'[[]]'`, rebuilds all indexes on every append (O(n²)-ish), and stores `turnMap`. `serialize` gzips JSON, swapping `'`/`"` characters in diff strings (`:98-108`, `:129-131`); `deserialize` swaps back and optionally reproduces `prevState` and indexes (`:110-139`). It uses `node:zlib`, so it is Node/Bun-only and not browser-safe.
- **Verified round-trip**: I appended 26 full states from a pass game; packed replay was 4,868 bytes; after `setKnownCards` + `deserialize`, `getState(i)` for all 26 indices matched the saved state serializations (0 mismatches), including index-jump reads. These states were stable points (no unresolved prompts).
- `JsonPatch` (`vendor/game/serializer/json-patch.ts`) is a custom diff/patch used by Replay. The round-trip above exercises diff/apply/index logic at 26 states; it is not a general proof of patch correctness, and no tests for the serializer/Replay were found in `practice` (`check/chat/chs` tests do not cover it).
- **`State` alone is not enough to continue a pending decision.** Prompt callbacks are stored in `Store.promptItems`/`waitItems` (private runtime state, `store.ts`), not in `State.prompts`; `StateSerializer` serializes the prompt objects but not the Store closures. `Simulator` explicitly requires no unresolved prompts (`simulator.ts:18-20`). Therefore serialize/deserialize is only usable for **stable** states (after all decisions resolved) unless a P1 pending-decision representation and callback reconstruction are added. This is the main reason `Match` restores by replay rather than by state snapshot.
- `Simulator.clone()` loses `botArbiterOptions` (above) and `Simulator` is not exported through the main index; it is suitable for a future search rollout only after fixing those and adding pending-decision support.

**Copy/serialize/restore bottom line:** [V] full state can be deep-cloned/serialized/round-tripped at stable points if known cards are supplied; [S/V] practice never uses those paths for Match restoration; [S] in-progress prompt continuation cannot be serialized/restored today; [V] no snapshot-based restore and no seed; determinism is via history+rolls. The vendor `Replay` format is full-information and not a drop-in for the P1 hidden-information goal.

---

## 6. Hidden information and observation boundary

### 6.1 What the practice layer gets right [V]

- `Match.view` hides opponent hand identities (count only), deck contents/order (count only), prize identities (count only), face-down setup slots (`null`), and never exposes `history`/`rolls`/full state. Own hand is titles; own deck/prizes are counts (own prize identities are correctly hidden).
- The client/LLM protocol (`seat.mjs` + server) uses `view(seat)`; `/api/state` returns `view(seat)`; `deckLists` are added only for seat 1 (`server.mjs:26-30`). `publicBoard` for normal chat is `view(2)` with hand reduced to length and only public logs (`server.mjs:41-49`).
- `review` is built from the seat-1 view, only after a winner exists (`review.mjs:87-112`), filters logs to `only=0/1` (`:98-101`), and never copies history/rolls into output. Test asserts no `'rolls'` (`check.test.mjs:268`).
- Setup privacy test: the non-active seat sees `question=null`, cannot answer another seat's prompt, and sees all opponent slots null during setup (`check.test.mjs:46-55`).
- `State.logs` full turn/draw/card-name logs are **not** used by `Match.view`; `Match` keeps its own public/private log. Full-state serializer leaks these logs, but practice does not send it.

### 6.2 Leaks and edge cases

1. **Global log IDs leak metadata (verified [V]).** `view` adds `id = index+1` before filtering (`match.mjs:429-435`), then removes `only`. IDs are global, so after filtering the visible sequence has gaps wherever the other seat has a private log. Probe (Pokegear on seat 1): full log had 6 entries; seat 1 visible IDs `1,2,4,5`; seat 2 `1,2,3,5,6`; the private entry (`展示 · 奇树` to seat 2) is hidden in content but its existence/timing/count is inferable from the gap. In the same probe both players' mulligan hands were logged to both seats (public reveal, duplicate log entries with different IDs). Content is not leaked by this mechanism; metadata is. Prompt IDs (`q.id`) are also global and could reveal prompt-count metadata (low impact). P1 should not reuse global IDs in observations.
2. **`q.hands` — Show mulligan is public [S/V].** `ShowMulliganPrompt` carries both mulligan hands; the engine creates prompts for both players and `Match.settle` logs the names to each prompt's owner (`settle:287-292`). Probe saw identical mulligan reveal text in both seats' logs. This matches the public mulligan reveal; not a leak, but the log copies are duplicated. There is no card in the pool that calls `ShowMulliganPrompt` for a secret hand.
3. **`q.peek` — Pokegear special case [S/V].** `Match.question` reveals all `list` titles whenever the prompt is `Choose cards`, not secret, and `me.supporter.cards` contains `Pokegear SVI`, with `list.length <= 7` (`match.mjs:92-100`). In the probe the Pokegear prompt had `peek=7` and only 1 matching choice, correctly showing the owner all 7 top cards. This is a string/environment-sensitive reconstruction of "look at top 7", not a general observation model. It is safe for the current pool because Pokegear's own prompt is the only `Choose cards` prompt created while it is in the supporter zone and its cleanup (`finalizeTrainerCleanup` waitPrompt) runs before another action; but a future card or nested prompt while Pokegear is still in play could over-reveal cards to its owner. It does not reveal cards to the opponent, since the opponent has no question or peek.
4. **`q.choices` filtering [S].** Choices omit `blocked` entries and non-matching search targets (`:127-141`), which is correct for deck/hand search. Labels use `背面 N` only when `o.isSecret` is true; no caller in the pool sets `isSecret: true` for a hidden selection. `isSecret` is a latent safety feature only. Static grep of all prompt constructors in the vendored sets found no prompt reading `opponent.hand`/`opponent.deck`/`opponent.prizes` except Hoothoot's `ShowCardsPrompt(player.id, ..., opponent.hand.cards)` — that is the card's printed "your opponent reveals their hand" public reveal, delivered to the attacker only, not the opponent's observation. `ChooseCardsPrompt`/energy/damage prompts target the acting player's own zones or the opponent's public active/bench (e.g. `attack-effects.ts:754` style opponent.active prompts). No hidden-zone prompt was found in the 116-card pool.
5. **`isSecret` is not comprehensive [S].** Only setup slots and prize piles are marked in setup (`setup-reducer.ts:83-93, 617-643`); the engine's `isSecret` does not mark opponent hand/deck/lostzone as a general rule. `Question`'s secret branch (`:127-141`) is therefore not a reliable general privacy mechanism. Practice privacy depends on hand-built field selection in `Match`.
6. **Full-state serializer/Replay leak everything [V/S].** `StateSerializer` payloads contain both hands, deck order and prize identities (§5); `State.logs` includes draw/put-in-hand messages and timestamps; `GameStatsTracker.__uniqueId` is included. `docs/audit/benchmark-p0.json` itself records the warning "full state includes both players private zones; never send this payload to a player or LLM." There is no sanitizer in the vendored tree; the upstream network handler that may have sanitized is absent. Any new service must use `Match.view`/a new `Observation`, not `StateSerializer`.
7. **Post-game boundary note (not engine) [S].** `/api/review` accepts either seat once `table.view(seat).winner` is set and returns the review archive, which contains player-view hands/steps (`server.mjs:97-108`; `review.mjs:87-112`). This is intended for post-game analysis (the Codex opponent is told to use the review), but it means the seat-2 process can read the player's private review after the game. It is not a during-play leak. Also `seat` auth token and the cached `table` (with full `history`/rolls and decks) are stored under the local `.local-<port>/` directory (`server.mjs:19-24, 208`); filesystem access is local. Platform auditor should decide if these are acceptable.
8. **No same-observation adversarial test [U].** There is no test that varies opponent hand/deck/prize contents while keeping the same player observation and asserts identical observation/legal-action encodings. The 81-pairing test only checks counts/zones; it does not compare two hidden states with equal views.

### 6.3 `Playable`/legality is not an observation-complete action interface

For a player, attacks, retreat, stadium use, ability/power use, and pass are not enumerated in `view`; only playable hand indices are. A P1 model needing a legal-action mask must derive it from engine reducers or a new engine API. This is a **missing capability**, not merely a UI limitation.

---

## 7. Legal actions, prompts, and server-side validation

**Action surface [S/V]**

`Match.apply` accepts: `start` (seat 0 only), `concede`, `answer`, `play`, `attack`, `power`, `trainer`, `reorder-hand`, `reorder-bench`, `retreat`, `stadium`, `pass`. Non-answer actions require no pending prompt, `s.players[s.activePlayer] === me`, and `phase === PLAYER_TURN` (`match.mjs:326-350`). `answer` requires an unresolved prompt owned by that seat and decodes it (`:339-350`). `reorder-*` are allowed any time for the owner and bypass the active-player guard because they return before the guard (`match.mjs:341-346` return dispatch directly); this is intended for hand/bench privacy/UI but is worth noting for any action-space API.

**Layers of enforcement [S/V]**

1. `Match.decode` (`:171-207`): requires `allowCancel` for null; boolean for Confirm; bounds/disabled for Select/values; `true` for Alert/Confirm cards/Show cards/Show mulligan/WaitPrompt; distinct non-negative integers for card/energy/prize lists; validates Choose pokemon targets against `question(p,s).targets`; validates Put damage targets and damage shape; validates energy/damage transfer targets; validates Choose prize/energy against choices; then calls `p.decode` and asserts `p.validate(result,s)`. `Choose attack` passes raw value to prompt decode/validate. This is a broad but wrapper-level check.
2. `Store.reducePrompt` (`store.ts:261-317`): live-validates only `AttachEnergyPrompt`, `MoveEnergyPrompt`, `DiscardEnergyPrompt`, `ChooseCardsPrompt`, `MoveDamagePrompt`, `RemoveDamagePrompt`, `PutDamagePrompt` (`:275-283`). Other prompt types (`ChoosePokemon`, `ChoosePrize`, `ChooseAttack`, `OrderCards`, `ChooseStartingPokemon`, `ChooseEnergy`, Confirm, Select, Show...) are not live-validated by Store; they rely on `Match.decode`/callbacks. Direct Store clients (including a future `legal_actions` rollout) would need their own validation layer.
3. Engine reducers enforce turn ownership, card playability, supporter limit, energy attachment, retreat cost, target/energy requirements, evolution timing, damage/KO rules, etc. (static reading of `play-card-reducer.ts`, `player-turn-reducer.ts`, `game-effect.ts`, `check-effect.ts`, `play-energy-effect.ts`). `Store` snapshots state for non-prompt actions and rolls back on error (`store.ts:336-357`); prompt errors are not snapshotted.

**Prompt shape [S]**

Prompts cover the expected decision families: ChooseCards, ChoosePokemon, ChoosePrize, ChooseStartingPokemon, ChooseEnergy, AttachEnergy, MoveEnergy, DiscardEnergy, MoveDamage, PutDamage, RemoveDamage, OrderCards, ChooseAttack, Confirm, Select, ShowCards, ShowMulligan, Wait, Alert, ConfirmCards, Shuffle, CoinFlip (the classes listed in `vendor/game/store/prompts/`, and `vendor/game/index.ts:34-61`). `question()` emits a UI-oriented schema (`id,type,message,allowCancel,min,max,damage,step,active,choices,targets,sources,destinations`, plus type-specific fields) but no schema version and no formal action IDs. Placeholder/message strings (enum values) become protocol strings; this is brittle for a model/evaluation protocol.

**Known test coverage of illegality [V]**

- 81-pairing test: opponent's pass rejected, view unchanged; restore/replay equality (`check.test.mjs:25-44`).
- Setup privacy test: other seat cannot answer; other seat's question null (`:46-55`).
- Effect tests cover representative legal lines; there is no systematic illegal-action matrix, no fuzzing, no prompt-type validation suite, and no 10k random-game test. Therefore "illegal actions rejected" is partially demonstrated, not established across the action space.

**Legality/action-ID leakage [S/U]**

`question` action values/targets use indices and board keys; hidden hand/deck values are not exposed except own search/peek. Prompt `id`/log `id` are global integers, which can leak count/timing metadata (§6.2). No P1 legal-action encoding exists; this is a design gap.

---

## 8. Rules version / format / first-turn rules / card coverage

### 8.1 What is actually enforced for the 9 presets [V/S]

- All 9 presets are validated at module load: exactly 60 cards (custom check in `validateDeck`), all codes in the 116-card supported map, and `new DeckAnalyser(list).isValid()` with **no format argument** (`library.ts:89-102`). `DeckAnalyser.isValid(format?, allowIncomplete=false)` uses 60 cards unless `format === Format.PRE_RELEASE` (`deck-analyser.ts:23, 36-37`); it checks deck-building constraints (copy limits, basics, ACE SPEC/Radiant/Star/Prism, Professor/Boss combos, etc.) but not rotation/ban/errata.
- The engine's `GameSettings.format` remains default `Format.STANDARD`; the wrapper never sets it from user choice or a season. `Card.format` is mostly `Format.NONE`; `regulationMark` is used only for `hasRuleBox` (`vendor/game/store/card/card.ts:152`); `ANY_PRINTING_ALLOWED` is defined but unused. There is no card legality filter, no rotation date check, no ban list, and no errata table.
- `practice/README.md:55` states: "自由练习不检查特定赛季的轮换资格。卡组通过不等于全部效果均已实战验证。" The card texts themselves are partly "整理为简述" (`practice/README.md:57`), so text-based rule validation is not equivalent to official card text validation.
- **Conclusion:** for the 9 presets, the only enforced legality is "60 cards, supported names, `DeckAnalyser` deck-building rules, engine action legality." **No official format/season and no rules version are enforced or declared.** `STANDARD` is a label on the engine settings, not a card-legality guarantee. Which official rule version the implementation targets is **unknown/unverified**.

### 8.2 First-turn rules [V/S]

`Rules` defaults (`vendor/game/store/state/rules.ts:3-14`): `firstTurnDrawCard=true`, `firstTurnUseSupporter=true`, `attackFirstTurn=false`, `supporterCleanupAtEndTurn=false`, `unlimitedEnergyAttachments=false`, `alternativeSetup=false`.

Observed behavior:
- **Draw:** first player draws on turn 1 unless `firstTurnDrawCard=false` (`game-phase-effect.ts:63-66`); default true. Second player draws on their first turn.
- **Supporter:** the going-first player is blocked from Supporters on turn 1 by a hard-coded check (`play-card-reducer.ts:121-122`: `state.turn === 1 && handCard.firstTurn !== true`); no supported card sets `firstTurn=true` (grep: none in sets). The going-second player's first turn is `turn=2`, so the gate does not apply. The `Rules.firstTurnUseSupporter` field is **never read** anywhere (grep); `Match.restore` setting it false (`match.mjs:226`) is a no-op. The field is dead.
- **Attack:** first player cannot attack on turn 1 unless `attack.canUseOnFirstTurn === true` or `rules.attackFirstTurn` is true (`game-effect.ts:124-127`); default blocks. No registered attack has `canUseOnFirstTurn` (grep); second player can attack on turn 2 (no gate).
- **Evolution:** `PlayPokemonEffect` checks `state.turn` 0/1/2 with `player.canEvolve === false` and `pokemonPlayedTurn >= state.turn` (`play-pokemon-effect.ts:67-80`); setup sets the first player's Pokémon `pokemonPlayedTurn=1` and the second player's `=2` (`setup-reducer.ts:289-290, 565-566`). `player.canEvolve` defaults false and is reset false at end of turn (`player.ts:248`, `game-phase-effect.ts:213`); an unused helper `CAN_EVOLVE_ON_FIRST_TURN_GOING_SECOND` (`prefabs.ts:2369-2377`) would allow the second player to evolve on turn 2 but has **no callers**. Actual behavior: no evolution by either player on their first turn. Whether the target ruleset permits a going-second evolution on turn 2 is **unverified/undocumented**; the dead helper is a clear rule-version ambiguity.
- **Going first:** setup resolves a `WhoBeginsEffect` or coin flip (`CoinFlipPrompt` by player 1, coin id from handler); the coin winner chooses via `ConfirmPrompt(GO_FIRST)` (`setup-reducer.ts:102-123`). `Match.settle` logs the coin result; `quick` mode auto-selects first for seat 2 if it won the flip. No first-turn "cannot attack/supporter" exception for the second player beyond the above.
- **Supporter cleanup:** default `supporterCleanupAtEndTurn=false`; engine code cleans the supporter zone after effect/prompt resolution (with the special wait-prompt path for Pokegear) rather than end of turn. The default comment and behavior should be checked against the target ruleset; it is not configurable by practice.
- **Tests:** no tests cover first-turn draw/supporter/attack/evolution restrictions (grep of tests found only a Pokegear supporter-choice assertion). This is a major rule-test gap.
- **`Match` override:** `firstTurnUseSupporter=false` has no effect; the real gate is hardcoded. If someone later fixes the flag, the wrapper's override would change behavior. This is a dead-configuration/rule-version risk.

**Bottom line:** first-turn behavior is approximately modern first-player-no-supporter/attack, but it is hardcoded, partly dead-configurable, has an unused going-second evolution helper, and is untested against any declared ruleset. The code does not identify a rule version.

### 8.3 Card/rule coverage [V/S]

- Registered playable pool: **116 cards**: 58 Pokémon, 20 Items, 14 Supporters, 7 Stadiums, 7 Tools, 10 Energies (verified via `library` kind counts). `CardManager` is configured from `cards` in `library.ts`; no other card is registered.
- 126 `.ts` files exist under `vendor/sets`; 115 are imported directly by `registry.ts`; 111 are `C*` aliases plus five extra classes (`MeowthCN`, `IceSnorunt`, `IronBundle`, `Shaymin`, `Pokegear30`) → 116 instances. **11 set files are not registered as playable cards**: legacy/alternate `Great Ball` (2), `Master Ball` (2), `Rare Candy` (2), `Pokémon Catcher` (2), `Pokémon Fan Club` (2), and `Grass Energy`/`Water Energy` (2). They are statically reachable via `card-effect-overrides.ts` imports (10 of them) and other-print/energy modules, not via `cards`. They are engine resources for format overrides, not part of the 116-card pool.
- **Static implementation check:** every registered card except vanilla no-effect Pokémon/energy defines `reduceEffect` (earlier inventory); no TODO/FIXME in the registered card files; all "stub" grep hits in cards are `PowerEffect`/`ToolEffect` trigger objects, not unimplemented stubs. TODOs in vendor: `attack-effects.ts:84` (Items only), `prefabs.ts:270, 549, 1107, 1737`, `trainer-prefabs.ts:309`; `StateUtils.getStadium` throws `Method not implemented` but has no callers (`state-utils.ts:15` only definition). These are latent limitations; reachability by the 116-card pool is **unknown** for the prefab TODOs, and unused for `getStadium`.
- **Modern mechanics present statically:** ex/Tera/ACE SPEC/Ancient/Future/tag supporters/tools/stadiums/special energy/evolution/Rare Candy/damage counters/bench damage/prizes/KO/mulligan/first-turn gates. Special conditions implemented in engine (`pokemon-card-list.ts:49-52`) and used by pool cards: Poison (Pecharunt ex, Binding Mochi check), Burn (Slither Wing), Confusion (Munkidori), Sleep prevention (Hoothoot 80); no test references special conditions. No tests were found for confusion self-hit, poison/burn checkup, sleep/paralysis, Tera, ACE SPEC, multiple simultaneous KOs, sudden death, deck-out/special win conditions (some may be exercised indirectly).
- **Test matrix:** 28 tests pass (19 `check`, 6 `chat`, 3 `chs`); `check` includes 81 pairings (one test) and ~17 representative effect scenarios (Poffin, Meowth, Dragapult, Drakloak, Gholdengo, Raging Bolt, Gardevoir, Grimmsnarl, N's Zoroark, KO/prizes/promotion, Ice Snorunt, Iron Bundle, Pokegear, Munkidori/Froslass, review, Shaymin). There is no per-card test for all 116, no random 10k-game test, and no exhaustive first-turn/format/errata suite. `check.test` has a helper `ready` and fixtures; tests rely on current card code.
- **Card legality:** no card is filtered by `format`/`regulationMark`; there is no banned/errata data. No claim that any preset is legal for a current official Standard season can be made from this repo.

---

## 9. Quick-mode hard-coded setup heuristic (lead cross-check c) [V/S]

`Match.settle` auto-resolves seat-2 setup decisions when `quick` is true (`match.mjs:293-315`):
- `GO_FIRST` → true (always choose first), logged `"Codex 选择先攻"`.
- `Select` → index 0. In setup, the only Select prompts are mulligan extra-draw choices built in descending order from max to 0 (`setup-reducer.ts:204-219, 250-265, 481-498`), so index 0 means "draw the maximum extra cards". This is a heuristic too, though reasonable.
- `Choose starting pokemon` → filter unblocked cards, score by a hard-coded regex `/含羞苞|多龙梅西亚|N的索罗亚|索财灵|拉鲁拉丝|玛俐的捣蛋小妖|旋转洛托姆/` (0), `hp < 140` (1), else 2; sort, take up to 3 for active/bench, and after the first slot include only priority 0/1; if `activeRequired` is false, take 0 indices (so no extra bench placement after mulligan).
- Only during `GamePhase.SETUP` and only seat 2; other prompts/turns are not auto-answered by this branch. `quick` defaults true in `Match` (`match.mjs:213`); server creates a new table with `cmd[3] !== false` (`server.mjs:185`), so the default served game uses it. `review`/`rewind` preserve `quick`.
- **Assessment:** this is a deck-specific practice heuristic, not an AI policy and not deck-agnostic. It always makes seat 2 choose first and uses Chinese titles for seven starters; it can change the distribution of setup states and any throughput/win-rate comparison. It also means the LLM opponent does not make its own setup decisions in the default mode. It is not a rule-legality bug (choices are resolved through the same `ResolvePromptAction`/decode path), but it should be removed or made an explicit, versioned policy for P1 evaluation/benchmarks. Note: in quick mode seat 1's setup prompts are still answered by the player; seat 2's coin flip itself is still random, so the heuristic does not force seat 2 to go first unless it wins the flip.
- The heuristic also undercuts "LLM-independent AI" benchmarking: it makes a non-LLM, non-trained, deck-specific policy part of default games. The 81-pairing test alternates `quick` by `i % 2` (`check.test.mjs:28`) but only checks setup/pass; it does not test heuristic strategy.

---

## 10. Performance baseline

Shared artifact: `docs/audit/benchmark-p0.json` (generated 2026-12-25T03:40:16Z by `scripts/benchmark_p0.mjs`, Apple M1 Max, Bun 1.3.14, 10 logical CPUs, 32 GiB). **Lead-owned; I did not rerun it.** Key results:

| Metric | Result | Caveat |
|---|---|---|
| Setup (200 games) | 550.54 ms total; 2.753 ms/game; 363.3 games/s | includes setup prompts/auto-resolution |
| `view` (20,000 calls) | 104.49 ms; 5.22 µs/call | view only |
| State clone via `new Simulator(state)` (100) | 0.119 ms/clone | includes Store construction |
| `StateSerializer.serialize` (20) | 45,799 B payload; 0.931 ms/call | full state, includes private zones |
| `StateSerializer.deserialize` (20) | 8.755 ms/call | requires knownCards; full state |
| Pass-only full games (20) | 4,970.32 ms; 1,871 actions; 376.4 actions/s; 4.02 games/s; avg 96.3 history rows/game; max 400 actions | lower-bound throughput; no card play strategy |
| Replay (20 games, 1,926 steps) | 4,834.99 ms; 2.51 ms/step; 241.75 ms/game; 0 view mismatches | pass-only |
| Retained memory after benchmark | heap 1.6→43.7 MiB after 200 setups; after pass games 73.7 MiB heap / 480.9 MiB RSS; retained 200 matches + 20 pass matches + 100 simulators | not per-live-environment; RSS includes Bun/runtime and leaked/retained objects; not a saturation test |

My independent probe (smaller, not to be compared one-to-one): 20 pass-only games with 9 presets, 1,861 non-setup actions, wall 5.93 s, 3.19 ms/action, 296.6 ms/game, ~93 actions/game (includes repeated `view` calls in the driver and setup), 0.19 ms/direct `deepClone`, full replay of 97 rows 270 ms (2.78 ms/row), 0.19 ms clone. Lead's report in the task message: 200 setups 555 ms; 30 games pass-policy ~2 ms/act; replay ~2.9 ms/step; tests 28 pass. The shared JSON is the authoritative benchmark artifact; my probe is corroborating.

Performance/correctness concerns:
- Every non-prompt action does a full `deepClone(state,[Card])` in `Store.reduce` (`store.ts:337`); every prompt resolution has no snapshot, and every failed/illegal action triggers Match's full history replay. For RL/search rollouts that take many illegal or speculative actions, this is expensive and asymmetric. Pass-only numbers are a lower bound, not representative of effect-heavy play.
- `Match.act` failure replay is O(history); `new Match`/server restart/reload and `review` also replay. `checkpoints` store only `{turn, seat, operation}` metadata (no states), so rewind always replays.
- `Store.calculatePlayability` runs for each player hand card on each non-prompt action (`store.ts:363-446`), invoking `CAN_PLAY_CARD`/`CAN_USE_FROM_HAND_TO_BENCH_POWER`; this is likely a material cost and is not separately benchmarked. It is also a correctness concern if probes have side effects (the code cleans prompts/waitItems created during probes, `:435-443`).
- Global `Math.random` replacement per action is a per-action overhead and prevents concurrent/reentrant use; it is acceptable for single synchronous Match, not a general simulator API.
- No measurements for multi-environment throughput, memory per live simulator/vectorized state, branching search rollouts, full effect-heavy games, or 10k random games. `MASTER_PLAN.md:128,177-178` require these; the current baseline only partially covers them.

---

## 11. Tests, probes, and exact commands

### 11.1 Test suite [V]

Exact command (run at audit time; exit 0):

```text
cd /Users/kerglixue/Documents/Code/ptcg-with-codex && time bun test practice/check.test.mjs practice/chat.test.mjs practice/chs.test.mjs 2>&1 | tail -60
```

Result: **28 pass, 0 fail, 2075 `expect()` calls, 3 files, 1.39 s test wall / 1.40 s outer wall** (Bun 1.3.14; an earlier run was ~1.25 s). Breakdown per earlier run output: `check.test.mjs` 19, `chat.test.mjs` 6, `chs.test.mjs` 3.

What the suite covers (by name): 9×60 and 116 printings; all 81 pairings support setup/pass/private views/replay; setup draft privacy; Poffin; Meowth; Dragapult; Drakloak; Gholdengo; Raging Bolt; Gardevoir; Grimmsnarl; N's Zoroark; KO/two prizes/promotion; ice variant; Iron Bundle; Pokegear; Munkidori/Froslass; review only completed; Shaymin. Chat/CHS tests cover chat parser/seat-chat and Chinese data. It does **not** cover unit-level serializer/Replay/JSON patch, first-turn restrictions, format/rotation, special conditions, the hardcoded quick setup heuristic as a policy, 10k games, or fuzzing.

### 11.2 Probes run (ad hoc, `/tmp`; not repo artifacts)

All passed unless noted; these are the source of the verified claims in this note.

1. `/tmp/replay_probe.mjs` — two real games via public `Match`:
   - pass-only `[9,1]`, quick: 96 history rows, 95 turns, 119 rolls in initial row, sample 14 history prefixes → 0 view mismatches; full replay final views equal. **[V]**
   - Iono-heavy `[1,2]`, quick: 117 history rows, 6 Iono plays (another run: 5 plays, max 89 rolls in a play row); full replay final views and log lines equal. **[V]**
   - `StateSerializer`: full serialized state includes both hands, deck top 5, all 6 prize card names; `view(2)` contains neither opponent hand nor deck titles; with `setKnownCards(cards)`, serialize(deserialize(serialized)) constant. **[V]**
   - `Replay` class: 26 stable states appended (pass game); packed gzip 4,868 B; `getState(i)` for all 26 matched saved serializations (0 mismatches); requires `setKnownCards`; correct index-jump reads. **[V]**
   - GameStatsTracker fixture: Dragapult 200-damage attack creates `__uniqueId`, `totalDamageDealt=200`; exactly 1 `Math.random` call during the attack. **[V]**
2. `/tmp/replay_known_probe.mjs` — Replay without `setKnownCards` → `GameError: Unknown card 'Dreepy TWM'`. **[V]**
3. `/tmp/nondet_probe.mjs` — pass game, 6 actions, then 1.2 s delay and replay: full state serializations differ; `state.logs` timestamps differ (09 vs 10); both views equal. **[V]**
4. `/tmp/hidden_probe.mjs` — Pokegear setup probe (preset 9 vs 9, plus mulligans): Pokegear prompt `choices=1, peek=7`; log IDs seat1 `[1,2,4,5]`, seat2 `[1,2,3,5,6]`; private Show entry (`展示 · 奇树`) visible only to recipient; both seats see the same mulligan hand text; `view` keys as listed in §3. **[V]**
5. `/tmp/stats_probe.mjs` — same attack fixture, separately counted exactly 1 `Math.random` call; attacker `__uniqueId` prefix observed (`1798169894370_xhv6lkyes`); defender unchanged; view JSON does not contain `__uniqueId`. **[V]**
6. `/tmp/bench_probe.mjs` — numbers in §10. **[V]**
7. `bun -e ... cards.length` / `library` kind counts — 116 cards / 116 unique fullNames; kinds 58/20/14/7/7/10. **[V]**
8. `git status`, `ls docs` — docs state noted at top. **[V]**

### 11.3 Known issues/limits found (not all bugs in gameplay)

- Dead `Rules.firstTurnUseSupporter`; `Match` override no-op; hard-coded first-turn supporter gate. **[S/V]**
- Unused `CAN_EVOLVE_ON_FIRST_TURN_GOING_SECOND` helper and first-turn evolution rule ambiguity. **[S]**
- Full-state serialization/Replay not bit-deterministic due to `Date.now`; views are. **[V]**
- Global log-ID gaps leak metadata; prompt IDs global. **[V/S]**
- Vendor full-state serializer/Replay are unsafe for external consumption and require `knownCards`; practice doesn't use them. **[V/S]**
- `Store` prompt validation is incomplete for several prompt types; no direct-Store fuzz tests. **[S]**
- `Simulator.clone()` drops arbiter options; no simple-bot entrypoint. **[S]**
- Hard-coded, deck-specific quick setup heuristic. **[V/S]**
- No rule/format/errata versioning; no seed; no action schema version. **[S/V]**
- Potential `isSecret` and Pokegear-peek fragility for future cards. **[S]**
- No evidence of unimplemented card stubs in the registered 116; correctness remains unverified per card. **[S/U]**

---

## 12. Missing documents, unknowns, and recommended reuse/refactor boundary

### Missing at audit time

- `docs/MASTER_PLAN.md` (now supplied as untracked root `MASTER_PLAN.md`); `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md`, `docs/RULE_SPEC.md`, `docs/STATE_SPEC.md`, `docs/ACTION_SPEC.md` absent. **Do not treat this note as replacing those documents.**
- Rule/format version definition and first official deck target for P1.
- P1 `GameEngine` interface (`reset/seed`, `legal_actions`, `step`, `observe`, `clone`, serialization, terminal/outcome) and schema versioning.
- 10k random game campaign, fuzz/illegal-action suite, per-card tests, hidden-information counterfactual test, effect-heavy full-game throughput, memory-per-environment, and concurrency/vectorization benchmarks.
- Extracted/owned test for `StateSerializer`/`Replay`/JSON patch (currently unowned/inactive).

### Unknown / not established

- Whether the implemented rules match any specific official ruleset/season. I did not validate against official card text/rulings (web access unavailable). Engine behavior is known; external compliance is not.
- Whether all 116 cards are 100% correct for every interaction. Static "reduceEffect exists" is not correctness.
- Whether any of the dead helper/TODO paths matter for the first version deck; only unused `getStadium` was confirmed unreachable by grep.
- Whether upstream code (outside this fork) sanitizes `StateSerializer` output; the sanitizer/handler is absent here and cannot be assumed.
- Per-environment memory and scaling; 10k random game safety.
- All tests in this audit are for the checked-out code and current 116-card pool; they do not cover old set files/unregistered cards.

### Recommended boundary

- **Reuse:** the vendored rule engine (`Store`, reducers, effect pipeline, prompt protocol, card classes, `Arbiter`/`Match` setup semantics), the 116-card registry/library, and the practice per-seat projection concepts. Do not rewrite the card effects or the core state machine for P1; wrap and instrument them.
- **Refactor/new:** the external protocol. Build a P1 `GameEngine`/`Observation`/`InformationHistory`/`legal_actions` layer, seeded RNG, snapshot-or-history restore, and a safe versioned serializer. Treat the current `Match` as a **practice adapter**, not the P1 simulation API, and do not expose `StateSerializer`/`Replay` raw.
- **Concrete P1 slices (ordered):**
  1. Define the P1 `GameEngine` API and protocol schema v1; wrap `Store`; expose all legal actions, not just `playable`; make prompt validation total at the Store boundary; add pending-decision continuation/ID tests.
  2. Add a seedable environment RNG (`reset(deckA, deckB, seed)`) distinct from search RNG; remove/relocate `Date.now` identifiers and log timestamps from rule-visible state or make them deterministic; keep the tape only as an optional trace. Add version/rules hash to replay and a strict consumed-roll check.
  3. Implement observation separation: `Observation(player)` + per-player opaque IDs/history; stop using global log IDs; replace Pokegear string hack and `isSecret` reliance with explicit known-information tracking; add same-observation counterfactual tests. Do not send full state or `State.logs` to models/LLMs.
  4. Pin a rules version/format; decide and encode first-turn supporter/attack/evolution rules for both players; remove dead `firstTurnUseSupporter`/`CAN_EVOLVE...` ambiguity; add per-card tests for 116 cards plus special conditions, first-turn, and format/banned/errata policy.
  5. Build the 10k random-game invariant/fuzz campaign and an effect-heavy benchmark; benchmark per-env memory and branching/clone cost; remove replay-on-failure from the training rollout path or cache snapshots.
  6. Replace the hard-coded quick setup heuristic with an explicit policy/setup decision protocol (or only disable it for evaluation); fix `Simulator.clone` options and add a real baseline bot.
  7. Add an owned test suite for the serializer/Replay/JSON patch and a security review of any server that ever shares state.

---

## Appendix A — Registered vs unregistered set files (verified)

- Direct registry set imports: 115 paths; cards instances: 116 (111 aliases C0–C111 minus C97, plus `MeowthCN`, `IceSnorunt`, `IronBundle`, `Shaymin`, `Pokegear30`).
- Set `.ts` files: 126. Not directly registered (11): `master-ball` (ex-deoxys, temporal-forces), `great-ball` (ex-firered-leafgreen, paldea-evolved), `rare-candy` (ex-holon-phantoms), `pokemon-catcher` (emerging-powers, scarlet-and-violet), `pokemon-fan-club` (ultra-prism, pop-series-4), `grass-energy` and `water-energy` (scarlet-and-violet-energy). 10 of these are imported by `card-effect-overrides.ts`; the two energies are reached through other-print modules. They are not in `CardManager`'s 116.

## Appendix B — Key file references (absolute under repo root)

- Wrapper: `practice/match.mjs` (view `:411-436`, question `:53-169`, decode `:171-207`, constructor/restore/act `:212-251`, tape `:253-267`, settle `:274-321`, apply `:326-409`), `practice/review.mjs:87-112`, `practice/server.mjs:19-53, 97-108, 131-138, 185`, `practice/registry.ts:117-233`, `practice/library.ts:89-102`.
- Engine core: `practice/vendor/game/store/store.ts` (`:81-130` dispatch/ResolvePrompt, `:246-248` log timestamp, `:261-317` reducePrompt, `:336-357` reduce/rollback, `:363-446` playability), `core/arbiter.ts:15-48`, `store/state/state.ts:55`, `store/state/player.ts:25-46, 248, 272`, `store/state/card-list.ts:18-22`, `store/state/pokemon-card-list.ts:43-81`, `store/state/rules.ts:3-14`, `core/game-settings.ts:5-23`.
- First turn: `reducers/play-card-reducer.ts:121-122`, `effect-reducers/game-effect.ts:124-127`, `effect-reducers/game-phase-effect.ts:63-66`, `effect-reducers/play-pokemon-effect.ts:67-80`, `reducers/setup-reducer.ts:102-123, 289-290, 565-566`, `prefabs/prefabs.ts:2369-2377`.
- Serialization/replay: `serializer/state-serializer.ts:21-74, 163-178`, `core/replay.ts:36-139`, `serializer/json-patch.ts`, `utils/utils.ts:55-86`.
- Cards/RNG: `game-stats-tracker.ts:176-180`, `set-paldea-evolved/iono.ts:59-60,92-97`, `set-twilight-masquerade/snorunt.ts:36-42`, `prefabs/attack-coin-reflip.ts:98,176`, `prefabs/deck-shuffle-animation.ts:30-40`.
- Bots: `vendor/game/bots/simulator.ts:17-28`, `bots/bot-arbiter.ts:30-97`.
- Benchmark: `scripts/benchmark_p0.mjs:1-10`, `docs/audit/benchmark-p0.json`.
- Plan: `MASTER_PLAN.md:120-179` (P0 exit and P1 engine requirements).
