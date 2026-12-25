// Self-play PPO trainer for the 01 mirror. One process = one model/run; the
// owner can launch two runs to obtain two independently initialised models.
// Every game is persisted as a replayable record before the update.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { TrainingEnv } from './env.mjs';
import { PolicyModel, ARCHITECTURE } from './model.mjs';
import { seededRandom } from '../rng.mjs';
import {
  STATE_DIM, ACTION_DIM, STATE_VERSION, ACTION_VERSION, CARD_NAMES,
} from './features.mjs';
import { ENV_VERSION } from './env.mjs';

export const TRAIN_FORMAT = 'ptcg-train-run-v1';
const DEFAULT = {
  iterations: 30,
  gamesPerIter: 6,
  maxSteps: 400,
  epochs: 3,
  minibatch: 256,
  lr: 3e-4,
  entropyBeta: 0.01,
  entropyBetaEnd: 0.004,
  valueCoef: 0.5,
  clip: 0.2,
  gamma: 0.995,
  checkpointEvery: 5,
  hidden: 64,
  hidden2: 64,
  damageWeight: 0,
  prizeWeight: 0.1,
  terminalWeight: 1,
};

function stamp() { return new Date().toISOString(); }
function pad(n, width = 3) { return String(n).padStart(width, '0'); }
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
function readJSONL(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}
function hardware() {
  return {
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || 'unknown',
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    totalMemGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    bun: typeof Bun !== 'undefined' ? Bun.version : 'unknown',
    node: process.version,
  };
}
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
function std(a, m = mean(a)) {
  if (!a.length) return 0;
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
}

export function runPaths(root, runId) {
  const dir = path.join(root, 'runs', runId);
  return {
    dir,
    manifest: path.join(dir, 'manifest.json'),
    metrics: path.join(dir, 'metrics.jsonl'),
    gamesIndex: path.join(dir, 'games', 'index.jsonl'),
    checkpoints: path.join(dir, 'checkpoints'),
    games: path.join(dir, 'games'),
  };
}

// Manifests store the absolute path of each checkpoint. Those paths stop
// existing when the workspace is copied to another machine (e.g. Mac ->
// Windows), so resolve the conventional in-run location first and only fall
// back to the recorded path.
export function checkpointPath(root, runId, cp) {
  const label = cp?.label || `iter-${pad(cp?.iteration ?? 0)}`;
  const local = path.join(root, 'runs', runId, 'checkpoints', `${label}.json`);
  if (fs.existsSync(local)) return local;
  if (cp?.file && fs.existsSync(cp.file)) return cp.file;
  return local;
}

function rewriteJSONL(file, rows) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  fs.renameSync(tmp, file);
}

// On resume only the latest saved checkpoint is authoritative. A pause can
// happen mid-iteration (partial games) or after e.g. iteration 33 while the
// newest checkpoint is iteration 30. Drop metrics/game-index rows beyond the
// checkpoint and move their game files aside (never delete) so those
// iterations are replayed once instead of being duplicated in the metrics.
function trimToCheckpoint(paths, cpIteration) {
  const metrics = readJSONL(paths.metrics);
  const keptMetrics = metrics.filter((m) => m.iteration <= cpIteration);
  if (keptMetrics.length !== metrics.length) rewriteJSONL(paths.metrics, keptMetrics);
  const index = readJSONL(paths.gamesIndex);
  const keptIndex = index.filter((g) => !(Number(g.iteration) > cpIteration));
  if (keptIndex.length !== index.length) rewriteJSONL(paths.gamesIndex, keptIndex);

  let rolledBack = null;
  if (fs.existsSync(paths.games)) {
    for (const name of fs.readdirSync(paths.games)) {
      const m = /^iter-(\d+)$/.exec(name);
      if (!m || Number(m[1]) <= cpIteration) continue;
      const src = path.join(paths.games, name);
      if (!fs.statSync(src).isDirectory()) continue;
      if (!rolledBack) rolledBack = path.join(paths.dir, 'rolled-back', String(Date.now()));
      fs.mkdirSync(rolledBack, { recursive: true });
      fs.renameSync(src, path.join(rolledBack, name));
    }
  }
  return {
    totalGames: keptMetrics.reduce((n, m) => n + (m.games || 0), 0),
    totalSteps: keptMetrics.reduce((n, m) => n + (m.steps || 0), 0),
    totalSeconds: keptMetrics.length ? (keptMetrics[keptMetrics.length - 1].totalSeconds || 0) : 0,
  };
}

export function trainRun(options = {}) {
  const root = options.root || path.resolve('training');
  const runId = options.runId;
  if (!runId || !/^[A-Za-z0-9_-]+$/.test(runId)) throw Error('runId 需要是字母数字/下划线/连字符');
  const cfg = { ...DEFAULT, ...options };
  const paths = runPaths(root, runId);
  fs.mkdirSync(path.join(paths.games, 'iter-000'), { recursive: true });
  fs.mkdirSync(paths.checkpoints, { recursive: true });

  // Resume support: load the latest checkpoint and metrics, continue at the
  // next iteration. A fresh run starts from the initial random model.
  let model;
  let startIteration = 1;
  let totalGames = 0, totalSteps = 0, totalSeconds = 0;
  let checkpoints = [];
  const manifest = fs.existsSync(paths.manifest)
    ? JSON.parse(fs.readFileSync(paths.manifest, 'utf8'))
    : null;
  if (options.resume && manifest) {
    const cp = [...(manifest.checkpoints || [])].sort((a, b) => b.iteration - a.iteration)[0];
    if (!cp) throw Error('没有可恢复的 checkpoint');
    const data = JSON.parse(fs.readFileSync(checkpointPath(root, runId, cp), 'utf8'));
    model = PolicyModel.fromJSON(data);
    startIteration = cp.iteration + 1;
    checkpoints = (manifest.checkpoints || []).filter((c) => c.iteration <= cp.iteration);
    ({ totalGames, totalSteps, totalSeconds } = trimToCheckpoint(paths, cp.iteration));
  } else {
    model = new PolicyModel({ seed: `${cfg.seed}:${runId}`, hidden: cfg.hidden, hidden2: cfg.hidden2 });
    const initial = model.toJSON({ runId, label: cfg.label, seed: cfg.seed, iteration: 0, phase: 'initial' });
    const initialFile = path.join(paths.checkpoints, 'iter-000.json');
    writeJSON(initialFile, initial);
    checkpoints = [{ iteration: 0, label: 'iter-000', file: initialFile, createdAt: stamp() }];
  }

  const manifestBase = {
    format: TRAIN_FORMAT,
    runId,
    label: cfg.label || runId,
    seed: cfg.seed,
    decks: cfg.deckIds || [1, 1],
    deckNames: ['多龙巴鲁托 ex · 黑夜魔灵', '多龙巴鲁托 ex · 黑夜魔灵'],
    config: {
      iterations: cfg.iterations,
      gamesPerIter: cfg.gamesPerIter,
      maxSteps: cfg.maxSteps,
      epochs: cfg.epochs,
      minibatch: cfg.minibatch,
      lr: cfg.lr,
      entropyBeta: cfg.entropyBeta,
      entropyBetaEnd: cfg.entropyBetaEnd,
      valueCoef: cfg.valueCoef,
      clip: cfg.clip,
      gamma: cfg.gamma,
      checkpointEvery: cfg.checkpointEvery,
      hidden: cfg.hidden,
      hidden2: cfg.hidden2,
      concurrency: 1,
      reward: { prizeWeight: cfg.prizeWeight, damageWeight: cfg.damageWeight, terminalWeight: cfg.terminalWeight },
      algorithm: 'self-play PPO (A2C-style reward, clipped objective)',
    },
    hardware: hardware(),
    workerProcesses: 1,
    envVersion: ENV_VERSION,
    model: {
      format: 'ptcg-policy-v1',
      architecture: ARCHITECTURE,
      stateDim: STATE_DIM,
      actionDim: ACTION_DIM,
      stateVersion: STATE_VERSION,
      actionVersion: ACTION_VERSION,
      paramCount: model.paramCount(),
      cardNames: CARD_NAMES,
    },
    status: 'running',
    createdAt: manifest?.createdAt || stamp(),
  };
  writeJSON(paths.manifest, {
    ...manifestBase, checkpoints, totalGames, totalSteps, totalSeconds,
    reachedIteration: startIteration - 1, updatedAt: stamp(),
  });

  const lr = cfg.lr;
  let recentReturn = { 1: [], 2: [] };
  const runStart = performance.now();
  const resumeMetrics = options.resume && fs.existsSync(paths.metrics)
    ? readJSONL(paths.metrics) : [];

  for (let iteration = startIteration; iteration <= cfg.iterations; iteration++) {
    const iterStart = performance.now();
    const gamesSummary = [];
    const allSamples = [];
    let seat1Wins = 0, seat2Wins = 0, draws = 0, truncated = 0, gamesFinished = 0;
    let steps = 0, turns = 0, winsForReturn = 0;

    for (let gameIndex = 0; gameIndex < cfg.gamesPerIter; gameIndex++) {
      const gameId = `${runId}__it${pad(iteration)}__g${pad(gameIndex, 2)}`;
      const gameSeed = `${cfg.seed}:${runId}:it${iteration}:g${gameIndex}`;
      const env = new TrainingEnv({
        seed: gameSeed,
        deckIds: cfg.deckIds || [1, 1],
        maxSteps: cfg.maxSteps,
        meta: {
          runId,
          iteration,
          gameIndex,
          gameId,
          model: `iter-${pad(iteration - 1)}`,
          seatModels: [`iter-${pad(iteration - 1)}`, `iter-${pad(iteration - 1)}`],
          selfPlay: true,
          decks: ['01', '01'],
        },
        history: true,
        rewardConfig: { prizeWeight: cfg.prizeWeight, damageWeight: cfg.damageWeight, terminalWeight: cfg.terminalWeight },
      });
      const rng = seededRandom(`sample:${gameSeed}`);
      const traj = [];
      const rewards = [];
      let terminal = false;
      while (true) {
        const obs = env.observe();
        if (obs.done) { terminal = true; break; }
        // Mask any action the engine rejects at execution time and retry with
        // the policy restricted to the remaining actions.
        const actions = obs.actions.slice();
        const features = obs.features.slice();
        let pick, result, chosenCmd;
        while (true) {
          pick = model.choose(obs.x, features, rng, { sample: true });
          chosenCmd = actions[pick.index].cmd;
          result = env.step(chosenCmd);
          if (!result.rejected) break;
          actions.splice(pick.index, 1);
          features.splice(pick.index, 1);
          if (!actions.length) throw Error(`所有候选动作均被引擎拒绝: ${obs.view.question?.type || 'turn'} ${result.error}`);
        }
        traj.push({
          x: obs.x, features, chosen: pick.index,
          oldLogp: pick.logp, oldValue: pick.value, seat: obs.seat,
        });
        rewards.push(result.rewards);
        if (result.done) { terminal = true; break; }
      }
      const rec = env.record();
      if (!terminal) throw Error(`环境未终止 game=${gameId}`);
      const gameSteps = traj.length;
      // Compute Monte-Carlo returns for the seat that acted at each step.
      let G1 = 0, G2 = 0;
      const targets = new Array(traj.length);
      for (let t = traj.length - 1; t >= 0; t--) {
        G1 = rewards[t][0] + cfg.gamma * G1;
        G2 = rewards[t][1] + cfg.gamma * G2;
        targets[t] = traj[t].seat === 1 ? G1 : G2;
      }
      // Final G for each seat: same backward pass, now at t=-1.
      let finalG1 = 0, finalG2 = 0;
      for (let t = rewards.length - 1; t >= 0; t--) {
        finalG1 = rewards[t][0] + cfg.gamma * finalG1;
        finalG2 = rewards[t][1] + cfg.gamma * finalG2;
      }
      recentReturn[1].push(finalG1);
      recentReturn[2].push(finalG2);
      for (let t = 0; t < traj.length; t++) {
        allSamples.push({
          x: traj[t].x,
          features: traj[t].features,
          chosen: traj[t].chosen,
          oldLogp: traj[t].oldLogp,
          oldValue: traj[t].oldValue,
          target: targets[t],
          seat: traj[t].seat,
        });
      }
      if (rec.winnerSeat === 1) seat1Wins++;
      else if (rec.winnerSeat === 2) seat2Wins++;
      else if (!rec.truncated) draws++;
      if (rec.truncated) truncated++;
      if (!rec.truncated) gamesFinished++;
      steps += gameSteps;
      turns += rec.turns;

      // Persist every game before touching the policy.
      const meta = {
        ...env.meta,
        gameId,
        file: `${gameId}.json`,
        recordVersion: rec.format,
        weightsIteration: iteration - 1,
      };
      rec.meta = meta;
      rec.gameId = gameId;
      rec.runId = runId;
      rec.iteration = iteration;
      rec.model = { label: `iter-${pad(iteration - 1)}`, iteration: iteration - 1, runId };
      rec.seatModels = [
        { runId, label: `iter-${pad(iteration - 1)}`, iteration: iteration - 1 },
        { runId, label: `iter-${pad(iteration - 1)}`, iteration: iteration - 1 },
      ];
      const gameFile = path.join(paths.games, `iter-${pad(iteration)}`, `${gameId}.json`);
      writeJSON(gameFile, rec);
      appendJSONL(paths.gamesIndex, {
        gameId, iteration, gameIndex, seed: gameSeed, file: path.relative(root, gameFile),
        steps: rec.steps, turns: rec.turns, winnerSeat: rec.winnerSeat, winnerName: rec.winnerName,
        truncated: rec.truncated, reason: rec.reason, durationMs: rec.durationMs, createdAt: rec.createdAt,
      });
      gamesSummary.push({
        gameIndex, gameId, steps: gameSteps, turns: rec.turns, winnerSeat: rec.winnerSeat,
        truncated: rec.truncated, durationMs: rec.durationMs,
      });
    }

    // PPO update. Rewards are zero-sum and the MC return is the acting seat's
    // own return; advantages are normalized per iteration.
    let advMean = mean(allSamples.map(s => s.target - s.oldValue));
    let advStd = std(allSamples.map(s => s.target - s.oldValue), advMean);
    if (!Number.isFinite(advStd) || advStd < 1e-8) advStd = 1;
    for (const s of allSamples) s.advantage = (s.target - s.oldValue - advMean) / advStd;

    const entropyBeta = cfg.entropyBeta + (cfg.entropyBetaEnd - cfg.entropyBeta) *
      (cfg.iterations > 1 ? (iteration - 1) / (cfg.iterations - 1) : 0);
    let policyLosses = [], valueLosses = [], entropies = [], kls = [], clips = [], gradNorms = [];
    const order = allSamples.map((_, i) => i);
    let shuffleRng = seededRandom(`shuffle:${cfg.seed}:${runId}:it${iteration}`);
    for (let epoch = 0; epoch < cfg.epochs; epoch++) {
      // Fisher-Yates with seeded RNG so a resumed/training run is reproducible.
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(shuffleRng() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      for (let start = 0; start < order.length; start += cfg.minibatch) {
        const batch = order.slice(start, start + cfg.minibatch);
        model.zeroGrad();
        const scale = 1 / batch.length;
        for (const idx of batch) {
          const s = allSamples[idx];
          const stat = model.accumulatePPO({
            x: s.x, features: s.features, chosen: s.chosen, oldLogp: s.oldLogp,
            advantage: s.advantage, target: s.target, clip: cfg.clip,
            entropyBeta, valueCoef: cfg.valueCoef, scale,
          });
          policyLosses.push(stat.policyLoss);
          valueLosses.push(stat.valueLoss);
          entropies.push(stat.entropy);
          kls.push(stat.approxKL);
          clips.push(stat.clipFrac);
        }
        const gn = model.applyGradients({ lr, clipNorm: 1 });
        gradNorms.push(gn);
      }
    }

    const iterationSeconds = (performance.now() - iterStart) / 1000;
    totalGames += cfg.gamesPerIter;
    totalSteps += steps;
    totalSeconds = (performance.now() - runStart) / 1000 + (manifest?.totalSeconds || 0);
    const elapsed = (performance.now() - runStart) / 1000;
    const recentCount = Math.min(20, recentReturn[1].length);
    const avgReturn1 = mean(recentReturn[1].slice(-recentCount));
    const avgReturn2 = mean(recentReturn[2].slice(-recentCount));

    // Checkpoint after the update. Checkpoint iter-N contains the policy that
    // will play iteration N+1 games.
    let checkpoint = null;
    if (iteration % cfg.checkpointEvery === 0 || iteration === cfg.iterations) {
      checkpoint = `iter-${pad(iteration)}`;
      const cpFile = path.join(paths.checkpoints, `${checkpoint}.json`);
      writeJSON(cpFile, model.toJSON({
        runId, label: cfg.label, seed: cfg.seed, iteration,
        totalGames, totalSteps, checkpoint,
      }));
      checkpoints.push({ iteration, label: checkpoint, file: cpFile, createdAt: stamp() });
    }

    const metric = {
      type: 'iteration',
      runId,
      iteration,
      games: cfg.gamesPerIter,
      steps,
      seconds: Math.round(iterationSeconds * 100) / 100,
      gamesPerSecond: Math.round((cfg.gamesPerIter / iterationSeconds) * 1000) / 1000,
      stepsPerSecond: Math.round((steps / iterationSeconds) * 10) / 10,
      seat1Wins, seat2Wins, draws, truncated, gamesFinished,
      winRateSeat1: gamesFinished ? Math.round((seat1Wins / gamesFinished) * 10000) / 10000 : 0,
      winRateSeat2: gamesFinished ? Math.round((seat2Wins / gamesFinished) * 10000) / 10000 : 0,
      avgTurns: Math.round((turns / cfg.gamesPerIter) * 100) / 100,
      avgSteps: Math.round((steps / cfg.gamesPerIter) * 100) / 100,
      meanReturnSeat1: Math.round(avgReturn1 * 10000) / 10000,
      meanReturnSeat2: Math.round(avgReturn2 * 10000) / 10000,
      policyLoss: Math.round(mean(policyLosses) * 100000) / 100000,
      valueLoss: Math.round(mean(valueLosses) * 100000) / 100000,
      entropy: Math.round(mean(entropies) * 100000) / 100000,
      approxKL: Math.round(mean(kls) * 1000000) / 1000000,
      clipFrac: Math.round(mean(clips) * 100000) / 100000,
      gradNorm: Math.round(mean(gradNorms) * 10000) / 10000,
      lr,
      entropyBeta: Math.round(entropyBeta * 1000000) / 1000000,
      epochs: cfg.epochs,
      totalGames,
      totalSteps,
      totalSeconds: Math.round(totalSeconds * 100) / 100,
      checkpoint,
      timestamp: stamp(),
    };
    appendJSONL(paths.metrics, metric);

    const latestManifest = {
      ...manifestBase,
      checkpoints,
      totalGames, totalSteps, totalSeconds: metric.totalSeconds,
      reachedIteration: iteration,
      latest: metric,
      updatedAt: stamp(),
      status: iteration === cfg.iterations ? 'completed' : 'running',
    };
    writeJSON(paths.manifest, latestManifest);
    console.log(`[${runId}] iter ${iteration}/${cfg.iterations} games ${cfg.gamesPerIter} steps ${steps} ` +
      `win ${seat1Wins}:${seat2Wins} draw ${draws} trunc ${truncated} ` +
      `steps/s ${metric.stepsPerSecond} policy ${metric.policyLoss} value ${metric.valueLoss} ` +
      `entropy ${metric.entropy} ${checkpoint ? 'checkpoint ' + checkpoint : ''}`);
  }

  // Mark the run completed, retaining final state. (If a later iteration threw,
  // the caller writes a failed manifest.)
  const finalManifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  finalManifest.status = 'completed';
  finalManifest.updatedAt = stamp();
  writeJSON(paths.manifest, finalManifest);
  return finalManifest;
}

export function listRuns(root = path.resolve('training')) {
  const runsDir = path.join(root, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir).filter(d => fs.existsSync(path.join(runsDir, d, 'manifest.json'))).map(runId => {
    const paths = runPaths(root, runId);
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    const metrics = readJSONL(paths.metrics);
    const latest = metrics[metrics.length - 1] || manifest.latest || null;
    return { manifest, metrics, latest };
  });
}
