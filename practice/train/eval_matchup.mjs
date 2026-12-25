#!/usr/bin/env bun
// Fixed-seed, seat-and-deck swapped evaluation for asymmetric matchups.
//
// Existing eval.mjs assumes a mirror deck (both seats deck 1). This evaluator
// keeps each POLICY tied to its deck: every seed is played once with the
// learner's Dragapult in seat 1 and once with it in seat 2 (opponent deck takes
// the other seat). Both deterministic policies and baselines are supported.
//
// Example:
//   bun practice/train/eval_matchup.mjs --learner dragapult09-c:60 \
//     --learner-deck 1 --opponent scripted --opponent-deck 9 --games 20 \
//     --eval final-060-c-vs-scripted-machamp

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PolicyModel } from './model.mjs';
import { playGame, scriptedPolicy, tacticalPolicy, wilson } from './play.mjs';
import { runPaths, checkpointPath } from './trainer.mjs';
import { readJSON } from './io.mjs';

class RandomModel {
  choose(x, features, rng) { return { index: Math.floor(rng() * features.length) }; }
}
class ScriptedModel {
  constructor(fn = scriptedPolicy) { this.fn = fn; }
  choose(x, features, rng, opts) {
    // Scripted/tactical uses only the public player view/legal actions it is handed.
    const cmd = this.fn(opts.obs, opts.actions);
    let index = opts.actions.findIndex((a) => JSON.stringify(a.cmd) === JSON.stringify(cmd));
    if (index < 0) index = 0;
    return { index };
  }
}
class TrainedAdapter {
  constructor(model) { this.model = model; }
  choose(x, features, rng) { return this.model.choose(x, features, rng, { sample: false }); }
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function num(name, fallback) { const v = arg(name); return v === undefined ? fallback : Number(v); }

function resolvePolicy(spec, root, role) {
  if (spec === 'random') {
    return { adapter: new RandomModel(), info: { kind: 'baseline', name: 'random', label: '随机合法动作基线', runId: 'baseline-random' } };
  }
  if (spec === 'scripted') {
    return { adapter: new ScriptedModel(scriptedPolicy), info: { kind: 'baseline', name: 'scripted', label: '规则脚本基线（优先攻击）', runId: 'baseline-scripted' } };
  }
  if (spec === 'tactical') {
    return { adapter: new ScriptedModel(tacticalPolicy), info: { kind: 'baseline', name: 'tactical', label: '进阶战术脚本（马长展开/贴能/移伤）', runId: 'baseline-tactical' } };
  }
  const [runId, iterRaw] = spec.split(':');
  if (!runId || !/^[A-Za-z0-9_-]+$/.test(runId)) throw Error(`非法 ${role} 模型: ${spec}`);
  const wanted = iterRaw === undefined ? null : Number(iterRaw);
  const paths = runPaths(root, runId);
  const manifest = readJSON(paths.manifest);
  if (!manifest) throw Error(`run 不存在: ${runId}`);
  const cps = [...(manifest.checkpoints || [])]
    .filter((c) => fs.existsSync(checkpointPath(root, runId, c)))
    .sort((a, b) => a.iteration - b.iteration);
  if (!cps.length) throw Error(`run ${runId} 没有 checkpoint`);
  const cp = wanted === null ? cps[cps.length - 1] : cps.find((c) => c.iteration === wanted);
  if (!cp) throw Error(`run ${runId} 没有 iter-${String(wanted).padStart(3, '0')}`);
  const model = PolicyModel.fromJSON(readJSON(checkpointPath(root, runId, cp)));
  return {
    adapter: new TrainedAdapter(model),
    info: {
      kind: 'trained', runId, checkpoint: cp.label, iteration: cp.iteration,
      label: `${manifest.label || runId} · ${cp.label}`,
    },
  };
}

function deckName(id) {
  return ({ 1: '多龙巴鲁托 ex · 黑夜魔灵', 9: '马长 · 谢米铁包袱' })[id] || `deck-${id}`;
}

function main() {
  const root = path.resolve(arg('root', 'training'));
  const learnerSpec = arg('learner', null);
  if (!learnerSpec) throw Error('需要 --learner RUN[:ITER]');
  const learnerDeck = num('learner-deck', 1);
  const opponentSpec = arg('opponent', 'scripted');
  const opponentDeck = num('opponent-deck', 9);
  if (learnerDeck === opponentDeck) throw Error('此工具用于非镜像对局；镜像请用 eval.mjs');
  const gamesPerOrientation = num('games', 20);
  const evalId = arg('eval', `matchup-${Date.now()}`);
  if (!/^[A-Za-z0-9_-]+$/.test(evalId)) throw Error('eval id 需要字母数字/下划线/连字符');
  const seedPrefix = arg('seed-prefix', `eval:${evalId}`);
  const maxSteps = num('max-steps', 400);

  const learner = resolvePolicy(learnerSpec, root, 'learner');
  const opponent = resolvePolicy(opponentSpec, root, 'opponent');
  const evalDir = path.join(root, 'evaluations', evalId);
  fs.mkdirSync(path.join(evalDir, 'games'), { recursive: true });

  let learnerWins = 0, opponentWins = 0, draws = 0, truncated = 0;
  const results = [];
  const started = performance.now();
  let gameNo = 0;
  for (let i = 0; i < gamesPerOrientation; i++) {
    const seed = `${seedPrefix}:${i}`;
    // orientation 0: learner in seat 1; orientation 1: learner in seat 2.
    for (const learnerSeat of [1, 2]) {
      const opponentSeat = learnerSeat === 1 ? 2 : 1;
      const deckIds = learnerSeat === 1 ? [learnerDeck, opponentDeck] : [opponentDeck, learnerDeck];
      const modelA = learnerSeat === 1 ? learner : opponent; // seat 1
      const modelB = learnerSeat === 1 ? opponent : learner; // seat 2
      const infoA = learnerSeat === 1 ? learner.info : opponent.info;
      const infoB = learnerSeat === 1 ? opponent.info : learner.info;
      const gameId = `${evalId}__${String(i).padStart(3, '0')}__l${learnerSeat}`;
      const result = playGame({
        modelA: modelA.adapter, modelB: modelB.adapter, seed, deckIds,
        maxSteps, sample: false, timeline: false, gameId,
        modelAInfo: infoA, modelBInfo: infoB,
        meta: { matchType: 'evaluation', evalId, gameIndex: i, learnerSeat, opponentSeat, learnerDeck, opponentDeck },
      });
      const rec = result.record;
      rec.evalId = evalId;
      rec.gameId = gameId;
      rec.matchup = { learnerSpec, learnerSeat, learnerDeck, opponentSpec, opponentSeat, opponentDeck };
      const w = rec.winnerSeat;
      let outcome;
      if (w === learnerSeat) { learnerWins++; outcome = 'learner'; }
      else if (w === opponentSeat) { opponentWins++; outcome = 'opponent'; }
      else if (rec.truncated) { truncated++; outcome = 'truncated'; }
      else { draws++; outcome = 'draw'; }
      fs.writeFileSync(path.join(evalDir, 'games', `${gameId}.json`), JSON.stringify(rec));
      results.push({
        gameId, seed, learnerSeat, opponentSeat, deckIds, winnerSeat: w, winnerName: rec.winnerName,
        outcome, steps: rec.steps, turns: rec.turns, truncated: rec.truncated, durationMs: rec.durationMs,
      });
      gameNo++;
    }
  }
  const total = gameNo;
  const decided = learnerWins + opponentWins;
  const summary = {
    format: 'ptcg-eval-matchup-v1',
    evalId,
    createdAt: new Date().toISOString(),
    root,
    a: { spec: learnerSpec, deck: learnerDeck, deckName: deckName(learnerDeck), role: 'learner', ...learner.info },
    b: { spec: opponentSpec, deck: opponentDeck, deckName: deckName(opponentDeck), role: 'opponent', ...opponent.info },
    config: {
      gamesPerOrientation, totalGames: total, sample: false, seatSwapped: true, deckSwappedWithPolicy: true,
      maxSteps, seedPrefix, labelOrientation: 'a/learner is always the Dragapult-side policy; seats 1 and 2 are both evaluated',
      learnerDeck, opponentDeck,
    },
    games: total, seeds: gamesPerOrientation,
    learnerWins, opponentWins, draws, truncated,
    aWins: learnerWins, bWins: opponentWins, // compatibility aliases for existing summary readers
    learnerWinRate: total ? learnerWins / total : 0,
    opponentWinRate: total ? opponentWins / total : 0,
    learnerWinRateDecided: decided ? learnerWins / decided : 0,
    opponentWinRateDecided: decided ? opponentWins / decided : 0,
    aWinRate: total ? learnerWins / total : 0,
    bWinRate: total ? opponentWins / total : 0,
    learnerCI95: wilson(learnerWins, total),
    opponentCI95: wilson(opponentWins, total),
    aCI95: wilson(learnerWins, total),
    bCI95: wilson(opponentWins, total),
    seconds: Math.round((performance.now() - started) / 10) / 100,
    hardware: {
      cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model || 'unknown',
      platform: `${os.platform()} ${os.release()}`, totalMemGiB: Math.round(os.totalmem() / 2 ** 30 * 10) / 10,
      bun: typeof Bun !== 'undefined' ? Bun.version : 'unknown',
    },
    results,
  };
  fs.writeFileSync(path.join(evalDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  try { main(); } catch (e) { console.error(e?.stack || e); process.exit(1); }
}
