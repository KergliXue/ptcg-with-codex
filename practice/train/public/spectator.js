// Shared game spectator: renders the per-seat Match.view boards, the action
// bar and the playback controls for both the exhibition and replay tabs.
//
// Timeline items are { step, seat, action, actionLabel, turn, views: {1, 2},
// final? }. Each `views[seat]` is Match.view(seat) from that seat's own
// perspective, so the full board for seat 1 comes from views[1].me and the
// full board for seat 2 comes from views[2].me (never from name matching).

import {
  bridgeLabel,
  esc,
  fmtInt,
  modelLabel,
  normalizeSeat,
  phaseLabel,
  resolveOutcome,
  safeFileName,
  seatLabel,
  toNum,
} from './util.js';

const SPEEDS = [0.5, 1, 2, 4, 8];
const BASE_DELAY = 800;
const LOG_LIMIT = 10;

function emptySlot(active) {
  return `<div class="mon empty${active ? ' active' : ''}"><span class="mon-name">空</span></div>`;
}

function slotHtml(slot, active = false) {
  if (!slot) return emptySlot(active);
  const hp = toNum(slot.hp);
  const damage = toNum(slot.damage);
  const remaining = hp != null && damage != null ? Math.max(0, hp - damage) : null;
  const pct = hp != null && hp > 0 && remaining != null
    ? Math.max(0, Math.min(100, (remaining / hp) * 100))
    : 0;
  const low = hp != null && remaining != null && remaining <= hp / 3;
  const conditions = Array.isArray(slot.conditions) ? slot.conditions.filter(Boolean) : [];
  const stack = Array.isArray(slot.stack) ? slot.stack : [];
  const title = stack.length ? `附着：${stack.join('、')}` : '';
  return `<div class="mon${active ? ' active' : ''}${low ? ' low' : ''}" title="${esc(title)}">
    <div class="mon-name">${esc(slot.key || '未知卡牌')}</div>
    <div class="mon-stats">
      <span class="hp">HP <b>${remaining == null ? '—' : esc(remaining)}</b>${hp != null ? `<small>/${esc(hp)}</small>` : ''}</span>
      <span class="dmg">伤害 <b>${damage == null ? '—' : esc(damage)}</b></span>
    </div>
    <div class="hpbar" aria-hidden="true"><i style="width:${pct.toFixed(1)}%"></i></div>
    ${conditions.length ? `<div class="mon-conds">${conditions.map((c) => `<span class="cond">${esc(c)}</span>`).join('')}</div>` : ''}
    ${stack.length > 1 ? `<div class="mon-stack">附着 ${stack.length - 1}</div>` : ''}
  </div>`;
}

function viewsOf(item) {
  const raw = item?.views;
  if (!raw || typeof raw !== 'object') return null;
  const one = raw[1] ?? raw['1'] ?? null;
  const two = raw[2] ?? raw['2'] ?? null;
  if (!one && !two) return null;
  return { 1: one, 2: two };
}

function recordViews(record) {
  for (const candidate of [record?.views, record?.finalViews, record?.final?.views]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const one = candidate[1] ?? candidate['1'] ?? null;
    const two = candidate[2] ?? candidate['2'] ?? null;
    if (one || two) return { 1: one, 2: two };
  }
  return null;
}

function boardFor(views, seat) {
  const own = views?.[seat];
  if (own?.me) return { board: own.me, own: true };
  const otherView = views?.[seat === 1 ? 2 : 1];
  if (otherView?.other) return { board: otherView.other, own: false };
  return null;
}

function pile(label, value, title = '') {
  const shown = Array.isArray(value) ? value.length : (toNum(value) ?? null);
  return `<span class="pile"${title ? ` title="${esc(title)}"` : ''}>${esc(label)} <b>${shown == null ? '—' : esc(shown)}</b></span>`;
}

export class Spectator {
  constructor(container, options = {}) {
    this.container = container;
    this.opts = options;
    this.record = options.record && typeof options.record === 'object' ? options.record : {};
    this.timeline = Array.isArray(options.timeline) ? options.timeline : [];
    this.gameId = options.gameId || this.record.gameId || '';
    this.index = 0;
    this.playing = false;
    this.speed = 1;
    this.logSeat = 1;
    this.timer = null;
    this.noticeTimer = null;
    this.downloading = false;
    this.standalone = options.standalone === true;
    // A standalone export has no server behind it: hide server-only actions.
    this.rawUrl = !this.standalone && this.gameId ? `/api/game/${encodeURIComponent(this.gameId)}` : null;
    this.fallbackViews = recordViews(this.record);
    this.onClick = this.handleClick.bind(this);
    this.onInput = this.handleInput.bind(this);
    this.onChange = this.handleChange.bind(this);
    this.mount();
    if (options.autoPlay !== false && this.timeline.length > 1) this.play();
  }

  destroy() {
    clearTimeout(this.timer);
    clearTimeout(this.noticeTimer);
    this.timer = null;
    this.playing = false;
  }

  mount() {
    const rawLink = this.rawUrl
      ? `<a class="btn ghost" href="${esc(this.rawUrl)}" target="_blank" rel="noopener">原始 JSON ↗</a>
         <button class="btn ghost" type="button" data-spec="download">下载 JSON</button>`
      : '';
    const exportLink = !this.standalone && this.gameId
      ? `<a class="btn ghost" href="/api/export/${encodeURIComponent(this.gameId)}" download="${esc(safeFileName(this.gameId, 'game'))}.html" title="把这一局导出为可离线打开的单文件 HTML 回放">导出单文件 HTML ⬇</a>`
      : '';
    const replayLink = this.gameId && this.opts.showReplayLink !== false
      ? `<a class="btn ghost" href="#replay=${encodeURIComponent(this.gameId)}">在回放页打开</a>`
      : '';
    const actions = [rawLink, exportLink, replayLink].filter(Boolean).join('');
    const speedOptions = SPEEDS.map((speed) => `<option value="${speed}"${speed === 1 ? ' selected' : ''}>${speed}×</option>`).join('');
    this.container.innerHTML = `<div class="spectator" data-spec="root">
      <div class="spec-head">
        <dl class="spec-meta">${this.metaHtml()}</dl>
        ${actions ? `<div class="spec-actions">${actions}</div>` : ''}
      </div>
      <div class="notice spec-notice" data-spec="notice" hidden></div>
      <div data-spec="result"></div>
      <div class="playback" role="group" aria-label="回放控制">
        <button class="btn icon" type="button" data-spec="first" title="回到开头" aria-label="回到开头">⏮</button>
        <button class="btn" type="button" data-spec="prev">上一步</button>
        <button class="btn primary" type="button" data-spec="toggle">播放</button>
        <button class="btn" type="button" data-spec="next">下一步</button>
        <button class="btn icon" type="button" data-spec="last" title="跳到末尾" aria-label="跳到末尾">⏭</button>
        <label class="speed">速度 <select data-spec="speed" aria-label="播放速度">${speedOptions}</select></label>
        <input type="range" data-spec="scrub" min="0" max="${Math.max(0, this.timeline.length - 1)}" step="1" value="0" aria-label="时间线位置">
        <span class="step-readout" data-spec="readout">0 / ${this.timeline.length}</span>
      </div>
      <div class="action-bar" data-spec="action"></div>
      <div class="board" data-spec="board"></div>
      <section class="log-panel" aria-label="最近日志">
        <div class="log-head">
          <h3>最近日志</h3>
          <div class="seg" role="group" aria-label="日志视角">
            <button type="button" data-spec="logseat" data-seat="1" aria-pressed="true">玩家视角</button>
            <button type="button" data-spec="logseat" data-seat="2" aria-pressed="false">Codex 视角</button>
          </div>
        </div>
        <div class="log-list" data-spec="log"></div>
      </section>
    </div>`;
    this.root = this.container.querySelector('[data-spec="root"]');
    this.root.addEventListener('click', this.onClick);
    this.root.addEventListener('input', this.onInput);
    this.root.addEventListener('change', this.onChange);
    this.render();
  }

  metaHtml() {
    const { record, opts } = this;
    const items = [];
    if (this.gameId) items.push(['对局 ID', `<span class="mono">${esc(this.gameId)}</span>`]);
    const seed = opts.seed ?? record.seed;
    if (seed != null && seed !== '') items.push(['种子', `<span class="mono">${esc(seed)}</span>`]);
    // Training records carry `runId`/`iteration` even when both seats' models
    // are shown explicitly; keep that provenance visible for replays.
    if (record.runId) items.push(['运行', `<span class="mono">${esc(record.runId)}</span>`]);
    if (record.iteration != null) items.push(['迭代', esc(record.iteration)]);
    const modelA = opts.modelA ?? record.modelA;
    const modelB = opts.modelB ?? record.modelB;
    if (modelA != null) items.push(['模型 A · 席位 1（玩家）', esc(modelLabel(modelA))]);
    if (modelB != null) items.push(['模型 B · 席位 2（Codex）', esc(modelLabel(modelB))]);
    if (modelA == null && modelB == null) {
      const model = record.model ?? (Array.isArray(record.seatModels) ? record.seatModels[0] : null);
      if (model) items.push(['模型版本', esc(modelLabel(model))]);
    }
    const decks = Array.isArray(record.decks) ? record.decks.filter(Boolean) : [];
    if (decks.length) items.push(['卡组', esc(decks.join('  vs  '))]);
    if (record.turns != null) items.push(['回合数', esc(record.turns)]);
    if (record.steps != null) items.push(['步数', esc(record.steps)]);
    items.push(['时间线', this.timeline.length ? `${this.timeline.length} 条记录` : '无动作记录']);
    if (record.truncated === true) items.push(['截断', '<span class="badge warn">是（达到步数上限）</span>']);
    return items.map(([key, value]) => `<div class="meta-item"><dt>${esc(key)}</dt><dd>${value}</dd></div>`).join('');
  }

  noDataBoardHtml() {
    const final = this.record.final;
    if (!final || typeof final !== 'object') {
      return `<div class="empty-game"><strong>本局没有可显示的棋盘快照</strong><span>时间线为空，对局记录中没有附带棋盘视图。可查看上方元信息或下载原始 JSON。</span></div>`;
    }
    const rows = [];
    const seatRow = (seat) => {
      const prizes = final.prizes?.[seat] ?? final.prizes?.[String(seat)];
      const deck = final.deck?.[seat] ?? final.deck?.[String(seat)];
      const hand = final.hand?.[seat] ?? final.hand?.[String(seat)];
      if (prizes == null && deck == null && hand == null) return '';
      return `<div class="kv-row"><dt>${esc(seatLabel(seat))}</dt><dd>奖赏 ${esc(fmtInt(prizes))} · 牌库 ${esc(fmtInt(deck))} · 手牌 ${esc(fmtInt(hand))}</dd></div>`;
    };
    rows.push(seatRow(1), seatRow(2));
    if (final.turn != null) rows.push(`<div class="kv-row"><dt>最终回合</dt><dd>${esc(final.turn)}</dd></div>`);
    if (final.phase != null) rows.push(`<div class="kv-row"><dt>最终阶段</dt><dd>${esc(phaseLabel(final.phase))}</dd></div>`);
    const body = rows.filter(Boolean).join('');
    return `<div class="empty-game"><strong>本局没有可回放的动作快照（timeline 为空）</strong>
      <span>对局已经结束，但记录里没有逐步棋盘视图。</span>
      ${body ? `<dl class="kv">${body}</dl>` : ''}
    </div>`;
  }

  boardHtml(views) {
    if (!views || (!views[1] && !views[2])) {
      if (!this.timeline.length) return this.noDataBoardHtml();
      return `<div class="empty-game">该步没有棋盘快照。</div>`;
    }
    const v1 = views[1];
    const v2 = views[2];
    const any = v1 || v2;
    const turn = any?.turn ?? this.timeline[this.index]?.turn ?? null;
    const phase = any?.phase ?? null;
    const winner = v1?.winner ?? v2?.winner ?? null;
    const activeName = v1?.active ?? v2?.active ?? null;
    const n1 = views[1]?.me?.name ?? v1?.other?.name ?? null;
    const n2 = views[2]?.me?.name ?? v2?.other?.name ?? null;
    let actor = null;
    if (v1?.myTurn) actor = 1;
    else if (v2?.myTurn) actor = 2;
    else if (activeName) {
      if (n1 && activeName === n1) actor = 1;
      else if (n2 && activeName === n2) actor = 2;
    }
    const pending = v1?.question || v2?.question || null;
    const stadium = v1?.me?.stadium?.[0] ?? v1?.other?.stadium?.[0]
      ?? v2?.me?.stadium?.[0] ?? v2?.other?.stadium?.[0] ?? null;

    const topChips = [];
    if (turn != null) topChips.push(`<span class="chip">回合 ${esc(turn)}</span>`);
    if (phase != null) topChips.push(`<span class="chip">阶段 ${esc(phaseLabel(phase))}</span>`);
    if (winner != null) topChips.push('<span class="chip">对局结束</span>');
    else if (pending) topChips.push(`<span class="chip warn">待决策 · ${esc(pending.message || pending.type || '等待选择')}</span>`);
    else if (actor) topChips.push(`<span class="chip actor">行动方：${esc(seatLabel(actor))}</span>`);
    else if (activeName) topChips.push(`<span class="chip">行动方：${esc(activeName)}</span>`);
    topChips.push(`<span class="chip stadium">竞技场：${stadium ? esc(stadium) : '无'}</span>`);

    return `<div class="board-topline">${topChips.join('')}</div>
      <div class="sides">
        ${this.sideHtml(views, 1, boardFor(views, 1))}
        ${this.sideHtml(views, 2, boardFor(views, 2))}
      </div>`;
  }

  sideHtml(views, seat, side) {
    const seatClass = `seat-${seat}`;
    const fallbackName = seatLabel(seat);
    if (!side) {
      return `<article class="side ${seatClass}">
        <div class="side-head"><div class="side-title"><span class="seat-tag">席位 ${seat}</span><strong>${esc(fallbackName)}</strong></div></div>
        <div class="empty-game">该席位没有棋盘数据。</div>
      </article>`;
    }
    const board = side.board || {};
    const ownView = views?.[seat] ?? null;
    const name = board.name || fallbackName;
    const handNames = Array.isArray(board.hand) ? board.hand : null;
    const handCount = handNames ? handNames.length : toNum(board.hand);
    const discard = Array.isArray(board.discard) ? board.discard : [];
    const discardCount = Array.isArray(board.discard) ? board.discard.length : toNum(board.discard);
    const prizes = toNum(board.prizes);
    const deck = toNum(board.deck);
    const played = Array.isArray(board.played) ? board.played.filter(Boolean) : [];
    const slots = Array.isArray(board.slots) ? board.slots : null;
    const active = slots ? (slots[0] ?? null) : null;
    const bench = slots ? slots.slice(1) : [];
    while (bench.length < 5) bench.push(null);

    let state = { label: '等待', cls: 'idle' };
    const finished = views?.[1]?.winner != null || views?.[2]?.winner != null;
    if (ownView?.question) state = { label: '待决策', cls: 'wait' };
    else if (ownView?.myTurn) state = { label: '行动中', cls: 'active' };
    else if (finished) state = { label: '已结束', cls: 'idle' };

    let pips = '';
    if (prizes != null) {
      const count = Math.max(0, Math.min(6, Math.round(prizes)));
      pips = `<span class="prizes-pips" aria-hidden="true">${Array.from({ length: 6 }, (_, i) => `<i class="${i < count ? 'on' : ''}"></i>`).join('')}</span>`;
    }
    const handLine = handNames
      ? (handNames.length
        ? `<span class="chips">${handNames.map((card) => `<span class="card-chip">${esc(card)}</span>`).join('')}</span>`
        : '<span class="muted">无手牌</span>')
      : `<span class="muted">${handCount == null ? '—' : '仅数量可见'}</span>`;
    const discardTitle = discard.length ? `弃牌堆：${discard.slice(-12).join('、')}` : '';
    const field = slots
      ? `<div class="side-field">
           <span class="field-label">战斗场</span>
           ${slotHtml(active, true)}
         </div>
         <div class="side-field">
           <span class="field-label">备战区</span>
           <div class="mon-grid">${bench.map((slot) => slotHtml(slot, false)).join('')}</div>
         </div>`
      : '<div class="empty-game">该席位没有棋盘槽位数据。</div>';

    return `<article class="side ${seatClass}">
      <div class="side-head">
        <div class="side-title">
          <span class="seat-tag">席位 ${seat}</span>
          <strong>${esc(name)}</strong>
          ${name !== fallbackName ? `<span class="name-sub">${esc(fallbackName)}</span>` : ''}
        </div>
        <div class="side-state"><span class="badge ${state.cls}">${state.label}</span></div>
      </div>
      <div class="side-piles">
        <span class="pile">手牌 <b>${handCount == null ? '—' : esc(handCount)}</b></span>
        <span class="pile">奖赏 <b>${prizes == null ? '—' : esc(prizes)}</b>${pips}</span>
        <span class="pile">牌库 <b>${deck == null ? '—' : esc(deck)}</b></span>
        <span class="pile"${discardTitle ? ` title="${esc(discardTitle)}"` : ''}>弃牌 <b>${discardCount == null ? '—' : esc(discardCount)}</b></span>
      </div>
      ${field}
      <div class="side-extra">
        <div class="extra-row"><span class="inline-label">支援者</span>${played.length ? played.map((card) => `<span class="card-chip">${esc(card)}</span>`).join('') : '<span class="muted">—</span>'}</div>
        <div class="extra-row"><span class="inline-label">手牌</span>${handLine}</div>
      </div>
    </article>`;
  }

  actionHtml(item, views) {
    if (!this.timeline.length || !item) {
      return '<span class="chip">回放 0 / 0</span><span class="muted">本局没有可回放的动作记录。</span>';
    }
    const isFinal = item.final === true || (item.action == null && item.actionLabel === '对局结束');
    const actionSeat = normalizeSeat(item.seat);
    const turn = views?.[1]?.turn ?? views?.[2]?.turn ?? item.turn ?? null;
    const step = item.step != null ? item.step : this.index;
    const label = item.actionLabel
      ?? (typeof item.action === 'string' ? item.action : null)
      ?? (isFinal ? '对局结束' : '—');
    const rawAction = item.action == null
      ? ''
      : (typeof item.action === 'string' ? item.action : JSON.stringify(item.action));
    const question = views?.[1]?.question || views?.[2]?.question || null;
    const chips = [
      `<span class="chip">回放 ${this.index + 1} / ${this.timeline.length}</span>`,
      turn != null ? `<span class="chip">回合 ${esc(turn)}</span>` : '',
      step != null ? `<span class="chip">步 ${esc(step)}</span>` : '',
      isFinal
        ? '<span class="chip actor">终局</span>'
        : (actionSeat ? `<span class="chip actor">${esc(bridgeLabel(actionSeat))}</span>` : '<span class="chip">行动方未知</span>'),
      question ? `<span class="chip warn">待决策 · ${esc(question.message || question.type || '等待选择')}</span>` : '',
    ].filter(Boolean).join('');
    return `${chips}<strong class="action-label">${esc(label)}</strong>${rawAction && rawAction !== label ? `<code class="action-raw" title="原始动作">${esc(rawAction)}</code>` : ''}`;
  }

  logHtml(views) {
    const ownLog = views?.[this.logSeat]?.log;
    const otherSeat = this.logSeat === 1 ? 2 : 1;
    const fallbackLog = views?.[otherSeat]?.log;
    const usingFallback = !Array.isArray(ownLog) && Array.isArray(fallbackLog);
    const log = Array.isArray(ownLog) ? ownLog : (Array.isArray(fallbackLog) ? fallbackLog : []);
    const entries = log.slice(-LOG_LIMIT).reverse();
    if (!entries.length) {
      return `<p class="muted log-empty">${usingFallback ? '该席位没有独立视角日志。' : '暂无日志记录。'}</p>`;
    }
    const note = usingFallback
      ? `<p class="muted log-empty">该席位没有独立视角，以下为另一席日志。</p>`
      : '';
    return `${note}<div class="log-rows">${entries.map((entry) => {
      const turn = entry?.turn != null ? `T${entry.turn}` : '开局';
      return `<div class="log-row"><span class="log-turn">${esc(turn)}</span><span class="log-line">${esc(entry?.line ?? '')}</span></div>`;
    }).join('')}</div>`;
  }

  resultHtml(views) {
    const atEnd = this.timeline.length === 0 || this.index >= this.timeline.length - 1;
    if (!atEnd) return '';
    const outcome = resolveOutcome(this.record, views);
    let title;
    let desc;
    if (outcome.kind === 'win') {
      const winner = outcome.winnerSeat ? seatLabel(outcome.winnerSeat) : (outcome.winnerName || '未知');
      title = `${winner} 获胜`;
      desc = outcome.truncated ? '对局结束 · 达到步数上限（截断）' : '对局结束';
    } else if (outcome.kind === 'truncated') {
      title = '对局截断';
      desc = '达到步数上限，未产生胜者';
    } else if (outcome.kind === 'draw') {
      title = '平局';
      desc = '对局结束';
    } else {
      title = '对局结束';
      desc = '记录中没有胜者信息';
    }
    const truncChip = outcome.truncated && outcome.kind === 'win' ? '<span class="badge warn">截断</span>' : '';
    return `<div class="result-banner tone-${esc(outcome.tone)}" role="status">
      <strong>${esc(title)}</strong><span class="result-desc">${esc(desc)}</span>${truncChip}
    </div>`;
  }

  render() {
    if (!this.root) return;
    const item = this.timeline[this.index] ?? null;
    const views = viewsOf(item) || this.fallbackViews;
    const resultEl = this.root.querySelector('[data-spec="result"]');
    const actionEl = this.root.querySelector('[data-spec="action"]');
    const boardEl = this.root.querySelector('[data-spec="board"]');
    const logEl = this.root.querySelector('[data-spec="log"]');
    if (resultEl) resultEl.innerHTML = this.resultHtml(views);
    if (actionEl) actionEl.innerHTML = this.actionHtml(item, views);
    if (boardEl) boardEl.innerHTML = this.boardHtml(views);
    if (logEl) logEl.innerHTML = this.logHtml(views);

    const n = this.timeline.length;
    const atStart = n === 0 || this.index <= 0;
    const atEnd = n === 0 || this.index >= n - 1;
    const setDisabled = (spec, disabled) => {
      const el = this.root.querySelector(`[data-spec="${spec}"]`);
      if (el) el.disabled = disabled;
    };
    setDisabled('first', atStart);
    setDisabled('prev', atStart);
    setDisabled('next', atEnd);
    setDisabled('last', atEnd);
    setDisabled('toggle', n <= 1);
    setDisabled('scrub', n <= 1);
    setDisabled('speed', n <= 1);
    const toggle = this.root.querySelector('[data-spec="toggle"]');
    if (toggle) toggle.textContent = this.playing ? '暂停' : (atEnd && n > 1 ? '重新播放' : '播放');
    const scrub = this.root.querySelector('[data-spec="scrub"]');
    if (scrub) {
      scrub.max = String(Math.max(0, n - 1));
      scrub.value = String(n ? this.index : 0);
    }
    const readout = this.root.querySelector('[data-spec="readout"]');
    if (readout) readout.textContent = `${n ? this.index + 1 : 0} / ${n}`;
    const speed = this.root.querySelector('[data-spec="speed"]');
    if (speed) speed.value = String(this.speed);
    for (const button of this.root.querySelectorAll('[data-spec="logseat"]')) {
      const seat = Number(button.dataset.seat);
      button.setAttribute('aria-pressed', seat === this.logSeat ? 'true' : 'false');
    }
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.playing) return;
    this.timer = setTimeout(() => this.advance(), Math.max(40, BASE_DELAY / this.speed));
  }

  advance() {
    this.timer = null;
    if (!this.playing) return;
    if (this.index >= this.timeline.length - 1) {
      this.playing = false;
      this.render();
      return;
    }
    this.index += 1;
    if (this.index >= this.timeline.length - 1) this.playing = false;
    this.render();
    if (this.playing) this.schedule();
  }

  play() {
    if (this.timeline.length <= 1) return;
    if (this.index >= this.timeline.length - 1) this.index = 0;
    this.playing = true;
    this.render();
    this.schedule();
  }

  pause() {
    this.playing = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.render();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  goTo(index) {
    const n = this.timeline.length;
    if (!n) return;
    this.playing = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.index = Math.max(0, Math.min(n - 1, index));
    this.render();
  }

  stepBy(delta) {
    this.goTo(this.index + delta);
  }

  handleClick(event) {
    const button = event.target.closest?.('[data-spec]');
    if (!button || !this.root?.contains(button)) return;
    const spec = button.dataset.spec;
    if (spec === 'toggle') this.toggle();
    else if (spec === 'prev') this.stepBy(-1);
    else if (spec === 'next') this.stepBy(1);
    else if (spec === 'first') this.goTo(0);
    else if (spec === 'last') this.goTo(this.timeline.length - 1);
    else if (spec === 'logseat') {
      const seat = Number(button.dataset.seat);
      if (seat === 1 || seat === 2) {
        this.logSeat = seat;
        this.render();
      }
    } else if (spec === 'download') {
      void this.download();
    }
  }

  handleInput(event) {
    const target = event.target;
    if (target?.matches?.('[data-spec="scrub"]')) {
      const value = Number(target.value);
      if (Number.isFinite(value)) this.goTo(value);
    }
  }

  handleChange(event) {
    const target = event.target;
    if (target?.matches?.('[data-spec="speed"]')) {
      const speed = Number(target.value);
      if (Number.isFinite(speed) && speed > 0) {
        this.speed = speed;
        if (this.playing) this.schedule();
      }
    }
  }

  flashNotice(message, tone = 'ok') {
    const el = this.root?.querySelector('[data-spec="notice"]');
    if (!el) return;
    clearTimeout(this.noticeTimer);
    el.hidden = false;
    el.className = `notice spec-notice ${tone === 'error' ? 'error' : 'ok'}`;
    el.textContent = message;
    this.noticeTimer = setTimeout(() => { el.hidden = true; }, tone === 'error' ? 7000 : 3500);
  }

  async download() {
    if (!this.rawUrl || this.downloading) return;
    this.downloading = true;
    const button = this.root?.querySelector('[data-spec="download"]');
    if (button) {
      button.disabled = true;
      button.textContent = '下载中…';
    }
    try {
      const response = await fetch(this.rawUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error(`接口返回 ${response.status}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${safeFileName(this.gameId, 'game')}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      this.flashNotice('已开始下载原始对局 JSON。', 'ok');
    } catch (error) {
      this.flashNotice(`下载失败：${error?.message || error}`, 'error');
    } finally {
      this.downloading = false;
      if (button) {
        button.disabled = false;
        button.textContent = '下载 JSON';
      }
    }
  }
}
