const $ = (s) => document.querySelector(s),
  app = $('#app'),
  dlg = $('dialog');
const { presets, library } = await (await fetch('/api/library')).json();
const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const get = (id) => presets[id - 1];
let ids = [9, 1],
  seat = 0,
  quick = true,
  rev = '',
  g = null,
  busy = false,
  selection = [],
  amounts = {},
  transfer = [],
  timer;
const tints = [
  '#bfdbba',
  '#c2ccdf',
  '#f2db9a',
  '#cdbde2',
  '#f2bdd3',
  '#f5d3a1',
  '#b6d4df',
  '#aad8c9',
  '#b1d2e9',
];
const partners = [
  [1, 5],
  [4, 3],
  [0, 3],
  [0, 5],
  [0, 5],
  [4, 7],
  [3, 5],
  [1, 5],
  [5, 9],
];
const dictionary = {
  GO_FIRST: '你赢了投币，是否先攻？',
  WANT_TO_DRAW_CARDS: '对手重抽，选择额外抽牌数',
  CHOOSE_STARTING_POKEMONS: '布置你的起始宝可梦',
  CHOOSE_CARDS: '选择卡牌',
  CHOOSE_CARD_TO_DISCARD: '选择要丢弃的卡',
  CHOOSE_CARD_TO_HAND: '选择加入手牌的卡',
  CHOOSE_CARD_TO_DECK: '选择放回牌库的卡',
  CHOOSE_CARD_TO_PUT_ONTO_BENCH: '选择放到备战区的宝可梦',
  CHOOSE_POKEMON_TO_SWITCH: '选择换到战斗场的宝可梦',
  CHOOSE_CARDS_ORDER: '按顺序选牌',
  CHOOSE_POKEMON_TO_DAMAGE: '选择伤害目标',
  CHOOSE_POKEMON_TO_EVOLVE: '选择进化目标',
  CHOOSE_ONE_ITEM_AND_ONE_TOOL_TO_HAND: '选择物品和宝可梦道具',
  CHOOSE_CARD_TO_EVOLVE: '选择进化卡',
  CHOOSE_POKEMON_TO_PICK_UP: '选择收回的宝可梦',
  WANT_TO_USE_ABILITY: '使用特性吗？',
  CHOOSE_ATTACK_TO_COPY: '选择要复制的招式',
  CHOOSE_CARD_TO_ATTACH: '选择附着的卡',
  ATTACH_ENERGY_CARDS: '选择能量及附着目标',
  MOVE_ENERGY_CARDS: '转移能量',
  MOVE_DAMAGE: '转移伤害指示物',
  INVALID_TARGET: '目标不符合要求',
  NOT_ENOUGH_ENERGY: '能量不足',
  CANNOT_PLAY_THIS_CARD: '现在不能打出这张牌',
  CANNOT_USE_POWER: '现在不能使用该特性',
  POWER_ALREADY_USED: '本回合已使用特性',
  ENERGY_ALREADY_ATTACHED: '本回合已经手动附着过能量',
  SUPPORTER_ALREADY_PLAYED: '本回合已使用支援者',
  CANNOT_EVOLVE: '现在无法进化',
  INVALID_PROMPT_RESULT: '选择不符合要求，请核对数量和目标',
  CANNOT_USE_ATTACK: '现在不能使用该招式',
  CANNOT_ATTACK: '现在不能攻击',
  CANNOT_ATTACK_ON_FIRST_TURN: '先攻第一回合不能攻击',
  BLOCKED_BY_EFFECT: '受到效果限制',
  CHOOSE_PRIZE_CARD: '选择奖赏卡',
  CHOOSE_ENERGIES_TO_DISCARD: '选择丢弃的能量',
};
const types = {
  'Choose cards': '选择卡牌',
  'Choose energy': '支付能量',
  'Choose prize': '选取奖赏卡',
  'Choose pokemon': '选择宝可梦',
  'Attach energy': '附着能量',
  'Discard energy': '丢弃能量',
  'Move energy': '转移能量',
  'Move damage': '转移伤害',
  'Put damage': '分配伤害',
  'Order cards': '依次选择牌库顶的卡',
  Confirm: '确认效果',
  'Confirm cards': '确认卡牌',
  Select: '请选择',
  SelectOption: '请选择',
};
function toast(msg) {
  const box = $('[role=alert]');
  box.hidden = false;
  box.textContent = dictionary[msg] || msg;
  clearTimeout(timer);
  timer = setTimeout(() => (box.hidden = true), 3600);
}
function btn(label, action, cls = 'link', extra = '') {
  return (
    '<button class="' + cls + '" data-do="' + esc(action) + '" ' + extra + '>' + label + '</button>'
  );
}
function face(key, deckId, full = false) {
  const d = [get(deckId), ...presets].find((d) => d?.cards.some((c) => c.key === key));
  if (!d) return '';
  const i = d.cards.findIndex((c) => c.key === key),
    mini = d.id === 3;
  const w = mini ? 136 : 173,
    h = mini ? 190 : 241,
    x = (mini ? 374 : 226) + (i % 8) * (mini ? 148 : 185),
    y = 40 + Math.floor(i / 8) * (mini ? 202.1 : 253);
  return (
    '<div class="face ' +
    (full ? '' : 'crop') +
    '" style="background-image:url(/sheets/' +
    d.id +
    '.png);background-size:' +
    192000 / w +
    '% auto;background-position:' +
    (x / (1920 - w)) * 100 +
    '% ' +
    (y / (1080 - (full ? h : (w * 189) / 173))) * 100 +
    '%"></div>'
  );
}
const card = (key, id, act = 'detail:' + key, cls = '', count = '') =>
  btn(
    face(key, id) + '<span>' + esc(key) + '</span>' + (count ? '<b>×' + count + '</b>' : ''),
    act,
    'card ' + cls,
    'title="' + esc(key) + '"',
  );
const summary = (d) =>
  ['精灵', '训练家', '能量']
    .map(
      (k) =>
        (k === '精灵' ? '宝可梦' : k) +
        ' ' +
        d.cards.reduce(
          (n, c) =>
            n +
            ((['精灵', '能量'].includes(library[c.key].kind) ? library[c.key].kind : '训练家') === k
              ? c.count
              : 0),
          0,
        ),
    )
    .join(' · ');
function lobby() {
  const side = (i) => {
    const d = get(ids[i]);
    return btn(
      face(d.cards[d.cover].key, d.id, true) +
        '<div><span>' +
        (i ? '02　对手 · Codex' : '01　我的卡组') +
        '</span><b>' +
        d.name +
        '</b></div>',
      'seat:' + i,
      'side ' + (seat === i ? 'on' : ''),
    );
  };
  app.innerHTML =
    '<section class="hero"><div class="duel">' +
    side(0) +
    '<div class="vs">VS</div>' +
    side(1) +
    '</div><div class="actions"><label><input type="checkbox" id="quick" ' +
    (quick ? 'checked' : '') +
    '> 对手自动布阵</label>' +
    btn('历史复盘', 'review', 'muted') +
    btn('交换卡组', 'swap', 'muted') +
    btn('开始对练　→', 'start', 'go') +
    '</div></section>' +
    '<div class="split heading"><div><h1>选择预设卡组</h1><small>马长新版置顶　/　9 套 · 每套 60 张</small></div><div class="seg">' +
    ['我的卡组', '对手卡组'].map((l, i) => btn(l, 'seat:' + i, i === seat ? 'on' : '')).join('') +
    '</div></div>' +
    '<div class="gallery">' +
    [...presets.slice(-1), ...presets.slice(0, -1)]
      .map(
        (d) =>
          '<article class="preset ' +
          (ids[seat] === d.id ? 'current' : '') +
          '" data-do="pick:' +
          d.id +
          '" tabindex="0" role="button" aria-label="选用' +
          d.name +
          '"><div class="poster" style="--tint:' +
          tints[d.id - 1] +
          '">' +
          [...partners[d.id - 1], d.cover].map((j) => face(d.cards[j].key, d.id, true)).join('') +
          '<span class="badge">0' +
          d.id +
          '</span>' +
          (ids.includes(d.id)
            ? '<span class="badge picked">' +
              (ids[0] === ids[1] ? '双方' : ids[0] === d.id ? '我方' : '对手') +
              '</span>'
            : '') +
          '</div><h3>' +
          d.name +
          '</h3><div class="split"><small>' +
          summary(d) +
          '</small>' +
          btn('卡表 ↗', 'list:' + d.id, 'link muted') +
          '</div></article>',
      )
      .join('') +
    '</div><p class="foot">点上方席位，再选下方卡组。开局后在聊天里说「开打」，我会从对手席位入场。<br>自动布阵只处理对手的开局选择。对局保存在本机，可刷新续局。</p>';
}
function open(title, body) {
  dlg.innerHTML =
    '<div class="split"><h2>' + esc(title) + '</h2>' + btn('关闭 ×', 'dismiss') + '</div>' + body;
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
}
function detail(key, buttons = '', extra = '') {
  const c = library[key];
  if (!c) return;
  const moves = [...(c.powers || []), ...(c.attacks || [])];
  open(
    key,
    '<div class="detail">' +
      face(key, g?.ids[0], true) +
      '<div><span class="tag">' +
      c.kind +
      (c.hp ? ' · HP ' + c.hp : '') +
      '</span><p class="sub">' +
      esc(c.code) +
      '</p>' +
      extra +
      moves
        .map(
          (m) =>
            '<h3>' +
            esc(m.label) +
            '　' +
            (m.damage || '') +
            '</h3><small>' +
            cost(m.cost) +
            '</small><p class="sub">' +
            esc(m.text) +
            '</p>',
        )
        .join('') +
      '<p class="sub">' +
      esc(c.text) +
      '</p><div class="actions">' +
      buttons +
      '</div></div></div><small>卡面底部的黑色数字是原图中的构筑张数。</small>',
  );
}
function cost(arr) {
  return (
    arr
      ?.map(
        (t) =>
          ({
            FIRE: '火',
            DARK: '恶',
            GRASS: '草',
            LIGHTNING: '雷',
            WATER: '水',
            FIGHTING: '斗',
            PSYCHIC: '超',
            METAL: '钢',
            COLORLESS: '无',
          })[t] || t,
      )
      .join(' ') || ''
  );
}
function list(id) {
  const d = get(id);
  open(
    d.name,
    '<p class="sub">' +
      summary(d) +
      '　·　60 张</p><div class="cards">' +
      d.cards.map((c) => card(c.key, id, undefined, '', c.count)).join('') +
      '</div><div class="actions">' +
      btn('查看原图', 'sheet:' + id) +
      btn('导出中文卡表', 'download:' + id) +
      '</div>',
  );
}
function zone(who) {
  const p = g[who],
    isMe = who === 'me',
    id = ids[isMe ? 0 : 1];
  return (
    '<div class="zone ' +
    (isMe ? '' : 'foe') +
    '"><div class="stats"><h3>' +
    p.name +
    '　<small>' +
    get(id).name +
    '</small></h3><span>手牌 ' +
    (isMe ? p.hand.length : p.hand) +
    '</span><span>牌库 ' +
    p.deck +
    '</span><b>奖赏 ' +
    p.prizes +
    '</b>' +
    btn('弃牌 ' + p.discard.length, 'discard:' + who) +
    '</div><div class="slots">' +
    p.slots
      .map((s, i) => {
        const label = i ? '备战 ' + i : '战斗场';
        if (!s) return '<div class="slot empty">' + label + '</div>';
        const attach = s.stack.filter((k) => library[k]?.kind !== '精灵');
        return btn(
          '<small>' +
            label +
            (attach.length ? ' · 附着 ' + attach.length : '') +
            '</small>' +
            face(s.key, id) +
            '<span>' +
            s.key +
            '</span><div class="life"><div style="width:' +
            Math.max(0, (1 - s.damage / s.hp) * 100) +
            '%"></div></div><small>' +
            Math.max(0, s.hp - s.damage) +
            ' / ' +
            s.hp +
            ' HP ' +
            esc(s.conditions.join(' ')) +
            '</small>',
          'slot:' + who + ':' + i,
          'slot ' + (i ? '' : 'front'),
        );
      })
      .join('') +
    '</div></div>'
  );
}
function interact(i) {
  const key = g.me.hand[i],
    c = library[key];
  let buttons = '';
  if (g.myTurn) {
    if (c.basic)
      buttons = g.me.slots
        .flatMap((s, j) => (j && !s ? [btn('放到备战 ' + j, 'play:' + i + ':' + j)] : []))
        .join('');
    else if (['能量', '道具', '精灵'].includes(c.kind))
      buttons = g.me.slots
        .map((s, j) =>
          s && (!c.from || library[s.key].name === c.from)
            ? btn(
                (c.from ? '进化' : '附着') + ' · ' + (j ? '备' + j : '战斗') + ' ' + s.key,
                'play:' + i + ':' + j,
              )
            : '',
        )
        .join('');
    else buttons = btn('打出这张牌', 'play:' + i + ':0', 'primary');
    if (!buttons) buttons = '<p>目前没有合适的目标。</p>';
  }
  detail(key, buttons);
}
function inspect(who, i) {
  const s = g[who].slots[i];
  let buttons = '';
  if (who === 'me' && g.myTurn) {
    buttons = s.powers
      .map((p, j) => btn('特性 · ' + esc(p.label), 'power:' + i + ':' + j, 'primary'))
      .join('');
    if (!i)
      buttons += s.attacks
        .map((m, j) =>
          btn(
            '攻击 · ' + esc(m.label) + ' ' + (m.damage || '') + '　' + cost(m.cost),
            'attack:' + j,
            'primary',
          ),
        )
        .join('');
    else buttons += btn('撤退并换上这只', 'retreat:' + i);
  }
  detail(
    s.key,
    buttons,
    '<p>当前伤害 ' +
      s.damage +
      '</p><div class="flex">' +
      s.stack.map((k) => btn(k, 'detail:' + k)).join('') +
      '</div>',
  );
}
function selectBox(key, arr) {
  return (
    '<select id="' +
    key +
    '">' +
    arr.map((a, i) => '<option value="' + i + '">' + esc(a.label) + '</option>').join('') +
    '</select>'
  );
}
function promptPanel(q) {
  const title = dictionary[q.message] || types[q.type] || q.message || q.type;
  let html = '<aside class="prompt"><h2>' + esc(title) + '</h2>';
  const submit = btn('确认选择', 'answer', 'primary') + (q.allowCancel ? btn('跳过', 'cancel') : '');
  if (q.type === 'Confirm')
    return (
      html +
      '<div class="actions">' +
      btn(q.message === 'GO_FIRST' ? '先攻' : '是', 'yes', 'primary') +
      btn(q.message === 'GO_FIRST' ? '后攻' : '否', 'no') +
      '</div></aside>'
    );
  if (q.type === 'Alert' || q.type === 'Confirm cards')
    return (
      html +
      '<p>' +
      q.choices.map((c) => esc(c.label)).join('、') +
      '</p>' +
      btn('知道了', 'yes', 'primary') +
      '</aside>'
    );
  const start = q.type === 'Choose starting pokemon';
  const split = [
    'Attach energy',
    'Move energy',
    'Move damage',
    'Remove damage',
    'Discard energy',
  ].includes(q.type);
  const damage = q.type === 'Put damage';
  const hint = split
    ? '先选来源和目标，逐项加入后统一确认。'
    : start
      ? q.active
        ? '先选战斗宝可梦，再选备战。'
        : '可继续放置备战宝可梦。'
      : damage
        ? '点选目标分配伤害，每次 ' + q.step + ' 点，共 ' + q.damage + ' 点。'
        : q.type === 'Order cards'
          ? '先选的卡在牌库最上方。'
          : q.cost
            ? '所需能量 ' + cost(q.cost)
            : '';
  html +=
    '<p class="sub">' +
    hint +
    (q.min != null
      ? ' 选择 ' + q.min + (q.max != null && q.max !== q.min ? ' 到 ' + q.max : '') + ' 张。'
      : '') +
    '</p>';
  if (q.peek) html += '<div class="note">看到的牌　' + esc(q.peek.join('、')) + '</div>';
  if (split) {
    const sources = q.type === 'Attach energy' ? q.choices : q.sources;
    html +=
      '<div class="transfer">' +
      selectBox('source', sources) +
      (q.type === 'Discard energy' ? '' : selectBox('dest', q.destinations)) +
      btn('＋ 加入选择', 'add') +
      transfer.map((t, i) => '<div>' + btn('× ' + esc(t.label), 'del:' + i) + '</div>').join('') +
      '</div>';
  } else {
    html +=
      '<div class="options">' +
      q.choices
        .map((c, i) => {
          const n = selection.indexOf(i);
          const mark = damage ? amounts[i] : n < 0 ? 0 : start && q.active && n === 0 ? '战斗' : n + 1;
          return btn(
            (c.key ? face(c.key, ids[0]) : '') + esc(c.label) + (mark ? '<b>' + mark + '</b>' : ''),
            'choose:' + i,
            'choice ' + (mark ? 'selected' : ''),
          );
        })
        .join('') +
      '</div>';
  }
  return html + '<div class="actions">' + submit + btn('重选', 'clear', 'link muted') + '</div></aside>';
}
let report,
  step = 0;
async function loadReview(id = '') {
  const r = await fetch('/api/review' + (id ? '?id=' + encodeURIComponent(id) : ''));
  const data = await r.json();
  if (!r.ok) {
    toast(data.error);
    return;
  }
  report = data;
  showStep(0);
}
function displayBoard(side, name, id) {
  return (
    '<div class="review-side"><div class="split"><h3>' +
    name +
    '</h3><small>手牌 ' +
    (Array.isArray(side.hand) ? side.hand.length : side.hand) +
    ' · 牌库 ' +
    side.deck +
    ' · 奖赏 ' +
    side.prizes +
    '</small></div>' +
    '<div class="review-slots">' +
    side.slots
      .map((slot, index) => {
        if (!slot) return '';
        const attached = slot.stack.filter((k) => k !== slot.key);
        return (
          '<div class="review-slot">' +
          face(slot.key, id) +
          '<div><small>' +
          (index ? '备战 ' + index : '战斗场') +
          '</small><br>' +
          esc(slot.key) +
          '<br><b>' +
          slot.damage +
          ' 伤害</b> / ' +
          slot.hp +
          ' HP' +
          (attached.length ? '<br>' + esc(attached.join('、')) : '') +
          ' ' +
          esc(slot.conditions.join(' ')) +
          '</div></div>'
        );
      })
      .join('') +
    '</div>' +
    (side.discard.length
      ? '<details><summary>弃牌区 · ' +
        side.discard.length +
        '</summary>' +
        esc(side.discard.join('、')) +
        '</details>'
      : '') +
    '</div>'
  );
}
function showStep(index) {
  const { steps, archive, ids, created, winner } = report;
  step = Math.max(0, Math.min(index, steps.length - 1));
  const s = steps[step];
  const dates = archive
    .map(
      (id) =>
        '<option value="' +
        id +
        '" ' +
        (+id === created ? 'selected' : '') +
        '>' +
        new Date(+id).toLocaleString('zh-CN') +
        '</option>',
    )
    .join('');
  const turns = steps
    .map((s, i) =>
      i && steps[i - 1].turn === s.turn
        ? ''
        : '<option value="' +
          i +
          '" ' +
          (steps[step].turn === s.turn ? 'selected' : '') +
          '>' +
          (s.turn ? '第 ' + s.turn + ' 回合 · ' + s.active : '开局') +
          '</option>',
    )
    .join('');
  const sideCards = s.me.stadium.concat(s.other.stadium, s.me.played, s.other.played);
  open(
    '赛后复盘 · 玩家视角',
    '<div class="review-nav"><select id="archive" aria-label="对局存档">' +
      dates +
      '</select><select id="turn" aria-label="回合">' +
      turns +
      '</select><small>' +
      get(ids[0]).name +
      ' vs ' +
      get(ids[1]).name +
      '</small></div>' +
      '<div class="review-step"><div class="split">' +
      btn('← 上一步', 'back', 'link', step === 0 ? 'disabled' : '') +
      '<span>' +
      (step + 1) +
      ' / ' +
      steps.length +
      '　' +
      (s.actor ? '行动前' : '终局') +
      '</span>' +
      btn('下一步 →', 'forward', 'link', step === steps.length - 1 ? 'disabled' : '') +
      '</div>' +
      '<input aria-label="步骤" id="timeline" type="range" min="0" max="' +
      (steps.length - 1) +
      '" value="' +
      step +
      '">' +
      '<h3>' +
      esc(s.action) +
      '</h3>' +
      (s.events.length ? '<p>' + esc(s.events.join(' · ')) + '</p>' : '') +
      '</div>' +
      displayBoard(s.other, 'Codex', ids[1]) +
      (sideCards.length
        ? '<div class="field">场上训练家　' + esc(sideCards.join('、')) + '</div>'
        : '') +
      displayBoard(s.me, '玩家', ids[0]) +
      '<h3>当时的手牌 · ' +
      s.me.hand.length +
      '</h3><div class="cards">' +
      s.me.hand
        .map((k) => '<div class="card">' + face(k, ids[0]) + '<span>' + esc(k) + '</span></div>')
        .join('') +
      '</div>' +
      (s.options.length ? '<p class="note">当时的选项　' + esc(s.options.join('、')) + '</p>' : '') +
      '<div class="actions">' +
      btn('导出本局复盘', 'save-review') +
      '</div>',
  );
}

function panel() {
  if (g.winner)
    return (
      '<aside><h2>对局结束 · ' +
      esc(g.winner) +
      '</h2><div class="actions">' +
      btn('逐步复盘', 'review', 'primary') +
      btn('再来一局', 'start', 'primary') +
      btn('返回选牌', 'close') +
      '</div></aside>'
    );
  if (g.question) return promptPanel(g.question);
  if (!g.myTurn)
    return '<aside class="wait"><h2>等待 Codex 操作</h2><p class="sub">在当前聊天里说「到你了」。我会从对手席位查看局面，无需发送你的手牌。</p><small>牌桌自动同步 · 无需刷新</small></aside>';
  return (
    '<aside><h2>你的回合</h2><p class="sub">点手牌出牌，点场上宝可梦使用特性、攻击或撤退。绿色边框是引擎建议。</p><div class="actions">' +
    btn('结束回合 →', 'pass', 'primary') +
    '</div></aside>'
  );
}
function table() {
  ids = g.ids;
  const stadium = g.me.stadium[0] || g.other.stadium[0];
  app.innerHTML =
    '<div class="bar"><h2>' +
    (g.turn ? '第 ' + g.turn + ' 回合' : '开局准备') +
    '　<span class="tag">' +
    (g.winner ? '已结束' : g.question ? '等待你选择' : g.myTurn ? '你行动' : '对手行动') +
    '</span></h2>' +
    btn('我的卡表', 'list:' + ids[0]) +
    btn('对手卡表', 'list:' + ids[1]) +
    btn('重新选牌', 'close') +
    '</div><div class="layout"><section class="table">' +
    zone('other') +
    '<div class="field split"><span>竞技场　' +
    (stadium ? btn(stadium, 'detail:' + stadium) : '暂无') +
    '</span>' +
    (stadium && g.myTurn ? btn('使用竞技场', 'stadium') : '') +
    '<span>' +
    esc(g.me.played.concat(g.other.played).join(' · ')) +
    '</span></div>' +
    zone('me') +
    '<div class="hand"><div class="split"><h3>我的手牌 · ' +
    g.me.hand.length +
    '</h3><small>仅自己可见</small></div><div class="cards">' +
    g.me.hand
      .map((k, i) => card(k, ids[0], 'hand:' + i, g.myTurn && g.playable.includes(i) ? 'can' : ''))
      .join('') +
    '</div></div></section>' +
    '<div><div id="panel">' +
    panel() +
    '</div><aside class="history"><div class="split"><h3>对局记录</h3>' +
    (!g.winner ? btn('认输', 'concede', 'link muted') : '') +
    '</div><div class="log">' +
    g.log
      .slice()
      .reverse()
      .map((r) => '<div><small>' + (r.turn || '开局') + '</small>' + esc(r.line) + '</div>')
      .join('') +
    '</div></aside></div></div>';
}
function reset() {
  selection = [];
  amounts = {};
  transfer = [];
}
function refreshPanel() {
  const y = $('.options')?.scrollTop || 0;
  $('#panel').innerHTML = panel();
  if ($('.options')) $('.options').scrollTop = y;
}
function choose(i, q) {
  if (q.type === 'Put damage') {
    amounts[i] = (amounts[i] || 0) + q.step;
    if (amounts[i] > q.damage) amounts[i] = 0;
  } else if (selection.includes(i)) selection = selection.filter((j) => j !== i);
  else if (q.max === 1 || q.values || ['Select', 'SelectOption', 'Choose attack'].includes(q.type))
    selection = [i];
  else if (q.max == null || selection.length < q.max) selection.push(i);
  else return toast('已选到上限');
  refreshPanel();
}
function answer(q) {
  let v = selection.map((i) => q.choices[i].value);
  if (['Select', 'SelectOption', 'Choose attack'].includes(q.type)) {
    if (!v.length) return toast('请先选择');
    v = v[0];
  }
  if (q.type === 'Put damage')
    v = Object.entries(amounts)
      .filter(([, n]) => n)
      .map(([i, damage]) => ({ target: q.choices[i].value, damage }));
  if (
    ['Attach energy', 'Move energy', 'Move damage', 'Remove damage', 'Discard energy'].includes(q.type)
  )
    v = transfer.map((t) => t.value);
  if (Array.isArray(v) && v.length < (q.min || 0)) return toast('尚未选够，请继续选择');
  send(['answer', v]);
}
function add(q) {
  const from = (q.type === 'Attach energy' ? q.choices : q.sources)[$('#source').value],
    to = q.destinations[$('#dest')?.value];
  if (!from || (!to && q.type !== 'Discard energy')) return toast('没有可选目标');
  let value =
    q.type === 'Attach energy'
      ? { index: from.value }
      : typeof from.value === 'string'
        ? { from: from.value }
        : { ...from.value };
  if (to) value.to = to.value;
  if (
    q.type.includes('energy') &&
    transfer.some((t) => t.value.index === value.index && t.value.from === value.from)
  )
    return toast('这张能量已经被选中');
  const sourceIndex = $('#source').selectedIndex,
    destIndex = $('#dest')?.selectedIndex;
  transfer.push({ value, label: from.label + (to ? ' → ' + to.label : '') });
  refreshPanel();
  if ($('#dest')) $('#dest').selectedIndex = destIndex;
  $('#source').selectedIndex = Math.min(
    $('#source').options.length - 1,
    sourceIndex + (q.type.includes('energy') ? 1 : 0),
  );
}
async function sync(cmd) {
  if (busy) return;
  busy = true;
  try {
    const r = cmd
      ? await fetch('/api/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cmd, rev }),
        })
      : await fetch('/api/state?rev=' + rev);
    $('#online').textContent = '本地牌桌 · 已连接';
    if (r.status === 204) return;
    const data = await r.json();
    if (!r.ok) {
      toast(data.error);
      return;
    }
    if (rev === data.rev) return;
    const previous = g;
    rev = data.rev;
    g = data.game;
    if (previous?.question?.id !== g?.question?.id || cmd) reset();
    if (cmd || previous?.myTurn !== g?.myTurn) dlg.close();
    if (g) table();
    else lobby();
  } catch (e) {
    $('#online').textContent = '连接中断 · 正在重试';
    console.error(e);
  } finally {
    busy = false;
  }
}
function send(cmd) {
  if (busy) {
    const current = rev;
    setTimeout(() => {
      if (rev === current) send(cmd);
    }, 120);
    return;
  }
  dlg.close();
  return sync(cmd);
}
document.addEventListener('change', (e) => {
  if (e.target.id === 'archive') loadReview(e.target.value);
  if (['turn', 'timeline'].includes(e.target.id)) showStep(Number(e.target.value));
  if (e.target.id === 'quick') quick = e.target.checked;
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('article') && e.key === 'Enter') e.target.click();
});
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-do]');
  if (!el) return;
  const [op, a, b] = el.dataset.do.split(':'),
    i = Number(a),
    j = Number(b),
    q = g?.question;
  switch (op) {
    case 'review':
      loadReview();
      break;
    case 'back':
      showStep(step - 1);
      break;
    case 'forward':
      showStep(step + 1);
      break;
    case 'save-review': {
      const { archive, ...data } = report;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      );
      a.download = 'Ryuu-复盘-' + data.created + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      break;
    }
    case 'seat':
      seat = i;
      lobby();
      break;
    case 'swap':
      ids.reverse();
      lobby();
      break;
    case 'pick':
      ids[seat] = i;
      lobby();
      break;
    case 'list':
      list(i);
      break;
    case 'sheet':
      window.open('/sheets/' + i + '.png', '_blank', 'noopener');
      break;
    case 'download': {
      const d = get(i),
        link = document.createElement('a');
      link.href = URL.createObjectURL(
        new Blob([d.name + '\n' + d.cards.map((c) => c.count + ' ' + c.key).join('\n')], {
          type: 'text/plain',
        }),
      );
      link.download = d.name + '.txt';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      break;
    }
    case 'dismiss':
      dlg.close();
      break;
    case 'detail':
      detail(a);
      break;
    case 'start':
      send(['new', ...ids, quick]);
      break;
    case 'close':
      if (g.winner || confirm('退出会放弃未完成的对局，无法复盘。需要提前复盘可以选择认输。确认退出？'))
        send(['close']);
      break;
    case 'discard':
      open(
        g[a].name + ' · 弃牌区',
        '<div class="cards">' +
          (g[a].discard.map((k) => card(k, ids[a === 'me' ? 0 : 1])).join('') || '暂无弃牌') +
          '</div>',
      );
      break;
    case 'slot':
      inspect(a, j);
      break;
    case 'hand':
      interact(i);
      break;
    case 'play':
      send(['play', i, j]);
      break;
    case 'attack':
      send(['attack', g.me.slots[0].attacks[i].name]);
      break;
    case 'power':
      send(['power', g.me.slots[i].powers[j].name, i]);
      break;
    case 'concede':
      if (confirm('确认认输？')) send(['concede']);
      break;
    case 'pass':
    case 'stadium':
      send([op]);
      break;
    case 'retreat':
      send([op, i]);
      break;
    case 'add':
      add(q);
      break;
    case 'del':
      transfer.splice(i, 1);
      refreshPanel();
      break;
    case 'clear':
      reset();
      refreshPanel();
      break;
    case 'choose':
      choose(i, q);
      break;
    case 'yes':
    case 'no':
    case 'cancel':
      send(['answer', op === 'cancel' ? null : op === 'yes']);
      break;
    case 'answer':
      answer(q);
      break;
  }
});
await sync();
setInterval(() => sync(), 1000);
