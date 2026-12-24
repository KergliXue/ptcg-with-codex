import { test, expect } from 'bun:test';
import { Match } from './match.mjs';
import { presets, library, deck } from './library.ts';
import { cards } from './core.ts';
function ready(ids, quick = false) {
  const m = new Match(ids, quick);
  for (let i = 0; i < 60; i++) {
    const v = [m.view(1), m.view(2)];
    if (v.some((x) => x.myTurn)) return m;
    const seat = v.findIndex((x) => x.question) + 1;
    const q = v[seat - 1].question;
    const ans =
      q.type === 'Confirm' ? true : q.type === 'Select' ? 0 : q.active ? [q.choices[0].value] : [];
    m.act(seat, ['answer', ans]);
  }
  throw Error('未能开局');
}
test('9 × 60 and 116 printings', () => {
  expect(presets.length).toBe(9);
  expect(cards.length).toBe(116);
  for (const d of presets) expect(deck(d.id).length).toBe(60);
  expect(library['咕咕·80'].hp).toBe(80);
  expect(library['索财灵·呼朋引伴'].hp).toBe(50);
});
test('all 81 pairings support setup, passing, private views and replay', () => {
  for (let i = 1; i <= presets.length; i++)
    for (let j = 1; j <= presets.length; j++) {
      const m = ready([i, j], i % 2 === 0);
      for (let seat of [1, 2]) {
        const v = m.view(seat);
        expect(typeof v.other.hand).toBe('number');
        expect(v.me.prizes).toBe(6);
        expect(v.other.prizes).toBe(6);
        expect(v.me.hand.length + v.me.deck + 6 + v.me.slots.filter(Boolean).length).toBe(60);
      }
      const first = m.view(1).myTurn ? 1 : 2;
      const original = m.view(first);
      expect(() => m.act(3 - first, ['pass'])).toThrow();
      expect(m.view(first)).toEqual(original);
      m.act(first, ['pass']);
      expect(m.view(3 - first).myTurn).toBe(true);
      const restored = new Match(m.ids, m.quick, JSON.parse(JSON.stringify(m.history)));
      expect(restored.view(first)).toEqual(m.view(first));
    }
});
test('opponent cannot see setup draft or respond to another seat’s prompt', () => {
  const m = new Match([2, 6], false);
  const seat = m.view(1).question ? 1 : 2;
  expect(m.view(3 - seat).question).toBeNull();
  expect(() => m.act(3 - seat, ['answer', true])).toThrow();
  m.act(seat, ['answer', true]);
  const v = m.view(1);
  expect(v.other.slots.every((s) => !s)).toBe(true);
  expect(m.view(2).other.slots.every((s) => !s)).toBe(true);
});
function putInHand(m, seat, key) {
  const p = m.s.players[seat - 1];
  const card = [...p.deck.cards, ...p.hand.cards, ...p.prizes.flatMap((x) => x.cards)].find(
    (c) => c.fullName === library[key].code,
  );
  for (const l of [p.deck, ...p.prizes]) l.moveCardTo(card, p.hand);
  return p.hand.cards.indexOf(card);
}
test('poffin only reveals legal targets to searching player and places two basics', () => {
  const m = ready([1, 1]);
  const seat = m.view(1).myTurn ? 1 : 2;
  m.act(seat, ['play', putInHand(m, seat, '友好宝芬')]);
  const q = m.view(seat).question;
  expect(q.choices.length).toBeGreaterThan(1);
  expect(q.choices.every((c) => library[c.key].basic && library[c.key].hp <= 70)).toBe(true);
  expect(m.view(3 - seat).question).toBeNull();
  m.act(seat, ['answer', q.choices.slice(0, 2).map((c) => c.value)]);
  expect(m.view(seat).me.slots.filter(Boolean).length).toBe(3);
  expect(m.view(seat).me.discard).toContain('友好宝芬');
});
test('both Meowth attacks use the supplied printing', () => {
  for (const attack of ['聚宝功', '宝物突进']) {
    const m = ready([6, 7]);
    const seat = m.view(1).myTurn ? 2 : 1;
    m.act(3 - seat, ['pass']);
    const p = m.s.players[seat - 1],
      foe = m.s.players[2 - seat];
    foe.active.moveTo(foe.deck);
    const targetIndex = putInHand(m, 3 - seat, '赛富豪ex');
    foe.hand.moveCardTo(foe.hand.cards[targetIndex], foe.active);
    p.active.moveTo(p.deck);
    const idx = putInHand(m, seat, '伽勒尔喵喵');
    p.hand.moveCardTo(p.hand.cards[idx], p.active);
    m.act(seat, ['play', putInHand(m, seat, '基本钢能量'), 0]);
    const count = p.hand.cards.length;
    m.apply(seat, ['attack', attack]);
    m.settle();
    if (attack === '聚宝功') expect(p.hand.cards.length).toBe(count + 1);
    expect(foe.active.damage).toBe(attack === '聚宝功' ? 10 : count * 10);
  }
});
// Compose targeted boards after real setup, without ever exposing test controls in the server.
function fixture(id, key, energies = []) {
  const m = ready([id, 1]);
  if (m.view(1).myTurn) m.act(1, ['pass']);
  m.act(2, ['pass']);
  const [p, foe] = m.s.players;
  function place(seat, key, dest) {
    const owner = m.s.players[seat - 1];
    const idx = putInHand(m, seat, key);
    expect(idx).toBeGreaterThanOrEqual(0);
    owner.hand.moveCardTo(owner.hand.cards[idx], dest);
  }
  p.active.moveTo(p.deck);
  foe.active.moveTo(foe.deck);
  place(1, key, p.active);
  for (const energy of energies) place(1, energy, p.active);
  place(2, '多龙巴鲁托ex', foe.active);
  place(2, '多龙梅西亚', foe.bench[0]);
  const act = (...cmd) => {
    m.apply(1, cmd);
    m.settle();
    return m.view(1).question;
  };
  return { m, p, foe, act, place };
}
test('Dragapult delivers 200 and distributes 6 counters on bench', () => {
  const { foe, act } = fixture(1, '多龙巴鲁托ex', ['基本超能量', '基本火能量']);
  const q = act('attack', '幻影潜袭');
  expect(q.choices.map((c) => c.value)).toEqual(['o1']);
  act('answer', [{ target: 'o1', damage: 60 }]);
  expect(foe.active.damage).toBe(200);
  expect(foe.bench[0].damage).toBe(60);
});
test('Drakloak sees top two, takes one and bottoms one privately', () => {
  const { m, p, act } = fixture(8, '多龙奇');
  const [one, two] = p.deck.cards;
  const q = act('power', '侦察指令', 0);
  expect(q.choices.length).toBe(2);
  expect(m.view(2).question).toBeNull();
  act('answer', [1]);
  expect(p.hand.cards.includes(two)).toBe(true);
  expect(p.deck.cards.at(-1) === one).toBe(true);
});
test('Gholdengo draws two in active and discards for 100 damage', () => {
  const { p, foe, act, place } = fixture(6, '赛富豪ex', ['基本钢能量']);
  const before = p.hand.cards.length;
  act('power', p.active.getPokemonCard().powers[0].name, 0);
  expect(p.hand.cards.length).toBe(before + 2);
  for (const k of ['基本钢能量', '基本雷能量']) place(1, k, p.hand);
  const q = act('attack', '淘金潮');
  act(
    'answer',
    q.choices.slice(0, 2).map((c) => c.value),
  );
  expect(foe.active.damage).toBe(100);
});
test('Raging Bolt can discard two basic energy from play', () => {
  const { p, foe, act } = fixture(3, '猛雷鼓ex', ['基本雷能量', '基本斗能量', '基本草能量']);
  const q = act('attack', p.active.getPokemonCard().attacks[1].name);
  expect(q.sources.length).toBe(3);
  act(
    'answer',
    q.sources.slice(0, 2).map((s) => s.value),
  );
  expect(foe.active.damage).toBe(140);
});
test('Gardevoir attaches energy from discard, adding two counters', () => {
  const { p, act, place } = fixture(5, '沙奈朵ex');
  place(1, '基本超能量', p.discard);
  const q = act('power', p.active.getPokemonCard().powers[0].name, 0);
  act('answer', [{ index: q.choices[0].value, to: 'm0' }]);
  expect(p.active.damage).toBe(20);
});
test('Grimmsnarl hits the bench', () => {
  const { p, act, foe } = fixture(4, '玛俐的长毛巨魔ex', ['基本恶能量', '基本恶能量']);
  const q = act('attack', p.active.getPokemonCard().attacks[0].name);
  expect(q.type).toBe('Choose pokemon');
  act('answer', ['o1']);
  expect(foe.bench[0].damage).toBe(30);
});
test('N’s Zoroark can trade a card for two', () => {
  const { p, act } = fixture(2, 'N的索罗亚克ex');
  const before = p.hand.cards.length;
  const q = act('power', '交易', 0);
  act('answer', [q.choices[0].value]);
  expect(p.hand.cards.length).toBe(before + 1);
});
test('knockout, two prizes and opponent promotion', () => {
  const { p, foe, act, m, place } = fixture(7, '赛富豪ex', ['基本钢能量']);
  place(1, '基本雷能量', p.hand);
  foe.active.damage = 300;
  const q = act('attack', '淘金潮');
  if (q.choices.length < 1) throw Error('Missing energy');
  act('answer', [q.choices[0].value]);
  for (let i = 0; i < 6; i++) {
    const id = m.view(1).question ? 1 : 2;
    const q = m.view(id).question;
    if (!q) break;
    m.apply(id, ['answer', q.type === 'Choose prize' ? [0, 1] : [q.choices[0].value]]);
    m.settle();
  }
  expect(p.getPrizeLeft()).toBe(4);
  expect(foe.active.getPokemonCard()?.name).toBe('Dreepy');
});

import { review } from './review.mjs';
test('new list keeps the original ice variant separate', () => {
  expect(library['雪童子·冰砾'].attacks[0].label).toBe('冰砾');
  expect(library['雪童子'].attacks[0].label).toBe('惊吓');
  expect(deck(9).filter((k) => k === 'Darkness Energy SVE')).toHaveLength(8);
  expect(deck(9).filter((k) => k === 'Snorunt PAR')).toHaveLength(2);
});
test('Iron Bundle lets the opponent choose and leaves the bench', () => {
  const { m, foe, p, act, place } = fixture(9, '愿增猿');
  place(1, '铁包袱', p.bench[0]);
  act('power', '强力吹风机', 1);
  expect(m.view(1).question).toBeNull();
  expect(m.view(2).question.choices[0].value).toBe('m1');
  m.apply(2, ['answer', ['m1']]);
  m.settle();
  expect(foe.active.getPokemonCard().name).toBe('Dreepy');
  expect(m.view(1).me.discard).toContain('铁包袱');
  expect(m.view(1).me.slots[1]).toBeNull();
});
test('Pokegear reveals the top 7 only to the user, recovers a supporter and shuffles', () => {
  const { m, p, act, place } = fixture(9, '含羞苞');
  place(1, '派帕', p.hand);
  p.deck.cards.unshift(
    ...p.hand.cards.splice(
      p.hand.cards.findIndex((c) => c.name === 'Arven'),
      1,
    ),
  );
  const q = act('play', putInHand(m, 1, '宝可装置3.0'));
  expect(q.peek.length).toBe(7);
  expect(q.choices.every((c) => library[c.key].kind === '支援者')).toBe(true);
  expect(m.view(2).question).toBeNull();
  act('answer', [q.choices.find((c) => c.key === '派帕').value]);
  expect(m.view(1).me.discard).toContain('宝可装置3.0');
  expect(m.view(1).me.hand).toContain('派帕');
});
test('Munkidori moves counters, Froslass applies checkup damage', () => {
  const { m, p, foe, act, place } = fixture(9, '愿增猿', ['基本恶能量']);
  place(1, '雪妖女', p.bench[0]);
  p.active.damage = 30;
  const q = act('power', '亢奋脑力');
  expect(q.sources[0].value).toBe('m0');
  act(
    'answer',
    Array.from({ length: 3 }, () => ({ from: 'm0', to: 'o1' })),
  );
  expect(foe.bench[0].damage).toBe(30);
  expect(p.active.damage).toBe(0);
  act('pass');
  expect(p.active.damage).toBe(10);
  expect(p.bench[0].damage).toBe(0);
});
test('only completed games yield a player-view review including prior decisions', () => {
  const m = ready([9, 1], false);
  expect(() => review(m)).toThrow();
  if (m.view(2).myTurn) m.act(2, ['pass']);
  const hand = m.view(1).me.hand;
  m.act(1, ['pass']);
  m.act(2, ['concede']);
  const data = review(m);
  expect(data.winner).toBe('玩家');
  expect(data.steps.some((s) => s.action.includes('首发'))).toBe(true);
  expect(data.steps.find((s) => s.actor === 1 && s.action.includes('结束回合')).me.hand).toEqual(hand);
  expect(
    data.steps.every((s) => typeof s.other.hand === 'number' && typeof s.me.deck === 'number'),
  ).toBe(true);
  expect(JSON.stringify(data)).not.toContain('rolls');
});
test('Shaymin stops bench damage without preventing Phantom Dive counters', () => {
  for (const id of [4, 1]) {
    const m = ready([id, 9]);
    if (m.view(1).myTurn) m.act(1, ['pass']);
    m.act(2, ['pass']);
    const [p, foe] = m.s.players;
    function load(seat, dest, key) {
      const index = putInHand(m, seat, key);
      const owner = m.s.players[seat - 1];
      owner.hand.moveCardTo(owner.hand.cards[index], dest);
    }
    p.active.moveTo(p.deck);
    foe.active.moveTo(foe.deck);
    load(2, foe.active, '玛俐的长毛巨魔ex');
    load(2, foe.bench[0], '愿增猿');
    load(2, foe.bench[1], '谢米');
    const lineup =
      id === 4
        ? ['玛俐的长毛巨魔ex', '基本恶能量', '基本恶能量']
        : ['多龙巴鲁托ex', '基本火能量', '基本超能量'];
    for (const key of lineup) load(1, p.active, key);
    m.apply(1, ['attack', id === 4 ? '暗影子弹' : '幻影潜袭']);
    m.settle();
    m.apply(1, ['answer', id === 4 ? ['o1'] : [{ target: 'o1', damage: 60 }]]);
    m.settle();
    expect(foe.bench[0].damage).toBe(id === 4 ? 0 : 60);
  }
});
