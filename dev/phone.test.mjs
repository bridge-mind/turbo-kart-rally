// Phone controller checks without a browser, network or packages: node --test dev/phone.test.mjs (Node 22.7+)
import test from 'node:test';
import assert from 'node:assert/strict';
import { bus } from '../src/events.js';
import { phone, withPhone, VIEWS, PhoneSession } from '../src/phone.js';
import { InputController } from '../src/input.js';
import { Menu } from '../src/menu.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
let pads = [];
globalThis.navigator ??= {};
navigator.getGamepads = () => pads;

/** A stand-in for the SDK with one room whose phone the test plays. */
function fakeSdk({ open = async () => {} } = {}) {
  const sdk = { rooms: [], options: null };
  sdk.createRoom = async (options) => {
    sdk.options = options;
    await open();
    const on = {}, room = { on: (type, fn) => { on[type] = fn; }, emit: (type, data) => on[type]?.(data), views: [], removed: [], closed: false,
      view: (id, view) => room.views.push([id, view]), remove: (id) => room.removed.push(id), close: () => { room.closed = true; } };
    sdk.rooms.push(room);
    return room;
  };
  sdk.trackPlayers = (room, { joined, changed }) => {
    const players = Object.assign(new Map(), { online: true, close() {} }), neutral = () => ({ axes: [0, 0, 0, 0], buttons: Array(16).fill(0) });
    const seat = { id: 'p1', name: 'KAI', connected: true, input: neutral() };
    room.join = () => { players.set('p1', seat); seat.connected = true; changed(players); joined(seat, {}); };
    room.drop = () => { seat.connected = false; seat.input = neutral(); changed(players); };
    room.leave = () => { room.drop(); players.delete('p1'); changed(players); };
    room.press = (buttons, x = 0) => { seat.input = neutral(); seat.input.axes[0] = x; for (const i of buttons) seat.input.buttons[i] = 1; };
    changed(players);
    return players;
  };
  return sdk;
}
/** Pair the game's own session with the stand-in. */
async function pair(t) {
  const sdk = fakeSdk();
  phone.load = async () => sdk;
  t.after(() => phone.end());
  await phone.connect();
  sdk.rooms[0].join();
  return sdk.rooms[0];
}
/** What the kart is given for the pads and phone as they are now. */
async function drive(input) { await tick(); return input.getInput(); }

test('without a session, pads are passed through untouched and nothing is loaded', () => {
  let loads = 0;
  const session = new PhoneSession(async () => { loads++; }), pad = { connected: true, axes: [0], buttons: [] };
  session.show('racing');
  assert.equal(session.gamepad(), null);
  assert.equal(withPhone(pad), pad);
  assert.equal(withPhone(null), null);
  assert.equal(loads, 0);
});

test('one seat, no local pads; the phone gets the controls for each game state', async () => {
  const sdk = fakeSdk(), session = new PhoneSession(async () => sdk);
  const connecting = session.connect();
  assert.equal(session.status, 'connecting');
  await connecting;
  assert.deepEqual(sdk.options, { game: { id: 'turbo-kart-rally', name: 'Turbo Kart Rally' }, maxPlayers: 1, localControllers: false });
  assert.equal(session.status, 'waiting');
  const [room] = sdk.rooms;
  room.join();
  assert.equal(session.status, 'paired');
  for (const state of ['select', 'loading', 'intro', 'racing', 'racing', 'paused', 'racing', 'finished', 'results', 'title']) session.show(state);
  assert.deepEqual(room.views.map(([, view]) => Object.keys(VIEWS).find((k) => VIEWS[k] === view)), ['menu', 'race', 'paused', 'race', 'results', 'menu']);
  session.end();
  assert.ok(room.closed);
});

test('steering, gas and drift or item reach the kart together', async (t) => {
  const room = await pair(t), input = new InputController({ target: null });
  t.after(() => input.dispose());
  room.press([0, 5], 0.1); // GAS and R; a small tilt counts, as the phone has no stick drift
  assert.deepEqual(await drive(input), { throttle: 1, brake: 0, steer: 0.1, drift: true, item: false, lookBack: false });
  room.press([0, 4], -1); // GAS and L
  assert.deepEqual(await drive(input), { throttle: 1, brake: 0, steer: -1, drift: false, item: true, lookBack: false });
  room.press([1, 8], 0.5); // BRAKE and SELECT
  assert.deepEqual(await drive(input), { throttle: 0, brake: 1, steer: 0.5, drift: false, item: false, lookBack: true });
});

test('a thumb rolling from GAS onto DRIFT or ITEM stays on the gas; those keys alone do not accelerate', async (t) => {
  const room = await pair(t), input = new InputController({ target: null }), gas = [];
  t.after(() => input.dispose());
  for (const held of [[2], [0], [2], [3], [], [3], [0], [1]]) { room.press(held); gas.push((await drive(input)).throttle); }
  assert.deepEqual(gas, [0, 1, 1, 1, 0, 0, 1, 0]);
});

test('a hardware pad keeps its deadzone and is used unless the phone is touched', async (t) => {
  const room = await pair(t), input = new InputController({ target: null });
  t.after(() => { input.dispose(); pads = []; });
  pads = [{ connected: true, axes: [0.1, 0], buttons: [{ pressed: true, value: 1 }] }];
  assert.deepEqual([(await drive(input)).throttle, input.steer], [1, 0]);
  room.press([1], 0.5);
  assert.deepEqual([(await drive(input)).brake, input.steer], [1, 0.5]);
  room.press([]);
  assert.equal((await drive(input)).throttle, 1);
});

test('a dropped phone is neutral at once and gets its seat and controls back', async (t) => {
  const room = await pair(t), input = new InputController({ target: null }), lost = [];
  t.after(bus.on('phone:lost', () => lost.push(phone.gamepad().used)));
  t.after(() => input.dispose());
  phone.show('racing');
  room.press([0, 5], 1);
  assert.equal((await drive(input)).throttle, 1);
  room.drop();
  assert.deepEqual(lost, [false]);
  assert.equal(phone.status, 'away');
  const { throttle, drift } = await drive(input);
  assert.deepEqual([throttle, drift], [0, false]);
  phone.show('paused'); // the game pauses while the phone is away
  room.join();
  assert.equal(phone.status, 'paired');
  assert.deepEqual(room.views.at(-1), ['p1', VIEWS.paused]);
  room.emit('event', { playerId: 'p1', event: 'something-else', payload: {} });
  assert.deepEqual(room.removed, []);
  room.emit('event', { playerId: 'p1', event: 'controller-leave', payload: { playerId: 'p2' } });
  assert.deepEqual(room.removed, ['p1']);
  room.leave();
  assert.equal(phone.status, 'waiting');
});

test('cancel, timeout and errors leave no room open and can be retried', async () => {
  let release;
  const held = () => new Promise((resolve) => { release = resolve; });
  const slow = fakeSdk({ open: held }), session = new PhoneSession(async () => slow, 20);
  session.connect();
  await tick();
  session.end(); // cancelled
  release();
  await tick();
  assert.deepEqual([session.status, slow.rooms[0].closed], ['off', true]);
  session.connect();
  await new Promise((resolve) => setTimeout(resolve, 60)); // timed out
  release();
  await tick();
  assert.deepEqual([session.status, slow.rooms[1].closed], ['error', true]);
  session.load = async () => { throw Object.assign(new Error('no'), { code: 'room_limit' }); };
  await session.connect();
  assert.match(session.message, /Too many/);
  const good = fakeSdk();
  session.load = async () => good;
  await session.connect();
  good.rooms[0].join();
  good.rooms[0].emit('connection', { state: 'reconnecting' });
  assert.equal(session.status, 'paired');
  good.rooms[0].emit('connection', { state: 'disconnected' }); // ended by the service
  assert.deepEqual([session.status, session.gamepad(), good.rooms[0].closed], ['error', null, true]);
});

test('menu presses made with a pad or phone are not still held when the race starts', (t) => {
  const window = globalThis.window = new EventTarget(), input = new InputController({ target: window });
  globalThis.KeyboardEvent ??= class extends Event { constructor(type, { code }) { super(type); this.code = code; } };
  t.after(() => { input.dispose(); pads = []; delete globalThis.window; });
  pads = [{ connected: true, axes: [0, 0], buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 15, value: +(i === 15) })) }];
  let presses = 0;
  window.addEventListener('keydown', () => presses++);
  Menu.prototype.update.call({ screen: 'select', _pad: { prev: {}, repeatT: 0 } }, 0.016, 'select');
  assert.equal(presses, 1);
  assert.equal(input.keys.size, 0);
});
