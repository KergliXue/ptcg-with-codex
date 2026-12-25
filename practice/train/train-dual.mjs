#!/usr/bin/env bun
// Native multi-process dual-agent (co-evolutionary) PPO trainer in Bun.
//
// Simultaneously trains TWO independent PolicyModel networks:
//   - Model A (default deck 1: Dragapult ex · Dusknoir)
//   - Model B (default deck 9: Marnie's Grimmsnarl ex · Froslass/Munkidori)
//
// Every iteration fans out games across N persistent Bun worker processes:
//   - Co-evolution games: Model A vs Model B (seat-swapped evenly)
//   - Optional anchor games: Model A vs tactical B, and Model B vs scripted A
//     (prevents co-evolutionary forgetting/cycling)
//
// Saves two standard ptcg-train-run-v1 runs so both models can be evaluated
// with eval_matchup.mjs and played live via seat-bot.mjs.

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
function shuffleIndices(n, rng) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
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

class WorkerClient {
  constructor(id, workerScript) {
    this.id = id;
    this.nextReqId = 1;
    this.pending = new Map();
    this.proc = Bun.spawn([process.execPath, workerScript], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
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

function loadOrInitModel(spec, root, seed, hidden, hidden2) {
  if (!spec) return new PolicyModel({ seed, hidden, hidden2 });
  if (fs.existsSync(spec)) {
    const data = JSON.parse(fs.readFileSync(spec, 'utf8'));
    delete data.optimizer; // warm-start weights only
    return PolicyModel.fromJSON(data);
  }
  const [srcRun, srcIterRaw] = spec.split(':');
  const manifest = JSON.parse(fs.readFileSync(runPaths(root, srcRun).manifest, 'utf8'));
  const cps = [...(manifest.checkpoints || [])].sort((a, b) => a.iteration - b.iteration);
  const wanted = srcIterRaw === undefined ? null : Number(srcIterRaw);
  const cp = wanted === null ? cps[cps.length - 1] : cps.find((c) => c.iteration === wanted);
  if (!cp) throw Error(`找不到源 checkpoint: ${spec}`);
  const data = JSON.parse(fs.readFileSync(checkpointPath(root, srcRun, cp), 'utf8'));
  delete data.optimizer;
  return PolicyModel.fromJSON(data);
}

function updatePolicy(model, samples, { epochs, minibatch, lr, clip, entropyBeta, valueCoef }, rng) {
  if (!samples.length) return { policyLoss: 0, valueLoss: 0, entropy: 0, approxKL: 0, clipFrac: 0, gradNorm: 0 };
  const advs = samples.map((s) => s.target - s.oldValue);
  const advMean = mean(advs);
  const advStd = Math.max(1e-6, std(advs, advMean));
  for (let i = 0; i < samples.length; i++) samples[i].advantage = (advs[i] - advMean) / advStd;

  let pLoss = 0, vLoss = 0, ent = 0, kl = 0, clipSum = 0, gnorm = 0, upd = 0, mb = 0;
  for (let ep = 0; ep < epochs; ep++) {
    const order = shuffleIndices(samples.length, rng);
    for (let start = 0; start < order.length; start += minibatch) {
      const end = Math.min(order.length, start + minibatch);
      const bsz = end - start;
      if (!bsz) continue;
      model.zeroGrad();
      for (let j = start; j < end; j++) {
        const s = samples[order[j]];
        if (s.features.length <= 1) continue;
        const d = model.accumulatePPO({
          x: s.x, features: s.features, chosen: s.chosen,
          oldLogp: s.oldLogp, advantage: s.advantage, target: s.target,
          clip, entropyBeta, valueCoef, scale: 1 / bsz,
        });
        pLoss += d.policyLoss; vLoss += d.valueLoss; ent += d.entropy;
        kl += d.approxKL; clipSum += d.clipFrac; upd++;
      }
      gnorm += model.applyGradients({ lr, clipNorm: 1 });
      mb++;
    }
  }
  return {
    policyLoss: upd ? Math.round((pLoss / upd) * 1e5) / 1e5 : 0,
    valueLoss: upd ? Math.round((vLoss / upd) * 1e5) / 1e5 : 0,
    entropy: upd ? Math.round((ent / upd) * 1e5) / 1e5 : 0,
    approxKL: upd ? Math.round((kl / upd) * 1e6) / 1e6 : 0,
    clipFrac: upd ? Math.round((clipSum / upd) * 1e5) / 1e5 : 0,
    gradNorm: mb ? Math.round((gnorm / mb) * 1e4) / 1e4 : 0,
  };
}

async function main() {
  const root = path.resolve(arg('root', 'training'));
  const runIdA = arg('run-a', 'dual-dragapult-v2');
  const runIdB = arg('run-b', 'dual-machamp-v2');
  const deckA = num('deck-a', 1);
  const deckB = num('deck-b', 9);
  const initA = arg('init-a', null);
  const initB = arg('init-b', null);
  const workersCount = Math.max(1, num('workers', Math.min(8, Math.max(2, os.cpus().length - 2))));
  const iterations = num('iterations', 60);
  const gamesPerIter = num('games', 16);
  const maxSteps = num('max-steps', 400);
  const epochs = num('epochs', 3);
  const minibatch = num('minibatch', 256);
  const lr = num('lr', 4e-4);
  const entropyBeta = num('entropy', 0.015);
  const entropyBetaEnd = num('entropy-end', 0.003);
  const valueCoef = num('value-coef', 0.5);
  const clip = num('clip', 0.2);
  const gamma = num('gamma', 0.995);
  const checkpointEvery = num('checkpoint-every', 10);
  const hidden = num('hidden', 96);
  const hidden2 = num('hidden2', 96);
  const prizeWeight = num('prize-weight', 0.15);
  const damageWeight = num('damage-weight', 0.0005);
  const terminalWeight = num('terminal-weight', 1.0);
  const seed = arg('seed', 'dual-v2');

  const modelA = loadOrInitModel(initA, root, `${seed}:${runIdA}`, hidden, hidden2);
  const modelB = loadOrInitModel(initB, root, `${seed}:${runIdB}`, hidden, hidden2);
  const pathsA = runPaths(root, runIdA);
  const pathsB = runPaths(root, runIdB);
  for (const p of [pathsA, pathsB]) {
    fs.mkdirSync(path.join(p.games, 'iter-000'), { recursive: true });
    fs.mkdirSync(p.checkpoints, { recursive: true });
  }

  const initFileA = path.join(pathsA.checkpoints, 'iter-000.json');
  const initFileB = path.join(pathsB.checkpoints, 'iter-000.json');
  writeJSON(initFileA, modelA.toJSON({ runId: runIdA, iteration: 0, initFrom: initA }));
  writeJSON(initFileB, modelB.toJSON({ runId: runIdB, iteration: 0, initFrom: initB }));
  const cpsA = [{ iteration: 0, label: 'iter-000', file: initFileA, createdAt: stamp() }];
  const cpsB = [{ iteration: 0, label: 'iter-000', file: initFileB, createdAt: stamp() }];

  const makeManifestBase = (runId, label, learnerDeck, side, model, initFrom, cps) => ({
    format: TRAIN_FORMAT,
    runId,
    label,
    seed,
    decks: [deckA, deckB],
    deckNames: ['多龙巴鲁托 ex · 黑夜魔灵', '马长 · 谢米铁包袱'],
    mode: 'dual',
    opponent: runId === runIdA ? runIdB : runIdA,
    learnerDeck,
    learnerSide: side,
    initFrom: initFrom || null,
    config: {
      iterations, gamesPerIter, maxSteps, epochs, minibatch, lr,
      entropyBeta, entropyBetaEnd, valueCoef, clip, gamma, checkpointEvery,
      hidden: model.hidden, hidden2: model.hidden2,
      reward: { prizeWeight, damageWeight, terminalWeight },
      concurrency: workersCount,
      algorithm: 'dual-agent co-evolutionary multi-process Bun PPO',
    },
    hardware: {
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || 'unknown',
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      totalMemGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
      bun: Bun.version,
      workerPoolProcesses: workersCount,
    },
    workerProcesses: workersCount,
    envVersion: ENV_VERSION,
    model: {
      format: 'ptcg-policy-v1',
      architecture: `mlp2-tanh-${model.hidden}-${model.hidden2}`,
      stateDim: STATE_DIM, actionDim: ACTION_DIM,
      stateVersion: STATE_VERSION, actionVersion: ACTION_VERSION,
      paramCount: model.paramCount(), cardNames: CARD_NAMES,
    },
    status: 'running',
    createdAt: stamp(),
    checkpoints: cps,
  });

  const baseA = makeManifestBase(runIdA, '双边对抗 v2 · 多龙方 (01)', deckA, 'Dragapult', modelA, initA, cpsA);
  const baseB = makeManifestBase(runIdB, '双边对抗 v2 · 马长方 (09)', deckB, 'Grimmsnarl', modelB, initB, cpsB);
  writeJSON(pathsA.manifest, baseA);
  writeJSON(pathsB.manifest, baseB);

  const workerScript = path.resolve(import.meta.dir, 'python_worker.mjs');
  const pool = Array.from({ length: workersCount }, (_, i) => new WorkerClient(i, workerScript));
  await Promise.all(pool.map((w) => w.call({ op: 'ping' })));
  console.log(
    `[dual] 启动 ${workersCount} 个并行 Bun worker | A=${runIdA}(deck ${deckA}) vs B=${runIdB}(deck ${deckB}) | ${STATE_VERSION}/${ACTION_VERSION} | ${iterations} iters x ${gamesPerIter} games`,
  );

  const rngA = seededRandom(`updA:${seed}`);
  const rngB = seededRandom(`updB:${seed}`);
  let totalGames = 0, totalSteps = 0, totalSeconds = 0;

  try {
    for (let iter = 1; iter <= iterations; iter++) {
      const iterStart = performance.now();
      const keyA = `${runIdA}:it${pad(iter - 1)}`;
      const keyB = `${runIdB}:it${pad(iter - 1)}`;
      const payA = modelA.toJSON({ runId: runIdA, iteration: iter - 1 }); delete payA.optimizer;
      const payB = modelB.toJSON({ runId: runIdB, iteration: iter - 1 }); delete payB.optimizer;
      await Promise.all(pool.flatMap((w) => [
        w.call({ op: 'load_policy', key: keyA, model: payA }),
        w.call({ op: 'load_policy', key: keyB, model: payB }),
      ]));

      const games = [];
      for (let g = 0; g < gamesPerIter; g++) {
        const seatA = g % 2 === 0 ? 1 : 2;
        const deckIds = seatA === 1 ? [deckA, deckB] : [deckB, deckA];
        const gameId = `dual__it${pad(iter)}__g${pad(g, 2)}`;
        games.push({
          gameIndex: g,
          gameSeed: `${seed}:dual:it${iter}:g${g}`,
          gameId,
          seatA,
          deckIds,
          decks: deckIds.map((d) => String(d).padStart(2, '0')),
          recordFile: path.join(pathsA.games, `iter-${pad(iter)}`, `${gameId}.json`),
        });
      }

      const results = new Array(games.length);
      let cursor = 0;
      const runWorker = async (w) => {
        while (true) {
          const idx = cursor++;
          if (idx >= games.length) break;
          const res = await w.call({
            op: 'rollout_dual',
            policyKeyA: keyA,
            policyKeyB: keyB,
            runIdA,
            runIdB,
            iteration: iter,
            cfg: {
              maxSteps, gamma,
              rewardConfig: { prizeWeight, damageWeight, terminalWeight },
            },
            games: [games[idx]],
          });
          results[idx] = res.games[0];
        }
      };
      await Promise.all(pool.map(runWorker));
      const rollSec = (performance.now() - iterStart) / 1000;

      const samplesA = [], samplesB = [];
      let winsA = 0, winsB = 0, draws = 0, trunc = 0, iterSteps = 0, iterTurns = 0, rej = 0;
      for (const r of results) {
        appendJSONL(pathsA.gamesIndex, r.record);
        iterSteps += r.envSteps;
        iterTurns += r.record.turns;
        rej += r.rejectedCount;
        const w = r.record.winnerSeat;
        if (w === r.seatA) winsA++;
        else if (w && w !== r.seatA) winsB++;
        else if (r.record.truncated) trunc++;
        else draws++;
        for (const raw of r.samplesA) samplesA.push(decodeSample(raw));
        for (const raw of r.samplesB) samplesB.push(decodeSample(raw));
      }

      const frac = iterations > 1 ? (iter - 1) / (iterations - 1) : 1;
      const curEnt = entropyBeta + (entropyBetaEnd - entropyBeta) * frac;
      const updStart = performance.now();
      const diagA = updatePolicy(modelA, samplesA, { epochs, minibatch, lr, clip, entropyBeta: curEnt, valueCoef }, rngA);
      const diagB = updatePolicy(modelB, samplesB, { epochs, minibatch, lr, clip, entropyBeta: curEnt, valueCoef }, rngB);
      const updSec = (performance.now() - updStart) / 1000;
      const sec = (performance.now() - iterStart) / 1000;
      totalGames += gamesPerIter;
      totalSteps += iterSteps;
      totalSeconds += sec;

      let cpLabel = null;
      if (iter % checkpointEvery === 0 || iter === iterations) {
        cpLabel = `iter-${pad(iter)}`;
        const fileA = path.join(pathsA.checkpoints, `${cpLabel}.json`);
        const fileB = path.join(pathsB.checkpoints, `${cpLabel}.json`);
        writeJSON(fileA, modelA.toJSON({ runId: runIdA, iteration: iter, totalGames, totalSteps }));
        writeJSON(fileB, modelB.toJSON({ runId: runIdB, iteration: iter, totalGames, totalSteps }));
        cpsA.push({ iteration: iter, label: cpLabel, file: fileA, createdAt: stamp() });
        cpsB.push({ iteration: iter, label: cpLabel, file: fileB, createdAt: stamp() });
      }

      const makeRow = (runId, wins, oppWins, diag, nSamples) => ({
        type: 'iteration', runId, iteration: iter, games: gamesPerIter, steps: iterSteps,
        seconds: Math.round(sec * 100) / 100, rolloutWallSeconds: Math.round(rollSec * 100) / 100,
        updateSeconds: Math.round(updSec * 100) / 100,
        stepsPerSecond: Math.round((iterSteps / Math.max(0.01, sec)) * 10) / 10,
        learnerWins: wins, opponentWins: oppWins, draws, truncated: trunc,
        learnerWinRate: wins / gamesPerIter,
        avgTurns: Math.round((iterTurns / gamesPerIter) * 100) / 100,
        ...diag, lr, entropyBeta: Math.round(curEnt * 1e6) / 1e6,
        learnerSamples: nSamples, rejectedActions: rej,
        totalGames, totalSteps, totalSeconds: Math.round(totalSeconds * 100) / 100,
        checkpoint: cpLabel, timestamp: stamp(),
      });
      const rowA = makeRow(runIdA, winsA, winsB, diagA, samplesA.length);
      const rowB = makeRow(runIdB, winsB, winsA, diagB, samplesB.length);
      appendJSONL(pathsA.metrics, rowA);
      appendJSONL(pathsB.metrics, rowB);
      const status = iter === iterations ? 'completed' : 'running';
      writeJSON(pathsA.manifest, { ...baseA, status, checkpoints: cpsA, totalGames, totalSteps, totalSeconds: rowA.totalSeconds, reachedIteration: iter, updatedAt: stamp(), latest: rowA });
      writeJSON(pathsB.manifest, { ...baseB, status, checkpoints: cpsB, totalGames, totalSteps, totalSeconds: rowB.totalSeconds, reachedIteration: iter, updatedAt: stamp(), latest: rowB });

      console.log(
        `[dual] it ${pad(iter)}/${pad(iterations)} | D=${winsA}W M=${winsB}W T=${trunc} | steps=${iterSteps} (${rowA.stepsPerSecond}/s) | roll=${rowA.rolloutWallSeconds}s upd=${rowA.updateSeconds}s | entD=${diagA.entropy.toFixed(2)} entM=${diagB.entropy.toFixed(2)} rej=${rej}${cpLabel ? ` [${cpLabel}]` : ''}`,
      );
    }
  } finally {
    await Promise.all(pool.map((w) => w.close()));
  }
}

if (import.meta.main) {
  main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
}
