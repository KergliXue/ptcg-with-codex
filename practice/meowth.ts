import { PokemonCard, Stage, CardType as T } from './vendor/game';
import { DRAW_CARDS, WAS_ATTACK_USED } from './vendor/game/store/prefabs/prefabs';
import type { Effect } from './vendor/game/store/effects/effect';
import type { StoreLike, State } from './vendor/game';

// The 70 HP printing supplied on sheets 6 and 7, not the older SSH card.
export class MeowthCN extends PokemonCard {
  stage = Stage.BASIC;
  name = 'Galarian Meowth';
  set = 'CN';
  setNumber = '060';
  fullName = 'Galarian Meowth CN';
  cardImage = '';
  regulationMark = 'J';
  hp = 70;
  cardType = [T.METAL];
  retreat = [T.COLORLESS];
  weakness = [{ type: T.FIRE }];
  resistance = [{ type: T.GRASS, value: -30 }];
  attacks = [
    { name: '聚宝功', cost: [T.COLORLESS], damage: 10, text: '抽 1 张牌。' },
    { name: '宝物突进', cost: [T.METAL], damage: 0, text: '手牌张数 × 10。' },
  ];
  reduceEffect(store: StoreLike, state: State, effect: Effect) {
    if (WAS_ATTACK_USED(effect, 0, this)) return DRAW_CARDS(store, state, effect.player, 1);
    if (WAS_ATTACK_USED(effect, 1, this)) effect.damage = effect.player.hand.cards.length * 10;
    return state;
  }
}
