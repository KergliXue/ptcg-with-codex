const $ = (s) => document.querySelector(s),
  app = $('#app'),
  dlg = $('dialog');
const { presets, library, editorAvailable } = await (await fetch('/api/library')).json();
const cleanCardArt = await fetch('/art/index.json')
  .then(response => response.ok ? response.json() : {}).catch(() => ({}));
const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const get = (id) => presets[id - 1];
const storageKey = 'ryuu-practice-selection';
const selectionDraft = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
let ids = selectionDraft?.ids || [9, 1],
  deckEdits = selectionDraft?.edits || [null, null],
  quick = selectionDraft?.autoSetup ?? false,
  rev = '',
  g = null,
  busy = false,
  selection = [],
  amounts = {},
  transfer = [],
  timer;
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
  (dlg.open ? dlg : document.body).append(box);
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
// Local artwork is scoped to this browser and origin. Imported files never
// enter match history, chat or the opponent projection.
const artKeys = Object.keys(library);
const overrides = new Map();
const imageDB = new Promise((resolve, reject) => {
  const request = indexedDB.open('ryuu-art', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('cards');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
}).catch(() => null);

function artVariable(key) {
  return '--scan-' + artKeys.indexOf(key);
}
function setScan(key, url) {
  if (!library[key]) return;
  const style = document.documentElement.style;
  if (!url) {
    style.removeProperty(artVariable(key));
    overrides.delete(key);
  } else if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(url)) {
    style.setProperty(artVariable(key), 'url("' + url + '")');
    overrides.set(key, true);
  }
}
async function loadScans() {
  const db = await imageDB;
  if (!db) return;
  await new Promise(resolve => {
    const request = db.transaction('cards').objectStore('cards').openCursor();
    request.onsuccess = () => {
      const item = request.result;
      if (!item) return resolve();
      setScan(item.key, item.value);
      item.continue();
    };
    request.onerror = resolve;
  });
}
async function persistScan(key, file) {
  const db = await imageDB;
  if (!db) throw Error('浏览器不支持本地保存');
  let url;
  if (file) {
    if (!['image/png','image/jpeg','image/webp'].includes(file.type)) throw Error('不支持的格式');
    url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const image = new Image();
    image.src = url;
    await image.decode();
  }
  await new Promise((resolve, reject) => {
    const tx = db.transaction('cards', 'readwrite');
    const store = tx.objectStore('cards');
    if (file) store.put(url, key);
    else store.delete(key);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  setScan(key, url);
}
function artDialog() {
  const count = artKeys.filter(key => overrides.has(key) || cleanCardArt[library[key].code]).length;
  open('本地卡图 · ' + count + ' / ' + artKeys.length, `<p class="sub">点卡图查看效果。可按简中编号、中文卡名、英文代码或系列编号导入 PNG、JPG 和 WebP，例如 CSV6C-032.png、愿增猿.png、TWM-95.jpg。文件夹中有 index.json 时优先按索引匹配。手动换图只保存在当前浏览器的这个端口。</p>
    <div class="edit-bar"><input type="search" id="find-art" aria-label="查找卡牌" placeholder="查卡名或编号">
    <input type="file" accept="image/jpeg,image/png,image/webp" hidden id="import-art" multiple>
    <input type="file" hidden id="import-folder" webkitdirectory multiple>
    ${btn('导入文件夹', 'folder-art')}${btn('批量导入', 'batch-art','primary')}</div><p id="art-result" role="status"></p><div id="art-grid"></div>`);
  showArt();
}
function showArt() {
  const text = $('#find-art').value.trim().toLowerCase();
  $('#art-grid').innerHTML = artKeys.filter(key => (key + library[key].code + library[key].chsId).toLowerCase().includes(text)).map(key =>
    `<div class="counter">${btn(face(key, null), 'detail:' + key, 'thumb', 'aria-label="查看' + esc(key) + '"')}<span>${esc(key)}<small>${esc(library[key].chsId)}${library[key].alternate ? ' · 替代版' : ''}</small></span>
    ${btn('换图', 'replace-art:' + key)}${overrides.has(key) ? btn('还原', 'reset-art:' + key) : ''}</div>`
  ).join('') || '<p>没有匹配的卡牌</p>';
}
async function importArt(files, single) {
  const status = $('#art-result');
  const names = new Map();
  const normalize = s => s.toLowerCase().replace(/[ _-]/g, '');
  for (const key of artKeys) {
    names.set(normalize(key), key);
    names.set(normalize(library[key].code), key);
    names.set(normalize(library[key].chsId), key);
  }
  const indexed = new Map();
  const printings = new Map();
  if (!single) {
    const manifest = files.find(file => file.name.toLowerCase() === 'index.json');
    if (manifest) {
      const mappings = JSON.parse(await manifest.text());
      for (const [code, path] of Object.entries(mappings)) {
        const key = codeKey.get(code);
        if (key && typeof path === 'string') indexed.set(path.split(/[\\/]/).pop(), key);
      }
    }
    const catalog = await fetch('/api/editor/catalog').then(r => r.json());
    for (const { properties: c } of catalog.cards) {
      const key = codeKey.get(c.fullName);
      if (!key || !c.set || !c.setNumber) continue;
      names.set(normalize(c.set + '-' + c.setNumber), key);
      printings.set(c.set.toUpperCase() + ':' + Number(c.setNumber), key);
    }
  }
  let count = 0;
  const failed = [];
  for (const file of files) {
    if (!single && !/\.(?:png|webp|jpe?g)$/i.test(file.name)) continue;
    const stem = file.name.replace(/\.[^.]+$/, '');
    const printed = /^([a-z0-9]+)[_-](\d+)(?:_[a-z0-9]+)*$/i.exec(stem);
    const key = single || indexed.get(file.name) || names.get(normalize(stem)) ||
      (printed && printings.get(printed[1].toUpperCase() + ':' + Number(printed[2])));
    if (key) {
      try {
        await persistScan(key, file);
        status.textContent = '已导入 ' + ++count + ' 张';
        continue;
      } catch { /* report below */ }
    }
    failed.push(file.name);
  }
  status.textContent = '已导入 ' + count + ' 张' + (failed.length ?
    '，未匹配或保存失败 ' + failed.length + ' 张。可点「换图」单独指定。' + failed.slice(0, 4).join('、') : '');
  if ($('#art-grid')) showArt();
  if (!g) lobby();
}

function face(key, deckId, full = false) {
  if (overrides.has(key)) {
    return '<div class="face ' + (full ? '' : 'crop') + '" style="background-image:var(' +
      artVariable(key) + ');background-size:100% auto;background-position:top"></div>';
  }
  const clean = cleanCardArt[library[key]?.code];
  if (clean && /^[a-z0-9_-]+\.(?:jpe?g|webp|png)$/i.test(clean)) {
    return '<div class="face ' + (full ? '' : 'crop') +
      '" style="background-image:url(/art/' + esc(clean) +
      ');background-size:100% auto;background-position:top"></div>';
  }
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
const icons = {
  left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', down:'M5 9l7 7 7-7',
  image: 'M3 4h18v16H3zM4 17l5-6 4 4 3-3 5 5M15 8h1',
  history: 'M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v6l3 2',
  edit: 'M15 5l4 4M4 16l14-14 4 4-14 14-6 2z',
  deck: 'M4 6l8-4 8 4-8 4zM3 11l9 5 9-5M3 17l9 5 9-5',
  swap:'M3 8h17l-5-5M21 16H4l5 5',
  send:'M3 11l18-8-8 18-2-8zM11 13L21 3', close:'M5 5l14 14M19 5L5 19',
  user:'M8 8a4 4 0 1 0 8 0 4 4 0 0 0-8 0M4 21v-2a8 5 0 0 1 16 0v2',
  bot:'M4 7h16v13H4z M12 7V3M9 12v3m6-3v3M1 12v3m22-3v3',
  play:'M7 4v16l13-8z', flag:'M5 21V4q4-3 7 0t8 0v10q-4 3-8 0t-7 0',
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const iconBtn = (name, label, action) => btn(icon(name), action, 'iconbtn', `aria-label="${label}" title="${label}"`);
const codeKey = new Map(Object.entries(library).map(([key, c]) => [c.code, key]));
const presetCodes = id => get(id).cards.flatMap(c => Array(c.count).fill(library[c.key].code));
function deckFor(index) {
  const d = get(ids[index]);
  const codes = g?.deckLists?.[index] || deckEdits[index];
  if (!codes) return d;
  const counts = new Map();
  for (const code of codes) counts.set(code, (counts.get(code) || 0) + 1);
  const cards = Array.from(counts, ([code, count]) => ({ key: codeKey.get(code), count }));
  return { ...d, cards };
}
function fan(d) {
  const cover = get(d.id).cards[d.cover].key;
  const lead = d.cards.find(c => c.key === cover) || d.cards[0];
  const supports = d.cards.filter(c => c !== lead && library[c.key].kind === '精灵');
  const second = supports.find(c => c.key.endsWith('ex') || c.key === '雪妖女' || c.key === '黑夜魔灵') || supports[0];
  const third = supports.find(c => c !== second && library[c.key].hp >= 80) || supports[0];
  return [second || lead, third || lead, lead].map(c => face(c.key, d.id, true)).join('');
}
function lobby() {
  $('#mode').textContent = '练牌室';
  $('#tools').innerHTML = btn(icon('image') + '卡图', 'art') + btn(icon('history') + '历史复盘', 'review');
  const sides = ids.map((id, index) => {
    const deck = deckFor(index);
    return `<section class="fighter ${index ? 'rival' : ''}">
      <h2>${icon(index ? 'bot' : 'user')}${index ? 'Codex' : '我方'}</h2>
      <div class="showcase">
        ${iconBtn('left', '上一套卡组', 'cycle:' + index + ':-1')}
        <button class="fan" data-do="picker:${index}" aria-label="切换${index ? 'Codex' : '我方'}卡组">
          <div class="podium"></div>${fan(deck)}
        </button>
        ${iconBtn('right', '下一套卡组', 'cycle:' + index + ':1')}
      </div>
      <button class="deck-title" data-do="picker:${index}">${esc(deck.name)} ${icon('down')}</button>
      <p>${deckEdits[index] ? '已改牌 · ' : ''}${summary(deck)}</p>
      <div class="deck-tools">${btn(icon('deck') + '卡表', 'list:' + index)}
        ${btn(icon('edit') + '改牌', 'edit-deck:' + index)}</div>
    </section>`;
  });
  app.innerHTML = `<div class="lobby">
    <div class="intro"><small>TRAINING ROOM</small><h1>选择对战卡组</h1></div>
    <div class="duel">${sides[0]}<div class="versus"><b>VS</b>${iconBtn('swap','交换双方卡组','swap')}</div>${sides[1]}</div>
    <footer>${btn(icon('play') + '开始对练', 'start', 'go primary')}
      <label><input type="checkbox" id="quick" ${quick ? 'checked' : ''}> Codex 自动布阵并优先先攻</label>
    </footer></div>`;
}
function picker(index) {
  open(index ? '选择 Codex 卡组' : '选择我的卡组', '<div class="gallery">' + presets.map(d =>
    btn(`<div class="fan">${fan(d)}</div><span>${esc(d.name)}</span>`, 'pick:' + index + ':' + d.id,
      d.id === ids[index] ? 'selected' : '')).join('') + '</div>');
}
function pick(index, id) {
  if (ids[index] !== id) {
    if (deckEdits[index] && !confirm('更换卡组会清除这套牌的修改，确定切换？')) return;
    ids[index] = id;
    deckEdits[index] = null;
    saveSelection();
    lobby();
  }
  dlg.close();
}
let editing;
function editor(index) {
  editing = { index, codes: [...(deckEdits[index] || presetCodes(ids[index]))] };
  open('改牌 · ' + get(ids[index]).name, `<div class="edit-bar">
    <input id="search" type="search" placeholder="查找卡名或类型" aria-label="查找卡名或类型">
    <label><input id="owned" type="checkbox" checked> 仅看卡组</label>
    <b id="total"></b></div>
    <div id="pool"></div><div class="actions">${btn('恢复预设', 'default-deck')}
    <span id="invalid"></span>${btn('保存卡组', 'save-deck', 'primary')}</div>`);
  filterPool();
}
function filterPool() {
  const { codes, index } = editing;
  const text = $('#search').value.trim().toLowerCase();
  const onlyOwned = $('#owned').checked;
  $('#total').textContent = codes.length + ' / 60';
  $('#invalid').textContent = '';
  $('[data-do="save-deck"]').disabled = codes.length !== 60;
  $('#pool').innerHTML = Object.entries(library).map(([key, c]) => {
    const n = codes.filter(code => c.code === code).length;
    if ((onlyOwned && !n) || !(key + c.kind + c.code).toLowerCase().includes(text)) return '';
    return `<div class="counter">${face(key, ids[index])}<span>${esc(key)}<small>${c.kind}</small></span>
      ${btn('−', 'minus:' + key, '', n ? '' : 'disabled')}<b>${n}</b>${btn('+', 'plus:' + key)}</div>`;
  }).join('') || '<p>未找到卡牌，试试取消「仅看卡组」。</p>';
}
async function saveDeck() {
  const { codes, index } = editing;
  try {
    const response = await fetch('/api/editor/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(codes),
    });
    if (!response.ok) {
      $('#invalid').textContent = (await response.json()).error;
      return;
    }
    const original = presetCodes(ids[index]).sort();
    deckEdits[index] = [...codes].sort().every((code, i) => code === original[i]) ? null : codes;
    saveSelection();
    dlg.close();
    lobby();
  } catch { toast('无法保存，请检查连接'); }
}

function saveSelection() {
  sessionStorage.setItem(storageKey, JSON.stringify({ ids, edits: deckEdits, autoSetup: quick }));
}
function open(title, body) {
  document.body.append($('[role=alert]'));
  dlg.innerHTML =
    '<div class="split"><h2>' + esc(title) + '</h2>' + btn('关闭 ×', 'dismiss') + '</div>' + body;
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
}
function detail(key, buttons = '', extra = '') {
  const c = library[key];
  if (!c) return;
  const modifiers = list => list.map(m => cost([m.type]) + esc(m.value)).join(' ') || '—';
  const stats = c.hp ? `<div class="stats">
    <span>弱点 ${modifiers(c.weakness)}</span><span>抗性 ${modifiers(c.resistance)}</span>
    <span>撤退 ${c.retreat ? cost(Array(c.retreat).fill('COLORLESS')) : '0'}</span>
  </div>` : '';
  const describe = (m, power) => `<h3>
    ${power ? '<span class="ability">特性</span>' : cost(m.cost) || '<small>无消耗</small>'}
    ${esc(m.label)}<b>${esc(m.printedDamage)}</b></h3>
    ${m.text ? `<p>${esc(m.text)}</p>` : ''}`;
  open(key, `<div class="detail">
    ${face(key, g?.ids[0], true)}
    <div class="description">
      <span class="tag">${cost(c.types)} ${esc(c.stage || c.kind)}${c.hp ? ' · HP ' + c.hp : ''}</span>
      ${c.evolvesFrom ? `<small>由${esc(c.evolvesFrom)}进化</small>` : ''}
      <p class="sub">${esc(c.chsId)}${c.alternate ? ' · 替代印刷版' : ''} · ${esc(c.code)}</p>
      ${extra}
      ${c.text ? `<p>${esc(c.text)}</p>` : ''}
      ${(c.powers || []).map(m => describe(m, true)).join('')}
      ${(c.attacks || []).map(m => describe(m, false)).join('')}
      ${stats}
      ${c.rules.map(line => `<p class="sub">${esc(line)}</p>`).join('')}
      ${buttons ? `<div class="actions">${buttons}</div>` : ''}
    </div></div>` + (overrides.has(key) || cleanCardArt[c.code] ? '' :
      '<small>卡面底部的黑色数字是原图中的构筑张数。</small>'));
}

function cost(arr) {
  const names = { ANY:'任意', FIRE:'火', DARKNESS:'恶', GRASS:'草', LIGHTNING:'雷', WATER:'水',
    FIGHTING:'斗', PSYCHIC:'超', METAL:'钢', COLORLESS:'无', FAIRY:'妖', DRAGON:'龙' };
  return (arr || []).map(value => {
    const type = value === 'DARK' ? 'DARKNESS' : value;
    if (!Object.hasOwn(names, type)) return esc(String(value));
    const label = names[type] + '能量';
    return '<span class="ptcg-energy" type="' + type.toLowerCase() +
      '" role="img" aria-label="' + label + '" title="' + label + '"></span>';
  }).join('');
}

function boardPiles(p, who) {
  const prizes = Array.from({ length: 6 }, (_, i) =>
    `<i class="${i < p.prizes ? 'back' : 'taken'}"></i>`).join('');
  const top = p.discard.at(-1);
  return `<div class="prizes"><div>${prizes}</div>奖赏 <b>${p.prizes}</b></div>
    <div class="piles"><div class="draw"><i class="back"></i>牌库 <b>${p.deck}</b></div>
      ${btn((top ? face(top, ids[who === 'me' ? 0 : 1], true) : '<i></i>') + '弃牌 <b>' + p.discard.length + '</b>', 'discard:' + who)}
    </div>`;
}
function list(index) {
  const d = deckFor(index);
  open(d.name, `<p class="sub">${summary(d)}　·　60 张</p><div class="cards">
    ${d.cards.map(c => card(c.key, d.id, undefined, '', c.count)).join('')}</div><div class="actions">
    ${btn('预设原图', 'sheet:' + d.id)}${btn('导出中文卡表', 'download:' + index)}</div>`);
}
function zone(who) {
  const p = g[who], mine = who === 'me', index = mine ? 0 : 1;
  const slots = p.slots.map((s, i) => {
    const label = i ? '备战 ' + i : '战斗场';
    const id = (mine ? 'm' : 'o') + i;
    const base = `class="slot ${i ? '' : 'front'} ${s ? '' : 'empty'}" data-pos="${id}" data-do="slot:${who}:${i}"`;
    if (!s) return `<button ${base} aria-label="${label}">${label}</button>`;
    const remaining = Math.max(0, s.hp - s.damage);
    const attachments = s.stack.filter(key => library[key]?.kind !== '精灵');
    const items = attachments.map(key => {
      const energy = library[key].energy;
      return `<span title="${esc(key)}">${energy?.length ? cost(energy.slice(0, 1)) : '◆'}</span>`;
    }).join('');
    return `<button ${base} title="${label} · ${esc(s.key)} · ${remaining}/${s.hp} HP">
      ${face(s.key, ids[index], true)}
      <span class="hp ${remaining <= s.hp / 3 ? 'low' : ''}">${remaining}<small> HP</small>
        <i style="width:${remaining / s.hp * 100}%"></i></span>
      <span class="slot-name">${esc(s.key)}</span>
      ${items ? '<div class="attached">' + items + '</div>' : ''}
      ${s.conditions.length ? '<div class="conditions">' + esc(s.conditions.join(' ')) + '</div>' : ''}
    </button>`;
  });
  return `<div class="zone ${mine ? 'me' : 'foe'}">
    <div class="identity">${icon(mine ? 'user' : 'bot')} ${mine ? '我方' : 'Codex'}
      <small>手牌 ${mine ? p.hand.length : p.hand}</small></div>
    <div class="bench" style="--count:${slots.length - 1}">${slots.slice(1).join('')}</div>
    ${slots[0]}${boardPiles(p, who)}
  </div>`;
}
function targetsFor(i) {
  const c = library[g.me.hand[i]];
  if (!g.myTurn || !c) return [];
  return g.me.slots.flatMap((s, j) => {
    if (c.basic) return j && !s ? [j] : [];
    if (!['精灵','能量','道具'].includes(c.kind)) return [];
    return s && (!c.from || library[s.key].name === c.from) ? [j] : [];
  });
}
let held = null;
function highlight() {
  const q = g.question;
  const targets = held === null ? [] : targetsFor(held);
  for (const slot of document.querySelectorAll('[data-pos]')) {
    const id = slot.dataset.pos;
    const choice = q?.choices.findIndex(c => c.value === id) ?? -1;
    slot.classList.toggle('target', targets.some(i => id === 'm' + i) || choice >= 0);
    const mark = choice < 0 ? null : amounts[choice] || (selection.includes(choice) ? '✓' : null);
    slot.querySelector('.draft')?.remove();
    if (q?.type === 'Choose starting pokemon' && id[0] === 'm' && slot.classList.contains('empty')) {
      const order = [...document.querySelectorAll('.me .bench .empty')].indexOf(slot);
      const pick = id === 'm0' ? (q.active ? 0 : -1) : order + Number(q.active);
      const chosen = selection[pick];
      if (chosen !== undefined) {
        slot.insertAdjacentHTML('beforeend', '<span class="draft" data-do="choose:' + chosen + '">' +
          face(q.choices[chosen].key, ids[0], true) + '</span>');
      }
    }
    if (mark) slot.dataset.mark = mark;
    else delete slot.dataset.mark;
  }
  for (const item of document.querySelectorAll('[data-hand]')) {
    const i = Number(item.dataset.hand);
    const choice = q?.type === 'Choose starting pokemon' ? q.choices.findIndex(c => c.value === i) : -1;
    const n = choice < 0 ? -1 : selection.indexOf(choice);
    item.classList.toggle('held', held === i || n >= 0);
    if (n >= 0) item.dataset.mark = !n && q.active ? '战斗' : '备战';
    else delete item.dataset.mark;
  }
  $('.arena').classList.toggle('aiming', held !== null);
}
function hold(i) {
  held = i;
  highlight();
  refreshPanel();
}
function handCard(i) {
  if (g.question?.type === 'Choose starting pokemon') {
    const choice = g.question.choices.findIndex(c => c.value === i);
    if (choice >= 0) return choose(choice, g.question);
  }
  if (held === i) return hold(null);
  if (targetsFor(i).length) return hold(i);
  interact(i);
}
function boardClick(who, i) {
  const choice = g.question?.choices.findIndex(c => c.value === (who === 'me' ? 'm' : 'o') + i) ?? -1;
  if (choice >= 0) return choose(choice, g.question);
  if (held !== null && who === 'me' && targetsFor(held).includes(i)) return send(['play', held, i]);
  if (g[who].slots[i]) inspect(who, i);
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
            '攻击 · ' + esc(m.label) + ' ' + esc(m.printedDamage ?? m.damage) + '　' + cost(m.cost),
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
function transferSourceValue(q, source) {
  if (q.type === 'Attach energy') return { index: source.value };
  return typeof source.value === 'string' ? { from: source.value } : { ...source.value };
}
function transferSources(q) {
  const sources = q.type === 'Attach energy' ? q.choices : q.sources;
  if (!q.type.includes('energy')) return sources;
  const counts = new Map();
  for (const source of sources) counts.set(source.label, (counts.get(source.label) || 0) + 1);
  const ordinal = new Map();
  return sources.flatMap(source => {
    const number = (ordinal.get(source.label) || 0) + 1;
    ordinal.set(source.label, number);
    const value = transferSourceValue(q, source);
    if (transfer.some(t => t.value.index === value.index && t.value.from === value.from)) return [];
    const label = counts.get(source.label) > 1 ? source.label + ' #' + number : source.label;
    return [{ ...source, label }];
  });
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
    (damage ? '已分配 ' + Object.values(amounts).reduce((a, b) => a + b, 0) + ' / ' + q.damage + '　' : '') + hint +
    (q.min != null
      ? ' 选择 ' + q.min + (q.max != null && q.max !== q.min ? ' 到 ' + q.max : '') + ' 张。'
      : '') +
    '</p>';
  if (q.peek) html += '<div class="note">看到的牌　' + esc(q.peek.join('、')) + '</div>';
  if (split) {
    const sources = transferSources(q);
    html +=
      '<div class="transfer">' +
      (sources.length ? selectBox('source', sources) : '<p>没有剩余的可选来源。</p>') +
      (q.type === 'Discard energy' ? '' : selectBox('dest', q.destinations)) +
      btn('＋ 加入选择', 'add', 'link', sources.length ? '' : 'disabled') +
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
          ) + (damage && mark ? btn('−', 'undo-damage:' + i, 'minus') : '');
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
  if (g.winner) return `<aside><h2>${g.winner === '平局' ? '平局' : esc(g.winner) + ' 获胜'}</h2>
    <div class="actions">${btn('逐步复盘', 'review', 'primary')}${btn('再来一局', 'start')}${btn('返回选牌', 'close')}</div></aside>`;
  if (g.question) return promptPanel(g.question);
  if (!g.myTurn) return `<aside class="wait"><h2>等待 Codex 行动</h2>
    <div class="actions">${btn('继续对练', 'continue', 'primary')}</div></aside>`;
  if (held !== null) return `<aside><h2>${esc(g.me.hand[held])}</h2>
    <p>选择场上亮起的目标</p><div class="actions">${btn('查看卡牌', 'detail:' + g.me.hand[held])}${btn('取消', 'release')}</div></aside>`;
  return `<aside><h2>你的回合</h2>
    <p>点选或拖动手牌出牌。点击场上卡牌使用特性、攻击或撤退。</p>
    <div class="actions">${btn('结束回合 →', 'pass', 'primary')}</div></aside>`;
}
function table(previous) {
  ids = g.ids;
  if (g.deckLists && (!previous || previous.winner)) {
    deckEdits = g.deckLists.map((codes, i) => {
      const original = presetCodes(ids[i]).sort();
      return [...codes].sort().every((code, j) => code === original[j]) ? null : codes;
    });
    saveSelection();
  }
  $('#mode').textContent = g.winner ? '对局结束' : g.turn ? '第 ' + g.turn + ' 回合' : '开局准备';
  $('#tools').innerHTML = btn(icon('deck') + '卡表', 'lists') + btn(icon('history') + '回溯', 'checkpoints') +
    iconBtn('flag', '对局选项', 'options');
  if (!$('.arena')) {
    app.innerHTML = `<div class="layout">
      <section class="arena" aria-label="对战牌桌"></section>
      <div class="rail">
        <div id="panel"></div>
        <aside class="practice-chat">
          <div class="tabs">${btn('对话', 'chat', 'active')}${btn('对局记录', 'logs')}</div>
          <div id="chat-messages" aria-live="polite"></div>
          <div class="log" hidden></div>
          <form id="practice-chat-form"><input name="message" maxlength="256" placeholder="问 Codex 或发「到你了」" aria-label="给 Codex 的消息" autocomplete="off" required>
            <button aria-label="发送">${icon('send')}</button></form>
        </aside>
      </div>
    </div>`;
    void refreshChat();
  }
  const arena = $('.arena');
  const stadium = g.me.stadium[0] || g.other.stadium[0];
  const count = g.me.hand.length;
  const hand = g.me.hand.map((key, i) => {
    const offset = Math.max(-5, Math.min(5, i - (count - 1) / 2));
    const can = (g.myTurn && g.playable.includes(i)) ||
      (g.question?.type === 'Choose starting pokemon' && g.question.choices.some(c => c.value === i));
    return `<button class="in-hand ${can ? 'can' : ''}" data-do="hand:${i}" data-hand="${i}"
      draggable="${g.myTurn}" title="${esc(key)}" style="--offset:${offset};--lift:${Math.min(18, offset ** 2)}px">
      ${face(key, ids[0], true)}<span>${esc(key)}</span></button>`;
  }).join('');
  const status = g.winner ? '终局' : g.question ? '等待你选择' : g.myTurn ? '我方回合' : '对方回合';
  const last = previous && previous.log.at(-1)?.id !== g.log.at(-1)?.id ? g.log.at(-1)?.line : null;
  arena.innerHTML = `<div class="mat"><div class="sight"></div></div>
    <div class="hidden-hand">${'<i class="back"></i>'.repeat(Math.min(14, g.other.hand))}</div>
    ${zone('other')}${zone('me')}
    <div class="midline">
      <div class="stadium">${stadium ? btn(esc(stadium), 'detail:' + stadium) + (g.myTurn ? btn('使用', 'stadium') : '') : '竞技场'}</div>
      <span class="turn ${g.question || g.myTurn ? '' : 'opponent'}">${status}</span>
    </div>
    <div class="hand ${count > 12 ? 'many' : ''}" style="--size:${Math.max(count, 1)}">${hand}</div>
    ${last ? '<div class="event">' + esc(last) + '</div>' : ''}`;
  $('.log').innerHTML = g.log.slice().reverse().map(r =>
    `<div><small>${r.turn || '开局'}</small>${esc(r.line)}</div>`).join('') || '<p>对局记录会显示在这里。</p>';
  refreshPanel();
  if (previous && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const slot of arena.querySelectorAll('[data-pos]')) {
      const pos = slot.dataset.pos;
      const side = pos[0] === 'm' ? 'me' : 'other';
      const old = previous[side].slots[pos.slice(1)];
      const next = g[side].slots[pos.slice(1)];
      if (next && old?.key !== next.key) slot.classList.add('arrive');
      if (next && next.damage > (old?.damage || 0)) slot.classList.add('hit');
    }
    if (count > previous.me.hand.length) $('.in-hand:last-child')?.classList.add('drawn');
  }
}


async function openCheckpoints() {
  try {
    const response = await fetch('/api/checkpoints');
    if (!response.ok) throw Error();
    const { rev: gameRevision, checkpoints } = await response.json();
    if (gameRevision !== rev) return toast('牌桌已更新，请重新打开回溯菜单');
    if (!checkpoints.length) return toast('还没有可以回溯的操作');
    const operations = {
      answer: '确认选择', play: '出牌', power: '使用特性', trainer: '使用道具',
      retreat: '撤退', stadium: '使用竞技场', attack: '攻击', pass: '结束回合',
      concede: '认输', 'reorder-hand': '调整手牌顺序', 'reorder-bench': '调整备战顺序',
    };
    const options = checkpoints.slice().reverse().map(step => ({
      label: '第 ' + step.turn + ' 回合 · ' + (step.seat === 1 ? '玩家' : 'Codex') +
        ' · ' + (operations[step.operation] || step.operation) + '（操作 ' + step.index + '）',
      value: step.index,
    }));
    open('回到操作之前',
      '<p>选中的操作及之后的操作会撤回。</p><select id="checkpoint">' +
      options.map(step => '<option value="' + step.value + '">' + esc(step.label) + '</option>').join('') +
      '</select>' + btn('确认回溯', 'rewind:' + gameRevision, 'primary'));
  } catch {
    toast('无法读取回溯列表');
  }
}
let chatBusy = false;
function updateChatState() {
  const next = $('[data-do="continue"]');
  if (next) {
    next.disabled = chatBusy;
    next.textContent = chatBusy ? 'Codex 正在思考…' : '继续对练';
  }
  const sendButton = $('#practice-chat-form button');
  if (sendButton) sendButton.disabled = chatBusy;
}
let chatRequest = 0;
async function refreshChat(text) {
  const panel = $('#chat-messages');
  if (!panel) return false;
  const request = ++chatRequest;
  try {
    const response = await fetch('/api/chat', text ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
    } : undefined);
    if (!response.ok) {
      if (text) toast((await response.json()).error);
      return false;
    }
    const { busy, messages, model } = await response.json();
    if (chatRequest !== request) return true;
    chatBusy = busy;
    updateChatState();
    const markup = (model ? '<small>对练模型 · ' + esc(model) + '</small>' : '') +
      (messages.length ? '' : '<p class="intro-chat">发「到你了」让我行动，或随时问我场上的情况。</p>') + messages.map(m => '<p><b>' + esc(m.author) + '</b> ' + esc(m.text) + '</p>').join('') +
      (busy ? '<p>Codex 正在处理…</p>' : '');
    if (panel.dataset.markup !== markup) {
      panel.innerHTML = markup;
      panel.dataset.markup = markup;
      panel.scrollTop = panel.scrollHeight;
    }
    return true;
  } catch {
    if (text) toast('无法发送，请稍后重试');
    return false;
  }
}
document.addEventListener('submit', async event => {
  if (event.target.id !== 'practice-chat-form') return;
  event.preventDefault();
  const input = event.target.elements.message;
  const text = input.value.trim();
  if (text && await refreshChat(text) && input.value.trim() === text) input.value = '';
});
setInterval(() => void refreshChat(), 1250);

function reset() {
  selection = [];
  amounts = {};
  transfer = [];
}
function refreshPanel() {
  const y = $('.options')?.scrollTop || 0;
  $('#panel').innerHTML = panel();
  highlight();
  updateChatState();
  if ($('.options')) $('.options').scrollTop = y;
}
function choose(i, q) {
  if (q.type === 'Put damage') {
    if (Object.values(amounts).reduce((a, b) => a + b, 0) + q.step > q.damage)
      return toast('已分完伤害，可用减号调整');
    amounts[i] = (amounts[i] || 0) + q.step;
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
  const source = $('#source');
  const from = transferSources(q)[source?.value];
  const to = q.destinations[$('#dest')?.value];
  if (!from || (!to && q.type !== 'Discard energy')) return toast('没有可选来源或目标');
  if (q.max != null && transfer.length >= q.max) return toast('已选到上限');
  const value = transferSourceValue(q, from);
  if (to) value.to = to.value;
  const sourceIndex = source.selectedIndex;
  const destIndex = $('#dest')?.selectedIndex;
  transfer.push({ value, label: from.label + (to ? ' → ' + to.label : '') });
  refreshPanel();
  if ($('#dest')) $('#dest').selectedIndex = destIndex;
  const remaining = $('#source');
  if (remaining) remaining.selectedIndex = Math.min(sourceIndex, remaining.options.length - 1);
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
    $('#online').textContent = '本地已连接';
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
    if (cmd || previous?.myTurn !== g?.myTurn || previous?.question?.id !== g?.question?.id) dlg.close();
    held = null;
    if (g) table(previous);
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
  if (['import-art', 'import-folder'].includes(e.target.id)) {
    const files = Array.from(e.target.files);
    e.target.value = '';
    if (files.length) importArt(files, e.target.dataset.key).catch(() => toast('无法导入卡图，请检查连接和浏览器存储'));
  }
  if (e.target.id === 'archive') loadReview(e.target.value);
  if (['turn', 'timeline'].includes(e.target.id)) showStep(Number(e.target.value));

  if (e.target.id === 'quick') {
    quick = e.target.checked;
    saveSelection();
  }
});
document.addEventListener('input', e => {
  if (['search', 'owned'].includes(e.target.id)) filterPool();
  if (e.target.id === 'find-art') showArt();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !dlg.open && held !== null) hold(null);
});
document.addEventListener('contextmenu', e => {
  const el = e.target.closest('[data-hand]');
  if (el) {
    e.preventDefault();
    detail(g.me.hand[el.dataset.hand]);
  }
});
dlg.addEventListener('click', e => {
  const box = dlg.getBoundingClientRect();
  if (e.target === dlg && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) dlg.close();
});
let drag;
document.addEventListener('dragstart', e => {
  const el = e.target.closest('[data-hand]');
  if (!el || !g.myTurn) return;
  const i = Number(el.dataset.hand);
  drag = { i, rev };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(i));
  if (targetsFor(i).length) hold(i);
  else $('.arena').classList.add('drop-play');
});
function dropTarget(e) {
  if (!drag || drag.rev !== rev || !e.target.closest('.zone, .midline, .arena') || e.target.closest('.hand')) return;
  const slot = e.target.closest('[data-pos]')?.dataset.pos;
  const c = library[g.me.hand[drag.i]];
  if (!['精灵', '道具', '能量'].includes(c.kind)) return 0;
  if (slot?.[0] === 'm' && targetsFor(drag.i).includes(+slot.slice(1))) return +slot.slice(1);
}
document.addEventListener('dragover', e => {
  if (dropTarget(e) !== undefined) e.preventDefault();
});
document.addEventListener('drop', e => {
  const target = dropTarget(e);
  if (target === undefined) return;
  e.preventDefault();
  send(['play', drag.i, target]);
});
document.addEventListener('dragend', () => {
  if (!drag) return;
  drag = null;
  $('.arena')?.classList.remove('drop-play');
  if (held !== null) hold(null);
});

document.addEventListener('click', async (e) => {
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
    case 'art': artDialog(); break;
    case 'folder-art': $('#import-folder').click(); break;
    case 'batch-art':
    case 'replace-art': {
      const input = $('#import-art');
      input.multiple = op === 'batch-art';
      input.dataset.key = a || '';
      input.click();
      break;
    }
    case 'reset-art':
      try {
        await persistScan(a, null);
        showArt();
        lobby();
      } catch { toast('无法还原卡图'); }
      break;
    case 'picker': picker(i); break;
    case 'cycle': pick(i, (ids[i] - 1 + j + presets.length) % presets.length + 1); break;
    case 'pick': pick(i, j); break;
    case 'swap':
      ids.reverse();
      deckEdits.reverse();
      saveSelection();
      lobby();
      break;
    case 'edit-deck': editor(i); break;
    case 'plus':
      editing.codes.push(library[a].code);
      filterPool();
      break;
    case 'minus':
      editing.codes.splice(editing.codes.indexOf(library[a].code), 1);
      filterPool();
      break;
    case 'default-deck':
      editing.codes = presetCodes(ids[editing.index]);
      filterPool();
      break;
    case 'save-deck': await saveDeck(); break;
    case 'logs':
    case 'chat':
      $('.log').hidden = op !== 'logs';
      $('#chat-messages').hidden = $('#practice-chat-form').hidden = op !== 'chat';
      for (const tab of document.querySelectorAll('.tabs button')) tab.classList.toggle('active', tab === el);
      break;
    case 'continue':
      $('[data-do="chat"]').click();
      await refreshChat('到你了');
      break;
    case 'options':
      open('对局选项', '<div class="actions">' + (g.winner ? '' : btn('认输', 'concede', 'danger')) +
        btn('重新选牌', 'close') + (editorAvailable ? '<a href="/editor/table/1">旧版牌桌</a>' : '') + '</div>');
      break;
    case 'lists':
      open('双方卡表', '<div class="actions">' + btn('我的卡表', 'list:0') + btn('Codex 卡表', 'list:1') + '</div>');
      break;
    case 'release': hold(null); break;
    case 'undo-damage':
      amounts[i] = Math.max(0, (amounts[i] || 0) - q.step);
      refreshPanel();
      break;

    case 'list':
      list(i);
      break;
    case 'sheet':
      window.open('/sheets/' + i + '.png', '_blank', 'noopener');
      break;
    case 'download': {
      const d = deckFor(i),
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
      send(['new', ...ids, quick, g?.deckLists || deckEdits]);
      break;
    case 'checkpoints':
      openCheckpoints();
      break;
    case 'rewind':
      if (a !== rev) return toast('牌桌已更新，请重新选择回溯点');
      if ($('#checkpoint') && confirm('回到所选操作之前？之后的双方操作都会撤回。')) {
        send(['rewind', Number($('#checkpoint').value)]);
      }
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
      boardClick(a, j);
      break;
    case 'hand':
      handCard(i);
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
      open('确定结束回合？', '<div class="actions">' + btn('继续操作', 'dismiss') + btn('结束回合', 'confirm-pass', 'primary') + '</div>');
      break;
    case 'confirm-pass':
      send(['pass']);
      break;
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
await loadScans();
await sync();
setInterval(() => sync(), 1000);
