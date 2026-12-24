import {
  cards,
  CardManager,
  DeckAnalyser,
  PokemonCard,
  EnergyCard,
  TrainerType,
  Stage,
  CardType,
} from './core';
import { presets } from './presets.mjs';
import names from './cards.json';
import labels from './labels.json';

const manager = CardManager.getInstance();
manager.defineSet(cards);
export const cn = Object.fromEntries(Object.entries(names).map(([key, name]) => [name, key]));
export const title = (c: any) => cn[c.fullName] || c.name;
export const move = (a: any) => ({
  name: a.name,
  label: labels[a.name] || a.name,
  damage: a.damage,
  cost: a.cost?.map((t) => CardType[t]),
  text: a.text,
});
export const library = Object.fromEntries(
  cards.map((c) => [
    title(c),
    {
      name: c.name,
      code: c.fullName,
      hp: c.hp,
      kind:
        c instanceof PokemonCard
          ? '精灵'
          : c instanceof EnergyCard
            ? '能量'
            : ['物品', '支援者', '竞技场', '道具'][c.trainerType],
      basic: c.stage === Stage.BASIC,
      from: c.evolvesFrom,
      retreat: c.retreat?.length,
      attacks: c.attacks?.map(move),
      powers: c.powers?.map(move),
      text: c.text,
    },
  ]),
);
export function deck(id: number) {
  const d = presets.find((p) => p.id === id);
  if (!d) throw Error('找不到预设');
  return d.cards.flatMap((c) => Array(c.count).fill(names[c.key]));
}
for (const d of presets) {
  const list = deck(d.id);
  if (list.some((k) => !cn[k]) || !new DeckAnalyser(list).isValid()) throw Error('无效卡组 ' + d.name);
}
export { presets };
