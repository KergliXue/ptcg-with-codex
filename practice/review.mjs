// Rebuild a finished game from the trainee's perspective. Never export the
// random tape, future draws, face-down prizes or the opposing player's inputs.
import { Match } from './match.mjs';
import { library } from './library.ts';

function position(key, view) {
  const side = key[0] === 'm' ? view.me : view.other;
  const index = Number(key[1]);
  return side.name + (index ? '备战' + index : '战斗场') + ' ' + (side.slots[index]?.key || '');
}
function decision(before, value) {
  const q = before.question;
  if (!q) return '完成选择';
  if (value === null) return '跳过';
  if (q.message === 'GO_FIRST') return value ? '选择先攻' : '选择后攻';
  if (typeof value === 'boolean') return value ? '确认' : '否';
  const label = (x) => q.choices.find((c) => JSON.stringify(c.value) === JSON.stringify(x))?.label;
  if (!Array.isArray(value)) return label(value) || '完成选择';
  if (!value.length) return '未选取';
  return value
    .map((v, i) => {
      if (q.type === 'Choose starting pokemon') return (q.active && !i ? '首发 ' : '备战 ') + label(v);
      if (q.type === 'Put damage') return position(v.target, before) + ' +' + v.damage;
      if (v?.to || v?.from) {
        const from = v.from ? position(v.from, before) : label(v.index);
        const what =
          v.from && Number.isInteger(v.index)
            ? (v.from[0] === 'm' ? before.me : before.other).slots[+v.from[1]]?.stack[v.index]
            : '';
        return [from, what, v.to ? '→ ' + position(v.to, before) : ''].filter(Boolean).join(' ');
      }
      return label(v) || '确认';
    })
    .join('、');
}

function describe(before, row, lines) {
  const [op, arg, slot = 0] = row.cmd;
  const isPlayer = row.seat === 1;
  const who = isPlayer ? '玩家' : 'Codex';
  if (op === 'concede') return who + '认输';
  if (op === 'answer') {
    if (isPlayer) return '玩家 · ' + decision(before, arg);
    return lines.find((line) => line.startsWith('Codex 选择')) || 'Codex 完成选择';
  }
  const label = lines[0] || who + ' 行动';
  if (op === 'play' && isPlayer) {
    const kind = library[before.me.hand[arg]]?.kind;
    if (['精灵', '能量', '道具'].includes(kind)) return label + ' → ' + position('m' + slot, before);
  }
  if (op === 'power') return label + (slot ? '（备战 ' + slot + '）' : '（战斗场）');
  return label;
}

function side(p) {
  return {
    hand: p.hand,
    deck: p.deck,
    prizes: p.prizes,
    discard: p.discard,
    stadium: p.stadium,
    played: p.played,
    slots: p.slots.map(
      (s) => s && { key: s.key, hp: s.hp, damage: s.damage, stack: s.stack, conditions: s.conditions },
    ),
  };
}
function capture(v) {
  const q = v.question;
  return {
    turn: v.turn,
    active: v.active,
    me: side(v.me),
    other: side(v.other),
    options: q
      ? [
          ...new Set([
            ...(q.peek || []),
            ...q.choices.map((c) => c.label),
            ...q.sources.map((c) => c.label),
            ...q.destinations.map((c) => c.label),
          ]),
        ]
      : [],
  };
}
export function review(match) {
  if (!match.view(1).winner) throw Error('对局结束后才能复盘');
  const [first, ...rows] = match.history;
  const copy = new Match(match.ids, match.quick, [first], match.decks);
  let current = copy.view(1);
  const steps = [];
  for (const row of rows) {
    const before = current;
    const count = copy.log.length;
    copy.reduce(row, true);
    current = copy.view(1);
    const lines = copy.log
      .slice(count)
      .filter((r) => !r.only || r.only === 1)
      .map((r) => r.line);
    const action = describe(before, row, lines);
    steps.push({
      ...capture(before),
      actor: row.seat,
      action,
      events: lines.filter((l) => !action.includes(l)),
    });
  }
  const final = capture(current);
  steps.push({ ...final, actor: 0, action: '终局 · ' + current.winner, events: [] });
  return { ids: match.ids, winner: current.winner, turns: current.turn, steps, created: Date.now() };
}
