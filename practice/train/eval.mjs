#!/usr/bin/env bun
// Fixed-seed evaluation. Each matchup is played twice per seed with the two
// policies swapping seats. Every game record is saved and replayable; the
// summary reports actual wins/losses/draws plus Wilson 95% intervals. No
// strength claims are inferred beyond the reported sample.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { playGame, scriptedPolicy, wilson } from './play.mjs';
import { PolicyModel } from './model.mjs';
import { runPaths, checkpointPath } from './trainer.mjs';
import { readJSON } from './io.mjs';

class RandomModel {
  choose(x, features, rng) { return { index: Math.floor(rng() * features.length) }; }
}
class ScriptedModel {
  choose(x, features, rng, opts) {
    const cmd = scriptedPolicy(opts.obs, opts.actions);
    const i = opts.actions.findIndex(a => JSON.stringify(a.cmd) === JSON.stringify(cmd));
    return { index: i < 0 ? 0 : i };
  }
}
class TrainedAdapter {
  constructor(model) { this.model = model; }
  choose(x, features, rng, opts) {
    return this.model.choose(x, features, rng, { sample: false });
  }
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function num(name, fallback) { const v = arg(name); return v === undefined ? fallback : Number(v); }

function resolvePolicy(spec, root) {
  if (spec === 'random') {
    return { adapter: new RandomModel(), info: { kind: 'baseline', name: 'random', label: '随机合法动作基线', runId: 'baseline-random' } };
  }
  if (spec === 'scripted') {
    return { adapter: new ScriptedModel(), info: { kind: 'baseline', name: 'scripted', label: '规则脚本基线（优先攻击）', runId: 'baseline-scripted' } };
  }
  const [runId, iterRaw] = spec.split(':');
  if (!runId || !/^[A-Za-z0-9_-]+$/.test(runId)) throw Error(`非法模型: ${spec}`);
  const wanted = iterRaw === undefined ? null : Number(iterRaw);
  const paths = runPaths(root, runId);
  const manifest = readJSON(paths.manifest);
  if (!manifest) throw Error(`run 不存在: ${runId}`);
  const cps = [...(manifest.checkpoints || [])].filter(c => fs.existsSync(checkpointPath(root, runId, c))).sort((a, b) => a.iteration - b.iteration);
  if (!cps.length) throw Error(`run ${runId} 没有 checkpoint`);
  const cp = wanted === null ? cps[cps.length - 1] : cps.find(c => c.iteration === wanted);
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

function main() {
  const root = path.resolve(arg('root', 'training'));
  const specA = arg('a', 'dragapult01-a');
  const specB = arg('b', 'dragapult01-b');
  const gamesPerOrientation = num('games', 10);
  const evalId = arg('eval', `eval-${Date.now()}`);
  if (!/^[A-Za-z0-9_-]+$/.test(evalId)) throw Error('eval id 需要字母数字/下划线/连字符');
  const seedPrefix = arg('seed-prefix', `eval:${evalId}`);
  const maxSteps = num('max-steps', 400);

  const A = resolvePolicy(specA, root);
  const B = resolvePolicy(specB, root);
  const evalDir = path.join(root, 'evaluations', evalId);
  fs.mkdirSync(path.join(evalDir, 'games'), { recursive: true });

  let aWins = 0, bWins = 0, draws = 0, truncated = 0;
  const results = [];
  const started = performance.now();
  let gameNo = 0;
  for (let i = 0; i < gamesPerOrientation; i++) {
    const seed = `${seedPrefix}:${i}`;
    for (const first of ['a', 'b']) {
      const aIsSeat1 = first === 'a';
      const modelA = aIsSeat1 ? A : B;
      const modelB = aIsSeat1 ? B : A;
      const gameId = `${evalId}__${String(i).padStart(3, '0')}__${aIsSeat1 ? 'a1' : 'a2'}`;
      const result = playGame({
        modelA: modelA.adapter, modelB: modelB.adapter, seed, deckIds: [1, 1],
        maxSteps, sample: false, timeline: false, gameId,
        modelAInfo: modelA.info, modelBInfo: modelB.info,
        meta: { matchType: 'evaluation', evalId, gameIndex: i, aIsSeat1 },
      });
      const rec = result.record;
      rec.evalId = evalId;
      rec.gameId = gameId;
      const w = rec.winnerSeat;
      const aSeat = aIsSeat1 ? 1 : 2;
      let outcome;
      if (w === aSeat) { aWins++; outcome = 'a'; }
      else if (w === (aSeat === 1 ? 2 : 1)) { bWins++; outcome = 'b'; }
      else if (rec.truncated) { truncated++; outcome = 'truncated'; }
      else { draws++; outcome = 'draw'; }
      // The raw record itself must remain replayable; do not embed anything
      // that changes history. Evaluation metadata goes in separate fields.
      fs.writeFileSync(path.join(evalDir, 'games', `${gameId}.json`), JSON.stringify(rec));
      results.push({
        gameId, seed, aSeat, winnerSeat: w, winnerName: rec.winnerName, outcome,
        steps: rec.steps, turns: rec.turns, truncated: rec.truncated, durationMs: rec.durationMs,
      });
      gameNo++;
    }
  }
  const total = gameNo;
  const aWinRate = total ? aWins / total : 0;
  const bWinRate = total ? bWins / total : 0;
  const decided = aWins + bWins;
  const summary = {
    format: 'ptcg-eval-v1',
    evalId,
    createdAt: new Date().toISOString(),
    root,
    a: { spec: specA, ...A.info },
    b: { spec: specB, ...B.info },
    config: {
      gamesPerOrientation, totalGames: total, sample: false, seatSwapped: true,
      maxSteps, seedPrefix, labelOrientation: 'a/b are policies, not fixed seats; orientations a1 and a2 swap seats',
    },
    games: total,
    seeds: gamesPerOrientation,
    aWins, bWins, draws, truncated,
    aWinRate, bWinRate,
    aWinRateDecided: decided ? aWins / decided : 0,
    bWinRateDecided: decided ? bWins / decided : 0,
    aCI95: wilson(aWins, total),
    bCI95: wilson(bWins, total),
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
