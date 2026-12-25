// Optional phone controller (Controller+ SDK). Nothing here uses the network until connect(), which the player
// starts: it imports the SDK from controller.plus and opens a private room with one seat. The phone is then offered
// as a standard gamepad (withPhone), so menus and driving treat it like any other pad. Pairing panel: menu.js.
import { bus } from './events.js';

const SDK = 'https://controller.plus/sdk/src/relay-host.mjs';
const TIMEOUT = 20000; // ms to load the SDK and open the room
const BUSY = 'Too many phone rooms on this network. Wait a minute, then try again.';
const ERRORS = { rate_limited: BUSY, room_limit: BUSY };
const UNREACHABLE = 'controller.plus did not answer. Check the internet connection or reload the game, then try again.';

// What the phone shows, by game state. Keys sit where GP_ACTIONS (input.js) and Menu.update() expect them.
const pad = (view) => ({ kind: 'gamepad', modes: ['gamepad'], title: 'Turbo Kart Rally', playerColor: '#ffd23f', ...view });
const menuPad = (south, east) => pad({
  layout: 'compact', move: 'dpad',
  buttons: [{ id: 'face.south', label: south }, ...(east ? [{ id: 'face.east', label: east }] : [])],
});
export const VIEWS = {
  menu: menuPad('SELECT', 'BACK'),
  paused: menuPad('SELECT', 'RESUME'),
  results: menuPad('SELECT'),
  race: pad({
    parts: { left: 'stick', right: 'buttons-4', shoulders: 'lr' }, completeControls: true,
    faceLabels: { 'face.south': 'GAS', 'face.east': 'BRAKE', 'face.west': 'DRIFT', 'face.north': 'ITEM' },
    captions: { 'stick.left': 'STEER', 'shoulder.left': 'ITEM', 'shoulder.right': 'DRIFT', 'menu.select': 'REAR', 'menu.start': 'PAUSE' },
  }),
};
const DRIVING = new Set(['loading', 'intro', 'countdown', 'racing', 'finished']);

export class PhoneSession {
  constructor(load = () => import(SDK), timeout = TIMEOUT) {
    this.load = load;
    this.timeout = timeout;
    this.status = 'off'; // 'connecting' | 'waiting' | 'paired' | 'away' | 'offline' | 'error'
    this.message = '';   // what went wrong, for 'error'
    this.room = null;
    this.players = null;
    this.context = 'menu';
    this.attempt = 0;
    this.gas = false;
  }

  /** The seat's record { id, name, connected, input }, kept while its phone is away. */
  get player() { return this.players?.values().next().value; }

  /** Load the SDK and open a room. Only ever call this because the player asked for it. */
  async connect() {
    if (this.status !== 'off' && this.status !== 'error') return;
    const attempt = ++this.attempt, current = () => attempt === this.attempt;
    this._set('connecting');
    const timer = setTimeout(() => { if (current()) this.end('error', UNREACHABLE); }, this.timeout);
    try {
      const { createRoom, trackPlayers } = await this.load();
      if (!current()) return;
      const room = await createRoom({ game: { id: 'turbo-kart-rally', name: 'Turbo Kart Rally' }, maxPlayers: 1, localControllers: false });
      if (!current()) { room.close(); return; } // cancelled or timed out meanwhile
      this.room = room;
      room.on('event', ({ playerId, event }) => { if (event === 'controller-leave') room.remove(playerId); });
      room.on('connection', ({ state }) => { // the SDK retries by itself until one of these
        if (current() && (state === 'disconnected' || state === 'moved')) this.end('error', 'The phone room has closed. Try again for a new one.');
      });
      trackPlayers(room, {
        joined: (p) => room.view(p.id, VIEWS[this.context]),
        changed: (players) => {
          this.players = players;
          const p = this.player;
          this._set(!players.online ? 'offline' : !p ? 'waiting' : p.connected ? 'paired' : 'away');
        },
      });
      globalThis.addEventListener?.('pagehide', () => { if (current()) this.end(); });
    } catch (err) {
      if (current()) this.end('error', ERRORS[err?.code] || UNREACHABLE);
    } finally { clearTimeout(timer); }
  }

  /** End the session and its room, or give up on one that is still opening. */
  end(status = 'off', message = '') {
    const { room, players } = this;
    this.attempt++;
    this.room = this.players = null;
    players?.close();
    room?.close();
    this._set(status, message);
  }

  /** Give the phone the controls for this game state (sent only when they change). */
  show(state) {
    const context = DRIVING.has(state) ? 'race' : VIEWS[state] ? state : 'menu';
    if (context === this.context) return;
    this.context = context;
    if (this.player?.connected) this.room.view(this.player.id, VIEWS[context]);
  }

  /** The phone as a standard gamepad: neutral while it is away, null without a session. */
  gamepad() {
    if (!this.players) return null;
    const input = this.player?.input; // the SDK makes it neutral as soon as the phone or the room is gone
    const v = Array.from({ length: 16 }, (_, i) => input?.buttons[i] || 0), axes = [...(input?.axes || [0, 0, 0, 0])];
    const used = v.some(Boolean) || axes.some(Boolean);
    // One thumb can roll from GAS onto DRIFT or ITEM and stay on the gas.
    this.gas = v[0] > 0.5 || (this.gas && (v[2] > 0.5 || v[3] > 0.5));
    if (this.gas) v[0] = 1;
    v[10] = Math.max(v[10], v[8]); // SELECT looks back, like a stick click
    return { connected: true, deadzone: 0, used, axes, buttons: v.map((value) => ({ value, pressed: value > 0.5 })) };
  }

  _set(status, message = '') {
    const lost = this.status === 'paired' && status !== 'paired';
    this.status = status;
    this.message = message;
    bus.emit('phone:status', { status });
    if (lost) bus.emit('phone:lost');
  }
}

export const phone = new PhoneSession();

/** The pad to read: the hardware one unless the phone is in use or is the only one. */
export function withPhone(hardware) {
  const p = phone.gamepad();
  return p && (!hardware || p.used) ? p : hardware;
}
