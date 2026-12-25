import { expect, test } from 'bun:test';
import { createChat, practiceCLI, cliFailure } from './chat.mjs';

const myTurn = { turn: 3, active: 'Codex', me: { name: 'Codex' }, myTurn: true };
const waiting = { ...myTurn, myTurn: false };
const done = { ...waiting, turn: 4, active: '玩家' };
function scenario(states, script) {
  const actions = [], tokens = [];
  let table = { log: [] };
  const chat = createChat({
    getTable: () => table, getPrivate: () => states[actions.length],
    apply: cmd => actions.push(cmd),
    invoke: async (_, permit) => {
      const token = 'Bearer ' + permit.token;
      tokens.push(token);
      await script(command => chat.seat(token, { operation: 'move', command }), tokens.length);
    },
  });
  async function idle() {
    for (let i = 0; i < 100 && chat.status().busy; i++) await Bun.sleep(1);
    expect(chat.status().busy).toBe(false);
  }
  chat.submit('到你了');
  return { actions, tokens, chat, idle, replace: () => { table = { log: [] }; chat.onChange(); } };
}

test('one action per CLI invocation continues through prompts and ends on handoff', async () => {
  const commands = [['play', 1], ['answer', [0]], ['power', '侦察指令', 1], ['attack', '幻影潜袭']];
  const result = scenario([myTurn, { ...waiting, question: {} }, myTurn, myTurn, done],
    (move, n) => {
      move(commands[n - 1]);
      if (n === 2) throw Error('CLI exited after a successful move');
    });
  await result.idle();
  expect(result.actions).toEqual(commands);
  expect(new Set(result.tokens).size).toBe(4);
  expect(result.chat.seat(result.tokens.at(-1), { operation: 'state' })).toEqual({ forbidden: true });
});

test('player prompt pauses, then automatically resumes the same turn only', async () => {
  const states = [myTurn, waiting, done];
  const result = scenario(states, (move, n) => move(n === 1 ? ['play', 0] : ['pass']));
  await result.idle();
  expect(result.actions).toHaveLength(1);
  states[1] = myTurn;
  result.chat.onChange();
  await result.idle();
  expect(result.actions).toEqual([['play', 0], ['pass']]);
  states[2] = { ...myTurn, turn: 5 };
  result.chat.onChange();
  expect(result.tokens).toHaveLength(2);
});

test('no progress, illegal actions and switched tables never force a pass', async () => {
  const stuck = scenario([{ ...waiting, question: {} }], move => {
    move(['pass']);
    move(['concede']);
  });
  await stuck.idle();
  expect(stuck.actions).toEqual([]);
  expect(stuck.tokens).toHaveLength(2);
  const result = scenario([myTurn], async move => { await Bun.sleep(1); move(['pass']); });
  result.replace();
  await result.idle();
  expect(result.actions).toEqual([]);
});

test('setup going first continues to the first real turn', async () => {
  const setup = { ...waiting, phase: 'SETUP', turn: 0, question: {} };
  const result = scenario([setup, { ...myTurn, turn: 1 }, { ...done, turn: 2 }],
    (move, n) => move(n === 1 ? ['answer', [1]] : ['pass']));
  await result.idle();
  expect(result.actions).toHaveLength(2);
});

test('desktop CLI takes priority over PATH while an explicit binary wins', () => {
  const env = { CODEX_APP_RUNTIME_CLI_PATH: '/desktop/codex' };
  const which = path => path === 'codex' ? '/old/codex' : path;
  expect(practiceCLI(env, which, 'darwin')).toBe('/desktop/codex');
  expect(practiceCLI({ ...env, PRACTICE_CODEX_BIN: '/custom' }, which)).toBe('/custom');
  expect(practiceCLI({}, which, 'linux')).toBe('/old/codex');
});

test('unavailable models do not trigger a login warning or a second request', async () => {
  const failed = scenario([myTurn], () => { throw cliFailure('model_not_found PRIVATE_DETAILS'); });
  await failed.idle();
  expect(failed.tokens).toHaveLength(1);
  expect(failed.actions).toHaveLength(0);
  const { messages, model } = failed.chat.status();
  expect(model).toBe(process.env.PRACTICE_CODEX_MODEL?.trim() || 'gpt-6.3-astra');
  const message = messages.at(-1).text;
  expect(message).toContain(model);
  expect(message).not.toContain('登录');
  expect(message).not.toContain('PRIVATE_DETAILS');
  expect(cliFailure('token_expired').message).toContain('登录');
  expect(cliFailure('usage_limit_reached').message).toContain('上限');
});
