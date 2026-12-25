#!/usr/bin/env bun
// Connect a trained PolicyModel checkpoint to practice seat 2 ("Codex").
//
// Strictly uses only seat 2's HTTP API (/api/state, /api/action) and the seat
// token stored in practice/.local-<port>/seat. Never reads table saves, the
// player seat, or internal Match state. Never concedes, rewinds, or resets.
//
// Usage:
//   bun practice/train/seat-bot.mjs
//   bun practice/train/seat-bot.mjs --model dragapult09-c:60 --port 12022

import fs from 'node:fs';
import path from 'node:path';
import { library } from '../library.ts';
import { seededRandom } from '../rng.mjs';
import { PolicyModel } from './model.mjs';
import { scriptedPolicy, tacticalPolicy } from './play.mjs';
import { actionKind, promptCandidates } from './actions.mjs';
import { observationFeatures, actionFeatures } from './features.mjs';
import { searchChoose } from './search.mjs';
import { runPaths, checkpointPath } from './trainer.mjs';
import { readJSON } from './io.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function resolveModel(spec, root) {
  if (spec === 'tactical') {
    return {
      model: {
        choose(_x, _features, _rng, { view, cmds }) {
          const actions = cmds.map((cmd) => ({ cmd, kind: actionKind(cmd, view) }));
          const cmd = tacticalPolicy({ view, actions }, actions);
          const key = JSON.stringify(cmd);
          const idx = cmds.findIndex((c) => JSON.stringify(c) === key);
          return { index: idx >= 0 ? idx : 0 };
        },
      },
      label: 'tactical (进阶战术脚本 · 马长)',
      deckHint: 9,
    };
  }
  if (spec === 'scripted') {
    return {
      model: {
        choose(_x, _features, _rng, { view, cmds }) {
          const actions = cmds.map((cmd) => ({ cmd, kind: actionKind(cmd, view) }));
          const cmd = scriptedPolicy({ view, actions }, actions);
          const key = JSON.stringify(cmd);
          const idx = cmds.findIndex((c) => JSON.stringify(c) === key);
          return { index: idx >= 0 ? idx : 0 };
        },
      },
      label: 'scripted (规则脚本基线)',
      deckHint: null,
    };
  }
  if (fs.existsSync(spec)) {
    const data = readJSON(spec);
    return { model: PolicyModel.fromJSON(data), label: path.basename(spec), deckHint: null };
  }
  const [runId, iterRaw] = String(spec).split(':');
  if (!runId || !/^[A-Za-z0-9_-]+$/.test(runId)) {
    throw Error(`非法模型参数: ${spec}`);
  }
  const paths = runPaths(root, runId);
  const manifest = readJSON(paths.manifest);
  if (!manifest) throw Error(`找不到训练 run: ${runId}`);
  const cps = [...(manifest.checkpoints || [])]
    .filter((c) => fs.existsSync(checkpointPath(root, runId, c)))
    .sort((a, b) => a.iteration - b.iteration);
  if (!cps.length) throw Error(`run ${runId} 没有可用 checkpoint`);
  const wanted = iterRaw === undefined ? null : Number(iterRaw);
  const cp = wanted === null ? cps[cps.length - 1] : cps.find((c) => c.iteration === wanted);
  if (!cp) throw Error(`run ${runId} 没有 iter-${String(wanted).padStart(3, '0')}`);
  const model = PolicyModel.fromJSON(readJSON(checkpointPath(root, runId, cp)));
  return {
    model,
    label: `${runId}:${cp.iteration} (${manifest.label || runId})`,
    deckHint: manifest.learnerDeck ?? null,
  };
}

function dedupe(cmds) {
  const seen = new Set();
  const out = [];
  for (const cmd of cmds) {
    const k = JSON.stringify(cmd);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(cmd);
  }
  return out;
}

function maxEnergyUnits(slot) {
  const card = library[slot?.key];
  const isStage2 = card?.stage === '2阶进化';
  const isBasic = !!card?.basic;
  let total = 0;
  let hasWild = false;
  const counts = {};
  for (const name of slot?.stack || []) {
    const c = library[name];
    if (!c?.energy) continue;
    if (name === '新冲天能量') {
      total += isStage2 ? 2 : 1;
      if (isStage2) hasWild = true;
    } else if (name === '逆转能量') {
      total += !isBasic ? 3 : 1;
      if (!isBasic) hasWild = true;
    } else if (name === '夜光能量') {
      total += 1;
      hasWild = true;
    } else {
      total += 1;
      const t = c.energy[0];
      if (t) counts[t] = (counts[t] || 0) + 1;
    }
  }
  return { total, hasWild, counts };
}

function mayPayCost(slot, cost) {
  if (!Array.isArray(cost) || cost.length === 0) return true;
  const { total, hasWild, counts } = maxEnergyUnits(slot);
  if (total < cost.length) return false;
  if (hasWild) return true;
  const need = {};
  for (const t of cost) {
    if (t === 'COLORLESS') continue;
    need[t] = (need[t] || 0) + 1;
  }
  for (const [t, n] of Object.entries(need)) {
    if ((counts[t] || 0) < n) return false;
  }
  return true;
}

function hasTool(slot) {
  return (slot?.stack || []).some((c) => library[c]?.kind === '道具');
}

// Build turn action candidates strictly from seat 2's player view.
// Commands that the engine rejects at dispatch time (e.g. evolution played
// this turn or ability preconditions) are masked out per state revision.
function turnCandidatesFromView(view, turnState = {}) {
  const out = [['pass']];
  const me = view.me;
  const hand = me.hand || [];
  const active = me.slots[0];
  const playable = new Set(view.playable || []);

  for (const i of playable) {
    const name = hand[i];
    const card = library[name];
    if (!card) continue;
    let targets;
    if (card.kind === '精灵' && card.basic) {
      targets = me.slots[0]
        ? me.slots.map((s, slot) => (slot > 0 && !s ? slot : -1)).filter((slot) => slot >= 0)
        : [0];
    } else if (card.kind === '精灵') {
      targets = me.slots
        .map((s, slot) => {
          if (!s) return -1;
          const base = library[s.key];
          return base && base.name === card.from ? slot : -1;
        })
        .filter((slot) => slot >= 0);
    } else if (card.kind === '道具') {
      targets = me.slots
        .map((s, slot) => (s && !hasTool(s) ? slot : -1))
        .filter((slot) => slot >= 0);
    } else if (card.kind === '能量') {
      targets = me.slots.map((s, slot) => (s ? slot : -1)).filter((slot) => slot >= 0);
    } else {
      targets = [0];
    }
    for (const slot of targets) out.push(['play', i, slot]);
  }

  if (active) {
    const blocked = (active.conditions || []).some((c) => c === 'PARALYZED' || c === 'ASLEEP');
    if (!blocked) {
      if (view.turn > 1) {
        const ownAttacks = library[active.key]?.attacks || [];
        const toolAttacks = (active.stack || []).flatMap((c) => library[c]?.kind === '道具' ? (library[c]?.attacks || []) : []);
        const allMeta = [...ownAttacks, ...toolAttacks];
        for (const a of active.attacks || []) {
          if (!a?.name) continue;
          const meta = allMeta.find((x) => x.name === a.name);
          const cost = a.cost || meta?.cost;
          if (!mayPayCost(active, cost)) continue;
          out.push(['attack', a.name]);
        }
      }
      if (turnState.retreatedTurn !== view.turn) {
        const activeCard = library[active.key];
        const hasLatias = me.slots.some((s) => s?.key === '拉帝亚斯ex');
        const baseRetreat = hasLatias && activeCard?.basic ? 0 : Math.max(0, activeCard?.retreat || 0);
        const retreatCost = (active.stack || []).includes('气球') ? Math.max(0, baseRetreat - 2) : baseRetreat;
        const { total } = maxEnergyUnits(active);
        if (total >= retreatCost) {
          for (let i = 1; i < me.slots.length; i++) {
            if (me.slots[i]) out.push(['retreat', i]);
          }
        }
      }
    }
    for (const p of active.powers || []) {
      if (p?.name) out.push(['power', p.name, 0]);
    }
  }

  me.slots.forEach((slot, i) => {
    if (!slot || i === 0) return;
    for (const p of slot.powers || []) {
      if (p?.name) out.push(['power', p.name, i]);
    }
  });

  if ((me.stadium?.length || 0) > 0 || (view.other?.stadium?.length || 0) > 0) {
    if (turnState.stadiumUsedTurn !== view.turn) out.push(['stadium']);
  }

  return dedupe(out);
}

export function candidatesFromView(view, turnState = {}) {
  if (view.question) {
    return dedupe(promptCandidates(view).map((raw) => ['answer', raw]));
  }
  if (view.myTurn) {
    return turnCandidatesFromView(view, turnState);
  }
  return [];
}

function waitForToken(tokenFile) {
  if (!fs.existsSync(tokenFile)) {
    throw Error(`找不到对手席令牌: ${tokenFile}（请先启动 practice/server.mjs）`);
  }
  return fs.readFileSync(tokenFile, 'utf8').trim();
}

async function main() {
  const port = Number(arg('port', process.env.PRACTICE_PORT || 12022));
  const root = path.resolve(arg('root', 'training'));
  const modelSpec = arg('model', 'dragapult09-c:60');
  const delayMs = Math.max(0, Number(arg('delay', 350)));
  const pollMs = Math.max(200, Number(arg('poll', 500)));
  const sample = hasFlag('sample');
  const useSearch = hasFlag('search');
  const searchWorlds = Math.max(1, Number(arg('worlds', 3)));
  const searchTopK = Math.max(2, Number(arg('topk', 5)));
  const temperature = Number(arg('temperature', 1));
  const once = hasFlag('once');
  const seed = arg('seed', `seat-bot:${Date.now()}`);
  const rng = seededRandom(seed);

  const { model, label, deckHint } = resolveModel(modelSpec, root);
  const base = `http://127.0.0.1:${port}/api/`;
  const tokenFile = path.resolve(import.meta.dir, `../.local-${port}/seat`);

  const request = async (endpoint, body = null) => {
    const token = waitForToken(tokenFile);
    const res = await fetch(base + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok) {
      const err = new Error(payload?.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return payload;
  };

  console.log(
    `[seat-bot] 已加载模型: ${label} | 端口: ${port} | 模式: ${useSearch ? `IS-MCTS(worlds=${searchWorlds},topK=${searchTopK})` : sample ? `sample(T=${temperature})` : 'argmax'} | 延迟: ${delayMs}ms`,
  );
  console.log(`[seat-bot] 等待玩家在 http://127.0.0.1:${port}/ 开局...`);

  let lastRev = null;
  let lastGameSig = null;
  let announcedWinner = null;
  let rejected = new Set();
  let turnState = { retreatedTurn: -1, stadiumUsedTurn: -1 };
  let actionsTaken = 0;

  while (true) {
    let state;
    try {
      state = await request('state');
    } catch (e) {
      console.error(`[seat-bot] 读取状态失败: ${e.message}`);
      await Bun.sleep(1000);
      continue;
    }

    if (state.rev !== lastRev) {
      lastRev = state.rev;
      rejected = new Set();
    }

    const v = state.game;
    if (!v) {
      if (lastGameSig !== null) {
        console.log('[seat-bot] 当前对局已清空，等待下一局...');
        lastGameSig = null;
        announcedWinner = null;
        turnState = { retreatedTurn: -1, stadiumUsedTurn: -1 };
        actionsTaken = 0;
      }
      await Bun.sleep(pollMs);
      continue;
    }

    const gameSig = JSON.stringify(v.ids || []);
    if (gameSig !== lastGameSig) {
      lastGameSig = gameSig;
      announcedWinner = null;
      turnState = { retreatedTurn: -1 };
      actionsTaken = 0;
      console.log(`[seat-bot] 对局开始: 玩家卡组 #${v.ids?.[0]} vs 对手(模型)卡组 #${v.ids?.[1]}`);
      if (deckHint && v.ids?.[1] !== deckHint) {
        console.warn(
          `[seat-bot] 注意: 该模型训练时使用卡组 #${deckHint}，当前对手席为卡组 #${v.ids?.[1]}，决策可能明显失真。`,
        );
      }
    }

    if (v.winner) {
      if (announcedWinner !== state.rev) {
        announcedWinner = state.rev;
        console.log(`[seat-bot] 对局结束: 胜者=${v.winner} | 回合=${v.turn} | 模型行动=${actionsTaken}步`);
        if (once) return;
      }
      await Bun.sleep(pollMs);
      continue;
    }

    if (!v.question && !v.myTurn) {
      await Bun.sleep(pollMs);
      continue;
    }

    const allCmds = candidatesFromView(v, turnState).filter((cmd) => !rejected.has(JSON.stringify(cmd)));
    if (!allCmds.length) {
      console.error(`[seat-bot] 回合 ${v.turn}: 没有剩余可用候选动作 (${v.question?.type || 'turn'})`);
      await Bun.sleep(1000);
      continue;
    }

    let pick;
    if (useSearch && model instanceof PolicyModel) {
      pick = searchChoose(v, allCmds, model, rng, { worlds: searchWorlds, topK: searchTopK });
    } else {
      const x = observationFeatures(v);
      const features = allCmds.map((cmd) => actionFeatures(v, cmd));
      pick = model.choose(x, features, rng, { sample, temperature, view: v, cmds: allCmds });
    }
    const cmd = allCmds[pick.index];
    const kind = actionKind(cmd, v);
    const cmdKey = JSON.stringify(cmd);

    try {
      const next = await request('action', { rev: state.rev, cmd });
      if (cmd[0] === 'retreat') turnState.retreatedTurn = v.turn;
      if (cmd[0] === 'stadium') turnState.stadiumUsedTurn = v.turn;
      actionsTaken++;
      lastRev = next.rev;
      rejected = new Set();
      console.log(
        `[seat-bot] T${v.turn} #${actionsTaken} ${v.question ? `question:${v.question.type}` : 'turn'} -> ${kind}`,
      );
      if (delayMs > 0) await Bun.sleep(delayMs);
    } catch (e) {
      if (e.status === 409) {
        // State moved concurrently; re-fetch on next iteration.
        rejected = new Set();
        lastRev = null;
        continue;
      }
      if (e.status === 400) {
        if (/RETREAT_ALREADY_USED/.test(e.message || '')) turnState.retreatedTurn = v.turn;
        if (/STADIUM_ALREADY_USED|CANNOT_USE_STADIUM/.test(e.message || '')) turnState.stadiumUsedTurn = v.turn;
        rejected.add(cmdKey);
        continue;
      }
      console.error(`[seat-bot] 提交动作出错: ${e.message}`);
      await Bun.sleep(800);
    }
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[seat-bot] ${e?.stack || e}`);
    process.exit(1);
  });
}
