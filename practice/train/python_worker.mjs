#!/usr/bin/env bun
// Persistent rollout worker for the Python PPO learner.
//
// The JS/Bun process remains the authority for the simulator, legal actions,
// features, sampling RNG, rewards and replay records. Python owns the learner:
// it sends weight snapshots, receives trajectories and applies gradients.
// Protocol: one JSON object per stdin line, one response per stdout line.
// stdout is reserved for protocol; any diagnostics must go to stderr.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { TrainingEnv, ENV_VERSION } from './env.mjs';
import { PolicyModel } from './model.mjs';
import { scriptedPolicy, tacticalPolicy } from './play.mjs';
import { seededRandom } from '../rng.mjs';

// Never let accidental logging corrupt the line-delimited protocol.
console.log = (...args) => console.error(...args);

const policies = new Map();
const MAX_CACHED_POLICIES = 24;
const pad = (n, width = 3) => String(n).padStart(width, '0');

function rememberPolicy(key, model) {
  policies.delete(key);
  policies.set(key, model);
  while (policies.size > MAX_CACHED_POLICIES) {
    const oldest = policies.keys().next().value;
    policies.delete(oldest);
  }
}

function writeJSONAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function encodeX(x) {
  return Buffer.from(x.buffer, x.byteOffset, x.byteLength).toString('base64');
}

function compactActionFeatures(features) {
  // The sparse representation is already compact; copying plain arrays keeps
  // the wire payload free of typed-array implementation details.
  return features.map((f) => ({ i: Array.from(f.indices), v: Array.from(f.values) }));
}

// `mode` is either self-play (both seats use the loaded policy) or asymmetric
// (the loaded policy controls only `learnerSeat`; the other seat is scripted).
function rolloutGame(policy, req, game) {
  const cfg = req.cfg;
  const mode = req.mode || 'self-play';
  const gamma = cfg.gamma;
  const iteration = game.iteration ?? req.iteration;
  const weightsIteration = iteration - 1;
  const weightLabel = `iter-${pad(weightsIteration)}`;
  const runId = req.runId;
  const learnerInfo = { runId, label: weightLabel, iteration: weightsIteration };
  const isSelfPlay = mode === 'self-play';
  const opponent = mode === 'asymmetric' ? { runId: `opponent-${req.opponent || 'scripted'}`, label: cfg.opponentLabel || '规则脚本对手', baseline: true } : null;
  const seatModels = isSelfPlay
    ? [{ ...learnerInfo }, { ...learnerInfo }]
    : [game.learnerSeat === 1 ? { ...learnerInfo } : { ...opponent }, game.learnerSeat === 2 ? { ...learnerInfo } : { ...opponent }];

  const env = new TrainingEnv({
    seed: game.gameSeed,
    deckIds: game.deckIds,
    maxSteps: cfg.maxSteps,
    meta: {
      runId,
      iteration,
      gameIndex: game.gameIndex,
      gameId: game.gameId,
      model: weightLabel,
      seatModels,
      selfPlay: isSelfPlay,
      decks: game.decks,
      ...(isSelfPlay ? {} : {
        learnerSeat: game.learnerSeat,
        learnerDeck: game.deckIds[game.learnerSeat - 1],
        opponent: req.opponent || 'scripted',
        opponentDeck: game.deckIds[game.learnerSeat === 1 ? 1 : 0],
      }),
    },
    history: true,
    rewardConfig: cfg.rewardConfig,
  });
  const rng = seededRandom(`sample:${game.gameSeed}`);
  const decisions = []; // learner decisions, with their env step index
  const rewards = [];
  let terminal = false;
  let envSteps = 0;
  let rejectedCount = 0;
  let actionCountTotal = 0;
  let actionCountMax = 0;

  while (true) {
    const obs = env.observe();
    if (obs.done) { terminal = true; break; }
    const actions = obs.actions.slice();
    const features = obs.features.slice();
    actionCountTotal += actions.length;
    if (actions.length > actionCountMax) actionCountMax = actions.length;
    const learnerActs = isSelfPlay || obs.seat === game.learnerSeat;
    let pick, result;
    while (true) {
      if (learnerActs) {
        pick = policy.choose(obs.x, features, rng, { sample: true });
      } else {
        // Same adapter semantics as eval.mjs's ScriptedModel: recompute the
        // scripted/tactical choice against the still-available action list on rejection.
        const oppFn = req.opponent === 'tactical' ? tacticalPolicy : scriptedPolicy;
        const cmd = oppFn(obs, actions);
        const key = JSON.stringify(cmd);
        let index = actions.findIndex((a) => JSON.stringify(a.cmd) === key);
        if (index < 0) index = 0;
        pick = { index };
      }
      result = env.step(actions[pick.index].cmd);
      if (!result.rejected) break;
      actions.splice(pick.index, 1);
      features.splice(pick.index, 1);
      rejectedCount++;
      if (!actions.length) throw Error(`所有候选动作均被引擎拒绝: ${obs.view.question?.type || 'turn'} ${result.error}`);
    }
    if (learnerActs) {
      decisions.push({
        step: envSteps,
        x: encodeX(obs.x),
        features: compactActionFeatures(features),
        chosen: pick.index,
        oldLogp: pick.logp,
        oldValue: pick.value,
        seat: obs.seat,
      });
    }
    rewards.push(result.rewards);
    envSteps++;
    if (result.done) { terminal = true; break; }
  }
  if (!terminal) throw Error(`环境未终止 game=${game.gameId}`);

  // Monte-Carlo returns for the seat that acted at each step. Discounting is
  // per environment step, including opponent steps in asymmetric games.
  const targets = new Array(rewards.length);
  let G1 = 0, G2 = 0;
  for (let t = rewards.length - 1; t >= 0; t--) {
    G1 = rewards[t][0] + gamma * G1;
    G2 = rewards[t][1] + gamma * G2;
    // Targets for both seats are kept because self-play stores both; asymmetric
    // games only read the learner-seat entry below.
    targets[t] = { 1: G1, 2: G2 };
  }
  for (const d of decisions) {
    d.target = targets[d.step][d.seat];
    delete d.step;
  }
  const finalG1 = G1, finalG2 = G2;

  const rec = env.record();
  if (!terminal) throw Error(`环境未终止 game=${game.gameId}`);
  rec.meta = {
    ...env.meta,
    gameId: game.gameId,
    file: `${game.gameId}.json`,
    recordVersion: rec.format,
    weightsIteration,
  };
  rec.gameId = game.gameId;
  rec.runId = runId;
  rec.iteration = iteration;
  rec.model = { label: weightLabel, iteration: weightsIteration, runId };
  rec.seatModels = seatModels;
  if (!isSelfPlay) {
    rec.learnerSeat = game.learnerSeat;
    rec.opponent = req.opponent || 'scripted';
  }
  // Persist before the policy update, exactly like the original trainer.
  writeJSONAtomic(game.recordFile, rec);

  return {
    gameId: game.gameId,
    gameIndex: game.gameIndex,
    learnerSeat: isSelfPlay ? null : game.learnerSeat,
    deckIds: game.deckIds,
    record: {
      gameId: game.gameId, iteration, gameIndex: game.gameIndex,
      steps: rec.steps, turns: rec.turns, winnerSeat: rec.winnerSeat,
      winnerName: rec.winnerName, truncated: rec.truncated, reason: rec.reason,
      durationMs: rec.durationMs, createdAt: rec.createdAt,
      rejectedActions: rec.rejectedActions?.length || 0,
    },
    envSteps,
    rejectedCount,
    actionCountTotal,
    actionCountMax,
    finalReturn: { 1: finalG1, 2: finalG2 },
    samples: decisions,
  };
}

function rolloutDualGame(policyA, policyB, req, game) {
  const cfg = req.cfg;
  const gamma = cfg.gamma;
  const iteration = game.iteration ?? req.iteration;
  const weightsIteration = iteration - 1;
  const weightLabel = `iter-${pad(weightsIteration)}`;
  const seatASeat = game.seatA; // 1 or 2 (which seat policyA sits in)
  const infoA = { runId: req.runIdA, label: weightLabel, iteration: weightsIteration };
  const infoB = { runId: req.runIdB, label: weightLabel, iteration: weightsIteration };
  const seatModels = seatASeat === 1 ? [infoA, infoB] : [infoB, infoA];

  const env = new TrainingEnv({
    seed: game.gameSeed,
    deckIds: game.deckIds,
    maxSteps: cfg.maxSteps,
    meta: {
      runId: `${req.runIdA}_vs_${req.runIdB}`,
      iteration,
      gameIndex: game.gameIndex,
      gameId: game.gameId,
      model: weightLabel,
      seatModels,
      selfPlay: false,
      dual: true,
      decks: game.decks,
      seatA: seatASeat,
    },
    history: true,
    rewardConfig: cfg.rewardConfig,
  });
  const rng = seededRandom(`sample:${game.gameSeed}`);
  const decisionsA = [];
  const decisionsB = [];
  const rewards = [];
  let terminal = false;
  let envSteps = 0;
  let rejectedCount = 0;

  while (true) {
    const obs = env.observe();
    if (obs.done) { terminal = true; break; }
    const actions = obs.actions.slice();
    const features = obs.features.slice();
    const isA = obs.seat === seatASeat;
    const pol = isA ? policyA : policyB;
    let pick, result;
    while (true) {
      pick = pol.choose(obs.x, features, rng, { sample: true });
      result = env.step(actions[pick.index].cmd);
      if (!result.rejected) break;
      actions.splice(pick.index, 1);
      features.splice(pick.index, 1);
      rejectedCount++;
      if (!actions.length) throw Error(`所有候选动作均被引擎拒绝: ${obs.view.question?.type || 'turn'} ${result.error}`);
    }
    const sample = {
      step: envSteps,
      x: encodeX(obs.x),
      features: compactActionFeatures(features),
      chosen: pick.index,
      oldLogp: pick.logp,
      oldValue: pick.value,
      seat: obs.seat,
    };
    if (isA) decisionsA.push(sample);
    else decisionsB.push(sample);
    rewards.push(result.rewards);
    envSteps++;
    if (result.done) { terminal = true; break; }
  }
  if (!terminal) throw Error(`环境未终止 game=${game.gameId}`);

  const targets = new Array(rewards.length);
  let G1 = 0, G2 = 0;
  for (let t = rewards.length - 1; t >= 0; t--) {
    G1 = rewards[t][0] + gamma * G1;
    G2 = rewards[t][1] + gamma * G2;
    targets[t] = { 1: G1, 2: G2 };
  }
  for (const d of decisionsA) { d.target = targets[d.step][d.seat]; delete d.step; }
  for (const d of decisionsB) { d.target = targets[d.step][d.seat]; delete d.step; }

  const rec = env.record();
  rec.gameId = game.gameId;
  rec.iteration = iteration;
  rec.seatModels = seatModels;
  if (game.recordFile) writeJSONAtomic(game.recordFile, rec);

  return {
    gameId: game.gameId,
    gameIndex: game.gameIndex,
    seatA: seatASeat,
    deckIds: game.deckIds,
    record: {
      gameId: game.gameId, iteration, gameIndex: game.gameIndex,
      steps: rec.steps, turns: rec.turns, winnerSeat: rec.winnerSeat,
      winnerName: rec.winnerName, truncated: rec.truncated, reason: rec.reason,
      durationMs: rec.durationMs, createdAt: rec.createdAt,
      rejectedActions: rec.rejectedActions?.length || 0,
    },
    envSteps,
    rejectedCount,
    samplesA: decisionsA,
    samplesB: decisionsB,
  };
}

async function handle(req) {
  switch (req.op) {
    case 'ping':
      return { id: req.id, ok: true, bun: Bun.version, envVersion: ENV_VERSION, pid: process.pid };
    case 'create_model': {
      const model = new PolicyModel({ seed: req.seed, hidden: req.hidden, hidden2: req.hidden2 });
      return { id: req.id, ok: true, model: model.toJSON(req.meta || {}) };
    }
    case 'load_policy': {
      const model = PolicyModel.fromJSON(req.model);
      rememberPolicy(req.key, model);
      return { id: req.id, ok: true, key: req.key, cached: policies.size };
    }
    case 'rollout': {
      const policy = policies.get(req.policyKey);
      if (!policy) throw Error(`未加载 policy ${req.policyKey}`);
      const games = [];
      for (const game of req.games) games.push(rolloutGame(policy, req, game));
      return { id: req.id, ok: true, games };
    }
    case 'rollout_dual': {
      const policyA = policies.get(req.policyKeyA);
      const policyB = policies.get(req.policyKeyB);
      if (!policyA || !policyB) throw Error(`未加载双边 policy ${req.policyKeyA} / ${req.policyKeyB}`);
      const games = [];
      for (const game of req.games) games.push(rolloutDualGame(policyA, policyB, req, game));
      return { id: req.id, ok: true, games };
    }
    case 'quit':
      return { id: req.id, ok: true, quit: true };
    default:
      throw Error(`未知 op: ${req.op}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let req;
  try { req = JSON.parse(line); } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: `bad json: ${e?.message || e}` }) + '\n');
    continue;
  }
  let response;
  try {
    response = await handle(req);
  } catch (e) {
    response = { id: req.id, ok: false, error: String(e?.stack || e) };
  }
  process.stdout.write(JSON.stringify(response) + '\n');
  if (req.op === 'quit') break;
}
