import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cards, CardType } from './core.ts';
import { library, title } from './library.ts';
import { importNodeCG } from './import-nodecg.mjs';
import { editorCatalog } from './editor-catalog.mjs';

test('every printing has a unique CHS ID, translated effects and intact engine identifiers', () => {
  const entries = Object.values(library);
  expect(new Set(entries.map(c => c.chsId)).size).toBe(116);
  expect(entries.filter(c => c.alternate)).toHaveLength(27);
  for (const card of cards) {
    const entry = library[title(card)];
    expect(entry.chsId).toMatch(/^[a-z0-9.]+-[a-z0-9]+$/i);
    expect(entry.code).toBe(card.fullName);
    if (entry.hp) {
      expect(entry.stage).toBeTruthy();
      expect(entry.types).toEqual(card.cardType.map(t => CardType[t]));
      if (!entry.basic) expect(entry.evolvesFrom).toMatch(/\p{Script=Han}/u);
    } else {
      expect(entry.text).toMatch(/\p{Script=Han}/u);
    }
    for (const kind of ['attacks', 'powers']) {
      for (const [i, original] of (card[kind] || []).entries()) {
        const m = entry[kind][i];
        expect(m.name).toBe(original.name);
        expect(m.label).toMatch(/\p{Script=Han}/u);
        expect(m.damage).toBe(original.damage);
        expect(m.cost).toEqual(original.cost?.map(t => CardType[t]));
        if (original.text?.trim() || !original.damage) expect(m.text).toMatch(/\p{Script=Han}/u);
      }
    }
  }
});

test('similar cards and shared moves keep printing-specific artwork, damage and text', () => {
  expect(library['雪童子·冰砾'].chsId).not.toBe(library['雪童子'].chsId);
  expect(library['雪童子·冰砾'].attacks[0].printedDamage).toBe('10+');
  expect(library['赛富豪ex'].attacks[0].printedDamage).toBe('50×');
  expect(library['彷徨夜灵'].powers[0].text).toContain('5个');
  expect(library['黑夜魔灵'].powers[0].text).toContain('13个');
  const { properties, types } = editorCatalog().cards.find(c => c.properties.name === '愿增猿');
  expect(properties.powers[0].text).toBe(library['愿增猿'].powers[0].text);
  expect(types).toEqual(library['愿增猿'].types);
});

test('offline import handles disguised WebP and keeps the previous index on failure', async () => {
  const source = await mkdtemp(join(tmpdir(), 'ryuu-chs-'));
  const output = join(source, 'out');
  try {
    const png = await readFile(join(import.meta.dir, '../packages/play/src/assets/energy-types.png'));
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const entries = Object.values(library);
    const path = entry => join(source, entry.chsId + '.png');
    for (const c of entries) await writeFile(path(c), c === entries[0] ? webp : png);
    const index = await importNodeCG(source, output);
    expect(new Set(Object.values(index)).size).toBe(116);
    expect(index[entries[0].code]).toEndWith('.webp');
    expect(index[entries[1].code]).toEndWith('.png');
    expect(await readFile(join(output, index[entries[0].code]))).toEqual(webp);
    await writeFile(path(entries[1]), 'broken');
    await expect(importNodeCG(source, output)).rejects.toThrow(entries[1].chsId);
    expect(JSON.parse(await readFile(join(output, 'index.json'), 'utf8'))).toEqual(index);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
