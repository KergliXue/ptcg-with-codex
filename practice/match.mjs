import * as G from './core.ts';
import { library, deck, move, title, validateDeck } from './library.ts';
import { randomInt } from 'node:crypto';
import { normalizeSeed, seededRandom } from './rng.mjs';

const assert = (cond, msg = '请检查选择的数量和目标') => {
  if (!cond) throw Error(msg);
};
const positions = (p) => [p.active, ...p.bench];
const unresolved = (s) => s.prompts.filter((p) => p.result === undefined);
function target(key) {
  assert(typeof key === 'string' && /^[mo][0-8]$/.test(key));
  const i = Number(key[1]);
  return {
    player: key[0] === 'm' ? G.PlayerType.BOTTOM_PLAYER : G.PlayerType.TOP_PLAYER,
    slot: i ? G.SlotType.BENCH : G.SlotType.ACTIVE,
    index: i ? i - 1 : 0,
  };
}
function same(a, b) {
  return a.player === b.player && a.slot === b.slot && a.index === b.index;
}
const shown = (p, owner) => !p.isSecret || owner;
function board(player, own) {
  return {
    name: player.name,
    deck: player.deck.cards.length,
    prizes: player.getPrizeLeft(),
    hand: own ? player.hand.cards.map(title) : player.hand.cards.length,
    discard: player.discard.cards.map(title),
    stadium: player.stadium.cards.map(title),
    played: player.supporter.cards.map(title),
    slots: positions(player).map((slot) => {
      const c = slot.getPokemonCard();
      if (!c || !shown(slot, own)) return null;
      const attacks = [
        ...c.attacks.map(a => move(a, c)),
        ...slot.tools.flatMap(t => (t.attacks || []).map(a => move(a, t))),
      ];
      return {
        key: title(c),
        damage: slot.damage,
        hp: c.hp + slot.hpBonus,
        stack: slot.cards.map(title),
        conditions: slot.specialConditions.map((t) => G.SpecialCondition[t]),
        powers: c.powers.filter((a) => a.useWhenInPlay).map(a => move(a, c)),
        attacks,
      };
    }),
  };
}
// Project the fields needed by this decision only. Never serialize a Prompt,
// State, CardList or Player instance to a client.
function question(p, s) {
  const o = p.options || {},
    type = p.type;
  const q = {
    id: p.id,
    type,
    message: p.message,
    allowCancel: !!o.allowCancel,
    min: o.min ?? o.count,
    max: o.max,
    damage: p.damage,
    step: o.damageMultiple || 10,
    active: p.activeRequired,
    choices: [],
    targets: [],
    sources: [],
    destinations: [],
  };
  const me = s.players.find((x) => x.id === p.getPerspectivePlayerId());
  const other = s.players.find((x) => x !== me);
  if (type === 'Choose starting pokemon') {
    q.min = p.activeRequired ? 1 : 0;
    q.max = q.min + p.benchSize - p.blockedBench.length;
  }
  if (p.values)
    q.choices = p.values.flatMap((label, i) => (o.disabled?.[i] ? [] : [{ label, value: i }]));
  if (type === 'Choose prize') {
    const left = (o.useOpponentPrizes ? other : me).getPrizeLeft();
    q.min = q.max = Math.min(left, o.count);
    q.choices = Array.from({ length: left }, (_, i) => ({
      value: i,
      label: '奖赏卡 ' + (i + 1),
    })).filter((c) => !o.blocked.includes(c.value));
  }
  const list =
    p.cardList?.cards ||
    p.cards?.cards ||
    (Array.isArray(p.cards) ? p.cards : null) ||
    p.energy?.map((e) => e.card);
  // Pokégear shows its owner all top cards, including the unselectable ones.
  if (
    type === 'Choose cards' &&
    !o.isSecret &&
    me.supporter.cards.some((c) => c.fullName === 'Pokegear SVI') &&
    list &&
    list.length <= 7
  )
    q.peek = list.map(title);
  if (type === 'Order cards') q.min = q.max = list.length;
  if (type === 'Choose energy') {
    q.cost = p.cost.map((t) => G.CardType[t]);
    q.energy = p.energy.map(({ card, provides }) => ({
      key: title(card), provides: provides.map((t) => G.CardType[t]), provideAmount: 1,
    }));
  }
  if (type === 'Attach energy') {
    q.sameTarget = !!o.sameTarget;
    q.differentTargets = !!o.differentTargets;
  }
  if (type === 'Put damage' || type === 'Move damage') {
    q.limits = p.maxAllowedDamage?.flatMap(({ target: t, damage }) => {
      const player = t.player === G.PlayerType.BOTTOM_PLAYER ? me : other;
      const index = t.slot === G.SlotType.ACTIVE ? 0 : t.index + 1;
      const slot = positions(player)[index];
      return slot && shown(slot, player === me)
        ? [{ position: (player === me ? 'm' : 'o') + index, damage }] : [];
    }) || [];
  }
  if (type === 'Choose attack') {
    q.choices = p.cards.flatMap((c, i) =>
      c.attacks
        .filter((a) => !o.blocked.some((b) => b.index === i && b.attack === a.name))
        .map((a) => ({ key: title(c), label: move(a).label, value: { index: i, attack: a.name } })),
    );
  } else if (list) {
    q.choices = list.flatMap((card, i) => {
      if ((p.blocked || o.blocked || []).includes(i)) return [];
      if (p.matchesFilter && !p.matchesFilter(card)) return [];
      if (type === 'Attach energy' && Object.entries(p.filter || {}).some(([k, v]) => card[k] !== v))
        return [];
      return [
        {
          value: i,
          key: o.isSecret ? undefined : title(card),
          label: o.isSecret ? '背面 ' + (i + 1) : title(card),
        },
      ];
    });
  }
  if (p.hands) q.hands = p.hands.map((h) => h.map(title));
  if (p.slots) {
    for (const player of [me, other])
      positions(player).forEach((slot, i) => {
        const card = slot.getPokemonCard();
        if (!card || (slot.isSecret && player !== me)) return;
        const key = (player === me ? 'm' : 'o') + i,
          t = target(key);
        const label = (player === me ? '我方' : '对方') + (i ? '备' + i : '战斗') + ' · ' + title(card);
        const blocked = (items) => items?.some((a) => same(a, t));
        const allowed = (!p.playerType || p.playerType === t.player) && p.slots.includes(t.slot);
        if (allowed && !blocked(o.blocked)) q.targets.push({ value: key, label });
        if (!blocked(o.blockedTo) && (allowed || type === 'Move damage' || type === 'Move energy'))
          q.destinations.push({ value: key, label });
        if (!blocked(o.blockedFrom)) {
          if (type === 'Discard energy' || type === 'Move energy') {
            const excluded = o.blockedMap?.find((m) => same(m.source, t))?.blocked || [];
            slot.cards.forEach((c, index) => {
              if (allowed && c instanceof G.EnergyCard && !excluded.includes(index))
                q.sources.push({ value: { from: key, index }, label: label + ' · ' + title(c) });
            });
          } else if (slot.damage) q.sources.push({ value: key, label: label + ' · ' + slot.damage });
        }
      });
    if (type === 'Choose pokemon') q.choices = q.targets;
    if (type === 'Put damage') q.choices = q.targets;
  }
  return q;
}
function decode(p, value, s) {
  const type = p.type;
  if (value === null) assert(p.options?.allowCancel);
  else if (type === 'Confirm') assert(typeof value === 'boolean');
  else if (p.values)
    assert(
      Number.isInteger(value) && value >= 0 && value < p.values.length && !p.options?.disabled?.[value],
    );
  else if (['Alert', 'Confirm cards', 'Show cards', 'Show mulligan', 'WaitPrompt'].includes(type))
    assert(value === true);
  else if (type !== 'Choose attack') {
    assert(Array.isArray(value) && value.length <= 100);
    if (type === 'Choose pokemon') {
      assert(
        new Set(value).size === value.length &&
          value.every((k) => question(p, s).targets.some((t) => t.value === k)),
      );
      value = value.map(target);
    } else if (type === 'Put damage')
      value = value.map((x) => ({ target: target(x.target), damage: x.damage }));
    else if (
      ['Move energy', 'Move damage', 'Remove damage', 'Discard energy', 'Attach energy'].includes(type)
    ) {
      value = value.map((x) => ({
        index: x.index,
        from: x.from ? target(x.from) : undefined,
        to: x.to ? target(x.to) : undefined,
      }));
    } else {
      assert(new Set(value).size === value.length && value.every((n) => Number.isInteger(n) && n >= 0));
      if (type === 'Choose prize' || type === 'Choose energy')
        assert(value.every((i) => question(p, s).choices.some((c) => c.value === i)));
    }
  }
  const result = p.decode(value, s);
  assert(p.validate(result, s));
  return result;
}

// Record randomness privately so refreshing, restarting and rejected moves
// never reroll a draw. The engine reduces actions synchronously.
export class Match {
  constructor(ids, quick = true, history = [], decks, seed = null) {
    this.ids = ids;
    this.decks = ids.map((id, i) => {
      const preset = deck(id);
      return decks?.[i] == null ? preset : validateDeck(decks[i]);
    });
    this.quick = quick;
    this.history = history;
    this.seed = normalizeSeed(seed);
    this.rng = null;
    this.restore();
    if (!history.length) this.act(0, ['start']);
  }
  restore() {
    this.store = new G.Store({ onStateChange() {} });
    this.store.state.rules.firstTurnUseSupporter = false;
    this.log = [];
    this.checkpoints = [];
    // A seeded match must restart its RNG from the seed and advance it by
    // exactly the rolls in the recorded history. This makes rewind/restore
    // deterministic and rejects a seed that does not match the tape.
    this.rng = this.seed === null ? null : seededRandom(this.seed);
    for (const row of this.history) {
      this.checkpoints.push(this.checkpoint(row));
      this.reduce(row, true);
    }
  }
  checkpoint(row) {
    return { turn: this.s.turn, seat: row.seat, operation: row.cmd[0] };
  }
  rewind(index) {
    assert(Number.isInteger(index) && index > 0 && index < this.history.length, '找不到可回溯的操作');
    return new Match(this.ids, this.quick, this.history.slice(0, index), this.decks, this.seed);
  }
  // True when the pending prompt of this seat accepts the raw, player-visible
  // answer payload. This is the same conversion/validation path used by act().
  canAnswer(seat, raw) {
    const prompt = unresolved(this.s).find((p) => p.playerId === seat);
    if (!prompt) return false;
    try {
      const result = decode(prompt, raw, this.s);
      return prompt.validate(result, this.s);
    } catch {
      return false;
    }
  }

  act(seat, cmd) {
    const row = { seat, cmd, rolls: [] };
    const checkpoint = this.checkpoint(row);
    try {
      this.reduce(row, false);
      this.history.push(row);
      this.checkpoints.push(checkpoint);
    } catch (e) {
      this.restore();
      throw e;
    }
  }
  reduce(row, replay) {
    const original = Math.random;
    let n = 0;
    Math.random = () => {
      if (!replay) {
        const roll = this.rng ? this.rng() : randomInt(2 ** 46) / 2 ** 46;
        row.rolls.push(roll);
        return roll;
      }
      assert(n < row.rolls.length, '无法重放随机事件');
      return row.rolls[n++];
    };
    try {
      this.apply(row.seat, row.cmd);
      this.settle();
    } finally {
      Math.random = original;
      if (replay && this.rng) {
        // Consume the same PRNG calls from the seed and verify the tape. This
        // is what lets a record be replayed from seed alone or resumed.
        for (const roll of row.rolls) {
          assert(this.rng() === roll, 'seed 与历史随机记录不一致');
        }
      }
    }
  }
  get s() {
    return this.store.state;
  }
  record(line, only = 0) {
    this.log.push({ turn: this.s.turn, line, only });
  }
  settle() {
    const arb = new G.Arbiter();
    for (let i = 0; i < 250; i++) {
      if (this.s.phase === G.GamePhase.FINISHED) return;
      let action;
      for (const p of unresolved(this.s)) {
        action = arb.resolvePrompt(this.s, p);
        if (action) {
          if (p.type === 'Coin flip') this.record('投币 · ' + (action.result ? '正面' : '反面'));
          break;
        }
        let v;
        if (p.type === 'WaitPrompt') v = true;
        else if (p.type === 'Show cards' || p.type === 'Show mulligan') {
          const names = p.hands
            ? p.hands.map((h) => h.map(title).join('、')).join(' / ')
            : p.cards.map(title).join('、');
          this.record((p.hands ? '重抽展示 · ' : '展示 · ') + names, p.playerId);
          v = true;
        } else if (this.quick && p.playerId === 2 && this.s.phase === G.GamePhase.SETUP) {
          if (p.message === 'GO_FIRST') {
            v = true;
            this.record('Codex 选择先攻');
          }
          if (p.type === 'Select') v = 0;
          if (p.type === 'Choose starting pokemon') {
            const picks = p.cards.cards
              .map((c, index) => ({ index, c }))
              .filter((x) => !p.blocked.includes(x.index));
            const priority = (c) =>
              /含羞苞|多龙梅西亚|N的索罗亚|索财灵|拉鲁拉丝|玛俐的捣蛋小妖|旋转洛托姆/.test(title(c))
                ? 0
                : c.hp < 140
                  ? 1
                  : 2;
            picks.sort((a, b) => priority(a.c) - priority(b.c));
            v = picks
              .slice(0, p.activeRequired ? 3 : 0)
              .filter((x, i) => i === 0 || priority(x.c) < 2)
              .map((x) => x.index);
          }
        }
        if (v !== undefined) {
          action = new G.ResolvePromptAction(p.id, decode(p, v, this.s));
          break;
        }
      }
      if (!action) return;
      this.store.dispatch(action);
    }
    throw Error('结算步骤超出上限');
  }
  apply(seat, cmd) {
    const s = this.s;
    assert(Array.isArray(cmd));
    const [op, arg, slot = 0] = cmd;
    if (seat === 0) {
      assert(op === 'start');
      this.decks.forEach((cards, i) =>
        this.store.dispatch(new G.AddPlayerAction(i + 1, i ? 'Codex' : '玩家', cards)),
      );
      return;
    }
    const me = s.players.find((p) => p.id === seat);
    assert(me && s.phase !== G.GamePhase.FINISHED);
    if (op === 'concede') return this.store.dispatch(new G.ConcedeAction(seat));
    if (op === 'answer') {
      const prompt = unresolved(s).find((p) => p.playerId === seat);
      assert(prompt, '目前不需要你选择');
      const result = decode(prompt, arg, s);
      if (prompt.message === 'GO_FIRST') this.record(me.name + ' 选择' + (arg ? '先攻' : '后攻'));
      this.store.dispatch(new G.ResolvePromptAction(prompt.id, result));
      return;
    }
    assert(
      !unresolved(s).length && s.players[s.activePlayer] === me && s.phase === G.GamePhase.PLAYER_TURN,
      '请先等待或完成当前选择',
    );
    assert(Number.isInteger(slot) && slot >= 0 && slot <= me.bench.length);
    const t = target('m' + slot);
    let action, label;
    switch (op) {
      case 'play': {
        const card = me.hand.cards[arg];
        assert(Number.isInteger(arg) && card);
        action = new G.PlayCardAction(seat, arg, t);
        label = '打出 ' + title(card);
        break;
      }
      case 'attack':
      case 'power': {
        const pos = positions(me)[op === 'attack' ? 0 : slot];
        const card = pos.getPokemonCard();
        const list =
          op === 'attack'
            ? [...card.attacks, ...pos.tools.flatMap((c) => c.attacks || [])]
            : card.powers.filter((p) => p.useWhenInPlay);
        const a = list.find((x) => x.name === arg || move(x).label === arg);
        assert(a, '没有这个招式或特性');
        action =
          op === 'attack' ? new G.AttackAction(seat, a.name) : new G.UseAbilityAction(seat, a.name, t);
        label = title(card) + ' · ' + move(a).label;
        break;
      }
      case 'trainer': {
        const card = positions(me)[slot].tools.find(card => card.name === arg || title(card) === arg);
        assert(card);
        action = new G.UseTrainerAbilityAction(seat, card.name, t);
        label = title(card);
        break;
      }
      case 'reorder-hand':
        assert(Array.isArray(arg) && arg.length === me.hand.cards.length &&
          new Set(arg).size === arg.length && arg.every(i => Number.isInteger(i) && i >= 0 && i < arg.length));
        return this.store.dispatch(new G.ReorderHandAction(seat, arg));
      case 'reorder-bench':
        assert(Number.isInteger(arg) && arg >= 0 && arg < me.bench.length && slot < me.bench.length);
        return this.store.dispatch(new G.ReorderBenchAction(seat, arg, slot));
      case 'retreat':
        assert(Number.isInteger(arg) && me.bench[arg - 1]?.getPokemonCard());
        action = new G.RetreatAction(seat, arg - 1);
        label = '撤退至备战区 ' + arg;
        break;
      case 'stadium':
        action = new G.UseStadiumAction(seat);
        label = '使用竞技场';
        break;
      case 'pass':
        action = new G.PassTurnAction(seat);
        label = '结束回合';
        break;
      default:
        throw Error('未知动作');
    }
    this.record(me.name + ' · ' + label);
    this.store.dispatch(action);
  }
  view(seat) {
    const s = this.s,
      me = s.players.find((p) => p.id === seat),
      other = s.players.find((p) => p !== me);
    const done = s.phase === G.GamePhase.FINISHED;
    const pending = done ? [] : unresolved(s),
      prompt = pending.find((p) => p.playerId === seat);
    return {
      ids: this.ids,
      turn: s.turn,
      phase: G.GamePhase[s.phase],
      winner: done ? s.players[s.winner]?.name || '平局' : null,
      myTurn: !done && !pending.length && s.players[s.activePlayer] === me,
      active: s.players[s.activePlayer]?.name,
      question: prompt ? question(prompt, s) : null,
      me: board(me, true),
      other: board(other, false),
      playable: me.hand.cards.flatMap((c, i) => (me.playableCardIds.includes(c.id) ? [i] : [])),
      log: this.log
        .map(({ turn, line, only }, id) => ({ turn, line, only, id: id + 1 }))
        .filter((l) => !l.only || l.only === seat)
        .slice(-90)
        .map(({ turn, line, id }) => ({ turn, line, id })),
    };
  }
}
