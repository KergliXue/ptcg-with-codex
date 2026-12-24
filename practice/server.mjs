import { readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { review } from './review.mjs';
import { Match } from './match.mjs';
import { presets, library } from './library.ts';
const base = import.meta.dir;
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
let table = cached ? new Match(cached.ids, cached.quick, cached.history) : null;
let rev = crypto.randomUUID();
function view(id) {
  return { rev, game: table?.view(id) || null };
}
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
    const seat = req.headers.has('Authorization')
      ? req.headers.get('Authorization') === 'Bearer ' + token
        ? 2
        : 0
      : 1;
    if (!seat) return fail();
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
      if (pathname === '/api/library') return json({ presets, library });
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
      if (seat === 1 && cmd[0] === 'new') {
        if (!Number.isInteger(cmd[1]) || !Number.isInteger(cmd[2])) throw Error('请选择卡组');
        table = new Match([cmd[1], cmd[2]], cmd[3] !== false);
      } else if (seat === 1 && cmd[0] === 'close') table = null;
      else {
        if (!table) throw Error('还没有开局');
        table.act(seat, cmd);
      }
      if (table?.view(1).winner) {
        const data = review(table);
        save('review-' + data.created + '.json', JSON.stringify(data));
      }
      rev = crypto.randomUUID();
      save(
        'table',
        JSON.stringify(table && { ids: table.ids, quick: table.quick, history: table.history }),
      );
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
console.log('Ryuu Practice · ' + server.url);
