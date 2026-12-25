import { Injectable } from '@angular/core';
import {
  AlertPrompt, AttachEnergyPrompt, Card, CardList, CardTarget, CardType, ChooseCardsPrompt, ChooseEnergyPrompt, ChoosePokemonPrompt,
  ChoosePrizePrompt, ConfirmPrompt, GameMessage, GamePhase, GameWinner, OrderCardsPrompt,
  EnergyCard, MoveDamagePrompt, Player, PlayerType, PokemonSlot, Prompt, PutDamagePrompt,
  SelectPrompt, SlotType, SpecialCondition, State, StateLog,
  SuperType,
} from '@ptcg/common';
import { of } from 'rxjs';

import { AlertService } from './app/shared/alert/alert.service';
import { CardsBaseService } from './app/shared/cards/cards-base.service';
import { LocalGameState } from './app/shared/session/session.interface';
import { SessionService } from './app/shared/session/session.service';

interface Choice { value: number | string; key?: string; label: string }
interface Question {
  id: number; type: string; message: GameMessage; active?: boolean;
  min?: number; max?: number; allowCancel: boolean; choices: Choice[];
  targets: Choice[]; destinations: Choice[]; sources: Choice[];
  sameTarget?: boolean; differentTargets?: boolean; damage?: number; step?: number;
  cost?: string[]; limits?: { position: string; damage: number }[];
  energy?: { key: string; provides: string[]; provideAmount: number }[];
}
interface SlotView { stack: string[]; conditions: string[]; damage: number }
interface SeatView {
  name: string; hand: string[] | number; deck: number; prizes: number;
  discard: string[]; stadium: string[]; played: string[]; slots: (SlotView | null)[];
}
interface GameView {
  turn: number; phase: keyof typeof GamePhase; winner: string | null; active: string;
  myTurn: boolean; question: Question | null; me: SeatView; other: SeatView;
  log: { line: string; id: number }[];
}
interface Chat { busy: boolean; messages: { id: number; author: string; text: string }[] }
interface Update { rev: string; game: GameView | null }

const hidden = { name: 'Unknown', fullName: 'Unknown', superType: SuperType.NONE } as Card;
const ownId = 1;
const fallback = '/?classic=1';
const position = (target: CardTarget) =>
  (target.player === PlayerType.TOP_PLAYER ? 'o' : 'm') +
  (target.slot === SlotType.BENCH ? target.index + 1 : 0);
const fromPosition = (key: string): CardTarget => {
  const index = Number(key.slice(1));
  return {
    player: key[0] === 'o' ? PlayerType.TOP_PLAYER : PlayerType.BOTTOM_PLAYER,
    slot: index ? SlotType.BENCH : SlotType.ACTIVE,
    index: Math.max(0, index - 1),
  };
};
const slotNumber = (target: CardTarget) => target.slot === SlotType.BENCH ? target.index + 1 : 0;

@Injectable()
export class PracticeTableService {
  private readonly cardByName = new Map<string, Card>();
  private revision = '';
  private view: GameView | null = null;
  private busy = false;
  private startingActive?: number;
  private selectValues: number[] = [];
  private unsupported = false;
  private chat: Chat = { busy: false, messages: [] };

  constructor(
    private session: SessionService,
    private catalog: CardsBaseService,
    private alerts: AlertService,
  ) {}

  async start(): Promise<void> {
    for (const card of this.catalog.getCards()) this.cardByName.set(card.name, card);
    this.session.set({ clientId: ownId });
    await this.sync();
    if (this.view) {
      void this.refreshChat();
      window.setInterval(() => void this.sync(), 750);
      window.setInterval(() => void this.refreshChat(), 1250);
    }
  }

  private card(key: string): Card {
    return this.cardByName.get(key) || hidden;
  }

  private list(list: CardList, cards: string[] | number, secret = false) {
    list.cards = typeof cards === 'number' ? Array(cards).fill(hidden) : cards.map(key => this.card(key));
    list.isSecret = secret;
    list.isPublic = !secret;
    return list;
  }

  private player(view: SeatView, id: number): Player {
    const player = Object.assign(new Player(), { id, name: view.name });
    this.list(player.hand, view.hand, typeof view.hand === 'number');
    this.list(player.deck, view.deck, true);
    this.list(player.discard, view.discard);
    this.list(player.stadium, view.stadium);
    this.list(player.supporter, view.played);
    player.prizes = Array.from({ length: 6 }, (_, index) =>
      this.list(new CardList(), index < view.prizes ? 1 : 0, true));
    const [active, ...bench] = view.slots.map(slot => {
      const result = new PokemonSlot();
      if (!slot) return result;
      const cards = slot.stack.map(key => this.card(key));
      result.pokemons.cards = cards.filter(card => card.superType === SuperType.POKEMON) as typeof result.pokemons.cards;
      result.energies.cards = cards.filter(card => card.superType === SuperType.ENERGY) as typeof result.energies.cards;
      result.trainers.cards = cards.filter(card => card.superType === SuperType.TRAINER) as typeof result.trainers.cards;
      result.pokemons.isPublic = true;
      result.energies.isPublic = true;
      result.trainers.isPublic = true;
      result.damage = slot.damage;
      result.specialConditions = slot.conditions.map(key => SpecialCondition[key]);
      return result;
    });
    player.active = active;
    player.bench = bench;
    return player;
  }

  private prompt(q: Question, me: Player, other: Player): Prompt<unknown> | undefined {
    const { message, min, max, allowCancel, choices } = q;
    const options = { min, max, allowCancel };
    const slots = [SlotType.ACTIVE, SlotType.BENCH];
    const occupied = () => [me, other].flatMap((player, side) =>
      [player.active, ...player.bench].flatMap((slot, index) =>
        slot.getPokemonCard() ? [fromPosition((side ? 'o' : 'm') + index)] : []));
    const blockedTargets = (allowed: Choice[]) =>
      occupied().filter(target => !allowed.some(choice => choice.value === position(target)));
    const limits = () => (q.limits || []).map(limit => ({
      target: fromPosition(limit.position), damage: limit.damage,
    }));
    switch (q.type) {
      case 'Confirm':
        return new ConfirmPrompt(ownId, message);
      case 'Alert':
        return new AlertPrompt(ownId, message);
      case 'Select':
        this.selectValues = choices.map(choice => Number(choice.value));
        return new SelectPrompt(ownId, message, choices.map(choice => choice.label), { allowCancel });
      case 'Choose starting pokemon': {
        const selectingActive = q.active && this.startingActive === undefined;
        const blocked = me.hand.cards.flatMap((_, index) =>
          index === this.startingActive || !choices.some(choice => choice.value === index) ? [index] : []);
        const stage = selectingActive ? 'PRACTICE_CHOOSE_ACTIVE' : 'PRACTICE_CHOOSE_BENCH';
        return new ChooseCardsPrompt(ownId, stage as GameMessage, me.hand, {}, {
          min: selectingActive ? 1 : 0, max: selectingActive ? 1 : max - Number(q.active), blocked, allowCancel: false,
        });
      }
      case 'Choose cards':
      case 'Attach energy': {
        const length = Math.max(-1, ...choices.map(choice => Number(choice.value))) + 1;
        const cards = new CardList();
        const blocked: number[] = [];
        cards.cards = Array.from({ length }, (_, index) => {
          const choice = choices.find(item => item.value === index);
          if (!choice) blocked.push(index);
          return choice?.key ? this.card(choice.key) : hidden;
        });
        if (q.type === 'Attach energy') {
          return new AttachEnergyPrompt(ownId, message, cards, PlayerType.ANY, slots, {}, {
            ...options, blocked, blockedTo: blockedTargets(q.targets),
            sameTarget: !!q.sameTarget, differentTargets: !!q.differentTargets,
          });
        }
        return new ChooseCardsPrompt(ownId, message, cards, {}, {
          ...options, blocked, isSecret: choices.every(choice => !choice.key),
        });
      }
      case 'Choose pokemon':
        return new ChoosePokemonPrompt(ownId, message, PlayerType.ANY, slots, {
          ...options, blocked: blockedTargets(choices),
        });
      case 'Choose energy':
        return new ChooseEnergyPrompt(ownId, message, q.energy.map(energy => ({
          card: this.card(energy.key) as EnergyCard,
          provides: energy.provides.map(type => CardType[type]), provideAmount: energy.provideAmount,
        })), q.cost.map(type => CardType[type]), { allowCancel });
      case 'Put damage':
        if (q.step === 10) return new PutDamagePrompt(ownId, message, PlayerType.ANY, slots,
          q.damage, limits(), { allowCancel, blocked: blockedTargets(q.targets) });
        break;
      case 'Move damage':
        if (q.step === 10) return new MoveDamagePrompt(ownId, message, PlayerType.ANY, slots, limits(), {
          ...options, blockedFrom: blockedTargets(q.sources), blockedTo: blockedTargets(q.destinations),
        });
        break;
      case 'Choose prize':
        if (choices.length === me.getPrizeLeft()) {
          return new ChoosePrizePrompt(ownId, message, { count: min, allowCancel });
        }
        break;
      case 'Order cards':
        if (choices.length === max && choices.every(choice => choice.key)) {
          const cards = new CardList();
          cards.cards = choices.map(choice => this.card(choice.key));
          return new OrderCardsPrompt(ownId, message, cards, { allowCancel });
        }
        break;
    }
    return undefined;
  }

  private publish() {
    const view = this.view;
    if (!view) return;
    const state = new State();
    state.players = [this.player(view.me, ownId), this.player(view.other, 2)];
    state.activePlayer = view.active === view.me.name ? 0 : 1;
    state.turn = view.turn;
    state.phase = GamePhase[view.phase] ?? GamePhase.ATTACK;
    state.winner = !view.winner ? GameWinner.NONE : view.winner === view.me.name ? GameWinner.PLAYER_1
      : view.winner === view.other.name ? GameWinner.PLAYER_2 : GameWinner.DRAW;
    const question = view.question;
    const prompt = question && this.prompt(question, state.players[0], state.players[1]);
    this.unsupported = !!question && !prompt;
    if (prompt) {
      prompt.id = question.id * 2 + 2 + Number(this.startingActive !== undefined);
      state.prompts = [prompt];
    } else if (!view.myTurn && !view.winner) {
      state.prompts = [new AlertPrompt(2, 'NOT_YOUR_TURN' as GameMessage)];
    }
    const previous = this.session.session.gameStates[0];
    const game: LocalGameState = {
      gameId: 1, localId: 1, stateData: '', clientIds: [1, 2], timeLimit: 0, recordingEnabled: false,
      playerStats: [], deleted: false, gameOver: previous?.gameOver ?? false, switchSide: false,
      promptMinimized: previous?.state.prompts[0]?.id === prompt?.id && !!previous?.promptMinimized,
      state, replayPosition: 0,
      logs: this.logs(view),
    };
    this.session.set({ gameStates: [game] });
  }

  private logs(view: GameView): StateLog[] {
    const status = this.chat.busy ? [{ id: 999999, author: 'Codex', text: '正在处理…' }] : [];
    const lines = [
      ...view.log,
      ...[...this.chat.messages, ...status].map(message => ({
        id: 1000000 + message.id,
        line: message.author + ' · ' + message.text,
      })),
    ];
    return lines.map(log => ({
      id: log.id, client: 0, message: 'PRACTICE_LINE', params: { line: log.line },
    } as unknown as StateLog));
  }

  private async refreshChat(text?: string) {
    try {
      const response = await fetch('/api/chat', text ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      } : undefined);
      if (!response.ok) {
        if (text) this.alerts.toast((await response.json()).error);
        return;
      }
      const chat: Chat = await response.json();
      if (JSON.stringify(chat) === JSON.stringify(this.chat)) return;
      this.chat = chat;
      const game = this.session.session.gameStates[0];
      if (game && this.view) this.session.set({ gameStates: [{ ...game, logs: this.logs(this.view) }] });
    } catch {
      if (text) this.alerts.toast('无法发送，请稍后重试');
    }
  }

  get needsClassic(): boolean { return this.unsupported; }

  private async sync(cmd?: unknown[]) {
    if (this.busy) {
      if (!cmd) return;
      await new Promise(resolve => setTimeout(resolve, 100));
      return this.sync(cmd);
    }
    this.busy = true;
    try {
      const response = cmd ? await fetch('/api/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rev: this.revision, cmd }),
      }) : await fetch('/api/state?rev=' + this.revision);
      if (response.status === 204) return;
      const update = await response.json() as Update & { error?: string };
      if (!response.ok) {
        this.alerts.toast(update.error || 'Unable to update game');
        return;
      }
      if (!update.game) {
        window.location.replace('/');
        return;
      }
      if (this.view?.question?.id !== update.game.question?.id) this.startingActive = undefined;
      this.revision = update.rev;
      this.view = update.game;
      this.publish();
    } catch {
      this.alerts.toast('Unable to connect to the local practice room');
    } finally {
      this.busy = false;
    }
  }

  getPlayerStats() { return of({ playerStats: [] }); }
  passTurnAction() { void this.sync(['pass']); }
  attack(_id: number, name: string) { void this.sync(['attack', name]); }
  ability(_id: number, name: string, target: CardTarget) { void this.sync(['power', name, slotNumber(target)]); }
  stadium() { void this.sync(['stadium']); }
  trainer(_id: number, name: string, target: CardTarget) { void this.sync(['trainer', name, slotNumber(target)]); }
  playCardAction(_id: number, handIndex: number, target: CardTarget) {
    if (target.player === PlayerType.TOP_PLAYER) return;
    void this.sync(['play', handIndex, slotNumber(target)]);
  }
  retreatAction(_id: number, to: number) { void this.sync(['retreat', to + 1]); }
  reorderBenchAction(_id: number, from: number, to: number) { void this.sync(['reorder-bench', from, to]); }
  reorderHandAction(_id: number, order: number[]) { void this.sync(['reorder-hand', order]); }
  appendLogAction(_id: number, text: string) { void this.refreshChat(text); }
  leave() { window.location.assign(fallback); }

  setPromptMinimized(_id: number, promptMinimized: boolean) {
    const game = this.session.session.gameStates[0];
    if (game && game.promptMinimized !== promptMinimized) {
      this.session.set({ gameStates: [{ ...game, promptMinimized }] });
    }
  }

  resolvePrompt(_game: number, id: number, value: any) {
    const question = this.view?.question;
    if (!question || this.session.session.gameStates[0]?.state.prompts[0]?.id !== id) return;
    switch (question.type) {
      case 'Choose starting pokemon':
        if (question.active && this.startingActive === undefined) {
          if (!Array.isArray(value) || value.length !== 1) return;
          this.startingActive = value[0];
          this.publish();
          return;
        }
        value = question.active ? [this.startingActive, ...value] : value;
        break;
      case 'Select':
        value = value === null ? null : this.selectValues[value];
        break;
      case 'Attach energy':
        value = value === null ? null : value.map(item => ({ index: item.index, to: position(item.to) }));
        break;
      case 'Put damage':
        value = value === null ? null : value.map(item => ({ damage: item.damage, target: position(item.target) }));
        break;
      case 'Move damage':
        value = value === null ? null : value.map(item => ({ from: position(item.from), to: position(item.to) }));
        break;
      case 'Choose pokemon':
        value = value === null ? null : value.map(position);
        break;
    }
    void this.sync(['answer', value]);
  }
}
