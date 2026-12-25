#!/usr/bin/env bun
// Native multi-process PPO trainer in Bun.
//
// Spawns N persistent `python_worker.mjs` child processes to run authoritative
// JS/Bun rollouts in parallel across CPU cores, while this coordinator runs
// double-precision PolicyModel PPO updates and writes standard ptcg-train-run-v1
// manifests, metrics, replayable games, and checkpoints.
//
// Example:
//   bun practice/train/train-mp.mjs \
//     --run dragapult09-v2 --mode asymmetric --learner-deck 1 --opponent-deck 9 \
//     --opponent tactical --workers 8 --iterations 80 --games 16

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PolicyModel } from './model.mjs';
import { seededRandom } from '../rng.mjs';
import {
  STATE_DIM, ACTION_DIM, STATE_VERSION, ACTION_VERSION, CARD_NAMES,
} from './features.mjs';
import { ENV_VERSION } from './env.mjs';
import { runPaths, checkpointPath, TRAIN_FORMAT } from './trainer.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function flag(name) { return process.argv.includes(`--${name}`); }
function num(name, fallback) {
  const v = arg(name, undefined);
  return v === undefined ? fallback : Number(v);
}
function pad(n, w = 3) { return String(n).padStart(w, '0'); }
function stamp() { return new Date().toISOString(); }
function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
function appendJSONL(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + '\n');
}
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
function std(a, m = mean(a)) {
  if (!a.length) return 0;
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
}
function deckName(id) {
  return ({
    1: '多龙巴鲁托 ex · 黑夜魔灵',
    9: '马长 · 谢米铁包袱',
  })[id] || `deck-${id}`;
}

class WorkerClient {
  constructor(id, workerScript) {
    this.id = id;
    this.nextReqId = 1;
    this.pending = new Map();
    this.proc = Bun.spawn([process.execPath, workerScript], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this._readStdout();
    this._readStderr();
  }

  async _readStdout() {
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.ok) entry.resolve(msg);
            else entry.reject(new Error(msg.error || 'worker error'));
          }
        }
      }
    } catch (e) {
      for (const [, p] of this.pending) p.reject(e);
      this.pending.clear();
    }
  }

  async _readStderr() {
    const reader = this.proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text.trim()) process.stderr.write(`[w${this.id}] ${text}`);
      }
    } catch {}
  }

  call(payload) {
    const id = this.nextReqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
    });
  }

  async close() {
    try { await this.call({ op: 'quit' }); } catch {}
    try { this.proc.kill(); } catch {}
  }
}

function decodeSample(raw) {
  const buf = Buffer.from(raw.x, 'base64');
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const features = raw.features.map((f) => ({ indices: f.i, values: f.v }));
  return {
    x: f32,
    features,
    chosen: raw.chosen,
    oldLogp: raw.oldLogp,
    oldValue: raw.oldValue,
    target: raw.target,
    seat: raw.seat,
  };
}

function shuffleIndices(n, rng) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function main() {
  const root = path.resolve(arg('root', 'training'));
  const runId = arg('run', 'dragapult09-v2');
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw Error(`非法 runId: ${runId}`);
  const mode = arg('mode', 'asymmetric');
  const learnerDeck = num('learner-deck', 1);
  const opponentDeck = num('opponent-deck', 9);
  const opponent = arg('opponent', 'tactical');
  const workersCount = Math.max(1, num('workers', Math.min(8, Math.max(2, os.cpus().length - 2))));
  const iterations = num('iterations', 60);
  const gamesPerIter = num('games', 16);
  const maxSteps = num('max-steps', 400);
  const epochs = num('epochs', 3);
  const minibatch = num('minibatch', 256);
  const lr = num('lr', 4e-4);
  const entropyBeta = num('entropy', 0.015);
  const entropyBetaEnd = num('entropy-end', 0.004);
  const valueCoef = num('value-coef', 0.5);
  const clip = num('clip', 0.2);
  const gamma = num('gamma', 0.995);
  const checkpointEvery = num('checkpoint-every', 10);
  const hidden = num('hidden', 96);
  const hidden2 = num('hidden2', 96);
  const prizeWeight = num('prize-weight', 0.15);
  const damageWeight = num('damage-weight', 0.0005);
  const terminalWeight = num('terminal-weight', 1.0);
  const seed = arg('seed', `${runId}-v2`);
  const label = arg('label', `多龙01 vs 马长09 · 多进程v2 (${opponent})`);
  const resume = flag('resume');
  const initFrom = arg('init-from', null);

  const paths = runPaths(root, runId);
  fs.mkdirSync(path.join(paths.games, 'iter-000'), { recursive: true });
  fs.mkdirSync(paths.checkpoints, { recursive: true });

  let model;
  let startIteration = 1;
  let totalGames = 0, totalSteps = 0, totalSeconds = 0;
  let checkpoints = [];

  if (resume && fs.existsSync(paths.manifest)) {
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    const cp = [...(manifest.checkpoints || [])].sort((a, b) => b.iteration - a.iteration)[0];
    if (!cp) throw Error('没有可恢复的 checkpoint');
    model = PolicyModel.fromJSON(JSON.parse(fs.readFileSync(checkpointPath(root, runId, cp), 'utf8')));
    startIteration = cp.iteration + 1;
    checkpoints = (manifest.checkpoints || []).filter((c) => c.iteration <= cp.iteration);
    totalGames = manifest.totalGames || 0;
    totalSteps = manifest.totalSteps || 0;
    totalSeconds = manifest.totalSeconds || 0;
  } else if (initFrom) {
    const [srcRun, srcIterRaw] = initFrom.split(':');
    const srcManifest = JSON.parse(fs.readFileSync(runPaths(root, srcRun).manifest, 'utf8'));
    const cps = [...(srcManifest.checkpoints || [])].sort((a, b) => a.iteration - b.iteration);
    const wanted = srcIterRaw === undefined ? null : Number(srcIterRaw);
    const cp = wanted === null ? cps[cps.length - 1] : cps.find((c) => c.iteration === wanted);
    if (!cp) throw Error(`找不到源 checkpoint: ${initFrom}`);
    const data = JSON.parse(fs.readFileSync(checkpointPath(root, srcRun, cp), 'utf8'));
    // Warm-start weights only (reset Adam moments).
    delete data.optimizer;
    model = PolicyModel.fromJSON(data);
    const initialFile = path.join(paths.checkpoints, 'iter-000.json');
    writeJSON(initialFile, model.toJSON({ runId, label, seed, iteration: 0, phase: 'warm-start', initFrom }));
    checkpoints = [{ iteration: 0, label: 'iter-000', file: initialFile, createdAt: stamp() }];
  } else {
    model = new PolicyModel({ seed: `${seed}:${runId}`, hidden, hidden2 });
    const initialFile = path.join(paths.checkpoints, 'iter-000.json');
    writeJSON(initialFile, model.toJSON({ runId, label, seed, iteration: 0, phase: 'initial' }));
    checkpoints = [{ iteration: 0, label: 'iter-000', file: initialFile, createdAt: stamp() }];
  }

  const decks = mode === 'self-play' ? [learnerDeck, learnerDeck] : [learnerDeck, opponentDeck];
  const manifestBase = {
    format: TRAIN_FORMAT,
    runId,
    label,
    seed,
    decks,
    deckNames: decks.map(deckName),
    mode,
    opponent: mode === 'asymmetric' ? opponent : null,
    learnerDeck: mode === 'asymmetric' ? learnerDeck : null,
    learnerSide: mode === 'asymmetric' ? 'Dragapult' : null,
    initFrom: initFrom || null,
    config: {
      iterations, gamesPerIter, maxSteps, epochs, minibatch, lr,
      entropyBeta, entropyBetaEnd, valueCoef, clip, gamma, checkpointEvery,
      hidden: model.hidden, hidden2: model.hidden2,
      reward: { prizeWeight, damageWeight, terminalWeight },
      concurrency: workersCount,
      algorithm: `multi-process Bun PPO (${mode}, opponent=${opponent})`,
    },
    hardware: {
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || 'unknown',
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      totalMemGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
      bun: Bun.version,
      workerPoolProcesses: workersCount,
      learnerProcesses: 1,
    },
    workerProcesses: workersCount,
    envVersion: ENV_VERSION,
    model: {
      format: 'ptcg-policy-v1',
      architecture: `mlp2-tanh-${model.hidden}-${model.hidden2}`,
      stateDim: STATE_DIM,
      actionDim: ACTION_DIM,
      stateVersion: STATE_VERSION,
      actionVersion: ACTION_VERSION,
      paramCount: model.paramCount(),
      cardNames: CARD_NAMES,
    },
    status: 'running',
    createdAt: stamp(),
    checkpoints,
  };
  writeJSON(paths.manifest, manifestBase);

  const workerScript = path.resolve(import.meta.dir, 'python_worker.mjs');
  const pool = Array.from({ length: workersCount }, (_, i) => new WorkerClient(i, workerScript));
  await Promise.all(pool.map((w) => w.call({ op: 'ping' })));
  console.log(
    `[${runId}] 启动 ${workersCount} 个并行 Bun worker | model=${STATE_VERSION}/${ACTION_VERSION} (${STATE_DIM}x${model.hidden}x${model.hidden2}x${ACTION_DIM}, ${model.paramCount()} params) | mode=${mode} vs ${opponent} | iters=${startIteration}..${iterations} x ${gamesPerIter} games`,
  );

  const updateRng = seededRandom(`update:${seed}:${runId}`);
  try {
    for (let iter = startIteration; iter <= iterations; iter++) {
      const iterStart = performance.now();
      const policyKey = `${runId}:it${pad(iter - 1)}`;
      const modelPayload = model.toJSON({ runId, iteration: iter - 1 });
      delete modelPayload.optimizer; // workers only need weights
      await Promise.all(pool.map((w) => w.call({ op: 'load_policy', key: policyKey, model: modelPayload })));

      // Build game descriptors for this iteration.
      const games = [];
      for (let g = 0; g < gamesPerIter; g++) {
        const gameSeed = `${seed}:${runId}:it${iter}:g${g}`;
        const gameId = `${runId}__it${pad(iter)}__g${pad(g, 2)}`;
        let deckIds, learnerSeat;
        if (mode === 'self-play') {
          deckIds = [learnerDeck, learnerDeck];
          learnerSeat = null;
        } else if (g % 2 === 0) {
          deckIds = [learnerDeck, opponentDeck];
          learnerSeat = 1;
        } else {
          deckIds = [opponentDeck, learnerDeck];
          learnerSeat = 2;
        }
        games.push({
          gameIndex: g,
          gameSeed,
          gameId,
          deckIds,
          decks: deckIds.map((d) => String(d).padStart(2, '0')),
          learnerSeat,
          recordFile: path.join(paths.games, `iter-${pad(iter)}`, `${gameId}.json`),
        });
      }

      // Dynamic work-stealing fan-out across workers.
      const results = new Array(games.length);
      let cursor = 0;
      const runWorker = async (w) => {
        while (true) {
          const idx = cursor++;
          if (idx >= games.length) break;
          const res = await w.call({
            op: 'rollout',
            policyKey,
            runId,
            iteration: iter,
            mode,
            opponent,
            cfg: {
              maxSteps,
              gamma,
              rewardConfig: { prizeWeight, damageWeight, terminalWeight },
              opponentLabel: opponent === 'tactical' ? '进阶战术 · 马长' : '规则脚本 · 马长',
            },
            games: [games[idx]],
          });
          results[idx] = res.games[0];
        }
      };
      await Promise.all(pool.map(runWorker));
      const rolloutWallSeconds = (performance.now() - iterStart) / 1000;

      // Aggregate samples and game stats.
      const samples = [];
      let seat1Wins = 0, seat2Wins = 0, draws = 0, truncated = 0;
      let learnerWins = 0, opponentWins = 0;
      let iterSteps = 0, iterTurns = 0, rejectedActions = 0;
      for (const r of results) {
        appendJSONL(paths.gamesIndex, r.record);
        iterSteps += r.envSteps;
        iterTurns += r.record.turns;
        rejectedActions += r.rejectedCount;
        const wSeat = r.record.winnerSeat;
        if (wSeat === 1) seat1Wins++;
        else if (wSeat === 2) seat2Wins++;
        else if (r.record.truncated) truncated++;
        else draws++;
        if (mode === 'asymmetric') {
          if (wSeat === r.learnerSeat) learnerWins++;
          else if (wSeat && wSeat !== r.learnerSeat) opponentWins++;
        }
        for (const raw of r.samples) samples.push(decodeSample(raw));
      }

      // Compute normalized advantages.
      const advs = samples.map((s) => s.target - s.oldValue);
      const advMean = mean(advs);
      const advStd = Math.max(1e-6, std(advs, advMean));
      for (let i = 0; i < samples.length; i++) samples[i].advantage = (advs[i] - advMean) / advStd;

      // Linearly anneal entropy bonus.
      const frac = iterations > 1 ? (iter - 1) / (iterations - 1) : 1;
      const curEntropyBeta = entropyBeta + (entropyBetaEnd - entropyBeta) * frac;

      const updStart = performance.now();
      let pLossSum = 0, vLossSum = 0, entSum = 0, klSum = 0, clipSum = 0, gradNormSum = 0, updCount = 0, mbCount = 0;
      for (let ep = 0; ep < epochs; ep++) {
        const order = shuffleIndices(samples.length, updateRng);
        for (let start = 0; start < order.length; start += minibatch) {
          const end = Math.min(order.length, start + minibatch);
          const bsz = end - start;
          if (!bsz) continue;
          model.zeroGrad();
          for (let j = start; j < end; j++) {
            const s = samples[order[j]];
            if (s.features.length <= 1) continue; // skip forced single-action steps
            const d = model.accumulatePPO({
              x: s.x,
              features: s.features,
              chosen: s.chosen,
              oldLogp: s.oldLogp,
              advantage: s.advantage,
              target: s.target,
              clip,
              entropyBeta: curEntropyBeta,
              valueCoef,
              scale: 1 / bsz,
            });
            pLossSum += d.policyLoss;
            vLossSum += d.valueLoss;
            entSum += d.entropy;
            klSum += d.approxKL;
            clipSum += d.clipFrac;
            updCount++;
          }
          gradNormSum += model.applyGradients({ lr, clipNorm: 1 });
          mbCount++;
        }
      }
      const updateSeconds = (performance.now() - updStart) / 1000;
      const seconds = (performance.now() - iterStart) / 1000;
      totalGames += gamesPerIter;
      totalSteps += iterSteps;
      totalSeconds += seconds;

      let cpLabel = null;
      if (iter % checkpointEvery === 0 || iter === iterations) {
        cpLabel = `iter-${pad(iter)}`;
        const cpFile = path.join(paths.checkpoints, `${cpLabel}.json`);
        writeJSON(cpFile, model.toJSON({ runId, label, seed, iteration: iter, totalGames, totalSteps }));
        checkpoints.push({ iteration: iter, label: cpLabel, file: cpFile, createdAt: stamp() });
      }

      const row = {
        type: 'iteration',
        runId,
        iteration: iter,
        games: gamesPerIter,
        steps: iterSteps,
        seconds: Math.round(seconds * 100) / 100,
        rolloutWallSeconds: Math.round(rolloutWallSeconds * 100) / 100,
        updateSeconds: Math.round(updateSeconds * 100) / 100,
        gamesPerSecond: Math.round((gamesPerIter / Math.max(0.01, seconds)) * 1000) / 1000,
        stepsPerSecond: Math.round((iterSteps / Math.max(0.01, seconds)) * 10) / 10,
        seat1Wins, seat2Wins, draws, truncated,
        learnerWins: mode === 'asymmetric' ? learnerWins : seat1Wins,
        opponentWins: mode === 'asymmetric' ? opponentWins : seat2Wins,
        learnerWinRate: mode === 'asymmetric' ? learnerWins / gamesPerIter : seat1Wins / gamesPerIter,
        avgTurns: Math.round((iterTurns / gamesPerIter) * 100) / 100,
        avgSteps: Math.round((iterSteps / gamesPerIter) * 100) / 100,
        policyLoss: updCount ? Math.round((pLossSum / updCount) * 1e5) / 1e5 : 0,
        valueLoss: updCount ? Math.round((vLossSum / updCount) * 1e5) / 1e5 : 0,
        entropy: updCount ? Math.round((entSum / updCount) * 1e5) / 1e5 : 0,
        approxKL: updCount ? Math.round((klSum / updCount) * 1e6) / 1e6 : 0,
        clipFrac: updCount ? Math.round((clipSum / updCount) * 1e5) / 1e5 : 0,
        gradNorm: mbCount ? Math.round((gradNormSum / mbCount) * 1e4) / 1e4 : 0,
        lr,
        entropyBeta: Math.round(curEntropyBeta * 1e6) / 1e6,
        learnerSamples: samples.length,
        rejectedActions,
        totalGames,
        totalSteps,
        totalSeconds: Math.round(totalSeconds * 100) / 100,
        checkpoint: cpLabel,
        timestamp: stamp(),
      };
      appendJSONL(paths.metrics, row);
      writeJSON(paths.manifest, {
        ...manifestBase,
        status: iter === iterations ? 'completed' : 'running',
        checkpoints,
        totalGames,
        totalSteps,
        totalSeconds: row.totalSeconds,
        reachedIteration: iter,
        updatedAt: stamp(),
        latest: row,
      });

      const wrPct = (row.learnerWinRate * 100).toFixed(1);
      console.log(
        `[${runId}] it ${pad(iter)}/${pad(iterations)} | wr=${wrPct}% (${row.learnerWins}W-${row.opponentWins}L-${truncated}T) | steps=${iterSteps} (${row.stepsPerSecond}/s) | roll=${row.rolloutWallSeconds}s upd=${row.updateSeconds}s | ent=${row.entropy.toFixed(3)} vloss=${row.valueLoss.toFixed(3)} rej=${rejectedActions}${cpLabel ? ` [${cpLabel}]` : ''}`,
      );
    }
  } finally {
    await Promise.all(pool.map((w) => w.close()));
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e?.stack || e);
    process.exit(1);
  });
}
