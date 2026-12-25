// Replay tab: recent games of the selected run via /api/run/:runId
// (recentGames), loaded one at a time via /api/replay/:gameId and rendered
// with the shared Spectator. Also supports direct #replay=<gameId> links.

import { apiGet, labelRuns, runDisplayLabel } from './api.js';
import {
  esc,
  fmtInt,
  outcomeFromSummary,
  safeStorageGet,
  statusLabel,
} from './util.js';
import { Spectator } from './spectator.js';

const KEY_RUN = 'ryuu-train-replay-run';

const VIEWER_PLACEHOLDER = `<div class="state">
    <strong>选择一局回放</strong>
    <span>从左侧列表选择对局，或直接打开 <code>#replay=&lt;gameId&gt;</code> 链接。对展对局也可用同样方式回放。</span>
  </div>`;

export class Replay {
  constructor(root, ctx) {
    this.root = root;
    this.ctx = ctx;
    this.mounted = false;
    this.currentGameId = null;
    this.loadedGameId = null;
    this.loadSeq = 0;
    this.gameLoading = false;
    this.gameError = null;
    this.spectator = null;
    this.pendingRunId = null;
    this.loadedGameRunId = null;
    this.runOptionsSig = null;
    this.lastListSig = '';
    this.savedRun = safeStorageGet(KEY_RUN) || null;
  }

  mount() {
    this.root.innerHTML = `<div class="page-head">
        <div>
          <p class="eyebrow">REPLAY</p>
          <h1>对局回放</h1>
          <p class="sub">回放训练对局与对展对局。棋盘按席位 1/2 各自的 Match.view 视角渲染，动作逐步播放。</p>
        </div>
        <div class="page-actions">
          <label class="field-inline"><span>运行</span><select id="rp-run" aria-label="选择回放运行"></select></label>
          <label class="field-inline"><span>对局 ID</span><input id="rp-open-id" class="replay-id-input" type="text" maxlength="300" placeholder="训练 / 评估 / 对展" autocomplete="off" spellcheck="false" aria-label="按对局 ID 打开回放"></label>
          <button class="btn" type="button" id="rp-open">打开</button>
          <button class="btn" type="button" id="rp-refresh">刷新</button>
        </div>
      </div>
      <div id="rp-notice" class="notice-slot" aria-live="polite"></div>
      <div class="replay-layout">
        <aside class="panel game-list-panel">
          <div class="panel-head"><h2>对局列表</h2><span class="sub" id="rp-count"></span></div>
          <div class="game-list" id="rp-list"></div>
        </aside>
        <div class="viewer-slot" id="rp-viewer">${VIEWER_PLACEHOLDER}</div>
      </div>`;
    this.el = {
      run: this.root.querySelector('#rp-run'),
      openId: this.root.querySelector('#rp-open-id'),
      open: this.root.querySelector('#rp-open'),
      refresh: this.root.querySelector('#rp-refresh'),
      notice: this.root.querySelector('#rp-notice'),
      count: this.root.querySelector('#rp-count'),
      list: this.root.querySelector('#rp-list'),
      viewer: this.root.querySelector('#rp-viewer'),
    };
    this.el.run.addEventListener('change', () => {
      this.pendingRunId = null;
      this.ctx.selectReplayRun(this.el.run.value);
    });
    this.el.open.addEventListener('click', () => this.openById());
    this.el.openId.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.openById();
      }
    });
    this.el.refresh.addEventListener('click', () => this.manualRefresh());
    this.root.addEventListener('click', (event) => {
      const target = event.target.closest?.('[data-rp-action]');
      if (!target) return;
      const action = target.dataset.rpAction;
      if (action === 'retry-game') {
        if (this.currentGameId) void this.openGame(this.currentGameId, { force: true });
      } else if (action === 'refresh') {
        void this.ctx.refresh();
      } else if (action === 'select-run') {
        this.ctx.selectReplayRun(target.dataset.run || '');
      }
    });
    this.mounted = true;
    this.updateRunSelect();
    this.renderList();
  }

  async manualRefresh() {
    const button = this.el.refresh;
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = '刷新中…';
    try {
      await this.ctx.refresh();
    } finally {
      button.disabled = false;
      button.textContent = '刷新';
    }
  }

  // Open any stored game by id: training (run__itNNN__gNN), evaluation
  // (evalId__NNN__a1/a2) or exhibition (ex__runA__runB__hash). Accepts a bare
  // id, #replay=<id>, or a full viewer URL containing that hash/?replay=.
  openById() {
    let raw = this.el.openId.value.trim();
    if (!raw) {
      this.el.openId.focus();
      return;
    }
    if (/^https?:\/\//i.test(raw)) {
      try {
        const url = new URL(raw);
        raw = (url.hash.startsWith('#replay=') ? url.hash.slice(8) : '') || url.searchParams.get('replay') || '';
      } catch {
        raw = '';
      }
    }
    if (raw.startsWith('#replay=')) raw = raw.slice(8);
    else if (raw.startsWith('replay=')) raw = raw.slice(7);
    try { raw = decodeURIComponent(raw); } catch { /* keep the raw text */ }
    raw = raw.trim();
    if (!raw) {
      this.el.openId.focus();
      return;
    }
    this.el.openId.value = raw;
    const targetHash = `#replay=${encodeURIComponent(raw)}`;
    if (location.hash === targetHash) void this.openGame(raw, { force: true });
    else location.hash = targetHash;
  }

  updateRunSelect() {
    const runs = this.ctx.runs();
    const labels = labelRuns(runs);
    const sig = runs.map((r, i) => `${r.runId}\u0001${labels[i]}\u0001${r.status}`).join('\u0002');
    if (sig !== this.runOptionsSig) {
      this.runOptionsSig = sig;
      this.el.run.innerHTML = runs.length
        ? runs.map((r, i) => `<option value="${esc(r.runId)}">${esc(labels[i])} · ${esc(statusLabel(r.status))}</option>`).join('')
        : '<option value="">（无运行）</option>';
    }
    this.el.run.disabled = runs.length === 0;
    const selected = this.ctx.replayRunId();
    if (selected && runs.some((r) => r.runId === selected)) this.el.run.value = selected;
    else if (runs.length) this.el.run.value = runs[0].runId;
    else this.el.run.value = '';
  }

  onStatus() {
    if (!this.mounted) return;
    this.updateRunSelect();
    if (this.pendingRunId) {
      const pending = this.pendingRunId;
      if (this.ctx.runs().some((r) => r.runId === pending)) {
        this.pendingRunId = null;
        if (this.ctx.replayRunId() !== pending) {
          this.ctx.selectReplayRun(pending);
          return;
        }
      }
    }
    this.renderNotice();
    this.renderList();
  }

  onRun() {
    if (!this.mounted) return;
    this.renderNotice();
    this.renderList();
  }

  noticeHtml() {
    const notices = [];
    const runs = this.ctx.runs();
    if (this.ctx.statusError()) {
      const stale = runs.length ? '当前显示的是上次成功获取的数据。' : '';
      notices.push(`<div class="notice error"><span><strong>连接中断：</strong>${esc(this.ctx.statusError())}。${stale}正在自动重试。</span><button class="btn ghost" type="button" data-rp-action="refresh">立即重试</button></div>`);
    }
    const runId = this.ctx.replayRunId();
    const detailState = runId ? this.ctx.getRunData(runId) : null;
    if (detailState?.status === 'error') {
      const stale = detailState.data ? '当前列表可能不是最新。' : '';
      notices.push(`<div class="notice error"><span><strong>运行详情刷新失败：</strong>${esc(detailState.error || '未知错误')}。${stale}</span><button class="btn ghost" type="button" data-rp-action="refresh">重试</button></div>`);
    } else if (detailState?.status === 'loading' && detailState.data) {
      notices.push('<div class="notice"><span><span class="spinner" aria-hidden="true"></span> 正在刷新对局列表…</span></div>');
    }
    return notices.join('');
  }

  renderNotice() {
    if (this.el?.notice) this.el.notice.innerHTML = this.noticeHtml();
  }

  renderList() {
    if (!this.mounted || !this.el?.list) return;
    const runs = this.ctx.runs();
    const runId = this.ctx.replayRunId();
    const run = runs.find((r) => r.runId === runId) || null;
    const detailState = runId ? this.ctx.getRunData(runId) : null;
    const detail = detailState?.data ?? null;

    const sig = JSON.stringify([
      runs.map((r) => [r.runId, r.status]).join('|'),
      runId,
      this.currentGameId,
      this.gameLoading,
      detailState?.status,
      detailState?.error ? String(detailState.error) : null,
      detail ? [detail.recentGames.length, detail.recentGames.map((g) => `${g.gameId}:${g.winnerSeat}:${g.truncated}`).join(',')] : null,
      this.ctx.statusError() ? String(this.ctx.statusError()) : null,
    ]);
    if (sig === this.lastListSig) return;
    this.lastListSig = sig;

    let html;
    let countText = '';
    if (!runs.length) {
      countText = '';
      if (this.ctx.statusLoading() && !this.ctx.statusError()) {
        html = '<div class="state compact"><span class="spinner" aria-hidden="true"></span><strong>正在加载运行列表…</strong></div>';
      } else if (this.ctx.statusError()) {
        html = '<div class="state compact error"><strong>无法获取运行列表</strong><span>请确认本地服务正在运行；页面会自动重试。</span></div>';
      } else {
        html = '<div class="state compact"><strong>尚无训练运行</strong><span>训练开始后，对局列表会显示在这里。</span></div>';
      }
    } else if (!run) {
      html = '<div class="state compact"><strong>未找到所选运行</strong><span>请刷新或选择其他运行。</span></div>';
    } else if (detail) {
      const games = detail.recentGames;
      countText = `最近 ${games.length} 局`;
      if (!games.length) {
        html = `<div class="state compact"><strong>该运行还没有可回放的对局</strong><span>完成一局训练后会自动出现在这里。当前所选运行：${esc(runDisplayLabel(run))}。</span></div>`;
      } else {
        html = games.map((game) => this.gameItemHtml(game, run)).join('');
      }
    } else if (detailState?.status === 'error') {
      html = `<div class="state compact error"><strong>无法加载对局列表</strong><span>${esc(detailState.error || '未知错误')}</span></div>`;
    } else {
      html = '<div class="state compact"><span class="spinner" aria-hidden="true"></span><strong>正在加载对局列表…</strong></div>';
    }
    this.el.count.textContent = countText;
    this.el.list.innerHTML = html;
  }

  gameItemHtml(game, run) {
    const outcome = outcomeFromSummary(game);
    const badges = [`<span class="badge ${esc(outcome.tone)}">${esc(outcome.badge)}</span>`];
    if (game.truncated && outcome.kind !== 'truncated') badges.push('<span class="badge warn">截断</span>');
    const selected = this.currentGameId && this.currentGameId === game.gameId;
    const title = [
      game.gameId,
      run ? `运行 ${run.runId}` : '',
      game.seed != null ? `种子 ${game.seed}` : '',
      game.file ? `记录 ${game.file}` : '',
    ].filter(Boolean).join('\n');
    return `<a class="game-item" href="#replay=${encodeURIComponent(game.gameId)}"${selected ? ' aria-current="true"' : ''} title="${esc(title)}">
      <span class="game-id">${esc(game.gameId)}</span>
      <span class="badge-row">${badges.join('')}</span>
      <span class="game-meta">
        <span>迭代 ${esc(fmtInt(game.iteration))}</span>
        <span>${esc(fmtInt(game.steps))} 步</span>
        <span>${esc(fmtInt(game.turns))} 回合</span>
      </span>
    </a>`;
  }

  // Called when a run is explicitly chosen for replay (selector change, the
  // dashboard "open replay" button, or a deep link settling on its run). If the
  // currently displayed game does not belong to the chosen run, clear it so the
  // viewer and the game list never disagree about the run.
  onRunChosen(runId) {
    const keep = !this.gameLoading && Boolean(this.currentGameId) && this.loadedGameRunId === runId;
    if (!keep) this.clearViewer();
  }

  clearViewer() {
    this.loadSeq += 1;
    this.gameLoading = false;
    this.gameError = null;
    this.loadedGameId = null;
    this.currentGameId = null;
    this.loadedGameRunId = null;
    if (this.spectator) {
      this.spectator.destroy();
      this.spectator = null;
    }
    if (this.el?.viewer) this.el.viewer.innerHTML = VIEWER_PLACEHOLDER;
    this.renderList();
  }

  async openGame(gameId, options = {}) {
    if (!this.mounted || !gameId) return;
    const id = String(gameId);
    const force = options.force === true;
    if (!force) {
      if (this.gameLoading && this.currentGameId === id) return;
      if (this.loadedGameId === id && this.currentGameId === id && !this.gameError) return;
    }
    this.currentGameId = id;
    this.gameError = null;
    this.gameLoading = true;
    this.loadedGameId = null;
    this.loadedGameRunId = null;
    if (this.spectator) {
      this.spectator.destroy();
      this.spectator = null;
    }
    const seq = ++this.loadSeq;
    this.renderList();
    this.el.viewer.innerHTML = `<div class="state"><span class="spinner" aria-hidden="true"></span><strong>正在加载并校验回放…</strong><span><code>${esc(id)}</code></span><span class="muted">训练对局会从 seed/history 重新校验整局随机序列，较大的回放需要一点时间。</span></div>`;
    try {
      const result = await apiGet(`/api/replay/${encodeURIComponent(id)}`);
      if (seq !== this.loadSeq) return;
      if (!result || typeof result !== 'object') throw new Error('回放响应为空');
      const record = result.record && typeof result.record === 'object' ? result.record : {};
      const timeline = Array.isArray(result.timeline) ? result.timeline : [];
      this.gameLoading = false;
      this.loadedGameId = id;
      this.loadedGameRunId = record.runId || null;
      this.gameError = null;
      this.showGame(id, result, record, timeline);
      this.syncRunFromRecord(record);
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.gameLoading = false;
      this.gameError = String(error?.message || error);
      this.showGameError(id, this.gameError);
    }
    this.renderList();
  }

  showGame(gameId, result, record, timeline) {
    if (this.spectator) {
      this.spectator.destroy();
      this.spectator = null;
    }
    this.el.viewer.innerHTML = '';
    const seatModels = Array.isArray(record.seatModels) ? record.seatModels : null;
    try {
      this.spectator = new Spectator(this.el.viewer, {
        record,
        timeline,
        gameId,
        seed: record.seed ?? result.seed,
        // Self-play training records store both seats in `seatModels`; show
        // each seat's model explicitly so the replay says who acted.
        modelA: record.modelA ?? seatModels?.[0] ?? record.model,
        modelB: record.modelB ?? seatModels?.[1] ?? record.model,
        autoPlay: true,
        showReplayLink: false,
      });
    } catch (error) {
      this.el.viewer.innerHTML = `<div class="state error"><strong>无法渲染回放</strong><span>${esc(error?.message || error)}</span></div>`;
    }
  }

  showGameError(gameId, message) {
    if (this.spectator) {
      this.spectator.destroy();
      this.spectator = null;
    }
    const rawUrl = `/api/game/${encodeURIComponent(gameId)}`;
    this.el.viewer.innerHTML = `<div class="state error">
      <strong>无法加载回放</strong>
      <span>${esc(message)}</span>
      <span class="mono">${esc(gameId)}</span>
      <span>请确认后端服务正在运行，且该对局仍然存在。</span>
      <div class="state-actions">
        <button class="btn" type="button" data-rp-action="retry-game">重试</button>
        <a class="btn ghost" href="${esc(rawUrl)}" target="_blank" rel="noopener">原始 JSON ↗</a>
        <button class="btn ghost" type="button" data-rp-action="refresh">刷新运行列表</button>
      </div>
    </div>`;
  }

  syncRunFromRecord(record) {
    const runId = record?.runId;
    if (!runId) return;
    if (this.ctx.runs().some((r) => r.runId === runId)) {
      if (this.ctx.replayRunId() !== runId) this.ctx.selectReplayRun(runId);
      this.pendingRunId = null;
    } else {
      this.pendingRunId = runId;
    }
  }
}
