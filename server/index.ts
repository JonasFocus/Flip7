import { createHash, randomInt, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  BOT_NAMES,
  addScoreSeat,
  applyScoreIntent,
  awaitingPlayerId,
  createScoreGame,
  setConnected,
} from "../lib/engine/index.ts";
import { addPlayer, applyIntent, chooseBotIntent, createGame, redactGame, removePlayer } from "./flip7.ts";
import type { GameEvent, Intent } from "../lib/engine/types.ts";
import {
  addImposterPlayer,
  applyImposterIntent,
  createImposterGame,
  redactImposter,
  removeImposterPlayer,
  setImposterConnected,
  serverDeadline as imposterDeadline,
  onDeadline as onImposterDeadline,
} from "../lib/imposter/index.ts";
import * as dice from "../lib/liarsdice/index.ts";
import * as potato from "../lib/hotpotato/index.ts";
import * as spy from "../lib/spyfall/index.ts";
import * as bj from "../lib/blackjack/index.ts";
import * as duel from "../lib/bjduel/index.ts";
import * as bac from "../lib/baccarat/index.ts";
import * as rl from "../lib/roulette/index.ts";
import * as tx from "../lib/texasholdem/index.ts";
import { isPartyMode, KICKED_MESSAGE, MAX_PLAYERS, nextRoundDelayMs, REPLACED_CLOSE_CODE, REPLACED_MESSAGE, UNKNOWN_GAME_MESSAGE, ROOM_TTL_MS } from "../lib/protocol.ts";
import type { ClientMessage, PartyGames, PartyMode, PartyRoom, Room, RoomSummary, ServerMessage } from "../lib/protocol.ts";
import { isUnknownGame, parseMessage } from "./validate.ts";
import { Activity, deviceOf, type LogInput } from "./activity.ts";
import { adminRoutes } from "./admin.ts";
import { loadRooms, saveRooms, type SavedRoom } from "./persist.ts";
import type { LiveTable } from "../lib/admin.ts";

const TOO_MANY_JOINS = "Too many joins, try again in a minute";
const MAX_PAYLOAD = 8 * 1024;
const MAX_MSGS_PER_SEC = 30;
const HEARTBEAT_MS = 30_000;
const CLEANUP_MS = 60_000;
const EMPTY_LOBBY_TTL_MS = 10 * 60_000;
const MAX_ROOMS = 2000;
const CREATES_PER_IP_PER_MIN = 5;
const JOINS_PER_IP_PER_MIN = 20;
const MAX_LISTED_ROOMS = 100;
const MAX_SOCKETS_PER_IP = 50;
export const AUTO_PLAY_MS = 30_000;
// A connected human who sits on a decision this long is played for too (a locked phone often keeps its socket a while).
export const IDLE_PLAY_MS = 60_000;
// Once played for, they get this shorter window until they act again, so a phone left on the couch can't cost
// the table a full minute per decision (a Flip Three alone is three).
export const IDLE_AGAIN_MS = 15_000;

// The client's id is a secret resume token; everyone else only ever sees this hash of it (and can't forge a bot's "bot-" id).
export const publicId = (secret: string) => createHash("sha256").update(secret).digest("base64url").slice(0, 22);

// The uniform engine shape of the party games; the server only talks to them through this.
interface PartyEngine<S, I> {
  maxPlayers: number;
  openJoin?: boolean; // newcomers may walk up mid-game (casino watchers sit down between hands)
  create: () => S;
  add: (s: S, p: { id: string; name: string }) => S;
  remove: (s: S, id: string, opts: { now: number }) => S;
  setConnected: (s: S, id: string, connected: boolean, now: number) => S;
  apply: (s: S, actorId: string, intent: I, opts: { isHost: boolean; now: number }) => { ok: true; state: S } | { ok: false; error: string };
  redact: (s: S, viewerId: string) => S;
  serverDeadline: (s: S) => number | null; // when onDeadline has work (may be secret, e.g. the potato fuse)
  visibleDeadline: (s: S) => number | null; // what players may see counting down
  onDeadline: (s: S, now: number) => S;
  intentOf: (msg: ClientMessage) => I | null;
}

const PARTY: { [M in PartyMode]: PartyEngine<PartyGames[M]["state"], PartyGames[M]["intent"]> } = {
  liarsdice: {
    maxPlayers: dice.MAX_DICE_PLAYERS,
    create: dice.createDiceGame,
    add: dice.addDicePlayer,
    remove: dice.removeDicePlayer,
    setConnected: dice.setDiceConnected,
    apply: dice.applyDiceIntent,
    redact: dice.redactDice,
    serverDeadline: dice.serverDeadline,
    visibleDeadline: dice.visibleDeadline,
    onDeadline: dice.onDeadline,
    intentOf: (m) => (m.t === "liarsdice" ? m.intent : null),
  },
  hotpotato: {
    maxPlayers: potato.MAX_POTATO_PLAYERS,
    create: potato.createPotatoGame,
    add: potato.addPotatoPlayer,
    remove: potato.removePotatoPlayer,
    setConnected: potato.setPotatoConnected,
    apply: potato.applyPotatoIntent,
    redact: potato.redactPotato,
    serverDeadline: potato.serverDeadline,
    visibleDeadline: potato.visibleDeadline,
    onDeadline: potato.onDeadline,
    intentOf: (m) => (m.t === "hotpotato" ? m.intent : null),
  },
  spyfall: {
    maxPlayers: spy.MAX_SPY_PLAYERS,
    create: spy.createSpyGame,
    add: spy.addSpyPlayer,
    remove: spy.removeSpyPlayer,
    setConnected: spy.setSpyConnected,
    apply: spy.applySpyIntent,
    redact: spy.redactSpy,
    serverDeadline: spy.serverDeadline,
    visibleDeadline: spy.visibleDeadline,
    onDeadline: spy.onDeadline,
    intentOf: (m) => (m.t === "spyfall" ? m.intent : null),
  },
  blackjack: {
    maxPlayers: bj.MAX_BJ_PLAYERS,
    openJoin: true,
    create: bj.createBjGame,
    add: bj.addBjPlayer,
    remove: bj.removeBjPlayer,
    setConnected: bj.setBjConnected,
    apply: bj.applyBjIntent,
    redact: bj.redactBj,
    serverDeadline: bj.serverDeadline,
    visibleDeadline: bj.visibleDeadline,
    onDeadline: bj.onDeadline,
    intentOf: (m) => (m.t === "blackjack" ? m.intent : null),
  },
  bjduel: {
    maxPlayers: duel.MAX_DUEL_PLAYERS,
    create: duel.createDuelGame,
    add: duel.addDuelPlayer,
    remove: duel.removeDuelPlayer,
    setConnected: duel.setDuelConnected,
    apply: duel.applyDuelIntent,
    redact: duel.redactDuel,
    serverDeadline: duel.serverDeadline,
    visibleDeadline: duel.visibleDeadline,
    onDeadline: duel.onDeadline,
    intentOf: (m) => (m.t === "bjduel" ? m.intent : null),
  },
  baccarat: {
    maxPlayers: bac.MAX_BAC_PLAYERS,
    openJoin: true,
    create: bac.createBacGame,
    add: bac.addBacPlayer,
    remove: bac.removeBacPlayer,
    setConnected: bac.setBacConnected,
    apply: bac.applyBacIntent,
    redact: bac.redactBac,
    serverDeadline: bac.serverDeadline,
    visibleDeadline: bac.visibleDeadline,
    onDeadline: bac.onDeadline,
    intentOf: (m) => (m.t === "baccarat" ? m.intent : null),
  },
  roulette: {
    maxPlayers: rl.MAX_RL_PLAYERS,
    openJoin: true,
    create: rl.createRlGame,
    add: rl.addRlPlayer,
    remove: rl.removeRlPlayer,
    setConnected: rl.setRlConnected,
    apply: rl.applyRlIntent,
    redact: rl.redactRl,
    serverDeadline: rl.serverDeadline,
    visibleDeadline: rl.visibleDeadline,
    onDeadline: rl.onDeadline,
    intentOf: (m) => (m.t === "roulette" ? m.intent : null),
  },
  texasholdem: {
    maxPlayers: tx.MAX_TX_PLAYERS,
    openJoin: true,
    create: tx.createTxGame,
    add: tx.addTxPlayer,
    remove: tx.removeTxPlayer,
    setConnected: tx.setTxConnected,
    apply: tx.applyTxIntent,
    redact: tx.redactTx,
    serverDeadline: tx.serverDeadline,
    visibleDeadline: tx.visibleDeadline,
    onDeadline: tx.onDeadline,
    intentOf: (m) => (m.t === "texasholdem" ? m.intent : null),
  },
};

// A party room opened with its engine: `set` writes the game back, `view` builds a snapshot of this room.
interface Party<S, I> {
  e: PartyEngine<S, I>;
  game: S;
  set: (game: S) => void;
  view: (game: S, deadlineInMs: number | undefined) => Room;
}

const isParty = (room: Room): room is PartyRoom => isPartyMode(room.mode);

function withParty<R>(room: PartyRoom, fn: <S, I>(p: Party<S, I>) => R): R {
  switch (room.mode) {
    case "liarsdice": {
      const r = room;
      return fn({ e: PARTY.liarsdice, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "hotpotato": {
      const r = room;
      return fn({ e: PARTY.hotpotato, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "spyfall": {
      const r = room;
      return fn({ e: PARTY.spyfall, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "blackjack": {
      const r = room;
      return fn({ e: PARTY.blackjack, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "bjduel": {
      const r = room;
      return fn({ e: PARTY.bjduel, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "baccarat": {
      const r = room;
      return fn({ e: PARTY.baccarat, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "roulette": {
      const r = room;
      return fn({ e: PARTY.roulette, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
    case "texasholdem": {
      const r = room;
      return fn({ e: PARTY.texasholdem, game: r.game, set: (g) => void (r.game = g), view: (game, deadlineInMs) => ({ ...r, game, deadlineInMs }) });
    }
  }
}

function newPartyRoom(mode: PartyMode, code: string, player: { id: string; name: string }): PartyRoom {
  const base = { code, hostId: player.id };
  switch (mode) {
    case "liarsdice":
      return { ...base, mode, game: PARTY.liarsdice.add(PARTY.liarsdice.create(), player) };
    case "hotpotato":
      return { ...base, mode, game: PARTY.hotpotato.add(PARTY.hotpotato.create(), player) };
    case "spyfall":
      return { ...base, mode, game: PARTY.spyfall.add(PARTY.spyfall.create(), player) };
    case "blackjack":
      return { ...base, mode, game: PARTY.blackjack.add(PARTY.blackjack.create(), player) };
    case "bjduel":
      return { ...base, mode, game: PARTY.bjduel.add(PARTY.bjduel.create(), player) };
    case "baccarat":
      return { ...base, mode, game: PARTY.baccarat.add(PARTY.baccarat.create(), player) };
    case "roulette":
      return { ...base, mode, game: PARTY.roulette.add(PARTY.roulette.create(), player) };
    case "texasholdem":
      return { ...base, mode, game: PARTY.texasholdem.add(PARTY.texasholdem.create(), player) };
  }
}

const maxPlayersOf = (room: Room) => (isParty(room) ? PARTY[room.mode].maxPlayers : MAX_PLAYERS);

interface LiveRoom {
  room: Room;
  lastActive: number;
  creatorId: string; // gets host back on return, so a reload or flaky signal doesn't cost the creator the room
  botTimer: NodeJS.Timeout | null;
  txBotKey: string | null;
  nextRound: { round: number; at: number; timer: NodeJS.Timeout } | null; // roundOver: the server deals the next round at `at`
  cluesTimer: NodeJS.Timeout | null; // imposter clue and voting deadlines
  partyTimer: NodeJS.Timeout | null; // party games: fires onDeadline at the engine's serverDeadline
  disconnectedAt: Map<string, number>; // humans who dropped mid-game; they get auto-played after AUTO_PLAY_MS
  awayStays: Map<string, { round: number; event: GameEvent }>; // auto-stays to replay to that human when they return
  turn: { seq: number; playerId: string; at: number } | null; // virtual: when the awaited player's current decision began
  idle: Set<string>; // virtual: connected humans the server last had to play for; cleared when they act or rejoin
  kicked: Set<string>; // virtual: removed by the host, rejoin refused. physical: lost their last seat, rejoin as spectator (Late arrival re-seats on purpose)
  phase: string; // last seen game phase, so the activity log can note when a table leaves the lobby
}

interface Client {
  ws: WebSocket;
  clientId: string | null;
  code: string | null;
  name: string;
  alive: boolean;
  windowStart: number;
  count: number;
  ip: string;
  device: string;
  joinedAt: number | null; // when this visit to c.code began, for play time
}

export interface RunningServer {
  port: number;
  save: () => void; // write every table to `saveFile` now (no-op without one)
  close: () => Promise<void>; // saves first, so a restart picks the games back up
}

export interface ServerOptions {
  autoPlayMs?: number;
  idlePlayMs?: number;
  idleAgainMs?: number;
  saveFile?: string; // tables are restored from here on start and written back while running and on close
  saveEveryMs?: number;
  nextRoundMs?: number; // fixed round-over wait instead of the reveal-based one (tests)
  maxRooms?: number;
  createsPerIpPerMin?: number;
  socketsPerIp?: number;
  joinsPerIpPerMin?: number;
  activity?: Activity; // defaults to an in-memory log
  adminCode?: string;
}

export function startServer(port: number, opts: ServerOptions = {}): Promise<RunningServer> {
  const autoPlayMs = opts.autoPlayMs ?? AUTO_PLAY_MS;
  const idlePlayMs = opts.idlePlayMs ?? IDLE_PLAY_MS;
  const idleAgainMs = Math.min(opts.idleAgainMs ?? IDLE_AGAIN_MS, idlePlayMs);
  const nextRoundMs = (events: GameEvent[]) => opts.nextRoundMs ?? nextRoundDelayMs(events);
  const maxRooms = opts.maxRooms ?? MAX_ROOMS;
  const createsPerIpPerMin = opts.createsPerIpPerMin ?? CREATES_PER_IP_PER_MIN;
  const socketsPerIp = opts.socketsPerIp ?? MAX_SOCKETS_PER_IP;
  const joinsPerIpPerMin = opts.joinsPerIpPerMin ?? JOINS_PER_IP_PER_MIN;
  const rooms = new Map<string, LiveRoom>();
  // ponytail: in-memory per-IP window, pruned by cleanup; fine for one Railway instance.
  const createsByIp = new Map<string, { count: number; windowStart: number }>();
  const joinsByIp = new Map<string, { count: number; windowStart: number }>();
  // ponytail: linear scans over all sockets per broadcast; index sockets by room if this ever hosts thousands.
  const clients = new Set<Client>();
  const activity = opts.activity ?? new Activity(":memory:");
  const admin = adminRoutes({ code: opts.adminCode, activity, live: liveTables });
  let lastPrune = Date.now();
  let dirty = false; // a table changed since the last save

  // One line in the activity log about what this socket's player did in its current room.
  function track(c: Client, e: LogInput) {
    const code = e.code ?? c.code ?? "";
    activity.log({ player: c.clientId ?? "", name: c.name, code, mode: rooms.get(code)?.room.mode ?? null, device: c.device, ...e });
  }

  // Closes this socket's visit to its room (leave, dropped phone, kicked) with the time spent there.
  function endVisit(c: Client, kind: "leave" | "drop" | "kicked") {
    if (!c.code || !c.clientId) return;
    track(c, { kind, ms: c.joinedAt === null ? null : Date.now() - c.joinedAt });
    c.joinedAt = null;
  }

  function liveTables(): LiveTable[] {
    const now = Date.now();
    return [...rooms.values()]
      .sort((a, b) => b.lastActive - a.lastActive)
      .map(({ room, lastActive }) => {
        const online = new Set(inRoom(room.code).map((c) => c.clientId));
        const players =
          room.mode === "physical"
            ? room.game.players.map((p) => ({ name: p.name, online: online.has(p.ownerId) }))
            : room.game.players.map((p) => ({ name: p.name, online: online.has(p.id) || ("isBot" in p && p.isBot === true) || tx.isTxBotId(p.id) }));
        return { code: room.code, mode: room.mode, phase: room.game.phase, players, idleMs: now - lastActive };
      });
  }

  const send = (c: Client, msg: ServerMessage) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  };
  const fail = (c: Client, message: string) => send(c, { t: "error", message });
  const inRoom = (code: string) => [...clients].filter((c) => c.code === code && c.clientId !== null);
  const isOnline = (code: string, id: string) => inRoom(code).some((c) => c.clientId === id);

  function newCode(): string {
    for (;;) {
      const code = String(randomInt(100000, 1000000));
      if (!rooms.has(code)) return code;
    }
  }

  // Imposter state is secret per player (word, imposterId, votes), so it is always redacted for the one viewer.
  function redact(live: LiveRoom, viewerId: string): Room {
    const { room } = live;
    if (room.mode === "imposter") {
      const deadline = room.game.phase === "clues" ? room.game.cluesDeadline : null;
      const cluesEndsInMs = deadline !== null ? Math.max(0, deadline - Date.now()) : undefined;
      const votingEndsInMs = room.game.phase === "voting" && room.game.votingDeadline !== null
        ? Math.max(0, room.game.votingDeadline - Date.now()) : undefined;
      return { ...room, game: redactImposter(room.game, viewerId), cluesEndsInMs, votingEndsInMs };
    }
    if (isParty(room)) {
      return withParty(room, (p) => {
        const at = p.e.visibleDeadline(p.game);
        return p.view(p.e.redact(p.game, viewerId), at === null ? undefined : Math.max(0, at - Date.now()));
      });
    }
    if (room.mode !== "virtual") return room;
    const game = redactGame(room.game);
    const takeover = autoPlayAt(live);
    const autoPlay = takeover
      ? { playerId: takeover.playerId, inMs: Math.max(0, takeover.at - Date.now()), ...(takeover.idle ? { idle: true as const } : {}) }
      : undefined;
    const nextRoundInMs = live.nextRound ? Math.max(0, live.nextRound.at - Date.now()) : undefined;
    return { ...room, game, autoPlay, nextRoundInMs };
  }

  function broadcast(live: LiveRoom, events: GameEvent[]) {
    for (const c of inRoom(live.room.code)) {
      if (c.clientId) send(c, { t: "room", room: redact(live, c.clientId), you: c.clientId, events });
    }
  }

  function ensureHost(live: LiveRoom) {
    const { room } = live;
    const humans =
      room.mode === "virtual"
        ? room.game.players.filter((p) => !p.isBot).map((p) => p.id)
        : room.mode === "physical"
          ? room.game.players.map((p) => p.ownerId)
          : room.game.players.map((p) => p.id);
    const present = inRoom(room.code);
    const online = new Set(present.map((c) => c.clientId));
    const eligible = (id: string) => online.has(id) && (room.mode === "physical" || humans.includes(id));
    if (eligible(live.creatorId)) {
      room.hostId = live.creatorId;
      return;
    }
    if (eligible(room.hostId)) return;
    const next = humans.find(eligible) ?? (room.mode === "physical" ? present[0]?.clientId : undefined);
    if (next) room.hostId = next;
  }

  function changed(live: LiveRoom, events: GameEvent[]) {
    dirty = true;
    live.lastActive = Date.now();
    const { phase } = live.room.game;
    if (live.phase === "lobby" && phase !== "lobby") {
      activity.log({ kind: "start", code: live.room.code, mode: live.room.mode, detail: { players: live.room.game.players.length } });
    }
    live.phase = phase;
    trackTurn(live);
    ensureHost(live);
    scheduleNextRound(live, events);
    scheduleClues(live);
    scheduleParty(live);
    broadcast(live, events);
    scheduleBot(live);
  }

  function deleteRoom(code: string) {
    dirty = true;
    const live = rooms.get(code);
    if (live?.botTimer) clearTimeout(live.botTimer);
    if (live?.nextRound) clearTimeout(live.nextRound.timer);
    if (live?.cluesTimer) clearTimeout(live.cluesTimer);
    if (live?.partyTimer) clearTimeout(live.partyTimer);
    rooms.delete(code);
  }

  // Everyone's phone counts down to the same deal, so nobody waits on the host to tap. Kept across reconnects
  // (same round), dropped on any move out of roundOver (host's "Start now", someone leaving ends the game, delete).
  function scheduleNextRound(live: LiveRoom, events: GameEvent[]) {
    const { room } = live;
    const round = room.mode === "virtual" && room.game.phase === "roundOver" ? room.game.round : null;
    if (live.nextRound && live.nextRound.round === round) return;
    if (live.nextRound) clearTimeout(live.nextRound.timer);
    live.nextRound = null;
    if (round === null || inRoom(room.code).length === 0) return;
    const delay = nextRoundMs(events);
    const timer = setTimeout(() => {
      live.nextRound = null;
      // A throw in a timer is uncaught and would take down every room, same as the bot timer.
      try {
        const current = live.room;
        if (current.mode !== "virtual" || current.game.phase !== "roundOver" || current.game.round !== round) return;
        if (inRoom(current.code).length === 0) return; // nobody watching; the next reconnect restarts the wait
        const res = applyIntent(current.game, current.hostId, { type: "nextRound" }, { isHost: true });
        if (!res.ok) {
          console.error(`next round in ${current.code}: ${res.error}`);
          return;
        }
        current.game = res.state;
        changed(live, res.events);
      } catch (err) {
        console.error("next round error", err);
      }
    }, delay);
    live.nextRound = { round, at: Date.now() + delay, timer };
  }

  // Replaced on every change, so a phase change or host skip can never leave a stale deadline firing.
  function scheduleClues(live: LiveRoom) {
    if (live.cluesTimer) clearTimeout(live.cluesTimer);
    live.cluesTimer = null;
    const { room } = live;
    if (room.mode !== "imposter") return;
    const deadline = imposterDeadline(room.game);
    if (deadline === null) return;
    live.cluesTimer = setTimeout(() => {
      live.cluesTimer = null;
      try {
        const current = live.room;
        if (current.mode !== "imposter" || imposterDeadline(current.game) !== deadline) return;
        const next = onImposterDeadline(current.game, Date.now());
        if (next !== current.game) {
          current.game = next;
          changed(live, []);
        } else if (deadline > Date.now()) scheduleClues(live);
      } catch (err) {
        console.error("clues timer error", err);
      }
    }, Math.max(0, deadline - Date.now()));
  }

  // Same contract as scheduleClues: re-armed on every change from the engine's own deadline.
  function scheduleParty(live: LiveRoom) {
    if (live.partyTimer) clearTimeout(live.partyTimer);
    live.partyTimer = null;
    const { room } = live;
    if (!isParty(room)) return;
    const at = withParty(room, (p) => p.e.serverDeadline(p.game));
    if (at === null) return;
    live.partyTimer = setTimeout(() => {
      live.partyTimer = null;
      try {
        const current = live.room;
        if (!isParty(current)) return;
        const moved = withParty(current, (p) => {
          const next = p.e.onDeadline(p.game, Date.now());
          p.set(next);
          return next !== p.game;
        });
        // Timer fired a hair before the deadline: wait again. A no-op past the deadline is left alone so it can't spin.
        if (moved) changed(live, []);
        else if (at > Date.now()) scheduleParty(live);
      } catch (err) {
        console.error("party timer error", err);
      }
    }, Math.max(0, at - Date.now()));
  }

  // Each applied move starts a fresh decision clock for whoever the game now waits on.
  function trackTurn(live: LiveRoom) {
    const { room } = live;
    const awaited = room.mode === "virtual" ? awaitingPlayerId(room.game) : null;
    if (room.mode !== "virtual" || !awaited) {
      live.turn = null;
      return;
    }
    if (live.turn?.seq === room.game.seq && live.turn.playerId === awaited) return;
    live.turn = { seq: room.game.seq, playerId: awaited, at: Date.now() };
  }

  // When the server will act for the awaited human: AUTO_PLAY_MS after they dropped, or IDLE_PLAY_MS
  // into a decision they sit on (IDLE_AGAIN_MS if they already sat out their last one).
  function autoPlayAt(live: LiveRoom): { playerId: string; at: number; idle?: true } | null {
    const { room } = live;
    if (room.mode !== "virtual") return null;
    const awaited = awaitingPlayerId(room.game);
    const player = room.game.players.find((p) => p.id === awaited);
    if (!awaited || !player || player.isBot) return null;
    const since = live.disconnectedAt.get(awaited);
    const offline = since !== undefined && !isOnline(room.code, awaited) ? since + autoPlayMs : Infinity;
    const idle = live.turn?.playerId === awaited ? live.turn.at + (live.idle.has(awaited) ? idleAgainMs : idlePlayMs) : Infinity;
    if (offline === Infinity && idle === Infinity) return null;
    return offline <= idle ? { playerId: awaited, at: offline } : { playerId: awaited, at: idle, idle: true };
  }

  function scheduleBot(live: LiveRoom) {
    if (live.room.mode === "texasholdem") return scheduleTxBot(live);
    if (live.botTimer) clearTimeout(live.botTimer);
    live.botTimer = null;
    const { room } = live;
    if (room.mode !== "virtual" || inRoom(room.code).length === 0) return;
    const game = room.game;
    const botId = awaitingPlayerId(game);
    const player = game.players.find((p) => p.id === botId);
    if (!botId || !player) return;
    const takeover = player.isBot ? null : autoPlayAt(live);
    if (!player.isBot && !takeover) return;
    const pace = game.pending?.type === "flipThree" ? 585 : 910 + Math.random() * 650;
    const delay = takeover ? Math.max(pace, takeover.at - Date.now()) : pace;
    const seq = game.seq;
    live.botTimer = setTimeout(() => {
      live.botTimer = null;
      try {
        const current = live.room;
        if (current.mode !== "virtual" || current.game.seq !== seq) return;
        // An absent or idle human just banks on a hit/stay turn; target picks and Flip Three draws need the bot brain.
        const intent: Intent | null = player.isBot || current.game.pending ? chooseBotIntent(current.game, botId) : { type: "stay" };
        if (!intent) return;
        const res = applyIntent(current.game, botId, intent, { isHost: false });
        if (!res.ok) {
          console.error(`bot ${botId} in ${current.code}: ${res.error}`);
          return;
        }
        current.game = res.state;
        const events = player.isBot ? res.events : res.events.map((e) => (e.type === "stay" ? { ...e, auto: true as const } : e));
        if (takeover?.idle) live.idle.add(botId);
        const stay = events.find((e) => e.type === "stay");
        if (stay) live.awayStays.set(botId, { round: current.game.round, event: stay });
        changed(live, events);
      } catch (err) {
        console.error("bot error", err);
      }
    }, delay);
  }

  // Keep the thinking deadline across reactions and other updates to the same turn.
  function scheduleTxBot(live: LiveRoom) {
    const { room } = live;
    if (room.mode !== "texasholdem") return;
    const move = inRoom(room.code).length > 0 ? tx.nextTxBotMove(room.game, Date.now(), Math.random) : null;
    const game = room.game;
    const key = move ? `${game.round}:${game.phase}:${game.turnId}:${game.turnAt}:${move.playerId}:${game.phase === "lobby" ? move.intent.type : "turn"}` : null;
    if (live.botTimer && live.txBotKey === key) return;
    if (live.botTimer) clearTimeout(live.botTimer);
    live.botTimer = null;
    live.txBotKey = key;
    if (!move) return;
    live.botTimer = setTimeout(() => {
      live.botTimer = null;
      try {
        const current = live.room;
        if (current.mode !== "texasholdem" || live.txBotKey !== key || inRoom(current.code).length === 0) return;
        // Another player may have left while we waited, changing the legal action.
        const next = tx.nextTxBotMove(current.game, Date.now(), Math.random);
        if (!next || next.playerId !== move.playerId) return;
        const res = tx.applyTxIntent(current.game, next.playerId, next.intent, { isHost: false, now: Date.now() });
        if (!res.ok) {
          console.error(`bot ${move.playerId} in ${current.code}: ${res.error}`);
          return;
        }
        current.game = res.state;
        changed(live, []);
      } catch (err) {
        console.error("bot error", err);
      }
    }, Math.max(0, move.atMs - Date.now()));
  }

  function detach(c: Client, leaving: boolean) {
    const code = c.code;
    const id = c.clientId;
    endVisit(c, leaving ? "leave" : "drop");
    c.code = null;
    const live = code ? rooms.get(code) : undefined;
    if (!live || !id) return;
    const { room } = live;
    if (room.mode === "virtual") {
      const stillConnected = isOnline(room.code, id);
      if (leaving) {
        room.game = removePlayer(room.game, id);
        live.disconnectedAt.delete(id);
      } else if (!stillConnected) {
        room.game = setConnected(room.game, id, false);
        live.disconnectedAt.set(id, Date.now());
      }
      if (!room.game.players.some((p) => !p.isBot)) return deleteRoom(room.code);
    } else if (room.mode === "imposter") {
      // The engine settles a mid-game leave (ends the game or drops their ballots); a dropped phone just goes offline.
      if (leaving) room.game = removeImposterPlayer(room.game, id);
      else if (!isOnline(room.code, id)) room.game = setImposterConnected(room.game, id, false);
      if (room.game.players.length === 0) return deleteRoom(room.code);
    } else if (isParty(room)) {
      const now = Date.now();
      const offline = !isOnline(room.code, id);
      withParty(room, (p) => {
        if (leaving) p.set(p.e.remove(p.game, id, { now }));
        else if (offline) p.set(p.e.setConnected(p.game, id, false, now));
      });
      if (room.game.players.length === 0 || (room.mode === "texasholdem" && room.game.players.every((p) => p.gone || tx.isTxBotId(p.id)))) return deleteRoom(room.code);
    } else if (leaving && room.game.phase === "lobby") {
      // Mid-game seats stay so their round history survives; the host can remove them from the board.
      const gone = new Set(room.game.players.filter((p) => p.ownerId === id).map((p) => p.id));
      const entries = Object.fromEntries(Object.entries(room.game.entries).filter(([seatId]) => !gone.has(seatId)));
      room.game = { ...room.game, players: room.game.players.filter((p) => !gone.has(p.id)), entries };
    }
    // removePlayer can end the round/game; its events live in lastEvents. setConnected keeps stale ones, so only forward on leave.
    changed(live, room.mode === "virtual" && leaving ? room.game.lastEvents : []);
  }

  function attach(c: Client, live: LiveRoom, clientId: string, name: string, kind: "create" | "join" | "rejoin") {
    let joinedAt = Date.now();
    for (const other of clients) {
      if (other !== c && other.clientId === clientId && other.code === live.room.code) {
        // Same player on a fresh socket (reload, second tab): the visit carries on rather than restarting.
        if (other.joinedAt !== null) joinedAt = Math.min(joinedAt, other.joinedAt);
        other.joinedAt = null;
        other.code = null;
        other.ws.close(REPLACED_CLOSE_CODE, REPLACED_MESSAGE);
      }
    }
    c.clientId = clientId;
    c.name = name;
    c.code = live.room.code;
    c.joinedAt = joinedAt;
    track(c, { kind });
    changed(live, []);
    const away = live.awayStays.get(clientId);
    live.awayStays.delete(clientId);
    const { room } = live;
    // Tell a returning human the server banked for them; stale once the round has moved on.
    if (away && room.mode === "virtual" && room.game.round === away.round) {
      send(c, { t: "room", room: redact(live, clientId), you: clientId, events: [away.event] });
    }
  }

  function allow(byIp: Map<string, { count: number; windowStart: number }>, ip: string, limit: number): boolean {
    const now = Date.now();
    const w = byIp.get(ip);
    if (!w || now - w.windowStart >= 60_000) {
      byIp.set(ip, { count: 1, windowStart: now });
      return true;
    }
    return ++w.count <= limit;
  }

  // Full server: drop the stalest lobby nobody is sitting in rather than refusing a real family.
  function makeRoomSpace(): boolean {
    if (rooms.size < maxRooms) return true;
    let oldest: LiveRoom | undefined;
    for (const live of rooms.values()) {
      if (live.room.game.phase !== "lobby" || inRoom(live.room.code).length > 0) continue;
      if (!oldest || live.lastActive < oldest.lastActive) oldest = live;
    }
    if (!oldest) return false;
    deleteRoom(oldest.room.code);
    return true;
  }

  // A lobby this client made and nobody else is in dies when they move on, so repeat creates don't pile up orphans.
  function isSoloLobby(live: LiveRoom, clientId: string): boolean {
    const { room } = live;
    if (room.game.phase !== "lobby") return false;
    if (room.mode !== "virtual" && room.mode !== "physical") return !room.game.players.some((p) => p.id !== clientId);
    return room.mode === "virtual"
      ? !room.game.players.some((p) => !p.isBot && p.id !== clientId)
      : !room.game.players.some((p) => p.ownerId !== clientId) && inRoom(room.code).every((o) => o.clientId === clientId);
  }

  function create(c: Client, mode: Room["mode"], name: string, clientId: string) {
    if (!allow(createsByIp, c.ip, createsPerIpPerMin)) return fail(c, "Too many new tables, try again in a minute");
    if (!makeRoomSpace()) return fail(c, "Server is busy, try again soon");
    const code = newCode();
    const room: Room = isPartyMode(mode)
      ? newPartyRoom(mode, code, { id: clientId, name })
      : mode === "virtual"
        ? { code, mode, hostId: clientId, game: addPlayer(createGame(), { id: clientId, name, isBot: false }) }
        : mode === "imposter"
          ? { code, mode, hostId: clientId, game: addImposterPlayer(createImposterGame(), { id: clientId, name }) }
          : { code, mode, hostId: clientId, game: addScoreSeat(createScoreGame(), { id: clientId, name, ownerId: clientId }) };
    const live: LiveRoom = { room, lastActive: Date.now(), creatorId: clientId, botTimer: null, txBotKey: null, nextRound: null, cluesTimer: null, partyTimer: null, disconnectedAt: new Map(), awayStays: new Map(), turn: null, idle: new Set(), kicked: new Set(), phase: room.game.phase };
    rooms.set(code, live);
    attach(c, live, clientId, name, "create");
  }

  function join(c: Client, code: string, name: string, clientId: string) {
    const live = rooms.get(code);
    if (!live) return fail(c, "Room not found");
    const { room } = live;
    const seated = room.mode === "physical"
      ? room.game.players.some((p) => p.ownerId === clientId)
      : room.game.players.some((p) => p.id === clientId);
    if (room.mode === "virtual") {
      if (live.kicked.has(clientId)) return fail(c, KICKED_MESSAGE);
      if (room.game.players.some((p) => p.id === clientId)) {
        room.game = setConnected(room.game, clientId, true);
        live.disconnectedAt.delete(clientId);
        live.idle.delete(clientId);
        // Back on their turn: give them a full decision window rather than an instant takeover.
        if (live.turn?.playerId === clientId) live.turn = null;
      } else if (room.game.phase !== "lobby") {
        return fail(c, "Game already started");
      } else if (room.game.players.length >= MAX_PLAYERS) {
        return fail(c, "Room is full");
      } else if (!allow(joinsByIp, c.ip, joinsPerIpPerMin)) {
        return fail(c, TOO_MANY_JOINS);
      } else {
        room.game = addPlayer(room.game, { id: clientId, name, isBot: false });
        live.disconnectedAt.delete(clientId);
      }
    } else if (room.mode === "imposter") {
      if (room.game.players.some((p) => p.id === clientId)) room.game = setImposterConnected(room.game, clientId, true);
      else if (live.kicked.has(clientId)) return fail(c, KICKED_MESSAGE);
      else if (room.game.phase !== "lobby") return fail(c, "Game already started");
      else if (room.game.players.length >= MAX_PLAYERS) return fail(c, "Room is full");
      else if (!allow(joinsByIp, c.ip, joinsPerIpPerMin)) return fail(c, TOO_MANY_JOINS);
      else room.game = addImposterPlayer(room.game, { id: clientId, name });
    } else if (isParty(room)) {
      if (live.kicked.has(clientId)) return fail(c, KICKED_MESSAGE);
      if (!seated && room.game.players.length >= PARTY[room.mode].maxPlayers) return fail(c, "Room is full");
      if (!seated && room.game.phase !== "lobby" && !PARTY[room.mode].openJoin) return fail(c, "Game already started");
      if (!seated && !allow(joinsByIp, c.ip, joinsPerIpPerMin)) return fail(c, TOO_MANY_JOINS);
      const now = Date.now();
      withParty(room, (p) => p.set(seated ? p.e.setConnected(p.game, clientId, true, now) : p.e.add(p.game, { id: clientId, name })));
    } else if (!room.game.players.some((p) => p.ownerId === clientId) && !live.kicked.has(clientId)) {
      if (room.game.phase === "gameOver") return fail(c, "Game is over");
      if (room.game.players.length >= MAX_PLAYERS) return fail(c, "Room is full");
      if (!allow(joinsByIp, c.ip, joinsPerIpPerMin)) return fail(c, TOO_MANY_JOINS);
      room.game = addScoreSeat(room.game, { id: clientId, name, ownerId: clientId });
    }
    attach(c, live, clientId, name, seated ? "rejoin" : "join");
  }

  function addBot(c: Client, live: LiveRoom) {
    const { room } = live;
    if (room.mode === "texasholdem") return addTxBot(c, live, room);
    if (room.mode !== "virtual") return fail(c, "Bots are only for virtual and Hold'em rooms");
    if (room.game.phase !== "lobby") return fail(c, "Game already started");
    if (room.game.players.length >= MAX_PLAYERS) return fail(c, "Room is full");
    const taken = new Set(room.game.players.map((p) => p.name));
    const name = BOT_NAMES.find((n) => !taken.has(n)) ?? `Bot ${room.game.players.length + 1}`;
    room.game = addPlayer(room.game, { id: `bot-${randomUUID().slice(0, 8)}`, name, isBot: true });
    track(c, { kind: "addBot", detail: { bot: name } });
    changed(live, []);
  }

  function addTxBot(c: Client, live: LiveRoom, room: PartyRoom<"texasholdem">) {
    const { players } = room.game;
    if (players.length >= PARTY.texasholdem.maxPlayers) return fail(c, "Room is full");
    const seat = Array.from({ length: tx.SEATS }, (_, i) => i).find((i) => !players.some((p) => p.seat === i));
    if (seat === undefined) return fail(c, "No free seat");
    if (players.filter((p) => tx.isTxBotId(p.id) && !p.gone).length >= tx.MAX_TX_BOTS) return fail(c, `A table holds ${tx.MAX_TX_BOTS} bots at most`);
    const taken = new Set(players.map((p) => p.name));
    const open = tx.TX_BOT_STYLES.filter((b) => !taken.has(b.name));
    const name = open[Math.floor(Math.random() * open.length)]?.name ?? `Bot ${players.length + 1}`;
    const id = `bot-${randomUUID().slice(0, 8)}`;
    const added = PARTY.texasholdem.add(room.game, { id, name });
    const seated = tx.applyTxIntent(added, id, { type: "sit", seat }, { isHost: false, now: Date.now() });
    if (!seated.ok) return fail(c, seated.error);
    room.game = seated.state;
    track(c, { kind: "addBot", detail: { bot: name } });
    changed(live, []);
  }

  function kick(c: Client, live: LiveRoom, playerId: string) {
    const { room } = live;
    if (room.mode === "physical") return fail(c, "Use seat removal in scorekeeper rooms");
    if (playerId === c.clientId) return fail(c, "Use leave instead");
    if (!room.game.players.some((p) => p.id === playerId)) return fail(c, "No such player");
    if (room.mode === "texasholdem") {
      if (!tx.canKickTx(room.game, playerId)) return fail(c, "Only bots, offline or sitting-out players can be removed mid-hand");
    } else if (room.game.phase !== "lobby") return fail(c, "Can only remove players in the lobby");
    if (room.mode === "imposter") room.game = removeImposterPlayer(room.game, playerId);
    else if (isParty(room)) withParty(room, (p) => p.set(p.e.remove(p.game, playerId, { now: Date.now() })));
    else room.game = removePlayer(room.game, playerId);
    live.disconnectedAt.delete(playerId);
    live.awayStays.delete(playerId);
    live.kicked.add(playerId);
    for (const other of inRoom(room.code)) {
      if (other.clientId === playerId) {
        endVisit(other, "kicked");
        fail(other, KICKED_MESSAGE);
        other.code = null;
      }
    }
    changed(live, []);
  }

  // A socket that switches identity gives up its old lobby seat, so one socket can't stack offline ghost seats.
  function detachForSwitch(c: Client, nextId: string) {
    const prev = c.code ? rooms.get(c.code) : undefined;
    detach(c, prev?.room.game.phase === "lobby" && c.clientId !== null && c.clientId !== nextId);
  }

  function handle(c: Client, msg: ClientMessage) {
    switch (msg.t) {
      case "ping":
        return send(c, { t: "pong" });
      case "create": {
        const prev = c.code ? rooms.get(c.code) : undefined;
        const solo = prev !== undefined && c.clientId !== null && isSoloLobby(prev, c.clientId);
        const id = publicId(msg.clientId);
        detachForSwitch(c, id);
        if (prev && solo && inRoom(prev.room.code).length === 0) deleteRoom(prev.room.code);
        return create(c, msg.mode, msg.name, id);
      }
      case "join": {
        const id = publicId(msg.clientId);
        detachForSwitch(c, id);
        return join(c, msg.code, msg.name, id);
      }
      case "leave":
        return detach(c, true);
    }
    const live = c.code ? rooms.get(c.code) : undefined;
    if (!live || !c.clientId) return fail(c, "Not in a room");
    const isHost = live.room.hostId === c.clientId;
    switch (msg.t) {
      case "intent": {
        if (live.room.mode !== "virtual") return fail(c, "Not a virtual room");
        live.idle.delete(c.clientId); // even a tap that lands too late means they're back
        const res = applyIntent(live.room.game, c.clientId, msg.intent, { isHost });
        if (!res.ok) return fail(c, res.error);
        live.room.game = res.state;
        track(c, { kind: "action", detail: msg.intent });
        return changed(live, res.events);
      }
      case "score": {
        if (live.room.mode !== "physical") return fail(c, "Not a scorekeeper room");
        const res = applyScoreIntent(live.room.game, c.clientId, msg.intent, { isHost, seatName: c.name });
        if (!res.ok) return fail(c, res.error);
        if (msg.intent.type === "removeSeat") {
          const { seatId } = msg.intent;
          const ownerId = live.room.game.players.find((p) => p.id === seatId)?.ownerId;
          if (ownerId && !res.state.players.some((p) => p.ownerId === ownerId)) live.kicked.add(ownerId);
        }
        live.room.game = res.state;
        track(c, { kind: "action", detail: msg.intent });
        return changed(live, []);
      }
      case "imposter": {
        if (live.room.mode !== "imposter") return fail(c, "Not an imposter room");
        const res = applyImposterIntent(live.room.game, c.clientId, msg.intent, { isHost, now: Date.now() });
        if (!res.ok) return fail(c, res.error);
        live.room.game = res.state;
        track(c, { kind: "action", detail: msg.intent });
        return changed(live, []);
      }
      case "liarsdice":
      case "hotpotato":
      case "spyfall":
      case "blackjack":
      case "bjduel":
      case "baccarat":
      case "roulette":
      case "texasholdem": {
        const { room } = live;
        const actorId = c.clientId;
        if (!isParty(room) || room.mode !== msg.t) return fail(c, "Wrong game for this room");
        const error = withParty(room, (p) => {
          const intent = p.e.intentOf(msg);
          if (!intent) return "Wrong game for this room";
          const res = p.e.apply(p.game, actorId, intent, { isHost, now: Date.now() });
          if (!res.ok) return res.error;
          p.set(res.state);
          return null;
        });
        if (error) return fail(c, error);
        track(c, { kind: "action", detail: msg.intent });
        return changed(live, []);
      }
      case "addBot":
        return isHost ? addBot(c, live) : fail(c, "Only the host can add bots");
      case "removePlayer":
        return isHost ? kick(c, live, msg.playerId) : fail(c, "Only the host can remove players");
    }
  }

  function summaries(): RoomSummary[] {
    const cutoff = Date.now() - ROOM_TTL_MS;
    const online = new Map<string, number>();
    for (const c of clients) if (c.code && c.clientId) online.set(c.code, (online.get(c.code) ?? 0) + 1);
    return [...rooms.values()]
      // Offline rooms stay listed (not joinable) so home can still offer "Back to your table".
      .filter((l) => l.lastActive >= cutoff)
      .sort((a, b) => b.lastActive - a.lastActive)
      .slice(0, MAX_LISTED_ROOMS)
      .map(({ room, lastActive }) => {
        const hostName =
          room.mode !== "physical"
            ? room.game.players.find((p) => p.id === room.hostId)?.name
            : room.game.players.find((p) => p.ownerId === room.hostId)?.name;
        return {
          code: room.code,
          mode: room.mode,
          hostName: hostName ?? "?",
          playerCount: room.game.players.length,
          joinable:
            (online.get(room.code) ?? 0) > 0 &&
            room.game.players.length < maxPlayersOf(room) &&
            (room.mode === "physical" ? room.game.phase !== "gameOver" : room.game.phase === "lobby" || (isParty(room) && PARTY[room.mode].openJoin === true)),
          lastActive,
        };
      });
  }

  function save() {
    if (!opts.saveFile) return;
    try {
      const saved: SavedRoom[] = [...rooms.values()].map((l) => ({
        room: l.room,
        creatorId: l.creatorId,
        lastActive: l.lastActive,
        kicked: [...l.kicked],
        phase: l.phase,
        awayStays: [...l.awayStays],
      }));
      saveRooms(opts.saveFile, saved);
      dirty = false;
    } catch (err) {
      console.error("could not save tables", err);
    }
  }

  // A saved table comes back with nobody connected: every human is offline until their phone reconnects
  // (clients retry on their own), and the usual grace period applies before anyone is played for.
  // Timers re-arm on the first reconnect, so a deadline that passed during the restart doesn't fire into an empty room.
  function restore(saved: SavedRoom, now: number): LiveRoom {
    const live: LiveRoom = {
      room: saved.room,
      lastActive: saved.lastActive,
      creatorId: saved.creatorId,
      botTimer: null,
      txBotKey: null,
      nextRound: null,
      cluesTimer: null,
      partyTimer: null,
      disconnectedAt: new Map(),
      awayStays: new Map(saved.awayStays),
      turn: null,
      idle: new Set(),
      kicked: new Set(saved.kicked),
      phase: saved.phase,
    };
    const { room } = live;
    if (room.mode === "virtual") {
      for (const p of room.game.players) {
        if (p.isBot) continue;
        room.game = setConnected(room.game, p.id, false);
        live.disconnectedAt.set(p.id, now);
      }
    } else if (room.mode === "imposter") {
      for (const p of room.game.players) room.game = setImposterConnected(room.game, p.id, false);
    } else if (isParty(room)) {
      const ids = (room.game.players as { id: string }[]).map((p) => p.id);
      withParty(room, (p) => {
        for (const id of ids) p.set(p.e.setConnected(p.game, id, false, now));
      });
    }
    return live;
  }

  if (opts.saveFile) {
    const now = Date.now();
    const saved = loadRooms(opts.saveFile);
    for (const entry of saved) {
      try {
        if (!rooms.has(entry.room.code)) rooms.set(entry.room.code, restore(entry, now));
      } catch (err) {
        console.error(`could not restore table ${entry.room.code}`, err);
      }
    }
    if (saved.length > 0) console.log(`restored ${rooms.size} of ${saved.length} saved tables`);
  }
  const autosave = setInterval(() => {
    if (dirty) save();
  }, opts.saveEveryMs ?? 5_000);

  const http = createServer((req, res) => {
    try {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Authorization");
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
      } else if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      } else if (req.method === "GET" && path === "/rooms") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(summaries()));
      } else if (admin.handle(req, res, path, peerIp(req))) {
        // answered by the admin routes
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
      }
    } catch (err) {
      console.error("http handler error", err);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ error: "Server error" }));
    }
  });

  const wss = new WebSocketServer({ server: http, maxPayload: MAX_PAYLOAD });

  wss.on("connection", (ws, req) => {
    const ip = peerIp(req);
    // ponytail: O(clients) scan per connect, keep a per-IP count map if connection volume ever matters
    let fromIp = 0;
    for (const other of clients) if (other.ip === ip) fromIp++;
    if (fromIp >= socketsPerIp) return ws.close(1008, "Too many connections");
    const c: Client = { ws, clientId: null, code: null, name: "", alive: true, windowStart: Date.now(), count: 0, ip, device: deviceOf(req.headers["user-agent"]), joinedAt: null };
    clients.add(c);
    ws.on("pong", () => {
      c.alive = true;
    });
    ws.on("message", (data, isBinary) => {
      const now = Date.now();
      if (now - c.windowStart >= 1000) {
        c.windowStart = now;
        c.count = 0;
      }
      if (++c.count > MAX_MSGS_PER_SEC) return;
      c.alive = true;
      const raw = isBinary ? null : data.toString();
      const msg = raw === null ? null : parseMessage(raw);
      if (!msg) return fail(c, raw !== null && isUnknownGame(raw) ? UNKNOWN_GAME_MESSAGE : "Invalid message");
      try {
        handle(c, msg);
      } catch (err) {
        console.error("handler error", err);
        fail(c, "Server error");
      }
    });
    ws.on("close", () => {
      clients.delete(c);
      try {
        detach(c, false);
      } catch (err) {
        console.error("detach error", err);
      }
    });
    ws.on("error", (err) => console.error("socket error", err.message));
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }, HEARTBEAT_MS);

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const byIp of [createsByIp, joinsByIp]) for (const [ip, w] of byIp) if (now - w.windowStart >= 60_000) byIp.delete(ip);
    admin.prune(now);
    if (now - lastPrune >= 60 * 60_000) {
      lastPrune = now;
      activity.prune(now);
    }
    for (const [code, live] of rooms) {
      if (inRoom(code).length > 0) continue;
      const lobby = live.room.game.phase === "lobby";
      if (live.lastActive < now - ROOM_TTL_MS || (lobby && live.lastActive < now - EMPTY_LOBBY_TTL_MS)) deleteRoom(code);
    }
  }, CLEANUP_MS);

  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, () => {
      const addr = http.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: actual,
        save,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(heartbeat);
            clearInterval(cleanup);
            clearInterval(autosave);
            save();
            for (const code of [...rooms.keys()]) deleteRoom(code);
            for (const c of clients) c.ws.terminate();
            wss.close();
            http.close(() => {
              if (!opts.activity) activity.close();
              done();
            });
          }),
      });
    });
  });
}

// Railway's proxy appends the real peer to X-Forwarded-For; the last hop is the one a client can't forge.
function peerIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").map((h) => h.trim()).filter(Boolean);
  return hops.at(-1) ?? req.socket.remoteAddress ?? "unknown";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8787;
  // With a Railway volume attached, Railway sets RAILWAY_VOLUME_MOUNT_PATH and the log survives deploys.
  const dir = process.env.ACTIVITY_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || "data";
  const activity = new Activity(joinPath(dir, "activity.db"));
  const adminCode = process.env.ADMIN_CODE;
  // Tables live next to the activity log, so they survive a deploy only when that dir is a volume.
  const saveFile = joinPath(dir, "tables.json");
  startServer(port, { activity, adminCode, saveFile }).then(
    (s) => {
      console.log(`flip7 server listening on :${s.port}, tables saved to ${saveFile}`);
      // Railway sends SIGTERM before replacing the deployment: save the tables, then go.
      let stopping = false;
      const stop = (signal: string) => {
        if (stopping) return;
        stopping = true;
        console.log(`${signal}: saving tables and shutting down`);
        const force = setTimeout(() => process.exit(0), 3_000);
        s.close().then(() => {
          clearTimeout(force);
          process.exit(0);
        });
      };
      process.on("SIGTERM", () => stop("SIGTERM"));
      process.on("SIGINT", () => stop("SIGINT"));
    },
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
