// Entry point: tab routing (hash + query deep links), polling /api/status and
// the selected /api/run/:runId, and wiring the three views together.

import { apiGet, normalizeRun, normalizeRunDetail } from './api.js';
import { Dashboard } from './dashboard.js';
import { Exhibition } from './exhibition.js';
import { Replay } from './replay.js';
import { fmtDateTime, isActiveStatus, safeStorageGet, safeStorageSet } from './util.js';

const POLL_MS = 3000;
const ERROR_POLL_MS = 5000;
const RUN_STALE_MS = 15000;
const KEY_DASH_RUN = 'ryuu-train-dashboard-run';
const KEY_REPLAY_RUN = 'ryuu-train-replay-run';
const TAB_TITLES = { dashboard: '训练仪表盘', exhibition: '模型对展', replay: '对局回放' };

const state = {
  runs: [],
  statusError: null,
  statusLoading: true,
  statusLoadedAt: null,
  runData: new Map(),
  dashboardRunId: safeStorageGet(KEY_DASH_RUN) || null,
  replayRunId: safeStorageGet(KEY_REPLAY_RUN) || null,
  route: { tab: 'dashboard', gameId: null },
};
const inFlight = { status: null, runs: new Map() };
let dashboard = null;
let exhibition = null;
let replay = null;

function errorMessage(error) {
  return error?.message || String(error);
}

function runSig(run) {
  const latest = run.latest;
  return JSON.stringify([
    run.status, run.updatedAt, run.totalGames, run.totalSteps, run.iterationsCompleted,
    run.checkpoints?.length ?? null, run.workerProcesses,
    latest ? [latest.iteration, latest.timestamp, latest.totalGames, latest.totalSteps, latest.policyLoss, latest.valueLoss, latest.entropy] : null,
  ]);
}

// ---------------------------------------------------------------- selection

function reconcileSelections() {
  const runs = state.runs;
  const ids = new Set(runs.map((r) => r.runId));
  const active = runs.filter((r) => isActiveStatus(r.status));
  const fallback = (active[0] ?? runs[0])?.runId ?? null;
  const pick = (current, storageKey) => {
    if (current && ids.has(current)) return current;
    const saved = safeStorageGet(storageKey);
    if (saved && ids.has(saved)) return saved;
    return fallback;
  };
  const dash = pick(state.dashboardRunId, KEY_DASH_RUN);
  const rep = pick(state.replayRunId, KEY_REPLAY_RUN);
  if (dash !== state.dashboardRunId) {
    state.dashboardRunId = dash;
    if (dash) safeStorageSet(KEY_DASH_RUN, dash);
  }
  if (rep !== state.replayRunId) {
    state.replayRunId = rep;
    if (rep) safeStorageSet(KEY_REPLAY_RUN, rep);
  }
}

function selectRun(kind, runId) {
  if (!runId) return;
  const isDash = kind === 'dashboard';
  const stateKey = isDash ? 'dashboardRunId' : 'replayRunId';
  const storageKey = isDash ? KEY_DASH_RUN : KEY_REPLAY_RUN;
  if (state[stateKey] === runId) {
    // Same run: still let replay clear a viewer that belongs to another run
    // (e.g. an exhibition game or a game from the previously selected run).
    if (!isDash) replay.onRunChosen(runId);
    return;
  }
  state[stateKey] = runId;
  safeStorageSet(storageKey, runId);
  if (isDash) {
    dashboard.onStatus();
  } else {
    replay.onRunChosen(runId);
    replay.onStatus();
  }
  if (state.route.tab === (isDash ? 'dashboard' : 'replay')) {
    void maybeRefreshRun(runId, { force: true });
  }
}

function openReplayForRun(runId) {
  if (runId) selectRun('replay', runId);
  if (location.hash === '#replay') applyRoute();
  else location.hash = '#replay';
}

// --------------------------------------------------------------- data fetch

function notifyStatus() {
  updateConnection();
  dashboard.onStatus();
  exhibition.onStatus();
  replay.onStatus();
}

function notifyRun(runId) {
  if (runId === state.dashboardRunId) dashboard.onRun();
  if (runId === state.replayRunId) replay.onRun();
}

async function refreshStatus() {
  if (inFlight.status) return inFlight.status;
  const promise = (async () => {
    try {
      const raw = await apiGet('/api/status');
      if (!raw || !Array.isArray(raw.runs)) throw new Error('响应缺少 runs 数组');
      state.runs = raw.runs.map(normalizeRun).filter(Boolean);
      state.statusError = null;
      state.statusLoadedAt = Date.now();
      state.statusLoading = false;
      reconcileSelections();
      notifyStatus();
    } catch (error) {
      state.statusError = errorMessage(error);
      state.statusLoading = false;
      notifyStatus();
    } finally {
      inFlight.status = null;
    }
  })();
  inFlight.status = promise;
  return promise;
}

function maybeRefreshRun(runId, options = {}) {
  const force = options.force === true;
  const run = state.runs.find((r) => r.runId === runId);
  if (!run) return Promise.resolve();
  if (inFlight.runs.has(runId)) return inFlight.runs.get(runId);
  const existing = state.runData.get(runId);
  const sig = runSig(run);
  const now = Date.now();
  const active = isActiveStatus(run.status);
  if (!force && existing) {
    if (existing.status === 'loading') return Promise.resolve();
    if (existing.status === 'ready' && existing.signature === sig) {
      if (!active && now - existing.loadedAt < RUN_STALE_MS) return Promise.resolve();
      if (active && now - existing.loadedAt < 1200) return Promise.resolve();
    }
    if (existing.status === 'error' && now - (existing.lastAttemptAt || 0) < 2000) return Promise.resolve();
  }
  state.runData.set(runId, {
    status: 'loading',
    data: existing?.data ?? null,
    error: null,
    loadedAt: existing?.loadedAt ?? null,
    signature: existing?.signature ?? null,
    lastAttemptAt: now,
  });
  notifyRun(runId);
  const promise = (async () => {
    try {
      const raw = await apiGet(`/api/run/${encodeURIComponent(runId)}`);
      const data = normalizeRunDetail(raw);
      state.runData.set(runId, {
        status: 'ready',
        data,
        error: null,
        loadedAt: Date.now(),
        signature: sig,
        lastAttemptAt: Date.now(),
      });
    } catch (error) {
      const previous = state.runData.get(runId);
      state.runData.set(runId, {
        status: 'error',
        data: previous?.data ?? null,
        error: errorMessage(error),
        loadedAt: previous?.loadedAt ?? null,
        signature: previous?.signature ?? null,
        lastAttemptAt: Date.now(),
      });
    } finally {
      inFlight.runs.delete(runId);
      notifyRun(runId);
    }
  })();
  inFlight.runs.set(runId, promise);
  return promise;
}

async function refreshSelectedRuns(options = {}) {
  const ids = [];
  if (state.route.tab === 'dashboard' && state.dashboardRunId) ids.push(state.dashboardRunId);
  if (state.route.tab === 'replay' && state.replayRunId) ids.push(state.replayRunId);
  for (const runId of new Set(ids)) {
    await maybeRefreshRun(runId, options);
  }
}

async function manualRefresh() {
  await refreshStatus();
  await refreshSelectedRuns({ force: true });
}

// ------------------------------------------------------------------ polling

let pollTimer = null;
let pollBusy = false;

function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = null;
  if (document.hidden) return;
  pollTimer = setTimeout(() => { void poll(); }, delay);
}

async function poll() {
  pollTimer = null;
  if (document.hidden) return;
  if (pollBusy) {
    schedulePoll(POLL_MS);
    return;
  }
  pollBusy = true;
  try {
    await refreshStatus();
    await refreshSelectedRuns();
  } finally {
    pollBusy = false;
    schedulePoll(state.statusError ? ERROR_POLL_MS : POLL_MS);
  }
}

function updateConnection() {
  const pill = document.getElementById('conn');
  const text = document.getElementById('conn-text');
  if (!pill || !text) return;
  if (state.statusError) {
    pill.dataset.state = 'error';
    text.textContent = '连接中断 · 自动重试中';
    pill.title = state.statusError;
  } else if (state.statusLoading && !state.statusLoadedAt) {
    pill.dataset.state = 'loading';
    text.textContent = '连接中…';
    pill.removeAttribute('title');
  } else {
    pill.dataset.state = 'ok';
    text.textContent = '本地服务已连接';
    pill.title = state.statusLoadedAt ? `最近成功获取：${fmtDateTime(state.statusLoadedAt)}` : '';
  }
}

// ------------------------------------------------------------------ routing

function parseRoute() {
  let hash = location.hash.slice(1);
  try {
    hash = decodeURIComponent(hash);
  } catch {
    // Keep the raw hash when it contains malformed percent escapes.
  }
  hash = hash.trim();
  if (hash === 'dashboard' || hash === 'exhibition') return { tab: hash, gameId: null };
  if (hash === 'replay' || hash === '') {
    let query = null;
    try {
      query = new URLSearchParams(location.search).get('replay');
    } catch {
      query = null;
    }
    if (hash === 'replay') return { tab: 'replay', gameId: query ? query.trim() || null : null };
    if (query && query.trim()) return { tab: 'replay', gameId: query.trim() };
    return { tab: 'dashboard', gameId: null };
  }
  if (hash.startsWith('replay=')) {
    const gameId = hash.slice('replay='.length).trim();
    return { tab: 'replay', gameId: gameId || null };
  }
  if (hash.startsWith('replay/')) {
    const gameId = hash.slice('replay/'.length).trim();
    return { tab: 'replay', gameId: gameId || null };
  }
  return { tab: 'dashboard', gameId: null };
}

function canonicalizeLocation() {
  if (location.hash) return;
  let query;
  try {
    query = new URLSearchParams(location.search);
  } catch {
    return;
  }
  const replayId = (query.get('replay') || '').trim();
  const tab = query.get('tab');
  let hash = '';
  if (replayId) hash = `#replay=${encodeURIComponent(replayId)}`;
  else if (tab === 'dashboard' || tab === 'exhibition' || tab === 'replay') hash = `#${tab}`;
  if (!hash) return;
  try {
    history.replaceState(null, '', `${location.pathname}${hash}`);
  } catch {
    location.hash = hash;
  }
}

const SECTIONS = () => ({
  dashboard: document.getElementById('view-dashboard'),
  exhibition: document.getElementById('view-exhibition'),
  replay: document.getElementById('view-replay'),
});

function applyRoute() {
  const route = parseRoute();
  state.route = route;
  const sections = SECTIONS();
  for (const [tab, section] of Object.entries(sections)) {
    if (section) section.hidden = tab !== route.tab;
  }
  for (const link of document.querySelectorAll('.tabs a[data-tab]')) {
    if (link.dataset.tab === route.tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = route.tab === 'replay' && route.gameId
    ? `${route.gameId} · 对局回放 · Ryuu 训练监控`
    : `${TAB_TITLES[route.tab] || '训练监控'} · Ryuu 训练监控`;
  if (route.tab === 'replay' && route.gameId) {
    void replay.openGame(route.gameId);
  }
  void refreshSelectedRuns();
}

// --------------------------------------------------------------------- boot

function buildCtx() {
  return {
    runs: () => state.runs,
    statusError: () => state.statusError,
    statusLoading: () => state.statusLoading,
    statusLoadedAt: () => state.statusLoadedAt,
    dashboardRunId: () => state.dashboardRunId,
    replayRunId: () => state.replayRunId,
    getRunData: (runId) => state.runData.get(runId) || { status: 'idle', data: null, error: null, loadedAt: null },
    selectDashboardRun: (runId) => selectRun('dashboard', runId),
    selectReplayRun: (runId) => selectRun('replay', runId),
    refresh: () => manualRefresh(),
    openReplayForRun: (runId) => openReplayForRun(runId),
  };
}

function mountError(error) {
  const main = document.querySelector('.page');
  if (main) {
    main.innerHTML = `<div class="state error"><strong>页面初始化失败</strong><span>${String(error?.message || error)}</span></div>`;
  }
  console.error(error);
}

function boot() {
  try {
    canonicalizeLocation();
    const ctx = buildCtx();
    dashboard = new Dashboard(document.getElementById('view-dashboard'), ctx);
    exhibition = new Exhibition(document.getElementById('view-exhibition'), ctx);
    replay = new Replay(document.getElementById('view-replay'), ctx);
    dashboard.mount();
    exhibition.mount();
    replay.mount();
    // Paint the dashboard's initial loading state immediately; without this the
    // body stays empty until the first /api/status poll resolves.
    dashboard.onStatus();
    updateConnection();
    window.addEventListener('hashchange', applyRoute);
    window.addEventListener('popstate', applyRoute);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        clearTimeout(pollTimer);
        pollTimer = null;
      } else {
        void poll();
      }
    });
    applyRoute();
    void poll();
  } catch (error) {
    mountError(error);
  }
}

boot();
