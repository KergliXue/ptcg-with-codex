// Legal action enumeration for the headless training environment.
//
// The policy never sees this module's inputs: it only receives a player view
// and an opaque list of action commands. Prompt answers are filtered with the
// engine's own decode()/validate() methods, so an action handed to the policy
// is accepted by Match. Turn actions use the player-visible playable list and
// are checked again by the engine on dispatch (an invalid candidate is
// reported by TrainingEnv rather than silently substituted).

import { library } from '../library.ts';
import * as G from '../core.ts';
import { CheckAttackCostEffect, CheckProvidedEnergyEffect, CheckRetreatCostEffect } from '../vendor/game/store/effects/check-effects.ts';
import { PowerEffect, UseAttackEffect } from '../vendor/game/store/effects/game-effects.ts';
import { Store } from '../vendor/game/store/store.ts';

const CARD = Object.keys(library);
const actionCache = new Map();

export const ACTION_KINDS = [
  'pass', 'play', 'attack', 'power', 'retreat', 'stadium', 'trainer',
  'answer-confirm', 'answer-select', 'answer-starting', 'answer-cards',
  'answer-pokemon', 'answer-prize', 'answer-energy', 'answer-attack',
  'answer-attach', 'answer-discard', 'answer-move-energy', 'answer-put-damage',
  'answer-move-damage', 'answer-remove-damage', 'answer-order', 'answer-ack',
];
const KIND_INDEX = Object.fromEntries(ACTION_KINDS.map((k, i) => [k, i]));

export function actionKind(cmd, view) {
  const op = cmd[0];
  if (op !== 'answer') return op;
  const type = view.question?.type;
  return ({
    'Confirm': 'answer-confirm',
    'Select': 'answer-select',
    'SelectOption': 'answer-select',
    'Choose starting pokemon': 'answer-starting',
    'Choose cards': 'answer-cards',
    'Choose pokemon': 'answer-pokemon',
    'Choose prize': 'answer-prize',
    'Choose energy': 'answer-energy',
    'Choose attack': 'answer-attack',
    'Attach energy': 'answer-attach',
    'Discard energy': 'answer-discard',
    'Move energy': 'answer-move-energy',
    'Put damage': 'answer-put-damage',
    'Move damage': 'answer-move-damage',
    'Remove damage': 'answer-remove-damage',
    'Order cards': 'answer-order',
    'Alert': 'answer-ack',
    'Confirm cards': 'answer-ack',
    'Show cards': 'answer-ack',
    'Show mulligan': 'answer-ack',
    'WaitPrompt': 'answer-ack',
  })[type] || 'answer-select';
}

export function actionLabel(cmd, view) {
  const op = cmd[0];
  if (op === 'play') {
    const t = view.me.hand[cmd[1]];
    return `play ${t} -> ${cmd[2] ? 'bench' + (cmd[2] - 1) : 'active'}`;
  }
  if (op === 'attack') return `attack ${cmd[1]}`;
  if (op === 'power') return `power ${cmd[1]} @ ${cmd[2]}`;
  if (op === 'retreat') return `retreat ${cmd[1]}`;
  if (op === 'pass') return 'pass';
  if (op === 'stadium') return 'stadium';
  if (op === 'trainer') return `trainer ${cmd[1]}`;
  const type = view.question?.type || 'prompt';
  return `answer[${type}] ${JSON.stringify(cmd[1])}`;
}

export function legalActions(match, seat) {
  const view = match.view(seat);
  if (view.question) {
    const prompt = match.s.prompts.find(p => p.result === undefined && p.playerId === seat);
    if (!prompt) throw Error('存在待答问题但找不到对应 prompt');
    const list = promptCandidates(view, prompt, match.s)
      .filter(raw => match.canAnswer(seat, raw))
      .map(raw => ['answer', raw]);
    return dedupe(list).map(cmd => ({ cmd, kind: actionKind(cmd, view), label: actionLabel(cmd, view) }));
  }
  if (view.myTurn) return turnCandidates(view, match, seat).map(cmd => ({ cmd, kind: actionKind(cmd, view), label: actionLabel(cmd, view) }));
  return [];
}

function dedupe(list) {
  const seen = new Set();
  return list.filter(cmd => {
    const k = JSON.stringify(cmd);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function combinations(items, k, limit = 512) {
  if (k < 0 || k > items.length) return [];
  if (k === 0) return [[]];
  // A deterministic bounded enumeration. Typical prompts in the 01 deck are
  // far below the limit; the cap prevents a single "choose up to N of M"
  // prompt from exploding the policy action space.
  const out = [];
  const walk = (start, chosen) => {
    if (out.length >= limit) return;
    if (chosen.length === k) { out.push(chosen.slice()); return; }
    for (let i = start; i <= items.length - (k - chosen.length); i++) {
      chosen.push(items[i]);
      walk(i + 1, chosen);
      chosen.pop();
      if (out.length >= limit) return;
    }
  };
  walk(0, []);
  return out;
}

function permutations(items, limit = 720) {
  const out = [];
  const walk = (rest, prefix) => {
    if (out.length >= limit) return;
    if (!rest.length) { out.push(prefix.slice()); return; }
    for (let i = 0; i < rest.length; i++) {
      prefix.push(rest[i]);
      walk(rest.slice(0, i).concat(rest.slice(i + 1)), prefix);
      prefix.pop();
    }
  };
  walk(items, []);
  return out;
}

function countCombinations(n, k) {
  let r = 1;
  for (let i = 1; i <= Math.min(k, n - k); i++) r = r * (n - i + 1) / i;
  return Math.round(r);
}

function promptCandidates(view, prompt, state) {
  const q = view.question;
  const type = q.type;
  const raw = [];
  const allowCancel = !!q.allowCancel;
  const values = (q.choices || []).map(c => c.value);
  const targets = (q.targets || []).map(c => c.value);
  const dests = (q.destinations || []).map(c => c.value);
  const min = q.min ?? 0;
  const max = q.max ?? values.length;
  const add = v => raw.push(v);

  switch (type) {
    case 'Confirm':
      add(true); add(false);
      break;
    case 'Select':
    case 'SelectOption': {
      for (const v of values) add(v);
      if (allowCancel) add(null);
      break;
    }
    case 'Alert':
    case 'WaitPrompt':
      add(true);
      break;
    case 'Show cards':
    case 'Show mulligan':
    case 'Confirm cards':
      add(true);
      if (allowCancel) add(null);
      break;
    case 'Choose starting pokemon': {
      // q.active is activeRequired; q.max - q.min is the number of empty
      // bench spots the engine is willing to fill from this hand.
      const benchSpots = Math.max(0, q.max - q.min);
      if (q.active) {
        for (const active of values) {
          const rest = values.filter(v => v !== active);
          const maxBench = Math.min(benchSpots, rest.length);
          for (let k = 0; k <= maxBench; k++)
            for (const bench of combinations(rest, k)) add([active, ...bench]);
        }
      } else {
        for (let k = 0; k <= Math.min(benchSpots, values.length); k++)
          for (const bench of combinations(values, k)) add(bench);
      }
      break;
    }
    case 'Choose cards': {
      // Choose min..max cards from q.choices. If the combinadic space is
      // larger than the cap, keep the smallest legal sizes first; all returned
      // actions are still checked with prompt.validate().
      const kMax = Math.min(max, values.length);
      for (let k = min; k <= kMax; k++) {
        if (countCombinations(values.length, k) > 512 && k > min) break;
        for (const combo of combinations(values, k)) add(combo);
      }
      // NOTE: some card callbacks in the current engine do not tolerate a
      // cancelled Choose cards result (null), so cancel is intentionally not
      // offered for this prompt yet. This is tracked as an engine follow-up;
      // the remaining legal subsets are still validated by the engine.
      break;
    }
    case 'Choose pokemon': {
      const kMax = Math.min(max, targets.length);
      for (let k = min; k <= kMax; k++)
        for (const combo of combinations(targets, k)) add(combo);
      if (allowCancel) add(null);
      break;
    }
    case 'Choose prize': {
      const kMax = Math.min(max, values.length);
      for (let k = min; k <= kMax; k++)
        for (const combo of combinations(values, k)) add(combo);
      if (allowCancel) add(null);
      break;
    }
    case 'Choose energy': {
      const need = (q.cost || []).length;
      if (need === 0) add([]);
      else for (const combo of combinations(values, need)) add(combo);
      if (allowCancel) add(null);
      break;
    }
    case 'Choose attack': {
      for (const c of q.choices || []) add(c.value);
      if (allowCancel) add(null);
      break;
    }
    case 'Put damage': {
      const step = q.step || 10;
      const damage = q.damage || 0;
      const units = Math.round(damage / step);
      const caps = new Map((q.limits || []).map(l => [l.position, Math.floor(l.damage / step)]));
      const targetKeys = (q.choices || []).map(c => c.value);
      const walk = (i, left, chosen) => {
        if (raw.length > 512) return;
        if (i === targetKeys.length) {
          if (left === 0) add(chosen.filter(x => x.damage > 0));
          return;
        }
        const cap = Math.min(left, caps.get(targetKeys[i]) ?? left);
        for (let n = 0; n <= cap; n++) {
          if (n) chosen.push({ target: targetKeys[i], damage: n * step });
          walk(i + 1, left - n, chosen);
          if (n) chosen.pop();
        }
      };
      walk(0, units, []);
      if (allowCancel) add(null);
      break;
    }
    case 'Remove damage':
    case 'Move damage': {
      const sources = (q.sources || []).map(c => c.value);
      const dests = (q.destinations || []).map(c => c.value);
      const kMax = Math.min(q.max ?? 3, 3);
      const kMin = q.min ?? 1;
      for (const source of sources) {
        for (const dest of dests) {
          if (source === dest) continue;
          for (let k = Math.max(1, kMin); k <= kMax; k++) {
            if (k > 3) break;
            add(Array.from({ length: k }, () => ({ from: source, to: dest })));
          }
        }
      }
      if (allowCancel) add(null);
      break;
    }
    case 'Discard energy': {
      const sources = (q.sources || []).map(c => c.value);
      const kMax = Math.min(max ?? sources.length, sources.length);
      for (let k = min; k <= kMax; k++)
        for (const combo of combinations(sources, k)) add(combo);
      if (allowCancel) add(null);
      break;
    }
    case 'Move energy': {
      const sources = (q.sources || []).map(c => c.value);
      const kMax = Math.min(max ?? 1, 2, sources.length);
      for (let k = Math.max(1, min); k <= kMax; k++) {
        for (const combo of combinations(sources, k)) {
          for (const dest of dests) add(combo.map(src => ({ ...src, to: dest })));
        }
      }
      if (allowCancel) add(null);
      break;
    }
    case 'Attach energy': {
      const kMax = Math.min(max ?? values.length, values.length);
      const maxTargets = Math.min((q.targets || []).length, 3);
      for (let k = Math.max(1, min); k <= kMax; k++) {
        for (const combo of combinations(values, k)) {
          if (q.sameTarget) {
            for (const t of targets) add(combo.map(index => ({ index, to: t })));
          } else {
            // assign every selected energy to one target, and round-robin
            // assignments over small target sets; validate() filters the rest.
            for (const t of targets) add(combo.map(index => ({ index, to: t })));
            if (k <= 2 && maxTargets >= 2) {
              for (const t1 of targets) for (const t2 of targets) {
                if (t1 === t2) continue;
                if (q.differentTargets && t1 === t2) continue;
                add(combo.map((index, i) => ({ index, to: i % 2 ? t2 : t1 })));
              }
            }
          }
        }
      }
      if (allowCancel) add(null);
      break;
    }
    case 'Order cards': {
      const n = values.length;
      if (n === 0) add([]);
      else if (n <= 5) for (const p of permutations(values)) add(p);
      else {
        add([...values]);
        add([...values].reverse());
        add([...values].sort((a, b) => a - b));
      }
      if (allowCancel) add(null);
      break;
    }
    default:
      throw Error(`未实现的 prompt 类型: ${type}`);
  }
  return raw;
}

function canAttack(match, player, attackName) {
  const state = match.s;
  const active = player.active;
  const card = active.getPokemonCard();
  if (!card) return false;
  const attack = [...card.attacks, ...(active.tools || []).flatMap(t => t.attacks || [])].find(a => a.name === attackName);
  if (!attack) return false;
  if (state.turn === 1 && attack.canUseOnFirstTurn !== true && state.rules.attackFirstTurn === false) return false;
  const conditions = active.specialConditions;
  if (conditions.includes(G.SpecialCondition.PARALYZED) || conditions.includes(G.SpecialCondition.ASLEEP)) return false;
  if (active.cannotAttackNextTurn || player.cannotAttackTurnsRemaining > 0) return false;
  if (active.cannotUseAttacksNextTurn.includes(attack.name)) return false;
  if (active.blockedAttackNameNextTurn === attack.name) return false;
  if (active.onlyAllowedAttackNameNextTurn !== undefined && active.onlyAllowedAttackNameNextTurn !== attack.name) return false;
  if (active.blockedAttackNameUntilLeavesActive === attack.name) return false;
  try {
    const cost = new CheckAttackCostEffect(player, attack);
    match.store.reduceEffect(state, cost);
    const provided = new CheckProvidedEnergyEffect(player, active);
    match.store.reduceEffect(state, provided);
    if (G.StateUtils.checkEnoughEnergy(provided.energyMap, cost.cost) === false) return false;
  } catch {
    return false;
  }
  // Some attack implementations reject an attack only when their effect runs
  // (e.g. an internal availability check). Run the effect on a disposable
  // state graph until its first prompt so such engine rejections do not become
  // illegal actions offered to the policy. The probe never touches live state.
  let probeStore;
  try {
    const probeState = cloneProbeGraph(state);
    const probePlayer = probeState.players.find(p => p.id === player.id);
    const probeCard = probePlayer?.active.getPokemonCard();
    const probeAttack = [...(probeCard?.attacks || []), ...(probePlayer?.active.tools || []).flatMap(t => t.attacks || [])].find(a => a.name === attackName);
    if (!probeAttack || !probePlayer) return false;
    probeStore = new Store({ onStateChange() {} }, false);
    probeStore.state = probeState;
    probeStore.reduceEffect(probeState, new UseAttackEffect(probePlayer, probeAttack));
    return true;
  } catch {
    return false;
  } finally {
    probeStore?.cleanup();
  }
}

function canRetreat(match, player) {
  const state = match.s;
  const active = player.active;
  if (!active.getPokemonCard()) return false;
  if (!player.bench.some(b => b.cards.length > 0)) return false;
  if (state.phase !== G.GamePhase.PLAYER_TURN) return false;
  const conditions = active.specialConditions;
  if (conditions.includes(G.SpecialCondition.PARALYZED) || conditions.includes(G.SpecialCondition.ASLEEP)) return false;
  if (player.retreatedTurn === state.turn) return false;
  try {
    const cost = new CheckRetreatCostEffect(player);
    match.store.reduceEffect(state, cost);
    if (cost.cost.length === 0) return true;
    const provided = new CheckProvidedEnergyEffect(player);
    match.store.reduceEffect(state, provided);
    return G.StateUtils.checkEnoughEnergy(provided.energyMap, cost.cost) !== false;
  } catch {
    return false;
  }
}

// Clone the state as a disposable probe graph. This mirrors the engine's own
// trainer-playability probe: prototypes are preserved, cards are not shared.
function cloneProbeGraph(source, references = new Map()) {
  if (source === null || typeof source !== 'object') return source;
  if (references.has(source)) return references.get(source);
  let clone;
  if (source instanceof Date) clone = new Date(source.getTime());
  else if (source instanceof Map) clone = new Map();
  else if (source instanceof Set) clone = new Set();
  else clone = Array.isArray(source) ? [] : Object.create(Object.getPrototypeOf(source));
  references.set(source, clone);
  if (source instanceof Map) {
    source.forEach((value, key) => clone.set(cloneProbeGraph(key, references), cloneProbeGraph(value, references)));
  } else if (source instanceof Set) {
    source.forEach(value => clone.add(cloneProbeGraph(value, references)));
  } else {
    for (const key of Object.keys(source)) clone[key] = cloneProbeGraph(source[key], references);
  }
  return clone;
}

function canUsePower(match, player, slotIndex, powerName) {
  const originalSlot = slotIndex === 0 ? player.active : player.bench[slotIndex - 1];
  if (!originalSlot || originalSlot.boardEffect.includes(G.BoardEffect.ABILITY_USED)) return false;
  let probeStore;
  try {
    const probeState = cloneProbeGraph(match.s);
    const probePlayer = probeState.players.find(p => p.id === player.id);
    if (!probePlayer) return false;
    const probeSlot = slotIndex === 0 ? probePlayer.active : probePlayer.bench[slotIndex - 1];
    const card = probeSlot.getPokemonCard();
    const power = card?.powers.find(p => p.name === powerName && p.useWhenInPlay);
    if (!card || !power) return false;
    probeStore = new Store({ onStateChange() {} }, false);
    probeStore.state = probeState;
    const target = {
      player: G.PlayerType.BOTTOM_PLAYER,
      slot: slotIndex === 0 ? G.SlotType.ACTIVE : G.SlotType.BENCH,
      index: slotIndex === 0 ? 0 : slotIndex - 1,
    };
    probeStore.reduceEffect(probeState, new PowerEffect(probePlayer, power, card));
    return true;
  } catch {
    return false;
  } finally {
    probeStore?.cleanup();
  }
}

function turnCandidates(view, match, seat) {
  const out = [];
  out.push(['pass']);
  const me = view.me;
  const hand = me.hand;
  const active = me.slots[0];
  const playable = new Set(view.playable);
  for (const i of playable) {
    const name = hand[i];
    const card = library[name];
    if (!card) continue;
    let targets;
    if (card.kind === '精灵' && card.basic) {
      // If the Active spot is empty, a Basic must be placed there. Otherwise
      // it goes to an empty Bench spot.
      targets = me.slots[0] ? me.slots.map((s, slot) => slot > 0 && !s ? slot : -1).filter(slot => slot >= 0) : [0];
    } else if (card.kind === '精灵') {
      // Evolution targets must be a Pokemon whose English name matches the
      // card's evolvesFrom. card.from is the engine name; slot keys are Chinese.
      const player = match.s.players.find(p => p.id === seat);
      const canEvolveNow = player && !(player.canEvolve === false && match.s.turn <= 2) &&
        !player.cannotEvolvePokemonCards;
      targets = canEvolveNow ? me.slots.map((s, slot) => {
        if (!s) return -1;
        const base = library[s.key];
        const internalSlot = slot === 0 ? player.active : player.bench[slot - 1];
        if (!base || base.name !== card.from) return -1;
        if (internalSlot && internalSlot.pokemonPlayedTurn >= match.s.turn) return -1;
        if (internalSlot && internalSlot.cannotEvolveNextTurn) return -1;
        return slot;
      }).filter(slot => slot >= 0) : [];
    } else if (card.kind === '道具') {
      const player = match.s.players.find(p => p.id === seat);
      targets = me.slots.map((s, slot) => {
        if (!s) return -1;
        const internalSlot = player && (slot === 0 ? player.active : player.bench[slot - 1]);
        if (internalSlot && internalSlot.tools.length > 0) return -1;
        return slot;
      }).filter(slot => slot >= 0);
    } else if (card.kind === '能量') {
      targets = me.slots.map((s, slot) => s ? slot : -1).filter(slot => slot >= 0);
    } else {
      targets = [0];
    }
    for (const slot of targets) out.push(['play', i, slot]);
  }
  if (active) {
    for (const a of active.attacks || []) {
      // Only the active Pokemon's own attacks are accepted by Match. A tool
      // attack merged into view is filtered by canAttack's internal lookup.
      if (canAttack(match, match.s.players.find(p => p.id === seat), a.name)) out.push(['attack', a.name]);
    }
    for (const p of active.powers || []) {
      if (canUsePower(match, match.s.players.find(p => p.id === seat), 0, p.name)) out.push(['power', p.name, 0]);
    }
  }
  me.slots.forEach((slot, i) => {
    if (!slot || i === 0) return;
    for (const p of slot.powers || []) {
      if (canUsePower(match, match.s.players.find(p => p.id === seat), i, p.name)) out.push(['power', p.name, i]);
    }
  });
  if (canRetreat(match, match.s.players.find(p => p.id === seat))) {
    for (let i = 1; i < me.slots.length; i++)
      if (me.slots[i]) out.push(['retreat', i]);
  }
  const hasStadium = (me.stadium?.length || 0) > 0 || (view.other?.stadium?.length || 0) > 0;
  if (hasStadium) {
    const player = match.s.players.find(p => p.id === seat);
    if (player && !player.stadiumUsedTurn) out.push(['stadium']);
  }
  return dedupe(out);
}

export { CARD, canUsePower, promptCandidates };
