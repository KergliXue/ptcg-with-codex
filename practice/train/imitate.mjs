#!/usr/bin/env bun
// Supervised Behavior-Cloning (imitation) fine-tuner from human practice games.
//
// Replays finished practice room tables (or exported game histories) through
// the authoritative Match engine, extracts every decision made by the target
// human seat (default seat 1), and applies cross-entropy updates to a
// PolicyModel checkpoint.
//
// Typical uses:
//   1. Play Dragapult as seat 1 in the practice room to demonstrate good lines,
//      then fine-tune the Dragapult model on your saved table(s).
//   2. Play Machamp as seat 1, then train a Machamp shadow model from your games.
//
// Example:
//   bun practice/train/imitate.mjs \
//     --model dragapult09-v2:60 \
//     --tables practice/.local-12022/table \
//     --seat 1 --epochs 15 --lr 0.0005 \
//     --out training/runs/dragapult09-v2/checkpoints/iter-human.json

import fs from 'node:fs';
import path from 'node:path';
import { Match } from '../match.mjs';
import { PolicyModel } from './model.mjs';
import { legalActions } from './actions.mjs';
import { observationFeatures, actionFeatures } from './features.mjs';
import { runPaths, checkpointPath } from './trainer.mjs';
import { readJSON } from './io.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function flag(name) { return process.argv.includes(`--${name}`); }
function num(name, fallback) {
  const v = arg(name, undefined);
  return v === undefined ? fallback : Number(v);
}

function loadModel(spec, root) {
  if (fs.existsSync(spec)) return PolicyModel.fromJSON(readJSON(spec));
  const [runId, iterRaw] = String(spec).split(':');
  const manifest = readJSON(runPaths(root, runId).manifest);
  if (!manifest) throw Error(`找不到 run: ${runId}`);
  const cps = [...(manifest.checkpoints || [])]
    .filter((c) => fs.existsSync(checkpointPath(root, runId, c)))
    .sort((a, b) => a.iteration - b.iteration);
  const wanted = iterRaw === undefined ? null : Number(iterRaw);
  const cp = wanted === null ? cps[cps.length - 1] : cps.find((c) => c.iteration === wanted);
  if (!cp) throw Error(`找不到 checkpoint: ${spec}`);
  return PolicyModel.fromJSON(readJSON(checkpointPath(root, runId, cp)));
}

function extractSamplesFromTable(tableData, targetSeat) {
  const { ids, quick, history, decks } = tableData;
  if (!Array.isArray(history) || !history.length) return [];
  const replay = new Match(ids, !!quick, [history[0]], decks);
  const samples = [];
  for (const entry of history.slice(1)) {
    const seat = Array.isArray(entry) ? entry[0] : entry.seat;
    const cmd = Array.isArray(entry) ? entry[1] : entry.cmd;
    const rolls = Array.isArray(entry) ? entry[2] : entry.rolls;
    if (seat === targetSeat && cmd[0] !== 'concede' && cmd[0] !== 'reorder-hand' && cmd[0] !== 'reorder-bench') {
      const view = replay.view(seat);
      const actions = legalActions(replay, seat);
      const cmdKey = JSON.stringify(cmd);
      const chosen = actions.findIndex((a) => JSON.stringify(a.cmd) === cmdKey);
      if (chosen >= 0 && actions.length > 1) {
        samples.push({
          x: observationFeatures(view),
          features: actions.map((a) => actionFeatures(view, a.cmd)),
          chosen,
        });
      }
    }
    replay.reduce({ seat, cmd, rolls }, true);
  }
  return samples;
}

function main() {
  const root = path.resolve(arg('root', 'training'));
  const modelSpec = arg('model', null);
  const fresh = flag('fresh');
  if (!modelSpec && !fresh) throw Error('需要 --model RUN[:ITER] 或 --fresh');
  const tablesArg = arg('tables', 'practice/.local-12022/table');
  const targetSeat = num('seat', 1);
  const epochs = num('epochs', 12);
  const lr = num('lr', 3e-4);
  const hidden = num('hidden', 256);
  const hidden2 = num('hidden2', 256);
  const seed = arg('seed', 'imitate-init');
  const outFile = arg('out', null);
  if (!outFile) throw Error('需要 --out 输出路径');

  const model = fresh ? new PolicyModel({ seed, hidden, hidden2 }) : loadModel(modelSpec, root);
  const files = tablesArg.split(',').map((s) => s.trim()).filter(Boolean);
  const samples = [];
  for (const f of files) {
    if (!fs.existsSync(f)) { console.warn(`[imitate] 跳过不存在的文件: ${f}`); continue; }
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!data?.history) { console.warn(`[imitate] 跳过空对局: ${f}`); continue; }
    const got = extractSamplesFromTable(data, targetSeat);
    console.log(`[imitate] ${f}: 提取 ${got.length} 条 seat=${targetSeat} 决策样本 (decks=${JSON.stringify(data.ids)})`);
    samples.push(...got);
  }
  if (!samples.length) throw Error('没有提取到有效决策样本');

  for (let ep = 1; ep <= epochs; ep++) {
    model.zeroGrad();
    let lossSum = 0, accSum = 0;
    for (const s of samples) {
      const d = model.accumulateBC({ x: s.x, features: s.features, chosen: s.chosen, scale: 1 / samples.length });
      lossSum += d.loss;
      accSum += d.correct;
    }
    const gnorm = model.applyGradients({ lr, clipNorm: 1 });
    if (ep === 1 || ep === epochs || ep % 5 === 0) {
      console.log(
        `[imitate] epoch ${ep}/${epochs} | loss=${(lossSum / samples.length).toFixed(4)} | top1=${((accSum / samples.length) * 100).toFixed(1)}% | grad=${gnorm.toFixed(3)}`,
      );
    }
  }

  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(model.toJSON({ source: modelSpec, imitatedSamples: samples.length, epochs })));
  console.log(`[imitate] 已保存微调模型到 ${outFile}`);
}

if (import.meta.main) {
  try { main(); } catch (e) { console.error(e?.stack || e); process.exit(1); }
}
