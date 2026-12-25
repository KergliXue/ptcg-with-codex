import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trainRun } from './train/trainer.mjs';
import { loadReplay } from './train/replay-data.mjs';
import { buildStandaloneReplayHtml, exportFileName } from './train/export.mjs';

test('single-file replay export embeds a verified game and needs no server', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-replay-export-'));
  try {
    const runId = 'export-unit';
    trainRun({
      root, runId, seed: 'export-unit-seed', label: '导出测试',
      iterations: 1, gamesPerIter: 1, maxSteps: 80, epochs: 1,
      checkpointEvery: 1, minibatch: 256,
    });
    const gameId = `${runId}__it001__g00`;

    const replay = loadReplay(root, gameId);
    expect(replay).not.toBeNull();
    expect(replay.record.gameId).toBe(gameId);
    expect(replay.timeline.length).toBeGreaterThan(1);
    expect(loadReplay(root, 'missing-game')).toBeNull();
    expect(loadReplay(root, '../etc/passwd')).toBeNull();

    const html = await buildStandaloneReplayHtml(root, gameId);
    expect(typeof html).toBe('string');
    expect(html).toContain('id="replay-root"');
    // Fully self-contained: no external scripts/styles are referenced.
    expect(html).not.toMatch(/<script[^>]+\bsrc=/);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/);

    const payloadMatch = /<script id="replay-payload" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    expect(payloadMatch).not.toBeNull();
    const payload = JSON.parse(payloadMatch[1]);
    expect(payload.gameId).toBe(gameId);
    expect(payload.timeline.length).toBe(replay.timeline.length);
    expect(payload.modelA).toBeTruthy();
    expect(payload.modelB).toBeTruthy();
    // Both seats' visible boards are present for every step, but the bulky
    // duplicated engine input/playable/ids data was stripped.
    expect(payload.timeline[0].views[1].me).toBeTruthy();
    expect(payload.timeline[0].views[2].me).toBeTruthy();
    expect(payload.timeline[0].input).toBeUndefined();
    expect(payload.timeline[0].views[1].playable).toBeUndefined();
    expect(payload.timeline[0].views[1].ids).toBeUndefined();

    // The inlined client bundle must be valid standalone JavaScript.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    expect(() => new Function(scripts[scripts.length - 1][1])).not.toThrow();

    expect(exportFileName(gameId)).toBe(`${gameId}.html`);
    await expect(buildStandaloneReplayHtml(root, 'missing-game')).resolves.toBeNull();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
