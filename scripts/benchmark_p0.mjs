#!/usr/bin/env bun
// P0 baseline benchmark for the standalone practice engine (practice/vendor).
// This is an audit instrument, not a competitive-AI benchmark. The "pass"
// policy only ends turns, so full-game numbers are a lower-bound throughput
// measurement, not a play-strength result.
//
// Run from the repository root:
//   bun scripts/benchmark_p0.mjs
//
// Do not compare absolute numbers across machines without recording the host.
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import { Match } from '../practice/match.mjs';
import { Simulator } from '../practice/vendor/game/bots/simulator.ts';
import { StateSerializer, cards } from '../practice/core.ts';

const SETUP_GAMES = 200;
const VIEW_CALLS = 20000;
const CLONE_SAMPLES = 100;
const SERIALIZE_SAMPLES = 20;
const PASS_GAMES = 20;
const MAX_ACTIONS = 400;

function now() { return performance.now(); }
function ms(value) { return +value.toFixed(2); }
function us(value) { return +(value * 1000).toFixed(2); }

function ready(match) {
  for (let i = 0; i < 100; i++) {
    const views = [match.view(1), match.view(2)];
    if (views.some(v => v.myTurn)) return match;
    if (views.every(v => v.winner)) return match;
    const seat = views.findIndex(v => v.question) + 1;
    if (!seat) throw new Error('no pending setup question and no active turn');
    match.act(seat, ['answer', answerFor(views[seat - 1].question)]);
  }
  throw new Error('setup did not finish in 100 actions');
}

function answerFor(q) {
  if (q.type === 'Confirm') return true;
  if (q.type === 'Select') return 0;
  if (q.type === 'Choose prize' || q.type === 'Choose starting pokemon') {
    return Array.from({ length: q.min || 1 }, (_, i) => q.choices[i].value);
  }
  if (q.type === 'Choose cards') {
    const count = q.min ?? 0;
    return q.choices.slice(0, count).map(c => c.value);
  }
  if (q.type === 'Choose attack') return q.choices[0].value;
  if (q.type === 'Choose pokemon') {
    return q.targets.slice(0, q.min || 1).map(t => t.value);
  }
  return q.choices[0]?.value ?? 0;
}

const memory = () => {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') Bun.gc(true);
  const m = process.memoryUsage();
  return {
    heapUsedMiB: +(m.heapUsed / 1048576).toFixed(1),
    rssMiB: +(m.rss / 1048576).toFixed(1),
  };
};

const report = {
  benchmark: 'p0-practice-engine-baseline',
  generatedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalRamGiB: +(os.totalmem() / 1073741824).toFixed(1),
    bun: typeof Bun !== 'undefined' ? Bun.version : null,
  },
  caveats: [
    'pass-only full games measure engine throughput, not competitive strength',
    'timings are wall-clock on a shared machine and vary between runs',
    'state-clone cost is measured through vendor Simulator (which also constructs a Store)',
    'practice Match replay restores state by replaying action history, not by snapshot loading',
  ],
  results: {},
  memoryMiB: {},
};

report.memoryMiB.before = memory();

// 1. Setup throughput, over all 9 presets in rotating pairings.
let started = now();
const setupMatches = [];
for (let i = 0; i < SETUP_GAMES; i++) {
  const match = new Match([(i % 9) + 1, ((i * 3) % 9) + 1], true);
  ready(match);
  setupMatches.push(match);
}
const setupMs = now() - started;
report.results.setup = {
  games: SETUP_GAMES,
  totalMs: ms(setupMs),
  msPerGame: +(setupMs / SETUP_GAMES).toFixed(3),
  gamesPerSecond: +(SETUP_GAMES / (setupMs / 1000)).toFixed(1),
};
report.memoryMiB.afterSetup200 = memory();

// 2. Player-view projection cost.
started = now();
let viewCount = 0;
for (let i = 0; i < VIEW_CALLS; i++) {
  const match = setupMatches[i % setupMatches.length];
  match.view((i & 1) + 1);
  viewCount++;
}
const viewMs = now() - started;
report.results.view = {
  calls: viewCount,
  totalMs: ms(viewMs),
  microsecondsPerCall: us(viewMs / viewCount),
};

// 3. Full-state clone cost (vendor Simulator constructor; includes Store setup).
const cloneMatch = ready(new Match([9, 1], false));
const pendingBeforeClone = cloneMatch.s.prompts.filter(p => p.result === undefined).length;
if (pendingBeforeClone !== 0) throw new Error('clone fixture still has pending prompts: ' + pendingBeforeClone);
started = now();
const simulators = [];
for (let i = 0; i < CLONE_SAMPLES; i++) simulators.push(new Simulator(cloneMatch.s));
const cloneMs = now() - started;
report.results.stateClone = {
  samples: CLONE_SAMPLES,
  totalMs: ms(cloneMs),
  msPerClone: +(cloneMs / CLONE_SAMPLES).toFixed(3),
  note: 'new Simulator(state) deep-clones the full State and builds a Store',
  fixture: 'after setup, turn 1, no pending prompts',
};

// 4. Full-state serializer cost and payload size (vendor StateSerializer).
StateSerializer.setKnownCards(cards);
const serializer = new StateSerializer();
let serialized;
started = now();
for (let i = 0; i < SERIALIZE_SAMPLES; i++) serialized = serializer.serialize(cloneMatch.s);
const serializeMs = now() - started;
let deserialized;
started = now();
for (let i = 0; i < SERIALIZE_SAMPLES; i++) deserialized = serializer.deserialize(serialized);
const deserializeMs = now() - started;
report.results.stateSerialization = {
  samples: SERIALIZE_SAMPLES,
  payloadBytes: serialized.length,
  serializeMsPerCall: +(serializeMs / SERIALIZE_SAMPLES).toFixed(3),
  deserializeMsPerCall: +(deserializeMs / SERIALIZE_SAMPLES).toFixed(3),
  cardNamesCount: cloneMatch.s.cardNames.length,
  note: 'full state includes both players private zones; never send this payload to a player or LLM',
  roundTripPlayerHands: deserialized.players.map(p => p.hand.cards.length),
};

// 5. Pass-only full games, plus independent replay restore.
const passMatches = [];
started = now();
let actions = 0, finished = 0, totalHistoryRows = 0;
for (let g = 0; g < PASS_GAMES; g++) {
  const match = ready(new Match([(g % 9) + 1, ((g * 4) % 9) + 1], true));
  passMatches.push(match);
  for (let step = 0; step < MAX_ACTIONS; step++) {
    const views = [match.view(1), match.view(2)];
    if (views.some(v => v.winner)) break;
    const activeSeat = views.findIndex(v => v.myTurn) + 1;
    if (activeSeat) {
      match.act(activeSeat, ['pass']);
      actions++;
      continue;
    }
    const questionSeat = views.findIndex(v => v.question) + 1;
    if (!questionSeat) break;
    match.act(questionSeat, ['answer', answerFor(views[questionSeat - 1].question)]);
    actions++;
  }
  totalHistoryRows += match.history.length;
}
const passMs = now() - started;
finished = passMatches.filter(m => m.view(1).winner).length;
report.results.passOnlyGames = {
  games: PASS_GAMES,
  finishedGames: finished,
  actions,
  totalMs: ms(passMs),
  actionsPerSecond: +(actions / (passMs / 1000)).toFixed(1),
  gamesPerSecond: +(finished / (passMs / 1000)).toFixed(2),
  avgHistoryRowsPerGame: +(totalHistoryRows / PASS_GAMES).toFixed(1),
  maxActionsPerGame: MAX_ACTIONS,
  note: 'lower-bound throughput; pass-only policy ends turns without playing cards',
};

// 6. Replay cost and view equality for every pass game.
started = now();
let replayMismatch = 0, replayedRows = 0;
for (const match of passMatches) {
  const history = JSON.parse(JSON.stringify(match.history));
  const restored = new Match(match.ids, match.quick, history, match.decks);
  replayedRows += history.length;
  for (const seat of [1, 2]) {
    if (JSON.stringify(restored.view(seat)) !== JSON.stringify(match.view(seat))) replayMismatch++;
  }
}
const replayMs = now() - started;
report.results.replay = {
  games: PASS_GAMES,
  steps: replayedRows,
  totalMs: ms(replayMs),
  msPerStep: +(replayMs / replayedRows).toFixed(3),
  msPerGame: +(replayMs / PASS_GAMES).toFixed(2),
  viewMismatches: replayMismatch,
};
report.memoryMiB.afterPassGames = memory();

// 7. Memory pressure from retaining all benchmark matches.
report.results.retained = {
  setupMatches: setupMatches.length,
  passMatches: passMatches.length,
  cloneSimulators: simulators.length,
};

console.log(JSON.stringify(report, null, 2));
