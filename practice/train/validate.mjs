#!/usr/bin/env bun
// Replay every recorded command+roll tape from its seed and compare the final
// result. Used to audit that training/evaluation game JSON is genuine and
// independently replayable. Exit code 1 if any record fails.

import fs from 'node:fs';
import path from 'node:path';
import { Match } from '../match.mjs';
import { runPaths } from './trainer.mjs';
import { readJSONL } from './io.mjs';

export function replayRecord(record) {
  if (!record || record.format !== 'ptcg-train-game-v1') throw Error('不是 ptcg-train-game-v1 记录');
  if (record.quick !== false) throw Error('训练记录必须 quick=false');
  if (!Array.isArray(record.history) || !record.deckIds || record.seed === undefined) throw Error('缺少 history/deckIds/seed');
  const m = new Match(record.deckIds, false, record.history, undefined, record.seed);
  if (m.history.length !== record.history.length) throw Error('history 行数不一致');
  if (m.history.length - 1 !== record.steps) throw Error(`steps 不一致：记录 ${record.steps}，回放 ${m.history.length - 1}`);
  const w = m.s.winner;
  const winnerSeat = w === 0 ? 1 : w === 1 ? 2 : null;
  if (winnerSeat !== record.winnerSeat) throw Error(`winnerSeat 不一致：记录 ${record.winnerSeat}，回放 ${winnerSeat}`);
  const final = {
    prizes: { 1: m.view(1).me.prizes, 2: m.view(2).me.prizes },
    deck: { 1: m.view(1).me.deck, 2: m.view(2).me.deck },
    hand: { 1: m.view(1).me.hand.length, 2: m.view(2).me.hand.length },
    turn: m.s.turn,
  };
  for (const k of ['prizes', 'deck', 'hand']) {
    for (const seat of [1, 2]) {
      if (record.final?.[k]?.[seat] !== final[k][seat]) {
        throw Error(`终局 ${k}[${seat}] 不一致：记录 ${record.final?.[k]?.[seat]}，回放 ${final[k][seat]}`);
      }
    }
  }
  if (record.turns !== m.s.turn) throw Error(`turns 不一致：记录 ${record.turns}，回放 ${m.s.turn}`);
  // A truncated game must end at maxSteps rather than at FINISHED.
  if (record.truncated && m.s.phase === 7) throw Error('记录为 truncated，但回放已 FINISHED');
  if (!record.truncated && m.s.phase !== 7) throw Error('记录为 finished，但回放未 FINISHED');
  return { winnerSeat, turn: m.s.turn, steps: record.steps };
}

function loadRecord(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.format === 'ptcg-exhibition-v1') return data.record;
  return data;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

if (import.meta.main) {
  const root = path.resolve(arg('root', 'training'));
  const runId = arg('run', null);
  const file = arg('file', null);
  const limit = Number(arg('limit', '0')) || 0;
  const offset = Number(arg('offset', '0')) || 0;
  const files = [];
  if (file) files.push(file);
  else if (runId) {
    const paths = runPaths(root, runId);
    const index = readJSONL(paths.gamesIndex);
    const chosen = index.slice(offset, limit ? offset + limit : undefined);
    for (const row of chosen) files.push(path.resolve(root, row.file));
  } else {
    console.error('用法: bun practice/train/validate.mjs --run <runId> [--limit N] [--offset N] 或 --file <json>');
    process.exit(2);
  }
  let pass = 0;
  const failures = [];
  const started = Date.now();
  for (const f of files) {
    try {
      const record = loadRecord(f);
      replayRecord(record);
      pass++;
    } catch (e) {
      failures.push({ file: f, error: e?.message || String(e) });
    }
  }
  console.log(JSON.stringify({
    checked: files.length, pass, fail: failures.length,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    failures: failures.slice(0, 20),
  }, null, 2));
  if (failures.length) process.exit(1);
}
