// ── Apex Slots authoritative game server (spec §3.2) ──────────────────────
// Node + Socket.io. The server owns the RaceSim for every room: clients send
// inputs only (throttle / brake / lane-change edge), the server validates
// speeds implicitly by simulating, and broadcasts state snapshots at 18 Hz.
// Players who drop out are taken over by AI drivers so races never stall.

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Server } from 'socket.io';
import { TrackSpline, fullValidation } from '../shared/spline.js';
import { RaceSim, CarInput, statsForLevels, STOCK_STATS } from '../shared/sim.js';
import { AiDriver } from '../shared/ai.js';
import { officialTracks, TrackDefinition } from '../shared/trackModel.js';

const PORT = Number(process.env.PORT ?? 3001);
const MAX_PLAYERS = 6; // spec §3.1 — six lanes, six racers

interface Seat {
  socketId: string | null; // null = AI filler
  name: string;
  color: string;
  levels: [number, number, number, number];
  ready: boolean;
  carId: string | null;
  isAI: boolean;
}

interface Room {
  code: string;
  hostId: string;
  seats: Seat[];
  track: TrackDefinition;
  laps: number;
  weather: 'dry' | 'wet' | 'storm';
  sim: RaceSim | null;
  drivers: Map<string, AiDriver>;
  inputs: Map<string, CarInput>;
  laneEdges: Set<string>;
  timer: NodeJS.Timeout | null;
  startedAt: number;
}

const rooms = new Map<string, Room>();
const COLORS = ['#e3402e', '#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#ff7a1a'];
const BOT_NAMES = ['Vex', 'Marla', 'Koda', 'Iris', 'Dex', 'Nova'];

// ── Published-track registry (Hub sharing, persisted as JSON) ──────────────
interface PublishedTrack {
  def: TrackDefinition;
  ownerId: string;
  plays: number;
  publishedAt: number;
}
const registry = new Map<string, PublishedTrack>();
const DATA_FILE = join(process.cwd(), 'server-data', 'published-tracks.json');

function loadRegistry() {
  try {
    if (existsSync(DATA_FILE)) {
      const arr = JSON.parse(readFileSync(DATA_FILE, 'utf8')) as PublishedTrack[];
      if (Array.isArray(arr)) {
        for (const e of arr) if (e?.def?.id) registry.set(e.def.id, e);
      }
    }
  } catch { /* start with an empty registry */ }
}
function saveRegistry() {
  try {
    mkdirSync(dirname(DATA_FILE), { recursive: true });
    writeFileSync(DATA_FILE, JSON.stringify([...registry.values()], null, 1));
  } catch { /* persistence is best-effort */ }
}
loadRegistry();

function publishedList() {
  return [...registry.values()].map((e) => ({ def: e.def, ownerId: e.ownerId, plays: e.plays, publishedAt: e.publishedAt }));
}
function broadcastTracks() {
  io.emit('published-tracks', publishedList());
}
function sanitizeTrack(raw: unknown): TrackDefinition | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as TrackDefinition;
  if (d.version !== 2 || !Array.isArray(d.pieces) || d.pieces.length < 3 || d.pieces.length > 200) return null;
  try { return JSON.parse(JSON.stringify(d)) as TrackDefinition; } catch { return null; }
}
function resolveTrack(payload: { trackId?: string; trackDef?: TrackDefinition }): TrackDefinition | null {
  if (payload.trackDef) {
    const def = sanitizeTrack(payload.trackDef);
    if (!def) return null;
    return fullValidation(def).ok ? def : null;
  }
  return officialTracks().find((t) => t.id === payload.trackId)
    ?? registry.get(payload.trackId ?? '')?.def
    ?? officialTracks()[0];
}
function registerTrack(def: TrackDefinition, ownerId: string | undefined): PublishedTrack {
  const existing = registry.get(def.id);
  const entry: PublishedTrack = {
    def,
    ownerId: ownerId || existing?.ownerId || 'anon',
    plays: existing?.plays ?? 0,
    publishedAt: existing?.publishedAt ?? Date.now(),
  };
  registry.set(def.id, entry);
  saveRegistry();
  return entry;
}

const httpServer = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, rooms: rooms.size })); return; }
  res.writeHead(404); res.end();
});
const io = new Server(httpServer, { cors: { origin: '*' } });

function makeCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function publicRoom(room: Room, selfSocketId?: string) {
  return {
    code: room.code,
    hostId: room.hostId,
    laps: room.laps,
    weather: room.weather,
    trackName: room.track.name,
    trackId: room.track.id,
    seats: room.seats.map((s, i) => ({
      slot: i, name: s.name, color: s.color, ready: s.ready,
      connected: !!s.socketId, isAI: s.isAI,
      you: !!selfSocketId && s.socketId === selfSocketId,
    })),
  };
}

function emitLobby(room: Room) {
  for (const seat of room.seats) {
    if (seat.socketId) io.to(seat.socketId).emit('lobby', publicRoom(room, seat.socketId));
  }
}

function addHumanSeat(room: Room, socketId: string, name: string, levels: [number, number, number, number]): boolean {
  if (room.seats.filter((s) => s.socketId).length >= MAX_PLAYERS) return false;
  const seat: Seat = {
    socketId, name: (name || `Player ${room.seats.length + 1}`).slice(0, 16),
    color: COLORS[room.seats.length % COLORS.length],
    levels, ready: false, carId: null, isAI: false,
  };
  const slot = room.seats.findIndex((s) => !s.socketId && s.isAI);
  if (slot >= 0) room.seats[slot] = seat; else room.seats.push(seat);
  return true;
}

function fillBots(room: Room, target: number) {
  while (room.seats.length < Math.min(MAX_PLAYERS, target)) {
    const i = room.seats.length;
    room.seats.push({
      socketId: null, name: BOT_NAMES[i % BOT_NAMES.length], color: COLORS[i % COLORS.length],
      levels: [2, 2, 2, 2], ready: true, carId: null, isAI: true,
    });
  }
}

function startRace(room: Room) {
  const reg = registry.get(room.track.id);
  if (reg) { reg.plays++; saveRegistry(); broadcastTracks(); }
  let spline: TrackSpline;
  try {
    spline = new TrackSpline(room.track);
  } catch {
    io.to(room.code).emit('error-msg', 'That track failed validation on the server.');
    return;
  }
  const sim = new RaceSim(spline, { laps: room.laps, weather: room.weather, pitRule: room.weather !== 'dry' });
  room.drivers.clear();
  room.inputs.clear();
  room.seats.forEach((seat, i) => {
    const stats = seat.levels.some((l) => l > 0) ? statsForLevels(...seat.levels) : STOCK_STATS;
    const car = sim.addCar(seat.name, seat.color, stats, seat.isAI || !seat.socketId, i);
    seat.carId = car.id;
    if (!seat.socketId || seat.isAI) room.drivers.set(car.id, new AiDriver(0.72 + Math.random() * 0.26));
  });
  room.sim = sim;
  // Shared 3.2 s countdown on every client: the clock starts together.
  setTimeout(() => { if (room.sim === sim && !sim.started) sim.start(); }, 3200);
  room.seats.forEach((seat, slot) => {
    const payload = {
      track: room.track,
      laps: room.laps,
      weather: room.weather,
      carIds: room.seats.map((s) => s.carId),
      grid: room.seats.map((s) => ({ name: s.name, color: s.color, isAI: s.isAI || !s.socketId })),
      mySlot: slot,
      myCarId: seat.carId,
    };
    if (seat.socketId) io.to(seat.socketId).emit('race-start', payload);
  });

  const STEP = 1 / 60;
  let acc = 0;
  let last = Date.now();
  let snapshotAt = 0;
  room.timer = setInterval(() => {
    if (!room.sim) return;
    const now = Date.now();
    acc += Math.min(0.25, (now - last) / 1000);
    last = now;
    while (acc >= STEP) {
      // AI takeover for disconnected seats
      for (const seat of room.seats) {
        if (seat.carId && !seat.socketId && !room.drivers.has(seat.carId)) {
          room.drivers.set(seat.carId, new AiDriver(0.85));
        }
      }
      const inputs = new Map<string, CarInput>();
      for (const car of sim.cars) {
        const driver = room.drivers.get(car.id);
        if (driver) {
          inputs.set(car.id, driver.drive(sim, car, STEP));
        } else {
          const inp = room.inputs.get(car.id) ?? { throttle: 0, brake: 0, laneChange: false };
          const lc = room.laneEdges.has(car.id);
          if (lc) room.laneEdges.delete(car.id);
          inputs.set(car.id, { ...inp, laneChange: lc });
        }
      }
      sim.step(STEP, inputs);
      acc -= STEP;
    }
    const events = sim.drainEvents();
    if (events.length) io.to(room.code).emit('race-events', events);
    if (now - snapshotAt > 55) { // ~18 Hz snapshots
      snapshotAt = now;
      io.to(room.code).emit('snapshot', { tick: sim.time, cars: sim.snapshot(), standings: sim.standings().map((c) => c.id) });
    }
    if (sim.finished) {
      io.to(room.code).emit('race-finished', sim.snapshot());
      stopRoom(room);
    }
  }, 16);
}

function stopRoom(room: Room) {
  if (room.timer) { clearInterval(room.timer); room.timer = null; }
}

io.on('connection', (socket) => {
  let myRoom: Room | null = null;
  socket.emit('published-tracks', publishedList());

  socket.on('create-room', (payload: { name?: string; levels?: [number, number, number, number]; trackId?: string; trackDef?: TrackDefinition; laps?: number; weather?: 'dry' | 'wet' | 'storm' }) => {
    const track = resolveTrack(payload ?? {});
    if (!track) { socket.emit('error-msg', 'That custom track failed validation on the server.'); return; }
    const room: Room = {
      code: makeCode(), hostId: socket.id,
      seats: [{
        socketId: socket.id, name: (payload?.name || 'Player 1').slice(0, 16),
        color: COLORS[0], levels: payload?.levels ?? [0, 0, 0, 0],
        ready: false, carId: null, isAI: false,
      }],
      track, laps: Math.min(8, Math.max(1, payload?.laps ?? 3)),
      weather: payload?.weather ?? 'dry',
      sim: null, drivers: new Map(), inputs: new Map(), laneEdges: new Set(),
      timer: null, startedAt: 0,
    };
    rooms.set(room.code, room);
    myRoom = room;
    socket.join(room.code);
    socket.emit('room-created', { code: room.code, playerId: socket.id });
    emitLobby(room);
  });

  socket.on('join-room', (payload: { code?: string; name?: string; levels?: [number, number, number, number] }) => {
    const code = (payload?.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) { socket.emit('error-msg', `No room with code ${code}.`); return; }
    // Spectator join: races in progress accept unlimited viewers (spec §3.1).
    // They receive the same snapshot stream; they just don't drive a car.
    if (room.sim) {
      socket.join(room.code);
      myRoom = room;
      socket.emit('room-joined', { code: room.code, playerId: socket.id, spectating: true });
      socket.emit('race-start', {
        track: room.track,
        laps: room.laps,
        weather: room.weather,
        carIds: room.seats.map((s) => s.carId),
        grid: room.seats.map((s) => ({ name: s.name, color: s.color, isAI: s.isAI || !s.socketId })),
        mySlot: -1,
        myCarId: null,
      });
      return;
    }
    if (room.seats.filter((s) => s.socketId).length >= MAX_PLAYERS) { socket.emit('error-msg', 'That room is full (6 racers max).'); return; }
    const slot = room.seats.findIndex((s) => !s.socketId && s.isAI);
    const seat: Seat = {
      socketId: socket.id, name: (payload?.name || `Player ${room.seats.length + 1}`).slice(0, 16),
      color: COLORS[room.seats.length % COLORS.length],
      levels: payload?.levels ?? [0, 0, 0, 0], ready: false, carId: null, isAI: false,
    };
    if (slot >= 0) room.seats[slot] = seat; else room.seats.push(seat);
    myRoom = room;
    socket.join(room.code);
    socket.emit('room-joined', { code: room.code, playerId: socket.id });
    emitLobby(room);
  });

  // Public quick-match (spec §3.1): drop into the first open lobby, or open
  // one and auto-fill with racers after a short wait so nobody queues forever.
  socket.on('quick-match', (payload: { name?: string; levels?: [number, number, number, number]; laps?: number; weather?: 'dry' | 'wet' | 'storm' }) => {
    const name = payload?.name || 'Player';
    const levels = payload?.levels ?? [0, 0, 0, 0];
    const open = [...rooms.values()].find((r) => !r.sim && r.seats.length < MAX_PLAYERS);
    let room: Room;
    let created = false;
    if (open && addHumanSeat(open, socket.id, name, levels)) {
      room = open;
    } else {
      const pool = [...officialTracks(), ...[...registry.values()].map((e) => e.def)];
      room = {
        code: makeCode(), hostId: socket.id,
        seats: [{ socketId: socket.id, name: name.slice(0, 16), color: COLORS[0], levels, ready: true, carId: null, isAI: false }],
        track: pool[Math.floor(Math.random() * pool.length)],
        laps: Math.min(8, Math.max(1, payload?.laps ?? 3)),
        weather: payload?.weather ?? 'dry',
        sim: null, drivers: new Map(), inputs: new Map(), laneEdges: new Set(),
        timer: null, startedAt: 0,
      };
      rooms.set(room.code, room);
      created = true;
    }
    myRoom = room;
    socket.join(room.code);
    socket.emit(created ? 'room-created' : 'room-joined', { code: room.code, playerId: socket.id });
    emitLobby(room);
    if (created) {
      setTimeout(() => {
        if (rooms.get(room.code) === room && !room.sim) {
          fillBots(room, MAX_PLAYERS);
          emitLobby(room);
          startRace(room);
        }
      }, 7000);
    }
  });

  socket.on('set-ready', (ready: boolean) => {
    if (!myRoom) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (seat) { seat.ready = !!ready; emitLobby(myRoom); }
  });

  socket.on('add-bots', (count: number) => {
    if (!myRoom || myRoom.hostId !== socket.id) return;
    fillBots(myRoom, Math.min(MAX_PLAYERS, Math.max(2, count | 0)));
    emitLobby(myRoom);
  });

  socket.on('set-track', (payload: { trackId?: string; trackDef?: TrackDefinition } | string) => {
    if (!myRoom || myRoom.hostId !== socket.id || myRoom.sim) return;
    const norm = typeof payload === 'string' ? { trackId: payload } : (payload ?? {});
    const t = resolveTrack(norm);
    if (t) { myRoom.track = t; emitLobby(myRoom); }
    else socket.emit('error-msg', 'That custom track failed validation on the server.');
  });

  // ── Published-track registry (Hub sharing) ──
  socket.on('publish-track', (payload: { track?: TrackDefinition; ownerId?: string }) => {
    const def = sanitizeTrack(payload?.track);
    if (!def) { socket.emit('publish-result', { ok: false, error: 'Malformed track data.' }); return; }
    if (!def.id || def.id.startsWith('official-')) def.id = `pub-${Date.now().toString(36)}`;
    const v = fullValidation(def);
    if (!v.ok) {
      socket.emit('publish-result', { ok: false, error: v.issues[0] ?? 'Track failed validation.' });
      return;
    }
    registerTrack(def, payload.ownerId);
    socket.emit('publish-result', { ok: true, id: def.id });
    broadcastTracks();
  });

  socket.on('delete-track', (payload: { id?: string; ownerId?: string }) => {
    const entry = payload?.id ? registry.get(payload.id) : undefined;
    if (!entry) return;
    if (entry.ownerId !== payload.ownerId) {
      socket.emit('error-msg', 'You can only delete your own published tracks.');
      return;
    }
    registry.delete(entry.def.id);
    saveRegistry();
    broadcastTracks();
  });

  socket.on('start-race', () => {
    if (!myRoom || myRoom.hostId !== socket.id || myRoom.sim) return;
    if (myRoom.seats.length < 2) { fillBots(myRoom, 4); }
    startRace(myRoom);
  });

  // Inputs only — the client never claims a position (spec §3.2 anti-cheat).
  socket.on('input', (inp: { throttle?: number; brake?: number; laneChange?: boolean }) => {
    if (!myRoom?.sim) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (!seat?.carId) return;
    const throttle = Math.min(1, Math.max(0, Number(inp.throttle ?? 0) || 0));
    const brake = Math.min(1, Math.max(0, Number(inp.brake ?? 0) || 0));
    myRoom.inputs.set(seat.carId, { throttle, brake, laneChange: false });
    if (inp.laneChange) myRoom.laneEdges.add(seat.carId);
  });

  socket.on('reset-request', () => {
    if (!myRoom?.sim) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    const car = seat?.carId ? myRoom.sim.cars.find((c) => c.id === seat.carId) : undefined;
    if (car) myRoom.sim.resetCar(car);
  });

  socket.on('disconnect', () => {
    if (!myRoom) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (seat) { seat.socketId = null; seat.isAI = true; seat.ready = true; }
    if (myRoom.hostId === socket.id && !myRoom.sim && myRoom.seats.every((s) => !s.socketId)) {
      stopRoom(myRoom);
      rooms.delete(myRoom.code);
      return;
    }
    emitLobby(myRoom);
  });
});

httpServer.listen(PORT, () => {
  console.log(`[apexslots] authoritative server on :${PORT}`);
});
