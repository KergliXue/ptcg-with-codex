// Entry point for a self-contained single-file replay export. The server
// bundles this file (with spectator.js/util.js) and inlines it together with
// the game payload and style.css, so the resulting .html works offline.
import { Spectator } from './spectator.js';

const payloadEl = document.getElementById('replay-payload');
const root = document.getElementById('replay-root');
if (payloadEl && root) {
  let data;
  try {
    data = JSON.parse(payloadEl.textContent || '{}');
  } catch (error) {
    root.innerHTML = `<div class="state error"><strong>回放数据损坏</strong><span>无法解析内嵌的对局数据。</span></div>`;
    throw error;
  }
  try {
    window.__REPLAY_SPECTATOR__ = new Spectator(root, {
      record: data.record && typeof data.record === 'object' ? data.record : {},
      timeline: Array.isArray(data.timeline) ? data.timeline : [],
      gameId: data.gameId || '',
      seed: data.seed ?? data.record?.seed,
      modelA: data.modelA ?? data.record?.modelA,
      modelB: data.modelB ?? data.record?.modelB,
      autoPlay: true,
      showReplayLink: false,
      standalone: true,
    });
  } catch (error) {
    root.innerHTML = `<div class="state error"><strong>无法渲染回放</strong><span>${String(error?.message || error).replace(/[<>&]/g, '')}</span></div>`;
    throw error;
  }
}
