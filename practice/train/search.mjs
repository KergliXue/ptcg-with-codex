// Strictly information-set compliant shallow lookahead (IS-MCTS / determinized
// rollout search) for live seat-bot play.
//
// Inputs: ONLY seat 2's player view (from /api/state), the PolicyModel, and
// legal candidate commands. Never reads table saves, seat 1, or live Match.
//
// How it works:
//   1. Filters candidate actions down to the top-K by PolicyModel prior.
//   2. Builds W determinized Match worlds from `view` alone: exact visible
//      cards (own hand, both boards, both discards, stadiums) are placed in
//      their exact slots; all remaining unseen cards from each preset list are
//      shuffled and dealt into decks, prizes, and opponent's hand count.
//   3. For each candidate action, executes it in each determinized world and
//      rolls forward `depth` steps (through our rest-of-turn + opponent's
//      response turn) using PolicyModel for our side and tacticalPolicy for
//      the opponent.
//   4. Evaluates the resulting leaf state using a blend of PolicyModel's value
//      head + terminal outcome + prize/board advantage, then picks the
//      candidate with the highest average score across worlds.

import * as G from '../core.ts';
import { Match } from '../match.mjs';
import { deck, title } from '../library.ts';
import { seededRandom } from '../rng.mjs';
import { observationFeatures, actionFeatures } from './features.mjs';
import { legalActions } from './actions.mjs';
import { tacticalPolicy } from './play.mjs';

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Reconstruct a determinized Match state strictly from seat 2's `view`.
// Seat 2 in the reconstructed Match corresponds to `view.me`; seat 1 to `view.other`.
export function determinizeFromView(view, seed) {
  const rng = seededRandom(`det:${seed}`);
  const ids = Array.isArray(view.ids) && view.ids.length === 2 ? view.ids : [9, 1];
  const m = new Match(ids, false, [], undefined, `det:${seed}`);
  const s = m.s;

  // Clear any pending setup prompts and put the engine cleanly in PLAYER_TURN.
  s.prompts = [];
  s.phase = G.GamePhase.PLAYER_TURN;
  s.turn = Math.max(2, view.turn || 2);
  // In Match, seat 1 is players[0] ("玩家") and seat 2 is players[1] ("Codex").
  s.activePlayer = 1; // seat 2's turn

  const pMe = s.players.find((p) => p.id === 2);
  const pOther = s.players.find((p) => p.id === 1);

  const rebuildSide = (player, sideView, deckId, isOwn) => {
    // Collect all 60 fresh card instances from this player's existing zones.
    const pool = [];
    const takeAll = (list) => {
      if (!list?.cards) return;
      while (list.cards.length) pool.push(list.cards.pop());
    };
    takeAll(player.deck);
    takeAll(player.hand);
    takeAll(player.discard);
    takeAll(player.stadium);
    takeAll(player.supporter);
    takeAll(player.active);
    player.active.tools = [];
    player.active.damage = 0;
    player.active.specialConditions = [];
    player.active.boardEffect = [];
    for (const b of player.bench) {
      takeAll(b);
      b.tools = [];
      b.damage = 0;
      b.specialConditions = [];
      b.boardEffect = [];
    }
    for (const pr of player.prizes) takeAll(pr);

    // Helper: pop a matching card by Chinese title() from the pool.
    const popCard = (key) => {
      const idx = pool.findIndex((c) => title(c) === key);
      if (idx >= 0) return pool.splice(idx, 1)[0];
      return null;
    };

    // Place exact visible discard, stadium, supporter, and own hand.
    for (const k of sideView.discard || []) {
      const c = popCard(k);
      if (c) player.discard.cards.push(c);
    }
    for (const k of sideView.stadium || []) {
      const c = popCard(k);
      if (c) player.stadium.cards.push(c);
    }
    for (const k of sideView.played || []) {
      const c = popCard(k);
      if (c) player.supporter.cards.push(c);
    }
    if (isOwn && Array.isArray(sideView.hand)) {
      for (const k of sideView.hand) {
        const c = popCard(k);
        if (c) player.hand.cards.push(c);
      }
    }

    // Place exact visible board slots (active + bench).
    const slotViews = sideView.slots || [];
    for (let i = 0; i < slotViews.length; i++) {
      const sv = slotViews[i];
      const slot = i === 0 ? player.active : player.bench[i - 1];
      if (!sv || !slot) continue;
      for (const k of sv.stack || []) {
        const c = popCard(k);
        if (!c) continue;
        slot.cards.push(c);
        if (c.trainerType === G.TrainerType.TOOL) slot.tools.push(c);
      }
      slot.damage = sv.damage || 0;
      slot.pokemonPlayedTurn = Math.max(0, s.turn - 1);
      slot.specialConditions = (sv.conditions || [])
        .map((name) => G.SpecialCondition[name])
        .filter((v) => v !== undefined);
    }

    // Shuffle all remaining unseen cards and deal into prizes, opponent hand, and deck.
    shuffleInPlace(pool, rng);
    const prizeCount = Math.max(0, Math.min(6, sideView.prizes ?? 6));
    for (let i = 0; i < player.prizes.length; i++) {
      if (i < prizeCount && pool.length) {
        player.prizes[i].cards.push(pool.pop());
        player.prizes[i].isSecret = true;
      }
    }
    if (!isOwn) {
      const handCount = typeof sideView.hand === 'number' ? sideView.hand : 0;
      for (let i = 0; i < handCount && pool.length; i++) {
        player.hand.cards.push(pool.pop());
      }
    }
    while (pool.length) player.deck.cards.push(pool.pop());
  };

  rebuildSide(pMe, view.me, ids[1], true);
  rebuildSide(pOther, view.other, ids[0], false);
  return m;
}

function evaluateLeaf(match, seat, model) {
  const v = match.view(seat);
  if (v.winner) {
    return v.winner === v.me.name ? 2.0 : -2.0;
  }
  const x = observationFeatures(v);
  const { h2 } = model.encodeState(x);
  const netVal = Math.max(-1.2, Math.min(1.2, model.valueOf(h2)));
  // Combine learned value head with clean, non-cheating board/prize score.
  const prizeDiff = ((v.other.prizes ?? 6) - (v.me.prizes ?? 6)) * 0.25;
  const boardScore = (side) => {
    let sc = 0;
    for (const sl of side.slots || []) {
      if (!sl) continue;
      const hpLeft = Math.max(0, (sl.hp || 0) - (sl.damage || 0));
      sc += hpLeft / 1000;
      if (/多龙巴鲁托ex|长毛巨魔ex/.test(sl.key)) sc += 0.12;
      else if (/多龙奇|雪妖女|诈唬魔/.test(sl.key)) sc += 0.06;
    }
    return sc;
  };
  return netVal * 0.6 + prizeDiff + (boardScore(v.me) - boardScore(v.other)) * 0.5;
}

function rolloutFromMatch(match, seat, model, maxRollSteps, rng) {
  const startTurn = match.s.turn;
  for (let st = 0; st < maxRollSteps; st++) {
    const vMe = match.view(seat);
    if (vMe.winner) break;
    // Stop after our turn + opponent's full reply turn (2 turns lookahead).
    if (match.s.turn >= startTurn + 2 && vMe.myTurn && !vMe.question) break;
    const unresolved = match.s.prompts.filter((p) => p.result === undefined);
    const actor = unresolved.length ? unresolved[0].playerId : match.s.players[match.s.activePlayer].id;
    let actions;
    try {
      actions = legalActions(match, actor);
    } catch {
      break;
    }
    if (!actions.length) break;
    const view = match.view(actor);
    let chosenCmd = null;
    if (actor === seat) {
      const x = observationFeatures(view);
      const feats = actions.map((a) => actionFeatures(view, a.cmd));
      const pick = model.choose(x, feats, rng, { sample: false });
      chosenCmd = actions[pick.index].cmd;
    } else {
      chosenCmd = tacticalPolicy({ view, actions }, actions);
    }
    try {
      match.act(actor, chosenCmd);
    } catch {
      // Fallback to first legal action (usually pass) if a roll step fails.
      try { match.act(actor, actions[0].cmd); } catch { break; }
    }
  }
  return evaluateLeaf(match, seat, model);
}

// Choose an action for seat 2 using determinized IS-MCTS lookahead.
// Only runs on turn decisions with >1 candidates; prompts use fast policy argmax.
export function searchChoose(view, cmds, model, rng, {
  worlds = 3,
  topK = 5,
  rolloutSteps = 18,
  priorWeight = 0.25,
} = {}) {
  const x = observationFeatures(view);
  const features = cmds.map((cmd) => actionFeatures(view, cmd));
  const base = model.choose(x, features, rng, { sample: false });

  // Prompts or single-choice states: fast policy argmax.
  if (view.question || cmds.length <= 1 || !view.myTurn) {
    return { index: base.index, searched: false };
  }

  // Rank candidates by policy probability and take top-K (always include 'attack' if present).
  const ranked = cmds.map((cmd, index) => ({ cmd, index, prob: base.probs[index] }))
    .sort((a, b) => b.prob - a.prob);
  const shortlist = ranked.slice(0, Math.min(topK, ranked.length));
  for (const r of ranked) {
    if (r.cmd[0] === 'attack' && !shortlist.some((s) => s.index === r.index)) {
      shortlist.push(r);
    }
  }

  let bestIdx = base.index;
  let bestScore = -Infinity;

  for (const cand of shortlist) {
    let sum = 0;
    let validWorlds = 0;
    for (let w = 0; w < worlds; w++) {
      try {
        const sim = determinizeFromView(view, `${view.turn}:${cand.index}:${w}:${Math.floor(rng() * 1e9)}`);
        sim.act(2, cand.cmd);
        sum += rolloutFromMatch(sim, 2, model, rolloutSteps, rng);
        validWorlds++;
      } catch {
        // Candidate rejected in this determinized world; skip.
      }
    }
    if (!validWorlds) continue;
    const avgVal = sum / validWorlds + priorWeight * Math.log(Math.max(1e-6, cand.prob));
    if (avgVal > bestScore) {
      bestScore = avgVal;
      bestIdx = cand.index;
    }
  }

  return { index: bestIdx, searched: true, score: bestScore, evaluated: shortlist.length };
}
