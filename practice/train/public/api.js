// Backend access + defensive normalization for the training viewer.
// The canonical field names are those emitted by practice/train/viewer.mjs.
// Aliases are accepted so a rename on the backend does not blank the page,
// but no value is ever synthesized here.

import { isActiveStatus, normalizeSeat, toMillis, toNum } from './util.js';

export class ApiError extends Error {
  constructor(message, { status = 0, path = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
  }
}

function errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

export async function apiGet(path) {
  let response;
  try {
    response = await fetch(path, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError(`无法连接本地训练服务（${errorText(error)}）`, { path });
  }
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const detail = body && typeof body === 'object'
      ? (body.error || body.message || '')
      : text.trim();
    const suffix = detail ? `：${String(detail).slice(0, 300)}` : '';
    throw new ApiError(`接口 ${path} 返回 ${response.status} ${response.statusText || ''}${suffix}`.trim(), {
      status: response.status,
      path,
    });
  }
  if (body == null) {
    throw new ApiError(`接口 ${path} 返回的不是有效 JSON`, { status: response.status, path });
  }
  return body;
}

const firstValue = (object, keys) => {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
};
const firstNum = (object, keys) => toNum(firstValue(object, keys));
const firstInt = (object, keys) => {
  const n = firstNum(object, keys);
  return n == null ? null : Math.round(n);
};
const firstText = (object, keys) => {
  const value = firstValue(object, keys);
  return value == null ? null : String(value);
};

const METRIC_KEYS = [
  'type', 'runId', 'iteration', 'games', 'steps', 'seconds',
  'gamesPerSecond', 'stepsPerSecond',
  'seat1Wins', 'seat2Wins', 'draws', 'truncated', 'gamesFinished',
  'winRateSeat1', 'winRateSeat2', 'avgTurns', 'avgSteps',
  'meanReturnSeat1', 'meanReturnSeat2',
  'policyLoss', 'valueLoss', 'entropy', 'approxKL', 'clipFrac', 'gradNorm',
  'lr', 'entropyBeta', 'epochs',
  'totalGames', 'totalSteps', 'totalSeconds', 'checkpoint', 'timestamp',
  // accepted aliases
  'iter', 'gamesPerSec', 'stepsPerSec', 'truncatedGames', 'seat1WinRate', 'seat2WinRate',
];

export const KNOWN_METRIC_KEYS = new Set(METRIC_KEYS);

// Fields of runs[].latest / metrics[] that are not already shown as KPIs.
export const LATEST_EXTRA_LABELS = Object.freeze({
  draws: '平局局数',
  gamesFinished: '已结束局数（含平局，不含截断）',
  avgTurns: '平均回合数',
  avgSteps: '平均步数',
  meanReturnSeat1: '玩家席平均回报',
  meanReturnSeat2: 'Codex 席平均回报',
  approxKL: '近似 KL',
  clipFrac: 'PPO 裁剪比例',
  gradNorm: '梯度范数',
  lr: '学习率',
  entropyBeta: '熵系数',
  epochs: '训练轮数（epochs）',
  seconds: '本迭代用时（秒）',
  seat1Wins: '玩家席胜局',
  seat2Wins: 'Codex 席胜局',
  games: '本迭代对局',
  steps: '本迭代步数',
});

export function normalizeMetric(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const gamesFinished = firstInt(raw, ['gamesFinished']);
  const seat1Wins = firstInt(raw, ['seat1Wins']);
  const seat2Wins = firstInt(raw, ['seat2Wins']);
  let winRateSeat1 = firstNum(raw, ['winRateSeat1', 'seat1WinRate', 'seat1Winrate']);
  let winRateSeat2 = firstNum(raw, ['winRateSeat2', 'seat2WinRate', 'seat2Winrate']);
  // The trainer emits 0 for a 0/0 win rate; do not present that as a real 0%.
  if (gamesFinished === 0) {
    winRateSeat1 = null;
    winRateSeat2 = null;
  } else if (winRateSeat1 == null && gamesFinished != null && seat1Wins != null) {
    winRateSeat1 = seat1Wins / gamesFinished;
  }
  if (gamesFinished != null && gamesFinished > 0 && winRateSeat2 == null && seat2Wins != null) {
    winRateSeat2 = seat2Wins / gamesFinished;
  }
  return {
    type: raw.type ?? 'iteration',
    runId: raw.runId ?? null,
    iteration: firstNum(raw, ['iteration', 'iter']),
    games: firstInt(raw, ['games']),
    steps: firstInt(raw, ['steps']),
    seconds: firstNum(raw, ['seconds']),
    gamesPerSecond: firstNum(raw, ['gamesPerSecond', 'gamesPerSec']),
    stepsPerSecond: firstNum(raw, ['stepsPerSecond', 'stepsPerSec']),
    seat1Wins,
    seat2Wins,
    draws: firstInt(raw, ['draws']),
    truncated: firstInt(raw, ['truncated', 'truncatedGames']),
    gamesFinished,
    winRateSeat1,
    winRateSeat2,
    avgTurns: firstNum(raw, ['avgTurns']),
    avgSteps: firstNum(raw, ['avgSteps']),
    meanReturnSeat1: firstNum(raw, ['meanReturnSeat1']),
    meanReturnSeat2: firstNum(raw, ['meanReturnSeat2']),
    policyLoss: firstNum(raw, ['policyLoss', 'policy_loss']),
    valueLoss: firstNum(raw, ['valueLoss', 'value_loss']),
    entropy: firstNum(raw, ['entropy', 'policyEntropy']),
    approxKL: firstNum(raw, ['approxKL', 'approx_kl', 'kl']),
    clipFrac: firstNum(raw, ['clipFrac', 'clip_frac']),
    gradNorm: firstNum(raw, ['gradNorm', 'grad_norm']),
    lr: firstNum(raw, ['lr']),
    entropyBeta: firstNum(raw, ['entropyBeta', 'entropy_beta']),
    epochs: firstNum(raw, ['epochs']),
    totalGames: firstInt(raw, ['totalGames']),
    totalSteps: firstInt(raw, ['totalSteps']),
    totalSeconds: firstNum(raw, ['totalSeconds']),
    checkpoint: raw.checkpoint ?? null,
    timestamp: firstValue(raw, ['timestamp', 'at', 'time']),
    raw,
  };
}

export function normalizeCheckpoint(raw) {
  if (!raw || typeof raw !== 'object') {
    if (typeof raw === 'string' && raw) return { iteration: null, label: raw, file: null, createdAt: null, raw };
    return null;
  }
  return {
    iteration: firstInt(raw, ['iteration']),
    label: raw.label != null ? String(raw.label) : (raw.checkpoint != null ? String(raw.checkpoint) : null),
    file: raw.file != null ? String(raw.file) : null,
    createdAt: raw.createdAt ?? raw.timestamp ?? null,
    raw,
  };
}

export function normalizeRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const latest = raw.latest ? normalizeMetric(raw.latest) : null;
  const checkpoints = Array.isArray(raw.checkpoints)
    ? raw.checkpoints.map(normalizeCheckpoint).filter(Boolean)
    : [];
  const checkpointCount = Array.isArray(raw.checkpoints)
    ? checkpoints.length
    : (firstInt(raw, ['checkpointCount']) ?? (Array.isArray(raw.checkpoints) ? 0 : null));
  const runId = firstText(raw, ['runId', 'id']) || '';
  const iterationsCompleted = firstInt(raw, ['iterationsCompleted', 'reachedIteration'])
    ?? (latest?.iteration ?? null);
  return {
    runId,
    label: firstText(raw, ['label']) || runId || '未命名运行',
    status: raw.status != null ? String(raw.status) : 'unknown',
    startedAt: firstValue(raw, ['startedAt', 'createdAt']),
    updatedAt: firstValue(raw, ['updatedAt']),
    decks: Array.isArray(raw.decks) ? raw.decks : null,
    deckNames: Array.isArray(raw.deckNames) ? raw.deckNames.map(String) : [],
    config: raw.config && typeof raw.config === 'object' ? raw.config : {},
    hardware: raw.hardware && typeof raw.hardware === 'object' ? raw.hardware : {},
    workerProcesses: firstInt(raw, ['workerProcesses']),
    latest,
    totalGames: firstInt(raw, ['totalGames']) ?? latest?.totalGames ?? null,
    totalSteps: firstInt(raw, ['totalSteps']) ?? latest?.totalSteps ?? null,
    iterationsCompleted,
    checkpoints,
    checkpointCount,
    raw,
  };
}

export function normalizeGame(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    gameId: firstText(raw, ['gameId', 'id']) || '',
    iteration: firstInt(raw, ['iteration']),
    steps: firstInt(raw, ['steps']),
    turns: firstInt(raw, ['turns']),
    winnerSeat: normalizeSeat(raw.winnerSeat),
    winnerName: raw.winnerName != null ? String(raw.winnerName) : null,
    truncated: raw.truncated === true,
    seed: raw.seed ?? null,
    file: raw.file != null ? String(raw.file) : null,
    reason: raw.reason ?? null,
    durationMs: firstNum(raw, ['durationMs']),
    createdAt: raw.createdAt ?? null,
    raw,
  };
}

export function normalizeRunDetail(raw, fallback = {}) {
  if (!raw || typeof raw !== 'object') {
    return {
      manifest: fallback.manifest && typeof fallback.manifest === 'object' ? fallback.manifest : {},
      metrics: [],
      checkpoints: [],
      recentGames: [],
      raw: {},
    };
  }
  if (!Array.isArray(raw.metrics)) {
    throw new ApiError('运行详情缺少 metrics 数组');
  }
  if (!Array.isArray(raw.recentGames) && !Array.isArray(raw.checkpoints)) {
    throw new ApiError('运行详情缺少 recentGames / checkpoints');
  }
  const manifest = raw.manifest && typeof raw.manifest === 'object' ? raw.manifest : {};
  return {
    manifest,
    metrics: raw.metrics.map(normalizeMetric).filter(Boolean),
    checkpoints: Array.isArray(raw.checkpoints)
      ? raw.checkpoints.map(normalizeCheckpoint).filter(Boolean)
      : [],
    recentGames: Array.isArray(raw.recentGames)
      ? raw.recentGames.map(normalizeGame).filter(Boolean)
      : [],
    raw,
  };
}

export function runDisplayLabel(run) {
  const runId = run?.runId ? String(run.runId) : '';
  const label = run?.label ? String(run.label) : (runId || '未命名运行');
  if (!runId || label === runId || label.includes(runId)) return label;
  return `${label} · ${runId}`;
}

// Every run option gets a distinct label, even if two manifests share a label.
export function labelRuns(runs) {
  const used = new Set();
  return (runs || []).map((run) => {
    let label = runDisplayLabel(run);
    if (used.has(label)) {
      let n = 2;
      while (used.has(`${label} #${n}`)) n += 1;
      label = `${label} #${n}`;
    }
    used.add(label);
    return label;
  });
}

export function countActiveRuns(runs) {
  return (runs || []).filter((run) => run && isActiveStatus(run.status)).length;
}

// games/s and steps/s: prefer the values reported by the trainer, otherwise
// derive them from cumulative metrics with timestamps or from start/update
// times, and say which basis was used.
export function deriveThroughput(run, latest, metrics = []) {
  if (latest && (latest.gamesPerSecond != null || latest.stepsPerSecond != null)) {
    return {
      gamesPerSecond: latest.gamesPerSecond,
      stepsPerSecond: latest.stepsPerSecond,
      basis: latest.iteration != null ? `最近迭代 #${latest.iteration} 上报` : '最近迭代上报',
    };
  }
  const rows = (metrics || []).filter((m) => m.timestamp && (m.totalGames != null || m.totalSteps != null));
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const last = rows[i];
    const first = rows[i - 1];
    const t0 = toMillis(first.timestamp);
    const t1 = toMillis(last.timestamp);
    if (t0 == null || t1 == null || t1 <= t0) continue;
    const secs = (t1 - t0) / 1000;
    const games = first.totalGames != null && last.totalGames != null
      ? (last.totalGames - first.totalGames) / secs : null;
    const steps = first.totalSteps != null && last.totalSteps != null
      ? (last.totalSteps - first.totalSteps) / secs : null;
    if (games != null || steps != null) {
      return { gamesPerSecond: games, stepsPerSecond: steps, basis: '由累计指标时间窗口估算' };
    }
  }
  const start = toMillis(run?.startedAt);
  const end = toMillis(run?.updatedAt) ?? (isActiveStatus(run?.status) ? Date.now() : null);
  if (start != null && end != null && end > start && (run?.totalGames != null || run?.totalSteps != null)) {
    const secs = (end - start) / 1000;
    return {
      gamesPerSecond: run.totalGames != null ? run.totalGames / secs : null,
      stepsPerSecond: run.totalSteps != null ? run.totalSteps / secs : null,
      basis: '全程平均（按开始/更新时间估算）',
    };
  }
  return { gamesPerSecond: null, stepsPerSecond: null, basis: null };
}

// Sum per-iteration counts from the loaded metrics. Returns null if the rows
// do not consistently carry the per-iteration result fields, so a partial
// aggregate is never presented as a full one.
export function aggregateMetrics(metrics = []) {
  const rows = (metrics || []).filter((m) => m && (!m.raw?.type || m.raw.type === 'iteration'));
  if (!rows.length) return null;
  const counted = rows.filter((m) => m.gamesFinished != null && m.seat1Wins != null && m.seat2Wins != null);
  if (counted.length !== rows.length) return null;
  const agg = {
    iterations: rows.length,
    games: 0,
    steps: 0,
    seat1Wins: 0,
    seat2Wins: 0,
    draws: 0,
    truncated: 0,
    gamesFinished: 0,
  };
  for (const m of rows) {
    agg.games += toNum(m.games) ?? 0;
    agg.steps += toNum(m.steps) ?? 0;
    agg.seat1Wins += toNum(m.seat1Wins) ?? 0;
    agg.seat2Wins += toNum(m.seat2Wins) ?? 0;
    agg.draws += toNum(m.draws) ?? 0;
    agg.truncated += toNum(m.truncated) ?? 0;
    agg.gamesFinished += toNum(m.gamesFinished) ?? 0;
  }
  agg.winRateSeat1 = agg.gamesFinished ? agg.seat1Wins / agg.gamesFinished : null;
  agg.winRateSeat2 = agg.gamesFinished ? agg.seat2Wins / agg.gamesFinished : null;
  return agg;
}

export function latestExtraMetrics(latest) {
  if (!latest?.raw || typeof latest.raw !== 'object') return [];
  const out = [];
  for (const [key, value] of Object.entries(latest.raw)) {
    if (KNOWN_METRIC_KEYS.has(key)) continue;
    if (['runId', 'type', 'timestamp', 'checkpoint', 'totalGames', 'totalSteps', 'totalSeconds'].includes(key)) continue;
    if (value == null || typeof value === 'object') continue;
    out.push([key, value]);
  }
  return out;
}
