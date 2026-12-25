// Codex endpoint. This process requests only seat two's projection.
import { readFileSync } from 'node:fs';
const port = Number(process.env.PRACTICE_PORT || 12022);
const base = 'http://127.0.0.1:' + port + '/api/';
const headers = {
  'Content-Type': 'application/json',
  Authorization: 'Bearer ' + readFileSync(import.meta.dir + '/.local-' + port + '/seat', 'utf8'),
};
const request = async (path, body) => {
  const r = await fetch(base + path, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw Error((await r.json()).error || '连接失败');
  return r.json();
};
const [op, ...args] = process.argv.slice(2);
if (op === 'review') {
  const r = await request('review' + (args[1] ? '?id=' + encodeURIComponent(args[1]) : ''));
  const turn = args[0] === undefined ? null : Number(args[0]);
  const rows = r.steps.flatMap((s, i) => {
    if (turn !== null && s.turn !== turn) return [];
    const row = {
      step: i + 1,
      turn: s.turn,
      action: s.action,
      public: s.events,
      prizes: [s.me.prizes, s.other.prizes],
    };
    if (turn !== null || !i || s.turn !== r.steps[i - 1].turn || !s.actor) {
      row.hand = s.me.hand;
      row.board = [s.me, s.other].map((side) =>
        side.slots.map((t) => t && [t.stack.join('/'), t.damage]),
      );
      row.stadium = s.me.stadium.concat(s.other.stadium);
      if (turn !== null) row.options = s.options;
    }
    return [row];
  });
  console.log(
    JSON.stringify({ ids: r.ids, winner: r.winner, created: r.created, archive: r.archive, rows }),
  );
  process.exit(0);
}
if (op === 'checkpoints') {
  console.log(JSON.stringify((await request('checkpoints')).checkpoints));
  process.exit(0);
}
let state = await request('state');
if (op === 'wait') {
  const until = Date.now() + 1000 * Number(args[0] || 120);
  while (!state.game?.question && !state.game?.myTurn && !state.game?.winner && Date.now() < until) {
    await Bun.sleep(850);
    state = await request('state');
  }
} else if (op && op !== 'view') {
  const cmd =
    op === 'answer'
      ? [op, JSON.parse(args[0] === '-' ? await Bun.stdin.text() : args.join(' '))]
      : [op, ...args.map((a) => (/^\d+$/.test(a) ? Number(a) : a))];
  state = await request('action', { rev: state.rev, cmd });
}
const v = state.game;
if (v) {
  for (const side of [v.me, v.other])
    for (const slot of side.slots)
      if (slot) {
        for (const m of [...slot.powers, ...slot.attacks]) delete m.text;
      }
  v.log = v.log.slice(-10);
}
console.log(JSON.stringify(v || '等待玩家开局'));
