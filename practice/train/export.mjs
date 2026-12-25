// Single-file HTML replay export: one game (exhibition / training / eval),
// both seats' boards, every action and the playback controls bundled into a
// self-contained .html that opens offline without the training viewer server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReplay } from './replay-data.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENTRY = path.join(PUBLIC_DIR, 'standalone-entry.js');
const VIEW_KEYS = ['turn', 'phase', 'winner', 'myTurn', 'active', 'question', 'me', 'other', 'log'];

function fileStem(value, fallback = 'game') {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function exportFileName(gameId) {
  return `${fileStem(gameId, 'game')}.html`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slimView(view) {
  if (!view || typeof view !== 'object') return null;
  const out = {};
  for (const key of VIEW_KEYS) {
    if (view[key] !== undefined) out[key] = view[key];
  }
  return out;
}

// Keep only fields the spectator renders; this drops the duplicated `input`,
// `playable` and `ids` copies and makes the exported file much smaller.
export function slimTimeline(timeline) {
  return (Array.isArray(timeline) ? timeline : []).map((item) => {
    const out = {
      step: item?.step ?? null,
      seat: item?.seat ?? null,
      action: item?.action ?? null,
      actionLabel: item?.actionLabel ?? null,
      turn: item?.turn ?? null,
    };
    if (item?.views && typeof item.views === 'object') {
      const views = {};
      for (const seat of [1, 2]) {
        const view = item.views[seat] ?? item.views[String(seat)];
        if (view) views[seat] = slimView(view);
      }
      if (Object.keys(views).length) out.views = views;
    }
    if (item?.final === true) out.final = true;
    return out;
  });
}

function seatModel(record, seat, explicit) {
  if (explicit != null) return explicit;
  if (seat === 1 && record.modelA != null) return record.modelA;
  if (seat === 2 && record.modelB != null) return record.modelB;
  const seatModels = Array.isArray(record.seatModels) ? record.seatModels : null;
  if (seatModels && seatModels[seat - 1] != null) return seatModels[seat - 1];
  return record.model ?? null;
}

let bundlePromise = null;

function clientBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const result = await Bun.build({
        entrypoints: [ENTRY],
        format: 'iife',
        target: 'browser',
        minify: true,
        sourcemap: 'none',
      });
      if (!result.success) {
        const messages = (result.logs || []).map((log) => String(log?.message || log)).join('\n');
        throw Error(`无法打包回放查看器：${messages || '未知打包错误'}`);
      }
      const output = result.outputs[0];
      if (!output) throw Error('无法打包回放查看器：没有输出');
      return await output.text();
    })().catch((error) => {
      bundlePromise = null;
      throw error;
    });
  }
  return bundlePromise;
}

// Returns null when the game id does not exist; throws when a stored record
// cannot be verified/replayed.
export async function buildStandaloneReplayHtml(root, gameId) {
  const replay = loadReplay(root, gameId);
  if (!replay) return null;
  const record = replay.record && typeof replay.record === 'object' ? replay.record : {};
  const [css, bundle] = await Promise.all([
    fs.promises.readFile(path.join(PUBLIC_DIR, 'style.css'), 'utf8'),
    clientBundle(),
  ]);
  const resolvedId = gameId;
  const payload = {
    gameId: resolvedId,
    seed: replay.seed ?? record.seed,
    modelA: seatModel(record, 1, replay.modelA),
    modelB: seatModel(record, 2, replay.modelB),
    record,
    timeline: slimTimeline(replay.timeline),
  };
  // Guard the inline JSON against `</script>` and JS line separators.
  const payloadJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const title = `${resolvedId} · 对局回放`;
  const extraCss = `
.standalone-note { margin-left: auto; font: 600 11px/1.5 var(--mono); letter-spacing: 0.08em; color: var(--sub); border: 1px solid var(--line); border-radius: 999px; padding: 4px 10px; white-space: nowrap; }
.standalone-replay .page { padding-top: 18px; }
`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${css}
${extraCss}
</style>
</head>
<body class="standalone-replay">
<header class="topbar">
  <div class="brand" aria-label="Ryuu 训练监控">
    <svg viewBox="0 0 42 34" aria-hidden="true">
      <path fill="#48f6dc" d="M0 33 15 1h25l-5 10H21L10 33z"/>
      <path fill="#fff" d="M22 15h12l-9 8 5 10H18l-3-7z"/>
    </svg>
    <span>RYUU <small>TRAIN</small></span>
  </div>
  <span class="standalone-note">离线回放 · 单文件</span>
</header>
<main class="page">
  <div id="replay-root">
    <div class="state"><span class="spinner" aria-hidden="true"></span><strong>正在加载回放…</strong></div>
  </div>
</main>
<script id="replay-payload" type="application/json">${payloadJson}</script>
<script>${bundle}</script>
</body>
</html>
`;
}

function parseArgs(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--game' || arg === '--out' || arg === '--root') {
      opts[arg.slice(2)] = argv[++i];
    } else if (arg.startsWith('--')) {
      opts[arg.slice(2)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { opts, positional };
}

async function main() {
  const { opts, positional } = parseArgs(process.argv.slice(2));
  const gameId = opts.game || positional[0];
  if (!gameId) {
    console.error('用法: bun practice/train/export.mjs --game <gameId> [--out <file.html>] [--root training]');
    process.exit(1);
  }
  const root = path.resolve(typeof opts.root === 'string' ? opts.root : 'training');
  const out = path.resolve(
    typeof opts.out === 'string' && opts.out
      ? opts.out
      : path.join(root, 'exports', exportFileName(gameId)),
  );
  const html = await buildStandaloneReplayHtml(root, gameId);
  if (html == null) {
    console.error(`对局不存在: ${gameId}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, html);
  fs.renameSync(tmp, out);
  console.log(out);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}
