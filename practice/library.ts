import {
  cards,
  CardManager,
  DeckAnalyser,
  PokemonCard,
  EnergyCard,
  CardTag,
  Stage,
  CardType,
} from './core';
import { presets } from './presets.mjs';
import names from './cards.json';
import labels from './labels.json';
import chs from './cards-chs.json';

type Description = {
  id: string;
  alternate?: boolean;
  text?: string;
  effects?: Record<string, string>;
  printedDamage?: Record<string, string>;
};
const descriptions: Record<string, Description> = chs;

const manager = CardManager.getInstance();
manager.defineSet(cards);
export const cn = Object.fromEntries(Object.entries(names).map(([key, name]) => [name, key]));
export const title = (c: any) => cn[c.fullName] || c.name;
// Keep engine names for actions and replays. The same move name may have
// different effects on different cards (e.g. Cursed Blast).
export function move(a: any, card?: any) {
  const data = card && descriptions[title(card)];
  return {
    name: a.name,
    label: labels[a.name] || a.name,
    damage: a.damage,
    printedDamage: data?.printedDamage?.[a.name] ?? (a.damage ? String(a.damage) : ''),
    cost: a.cost?.map((t) => CardType[t]),
    text: data?.effects?.[a.name] ?? (a.text || '').trim(),
  };
}
const stages = { [Stage.BASIC]: '基础', [Stage.STAGE_1]: '1阶进化', [Stage.STAGE_2]: '2阶进化' };
const parents = new Map(cards.map(c => [c.name, title(c).split('·')[0]] as const));
const modifier = ({ type, value }) => ({ type: CardType[type], value: value ?? '×2' });
function rules(c: any) {
  const lines = [];
  if (c.tags.includes(CardTag.POKEMON_TERA)) lines.push('太晶 · 在备战区时不会受到招式的伤害。');
  if (c.tags.includes(CardTag.POKEMON_ex)) lines.push('宝可梦ex气绝时，对手拿取2张奖赏卡。');
  if (c.tags.includes(CardTag.ACE_SPEC)) lines.push('一副牌中只能放入1张 ACE SPEC 卡。');
  return lines;
}
export const library = Object.fromEntries(
  cards.map((c) => {
    const key = title(c);
    const data = descriptions[key];
    return [key, {
      chsId: data.id,
      alternate: !!data.alternate,
      rules: rules(c),
      stage: stages[c.stage],
      evolvesFrom: parents.get(c.evolvesFrom),
      types: c.cardType?.map(t => CardType[t]),
      weakness: c.weakness?.map(modifier),
      resistance: c.resistance?.map(modifier),
      name: c.name,
      code: c.fullName,
      hp: c.hp,
      energy: c instanceof EnergyCard ? c.provides.map(t => CardType[t]) : undefined,
      kind:
        c instanceof PokemonCard
          ? '精灵'
          : c instanceof EnergyCard
            ? '能量'
            : ['物品', '支援者', '竞技场', '道具'][c.trainerType],
      basic: c.stage === Stage.BASIC,
      from: c.evolvesFrom,
      retreat: c.retreat?.length,
      attacks: c.attacks?.map(a => move(a, c)),
      powers: c.powers?.map(a => move(a, c)),
      text: data.text || '',
    }];
  }),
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
export function validateDeck(input: unknown): string[] {
  if (!Array.isArray(input) || input.length !== 60 ||
      input.some(code => typeof code !== 'string' || !Object.hasOwn(cn, code))) {
    throw Error('卡组需要恰好 60 张练牌库中已支持的卡');
  }
  if (!new DeckAnalyser(input).isValid()) {
    throw Error('卡组不符合组牌规则，请检查基础宝可梦和同名卡数量');
  }
  return [...input];
}
export { presets };
