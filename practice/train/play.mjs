// Play/evaluate a game between two independently loaded policies. Used for
// exhibition games and for fixed-seed evaluation. It records the same full
// command+roll tape as training, so every result can be replayed.

import { TrainingEnv } from './env.mjs';
import { PolicyModel } from './model.mjs';
import { seededRandom } from '../rng.mjs';

function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
function safe(s) { return String(s).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40); }

export function loadModelFile(file) {
  return PolicyModel.fromJSON(JSON.parse(require('node:fs').readFileSync(file, 'utf8')));
}
export function loadModelFromJSON(data) { return PolicyModel.fromJSON(data); }

// modelA plays seat 1 ("玩家") and modelB plays seat 2 ("Codex").
export function playGame({
  modelA, modelB, seed, deckIds = [1, 1], maxSteps = 400,
  sample = true, temperature = 1, timeline = true, meta = {},
  gameId = null, modelAInfo = null, modelBInfo = null,
}) {
  const env = new TrainingEnv({
    seed, deckIds, maxSteps,
    meta: {
      ...meta, matchType: 'exhibition',
      modelA: modelAInfo || { label: modelA?.label || 'A' },
      modelB: modelBInfo || { label: modelB?.label || 'B' },
    },
    history: false,
  });
  const rng = seededRandom(`sample:${seed}`);
  const steps = [];
  while (true) {
    const obs = env.observe();
    if (obs.done) break;
    const model = obs.seat === 1 ? modelA : modelB;
    // Retry with a mask if the engine rejects a nominally legal action at
    // execution time; the rejected attempt never enters the replay history.
    const actions = obs.actions.slice();
    const features = obs.features.slice();
    let pick, action, result;
    while (true) {
      pick = model.choose(obs.x, features, rng, { sample, temperature, obs, actions });
      action = actions[pick.index];
      result = env.step(action.cmd);
      if (!result.rejected) break;
      actions.splice(pick.index, 1);
      features.splice(pick.index, 1);
      if (!actions.length) throw Error(`所有候选动作均被引擎拒绝: ${obs.view.question?.type || 'turn'} ${result.error}`);
    }
    if (timeline) {
      steps.push({
        step: env.steps - 1,
        seat: obs.seat,
        input: obs.view,
        action: action.cmd,
        actionLabel: action.label,
        turn: obs.view.turn,
        views: env.views(),
      });
    }
  }
  const record = env.record();
  if (timeline) {
    const finalViews = env.views();
    steps.push({
      step: env.steps,
      seat: null,
      action: null,
      actionLabel: '对局结束',
      turn: record.turns,
      views: finalViews,
      final: true,
    });
  }
  const gid = gameId || `ex__${safe(modelAInfo?.runId || 'A')}__${safe(modelBInfo?.runId || 'B')}__${fnv(String(seed))}`;
  record.gameId = gid;
  record.matchType = 'exhibition';
  record.modelA = modelAInfo || { label: modelA?.label || 'A' };
  record.modelB = modelBInfo || { label: modelB?.label || 'B' };
  record.meta = { ...record.meta, gameId: gid, modelA: record.modelA, modelB: record.modelB };
  return { gameId: gid, record, timeline: steps };
}

export function evaluateHeadToHead({ modelA, modelB, seeds, deckIds = [1, 1], maxSteps = 400, sample = false, meta = {} }) {
  const games = [];
  let aWins = 0, bWins = 0, draws = 0, truncated = 0;
  for (const seed of seeds) {
    const g = playGame({ modelA, modelB, seed, deckIds, maxSteps, sample, timeline: false, meta });
    games.push({
      seed, winnerSeat: g.record.winnerSeat, winnerName: g.record.winnerName,
      truncated: g.record.truncated, steps: g.record.steps, turns: g.record.turns,
    });
    if (g.record.winnerSeat === 1) aWins++;
    else if (g.record.winnerSeat === 2) bWins++;
    else if (!g.record.truncated) draws++;
    if (g.record.truncated) truncated++;
  }
  const n = games.length;
  const ci = (k) => wilson(k, n);
  return {
    games: n, seat1Wins: aWins, seat2Wins: bWins, draws, truncated,
    seat1WinRate: n ? aWins / n : 0, seat2WinRate: n ? bWins / n : 0,
    seat1CI95: ci(aWins), seat2CI95: ci(bWins), results: games,
  };
}

// Wilson score interval for a binomial proportion (95% by default).
export function wilson(k, n, z = 1.959963984540054) {
  if (!n) return [0, 0];
  const p = k / n, den = 1 + z * z / n;
  const center = (p + z * z / (2 * n)) / den;
  const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

// Simple transparent baseline for evaluation: use the most damaging legal
// attack; otherwise play a legal card (energy first, then supporter/item/
// Pokemon); otherwise retreat if available; else pass. Prompt answers use the
// first legal action. This is a rule script, not a trained model.
export function scriptedPolicy(obs, actions = obs.actions) {
  const acts = actions;
  const attack = acts.filter(a => a.kind === 'attack');
  if (attack.length) {
    const active = obs.view.me.slots[0];
    const byName = new Map((active?.attacks || []).map(a => [a.name, a.damage || 0]));
    return attack.sort((a, b) => (byName.get(b.cmd[1]) || 0) - (byName.get(a.cmd[1]) || 0))[0].cmd;
  }
  if (obs.view.question) return acts[0].cmd;
  const kindOrder = ['play', 'power', 'retreat', 'pass'];
  const byKind = acts.filter(a => kindOrder.includes(a.kind));
  if (!byKind.length) return acts[0].cmd;
  // Prefer energy play, then other plays; avoid using Cursed Blast/Adrena-Brain
  // blindly? A simple first-legal baseline is intentionally weak and honest.
  const priority = (a) => {
    if (a.kind === 'play') {
      const card = obs.view.me.hand[a.cmd[1]];
      if (/能量/.test(card)) return 0;
      return 1;
    }
    if (a.kind === 'power') return 3;
    if (a.kind === 'retreat') return 4;
    return 5;
  };
  return byKind.sort((a, b) => priority(a) - priority(b))[0].cmd;
}

// Tactical rule-based sparring opponent (especially tuned for 09 Machamp):
// evolves Grimmsnarl/Froslass, plays search/draw/stadium, attaches Dark energy
// to Grimmsnarl line or Munkidori (never Budew/Shaymin if better targets exist),
// uses Munkidori Adrena-Brain when available, and attacks with highest damage.
export function tacticalPolicy(obs, actions = obs.actions) {
  const acts = actions;
  const view = obs.view;
  if (view.question) {
    const q = view.question;
    // Prefer choosing Marnie's Grimmsnarl line / Froslass / Munkidori on search prompts.
    if (q.type === 'Choose cards' && Array.isArray(q.choices) && q.choices.length) {
      const scoreCard = (key) => {
        if (!key) return 0;
        if (/长毛巨魔/.test(key)) return 10;
        if (/雪妖女/.test(key)) return 9;
        if (/诈唬魔|捣蛋小妖/.test(key)) return 8;
        if (/愿增猿/.test(key)) return 7;
        if (/雪童子/.test(key)) return 6;
        if (/秘密箱|派帕|莉莉艾|奇树|老大/.test(key)) return 5;
        if (/尖钉镇道馆|基本恶能量/.test(key)) return 4;
        return 1;
      };
      const byVal = new Map(q.choices.map((c) => [c.value, c.key || c.label || '']));
      let best = acts[0], bestScore = -1e9;
      for (const a of acts) {
        const raw = a.cmd[1];
        if (!Array.isArray(raw)) continue;
        const sc = raw.reduce((s, v) => s + scoreCard(byVal.get(v)), 0);
        if (sc > bestScore) { bestScore = sc; best = a; }
      }
      return best.cmd;
    }
    return acts[0].cmd;
  }

  const me = view.me;
  const hand = me.hand || [];
  const slots = me.slots || [];

  const scoreAction = (a) => {
    const cmd = a.cmd;
    if (a.kind === 'play') {
      const card = hand[cmd[1]] || '';
      const targetSlot = slots[cmd[2]];
      const targetKey = targetSlot?.key || '';
      if (/尖钉镇道馆|深钵镇/.test(card)) return 90;
      if (/秘密箱|友好宝芬|宝可平板|高级球|神奇糖果|夜间担架|厉害钓竿|宝可装置/.test(card)) return 88;
      if (/长毛巨魔|雪妖女|诈唬魔/.test(card)) return 86;
      if (/派帕|莉莉艾的决心|奇树/.test(card)) return 82;
      if (/气球|勇气护符|招式学习器进化/.test(card)) {
        if (/长毛巨魔|愿增猿|诈唬魔/.test(targetKey)) return 80;
        return 60;
      }
      if (/基本恶能量/.test(card)) {
        const energyCount = (targetSlot?.stack || []).filter((c) => /能量/.test(c)).length;
        if (/长毛巨魔|诈唬魔|捣蛋小妖/.test(targetKey) && energyCount < 2) return 78;
        if (/愿增猿/.test(targetKey) && energyCount < 1) return 76;
        if (/含羞苞|谢米/.test(targetKey)) return 25;
        return 50;
      }
      if (/捣蛋小妖|雪童子|愿增猿/.test(card)) return 75;
      if (/老大的指令|反击捕捉器/.test(card)) return 45;
      return 55;
    }
    if (a.kind === 'stadium') return 89;
    if (a.kind === 'power') {
      if (/亢奋脑力|Adrena-Brain/i.test(cmd[1])) return 84;
      if (/强力吹风机|Hyper Blower/i.test(cmd[1])) return -10;
      return 70;
    }
    if (a.kind === 'attack') {
      const active = slots[0];
      const byName = new Map((active?.attacks || []).map((x) => [x.name, x.damage || 0]));
      return 65 + (byName.get(cmd[1]) || 0) / 100;
    }
    if (a.kind === 'retreat') {
      const activeKey = slots[0]?.key || '';
      const benchKey = slots[cmd[1]]?.key || '';
      const benchEnergy = (slots[cmd[1]]?.stack || []).filter((c) => /能量/.test(c)).length;
      if (/长毛巨魔/.test(benchKey) && benchEnergy >= 2 && !/长毛巨魔/.test(activeKey)) return 72;
      return 10;
    }
    return 0; // pass
  };

  let best = acts[0], bestScore = -1e9;
  for (const a of acts) {
    const sc = scoreAction(a);
    if (sc > bestScore) { bestScore = sc; best = a; }
  }
  return best.cmd;
}

export function randomPolicy(obs, rng) {
  return obs.actions[Math.floor(rng() * obs.actions.length)].cmd;
}
