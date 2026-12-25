# ADR-0001: P0 Audit Baseline and Decisions Deferred to P1

- Status: **Proposed** — records the P0 audit result; requires project-owner acceptance and does not authorize P1 refactoring/training by itself.
- Date: 2026-12-25
- Deciders (proposed): project owner (PO); A (architect); reviewers B/F.
- Supersedes: none.
- Related: `MASTER_PLAN.md` (root copy) §6/§19; `docs/AUDIT_REPORT.md`; `docs/P1_TASKS.md`; `docs/PROJECT_STATUS.md`.

## Context

P0 was requested as an audit-only phase: no large refactor, training, or neural-architecture selection before a reproducible baseline exists. At audit start:

- `docs/MASTER_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATUS.md` and `docs/adr/` did not exist.
- The owner supplied `MASTER_PLAN.md` at the repository root during the audit; the workspace contains two independent engines.
- The only runnable modern practice path is the Bun `practice/` stack; the legacy `@ptcg/*` stack has 861 old-format cards, 838 passing unit specs in an isolated install, and critical information-isolation defects in its server.
- The working tree is not reproducible from `HEAD`: 11 modified files and 6 untracked baseline files were present before this audit's documentation/benchmark additions.
- There is no RL, neural network, training pipeline, evaluation harness, or training dashboard. Current LLM use is only a seat-2 Codex opponent and postgame review in the practice room. A tokenless `/api/chat` probe returned 202 and may have launched the configured Codex CLI asynchronously; its output was not read and it is not a real-CLI acceptance test.

No capability or performance claim should be inferred beyond the measured tests and benchmark in the audit report.

## Decisions (proposed for owner acceptance)

1. **Freeze this audit as the P0 planning baseline.** P1 work starts only after the owner reviews `docs/AUDIT_REPORT.md` and resolves the decision gate in `docs/P1_TASKS.md` (§0 D1–D7). P0 itself adds only audit documentation and tooling (`scripts/benchmark_p0.mjs`).
2. **Quarantine the legacy server from fair-play, evaluation and public use until fixed.** Its unsanitized join/status state, `cardNames` decklist exposure, broadcast-to-all-clients behavior, missing prompt ownership checks and default development auth make it unsafe as an evaluation service. Fixing it is a separate, explicitly scoped P1-09 task; otherwise it remains reference/archival code.
3. **Do not merge the two engines now.** The P0 recommendation is that the modern `practice/vendor` rules core is the canonical candidate for the frozen 116-card / 9-preset scope, with legacy retained as reference and infrastructure inspiration. This is a recommendation, not a final selection: the engine decision requires the owner's D1 decision and an ADR in P1-01 after the modern engine's rule coverage is verified. If the owner instead targets legacy formats, the decision changes and the P0 findings still apply.
4. **The LLM is an optional outer adapter, not part of the engine or the strength baseline.** The practice Codex opponent/reviewer is not an independent verified tactical-analysis layer and must not be used to adjudicate rules, supply hidden information, or generate numbers presented as search/win-rate results. P0 did not verify a real Codex CLI/model run; the one non-validating launch side effect is recorded above.
5. **Training observability is a recorded pre-training requirement.** The owner requested (2026-12-25) a visual training-results site showing training iterations/amount, concurrency and results. The metrics contract and dashboard design are a P1 deliverable; the live dashboard must be delivered before the first real training run (P2/P3 gate). It must show only real, sourced metrics and run history; no demo data may masquerade as training results. P0/P1 do not start training.
6. **Keep the plan at one canonical path.** The plan is currently at `MASTER_PLAN.md` (root), not `docs/MASTER_PLAN.md`. Moving/symlinking it is D5; the P0 audit does not silently move the owner's file. `AGENTS.md` currently describes only the practice-room workflow and must be updated when the P1 layout/entry points are fixed.
7. **No architecture/neural choices are made by this ADR.** In particular, no neural architecture, PPO/ISMCTS decision, state encoding, training run, or competitive-strength claim is authorized. Those remain P2/P3 after P1 exit.

## Consequences

- P1 starts with decisions and a specification/CI gate, not with a large rewrite.
- The P0 benchmark is a lower-bound reference (pass-only games; current Apple M1 Max host), not a performance guarantee or a play-strength result. P0 observed roughly 300–376 actions/s, 3.2–4.0 full pass-only games/s, ~2.5–3.0 ms/replay step, ~0.12 ms clone (vendor Simulator) and ~8.8 ms full-state deserialize; these must be re-measured on the chosen engine and frozen format.
- P0 delivers the first versions of `docs/ARCHITECTURE.md` and `docs/PROJECT_STATUS.md`; both are as-is/status records and may be revised after owner review.
- Legacy remains high-risk. Any use of it must be preceded by P1-09 security fixes and integration tests, or by an explicit archival decision.

## Alternatives considered

| Alternative | Why not chosen now |
|---|---|
| Merge the two engines during P0 | Explicitly out of P0; two state models and card implementations make it a large architectural change requiring evaluation first. |
| Adopt legacy because it has more tests/cards | Its cards are old-format; serving target modern decks would require porting modern cards; server isolation/auth failures block fair play. |
| Adopt `practice/vendor` with no further audit | 28 focused tests are not rule coverage for 116 cards; no environment/observation interface; hidden-info layer is UI-projection-based; first-turn rules are unverified. |
| Start RL/training to "see" throughput | Would violate the P0 gate and produce uninterpretable results before the simulator is trusted. |
| Build/demo a training dashboard now with synthetic data | The owner requires real training visibility; fake data would misrepresent the state. P1 records the contract/design, implementation follows before real training. |

## Follow-up

- Accept/modify this ADR; record the decision in `docs/PROJECT_STATUS.md`.
- P1-01: choose canonical engine/format/card pool and write the engine ADR.
- P1-02/03/04: build observation isolation, deterministic state lifecycle and legal-action runner.
- P1-06: run 10,000 random games and re-benchmark.
- P1-08: dashboard contract and design; P2/P3 implementation before training.
