#!/usr/bin/env bun
// CLI: bun practice/train/train.mjs --run dragapult01-a --label "多龙01 · 模型A" --seed a --iterations 30 --games 6
import fs from 'node:fs';
import path from 'node:path';
import { trainRun, runPaths } from './trainer.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function flag(name) { return process.argv.includes(`--${name}`); }
function num(name, fallback) {
  const v = arg(name, undefined);
  return v === undefined ? fallback : Number(v);
}

const runId = arg('run', 'dragapult01-a');
const root = arg('root', path.resolve('training'));
const resume = flag('resume');
// On resume, anything not passed on the command line falls back to the run's
// manifest, so `--run <id> --resume` continues the same experiment (seed,
// iteration budget, hyper-parameters) instead of silently switching to the
// fresh-run defaults.
let prior = null;
if (resume) {
  const manifestFile = path.join(root, 'runs', runId, 'manifest.json');
  if (fs.existsSync(manifestFile)) prior = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
}
const priorCfg = prior?.config || {};
const label = arg('label', prior?.label ?? `多龙01 · ${runId}`);
const seed = arg('seed', prior?.seed ?? runId);
const opts = {
  runId,
  label,
  seed,
  root,
  iterations: num('iterations', priorCfg.iterations ?? 30),
  gamesPerIter: num('games', priorCfg.gamesPerIter ?? 6),
  maxSteps: num('max-steps', priorCfg.maxSteps ?? 400),
  epochs: num('epochs', priorCfg.epochs ?? 3),
  minibatch: num('minibatch', priorCfg.minibatch ?? 256),
  lr: num('lr', priorCfg.lr ?? 3e-4),
  entropyBeta: num('entropy', priorCfg.entropyBeta ?? 0.01),
  entropyBetaEnd: num('entropy-end', priorCfg.entropyBetaEnd ?? 0.004),
  valueCoef: num('value-coef', priorCfg.valueCoef ?? 0.5),
  clip: num('clip', priorCfg.clip ?? 0.2),
  gamma: num('gamma', priorCfg.gamma ?? 0.995),
  checkpointEvery: num('checkpoint-every', priorCfg.checkpointEvery ?? 5),
  damageWeight: num('damage-weight', priorCfg.reward?.damageWeight ?? 0),
  prizeWeight: num('prize-weight', priorCfg.reward?.prizeWeight ?? 0.1),
  terminalWeight: num('terminal-weight', priorCfg.reward?.terminalWeight ?? 1),
  resume,
};
try {
  trainRun(opts);
} catch (e) {
  // Leave an honest failed marker; do not pretend a run completed.
  const paths = runPaths(opts.root, runId);
  if (fs.existsSync(paths.manifest)) {
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    manifest.status = 'failed';
    manifest.error = String(e?.stack || e);
    manifest.updatedAt = new Date().toISOString();
    fs.writeFileSync(paths.manifest, JSON.stringify(manifest));
  }
  console.error(e);
  process.exit(1);
}
