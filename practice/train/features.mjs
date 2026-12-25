// Player-view feature encoder. Nothing here reads Match state, deck contents,
// opponent hand, prizes or rolls: every feature is derived from view(seat) and
// the chosen player-visible action command. The two encoders are versioned by
// the constants below; checkpoints record these versions and refuse mismatch.

import { library } from '../library.ts';
import { actionKind } from './actions.mjs';

export const CARD_NAMES = Object.keys(library);
export const CARD_DIM = CARD_NAMES.length;
const CARD_INDEX = new Map(CARD_NAMES.map((n, i) => [n, i]));

const PHASES = [
  'WAITING_FOR_PLAYERS', 'SETUP', 'PLAYER_TURN', 'ATTACK',
  'AFTER_ATTACK', 'CHOOSE_PRIZES', 'BETWEEN_TURNS', 'FINISHED',
];
const Q_TYPES = [
  null, 'Confirm', 'Select', 'SelectOption', 'Choose starting pokemon',
  'Choose cards', 'Choose pokemon', 'Choose prize', 'Choose energy',
  'Choose attack', 'Attach energy', 'Discard energy', 'Move energy',
  'Put damage', 'Move damage', 'Remove damage', 'Order cards', 'Alert',
  'Show cards', 'Show mulligan', 'Confirm cards', 'WaitPrompt',
];
const Q_INDEX = new Map(Q_TYPES.map((t, i) => [t, i]));
const CARD_BLOCKS = 8;
const Q_SLOTS = 24;
const NUM = 44;
const SLOT_FEATURES = 16;
const SLOT_BLOCKS = 2 * 6 * SLOT_FEATURES;
const LOG_BINS = 16;
const DECK_SLOTS = 18;
export const STATE_VERSION = 'view-v2';
export const STATE_DIM = CARD_BLOCKS * CARD_DIM + Q_SLOTS + NUM + SLOT_BLOCKS + LOG_BINS + DECK_SLOTS;

const ACTION_KIND_COUNT = 24;
const PROMPT_SLOTS = 24;
const TARGET_SLOTS = 12;
const TARGET_STATE_NUM = 8;
const ACTION_NUM = 8;
const ACTION_HASH = 16;
export const ACTION_VERSION = 'action-v2';
export const ACTION_DIM =
  ACTION_KIND_COUNT + PROMPT_SLOTS + CARD_DIM + CARD_DIM + TARGET_SLOTS + TARGET_STATE_NUM + ACTION_NUM + ACTION_HASH;

const ACTION_KINDS = [
  'pass', 'play', 'attack', 'power', 'retreat', 'stadium', 'trainer',
  'answer-confirm', 'answer-select', 'answer-starting', 'answer-cards',
  'answer-pokemon', 'answer-prize', 'answer-energy', 'answer-attack',
  'answer-attach', 'answer-discard', 'answer-move-energy', 'answer-put-damage',
  'answer-move-damage', 'answer-remove-damage', 'answer-order', 'answer-ack',
];
const KIND_INDEX = new Map(ACTION_KINDS.map((k, i) => [k, i]));
const PLAYER_TARGET = /^([mo])([0-9])$/;

function titleOf(slot) {
  return slot && typeof slot === 'object' ? slot.key : null;
}
function slotsOf(player) {
  return Array.isArray(player?.slots) ? player.slots : [];
}
function slotEnergyInfo(slot) {
  const card = library[slot?.key];
  const isStage2 = card?.stage === '2阶进化';
  const isBasic = !!card?.basic;
  let total = 0, fire = 0, psychic = 0, dark = 0;
  for (const c of slot?.stack || []) {
    const info = library[c];
    if (!info?.energy) continue;
    if (c === '新冲天能量') {
      const n = isStage2 ? 2 : 1;
      total += n;
      if (isStage2) { fire += n; psychic += n; dark += n; }
    } else if (c === '逆转能量') {
      const n = !isBasic ? 3 : 1;
      total += n;
      if (!isBasic) { fire += n; psychic += n; dark += n; }
    } else if (c === '夜光能量') {
      total += 1; fire += 1; psychic += 1; dark += 1;
    } else {
      total += 1;
      const t = info.energy[0];
      if (t === 'FIRE') fire += 1;
      else if (t === 'PSYCHIC') psychic += 1;
      else if (t === 'DARK') dark += 1;
    }
  }
  return { total, fire, psychic, dark };
}
function slotStats(slot) {
  if (!slot) return [0, 0, 0, 0, 0, 0, 0, 0];
  const card = library[slot.key];
  const { total } = slotEnergyInfo(slot);
  const hasTool = (slot.stack || []).some(c => library[c]?.kind === '道具') ? 1 : 0;
  const maxDmg = Math.max(0, ...(card?.attacks || []).map(a => a.damage || 0));
  return [
    1,
    Math.min(1, (slot.hp || 0) / 300),
    Math.min(1, (slot.damage || 0) / 300),
    Math.min(1, total / 5),
    card?.basic ? 1 : 0,
    card?.stage === '1阶进化' ? 1 : 0,
    card?.stage === '2阶进化' ? 1 : 0,
    Math.min(1, (maxDmg / 300) + hasTool * 0.1),
  ];
}
function slotByTargetKey(view, key) {
  const m = PLAYER_TARGET.exec(String(key));
  if (!m) return null;
  const side = m[1] === 'm' ? view.me : view.other;
  return slotsOf(side)[Number(m[2])] || null;
}

export function observationFeatures(view) {
  const x = new Float32Array(STATE_DIM);
  let o = 0;
  const add = (v) => { x[o++] = v; };
  const addCard = (block, name, value = 1) => {
    const i = CARD_INDEX.get(name);
    if (i !== undefined) x[block * CARD_DIM + i] += value;
  };
  const me = view.me, other = view.other;
  const blocks = [
    me?.hand || [], me?.discard || [], [], [],
    other?.discard || [], [],
  ];
  const board = (side, block) => {
    for (const slot of slotsOf(side)) {
      if (!slot) continue;
      for (const c of slot.stack || []) addCard(block, c);
    }
    for (const c of side?.stadium || []) addCard(block, c);
    for (const c of side?.played || []) addCard(block, c);
  };
  board(me, 2);
  board(other, 3);
  // Own hand and discard blocks.
  for (const c of blocks[0]) addCard(0, c);
  for (const c of blocks[1]) addCard(1, c);
  for (const c of blocks[4]) addCard(4, c);
  // Playable hand card identities (subset of own hand).
  for (const i of view.playable || []) {
    const c = me?.hand?.[i];
    if (c) addCard(5, c);
  }
  // Normalize card count blocks [0..5] to [0, 1] (counts / 4 capped).
  for (let i = 0; i < 6 * CARD_DIM; i++) x[i] = Math.min(1, x[i] / 4);
  // Blocks 6 and 7: explicit one-hot identity of own active and opponent active.
  const myActiveKey = titleOf(slotsOf(me)[0]);
  const oppActiveKey = titleOf(slotsOf(other)[0]);
  if (myActiveKey) addCard(6, myActiveKey, 1);
  if (oppActiveKey) addCard(7, oppActiveKey, 1);
  o = CARD_BLOCKS * CARD_DIM;

  // Question type one-hot.
  const q = view.question || null;
  const qi = Q_INDEX.get(q?.type) ?? 0;
  for (let i = 0; i < Q_SLOTS; i++) add(i === qi ? 1 : 0);

  const phaseI = Math.max(0, PHASES.indexOf(view.phase));
  const meSlots = slotsOf(me), otherSlots = slotsOf(other);
  const meEnergy = meSlots.reduce((n, slot) => n + (slot?.stack || []).filter(c => library[c]?.energy).length, 0);
  const otherEnergy = otherSlots.reduce((n, slot) => n + (slot?.stack || []).filter(c => library[c]?.energy).length, 0);
  const meDamage = meSlots.reduce((n, slot) => n + (slot?.damage || 0), 0);
  const otherDamage = otherSlots.reduce((n, slot) => n + (slot?.damage || 0), 0);
  const meCond = meSlots.reduce((n, slot) => n + (slot?.conditions?.length || 0), 0);
  const otherCond = otherSlots.reduce((n, slot) => n + (slot?.conditions?.length || 0), 0);
  const meBoard = meSlots.filter(Boolean).length;
  const otherBoard = otherSlots.filter(Boolean).length;
  const num = [
    Math.min(1, (view.turn || 0) / 50),
    ...PHASES.map((_, i) => i === phaseI ? 1 : 0),
    view.myTurn ? 1 : 0,
    view.phase === 'FINISHED' ? 1 : 0,
    Math.min(1, (me?.prizes || 0) / 6),
    Math.min(1, (other?.prizes || 0) / 6),
    Math.min(1, (me?.deck || 0) / 60),
    Math.min(1, (other?.deck || 0) / 60),
    Math.min(1, (me?.hand?.length || 0) / 10),
    Math.min(1, (typeof other?.hand === 'number' ? other.hand : 0) / 10),
    Math.min(1, (me?.discard?.length || 0) / 20),
    Math.min(1, (other?.discard?.length || 0) / 20),
    Math.min(1, meBoard / 6),
    Math.min(1, otherBoard / 6),
    meSlots[0] ? 1 : 0,
    otherSlots[0] ? 1 : 0,
    Math.min(1, Math.max(0, meBoard - 1) / 5),
    Math.min(1, Math.max(0, otherBoard - 1) / 5),
    Math.min(1, meDamage / 300),
    Math.min(1, otherDamage / 300),
    Math.min(1, meEnergy / 10),
    Math.min(1, otherEnergy / 10),
    Math.min(1, meCond / 4),
    Math.min(1, otherCond / 4),
    Math.min(1, (q?.min ?? 0) / 5),
    Math.min(1, (q?.max ?? 0) / 10),
    Math.min(1, (q?.damage ?? 0) / 300),
    Math.min(1, (q?.step ?? 0) / 50),
    q?.allowCancel ? 1 : 0,
    q?.active ? 1 : 0,
    Math.min(1, (q?.choices?.length || 0) / 20),
    Math.min(1, (q?.targets?.length || 0) / 10),
    Math.min(1, (q?.sources?.length || 0) / 10),
    Math.min(1, (q?.destinations?.length || 0) / 10),
    Math.min(1, (q?.cost?.length || 0) / 10),
    Math.min(1, (q?.energy?.length || 0) / 10),
    Math.min(1, (view.log?.length || 0) / 100),
  ];
  // The NUM above has 37 entries by construction; keep this assertion close to
  // the feature layout so a future edit cannot silently shift the layout.
  if (num.length !== NUM) throw Error(`observation numeric feature count ${num.length} != ${NUM}`);
  for (const v of num) add(v);

  // Per-slot features (16): exists, damage, hp, stack size, energy count,
  // conditions, stage/role flags, tool, power, attack capability & key energy types.
  const slotOps = (slots) => {
    for (let i = 0; i < 6; i++) {
      const s = slots[i];
      if (!s) { for (let k = 0; k < SLOT_FEATURES; k++) add(0); continue; }
      const card = library[s.key];
      const e = slotEnergyInfo(s);
      const attacks = card?.attacks || [];
      const maxDmg = Math.max(0, ...attacks.map(a => a.damage || 0));
      const canAfford = attacks.some(a => e.total >= (a.cost?.length || 0)) ? 1 : 0;
      const hasTool = (s.stack || []).some(c => library[c]?.kind === '道具') ? 1 : 0;
      add(1);
      add(Math.min(1, (s.damage || 0) / 300));
      add(Math.min(1, (s.hp || 0) / 300));
      add(Math.min(1, (s.stack?.length || 0) / 8));
      add(Math.min(1, e.total / 5));
      add(Math.min(1, (s.conditions?.length || 0) / 3));
      add(card?.basic ? 1 : 0);
      add(card?.stage === '1阶进化' ? 1 : 0);
      add(card?.stage === '2阶进化' ? 1 : 0);
      add(/ex$/i.test(s.key || '') ? 1 : 0);
      add(hasTool);
      add((s.powers?.length || 0) > 0 ? 1 : 0);
      add(canAfford);
      add(Math.min(1, maxDmg / 300));
      add(Math.min(1, e.fire / 3));
      add(Math.min(1, (e.psychic + e.dark) / 4));
    }
  };
  slotOps(meSlots);
  slotOps(otherSlots);

  // Public/visible logs: hashed bag of the last eight entries.
  const logs = (view.log || []).slice(-8);
  let h = 0x811c9dc5;
  for (const entry of logs) {
    const line = String(entry.line || '');
    let hh = 0x811c9dc5;
    for (let i = 0; i < line.length; i++) {
      hh ^= line.charCodeAt(i);
      hh = Math.imul(hh, 0x01000193);
    }
    h = (h ^ hh) >>> 0;
  }
  const bins = new Float32Array(LOG_BINS);
  for (const entry of logs) {
    const line = String(entry.line || '');
    let hh = 0x811c9dc5;
    for (let i = 0; i < line.length; i++) {
      hh ^= line.charCodeAt(i);
      hh = Math.imul(hh, 0x01000193);
    }
    bins[Math.abs(hh) % LOG_BINS] += 1;
  }
  for (let i = 0; i < LOG_BINS; i++) add(bins[i] / 8);

  // Both deck IDs are public. Encode them in two 9-slot blocks.
  const ids = Array.isArray(view.ids) ? view.ids : [];
  for (let seat = 0; seat < 2; seat++) {
    for (let id = 1; id <= 9; id++) add(ids[seat] === id ? 1 : 0);
  }
  if (o !== STATE_DIM) throw Error(`observation feature overflow ${o} != ${STATE_DIM}`);
  return x;
}

function targetIndex(key) {
  const m = PLAYER_TARGET.exec(String(key));
  if (!m) return -1;
  return (m[1] === 'o' ? 6 : 0) + Number(m[2]);
}
function fnv(input) {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return Math.abs(h) >>> 0;
}
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
function cardFromLabel(label) {
  if (typeof label !== 'string') return null;
  const m = / · (.+)$/.exec(label);
  if (!m) return null;
  const t = m[1].replace(/ · \d+$/, '');
  return CARD_INDEX.has(t) ? t : null;
}
function targetCardMap(q) {
  const out = new Map();
  for (const list of [q?.targets, q?.sources, q?.destinations]) {
    for (const c of list || []) {
      if (typeof c?.value === 'string') {
        const t = cardFromLabel(c.label);
        if (t) out.set(c.value, t);
      }
    }
  }
  // q.choices can also be target-keyed.
  for (const c of q?.choices || []) {
    if (typeof c?.value === 'string') {
      const t = c.key || cardFromLabel(c.label);
      if (t && CARD_INDEX.has(t)) out.set(c.value, t);
    }
  }
  return out;
}
function choiceByValue(q, value) {
  return (q?.choices || []).find(c => sameValue(c.value, value));
}

export function actionFeatures(view, cmd) {
  const f = new Map();
  const add = (i, v = 1) => { if (i >= 0 && i < ACTION_DIM) f.set(i, (f.get(i) || 0) + v); };
  const kind = actionKind(cmd, view);
  add(KIND_INDEX.get(kind) ?? 0);
  const kindBase = 0, promptBase = ACTION_KIND_COUNT, cardBase = promptBase + PROMPT_SLOTS;
  const targetCardBase = cardBase + CARD_DIM;
  const targetBase = targetCardBase + CARD_DIM;
  const targetStateBase = targetBase + TARGET_SLOTS;
  const numBase = targetStateBase + TARGET_STATE_NUM;
  const hashBase = numBase + ACTION_NUM;

  const q = view.question || null;
  const qi = Q_INDEX.get(q?.type) ?? 0;
  if (qi) add(promptBase + qi - 1);

  const addCard = (name) => { const i = CARD_INDEX.get(name); if (i !== undefined) add(cardBase + i); };
  const addTargetCard = (name) => { const i = CARD_INDEX.get(name); if (i !== undefined) add(targetCardBase + i); };
  const addCardFromLabel = (label) => { const t = cardFromLabel(label); if (t) addCard(t); };
  const addTarget = (key) => { const i = targetIndex(key); if (i >= 0) add(targetBase + i); };
  let targetSlotForStats = null;
  const markTargetSlot = (slot) => {
    if (!slot) return;
    if (slot.key) addTargetCard(slot.key);
    if (!targetSlotForStats) targetSlotForStats = slot;
  };

  const me = view.me;
  const other = view.other;
  const op = cmd[0];
  let numeric = [];
  if (op === 'play') {
    const slotIdx = cmd[2] ?? 0;
    addCard(me.hand?.[cmd[1]]);
    addTarget('m' + slotIdx);
    markTargetSlot(slotsOf(me)[slotIdx]);
    numeric = [cmd[1] / 20, slotIdx / 5];
  } else if (op === 'attack') {
    const active = slotsOf(me)[0];
    const oppActive = slotsOf(other)[0];
    addCard(titleOf(active));
    addTarget('o0');
    markTargetSlot(oppActive);
    const atk = (library[active?.key]?.attacks || []).find(a => a.name === cmd[1]);
    numeric = [0, 1, (atk?.damage || 0) / 300, (atk?.cost?.length || 0) / 4];
  } else if (op === 'power') {
    const slotIdx = cmd[2] ?? 0;
    const slotObj = slotsOf(me)[slotIdx];
    addCard(titleOf(slotObj));
    addTarget('m' + slotIdx);
    markTargetSlot(slotObj);
    numeric = [slotIdx / 5, 1];
  } else if (op === 'retreat') {
    addCard(titleOf(slotsOf(me)[0]));
    addTarget('m' + cmd[1]);
    markTargetSlot(slotsOf(me)[cmd[1]]);
    numeric = [cmd[1] / 5];
  } else if (op === 'pass' || op === 'stadium') {
    numeric = [0];
  } else if (op === 'answer') {
    const raw = cmd[1];
    const map = targetCardMap(q);
    const addRaw = (value, depth = 0) => {
      if (depth > 3) return;
      if (typeof value === 'number') {
        const c = choiceByValue(q, value);
        if (c?.key) addCard(c.key);
        else addCardFromLabel(c?.label);
        numeric.push(value / 20);
      } else if (typeof value === 'string') {
        addTarget(value);
        if (map.has(value)) addCard(map.get(value));
        markTargetSlot(slotByTargetKey(view, value));
      } else if (Array.isArray(value)) {
        for (const v of value) addRaw(v, depth + 1);
      } else if (value && typeof value === 'object') {
        const c = choiceByValue(q, value);
        if (c?.key) addCard(c.key);
        for (const k of ['target', 'from', 'to']) {
          if (typeof value[k] === 'string') {
            addTarget(value[k]);
            markTargetSlot(slotByTargetKey(view, value[k]));
          }
        }
        for (const k of ['from', 'to']) {
          const v = value[k];
          if (typeof v === 'string' && map.has(v)) addCard(map.get(v));
        }
        if (typeof value.damage === 'number') numeric.push(value.damage / 300);
        if (typeof value.index === 'number') numeric.push(value.index / 20);
      }
    };
    addRaw(raw);
    if (q && Array.isArray(q.targets)) for (const c of q.targets) if (typeof c.value === 'string' && Array.isArray(raw) && raw.includes(c.value)) addCardFromLabel(c.label);
  }
  const tStats = slotStats(targetSlotForStats);
  for (let i = 0; i < TARGET_STATE_NUM; i++) if (tStats[i]) add(targetStateBase + i, tStats[i]);
  for (let i = 0; i < ACTION_NUM; i++) add(numBase + i, numeric[i] ?? 0);
  // Visible, state-free action key hash. This only distinguishes action
  // positions/labels; it never hashes hidden card identities.
  const key = `${q?.type || 'turn'}|${kind}|${JSON.stringify(cmd)}`;
  const h = fnv(key);
  add(hashBase + h % ACTION_HASH);
  return { indices: [...f.keys()], values: [...f.values()] };
}

export function actionFeatureDense(view, cmd) {
  const sparse = actionFeatures(view, cmd);
  const x = new Float32Array(ACTION_DIM);
  for (let i = 0; i < sparse.indices.length; i++) x[sparse.indices[i]] = sparse.values[i];
  return x;
}

export { CARD_INDEX, Q_TYPES, PHASES };
