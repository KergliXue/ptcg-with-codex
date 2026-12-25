// Shared replay source: locate a stored game (exhibition / training / eval)
// and rebuild its per-step timeline. Used by the local viewer API and by the
// single-file HTML export so both show exactly the same replay.
import fs from 'node:fs';
import path from 'node:path';
import { Match } from '../match.mjs';
import { actionLabel } from './actions.mjs';
import { runPaths } from './trainer.mjs';
import { readJSON } from './io.mjs';

const RUN_RE = /^[A-Za-z0-9_-]+$/;

// Rebuild the visible timeline of a compact training record from its history.
// The generated rolls are checked against the recorded rolls; seeded-random
// state is thus verified before anything is shown as a replay.
export function reconstructTimeline(record) {
  if (!record || !Array.isArray(record.history) || !record.deckIds || record.seed === undefined) {
    throw Error('对局记录缺少 history/deckIds/seed，无法回放');
  }
  const m = new Match(record.deckIds, false, [], undefined, record.seed);
  const rows = record.history;
  const timeline = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.cmd?.[0] === 'start') continue;
    const seat = row.seat;
    if (seat !== 1 && seat !== 2) throw Error(`记录包含非法行动方 ${seat}`);
    const views = { 1: m.view(1), 2: m.view(2) };
    const actorView = views[seat];
    const label = actionLabel(row.cmd, actorView);
    timeline.push({
      step: timeline.length,
      seat,
      action: row.cmd,
      actionLabel: label,
      turn: actorView.turn,
      views,
    });
    m.act(seat, row.cmd);
    const generated = m.history[m.history.length - 1];
    if (JSON.stringify(generated.rolls) !== JSON.stringify(row.rolls)) {
      throw Error(`回放随机序列不一致 step=${timeline.length}（记录 seed/history 可能被修改）`);
    }
  }
  timeline.push({
    step: timeline.length,
    seat: null,
    action: null,
    actionLabel: '对局结束',
    turn: m.s.turn,
    views: { 1: m.view(1), 2: m.view(2) },
    final: true,
  });
  // Verify the terminal result rather than trusting the stored label.
  const w = m.s.winner;
  const winnerSeat = w === 0 ? 1 : w === 1 ? 2 : null;
  if (record.winnerSeat !== winnerSeat) {
    throw Error(`回放终局不一致：记录 winnerSeat=${record.winnerSeat}，回放=${winnerSeat}`);
  }
  return { record, timeline };
}

export function findExhibition(root, gameId) {
  if (!/^ex__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+__[0-9a-f]+$/.test(gameId)) return null;
  const file = path.join(root, 'exhibitions', `${gameId}.json`);
  return fs.existsSync(file) ? readJSON(file) : null;
}

export function findTrainingGame(root, gameId) {
  const m = /^(.+)__it(\d+)__g(\d+)$/.exec(gameId);
  if (!m || !RUN_RE.test(m[1])) return null;
  const [, runId, iter, gameIndex] = m;
  const paths = runPaths(root, runId);
  const file = path.join(paths.games, `iter-${String(Number(iter)).padStart(3, '0')}`, `${gameId}.json`);
  return fs.existsSync(file) ? readJSON(file) : null;
}

export function findEvalGame(root, gameId) {
  const dir = path.join(root, 'evaluations');
  if (!fs.existsSync(dir)) return null;
  for (const evalId of fs.readdirSync(dir)) {
    const file = path.join(dir, evalId, 'games', `${gameId}.json`);
    if (fs.existsSync(file)) return readJSON(file);
  }
  return null;
}

// Resolve any replayable game to { record, timeline, seed, modelA, modelB }.
// Returns null when the id does not match a stored game. Throws when a record
// exists but its replay cannot be verified (bad seed/history or winner).
export function loadReplay(root, gameId) {
  if (typeof gameId !== 'string' || !gameId) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(gameId) || gameId.includes('..')) return null;
  const exhibition = findExhibition(root, gameId);
  if (exhibition) {
    return {
      record: exhibition.record,
      timeline: Array.isArray(exhibition.timeline) ? exhibition.timeline : [],
      seed: exhibition.seed,
      modelA: exhibition.modelA,
      modelB: exhibition.modelB,
    };
  }
  const record = findTrainingGame(root, gameId) || findEvalGame(root, gameId);
  if (!record) return null;
  const { record: rec, timeline } = reconstructTimeline(record);
  return {
    record: rec,
    timeline,
    seed: record.seed,
    modelA: record.modelA,
    modelB: record.modelB,
  };
}
