#!/usr/bin/env bun
// Local offline server for:
//   - training dashboard (real run metrics read from training/runs)
//   - 01-vs-01 exhibition between two loaded checkpoints
//   - replay of eyeballed exhibition games and the compact training records
// It binds to localhost only. It never imports or starts practice/chat.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolicyModel } from './model.mjs';
import { playGame } from './play.mjs';
import { runPaths, checkpointPath } from './trainer.mjs';
import { loadReplay, findExhibition, findTrainingGame, findEvalGame } from './replay-data.mjs';
import { buildStandaloneReplayHtml, exportFileName } from './export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
}
const ROOT = path.resolve(arg('root', 'training'));
const PORT = Number(arg('port', '12100'));
const HOST = arg('host', '127.0.0.1');
const PUBLIC_DIR = path.join(__dirname, 'public');
const RUN_RE = /^[A-Za-z0-9_-]+$/;

function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function readJSONL(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
function err(message, status = 400) { return json({ error: message }, status); }

export function runSummaries(root = ROOT) {
  const runsDir = path.join(root, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir).filter(name => RUN_RE.test(name)).flatMap(runId => {
    const paths = runPaths(root, runId);
    const manifest = readJSON(paths.manifest);
    if (!manifest) return [];
    const metrics = readJSONL(paths.metrics);
    const latest = metrics[metrics.length - 1] || manifest.latest || null;
    return [{
      runId,
      label: manifest.label || runId,
      status: manifest.status || 'unknown',
      startedAt: manifest.createdAt || null,
      updatedAt: manifest.updatedAt || null,
      decks: manifest.decks || [1, 1],
      deckNames: manifest.deckNames || [],
      config: manifest.config || {},
      hardware: manifest.hardware || {},
      workerProcesses: manifest.workerProcesses || 1,
      latest,
      totalGames: metrics.reduce((n, m) => n + (m.games || 0), 0),
      totalSteps: metrics.reduce((n, m) => n + (m.steps || 0), 0),
      iterationsCompleted: metrics.length,
      checkpoints: manifest.checkpoints || [],
      error: manifest.error || null,
    }];
  }).sort((a, b) => a.runId.localeCompare(b.runId));
}

function runDetail(runId) {
  if (!RUN_RE.test(runId)) return null;
  const paths = runPaths(ROOT, runId);
  const manifest = readJSON(paths.manifest);
  if (!manifest) return null;
  const metrics = readJSONL(paths.metrics);
  const checkpoints = manifest.checkpoints || [];
  const index = readJSONL(paths.gamesIndex);
  const recentGames = index.slice(-50).reverse();
  return { manifest, metrics, checkpoints, recentGames };
}

function gameIndexList(runId, limit = 50) {
  if (!RUN_RE.test(runId)) return null;
  const paths = runPaths(ROOT, runId);
  if (!fs.existsSync(paths.manifest)) return null;
  return readJSONL(paths.gamesIndex).slice(-Math.max(0, limit)).reverse();
}

function latestCheckpoint(runId, wantedIteration = null) {
  if (!RUN_RE.test(runId)) throw Error(`非法 runId: ${runId}`);
  const paths = runPaths(ROOT, runId);
  const manifest = readJSON(paths.manifest);
  if (!manifest) throw Error(`训练 run 不存在: ${runId}`);
  const checkpoints = [...(manifest.checkpoints || [])].filter(c => fs.existsSync(checkpointPath(ROOT, runId, c)));
  if (!checkpoints.length) throw Error(`run ${runId} 尚无 checkpoint`);
  checkpoints.sort((a, b) => a.iteration - b.iteration);
  let cp;
  if (wantedIteration !== null && wantedIteration !== undefined) {
    cp = checkpoints.find(c => c.iteration === Number(wantedIteration));
    if (!cp) throw Error(`run ${runId} 没有 iter-${String(wantedIteration).padStart(3, '0')}`);
  } else {
    cp = checkpoints[checkpoints.length - 1];
  }
  return { cp, manifest };
}

function evalSummaries() {
  const dir = path.join(ROOT, 'evaluations');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap(evalId => {
    const summary = readJSON(path.join(dir, evalId, 'summary.json'));
    return summary ? [summary] : [];
  }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function evalSummary(evalId) {
  if (!/^[A-Za-z0-9_-]+$/.test(evalId)) return null;
  return readJSON(path.join(ROOT, 'evaluations', evalId, 'summary.json'));
}

function startExhibition({ runA, runB, seed, iterA = null, iterB = null }) {
  const a = latestCheckpoint(runA, iterA);
  const b = latestCheckpoint(runB, iterB);
  const modelA = PolicyModel.fromJSON(readJSON(checkpointPath(ROOT, runA, a.cp)));
  const modelB = PolicyModel.fromJSON(readJSON(checkpointPath(ROOT, runB, b.cp)));
  const usedSeed = seed || `ex:${runA}:${a.cp.label}:${runB}:${b.cp.label}:${Date.now()}`;
  const infoA = { runId: runA, label: `${a.manifest.label || runA} · ${a.cp.label}`, checkpoint: a.cp.label, iteration: a.cp.iteration };
  const infoB = { runId: runB, label: `${b.manifest.label || runB} · ${b.cp.label}`, checkpoint: b.cp.label, iteration: b.cp.iteration };
  const result = playGame({
    modelA, modelB, seed: usedSeed, deckIds: [1, 1], maxSteps: 400,
    sample: true, temperature: 1, timeline: true,
    modelAInfo: infoA, modelBInfo: infoB,
    meta: { exhibition: true },
  });
  const file = path.join(ROOT, 'exhibitions', `${result.gameId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    format: 'ptcg-exhibition-v1',
    gameId: result.gameId,
    seed: usedSeed,
    createdAt: new Date().toISOString(),
    modelA: infoA,
    modelB: infoB,
    record: result.record,
    timeline: result.timeline,
  }));
  fs.renameSync(tmp, file);
  return {
    gameId: result.gameId,
    seed: usedSeed,
    modelA: infoA,
    modelB: infoB,
    record: result.record,
    timeline: result.timeline,
    replayUrl: `/api/replay/${encodeURIComponent(result.gameId)}`,
  };
}

function contentType(name) {
  switch (path.extname(name)) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': return 'text/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    default: return 'application/octet-stream';
  }
}

export function startViewer() {
  const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);
    try {
      if (pathname === '/api/status') return json({ runs: runSummaries() });
      if (pathname.startsWith('/api/run/')) {
        const runId = pathname.slice('/api/run/'.length);
        const detail = runDetail(runId);
        if (!detail) return err(`run 不存在: ${runId}`, 404);
        return json(detail);
      }
      if (pathname === '/api/games') {
        const runId = url.searchParams.get('run');
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 50)));
        const games = gameIndexList(runId, limit);
        if (!games) return err(`run 不存在: ${runId}`, 404);
        return json({ games });
      }
      if (pathname === '/api/evaluations') return json({ evaluations: evalSummaries() });
      if (pathname.startsWith('/api/evaluation/')) {
        const summary = evalSummary(pathname.slice('/api/evaluation/'.length));
        if (!summary) return err('评估不存在', 404);
        return json(summary);
      }
      if (pathname.startsWith('/api/export/')) {
        const gameId = pathname.slice('/api/export/'.length);
        if (!gameId) return err('需要 gameId');
        const html = await buildStandaloneReplayHtml(ROOT, gameId);
        if (html == null) return err(`对局不存在: ${gameId}`, 404);
        return new Response(html, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-disposition': `attachment; filename="${exportFileName(gameId)}"`,
            'cache-control': 'no-store',
          },
        });
      }
      if (pathname.startsWith('/api/replay/')) {
        const gameId = pathname.slice('/api/replay/'.length);
        const replay = loadReplay(ROOT, gameId);
        if (!replay) return err(`对局不存在: ${gameId}`, 404);
        return json({ record: replay.record, timeline: replay.timeline });
      }
      if (pathname.startsWith('/api/game/')) {
        const gameId = pathname.slice('/api/game/'.length);
        const exhibition = findExhibition(ROOT, gameId);
        if (exhibition) return json({ record: exhibition.record });
        const record = findTrainingGame(ROOT, gameId) || findEvalGame(ROOT, gameId);
        if (!record) return err(`对局不存在: ${gameId}`, 404);
        return json({ record });
      }
      if (pathname === '/api/exhibition/new') {
        const runA = url.searchParams.get('runA');
        const runB = url.searchParams.get('runB');
        if (!runA || !runB) return err('需要 runA 和 runB');
        const seed = url.searchParams.get('seed') || undefined;
        const iterA = url.searchParams.has('iterA') ? Number(url.searchParams.get('iterA')) : null;
        const iterB = url.searchParams.has('iterB') ? Number(url.searchParams.get('iterB')) : null;
        const result = startExhibition({ runA, runB, seed, iterA, iterB });
        return json(result);
      }
      if (pathname.startsWith('/api/')) return err('未知 API', 404);
      // Static UI.
      let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = path.resolve(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) return err('禁止访问', 403);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        if (rel === 'index.html') return new Response('训练看板 UI 尚未生成（practice/train/public）', { status: 503 });
        return err('文件不存在', 404);
      }
      return new Response(Bun.file(file), { headers: { 'content-type': contentType(file), 'cache-control': 'no-store' } });
    } catch (e) {
      console.error('[viewer]', pathname, e);
      return err(String(e?.message || e), 500);
    }
  },
  });
  console.log(`[viewer] http://${HOST}:${server.port}/  root=${ROOT}`);
  return server;
}

if (import.meta.main) startViewer();
