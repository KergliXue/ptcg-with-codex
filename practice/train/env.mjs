// Deterministic single-game environment over the headless practice Match.
//
// The policy only ever receives env.observe(): a player view, opaque legal
// action commands, and features derived from that view. Internal state is used
// here solely for engine dispatch, reward bookkeeping and record creation.

import { Match } from '../match.mjs';
import { presets } from '../presets.mjs';
import { legalActions, actionLabel } from './actions.mjs';
import { observationFeatures, actionFeatures } from './features.mjs';

export const ENV_VERSION = 'ptcg-train-env-v2';

// Small, explicit information tracker. It records only facts the seat actually
// saw in view(seat): public logs and cards revealed in the active question.
// A shuffle/search line invalidates previously seen deck-top cards. This is
// deliberately conservative (heuristic invalidation), not a full belief state.
export class InformationHistory {
  constructor(seat) {
    this.seat = seat;
    this.lastLogId = 0;
    this.events = [];
    this.knownTop = [];
    this.knownTopTurn = null;
    this.invalidations = 0;
  }
  observe(view) {
    for (const l of view.log || []) {
      if (l.id <= this.lastLogId) continue;
      this.lastLogId = l.id;
      this.events.push({ turn: l.turn, line: l.line });
      if (/洗牌|重洗|奇树|莉莉艾的决心|裁判|弗图博士的剧本|宝可平板|高级球|友好宝芬|斗子/.test(l.line)) {
        if (this.knownTop.length) this.invalidations += 1;
        this.knownTop = [];
        this.knownTopTurn = null;
      }
    }
    if (this.events.length > 300) this.events = this.events.slice(-300);
    const peek = view.question?.peek;
    if (Array.isArray(peek) && peek.length) {
      this.knownTop = peek.slice();
      this.knownTopTurn = view.turn;
    }
  }
  summary() {
    return {
      knownTop: this.knownTop.slice(),
      knownTopTurn: this.knownTopTurn,
      eventCount: this.events.length,
      invalidations: this.invalidations,
      recentEvents: this.events.slice(-8),
    };
  }
}

function prizeSnapshot(match) {
  const out = {};
  for (const seat of [1, 2]) {
    const v = match.view(seat);
    out[seat] = { prizes: v.me.prizes, deck: v.me.deck, hand: v.me.hand.length, turn: v.turn };
  }
  return out;
}

// Per-slot damage for both players, read through each player's own view.
// Used only for optional shaping on newly dealt damage; it is not an
// observation feature.
function damageSnapshot(match) {
  const out = {};
  for (const seat of [1, 2]) {
    out[seat] = match.view(seat).me.slots.map(s => (s ? s.damage : null));
  }
  return out;
}

export class TrainingEnv {
  constructor({ seed, deckIds = [1, 1], maxSteps = 600, meta = {}, history = false, rewardConfig = {} }) {
    this.seed = String(seed);
    this.deckIds = deckIds.slice();
    this.maxSteps = maxSteps;
    this.meta = meta;
    this.trackHistory = history;
    this.match = new Match(this.deckIds, false, [], undefined, this.seed);
    this.rewardConfig = {
      prizeWeight: rewardConfig.prizeWeight ?? 0.1,
      damageWeight: rewardConfig.damageWeight ?? 0,
      terminalWeight: rewardConfig.terminalWeight ?? 1,
    };
    this.steps = 0;
    this.done = false;
    this.truncated = false;
    this.winnerSeat = null;
    this.reason = null;
    this.startedAt = Date.now();
    this.pending = null;
    this.histories = history ? { 1: new InformationHistory(1), 2: new InformationHistory(2) } : null;
    this.initialPrizes = prizeSnapshot(this.match);
    this.rejected = [];
  }

  observe() {
    if (this.done) return { done: true, step: this.steps, winnerSeat: this.winnerSeat, truncated: this.truncated };
    const unresolved = this.match.s.prompts.filter(p => p.result === undefined);
    let seat;
    if (unresolved.length) seat = unresolved[0].playerId;
    else {
      const phase = this.match.s.phase;
      if (phase !== 2 /* PLAYER_TURN */) {
        throw Error(`无法确定行动方: phase=${phase}, turn=${this.match.s.turn}`);
      }
      seat = this.match.s.players[this.match.s.activePlayer].id;
    }
    if (![1, 2].includes(seat)) throw Error(`非法行动方 ${seat}`);
    const view = this.match.view(seat);
    const actions = legalActions(this.match, seat);
    if (!actions.length) {
      const q = view.question;
      throw Error(`没有合法动作: seat=${seat} prompt=${q?.type || 'turn'} message=${q?.message || ''}`);
    }
    if (this.histories) {
      this.histories[seat].observe(view);
      view.infoHistory = this.histories[seat].summary();
    }
    const x = observationFeatures(view);
    const features = actions.map(a => actionFeatures(view, a.cmd));
    this.pending = { seat, view, actions, x, features };
    return {
      done: false,
      step: this.steps,
      seat,
      view,
      actions,
      x,
      features,
      infoHistory: view.infoHistory,
    };
  }

  views() {
    return { 1: this.match.view(1), 2: this.match.view(2) };
  }

  step(cmd) {
    if (this.done) throw Error('对局已结束');
    if (!this.pending) throw Error('尚未 observe()');
    const { seat, actions } = this.pending;
    const key = JSON.stringify(cmd);
    if (!actions.some(a => JSON.stringify(a.cmd) === key)) {
      throw Error(`非法动作: ${JSON.stringify(cmd)}`);
    }
    const before = prizeSnapshot(this.match);
    const beforeDamage = this.rewardConfig.damageWeight ? damageSnapshot(this.match) : null;
    try {
      this.match.act(seat, cmd);
    } catch (e) {
      // Match.act restores the pre-action state on errors. Keep `pending`
      // intact so the caller can mask this candidate and choose again; record
      // the rejected attempt for audit. This covers engine-level guards that
      // are not visible from legalActions (e.g. a search card played with an
      // empty deck throws NO_CARDS_IN_DECK instead of doing nothing).
      const error = e?.message || String(e);
      this.rejected.push({ step: this.steps, seat, cmd, error });
      return { rejected: true, error, rewards: [0, 0], done: false, truncated: false, steps: this.steps };
    }
    this.steps += 1;
    const phase = this.match.s.phase;
    const finished = phase === 7 /* FINISHED */;
    const after = prizeSnapshot(this.match);
    // Zero-sum prize shaping: prize(s) taken by either side are + for that side
    // and - for the other.
    const r = { 1: 0, 2: 0 };
    const otherSeat = seat === 1 ? 2 : 1;
    const prizeGain = (before[seat].prizes - after[seat].prizes) -
      (before[otherSeat].prizes - after[otherSeat].prizes);
    const prizeWeight = this.rewardConfig.prizeWeight;
    r[seat] += prizeWeight * prizeGain;
    r[otherSeat] -= prizeWeight * prizeGain;
    // Optional dense shaping: reward damage newly dealt to the opponent's
    // surviving Pokémon, and penalize damage newly dealt to one's own. HP that
    // disappears with a knockout is ignored here; prize/terminal rewards cover
    // knockouts. This is zero-sum and only affects training, not rules.
    if (beforeDamage) {
      const afterDamage = damageSnapshot(this.match);
      const increase = (snapshotAfter, snapshotBefore) => {
        let sum = 0;
        for (let i = 0; i < snapshotAfter.length; i++) {
          const a = snapshotAfter[i], b = snapshotBefore[i];
          if (a !== null && b !== null && a > b) sum += a - b;
        }
        return sum;
      };
      const dealt = increase(afterDamage[otherSeat], beforeDamage[otherSeat]);
      const taken = increase(afterDamage[seat], beforeDamage[seat]);
      const dmg = this.rewardConfig.damageWeight * (dealt - taken);
      r[seat] += dmg;
      r[otherSeat] -= dmg;
    }
    if (finished) {
      const w = this.match.s.winner;
      const winnerSeat = w === 0 ? 1 : w === 1 ? 2 : null;
      this.winnerSeat = winnerSeat;
      this.reason = winnerSeat ? 'finished' : 'draw';
      if (winnerSeat) {
        r[winnerSeat] += this.rewardConfig.terminalWeight;
        r[winnerSeat === 1 ? 2 : 1] -= this.rewardConfig.terminalWeight;
      }
      this.done = true;
      this.truncated = false;
    } else if (this.steps >= this.maxSteps) {
      this.done = true;
      this.truncated = true;
      this.reason = 'max-steps';
    }
    this.pending = null;
    return {
      rewards: [r[1], r[2]],
      done: this.done,
      truncated: this.truncated,
      winnerSeat: this.winnerSeat,
      winnerName: this.match.view(1).winner,
      steps: this.steps,
      turn: this.match.s.turn,
    };
  }

  // A replayable game record: the full command + roll tape from Match, plus
  // deck ids, seed and metadata. Replaying is `new Match(deckIds, false,
  // record.history, undefined, record.seed)`.
  record(extra = {}) {
    const ids = this.deckIds;
    const m = this.match;
    return {
      format: 'ptcg-train-game-v1',
      envVersion: ENV_VERSION,
      seed: this.seed,
      deckIds: ids,
      decks: ids.map(id => presets.find(p => p.id === id)?.name || `deck-${id}`),
      quick: false,
      history: m.history,
      log: m.log,
      steps: this.steps,
      turns: m.s.turn,
      winnerSeat: this.winnerSeat,
      winnerName: m.view(1).winner,
      truncated: this.truncated,
      reason: this.reason || (this.done ? 'done' : 'unfinished'),
      final: {
        prizes: Object.fromEntries([1, 2].map(s => [s, m.view(s).me.prizes])),
        deck: Object.fromEntries([1, 2].map(s => [s, m.view(s).me.deck])),
        hand: Object.fromEntries([1, 2].map(s => [s, m.view(s).me.hand.length])),
        turn: m.s.turn,
        phase: m.s.phase,
      },
      rejectedActions: this.rejected,
      rewardConfig: this.rewardConfig,
      meta: { ...this.meta, ...extra },
      createdAt: new Date().toISOString(),
      durationMs: Date.now() - this.startedAt,
    };
  }
}

export { legalActions, actionLabel };
