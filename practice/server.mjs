import { readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { review } from './review.mjs';
import { createChat } from './chat.mjs';
import { Match } from './match.mjs';
import { editorCatalog } from './editor-catalog.mjs';
import { presets, library, validateDeck } from './library.ts';
const base = import.meta.dir;
const editor = base + '/../packages/play/dist/practice-editor';
const art = base + '/../packages/play/src/assets/practice-card-art';
const port = Number(process.env.PRACTICE_PORT || 12022);
const host = '127.0.0.1:' + port;
const dir = base + '/.local-' + port;
mkdirSync(dir, { recursive: true, mode: 0o700 });
function save(name, data) {
  writeFileSync(dir + '/' + name + '.new', data, { mode: 0o600 });
  renameSync(dir + '/' + name + '.new', dir + '/' + name);
}
const token = randomBytes(32).toString('hex');
const cached = existsSync(dir + '/table') && JSON.parse(readFileSync(dir + '/table', 'utf8'));
let table = cached ? new Match(cached.ids, cached.quick, cached.history, cached.decks) : null;
let rev = crypto.randomUUID();
function serializeTable(match) {
  return JSON.stringify(match && { ids: match.ids, quick: match.quick, history: match.history, decks: match.decks });
}
function view(id) {
  const game = table?.view(id) || null;
  // Both lists were chosen in the lobby. Never send them to the opponent.
  if (game && id === 1) game.deckLists = table.decks;
  return { rev, game };
}
function persistTable() {
  if (table?.view(1).winner) {
    const data = review(table);
    save('review-' + data.created + '.json', JSON.stringify(data));
  }
  save('table', serializeTable(table));
  rev = crypto.randomUUID();
}

const publicBoard = () => {
  if (!table) return null;
  const state = table.view(2);
  return {
    turn: state.turn, active: state.active, winner: state.winner, ids: state.ids,
    me: { ...state.me, hand: state.me.hand.length }, other: state.other,
    log: table.log.filter(entry => !entry.only).slice(-20).map(({ line }) => line),
  };
};
const chat = createChat({
  getTable: () => table, getPrivate: () => table?.view(2), getPublic: publicBoard,
  getReview: () => table?.view(1).winner ? review(table) : null,
  apply: cmd => { table.act(2, cmd); persistTable(); }, host, room: dir,
});
const headers = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};
const json = (data, status = 200) => Response.json(data, { status, headers });
const fail = () => new Response('Forbidden', { status: 403 });
const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  maxRequestBodySize: 16384,
  async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    if (req.headers.get('host') !== host) return fail();
    const origin = req.headers.get('origin');
    if (origin && origin !== 'http://' + host) return fail();
    if (req.headers.get('sec-fetch-site') === 'cross-site' && pathname !== '/') return fail();
    if (pathname === '/api/chat/seat') {
      if (req.method !== 'POST' || origin || req.headers.get('content-type') !== 'application/json') return fail();
      try {
        const result = chat.seat(req.headers.get('authorization'), await req.json());
        return result.forbidden ? fail() : json(result);
      } catch { return json({ error: '无法读取对手操作' }, 400); }
    }
    const seat = req.headers.has('Authorization')
      ? req.headers.get('Authorization') === 'Bearer ' + token
        ? 2
        : 0
      : 1;
    if (!seat) return fail();
    if (pathname === '/api/chat') {
      if (seat !== 1) return fail();
      if (req.method === 'GET') return json(chat.status());
      if (req.method !== 'POST' || !origin || req.headers.get('content-type') !== 'application/json') return fail();
      try {
        const result = chat.submit((await req.json()).text);
        return json(result, result.error ? 409 : 202);
      } catch { return json({ error: '无法读取消息' }, 400); }
    }
    if (req.method === 'GET') {
      if (pathname === '/api/review') {
        if (table && !table.view(seat).winner) return json({ error: '请在终局后查看复盘' }, 409);
        const files = readdirSync(dir)
          .filter((f) => /^review-\d{13}\.json$/.test(f))
          .sort()
          .reverse();
        const key = searchParams.get('id');
        const file = key ? 'review-' + key + '.json' : files[0];
        if (!files.includes(file)) return json({ error: '还没有已结束的对局' }, 404);
        const data = JSON.parse(readFileSync(dir + '/' + file, 'utf8'));
        return json({ ...data, archive: files.map((f) => f.slice(7, -5)) });
      }
      if (pathname === '/api/library') return json({
        presets, library, editorAvailable: existsSync(editor + '/index.html'),
      });
      if (pathname === '/api/editor/catalog') return json(editorCatalog());
      if (/^\/art\/(index\.json|[A-Za-z0-9_-]+\.(?:webp|jpg|jpeg|png))$/i.test(pathname)) {
        for (const root of [art, editor + '/assets/practice-card-art']) {
          const file = Bun.file(root + pathname.slice(4));
          if (await file.exists()) return new Response(file, { headers });
        }
        if (pathname === '/art/index.json') return json({});
      }
      if (/^\/editor\/(?:practice-deck\/[01]|table\/1|deck)$/.test(pathname) ||
          /^\/editor\/(?:[a-z0-9.-]+\.(?:js|css|ico|png|woff2?)|assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+)$/i.test(pathname)) {
        const file = Bun.file(editor + (/^\/editor\/(?:practice-deck\/[01]|table\/1|deck)$/.test(pathname)
          ? '/index.html' : pathname.slice('/editor'.length)));
        if (await file.exists()) return new Response(file, {
          headers: {
            ...headers, 'Content-Type': file.type,
            'Content-Security-Policy': headers['Content-Security-Policy'].replace("base-uri 'none'", "base-uri 'self'"),
          },
        });
      }
      if (pathname === '/api/checkpoints') {
        const checkpoints = table?.checkpoints.slice(1).map((entry, index) => ({ ...entry, index: index + 1 })) || [];
        return json({ rev, checkpoints });
      }
      if (pathname === '/api/state')
        return searchParams.get('rev') === rev
          ? new Response(null, { status: 204, headers })
          : json(view(seat));
      if (pathname === '/health') return new Response('Ryuu Practice');
      if (pathname === '/' || /^\/(app\.js|style\.css|sheets\/[1-9]\.png)$/.test(pathname)) {
        const file = Bun.file(base + '/public' + (pathname === '/' ? '/index.html' : pathname));
        return new Response(file, {
          headers: {
            ...headers,
            'Content-Type': file.type,
            'Cache-Control': pathname.endsWith('.png') ? 'private, max-age=86400' : 'no-store',
          },
        });
      }
      return new Response('Not found', { status: 404 });
    }
    if (pathname === '/api/editor/validate' && req.method === 'POST' &&
        seat === 1 && origin && req.headers.get('content-type') === 'application/json') {
      try {
        validateDeck(await req.json());
        return json({ ok: 1 });
      } catch (error) {
        return json({ error: error.message }, 400);
      }
    }
    if (
      req.method !== 'POST' ||
      pathname !== '/api/action' ||
      req.headers.get('content-type') !== 'application/json' ||
      (seat === 1 && !origin)
    )
      return fail();
    try {
      const body = await req.json();
      if (body.rev !== rev) return json({ error: '牌桌已更新，请重试' }, 409);
      const cmd = body.cmd;
      if (cmd[0] === 'rewind') {
        if (!table) throw Error('还没有开局');
        const restored = table.rewind(cmd[1]);
        save('rewind-' + Date.now() + '-' + rev + '.json', serializeTable(table));
        save('table', serializeTable(restored));
        table = restored;
        rev = crypto.randomUUID();
        chat.onChange();
        return json(view(seat));
      }
      if (seat === 1 && cmd[0] === 'new') {
        if (!Number.isInteger(cmd[1]) || !Number.isInteger(cmd[2])) throw Error('请选择卡组');
        if (table && !table.view(1).winner) throw Error('请先结束当前对局');
        table = new Match([cmd[1], cmd[2]], cmd[3] !== false, [], cmd[4]);
      } else if (seat === 1 && cmd[0] === 'close') table = null;
      else {
        if (!table) throw Error('还没有开局');
        table.act(seat, cmd);
      }
      persistTable();
      chat.onChange();
      return json(view(seat));
    } catch (e) {
      const message = e.message || '操作失败';
      return json(
        {
          error:
            /^[A-Z_0-9]+$/.test(message) || /[\u4e00-\u9fff]/.test(message)
              ? message
              : '该操作无法结算，请换个选择',
        },
        400,
      );
    }
  },
});
save('seat', token);
console.log('Ryuu Practice · ' + server.url + ' · ' + chat.status().model);
