import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trainRun, runPaths, checkpointPath } from './train/trainer.mjs';

const BASE = { maxSteps: 80, epochs: 1, minibatch: 256, checkpointEvery: 1 };

test('resume trims work past its latest checkpoint, never duplicates iterations, and survives moved checkpoints', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-resume-test-'));
  try {
    const runId = 'resume-unit';
    const seed = 'resume-unit-seed';
    trainRun({ ...BASE, root, runId, seed, label: '续训测试', iterations: 2, gamesPerIter: 1 });
    const paths = runPaths(root, runId);
    const manifestBefore = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    expect(manifestBefore.checkpoints.map((c) => c.iteration)).toEqual([0, 1, 2]);
    const metricsBefore = fs.readFileSync(paths.metrics, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(metricsBefore.map((m) => m.iteration)).toEqual([1, 2]);

    // Simulate what the paused real runs look like after the workspace is
    // copied to another machine: the newest checkpoint is iter-1 (iter-2 was
    // played but never checkpointed) and the stored absolute checkpoint paths
    // point to a different machine's filesystem.
    const manifest = {
      ...manifestBefore,
      checkpoints: manifestBefore.checkpoints
        .filter((c) => c.iteration <= 1)
        .map((c) => ({ ...c, file: `/nonexistent-other-machine/${c.label}.json` })),
      totalGames: 99,
      totalSteps: 99999,
      reachedIteration: 2,
      status: 'paused',
    };
    fs.writeFileSync(paths.manifest, JSON.stringify(manifest));
    const movedCp = manifest.checkpoints.find((c) => c.iteration === 1);
    expect(fs.existsSync(movedCp.file)).toBe(false);
    expect(checkpointPath(root, runId, movedCp)).toBe(path.join(paths.checkpoints, 'iter-001.json'));

    const result = trainRun({ ...BASE, root, runId, seed, label: '续训测试', iterations: 2, gamesPerIter: 1, resume: true });
    expect(result.status).toBe('completed');

    const metrics = fs.readFileSync(paths.metrics, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(metrics.map((m) => m.iteration)).toEqual([1, 2]);
    expect(metrics[1].totalGames).toBe(2);
    const index = fs.readFileSync(paths.gamesIndex, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(index.map((g) => g.iteration)).toEqual([1, 2]);

    const manifestAfter = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    expect(manifestAfter.totalGames).toBe(2);
    expect(manifestAfter.totalSteps).toBe(metrics[1].totalSteps);
    expect(manifestAfter.reachedIteration).toBe(2);
    expect(manifestAfter.checkpoints.map((c) => c.iteration)).toEqual([0, 1, 2]);
    // The pre-checkpoint iteration-2 game files were moved aside, not lost.
    expect(fs.existsSync(path.join(paths.games, 'iter-002', `${runId}__it002__g00.json`))).toBe(true);
    expect(fs.existsSync(path.join(paths.dir, 'rolled-back'))).toBe(true);
    const rolled = fs.readdirSync(path.join(paths.dir, 'rolled-back'));
    expect(rolled.length).toBe(1);
    expect(fs.existsSync(path.join(paths.dir, 'rolled-back', rolled[0], 'iter-002'))).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resume restores Adam state so it matches an uninterrupted run', () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-resume-exact-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-resume-exact-b-'));
  try {
    const base = { ...BASE, runId: 'exact-run', seed: 'exact-seed', label: '精确续训' };
    trainRun({ ...base, root: rootA, iterations: 2, gamesPerIter: 1 });
    trainRun({ ...base, root: rootB, iterations: 1, gamesPerIter: 1 });
    trainRun({ ...base, root: rootB, iterations: 2, gamesPerIter: 1, resume: true });
    const cpA = JSON.parse(fs.readFileSync(path.join(runPaths(rootA, 'exact-run').checkpoints, 'iter-002.json'), 'utf8'));
    const cpB = JSON.parse(fs.readFileSync(path.join(runPaths(rootB, 'exact-run').checkpoints, 'iter-002.json'), 'utf8'));
    expect(cpB.weights).toEqual(cpA.weights);
    expect(cpB.optimizer.adamT).toBe(cpA.optimizer.adamT);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

test('resume continues from the checkpoint weights (not a fresh model)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-resume-weights-'));
  try {
    const runId = 'resume-weights';
    const seed = 'resume-weights-seed';
    trainRun({ ...BASE, root, runId, seed, label: '权重测试', iterations: 1, gamesPerIter: 1 });
    const paths = runPaths(root, runId);
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    const cpBefore = JSON.parse(fs.readFileSync(checkpointPath(root, runId, manifest.checkpoints.at(-1)), 'utf8'));
    trainRun({ ...BASE, root, runId, seed, label: '权重测试', iterations: 2, gamesPerIter: 1, resume: true });
    const cpAfter = JSON.parse(fs.readFileSync(path.join(paths.checkpoints, 'iter-002.json'), 'utf8'));
    // The resumed iteration should change the weights away from iter-001.
    expect(JSON.stringify(cpAfter.weights.W1)).not.toBe(JSON.stringify(cpBefore.weights.W1));
    const manifestAfter = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    expect(manifestAfter.reachedIteration).toBe(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
