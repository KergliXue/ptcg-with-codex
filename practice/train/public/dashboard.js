// Dashboard tab: real training metrics from /api/status + /api/run/:runId.
// Nothing is fabricated: missing fields render as "—" and every aggregate is
// derived from metrics rows returned by the backend.

import {
  aggregateMetrics,
  countActiveRuns,
  deriveThroughput,
  labelRuns,
  latestExtraMetrics,
  LATEST_EXTRA_LABELS,
} from './api.js';
import {
  basename,
  esc,
  fmtClock,
  fmtDateTime,
  fmtDec,
  fmtDurationMs,
  fmtInt,
  fmtPercent,
  fmtScalar,
  isActiveStatus,
  rateToPercent,
  statusLabel,
  statusTone,
  toMillis,
  toNum,
} from './util.js';

const HARDWARE_LABELS = {
  cpus: '逻辑核心',
  cpuModel: 'CPU 型号',
  platform: '平台',
  arch: '架构',
  totalMemGiB: '内存 (GiB)',
  bun: 'Bun',
  node: 'Node',
  gpu: 'GPU',
  hostname: '主机名',
};

const CONFIG_LABELS = {
  iterations: '计划迭代',
  gamesPerIter: '每迭代对局',
  maxSteps: '单局最大步数',
  epochs: '训练轮数 (epochs)',
  minibatch: '小批量',
  hidden: '隐藏层 1',
  hidden2: '隐藏层 2',
  lr: '学习率',
  entropyBeta: '熵系数',
  entropyBetaEnd: '熵系数终值',
  valueCoef: '价值损失系数',
  clip: 'PPO 裁剪',
  gamma: '折扣因子',
  checkpointEvery: '检查点间隔',
  concurrency: '配置并发',
  algorithm: '算法',
};

const MODEL_LABELS = {
  format: '格式',
  architecture: '结构',
  stateDim: '状态维度',
  actionDim: '动作维度',
  stateVersion: '状态版本',
  actionVersion: '动作版本',
  paramCount: '参数量',
};

const MANIFEST_LABELS = {
  format: '清单格式',
  runId: '运行 ID',
  label: '标签',
  seed: '种子',
  envVersion: '环境版本',
  workerProcesses: '训练进程',
  createdAt: '创建时间',
  updatedAt: '更新时间',
};

const KNOWN_CONFIG_KEYS = new Set(Object.keys(CONFIG_LABELS));
const KNOWN_HARDWARE_KEYS = new Set(Object.keys(HARDWARE_LABELS));
const KNOWN_MODEL_KEYS = new Set(Object.keys(MODEL_LABELS));
const KNOWN_MANIFEST_KEYS = new Set(Object.keys(MANIFEST_LABELS));

function decksText(run) {
  const decks = Array.isArray(run.decks) ? run.decks : [];
  const names = Array.isArray(run.deckNames) ? run.deckNames : [];
  if (!decks.length && !names.length) return '—';
  const label = (id) => `预设 ${String(id).padStart(2, '0')}`;
  if (decks.length === 2 && decks[0] === decks[1]) {
    const name = names[0] || names[1];
    return `${esc(label(decks[0]))} 镜像${name ? ` · ${esc(name)}` : ''}`;
  }
  if (decks.length) {
    return decks.map((id, i) => `${esc(label(id))}${names[i] ? ` · ${esc(names[i])}` : ''}`).join(' vs ');
  }
  return esc(names.join(' vs '));
}

function runElapsed(run) {
  const start = toMillis(run.startedAt);
  if (start == null) return '—';
  const active = isActiveStatus(run.status);
  const end = active ? Date.now() : (toMillis(run.updatedAt) ?? Date.now());
  if (end < start) return '—';
  return `${fmtDurationMs(end - start)}${active ? '（至当前）' : ''}`;
}

function kvRow(label, value, rawKey, valueTitle = '') {
  return `<div class="kv-row"><dt>${esc(label)}${rawKey ? ` <span class="raw-key">${esc(rawKey)}</span>` : ''}</dt><dd${valueTitle ? ` title="${esc(valueTitle)}"` : ''}>${value}</dd></div>`;
}

function kvEntries(source, labels, known, options = {}) {
  const rows = [];
  if (!source || typeof source !== 'object') return rows;
  for (const [key, label] of Object.entries(labels)) {
    if (source[key] === undefined) continue;
    if (options.skip?.includes(key)) continue;
    const value = source[key];
    let text;
    if (options.countKeys?.includes(key) && Array.isArray(value)) text = `${value.length} 项`;
    else text = fmtScalar(value);
    rows.push(kvRow(label, esc(text), key, typeof value === 'string' ? value : ''));
  }
  for (const [key, value] of Object.entries(source)) {
    if (known.has(key) || options.skip?.includes(key)) continue;
    if (value == null || typeof value === 'object') continue;
    rows.push(kvRow(key, esc(fmtScalar(value)), '原始字段', typeof value === 'string' ? value : ''));
  }
  return rows;
}

function chartSvg({ series, yMin = null, yMax = null, yFormat, height = 122 }) {
  const W = 320;
  const H = height;
  const pad = { l: 48, r: 10, t: 10, b: 22 };
  const points = series.flatMap((s) => s.points);
  if (!points.length) return '';
  const xs = points.map((p) => p.x);
  const rawMin = Math.min(...xs);
  const rawMax = Math.max(...xs);
  let x0 = rawMin;
  let x1 = rawMax;
  if (x0 === x1) {
    x0 -= 1;
    x1 += 1;
  }
  let lo = yMin != null ? yMin : Math.min(...points.map((p) => p.y));
  let hi = yMax != null ? yMax : Math.max(...points.map((p) => p.y));
  if (lo === hi) {
    if (lo === 0) {
      hi = 1;
    } else {
      const padY = Math.max(Math.abs(lo) * 0.1, 0.01);
      lo -= padY;
      hi += padY;
    }
  }
  const X = (x) => pad.l + ((x - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const Y = (y) => pad.t + (1 - (y - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const grid = [1, 0.5, 0].map((t) => {
    const value = lo + (hi - lo) * t;
    const y = Y(value);
    return `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/><text class="axis" x="${pad.l - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(yFormat(value))}</text>`;
  }).join('');
  const paths = series.map((s) => {
    const pts = s.points.slice().sort((a, b) => a.x - b.x);
    if (!pts.length) return '';
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ');
    const dots = pts.length <= 80
      ? pts.map((p) => `<circle class="dot ${s.tone}" cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="2"><title>${esc(s.name)} · 迭代 ${esc(p.x)} · ${esc(yFormat(p.y))}</title></circle>`).join('')
      : '';
    return `<path class="line ${s.tone}" d="${d}"/>${dots}`;
  }).join('');
  let xLabels;
  if (rawMin === rawMax) {
    xLabels = `<text class="axis" x="${(W / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">迭代 ${esc(rawMin)}</text>`;
  } else {
    xLabels = `<text class="axis" x="${pad.l}" y="${H - 6}" text-anchor="start">迭代 ${esc(rawMin)}</text><text class="axis" x="${W - pad.r}" y="${H - 6}" text-anchor="end">迭代 ${esc(rawMax)}</text>`;
  }
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join('、'))}">${grid}${paths}${xLabels}</svg>`;
}

function chartCard(title, series, options) {
  const usable = series.filter((s) => s.points.length);
  const legend = usable.map((s) => {
    const last = s.points[s.points.length - 1];
    return `<span><i class="swatch ${s.tone}"></i>${esc(s.name)} <b>${esc(options.yFormat(last.y))}</b></span>`;
  }).join('');
  const body = usable.length
    ? chartSvg({ ...options, series: usable })
    : `<div class="chart-empty">${esc(options.emptyText || '暂无可绘制数据')}</div>`;
  return `<article class="chart-card"><header><h3>${esc(title)}</h3>${legend ? `<div class="legend">${legend}</div>` : ''}</header>${body}</article>`;
}

function buildCharts(metrics) {
  const rows = metrics.map((m, i) => ({ m, x: m.iteration ?? i + 1 }));
  const seriesOf = (name, tone, field, transform = (v) => v) => ({
    name,
    tone,
    points: rows.filter((r) => r.m[field] != null).map((r) => ({ x: r.x, y: transform(r.m[field]) })),
  });
  const loss = chartCard('损失（每迭代）', [
    seriesOf('策略损失', 'mint', 'policyLoss'),
    seriesOf('价值损失', 'hot', 'valueLoss'),
  ], { yFormat: (v) => fmtDec(v, 4), emptyText: '尚无损失指标' });
  const entropy = chartCard('策略熵（每迭代）', [
    seriesOf('策略熵', 'ice', 'entropy'),
  ], { yFormat: (v) => fmtDec(v, 4), emptyText: '尚无熵指标' });
  const win = chartCard('每迭代胜率', [
    seriesOf('玩家席胜率', 'mint', 'winRateSeat1', rateToPercent),
    seriesOf('Codex 席胜率', 'hot', 'winRateSeat2', rateToPercent),
  ], {
    yMin: 0,
    yMax: 100,
    yFormat: (v) => `${Math.round(v)}%`,
    emptyText: '尚无已结束对局的胜率',
  });
  return { loss, entropy, win };
}

function metricsTableHtml(metrics) {
  if (!metrics.length) {
    return `<div class="state compact"><strong>本次运行尚未产生迭代指标</strong><span>训练完成第一轮迭代后，逐迭代表格会显示在这里。</span></div>`;
  }
  const total = metrics.length;
  const rows = metrics.map((m, i) => ({ m, seq: i + 1 })).slice(-40).reverse();
  const missingIteration = metrics.some((m) => m.iteration == null);
  const cell = (value, render) => (value == null || value === ''
    ? '<td class="dim">—</td>'
    : `<td>${esc(render(value))}</td>`);
  const body = rows.map(({ m, seq }) => {
    const iterationCell = m.iteration == null
      ? `<td class="iter dim" title="后端未提供迭代号，按 metrics 行序">#${seq}</td>`
      : `<td class="iter">${esc(fmtInt(m.iteration))}</td>`;
    return `<tr>
      ${iterationCell}
      ${cell(m.games, (v) => fmtInt(v))}
      ${cell(m.steps, (v) => fmtInt(v))}
      ${cell(m.policyLoss, (v) => fmtDec(v, 4))}
      ${cell(m.valueLoss, (v) => fmtDec(v, 4))}
      ${cell(m.entropy, (v) => fmtDec(v, 4))}
      ${cell(m.winRateSeat1, (v) => fmtPercent(v))}
      ${cell(m.winRateSeat2, (v) => fmtPercent(v))}
      ${cell(m.truncated, (v) => fmtInt(v))}
      ${m.checkpoint ? `<td class="mono">${esc(m.checkpoint)}</td>` : '<td class="dim">—</td>'}
      ${cell(m.seconds, (v) => fmtDec(v, 2))}
      ${m.timestamp ? `<td title="${esc(fmtDateTime(m.timestamp))}">${esc(fmtClock(m.timestamp))}</td>` : '<td class="dim">—</td>'}
    </tr>`;
  }).join('');
  const shown = rows.length;
  return `<div class="table-wrap" tabindex="0" aria-label="逐迭代指标表">
    <table class="metrics-table">
      <thead><tr>
        <th>迭代</th><th>对局</th><th>步数</th><th>策略损失</th><th>价值损失</th><th>熵</th>
        <th>玩家席胜率</th><th>Codex 席胜率</th><th>截断</th><th>检查点</th><th>用时 (秒)</th><th>时间</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>
  <p class="table-note">显示最近 ${shown} 条，共 ${total} 条迭代记录（新的在前）。胜率为该迭代内统计（已结束局数，含平局、不含截断）；${missingIteration ? '部分行缺少迭代号，以行序 #n 标注。' : '缺失字段显示为 —。'}</p>`;
}

function formatExtraValue(key, value) {
  if (value == null) return '—';
  if (['gamesFinished', 'avgTurns', 'games', 'steps', 'draws', 'seat1Wins', 'seat2Wins', 'epochs'].includes(key)) {
    return fmtInt(value);
  }
  if (key === 'avgSteps') return fmtDec(value, 2);
  if (key === 'meanReturnSeat1' || key === 'meanReturnSeat2') return fmtDec(value, 4);
  if (key === 'approxKL') return fmtDec(value, 6);
  if (key === 'clipFrac') return fmtDec(value, 5);
  if (key === 'gradNorm') return fmtDec(value, 4);
  if (key === 'lr') return String(value);
  if (key === 'entropyBeta') return fmtDec(value, 6);
  if (key === 'seconds') return fmtDec(value, 2);
  return fmtScalar(value);
}

function extrasHtml(latest) {
  if (!latest?.raw) return '';
  const pairs = [];
  for (const [key, label] of Object.entries(LATEST_EXTRA_LABELS)) {
    const value = latest[key];
    if (value != null) pairs.push({ key, label, value, extra: false });
  }
  for (const [key, value] of latestExtraMetrics(latest)) {
    pairs.push({ key, label: key, value, extra: true });
  }
  if (!pairs.length) return '';
  const rows = pairs.map(({ key, label, value, extra }) => kvRow(
    label,
    esc(formatExtraValue(key, value)),
    extra ? '原始字段' : key,
  )).join('');
  return `<details class="extras"><summary>最近迭代其他指标（${pairs.length} 项）</summary><dl class="kv">${rows}</dl></details>`;
}

function sortedCheckpoints(checkpoints) {
  return [...checkpoints].sort((a, b) => {
    const ai = a.iteration ?? -1;
    const bi = b.iteration ?? -1;
    if (ai !== bi) return bi - ai;
    return String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''));
  });
}

function checkpointsHtml(checkpoints, detailLoaded) {
  if (checkpoints.length) {
    const rows = sortedCheckpoints(checkpoints).map((cp) => {
      const file = cp.file ? basename(cp.file) : null;
      return `<div class="cp-row">
        <span class="cp-label">${esc(cp.label ?? '未命名')}</span>
        <span class="cp-iter">${cp.iteration != null ? `迭代 ${esc(cp.iteration)}` : '迭代 —'}</span>
        <span class="cp-time">${esc(fmtDateTime(cp.createdAt))}</span>
        ${file ? `<span class="cp-file" title="${esc(cp.file)}">${esc(file)}</span>` : ''}
      </div>`;
    }).join('');
    return `<div class="cp-list">${rows}</div>`;
  }
  return `<div class="state compact"><strong>尚无检查点</strong><span>${detailLoaded ? '该运行还没有保存检查点。' : '正在等待运行详情…'}</span></div>`;
}

function metadataHtml(run, detail) {
  const manifest = detail?.manifest ?? {};
  const hardware = { ...(run.hardware || {}), ...(manifest.hardware || {}) };
  const config = { ...(run.config || {}), ...(manifest.config || {}) };
  const model = manifest.model && typeof manifest.model === 'object' ? manifest.model : null;
  const hardwareRows = kvEntries(hardware, HARDWARE_LABELS, KNOWN_HARDWARE_KEYS);
  const configRows = kvEntries(config, CONFIG_LABELS, KNOWN_CONFIG_KEYS);
  const modelRows = model
    ? kvEntries(model, MODEL_LABELS, KNOWN_MODEL_KEYS, { countKeys: ['cardNames'] })
    : [];
  const manifestRows = kvEntries(manifest, MANIFEST_LABELS, KNOWN_MANIFEST_KEYS, {
    skip: ['decks', 'deckNames', 'config', 'hardware', 'model', 'checkpoints', 'latest', 'error'],
  });
  const panel = (title, rows, emptyText) => `<div class="panel">
    <div class="panel-head"><h3>${esc(title)}</h3></div>
    ${rows.length ? `<dl class="kv">${rows.join('')}</dl>` : `<p class="muted">${esc(emptyText || '后端未提供该部分数据。')}</p>`}
  </div>`;
  return `<div class="meta-grid">
    ${panel('硬件', hardwareRows, '运行未提供硬件信息。')}
    ${panel('训练配置', configRows, '运行未提供训练配置。')}
    ${panel('模型与版本', modelRows, detail ? '运行清单未提供模型信息。' : '运行详情加载后显示模型信息。')}
    ${panel('运行元数据', manifestRows, detail ? '运行清单未提供元数据。' : '运行详情加载后显示清单元数据。')}
  </div>`;
}

function kpiCard({ label, value, unit = '', sub = '', badge = '', tone = '', title = '' }) {
  // Do not print a unit after a missing value ("—局" reads like a broken number).
  const showUnit = Boolean(unit) && value !== '—';
  return `<article class="kpi${tone ? ` ${tone}` : ''}"${title ? ` title="${esc(title)}"` : ''}>
    <span class="kpi-label">${esc(label)}${badge ? ` <span class="badge idle tiny">${esc(badge)}</span>` : ''}</span>
    <strong class="kpi-value">${value}${showUnit ? `<small>${esc(unit)}</small>` : ''}</strong>
    ${sub ? `<span class="kpi-sub">${sub}</span>` : ''}
  </article>`;
}

export class Dashboard {
  constructor(root, ctx) {
    this.root = root;
    this.ctx = ctx;
    this.runOptionsSig = null;
    this.lastBodySig = '';
    this.mounted = false;
  }

  mount() {
    this.root.innerHTML = `<div class="page-head">
        <div>
          <p class="eyebrow">TRAINING MONITOR</p>
          <h1>训练仪表盘</h1>
          <p class="sub">本地训练运行的真实指标。所有数值来自后端 <code>/api/status</code> 与 <code>/api/run</code>，不含演示数据。</p>
        </div>
        <div class="page-actions">
          <label class="field-inline"><span>运行</span><select id="dash-run" aria-label="选择训练运行"></select></label>
          <button class="btn" type="button" id="dash-refresh">刷新</button>
        </div>
      </div>
      <div class="dash-subline">
        <span id="dash-fetched" class="dash-fetched">正在连接本地训练服务…</span>
        <span class="dash-auto">自动刷新 · 每 3 秒轮询</span>
      </div>
      <div id="dash-notice" class="notice-slot" aria-live="polite"></div>
      <div id="dash-body"></div>`;
    this.el = {
      run: this.root.querySelector('#dash-run'),
      refresh: this.root.querySelector('#dash-refresh'),
      fetched: this.root.querySelector('#dash-fetched'),
      notice: this.root.querySelector('#dash-notice'),
      body: this.root.querySelector('#dash-body'),
    };
    this.el.run.addEventListener('change', () => {
      this.ctx.selectDashboardRun(this.el.run.value);
    });
    this.el.refresh.addEventListener('click', () => this.manualRefresh());
    this.el.body.addEventListener('click', (event) => {
      const target = event.target.closest?.('[data-dash-action]');
      if (!target) return;
      if (target.dataset.dashAction === 'retry') {
        void this.ctx.refresh();
      } else if (target.dataset.dashAction === 'refresh') {
        void this.ctx.refresh();
      } else if (target.dataset.dashAction === 'open-replay') {
        event.preventDefault();
        this.ctx.openReplayForRun(target.dataset.run || '');
      }
    });
    this.mounted = true;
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

  updateRunSelect() {
    const runs = this.ctx.runs();
    const labels = labelRuns(runs);
    const sig = runs.map((r, i) => `${r.runId}\u0001${labels[i]}\u0001${r.status}`).join('\u0002');
    if (sig !== this.runOptionsSig) {
      this.el.run.innerHTML = runs.length
        ? runs.map((r, i) => `<option value="${esc(r.runId)}">${esc(labels[i])} · ${esc(statusLabel(r.status))}</option>`).join('')
        : '<option value="">（无运行）</option>';
      this.runOptionsSig = sig;
    }
    this.el.run.disabled = runs.length === 0;
    const selected = this.ctx.dashboardRunId();
    if (selected && runs.some((r) => r.runId === selected)) this.el.run.value = selected;
    else if (runs.length) this.el.run.value = runs[0].runId;
    else this.el.run.value = '';
  }

  onStatus() {
    if (!this.mounted) return;
    this.updateRunSelect();
    this.render();
  }

  onRun() {
    if (!this.mounted) return;
    this.render();
  }

  render() {
    const runs = this.ctx.runs();
    const statusError = this.ctx.statusError();
    const statusLoading = this.ctx.statusLoading();
    const statusLoadedAt = this.ctx.statusLoadedAt();
    const selectedId = this.ctx.dashboardRunId();
    const run = runs.find((r) => r.runId === selectedId) || null;
    const detailState = selectedId ? this.ctx.getRunData(selectedId) : null;
    const detail = detailState?.data ?? null;

    // Header fetched-at line (updated on every poll, outside the body cache).
    const parts = [];
    parts.push(statusLoadedAt ? `状态获取于 ${fmtClock(statusLoadedAt)}` : (statusLoading ? '正在获取状态…' : '状态尚未获取'));
    if (detailState?.loadedAt) parts.push(`运行详情获取于 ${fmtClock(detailState.loadedAt)}`);
    this.el.fetched.textContent = parts.join(' · ');

    const noticeHtml = this.noticeHtml(runs, statusError, run, detailState);
    this.el.notice.innerHTML = noticeHtml;

    let bodyHtml;
    if (!runs.length) {
      if (statusLoading && !statusError) {
        bodyHtml = `<div class="state"><span class="spinner" aria-hidden="true"></span><strong>正在连接本地训练服务…</strong><span>等待 /api/status 返回训练运行。</span></div>`;
      } else if (statusError) {
        bodyHtml = this.errorStateHtml('无法获取训练运行', statusError);
      } else {
        bodyHtml = `<div class="state"><strong>还没有训练运行</strong><span>启动一次训练后，运行会自动出现在这里。页面每 3 秒检查 <code>/api/status</code>。</span><button class="btn" type="button" data-dash-action="refresh">重新检查</button></div>`;
      }
    } else if (!run) {
      bodyHtml = `<div class="state"><strong>未找到所选运行</strong><span>所选运行可能已被删除，或运行列表尚未更新。</span><button class="btn" type="button" data-dash-action="refresh">刷新</button></div>`;
    } else {
      bodyHtml = this.bodyHtml(run, detailState, runs, detail);
    }

    const bodySig = this.buildBodySig({ runs, run, detailState, detail, statusError, statusLoading });
    if (bodySig !== this.lastBodySig) {
      this.el.body.innerHTML = bodyHtml;
      this.lastBodySig = bodySig;
    }
  }

  buildBodySig({ runs, run, detailState, detail, statusError, statusLoading }) {
    const latest = run?.latest;
    return JSON.stringify([
      runs.length,
      countActiveRuns(runs),
      run?.runId, run?.label, run?.status, run?.updatedAt, run?.totalGames, run?.totalSteps,
      run?.iterationsCompleted, run?.workerProcesses, run?.checkpoints?.length,
      run?.latest ? [
        run.latest.iteration, run.latest.timestamp, run.latest.totalGames, run.latest.totalSteps,
        run.latest.policyLoss, run.latest.valueLoss, run.latest.entropy, run.latest.truncated,
        run.latest.winRateSeat1, run.latest.winRateSeat2,
      ] : null,
      detailState?.status, detailState?.error ? String(detailState.error) : null,
      detail ? [detail.metrics.length, detail.checkpoints.length, detail.recentGames.length, detail.manifest?.updatedAt ?? null, detail.metrics.at(-1)?.timestamp ?? null] : null,
      statusError ? String(statusError) : null,
      statusLoading,
    ]);
  }

  noticeHtml(runs, statusError, run, detailState) {
    const notices = [];
    if (statusError) {
      const stale = runs.length
        ? `当前显示的是上次成功获取的数据${this.ctx.statusLoadedAt() ? `（${fmtClock(this.ctx.statusLoadedAt())}）` : ''}。`
        : '尚未获取到运行数据。';
      notices.push(`<div class="notice error"><span><strong>连接中断：</strong>${esc(statusError)}。${esc(stale)}正在自动重试。</span><button class="btn ghost" type="button" data-dash-action="retry">立即重试</button></div>`);
    }
    if (run && detailState?.status === 'error') {
      const stale = detailState.data
        ? `当前显示的是上次成功获取的运行详情${detailState.loadedAt ? `（${fmtClock(detailState.loadedAt)}）` : ''}。`
        : '无法加载该运行的逐迭代指标、检查点与对局列表。';
      notices.push(`<div class="notice error"><span><strong>运行详情刷新失败：</strong>${esc(detailState.error || '未知错误')}。${esc(stale)}</span><button class="btn ghost" type="button" data-dash-action="retry">重试</button></div>`);
    } else if (run && detailState?.status === 'loading' && detailState.data) {
      notices.push('<div class="notice"><span><span class="spinner" aria-hidden="true"></span> 正在刷新运行详情…</span></div>');
    }
    return notices.join('');
  }

  errorStateHtml(title, message) {
    return `<div class="state error">
      <strong>${esc(title)}</strong>
      <span>${esc(message)}</span>
      <span>请确认本地服务 <code>bun practice/train/viewer.mjs</code> 正在运行；页面会继续自动重试。</span>
      <button class="btn" type="button" data-dash-action="retry">立即重试</button>
    </div>`;
  }

  bodyHtml(run, detailState, runs, detail) {
    const latest = run.latest ?? (detail?.metrics?.length ? detail.metrics[detail.metrics.length - 1] : null);
    const manifest = detail?.manifest ?? {};
    const config = { ...(run.config || {}), ...(manifest.config || {}) };
    const agg = detail ? aggregateMetrics(detail.metrics) : null;
    const detailsReady = detailState?.status === 'ready' || (detailState?.status === 'error' && !!detail);
    const detailsLoading = !detail && detailState?.status !== 'error';
    const detailsError = !detail && detailState?.status === 'error';
    const activeRuns = countActiveRuns(runs);
    const tp = deriveThroughput(run, latest, detail?.metrics || []);
    const checkpoints = detail ? detail.checkpoints : run.checkpoints;
    const checkpointsLoaded = !!detail;

    const aggGames = agg?.games ?? null;
    const aggComplete = agg && run.totalGames != null && aggGames === run.totalGames;
    const aggScope = agg
      ? (aggComplete ? `汇总全部 ${agg.iterations} 次迭代` : `汇总已加载 ${agg.iterations} 次迭代`)
      : '';
    const rateBadge = agg ? '已加载汇总' : '最近迭代';
    const win1 = agg ? agg.winRateSeat1 : latest?.winRateSeat1;
    const win2 = agg ? agg.winRateSeat2 : latest?.winRateSeat2;
    const win1Sub = agg
      ? `${aggScope} · 已结束 ${fmtInt(agg.gamesFinished)} 局 · 最近迭代 ${fmtPercent(latest?.winRateSeat1)}`
      : (latest ? `最近迭代${latest.gamesFinished != null ? ` · 已结束 ${fmtInt(latest.gamesFinished)} 局` : ''}` : '尚无迭代指标');
    const win2Sub = agg
      ? `${aggScope} · 已结束 ${fmtInt(agg.gamesFinished)} 局 · 最近迭代 ${fmtPercent(latest?.winRateSeat2)}`
      : (latest ? `最近迭代${latest.gamesFinished != null ? ` · 已结束 ${fmtInt(latest.gamesFinished)} 局` : ''}` : '尚无迭代指标');
    const truncValue = agg ? agg.truncated : latest?.truncated;
    const truncSub = agg
      ? `${aggScope} · 最近迭代 ${fmtInt(latest?.truncated)} 局`
      : (latest ? `最近迭代${latest.draws != null ? ` · 平局 ${fmtInt(latest.draws)} 局` : ''}` : '尚无迭代指标');
    const latestIteration = latest?.iteration;
    const planned = toNum(config.iterations);
    const iterationsValue = run.iterationsCompleted ?? latest?.iteration;
    const sortedCps = sortedCheckpoints(checkpoints);
    const latestCp = sortedCps[0] ?? null;

    const overview = `<section class="panel overview">
      <div class="overview-head">
        <div class="overview-title">
          <h2>${esc(run.label)}</h2>
          <span class="badge ${statusTone(run.status)}">${esc(statusLabel(run.status))}</span>
          ${run.label !== run.runId ? `<span class="mono overview-runid">${esc(run.runId)}</span>` : ''}
        </div>
        <a class="btn ghost" href="#replay" data-dash-action="open-replay" data-run="${esc(run.runId)}">查看对局回放 →</a>
      </div>
      <dl class="overview-grid">
        <div class="meta-item"><dt>卡组</dt><dd>${decksText(run)}</dd></div>
        <div class="meta-item"><dt>开始时间</dt><dd>${esc(fmtDateTime(run.startedAt))}</dd></div>
        <div class="meta-item"><dt>最近更新</dt><dd>${esc(fmtDateTime(run.updatedAt))}</dd></div>
        <div class="meta-item"><dt>已运行</dt><dd>${esc(runElapsed(run))}</dd></div>
        <div class="meta-item"><dt>训练进程</dt><dd>${run.workerProcesses == null ? '—' : `${esc(fmtInt(run.workerProcesses))} 个`} · 活跃运行 ${activeRuns} / ${runs.length}</dd></div>
        <div class="meta-item"><dt>最近迭代</dt><dd>${latestIteration != null ? `#${esc(latestIteration)}${latest?.timestamp ? ` · ${esc(fmtDateTime(latest.timestamp))}` : ''}` : '尚无迭代指标'}</dd></div>
      </dl>
    </section>`;

    const kpis = [
      kpiCard({
        label: '训练迭代',
        value: esc(fmtInt(iterationsValue)),
        unit: planned != null ? `/ ${fmtInt(planned)}` : '',
        sub: latestIteration != null ? `最近上报迭代 #${esc(latestIteration)}` : '尚无迭代指标',
        title: '已完成迭代数（来自后端 iterationsCompleted）',
      }),
      kpiCard({
        label: '总对局',
        value: esc(fmtInt(run.totalGames)),
        unit: '局',
        sub: latest ? `最近迭代 ${esc(fmtInt(latest.games))} 局` : '尚无迭代指标',
      }),
      kpiCard({
        label: '总步数',
        value: esc(fmtInt(run.totalSteps)),
        unit: '步',
        sub: latest ? `最近迭代 ${esc(fmtInt(latest.steps))} 步` : '尚无迭代指标',
      }),
      kpiCard({
        label: '并发 / 进程',
        value: run.workerProcesses == null ? '—' : esc(fmtInt(run.workerProcesses)),
        unit: '进程',
        sub: `活跃运行 ${activeRuns} / ${runs.length} 个${config.concurrency != null ? ` · 配置并发 ${esc(config.concurrency)}` : ''}`,
        title: 'workerProcesses 来自运行清单；活跃运行按运行状态统计',
      }),
      kpiCard({
        label: '对局吞吐',
        value: esc(fmtDec(tp.gamesPerSecond, 3)),
        unit: '局/秒',
        sub: tp.basis ? `来源：${esc(tp.basis)}` : '后端未提供，且无法从时间戳推导',
      }),
      kpiCard({
        label: '步数吞吐',
        value: esc(fmtDec(tp.stepsPerSecond, 1)),
        unit: '步/秒',
        sub: tp.basis ? `来源：${esc(tp.basis)}` : '后端未提供，且无法从时间戳推导',
      }),
      kpiCard({
        label: '策略损失',
        value: esc(fmtDec(latest?.policyLoss, 4)),
        sub: latestIteration != null ? `最近迭代 #${esc(latestIteration)}` : '尚无迭代指标',
      }),
      kpiCard({
        label: '价值损失',
        value: esc(fmtDec(latest?.valueLoss, 4)),
        sub: latestIteration != null ? `最近迭代 #${esc(latestIteration)}` : '尚无迭代指标',
      }),
      kpiCard({
        label: '策略熵',
        value: esc(fmtDec(latest?.entropy, 4)),
        sub: latestIteration != null ? `最近迭代 #${esc(latestIteration)}` : '尚无迭代指标',
      }),
      kpiCard({
        label: '玩家席胜率',
        value: esc(fmtPercent(win1)),
        badge: latest || agg ? rateBadge : '',
        sub: esc(win1Sub),
        tone: 'tone-seat1',
        title: '训练自对弈统计，不等同于独立强度评估',
      }),
      kpiCard({
        label: 'Codex 席胜率',
        value: esc(fmtPercent(win2)),
        badge: latest || agg ? rateBadge : '',
        sub: esc(win2Sub),
        tone: 'tone-seat2',
        title: '训练自对弈统计，不等同于独立强度评估',
      }),
      kpiCard({
        label: '截断局数',
        value: esc(fmtInt(truncValue)),
        unit: '局',
        badge: latest || agg ? rateBadge : '',
        sub: esc(truncSub),
        title: '达到单局最大步数的对局；截断不记为平局',
      }),
      kpiCard({
        label: '检查点',
        value: esc(fmtInt(checkpoints.length)),
        unit: '个',
        sub: latestCp
          ? `最新 ${esc(latestCp.label ?? '未命名')}${latestCp.iteration != null ? `（迭代 ${esc(latestCp.iteration)}）` : ''}`
          : (checkpointsLoaded ? '该运行尚无检查点' : '正在等待运行详情…'),
      }),
    ].join('');

    const kpiSection = `<section class="section">
      <div class="kpi-grid">${kpis}</div>
      <p class="kpi-note">
        ${agg ? `胜率与截断的主值为${esc(aggScope)}（${esc(fmtInt(agg.gamesFinished))} 局已结束样本${aggComplete ? '' : '，可能未覆盖全部迭代'}）；` : ''}
        损失、熵、吞吐为最近一次迭代上报值。训练对局统计不等同于独立强度评估，不代表对局强度结论。
      </p>
      ${extrasHtml(latest)}
    </section>`;

    let detailHtml;
    if (detailsError) {
      detailHtml = `<div class="state error"><strong>无法加载逐迭代指标</strong><span>${esc(detailState.error || '未知错误')}</span><button class="btn" type="button" data-dash-action="retry">重试</button></div>`;
    } else if (detailsLoading) {
      detailHtml = `<div class="state"><span class="spinner" aria-hidden="true"></span><strong>正在加载逐迭代指标…</strong><span>从 /api/run/${esc(run.runId)} 获取 metrics、checkpoints 与 recentGames。</span></div>`;
    } else {
      const charts = buildCharts(detail.metrics);
      detailHtml = `<div class="chart-grid">${charts.loss}${charts.entropy}${charts.win}</div>
        <div class="table-block">${metricsTableHtml(detail.metrics)}</div>`;
    }

    const chartsSection = `<section class="section">
      <div class="section-head">
        <h2>逐迭代趋势</h2>
        <span class="sub">按后端 metrics 记录绘制；只绘制已上报的点，不补值。胜率为各迭代内统计，不是累计曲线。</span>
      </div>
      ${detailHtml}
    </section>`;

    const cpSection = `<section class="section">
      <div class="section-head">
        <h2>检查点版本</h2>
        <span class="sub">训练早期 / 短训练过程中保存的模型快照，按迭代编号列出；未做独立强度评估，不标注强弱。</span>
      </div>
      ${checkpointsHtml(checkpoints, checkpointsLoaded)}
    </section>`;

    const metaSection = `<section class="section">
      <div class="section-head">
        <h2>硬件、配置与模型</h2>
        <span class="sub">来自运行清单与状态；保留原始字段名以便核对。</span>
      </div>
      ${metadataHtml(run, detail)}
    </section>`;

    return `${overview}${kpiSection}${chartsSection}${cpSection}${metaSection}`;
  }
}
