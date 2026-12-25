import { useEffect, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { TrackDefinition, officialTracks } from '../../shared/trackModel.js';
import { SaveData } from '../store/save.js';
import { CarStats, statsForLevels } from '../../shared/sim.js';
import { bodyById } from '../game/bodies.js';
import { RacerSetup, Weather } from '../game/types.js';
import { buildLobbyRejoinPayload, joinRoomSlot, gameplaySocketAuth } from '../game/reconnect.js';
import { SOCKET_URL } from '../socketUrl.js';

export interface OnlineSession {
  socket: Socket;
  code: string;
  track: TrackDefinition;
  laps: number;
  weather: Weather;
  pitRule: boolean;
  racers: RacerSetup[];
  playerIndex: number;
  serverCarIds: string[];
  spectator: boolean;
}

interface LobbySeat {
  slot: number; name: string; color: string; ready: boolean;
  connected: boolean; isAI: boolean; you: boolean;
}
interface LobbyData {
  code: string; hostId: string; laps: number; weather: Weather;
  trackName: string; trackId: string; seats: LobbySeat[];
}

interface Props {
  save: SaveData;
  existingSocket?: Socket | null; // returning from an online race (rematch): reuse the live connection
  initialCode?: string;
  onExit: () => void;
  onStartOnline: (session: OnlineSession) => void;
  onStartOffline: (track: TrackDefinition, laps: number, weather: Weather) => void;
}

const OFFICIAL = officialTracks();

export default function Lobby(props: Props) {
  const socketRef = useRef<Socket | null>(null);
  const startedRef = useRef(false);
  const [status, setStatus] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [lobby, setLobby] = useState<LobbyData | null>(null);
  const [code, setCode] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [trackKey, setTrackKey] = useState(OFFICIAL[0].id);
  const [serverTracks, setServerTracks] = useState<Array<{ def: TrackDefinition; mine: boolean; plays: number }>>([]);
  const [laps, setLaps] = useState(3);
  const [weather, setWeather] = useState<Weather>('dry');
  const [msg, setMsg] = useState<string | null>(null);
  // Phase 8B: a rejected reconnect rejoin used to leave this tab stuck (error
  // alert + disabled create/join, no retry). Track it separately so we can
  // offer Retry rejoin / Leave room instead of stranding until a reload.
  const [rejoinError, setRejoinError] = useState<string | null>(null);
  const [myReady, setMyReady] = useState(false);
  const mySocketId = useRef<string>('');
  const codeRef = useRef<string>(''); // room code mirror for reconnect rejoin (handlers close over refs, not state)
  // Phase 6: mirror the render-time `spectatingRoom` flag in a ref so the
  // reconnect handler (which closes over refs, not state) can tell the server
  // this tab is WATCHING, not driving — a spectator rejoin must never
  // live-take-over the same owner's driving tab.
  const spectatingRef = useRef(false);
  // Phase 6: our seat slot mirror for the reconnect rejoin discriminator, so a
  // multi-seat owner resumes the intended seat (server validates slot/carId).
  const mySlotRef = useRef<number | null>(null);

  useEffect(() => {
    // Phase 6: gameplay sockets carry ONLY the personal ownerId identity — no
    // admin capability is used here, so the adminToken credential is not sent
    // (it belongs to TrackHub/Editor publishing/moderation sockets only).
    const socket = props.existingSocket ?? io(SOCKET_URL, { transports: ['websocket', 'polling'], timeout: 6000, auth: gameplaySocketAuth(props.save.ownerId) });
    socketRef.current = socket;
    if (props.existingSocket) {
      setStatus(socket.connected ? 'online' : 'connecting');
      mySocketId.current = socket.id ?? '';
      if (props.initialCode) { setCode(props.initialCode); codeRef.current = props.initialCode; }
    }
    // Named handlers so cleanup can off() them: this socket is REUSED by
    // RaceScreen after race-start, and stale Lobby handlers left attached
    // would refire (e.g. a second race-start on rejoin) with stale closures.
    const onConnect = () => {
      setStatus('online');
      mySocketId.current = socket.id ?? '';
      setMsg(null);
      // Reconnect after a drop: reclaim our seat in the room we were in
      // (server matches the handshake ownerId) instead of orphaning it.
      // Skipped once a race has started — GameCanvas owns rejoin from there.
      // Phase 6: a spectating tab flags spectator:true so the server keeps it
      // on the gantry and never kicks the same owner's driving tab.
      if (codeRef.current && !startedRef.current) {
        // Phase 6/8: the pure builder flags a spectating tab (never kicks the
        // same owner's driving tab) and sends a seated tab's slot mirror.
        socket.emit('rejoin-room', buildLobbyRejoinPayload(codeRef.current, spectatingRef.current, mySlotRef.current));
      }
    };
    const onConnectError = () => setStatus('offline');
    const onDisconnect = () => { if (!startedRef.current) setStatus('offline'); };
    const onRoomCreated = ({ code: c, playerId }: { code: string; playerId: string }) => { setCode(c); codeRef.current = c; mySocketId.current = playerId; setRejoinError(null); };
    const onRoomJoined = ({ code: c, playerId }: { code: string; playerId: string }) => { setCode(c); codeRef.current = c; mySocketId.current = playerId; setRejoinError(null); };
    const onPublishedTracks = (list: Array<{ def: TrackDefinition; mine: boolean; plays: number }>) => {
      setServerTracks(Array.isArray(list) ? list : []);
    };
    socket.on('connect', onConnect);
    socket.on('connect_error', onConnectError);
    socket.on('disconnect', onDisconnect);
    socket.on('room-created', onRoomCreated);
    socket.on('room-joined', onRoomJoined);
    socket.on('published-tracks', onPublishedTracks);
    const onLobby = (data: LobbyData) => {
      setLobby(data);
      setCode(data.code);
      codeRef.current = data.code;
      setRejoinError(null); // rejoin succeeded: clear the retry affordance
      // Keep the spectator mirror current for the reconnect rejoin (Phase 6):
      // no `you` seat among the seats means this tab is watching from the gantry.
      spectatingRef.current = !data.seats.some((s) => s.you);
      setTrackKey((prev) => {
        if (OFFICIAL.some((t) => t.id === data.trackId)) return data.trackId;
        return prev;
      });
      setLaps(data.laps);
      setWeather(data.weather);
      const me = data.seats.find((s) => s.you);
      mySlotRef.current = me ? me.slot : null;
      if (me) setMyReady(me.ready);
    };
    socket.on('lobby', onLobby);
    const onErrorMsg = (m: string) => {
      // Phase 8B: a rejected reconnect rejoin gets a dedicated retry/leave
      // affordance; other errors stay as the inline alert.
      if (/rejoin/i.test(m) && codeRef.current && !startedRef.current) setRejoinError(m);
      else setMsg(m);
    };
    socket.on('error-msg', onErrorMsg);
    const onRaceStart = (payload: {
      code?: string;
      track: TrackDefinition; laps: number; weather: Weather; pitRule?: boolean;
      carIds: string[]; mySlot: number;
      grid: Array<{ name: string; color: string; isAI: boolean; body?: string; stats?: CarStats }>;
    }) => {
      startedRef.current = true;
      setRejoinError(null);
      // Server is authoritative for stats/body: use its loadout verbatim for
      // every car (local prediction must match the server's car exactly).
      // Fallbacks only for talking to an older server.
      const playerStats: CarStats = (() => {
        const u = props.save.upgrades;
        const base = statsForLevels(u.top, u.acc, u.grip, u.lane);
        const mods = bodyById(props.save.selectedBody).mods;
        return { ...base, topSpeed: base.topSpeed + mods.top, grip: base.grip + mods.grip, acceleration: base.acceleration + mods.acc };
      })();
      const spectator = payload.mySlot < 0;
      const racers: RacerSetup[] = payload.grid.map((g, i) => ({
        name: g.name, color: g.color, isAI: spectator ? true : g.isAI,
        stats: g.stats ?? (i === payload.mySlot ? playerStats : g.isAI ? statsForLevels(2, 2, 2, 2) : statsForLevels(4, 4, 4, 4)),
        body: g.body ?? (i === payload.mySlot ? props.save.selectedBody : 'studio-gt'),
      }));
      props.onStartOnline({
        socket, code: payload.code || code || '', track: payload.track, laps: payload.laps, weather: payload.weather, pitRule: payload.pitRule === true,
        racers, playerIndex: Math.max(0, payload.mySlot), serverCarIds: payload.carIds, spectator,
      });
    };
    socket.on('race-start', onRaceStart);
    // Returning on a live socket (rematch/back-to-lobby): re-fetch room state.
    if (props.existingSocket) socket.emit('request-lobby');
    return () => {
      socket.off('connect', onConnect);
      socket.off('connect_error', onConnectError);
      socket.off('disconnect', onDisconnect);
      socket.off('room-created', onRoomCreated);
      socket.off('room-joined', onRoomJoined);
      socket.off('published-tracks', onPublishedTracks);
      socket.off('lobby', onLobby);
      socket.off('error-msg', onErrorMsg);
      socket.off('race-start', onRaceStart);
      if (!startedRef.current && !props.existingSocket) socket.disconnect();
      socketRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const levels = (): [number, number, number, number] => {
    const u = props.save.upgrades;
    return [u.top, u.acc, u.grip, u.lane];
  };

  const resolveTrackPayload = (key: string): { trackId?: string; trackDef?: TrackDefinition } => {
    const custom = [...serverTracks.map((e) => e.def), ...props.save.customTracks].find((t) => `x:${t.id}` === key);
    if (custom) return { trackDef: custom };
    return { trackId: key };
  };

  // Exact-6 join code: checked here so the Enter-key path (which calls
  // join() directly, bypassing the disabled button) is guarded too.
  const normalizedJoinCode = joinCode.trim().toUpperCase();
  const joinCodeValid = /^[A-Z0-9]{6}$/.test(normalizedJoinCode);

  const create = () => {
    socketRef.current?.emit('create-room', { name: props.save.name, levels: levels(), bodyId: props.save.selectedBody, ...resolveTrackPayload(trackKey), laps, weather });
  };
  const join = () => {
    if (!joinCodeValid) { setMsg('Enter the exact 6-character room code.'); return; }
    // Phase 8C: a manual re-join of the room this tab was seated in carries the
    // slot discriminator so a multi-seat owner resumes the INTENDED car.
    const slot = joinRoomSlot(normalizedJoinCode, codeRef.current, spectatingRef.current, mySlotRef.current);
    socketRef.current?.emit('join-room', { code: normalizedJoinCode, name: props.save.name, levels: levels(), bodyId: props.save.selectedBody, ...(slot !== undefined ? { slot } : {}) });
  };
  // Phase 8B: retry a rejected reconnect rejoin (half-open window resolves
  // once the server reaps the old socket, or the other tab closes).
  const retryRejoin = () => {
    if (!codeRef.current) return;
    setRejoinError(null);
    setMsg(null);
    socketRef.current?.emit('rejoin-room', buildLobbyRejoinPayload(codeRef.current, spectatingRef.current, mySlotRef.current));
  };
  // Phase 8B: abandon the stale room context so create/join re-enable — the
  // escape hatch from the old "stuck until reload" dead end.
  const leaveRoom = () => {
    setLobby(null);
    setCode('');
    codeRef.current = '';
    spectatingRef.current = false;
    mySlotRef.current = null;
    setMyReady(false);
    setRejoinError(null);
    setMsg(null);
  };
  const isHost = !!lobby && lobby.hostId === mySocketId.current && lobby.seats.some((s) => s.you);
  const mySeat = lobby?.seats.find((s) => s.you);
  // Seatless spectator auto-transitioned here by rematch/rejoin (Phase 2):
  // show the room they're watching, not the create/join UI.
  const spectatingRoom = !!lobby && !lobby.seats.some((s) => s.you);

  const handleExit = () => {
    if (props.existingSocket) socketRef.current?.disconnect();
    props.onExit();
  };

  const offlineRace = () => {
    const payload = resolveTrackPayload(trackKey);
    const track = payload.trackDef ?? OFFICIAL.find((t) => t.id === payload.trackId) ?? OFFICIAL[0];
    props.onStartOffline(track, laps, weather);
  };

  return (
    <div className="screen">
      <header className="screen-head">
        <button className="btn" onClick={handleExit}>← Menu</button>
        <div className="head-title">
          <h1>Multiplayer Lobby</h1>
          <p>Up to 6 racers · private rooms with 6-digit codes · server-authoritative racing</p>
        </div>
        <div className={`conn-chip ${status}`}>{status === 'online' ? '● Server connected' : status === 'connecting' ? '● Connecting…' : '● Server offline'}</div>
      </header>

      {msg && <div className="inline-alert">⚠ {msg}</div>}
      {rejoinError && (
        <div className="inline-alert" role="alert">
          ⚠ {rejoinError}
          <div className="row-gap" style={{ marginTop: 8 }}>
            <button className="btn btn-primary" disabled={status !== 'online'} onClick={retryRejoin}>Retry rejoin</button>
            <button className="btn" onClick={leaveRoom}>Leave room — create/join anew</button>
          </div>
        </div>
      )}
      {status === 'offline' && (
        <div className="offline-note panel">
          <p><b>No game server reachable.</b> Start one with <code>npm run server</code> (port 3001, proxied by Vite in dev) — or just race the AI offline right now:</p>
          <button className="btn btn-primary" onClick={offlineRace}>Race offline vs AI</button>
        </div>
      )}

      <div className="lobby-layout">
        {spectatingRoom ? (
        <section className="panel">
          <h2>Spectating room</h2>
          <p className="fine-print">You're watching <span className="room-code">{code}</span> from the gantry. The host drives the race; a rematch brings you back here automatically.</p>
          <button className="btn btn-block" onClick={handleExit}>← Leave room</button>
        </section>
        ) : (
        <section className="panel">
          <h2>Create or join</h2>
          <label className="field-label">Track
            <select value={trackKey} disabled={!isHost && !!lobby} onChange={(e) => { setTrackKey(e.target.value); if (isHost) socketRef.current?.emit('set-track', resolveTrackPayload(e.target.value)); }}>
              {OFFICIAL.map((t) => <option key={t.id} value={t.id}>{t.name} — {t.difficulty ?? 'Official'}</option>)}
              {serverTracks.filter((e) => !e.mine).map((e) => (
                <option key={e.def.id} value={`x:${e.def.id}`}>{e.def.name} — Community (▶ {e.plays})</option>
              ))}
              {[...serverTracks.filter((e) => e.mine).map((e) => e.def), ...props.save.customTracks.filter((t) => !serverTracks.some((e) => e.def.id === t.id))]
                .map((t) => <option key={t.id} value={`x:${t.id}`}>{t.name} — Yours</option>)}
            </select>
          </label>
          <div className="row-gap">
            <label className="field-label grow">Laps
              <select value={laps} disabled={!isHost && !!lobby} onChange={(e) => setLaps(Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6, 8].map((n) => <option key={n} value={n}>{n} laps</option>)}
              </select>
            </label>
            <label className="field-label grow">Weather
              <select value={weather} disabled={!isHost && !!lobby} onChange={(e) => setWeather(e.target.value as Weather)}>
                <option value="dry">Dry</option>
                <option value="wet">Wet</option>
                <option value="storm">Storm</option>
              </select>
            </label>
          </div>
          <p className="fine-print">Weather sets grip (Wet ×0.78, Storm ×0.62). The GP pit rule runs only when a room enables it — online races are unenforced by default.</p>
          <button className="btn btn-primary btn-block" disabled={status !== 'online' || !!lobby} onClick={create}>Create private room</button>
          <button className="btn btn-block" disabled={status !== 'online' || !!lobby} onClick={() => { setMsg('Searching for racers… you will be dropped into an open lobby, or a race will start shortly.'); socketRef.current?.emit('quick-match', { name: props.save.name, levels: levels(), bodyId: props.save.selectedBody, laps, weather }); }}>
            ⚡ Quick match — jump into a race
          </button>
          <p className="fine-print">Already racing? Join any room code mid-race to spectate live (press C to change camera).</p>
          <div className="row-gap" style={{ marginTop: 12 }}>
            <input className="code-input" placeholder="6-DIGIT CODE" maxLength={6} value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === 'Enter') join(); }} />
            <button className="btn" disabled={status !== 'online' || !!lobby || !joinCodeValid} onClick={join}>Join room</button>
          </div>
          {!lobby && <p className="fine-print">Tip: create a room, share the code, and friends join from their Lobby screen.</p>}
        </section>
        )}

        <section className="panel">
          <h2>Room {code ? <span className="room-code">{code}</span> : '—'}</h2>
          {lobby ? (
            <>
              <div className="seat-list">
                {Array.from({ length: 6 }, (_, i) => {
                  const seat = lobby.seats[i];
                  return (
                    <div key={i} className={`seat-row ${seat ? '' : 'empty'}`}>
                      <span className="seat-slot">P{i + 1}</span>
                      {seat ? (
                        <>
                          <span className="standing-dot" style={{ background: seat.color }} />
                          <span className="seat-name">{seat.name}{seat.you ? ' (you)' : ''}</span>
                          <span className="seat-state">{seat.isAI ? '🤖 AI' : seat.connected ? (seat.ready ? 'Ready ✓' : 'Waiting…') : 'AI takeover'}</span>
                        </>
                      ) : <span className="seat-name dim">Open slot</span>}
                    </div>
                  );
                })}
              </div>
              <div className="seat-actions">
                <button className={`btn ${myReady ? 'btn-primary' : ''}`} onClick={() => { const v = !myReady; setMyReady(v); socketRef.current?.emit('set-ready', v); }}>
                  {myReady ? 'Ready ✓' : 'Mark ready'}
                </button>
                {isHost && (
                  <>
                    <button className="btn" onClick={() => socketRef.current?.emit('add-bots', 6)}>Fill with AI bots</button>
                    <button className="btn btn-primary" disabled={lobby.seats.length < 1} onClick={() => socketRef.current?.emit('start-race')}>Start race</button>
                  </>
                )}
              </div>
              <p className="fine-print">{lobby.trackName} · {lobby.laps} laps · {lobby.weather} · Host starts when ready. If a player drops, AI takes over their car.</p>
            </>
          ) : (
            <p className="fine-print">Create a room or join with a code to see seats here. Racers who drop mid-race are taken over by AI so the show never stops.</p>
          )}
        </section>
      </div>
    </div>
  );
}
