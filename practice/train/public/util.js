// Shared formatting and result helpers for the training viewer.
// Everything rendered by the UI comes from backend responses or is derived
// from them; no placeholder/demo values live in this module.

export const SEAT_LABELS = Object.freeze({ 1: '玩家', 2: 'Codex' });

const PHASE_LABELS = Object.freeze({
  WAITING_FOR_PLAYERS: '等待玩家',
  SETUP: '开局布置',
  PLAYER_TURN: '玩家回合',
  ATTACK: '攻击结算',
  AFTER_ATTACK: '攻击后',
  CHOOSE_PRIZES: '选取奖赏',
  BETWEEN_TURNS: '回合之间',
  FINISHED: '已结束',
});

const STATUS_LABELS = Object.freeze({
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  pending: '等待中',
  queued: '排队中',
  paused: '已暂停',
  active: '运行中',
});

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

export function toNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function fmtInt(value) {
  const n = toNum(value);
  return n == null ? '—' : Math.round(n).toLocaleString('zh-CN');
}

export function fmtDec(value, digits = 4) {
  const n = toNum(value);
  if (n == null) return '—';
  if (n !== 0 && Math.abs(n) < 1e-4) return n.toExponential(2);
  return n.toLocaleString('zh-CN', { maximumFractionDigits: digits });
}

// Backend win rates are fractions (0..1). Accept an already-percent value too.
export function rateToPercent(value) {
  const n = toNum(value);
  if (n == null) return null;
  return n <= 1 ? n * 100 : n;
}

export function fmtPercent(value, digits = 1) {
  const pct = rateToPercent(value);
  if (pct == null) return '—';
  return `${pct.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}%`;
}

export function toMillis(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Timestamps before 2001 are treated as seconds; run data uses ISO strings.
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function fmtDateTime(value) {
  const ms = toMillis(value);
  if (ms == null) return value == null || value === '' ? '—' : String(value);
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtClock(value) {
  const ms = toMillis(value);
  if (ms == null) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDurationMs(ms) {
  const n = toNum(ms);
  if (n == null || n < 0) return '—';
  const s = Math.round(n / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export function fmtSeconds(seconds) {
  const n = toNum(seconds);
  return n == null ? '—' : fmtDurationMs(n * 1000);
}

export function fmtScalar(value) {
  if (value == null) return '—';
  if (typeof value === 'number') return Number.isInteger(value) ? fmtInt(value) : String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) {
    if (!value.length) return '—';
    return value.map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : String(item))).join('、');
  }
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      return text.length > 180 ? `${text.slice(0, 177)}…` : text;
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function statusLabel(status) {
  const key = String(status ?? '').trim().toLowerCase();
  return STATUS_LABELS[key] || String(status ?? '未知');
}

export function statusTone(status) {
  const key = String(status ?? '').trim().toLowerCase();
  if (key === 'running' || key === 'active') return 'running';
  if (key === 'completed' || key === 'done') return 'completed';
  if (key === 'failed' || key === 'error') return 'failed';
  if (key === 'paused' || key === 'pending' || key === 'queued') return 'warn';
  return 'idle';
}

export function isActiveStatus(status) {
  const key = String(status ?? '').trim().toLowerCase();
  if (!key) return false;
  if (/stop|cancel|fail|error|complete|finish|done|idle|pause/.test(key)) return false;
  return /run|active|train|collect|sampl|work|start|progress/.test(key);
}

export function phaseLabel(phase) {
  if (phase == null || phase === '') return '—';
  return PHASE_LABELS[String(phase)] || String(phase);
}

export function seatLabel(seat) {
  const s = Number(seat);
  return SEAT_LABELS[s] || '—';
}

export function normalizeSeat(value) {
  const n = Number(value);
  return n === 1 || n === 2 ? n : null;
}

export function basename(file) {
  const text = String(file ?? '');
  if (!text) return '';
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

export function bridgeLabel(seat) {
  return seat === 1 ? '席位 1 · 玩家' : seat === 2 ? '席位 2 · Codex' : '—';
}

export function phaseClass(phase) {
  return String(phase ?? '').toLowerCase() === 'finished' ? 'finished' : 'playing';
}

// A truthful summary of how a game ended. `truncated` is never displayed as a
// draw; a missing winner is shown as unknown rather than invented.
export function outcomeFromSummary(summary = {}) {
  const truncated = summary.truncated === true;
  const winnerSeat = normalizeSeat(summary.winnerSeat);
  const rawName = summary.winnerName;
  const winnerName = rawName && rawName !== '平局' ? String(rawName) : null;
  const drawFlag = summary.reason === 'draw' || summary.draw === true || rawName === '平局';

  let kind;
  if (winnerSeat || winnerName) kind = 'win';
  else if (truncated) kind = 'truncated';
  else if (drawFlag) kind = 'draw';
  else kind = 'unknown';

  let badge;
  if (kind === 'win') badge = `${winnerSeat ? seatLabel(winnerSeat) : winnerName} 胜`;
  else if (kind === 'truncated') badge = '截断';
  else if (kind === 'draw') badge = '平局';
  else badge = '结果未知';

  const tone = kind === 'win'
    ? (winnerSeat === 1 ? 'seat1' : winnerSeat === 2 ? 'seat2' : 'win')
    : kind;

  return { kind, tone, badge, truncated, winnerSeat, winnerName };
}

// Resolve the final outcome from the recorded summary plus the final views, so
// the display does not depend on which of the two is present.
export function resolveOutcome(record = {}, views = null) {
  const raw = { ...(record || {}) };
  const viewWinner = views?.[1]?.winner ?? views?.[2]?.winner ?? null;
  if (viewWinner) {
    if (viewWinner === '平局') {
      raw.winnerName = '平局';
      raw.winnerSeat = null;
    } else {
      raw.winnerName = viewWinner;
      const names = {};
      for (const seat of [1, 2]) {
        const name = views?.[seat]?.me?.name;
        if (name) names[name] = seat;
      }
      if (names[viewWinner]) raw.winnerSeat = names[viewWinner];
    }
  }
  return outcomeFromSummary(raw);
}

export function modelLabel(model, fallback = '—') {
  if (model == null) return fallback;
  if (typeof model === 'string') return model || fallback;
  if (typeof model !== 'object') return String(model);
  const label = model.label ?? model.name ?? null;
  const runId = model.runId ?? null;
  const checkpoint = model.checkpoint ?? null;
  const iteration = model.iteration ?? null;
  let text = '';
  if (label) text = String(label);
  else if (runId) text = String(runId);
  else if (checkpoint) text = String(checkpoint);
  else return fallback;
  if (runId && !text.includes(String(runId))) text += ` · ${runId}`;
  if (checkpoint && !text.includes(String(checkpoint))) text += ` · ${checkpoint}`;
  if (iteration != null && !text.includes(`迭代 ${iteration}`) && !text.includes(`iteration ${iteration}`)) {
    text += `（迭代 ${iteration}）`;
  }
  return text;
}

export function safeFileName(name, fallback = 'game') {
  const cleaned = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage may be disabled; selection persistence is best-effort only.
  }
}

export function escapeAttribute(value) {
  return esc(value);
}
