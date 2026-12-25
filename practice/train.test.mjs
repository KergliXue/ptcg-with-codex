import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seededRandom } from './rng.mjs';
import { Match } from './match.mjs';
import { TrainingEnv } from './train/env.mjs';
import { STATE_DIM } from './train/features.mjs';
import { PolicyModel } from './train/model.mjs';
import { playGame } from './train/play.mjs';
import { trainRun, runPaths } from './train/trainer.mjs';
import { replayRecord } from './train/validate.mjs';
import { runSummaries } from './train/viewer.mjs';

class RandomModel {
  choose(x, features, rng) { return { index: Math.floor(rng() * features.length) }; }
}

test('F-07: seeded PRNG is deterministic and strictly in [0,1)', () => {
  const a = seededRandom('seed-range');
  const b = seededRandom('seed-range');
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < 5000; i++) {
    const v = a();
    expect(v).toBe(b());
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThan(1);
    min = Math.min(min, v); max = Math.max(max, v);
  }
  expect(min).toBeLessThan(0.01);
  expect(max).toBeGreaterThan(0.99);
});

test('F-07: full command/roll tape replays from seed and rejects a wrong seed', () => {
  const model = new RandomModel();
  const game = playGame({
    modelA: model, modelB: model, seed: 'replay-test:0', maxSteps: 80,
    timeline: false, sample: true,
  });
  const rec = game.record;
  expect(rec.history.length).toBe(rec.steps + 1);
  expect(rec.quick).toBe(false);
  expect(replayRecord(rec).winnerSeat).toBe(rec.winnerSeat);
  expect(() => new Match(rec.deckIds, false, rec.history, undefined, 'wrong-seed')).toThrow('seed 与历史随机记录不一致');
});

test('F-06: observation is a player view with opaque legal actions and info history', () => {
  const env = new TrainingEnv({ seed: 'observe-test', deckIds: [1, 1], history: true, maxSteps: 40 });
  const obs = env.observe();
  expect(obs.actions.length).toBeGreaterThan(0);
  expect(obs.x.length).toBe(STATE_DIM);
  expect(obs.view.other.hand).toBeTypeOf('number');
  expect(obs.view).not.toHaveProperty('s');
  expect(obs.view).not.toHaveProperty('store');
  expect(obs.view.other).not.toHaveProperty('discardCards');
  expect(obs.infoHistory).toBeDefined();
  expect(obs.infoHistory).toHaveProperty('knownTop');
  expect(obs.actions.every((a) => Array.isArray(a.cmd) && a.cmd.length > 0 && a.label)).toBe(true);
  expect(obs.actions.map((a) => a.kind)).toContain('answer-confirm');
  expect(() => env.step(['answer', false, 'bogus'])).toThrow('非法动作');
});

test('F-06/F-07: env step keeps rejected engine actions out of history and stays replayable', () => {
  const env = new TrainingEnv({ seed: 'mask-test', deckIds: [1, 1], maxSteps: 120 });
  const rng = seededRandom('mask-test-policy');
  let rejected = 0;
  while (true) {
    let obs;
    try { obs = env.observe(); } catch (e) {
      // Some engine errors can only appear after a state transition; a masked
      // action never enters history. If the engine itself reaches a state
      // with zero legal answers, the failure is surfaced rather than hidden.
      throw e;
    }
    if (obs.done) break;
    const actions = obs.actions.slice();
    const features = obs.features.slice();
    let chose = false;
    while (actions.length) {
      const i = Math.floor(rng() * features.length);
      const result = env.step(actions[i].cmd);
      if (!result.rejected) { chose = true; break; }
      rejected++;
      actions.splice(i, 1);
      features.splice(i, 1);
    }
    expect(chose).toBe(true);
  }
  const rec = env.record();
  expect(replayRecord(rec).steps).toBe(rec.steps);
  expect(rec.rejectedActions.length).toBe(rejected);
  expect(rec.history.length).toBe(rec.steps + 1);
});

test('F-11: trainer writes real manifest/metrics/game records that replay', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-train-test-'));
  try {
    const runId = 'unit-run';
    const paths = runPaths(root, runId);
    const result = trainRun({
      root, runId, seed: 'unit-seed', label: '单元测试', iterations: 1, gamesPerIter: 1,
      maxSteps: 80, epochs: 1, checkpointEvery: 1, minibatch: 256,
    });
    expect(result.status).toBe('completed');
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    expect(manifest.format).toBe('ptcg-train-run-v1');
    expect(manifest.workerProcesses).toBe(1);
    expect(manifest.hardware.cpus).toBeGreaterThan(0);
    expect(manifest.checkpoints.map((c) => c.iteration)).toContain(0);
    expect(manifest.checkpoints.map((c) => c.iteration)).toContain(1);
    const metrics = fs.readFileSync(paths.metrics, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(metrics.length).toBe(1);
    expect(metrics[0].games).toBe(1);
    expect(metrics[0].steps).toBeGreaterThan(0);
    expect(metrics[0].stepsPerSecond).toBeGreaterThan(0);
    expect(metrics[0].totalGames).toBe(1);
    const gameFiles = fs.readdirSync(path.join(paths.games, 'iter-001')).filter((f) => f.endsWith('.json'));
    expect(gameFiles.length).toBe(1);
    const record = JSON.parse(fs.readFileSync(path.join(paths.games, 'iter-001', gameFiles[0]), 'utf8'));
    expect(record.format).toBe('ptcg-train-game-v1');
    expect(record.quick).toBe(false);
    expect(record.steps).toBe(metrics[0].steps);
    expect(replayRecord(record).steps).toBe(record.steps);
    // The summary used by the dashboard/workbench must read the same real run.
    const summaries = runSummaries(root);
    expect(summaries.length).toBe(1);
    expect(summaries[0].runId).toBe(runId);
    expect(summaries[0].status).toBe('completed');
    expect(summaries[0].totalGames).toBe(1);
    expect(summaries[0].iterationsCompleted).toBe(1);
    expect(summaries[0].latest.iteration).toBe(1);
    expect(summaries[0].workerProcesses).toBe(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
