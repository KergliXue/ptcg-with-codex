// Exhibition tab: pick two runs/models and ask the backend to play a fresh
// 01-mirror game. The result is a complete timeline that is animated locally
// (parsed once; polling never re-fetches or re-renders the timeline).

import { apiGet, labelRuns, runDisplayLabel } from './api.js';
import { esc, isActiveStatus, safeStorageGet, safeStorageSet } from './util.js';
import { Spectator } from './spectator.js';

const KEY_A = 'ryuu-train-exhibition-a';
const KEY_B = 'ryuu-train-exhibition-b';

export class Exhibition {
  constructor(root, ctx) {
    this.root = root;
    this.ctx = ctx;
    this.runs = [];
    this.optionsSig = null;
    this.a = safeStorageGet(KEY_A) || null;
    this.b = safeStorageGet(KEY_B) || null;
    this.busy = false;
    this.busyStart = 0;
    this.busyTimer = null;
    this.spectator = null;
    this.mounted = false;
  }

  mount() {
    this.root.innerHTML = `<div class="page-head">
        <div>
          <p class="eyebrow">MODEL EXHIBITION</p>
          <h1>模型对展</h1>
          <p class="sub">让两个训练运行（模型）各执一席，以预设 01 镜像完成一局。对局完成后自动播放，可暂停、逐步查看或调速。</p>
        </div>
      </div>
      <div class="panel setup-panel">
        <div class="panel-head">
          <h2>开始一局 01 镜像对展</h2>
          <span class="sub">模型 A 执席位 1（玩家），模型 B 执席位 2（Codex）；后端使用各自运行开始对局时的最新可用检查点。</span>
        </div>
        <div class="setup-grid">
          <label class="field"><span>模型 A · 席位 1（玩家）</span><select id="ex-a" aria-label="模型 A 的运行"></select></label>
          <label class="field"><span>模型 B · 席位 2（Codex）</span><select id="ex-b" aria-label="模型 B 的运行"></select></label>
          <label class="field"><span>种子（可选）</span><input id="ex-seed" type="text" maxlength="200" placeholder="留空由后端生成" autocomplete="off" spellcheck="false"></label>
          <button class="btn primary" type="button" id="ex-start">开始新对局</button>
        </div>
        <div class="setup-hint" id="ex-hint" aria-live="polite"></div>
        <div class="busy-line" id="ex-busy" hidden><span class="spinner" aria-hidden="true"></span><span>正在生成对局并校验回放…</span><span id="ex-busy-elapsed" class="mono"></span></div>
        <div class="notice-slot" id="ex-notice" aria-live="polite"></div>
      </div>
      <div class="section-head">
        <h2>对局观看</h2>
        <span class="sub">棋盘按 seats 1/2 的各自视角渲染；日志可切换玩家 / Codex 视角。</span>
      </div>
      <div id="ex-viewer" class="viewer-slot">
        <div class="state">
          <strong>还没有对局</strong>
          <span>选择模型 A 与模型 B 后点击「开始新对局」。生成的原始对局记录可在观看区打开或下载。</span>
        </div>
      </div>`;
    this.el = {
      a: this.root.querySelector('#ex-a'),
      b: this.root.querySelector('#ex-b'),
      seed: this.root.querySelector('#ex-seed'),
      start: this.root.querySelector('#ex-start'),
      hint: this.root.querySelector('#ex-hint'),
      busy: this.root.querySelector('#ex-busy'),
      busyElapsed: this.root.querySelector('#ex-busy-elapsed'),
      notice: this.root.querySelector('#ex-notice'),
      viewer: this.root.querySelector('#ex-viewer'),
    };
    this.el.a.addEventListener('change', () => {
      this.a = this.el.a.value;
      this.persist();
      this.refreshHint();
    });
    this.el.b.addEventListener('change', () => {
      this.b = this.el.b.value;
      this.persist();
      this.refreshHint();
    });
    this.el.start.addEventListener('click', () => { void this.start(); });
    this.el.notice.addEventListener('click', (event) => {
      const target = event.target.closest?.('[data-ex-action]');
      if (!target) return;
      if (target.dataset.exAction === 'start') void this.start();
      else if (target.dataset.exAction === 'refresh') void this.ctx.refresh();
    });
    this.mounted = true;
    this.sync();
  }

  persist() {
    if (this.a) safeStorageSet(KEY_A, this.a);
    if (this.b) safeStorageSet(KEY_B, this.b);
  }

  onStatus() {
    if (!this.mounted) return;
    this.sync();
  }

  sync() {
    const runs = this.ctx.runs();
    this.runs = runs;
    const labels = labelRuns(runs);
    const sig = runs.map((r, i) => `${r.runId}\u0001${labels[i]}`).join('\u0002');
    if (sig !== this.optionsSig) {
      this.optionsSig = sig;
      const options = runs.length
        ? runs.map((r, i) => `<option value="${esc(r.runId)}">${esc(labels[i])}</option>`).join('')
        : '<option value="">（无运行）</option>';
      this.el.a.innerHTML = options;
      this.el.b.innerHTML = options;
    }
    const ids = new Set(runs.map((r) => r.runId));
    const active = runs.filter((r) => isActiveStatus(r.status));
    const pool = active.length ? active : runs;
    const defA = pool[0]?.runId ?? '';
    const defB = pool[1]?.runId ?? pool[0]?.runId ?? '';
    let changed = false;
    if (!ids.has(this.a)) {
      this.a = defA;
      changed = true;
    }
    if (!ids.has(this.b)) {
      this.b = defB;
      changed = true;
    }
    if (changed) this.persist();
    this.el.a.value = runs.length ? (this.a || '') : '';
    this.el.b.value = runs.length ? (this.b || '') : '';
    this.refreshHint();
    this.updateControls();
  }

  selectedRuns() {
    const runA = this.runs.find((r) => r.runId === this.a) || null;
    const runB = this.runs.find((r) => r.runId === this.b) || null;
    return { runA, runB };
  }

  latestCheckpoint(run) {
    const checkpoints = Array.isArray(run?.checkpoints) ? [...run.checkpoints] : [];
    checkpoints.sort((x, y) => (y.iteration ?? -1) - (x.iteration ?? -1));
    return checkpoints[0] || null;
  }

  canStart() {
    if (this.busy) return false;
    const { runA, runB } = this.selectedRuns();
    if (!runA || !runB) return false;
    return Boolean(this.latestCheckpoint(runA) && this.latestCheckpoint(runB));
  }

  refreshHint() {
    if (!this.el?.hint) return;
    this.el.hint.innerHTML = this.hintHtml();
    this.updateControls();
  }

  hintHtml() {
    const runs = this.runs;
    if (this.ctx.statusLoading() && !runs.length) {
      return '<span class="muted">正在加载运行列表…</span>';
    }
    if (!runs.length) {
      if (this.ctx.statusError()) {
        return `<span class="warn-text">无法获取运行列表：${esc(this.ctx.statusError())}。页面会自动重试。</span>`;
      }
      return '<span class="muted">尚无训练运行，无法开始对展。训练启动并产生检查点后，这里会自动出现可选的运行。</span>';
    }
    const { runA, runB } = this.selectedRuns();
    if (!runA || !runB) return '<span class="muted">请选择模型 A 与模型 B。</span>';
    const deckName = runs.flatMap((r) => r.deckNames || []).find(Boolean);
    const parts = [];
    parts.push(`<span>对展卡组：预设 01 镜像${deckName ? ` · ${esc(deckName)}` : ''}（后端固定使用 01 镜像，先手由游戏规则决定）。</span>`);
    const describe = (run, side) => {
      const cp = this.latestCheckpoint(run);
      const cpText = cp
        ? `使用最新可用检查点 <b>${esc(cp.label ?? '未命名')}</b>${cp.iteration != null ? `（迭代 ${esc(cp.iteration)}）` : ''}`
        : '<span class="warn-text">尚无检查点</span>';
      return `${side}「${esc(runDisplayLabel(run))}」${cpText}`;
    };
    parts.push(`<span>${describe(runA, '模型 A')}；${describe(runB, '模型 B')}。</span>`);
    const missing = [runA, runB].filter((run) => !this.latestCheckpoint(run));
    if (missing.length) {
      parts.push(`<span class="warn-text">${missing.map((r) => `「${esc(runDisplayLabel(r))}」`).join('、')}尚无检查点，暂时无法开始对展；训练保存检查点后会自动可用。</span>`);
    }
    if (this.ctx.statusError()) {
      parts.push(`<span class="warn-text">运行列表刷新失败（${esc(this.ctx.statusError())}），当前检查点信息可能已过期。</span>`);
    }
    parts.push('<span class="muted">对局由后端同步生成，可能需要数秒；完成后自动播放。检查点可能来自训练早期，仅用于对局观察，不代表最终强度。</span>');
    return parts.join(' ');
  }

  updateControls() {
    if (!this.el?.start) return;
    const canStart = this.canStart();
    this.el.start.disabled = !canStart;
    this.el.start.textContent = this.busy ? '对局进行中…' : '开始新对局';
    const runsAvailable = this.runs.length > 0;
    this.el.a.disabled = this.busy || !runsAvailable;
    this.el.b.disabled = this.busy || !runsAvailable;
    this.el.seed.disabled = this.busy;
    this.el.busy.hidden = !this.busy;
  }

  tickBusy() {
    if (!this.busy || !this.el?.busyElapsed) return;
    const seconds = Math.max(0, Math.floor((Date.now() - this.busyStart) / 1000));
    this.el.busyElapsed.textContent = seconds ? `已等待 ${seconds} 秒` : '';
  }

  showError(html) {
    this.el.notice.innerHTML = `<div class="notice error"><span>${html}</span></div>`;
  }

  clearNotice() {
    this.el.notice.innerHTML = '';
  }

  async start() {
    if (this.busy) return;
    const { runA, runB } = this.selectedRuns();
    if (!runA || !runB) {
      this.showError('请先选择模型 A 与模型 B。');
      return;
    }
    if (!this.canStart()) {
      this.showError('所选运行尚未保存检查点，或运行列表尚未就绪。请等待训练保存检查点后重试。');
      return;
    }
    const params = new URLSearchParams({ runA: runA.runId, runB: runB.runId });
    const seed = this.el.seed.value.trim();
    if (seed) params.set('seed', seed);
    this.busy = true;
    this.busyStart = Date.now();
    this.clearNotice();
    this.updateControls();
    this.tickBusy();
    this.busyTimer = setInterval(() => this.tickBusy(), 250);
    try {
      const result = await apiGet(`/api/exhibition/new?${params.toString()}`);
      if (!result || typeof result !== 'object') throw new Error('后端返回为空');
      const gameId = result.gameId || result.record?.gameId || '';
      if (!gameId) throw new Error('响应缺少 gameId');
      this.showGame(result, gameId);
      this.clearNotice();
    } catch (error) {
      const message = error?.message || String(error);
      this.showError(`开始新对局失败：${esc(message)} <button class="btn ghost" type="button" data-ex-action="start">重试</button>`);
    } finally {
      this.busy = false;
      clearInterval(this.busyTimer);
      this.busyTimer = null;
      this.updateControls();
    }
  }

  showGame(result, gameId) {
    if (this.spectator) {
      this.spectator.destroy();
      this.spectator = null;
    }
    this.el.viewer.innerHTML = '';
    const timeline = Array.isArray(result.timeline) ? result.timeline : [];
    try {
      this.spectator = new Spectator(this.el.viewer, {
        record: result.record && typeof result.record === 'object' ? result.record : {},
        timeline,
        gameId,
        seed: result.seed ?? result.record?.seed,
        modelA: result.modelA ?? result.record?.modelA,
        modelB: result.modelB ?? result.record?.modelB,
        autoPlay: true,
        showReplayLink: true,
      });
    } catch (error) {
      this.el.viewer.innerHTML = `<div class="state error"><strong>无法渲染对局</strong><span>${esc(error?.message || error)}</span></div>`;
      return;
    }
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => {
      this.el.viewer.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    });
  }
}
