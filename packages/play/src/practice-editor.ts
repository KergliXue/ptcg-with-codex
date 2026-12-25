import { APP_INITIALIZER, Component, Injectable, NgModule } from '@angular/core';
import { BrowserModule } from '@angular/platform-browser';
import { platformBrowserDynamic } from '@angular/platform-browser-dynamic';
import { DndModule } from '@ng-dnd/core';
import { DndMultiBackendModule, HTML5ToTouch, MultiBackend } from '@ng-dnd/multi-backend';
import { TranslateLoader, TranslateModule, TranslateService } from '@ngx-translate/core';
import { RouterModule } from '@angular/router';
import { Card, CardType, EnergyCard, PokemonCard, TrainerCard } from '@ptcg/common';
import { from, of } from 'rxjs';

import { ApiService } from './app/api/api.service';
import { AvatarService } from './app/api/services/avatar.service';
import { GameService } from './app/api/services/game.service';
import { TableModule } from './app/table/table.module';
import { TableComponent } from './app/table/table.component';
import { PracticeTableService } from './practice-table.service';
import { DeckService } from './app/api/services/deck.service';
import { DeckEditComponent } from './app/deck/deck-edit/deck-edit.component';
import { DeckModule } from './app/deck/deck.module';
import { AlertService } from './app/shared/alert/alert.service';
import { CardsBaseService } from './app/shared/cards/cards-base.service';

const storageKey = 'ryuu-practice-selection';
interface Draft {
  ids: number[];
  edits: (string[] | null)[];
}
interface CatalogCard {
  kind: 'pokemon' | 'energy' | 'trainer';
  properties: Partial<Card>;
  types: (keyof typeof CardType)[];
  art?: { sheet: number; x: number; y: number; width: number; height: number };
}
interface Preset {
  id: number;
  name: string;
  cards: { code: string; count: number }[];
}

function draft(): Draft {
  return JSON.parse(sessionStorage.getItem(storageKey) || '{"ids":[9,1],"edits":[null,null]}');
}

@Injectable()
class PracticeCatalog extends CardsBaseService {
  presets: Preset[] = [];
  private scans = new Map<string, string>();

  async load(): Promise<void> {
    const [response, cleanArt] = await Promise.all([
      fetch('/api/editor/catalog'),
      fetch('/art/index.json')
        .then(result => result.ok ? result.json() as Promise<Record<string, string>> : {})
        .catch(() => ({})),
    ]);
    if (!response.ok) throw new Error('Unable to load the practice card library');
    const { cards, presets } = await response.json() as { cards: CatalogCard[]; presets: Preset[] };
    this.presets = presets;
    const sheets = new Map<number, Promise<HTMLImageElement>>();
    const definitions = await Promise.all(cards.map(async entry => {
      const prototype = { pokemon: PokemonCard, energy: EnergyCard, trainer: TrainerCard }[entry.kind];
      const card = Object.assign(Object.create(prototype.prototype), entry.properties) as Card;
      const types = entry.types.map(type => CardType[type]).filter(type => typeof type === 'number');
      if (card instanceof PokemonCard) card.cardTypes = types;
      if (card instanceof EnergyCard) card.provides = types;
      const clean = cleanArt[card.fullName];
      if (clean) {
        this.scans.set(card.fullName, '/art/' + clean);
      } else if (entry.art) {
        const { sheet, x, y, width, height } = entry.art;
        if (!sheets.has(sheet)) {
          const image = new Image();
          image.src = '/sheets/' + sheet + '.png';
          sheets.set(sheet, image.decode().then(() => image));
        }
        const image = await sheets.get(sheet);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(image, x, y, width, height, 0, 0, width, height);
        this.scans.set(card.fullName, canvas.toDataURL());
      }
      return card;
    }));
    this.loadCardsData({ cardsInfo: { formats: [], cardsTotal: definitions.length, hash: '' }, cards: definitions });
  }

  override getScanUrl(card: Card): string {
    return this.scans.get(card.fullName) || '/editor/assets/cardback.png';
  }
}

@Injectable()
class PracticeDeckService {
  constructor(private catalog: PracticeCatalog, private alerts: AlertService) {}

  getDeck(id: number) {
    const selection = draft();
    const preset = this.catalog.presets.find(item => item.id === selection.ids[id]);
    if (!preset) return from(Promise.reject(new Error('Unknown practice deck')));
    const cards = selection.edits[id] || preset.cards.flatMap(card => Array(card.count).fill(card.code));
    return of({ ok: 1, deck: { id, name: preset.name, cards, cardType: [], formatNames: [], isValid: true } });
  }

  saveDeck(id: number, name: string, cards: string[]) {
    return from(this.save(id, cards));
  }

  private async save(id: number, cards: string[]) {
    const response = await fetch('/api/editor/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cards),
    });
    if (!response.ok) {
      const { error } = await response.json();
      this.alerts.toast(error);
      throw { handled: true };
    }
    const selection = draft();
    selection.edits[id] = cards;
    sessionStorage.setItem(storageKey, JSON.stringify(selection));
    return { ok: 1 };
  }
}

@Component({ selector: 'ptcg-app', template: '<nav *ngIf="battle"><a href="/?classic=1">{{table.needsClassic ? "前往练牌页结算效果" : "练牌选项 · 回溯 · 复盘"}}</a></nav><router-outlet></router-outlet>', styles: [':host { display: block; height: 100%; position: relative; --card-size: clamp(48px, min(11.1dvh, 8vw), 110px); } nav { position: absolute; right: 12px; top: 6px; z-index: 4; background: #102635; color: white; padding: 4px 8px; } nav a { color: #bdebf1; } :host ::ng-deep ptcg-table ptcg-board { min-height: 0; background: radial-gradient(ellipse at center, #2c5760, #142e41 75%); } :host ::ng-deep ptcg-table .ptcg-board-player:first-child { border-bottom: 1px solid #ffffff35; }'] })
class PracticeEditorComponent {
  readonly battle = window.location.pathname === '/editor/table/1';
  constructor(public table: PracticeTableService) {}
}

@Component({ template: '' })
class ReturnToPracticeComponent {
  constructor() { window.location.replace('/'); }
}

class PracticeTranslations implements TranslateLoader {
  getTranslation() {
    return from(fetch('/editor/assets/i18n/en.json').then(response => response.json()));
  }
}

function initialize(catalog: PracticeCatalog, translations: TranslateService, table: PracticeTableService) {
  return async () => {
    await Promise.all([catalog.load(), translations.use('en').toPromise()]);
    translations.setTranslation('en', {
      GAME_MESSAGES: {
        GO_FIRST: '你赢得了掷硬币。请选择先攻或后攻。',
        PRACTICE_CHOOSE_ACTIVE: '选择战斗宝可梦',
        PRACTICE_CHOOSE_BENCH: '选择备战宝可梦',
      },
      PRACTICE_GO_FIRST: '先攻',
      PRACTICE_GO_SECOND: '后攻',
      GAME_LOGS: { PRACTICE_LINE: '{{line}}' },
      TABLE_DISCONNECTED: 'Local seat',
      TABLE_LOGS: '对局与 Codex',
      MESSAGES_ENTER_MESSAGE: '发「到你了」或「复盘」',
    }, true);
    if (window.location.pathname === '/editor/table/1') await table.start();
  };
}

@NgModule({
  declarations: [PracticeEditorComponent, ReturnToPracticeComponent],
  imports: [
    BrowserModule, DeckModule, TableModule, DndMultiBackendModule,
    RouterModule.forRoot([
      { path: 'table/:gameId', component: TableComponent },
      { path: 'practice-deck/:deckId', component: DeckEditComponent },
      { path: '**', component: ReturnToPracticeComponent },
    ]),
    DndModule.forRoot({ backend: MultiBackend, options: HTML5ToTouch }),
    TranslateModule.forRoot({ loader: { provide: TranslateLoader, useClass: PracticeTranslations } }),
  ],
  providers: [
    PracticeCatalog, PracticeTableService, AvatarService,
    { provide: GameService, useExisting: PracticeTableService },
    { provide: CardsBaseService, useExisting: PracticeCatalog },
    { provide: DeckService, useClass: PracticeDeckService },
    { provide: ApiService, useValue: { getApiUrl: () => '' } },
    { provide: APP_INITIALIZER, multi: true, useFactory: initialize, deps: [PracticeCatalog, TranslateService, PracticeTableService] },
  ],
  bootstrap: [PracticeEditorComponent],
})
class PracticeEditorModule {}

platformBrowserDynamic().bootstrapModule(PracticeEditorModule).catch(error => {
  console.error(error);
  document.querySelector('ptcg-app').textContent = 'Unable to load the Ryuu deck editor.';
});
