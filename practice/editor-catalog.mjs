import * as game from './core';
import { library, presets, title } from './library';

export function editorCatalog() {
  const art = new Map();
  for (const preset of presets) {
    preset.cards.forEach(({ key }, index) => {
      if (art.has(key)) return;
      const compact = preset.id === 3;
      art.set(key, {
        sheet: preset.id,
        x: (compact ? 374 : 226) + (index % 8) * (compact ? 148 : 185),
        y: 40 + Math.floor(index / 8) * (compact ? 202.1 : 253),
        width: compact ? 136 : 173,
        height: compact ? 190 : 241,
      });
    });
  }
  return {
    presets: presets.map(({ id, name, cards }) => ({
      id, name, cards: cards.map(({ key, count }) => ({ code: library[key].code, count })),
    })),
    cards: game.cards.map(card => {
      const kind = card instanceof game.PokemonCard ? 'pokemon' :
        card instanceof game.EnergyCard ? 'energy' : 'trainer';
      const key = title(card);
      const entry = library[key];
      const properties = {
        ...card, name: key, text: entry.text,
        attacks: card.attacks?.map((a, i) => ({ ...a, name: entry.attacks[i].label, text: entry.attacks[i].text })),
        powers: card.powers?.map((a, i) => ({ ...a, name: entry.powers[i].label, text: entry.powers[i].text })),
      };
      return {
        kind,
        properties,
        types: (card.cardType || card.provides || []).map(type => game.CardType[type]),
        art: art.get(key),
      };
    }),
  };
}
