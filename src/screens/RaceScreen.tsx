import { useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { TrackDefinition } from '../../shared/trackModel.js';
import { TrackSpline } from '../../shared/spline.js';
import GameCanvas from '../game/GameCanvas.js';
import { hostIdFromPayload, shouldReviveOnRaceStart } from '../game/reconnect.js';
import { ExternalInput, HudState, RaceMode, RaceResults, RacerSetup, Weather } from '../game/types.js';
import { GhostLap } from '../store/save.js';
import { PIT_SPEED_LIMIT, CarStats } from '../../shared/sim.js';

// race-start payload (same shape Lobby consumes). `roomState` is additive
// (Phase 6): 'racing' on a post-rematch new race, 'finished' on a results replay.
export interface OnlineRaceStart {
  code?: string;
  track: TrackDefinition; laps: number; weather: Weather; pitRule?: boolean;
  carIds: string[]; mySlot: number;
  grid: Array<{ name: string; color: string; isAI: boolean; body?: string; stats?: CarStats }>;
  roomState?: string;
}

interface Props {
  track: TrackDefinition;
  mode: RaceMode;
  laps: number;
  weather: Weather;
  pitRule: boolean;
  racers: RacerSetup[];
  playerIndex: number;
  ghost: GhostLap | null;
  socket: Socket | null;
  serverCarIds: string[] | null;
  roomCode?: string | null; // online room code (GameCanvas rejoin-room after a drop)
  spectator?: boolean;
  muted: boolean;
  onToggleMute: () => void;
  onExit: () => void; // quit: disconnects the socket
  onBackToLobby?: () => void; // online: return to lobby keeping the same socket (rematch flow)
  onReviveOnline?: (payload: OnlineRaceStart) => void; // online: a new race started while we sat on results (Phase 6)
  onRaceEnd: (results: RaceResults) => number; // returns credits earned
  onGhostLap: (g: GhostLap) => void;
  onEditTrack: () => void;
}

export function fmtTime(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !isFinite(sec)) return '--:--.---';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
}

const WEATHER_LABEL: Record<Weather, string> = { dry: 'Dry', wet: 'Wet — low grip', storm: 'Storm — very low grip' };

export default function RaceScreen(props: Props) {
  const [hud, setHud] = useState<HudState | null>(null);
  const [results, setResults] = useState<RaceResults | null>(null);
  const [creditsEarned, setCreditsEarned] = useState(0);
  const [paused, setPaused] = useState(false);
  const [rematchError, setRematchError] = useState<string | null>(null);
  const [raceKey, setRaceKey] = useState(0);
  const [cameraSignal, setCameraSignal] = useState(0);
  const [rejoinSignal, setRejoinSignal] = useState(0);
  const [finishSignal, setFinishSignal] = useState(0);

  const inputRef = useRef<ExternalInput>({ throttle: 0, brake: 0, laneChange: false, reset: false });
  const pausedRef = useRef(false);
  const heldRef = useRef({ throttle: false, brake: false });

  useEffect(() => { pausedRef.current = paused; }, [paused]);

  // Latest back-to-lobby callback for the persistent rematch listener
  // (the prop is an inline arrow in App, recreated per render — subscribing
  // to it directly would churn the socket listeners).
  const backToLobbyRef = useRef(props.onBackToLobby);
  useEffect(() => { backToLobbyRef.current = props.onBackToLobby; });
  // Latest revival callback + a results-screen mirror for the persistent
  // race-start listener (Phase 6). The listener must only revive when we are
  // actually sitting on results — a mid-race rejoin also re-sends race-start.
  const reviveRef = useRef(props.onReviveOnline);
  useEffect(() => { reviveRef.current = props.onReviveOnline; });
  const resultsRef = useRef<RaceResults | null>(null);
  // Phase 8: car-generation mirror for the revival decision — a race-start
  // whose carIds differ from the ones this race mounted with is a NEWER race
  // (a drop spanning rematch+start), even mid-race with no results showing.
  const serverCarIdsRef = useRef(props.serverCarIds);
  serverCarIdsRef.current = props.serverCarIds;

  // Rematch fan-out (Session 4): a persistent listener for EVERY online
  // client (host, racers, spectators). When the host rematches, the server
  // broadcasts 'rematch-reset' to the room and everyone auto-transitions
  // to the lobby; guard failures come back as 'error-msg' and are shown
  // on the results screen instead of failing silently.
  useEffect(() => {
    const s = props.socket;
    if (!s || props.mode !== 'online') return;
    const onRematchReset = () => backToLobbyRef.current?.();
    const onError = (m: unknown) => {
      if (typeof m === 'string' && /rematch/i.test(m)) setRematchError(m);
    };
    // Migrated host (Phase 2): when the host drops in finished state the
    // server broadcasts the new hostId; update the results so the new host's
    // Rematch button appears (the original race-finished hostId is stale).
    const onHostChange = (p: unknown) => {
      const hid = hostIdFromPayload(p);
      if (hid) setResults((r) => (r ? { ...r, hostId: hid } : r));
    };
    // Phase 8A: a host migration that happened WHILE we were dropped never
    // reached us (no host-change listener fires retroactively). The rejoin
    // ack and any finished-replay carry the CURRENT hostId — reconcile the
    // displayed results so isHost (Rematch rights) is correct after reconnect.
    const onRejoinHost = (p: unknown) => {
      const hid = hostIdFromPayload(p);
      if (hid) setResults((r) => (r ? { ...r, hostId: hid } : r));
    };
    // Phase 6/8: post-rematch new-race revival. A client sitting on results
    // that reconnects after a rematch already started a new race receives
    // race-start (roomState 'racing') — transition into the race instead of
    // stranding on stale results. Phase 8 extends the decision (pure helper,
    // test-locked): a NEW car generation also revives mid-race (drop spanning
    // rematch+start) and refreshes stale results from a newer finished replay;
    // a same-generation rejoin race-start never remounts.
    const onRaceStart = (payload: OnlineRaceStart) => {
      if (shouldReviveOnRaceStart({
        roomState: payload.roomState,
        payloadCarIds: payload.carIds,
        currentCarIds: serverCarIdsRef.current,
        onResults: resultsRef.current !== null,
      })) reviveRef.current?.(payload);
    };
    s.on('rematch-reset', onRematchReset);
    s.on('error-msg', onError);
    s.on('host-change', onHostChange);
    s.on('room-rejoined', onRejoinHost);
    s.on('race-finished', onRejoinHost);
    s.on('race-start', onRaceStart);
    return () => {
      s.off('rematch-reset', onRematchReset); s.off('error-msg', onError); s.off('host-change', onHostChange);
      s.off('room-rejoined', onRejoinHost); s.off('race-finished', onRejoinHost); s.off('race-start', onRaceStart);
    };
  }, [props.socket, props.mode]);

  // Analog trigger ramp for touch/mouse hold buttons
  useEffect(() => {
    const iv = setInterval(() => {
      const cur = inputRef.current;
      if (heldRef.current.throttle) cur.throttle = Math.min(1, cur.throttle + 0.14);
      else cur.throttle = Math.max(0, cur.throttle - 0.22);
      if (heldRef.current.brake) cur.brake = Math.min(1, cur.brake + 0.2);
      else cur.brake = Math.max(0, cur.brake - 0.3);
    }, 50);
    return () => clearInterval(iv);
  }, []);

  // Esc / P pause
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.code === 'Escape' || e.code === 'KeyP') setPaused((v) => !v);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const spline = useMemo(() => { try { return new TrackSpline(props.track); } catch { return null; } }, [props.track]);
  const mini = useMemo(() => {
    if (!spline) return null;
    const pts = spline.samples.filter((_, i) => i % 6 === 0);
    const xs = pts.map((p) => p.x), zs = pts.map((p) => p.z);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
    const sx = (x: number) => 4 + ((x - minX) / Math.max(1, maxX - minX)) * 92;
    const sz = (z: number) => 4 + ((z - minZ) / Math.max(1, maxZ - minZ)) * 62;
    return {
      path: pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p.x).toFixed(1)},${sz(p.z).toFixed(1)}`).join(' '),
      at: (progress: number) => {
        const smp = spline.sampleAt(progress * spline.length);
        return { x: sx(smp.x), y: sz(smp.z) };
      },
    };
  }, [spline]);

  const handleFinish = (r: RaceResults) => {
    setRematchError(null);
    setResults(r);
    resultsRef.current = r; // arm the post-rematch revival listener (Phase 6)
    const earned = props.onRaceEnd(r);
    setCreditsEarned(earned);
  };

  const isHost = !!results?.hostId && props.socket?.id === results.hostId;
  // Host asks; the server either broadcasts rematch-reset (the persistent
  // listener above moves EVERYONE, host included, to the lobby) or replies
  // error-msg, surfaced below. No once+timeout guessing any more.
  const rematch = () => {
    if (!props.socket) return;
    setRematchError(null);
    props.socket.emit('rematch');
  };

  const restart = () => {
    setRematchError(null);
    setResults(null);
    resultsRef.current = null;
    setHud(null);
    setPaused(false);
    setRaceKey((k) => k + 1);
  };

  const holdProps = (key: 'throttle' | 'brake') => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); heldRef.current[key] = true; },
    onPointerUp: () => { heldRef.current[key] = false; },
    onPointerLeave: () => { heldRef.current[key] = false; },
    onPointerCancel: () => { heldRef.current[key] = false; },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });

  return (
    <div className="race-screen">
      <GameCanvas
        key={raceKey}
        track={props.track}
        mode={props.mode}
        laps={props.laps}
        weather={props.weather}
        pitRule={props.pitRule}
        racers={props.racers}
        playerIndex={props.playerIndex}
        ghost={props.ghost}
        socket={props.socket}
        serverCarIds={props.serverCarIds}
        roomCode={props.roomCode}
        spectator={props.spectator}
        externalInput={inputRef}
        pausedRef={pausedRef}
        // Release touch/mouse holds exactly like pointer-cancel when the
        // canvas clears latched input (blur / hidden / pause / drop).
        onClearHeldInput={() => { heldRef.current.throttle = false; heldRef.current.brake = false; }}
        cameraSignal={cameraSignal}
        rejoinSignal={rejoinSignal}
        finishSignal={finishSignal}
        muted={props.muted}
        onHud={setHud}
        onFinish={handleFinish}
        onGhostLap={props.onGhostLap}
      />
      <div className="race-vignette" />

      {/* top-left standings */}
      <div className="hud-panel hud-standings">
        {hud?.standings.map((row, i) => (
          <div key={i} className={`standing-row ${row.isPlayer ? 'me' : ''}`}>
            <span className="standing-pos">{i + 1}</span>
            <span className="standing-dot" style={{ background: row.color }} />
            <span className="standing-name">{row.name}</span>
            <span className="standing-lap">{row.lapLabel}</span>
            <span className="standing-gap">{row.gapSeconds === null ? '' : `+${row.gapSeconds.toFixed(1)}`}</span>
          </div>
        ))}
      </div>

      {/* top-center race clocks */}
      <div className="hud-panel hud-topcenter">
        <div className="hud-big">
          Lap {hud?.lap ?? 1}<span className="hud-dim">/{props.mode === 'timetrial' ? '∞' : (hud?.laps ?? props.laps)}</span>
          <span className="hud-pos">P{hud?.position ?? 1}<span className="hud-dim">/{hud?.racerCount ?? props.racers.length}</span></span>
        </div>
        <div className="hud-times">
          <span>{fmtTime(hud?.raceTime ?? 0)}</span>
          <span className="hud-dim">LAP {fmtTime(hud?.lapTime ?? 0)}</span>
          <span className="hud-dim">BEST {fmtTime(hud?.bestLap ?? null)}</span>
        </div>
        <div className="hud-weather">{WEATHER_LABEL[props.weather]}{props.pitRule && spline && spline.pitZones.length > 0 ? ` · Pit rule: one pass ≤ ${PIT_SPEED_LIMIT} in the blue zone` : ''}</div>
        {hud && hud.penaltyTime > 0 && <div className="hud-penalty">Penalty +{hud.penaltyTime.toFixed(0)}s</div>}
      </div>

      {/* connection banner (Session 4): a drop is visible, never silent.
          Phase 2: a rejected/timed-out rejoin keeps the banner up with the
          unfiltered error and a retry / back-to-lobby path — no solo resume. */}
      {hud && hud.connectionState !== 'connected' && (
        <div className={`conn-banner ${hud.connectionState}`} role="alert">
          {hud.rejoinFailed ? (
            <>
              <span>⚠ {hud.connectionError ?? 'Rejoin failed — your seat could not be confirmed.'}</span>
              <span className="conn-banner-actions">
                <button className="hud-btn" onClick={() => setRejoinSignal((s) => s + 1)}>Retry rejoin</button>
                {props.onBackToLobby && <button className="hud-btn" onClick={props.onBackToLobby}>Back to lobby</button>}
              </span>
            </>
          ) : (
            <>
              {hud.connectionState === 'offline'
                ? '⚠ Connection lost — offline. Trying to reconnect…'
                : '⚠ Connection lost — reconnecting…'}
              {!props.spectator && ' Your car is being driven by AI until you rejoin.'}
              {props.spectator && ' Spectating resumes when you reconnect.'}
            </>
          )}
        </div>
      )}

      {/* top-right buttons */}
      <div className="hud-buttons">
        <button className="hud-btn" title="Camera (C cycle · V chase · pad X)" onClick={() => setCameraSignal((s) => s + 1)}>📷 {hud?.cameraMode ?? 'chase'}</button>
        <button className="hud-btn" title="Mute (M)" onClick={props.onToggleMute}>{props.muted ? '🔇' : '🔊'}</button>
        <button className="hud-btn" title="Pause (Esc)" onClick={() => setPaused(true)}>⏸</button>
      </div>

      {/* zone chips */}
      <div className="hud-chips">
        {hud?.inLaneZone && <span className="chip chip-lane">⇄ LANE CHANGE READY</span>}
        {props.pitRule && spline && spline.pitZones.length > 0 && hud && (
          hud.pitDone
            ? <span className="chip chip-pit">PIT DONE ✓</span>
            : hud.inPitZone
              ? <span className="chip chip-pit">PIT ZONE — SLOW DOWN (≤{PIT_SPEED_LIMIT})</span>
              : <span className="chip chip-pit">PIT REQUIRED — one slow pass</span>
        )}
        {!props.pitRule && hud?.inPitZone && <span className="chip chip-pit">PIT ZONE</span>}
        {hud && hud.drift > 0.35 && <span className="chip" style={{ background: '#ff7a1a', color: '#1c1206' }}>🌀 DRIFT {Math.abs(Math.round(hud.slipAngle * 57.3))}° — catch it or bin it</span>}
        {hud?.phasing && <span className="chip" style={{ background: '#35d5ff', color: '#06202b' }}>👻 PHASING…</span>}
        {hud?.gamepadConnected && <span className="chip" style={{ background: '#2ecc71', color: '#06210f' }}>🎮 PAD</span>}
        {props.spectator && <span className="chip chip-pit" style={{ background: '#9b59d0', color: '#fff' }}>👁 SPECTATING — press C for camera (V = chase)</span>}
      </div>

      {/* bottom-left minimap + speed */}
      <div className="hud-panel hud-bottom-left">
        {mini && spline && (
          <svg viewBox="0 0 100 70" className="minimap">
            <path d={mini.path} fill="none" stroke="#ffd9a0" strokeWidth="3.2" strokeLinejoin="round" opacity="0.85" />
            <path d={mini.path} fill="none" stroke="#3a3d42" strokeWidth="1.8" strokeLinejoin="round" />
            {hud?.standings.map((row, i) => {
              const pt = mini.at(row.progress);
              return <circle key={i} cx={pt.x} cy={pt.y} r={row.isPlayer ? 2.6 : 1.9} fill={row.color} stroke={row.isPlayer ? '#fff' : 'none'} strokeWidth="0.7" />;
            })}
          </svg>
        )}
        <div className="speedo">
          <div className="speedo-num">{hud?.speedKmh ?? 0}<span className="speedo-unit"> km/h</span></div>
          <div className="speedo-bar"><div className="speedo-fill" style={{ width: `${(hud?.speedRatio ?? 0) * 100}%` }} /></div>
        </div>
      </div>

      {/* bottom-right pedals + grip */}
      <div className="hud-panel hud-bottom-right">
        <div className="pedal-row">
          <span className="pedal-label">THROTTLE</span>
          <div className="pedal-bar"><div className="pedal-fill thr" style={{ width: `${(hud?.throttle ?? 0) * 100}%` }} /></div>
        </div>
        <div className="pedal-row">
          <span className="pedal-label">BRAKE</span>
          <div className="pedal-bar"><div className="pedal-fill brk" style={{ width: `${(hud?.brake ?? 0) * 100}%` }} /></div>
        </div>
        <div className="pedal-row">
          <span className="pedal-label">GRIP</span>
          <div className="pedal-bar grip-bar">
            <div className={`pedal-fill grip ${(hud?.gripRatio ?? 0) > 1 ? 'over' : (hud?.gripRatio ?? 0) > 0.8 ? 'warn' : ''}`} style={{ width: `${Math.min(1, hud?.gripRatio ?? 0) * 100}%` }} />
          </div>
          {(hud?.gripRatio ?? 0) > 0.8 && <span className="grip-warn">!</span>}
        </div>
        <div className="controls-hint">W/↑ throttle · S/↓ brake · Space lane · R reset · C camera · V chase cam · pad: RT/LT pedals · A lane · B reset · X camera</div>
      </div>

      {/* centre message */}
      {hud?.message && !results && <div className="hud-message">{hud.message}</div>}

      {/* deslot overlay */}
      {hud?.deslothed && !results && !props.spectator && (
        <div className="deslot-overlay">
          <div className="deslot-title">💥 DESLOTTED</div>
          <div>Press <b>R</b> / pad <b>B</b> / tap RESET to reset now (<b>+3s penalty</b>) — or wait {Math.max(0, 3 - hud.deslotTimer).toFixed(1)}s for a <b>free</b> auto-reset</div>
        </div>
      )}

      {/* countdown */}
      {hud && hud.countdown > 0 && !results && (
        <div className="countdown-overlay">{hud.countdown}</div>
      )}

      {/* touch controls */}
      {!props.spectator && <div className="touch-controls">
        <div className="touch-left">
          <button className="touch-btn" onPointerDown={(e) => { e.preventDefault(); inputRef.current.laneChange = true; }}>⇄<span>LANE</span></button>
          <button className="touch-btn" onPointerDown={(e) => { e.preventDefault(); inputRef.current.reset = true; }}>↺<span>RESET</span></button>
        </div>
        <div className="touch-right">
          <button className="touch-btn brake" {...holdProps('brake')}>■<span>BRAKE</span></button>
          <button className="touch-btn gas" {...holdProps('throttle')}>▲<span>GAS</span></button>
        </div>
      </div>}

      {/* pause */}
      {paused && !results && (
        <div className="overlay-modal">
          <div className="modal-card">
            <h2>Paused</h2>
            {props.mode === 'online' && <p className="modal-note">Online races keep running on the server — your input is dropped while paused and the car rolls to a stop. Don't dawdle: a stalled car is retired after 30s.</p>}
            <div className="modal-actions">
              <button className="btn btn-primary" onClick={() => setPaused(false)}>Resume</button>
              {props.mode === 'timetrial' && <button className="btn" onClick={() => { setPaused(false); setFinishSignal((s) => s + 1); }}>Finish session</button>}
              {props.mode !== 'online' && <button className="btn" onClick={restart}>Restart race</button>}
              <button className="btn btn-danger" onClick={props.onExit}>Quit to menu</button>
            </div>
          </div>
        </div>
      )}

      {/* results */}
      {results && (
        <div className="overlay-modal">
          <div className="modal-card results-card">
            <h2>{results.spectator ? '🏁 Race finished' : results.playerPosition === 1 ? '🏆 Victory!' : `Finished P${results.playerPosition}`}</h2>
            <div className="results-sub">
              {results.spectator ? 'You watched this one from the gantry.' : <>Best lap {fmtTime(results.playerBestLap)} · You earned <b>◆ {creditsEarned}</b> credits</>}
            </div>
            <table className="results-table">
              <thead><tr><th>#</th><th>Driver</th><th>Time</th><th>Best lap</th><th>Hits</th><th>Deslots</th><th>Pen.</th></tr></thead>
              <tbody>
                {results.rows.map((r) => (
                  <tr key={r.position} className={r.isPlayer ? 'me' : ''}>
                    <td>{r.position}</td>
                    <td><span className="standing-dot" style={{ background: r.color }} /> {r.name}{r.isPlayer ? ' (you)' : ''}</td>
                    <td>{r.dnf ? 'DNF' : fmtTime(r.finishTime)}</td>
                    <td>{fmtTime(r.bestLap)}</td>
                    <td>{r.collisions}</td>
                    <td>{r.deslots}</td>
                    <td>{r.penalty > 0 ? `+${r.penalty}s` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rematchError && <div className="inline-alert">⚠ {rematchError}</div>}
            <div className="modal-actions">
              {props.mode !== 'online' && props.mode !== 'gp' && <button className="btn btn-primary" onClick={restart}>Race again</button>}
              {props.mode === 'online' && isHost && <button className="btn btn-primary" onClick={rematch}>Rematch</button>}
              {props.mode === 'custom' && <button className="btn" onClick={props.onEditTrack}>Back to editor</button>}
              <button className="btn" onClick={props.mode === 'online' && props.onBackToLobby ? props.onBackToLobby : props.onExit}>{props.mode === 'online' ? 'Back to lobby' : props.mode === 'gp' ? 'Championship' : 'Main menu'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
