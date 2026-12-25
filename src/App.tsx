import { useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { TrackDefinition, officialTracks } from '../shared/trackModel.js';
import { statsForLevels, statsForLoadout, CarStats } from '../shared/sim.js';
import { GP_ROUNDS, createChampionship, applyRoundResult, isChampionshipComplete } from '../shared/championship.js';
import { loadSave, persistSave, adoptPersistResult, SaveData } from './store/save.js';
import { BODIES, bodyById } from './game/bodies.js';
import { RacerSetup, RaceMode, Weather, RaceResults } from './game/types.js';
import { audio } from './game/audio.js';
import { cleanRacingBonus } from './game/rewards.js';
import Garage from './screens/Garage.js';
import Editor, { decodeShare } from './screens/Editor.js';
import TrackHub from './screens/TrackHub.js';
import Lobby, { OnlineSession } from './screens/Lobby.js';
import GrandPrix from './screens/GrandPrix.js';
import RaceScreen, { OnlineRaceStart } from './screens/RaceScreen.js';
import ScreenBoundary from './screens/ScreenBoundary.js';

interface RaceSetup {
  track: TrackDefinition;
  mode: RaceMode;
  laps: number;
  weather: Weather;
  pitRule: boolean;
  racers: RacerSetup[];
  playerIndex: number;
  socket: Socket | null;
  serverCarIds: string[] | null;
  spectator?: boolean;
  code?: string;
  championshipRound?: number; // GP championship round this race counts for (exact-once guard)
}

type Screen =
  | { name: 'menu' }
  | { name: 'garage' }
  | { name: 'hub' }
  | { name: 'editor'; track: TrackDefinition | null }
  | { name: 'lobby'; socket?: Socket | null; code?: string }
  | { name: 'grandprix' }
  | { name: 'race'; setup: RaceSetup };

const AI_NAMES = ['Vex Marlowe', 'Marla Koda', 'Dex Armitage', 'Iris Bellamy', 'Nova Reyes', 'Tomas Lindqvist'];
const AI_COLORS = ['#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#20c2b2', '#ff7a1a'];
const POSITION_REWARDS = [300, 180, 120, 80, 50, 30];

export default function App() {
  const [save, setSave] = useState<SaveData>(() => loadSave());
  // Share links (#track=...) open straight in the editor (README promise);
  // the Editor consumes and clears the hash on mount.
  const [screen, setScreen] = useState<Screen>(() => {
    try {
      const m = window.location.hash.match(/#track=([A-Za-z0-9_-]+)/);
      if (m) { const shared = decodeShare(m[1]); if (shared) return { name: 'editor', track: shared }; }
    } catch { /* fall through to menu */ }
    return { name: 'menu' };
  });
  // Bumped on every race entry so a post-rematch revival (race → race on the
  // SAME screen) remounts RaceScreen/GameCanvas with the new track/cars instead
  // of reusing the finished race's renderer (Phase 6).
  const [raceSeq, setRaceSeq] = useState(0);

  // menu selections
  const [menuTrackId, setMenuTrackId] = useState(officialTracks()[0].id);
  const [menuLaps, setMenuLaps] = useState(3);
  const [menuRacers, setMenuRacers] = useState(6);

  const allPlayable = useMemo(() => [...officialTracks(), ...save.customTracks], [save.customTracks]);

  // Latest-save mirror so back-to-back updates in one frame (ghost-lap vs
  // race-end handlers) derive from the newest value, never a stale render
  // closure — and so persistSave's result is known synchronously for the
  // failure toast (a setState updater would not be).
  const saveRef = useRef(save);
  saveRef.current = save;
  const [saveToast, setSaveToast] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!saveToast) return;
    const t = setTimeout(() => setSaveToast(null), 6000);
    return () => clearTimeout(t);
  }, [saveToast]);

  const persistWithToast = (next: SaveData) => {
    const res = persistSave(next);
    // Phase 3: adopt EXACTLY what reached storage. Quota pruning must never
    // leave the UI showing ghosts/tracks the persisted save no longer has;
    // any pruning is toasted (custom-track loss distinctly — not regenerable).
    const adopted = adoptPersistResult(next, res);
    saveRef.current = adopted.save;
    setSave(adopted.save);
    // Fresh object per show: a repeat failure re-runs the effect above, so
    // the toast timer resets instead of expiring mid-repeat.
    setSaveToast(adopted.toast ? { text: adopted.toast } : null);
  };

  const updateSave = (next: SaveData) => persistWithToast(next);

  // Functional save updates: derive from the LATEST save (saveRef above),
  // never a stale render closure.
  const applySave = (fn: (prev: SaveData) => SaveData) => {
    const next = fn(saveRef.current);
    if (next !== saveRef.current) persistWithToast(next);
  };
  // Best laps as they were when the current race started — the "new record"
  // bonus must compare against the pre-race record, not a ghost lap the
  // race itself may already have written.
  const raceBaselineBestLaps = useRef<SaveData['bestLaps']>({});

  const playerStats = (s: SaveData): CarStats => {
    const u = s.upgrades;
    return statsForLoadout([u.top, u.acc, u.grip, u.lane], s.selectedBody);
  };

  const makeRacers = (count: number, s: SaveData): { racers: RacerSetup[]; playerIndex: number } => {
    const player: RacerSetup = {
      name: s.name || 'Rookie', color: s.color, stats: playerStats(s), isAI: false, body: s.selectedBody,
    };
    const ai: RacerSetup[] = [];
    for (let i = 0; i < count - 1; i++) {
      const lvl = () => Math.floor(Math.random() * 4); // 0–3: near player equipment, upgrades pull ahead
      ai.push({
        name: AI_NAMES[i % AI_NAMES.length], color: AI_COLORS[i % AI_COLORS.length],
        stats: statsForLevels(lvl(), lvl(), lvl(), lvl()), isAI: true,
        body: BODIES[Math.floor(Math.random() * BODIES.length)].id,
      });
    }
    const playerIndex = Math.floor(Math.random() * count);
    const racers = [...ai];
    racers.splice(playerIndex, 0, player);
    return { racers, playerIndex };
  };

  // Local play tracking + small discovery bonus (LOCAL ONLY — credits live
  // in localStorage; there is no server account to pay creators into. The
  // copy in Editor/TrackHub/README says so.) Guards against the obvious
  // farm: no bonus for your own local tracks, and only on the first few
  // plays of each community/server track id.
  const recordTrackPlay = (track: TrackDefinition) => {
    if (!(track.id.startsWith('custom-') || track.id.startsWith('community-') || track.id.startsWith('pub-'))) return;
    applySave((prev) => {
      const prevPlays = prev.communityPlays[track.id] ?? 0;
      const isOwnLocal = prev.customTracks.some((t) => t.id === track.id);
      const bonus = !isOwnLocal && track.author && track.author !== prev.name && prevPlays < 3 ? 5 : 0;
      return {
        ...prev,
        communityPlays: { ...prev.communityPlays, [track.id]: prevPlays + 1 },
        credits: prev.credits + bonus,
      };
    });
  };

  const startLocalRace = (track: TrackDefinition, mode: RaceMode, laps: number, weather: Weather, pitRule: boolean, racerCount: number) => {
    audio.ensure();
    raceBaselineBestLaps.current = { ...save.bestLaps };
    recordTrackPlay(track);
    const { racers, playerIndex } = mode === 'timetrial'
      ? { racers: [{ name: save.name || 'Rookie', color: save.color, stats: playerStats(save), isAI: false, body: save.selectedBody }], playerIndex: 0 }
      : makeRacers(Math.max(2, Math.min(6, racerCount)), save);
    setScreen({
      name: 'race',
      setup: { track, mode, laps, weather, pitRule, racers, playerIndex, socket: null, serverCarIds: null },
    });
  };

  // ── Grand Prix championship ──
  const startChampionship = () => {
    applySave((prev) => ({
      ...prev,
      championship: createChampionship(
        { name: prev.name, color: prev.color, body: prev.selectedBody, levels: [prev.upgrades.top, prev.upgrades.acc, prev.upgrades.grip, prev.upgrades.lane] },
        Math.floor(Math.random() * 2147483647),
      ),
    }));
  };

  const abandonChampionship = () => {
    applySave((prev) => (prev.championship ? { ...prev, championship: null } : prev));
  };

  const startChampionshipRound = (roundIndex: number) => {
    const champ = save.championship;
    if (!champ || roundIndex !== champ.roundIndex) return;
    const round = GP_ROUNDS[roundIndex];
    const track = officialTracks().find((t) => t.id === round.trackId);
    if (!round || !track) return;
    audio.ensure();
    raceBaselineBestLaps.current = { ...save.bestLaps };
    // Fixed roster every round: the player drives their current save loadout,
    // AI entrants drive exactly the cars frozen at championship creation.
    const racers: RacerSetup[] = champ.roster.map((e) => (e.id === 'player'
      ? { name: save.name || 'Rookie', color: save.color, stats: playerStats(save), isAI: false, body: save.selectedBody, entrantId: e.id }
      : { name: e.name, color: e.color, stats: statsForLoadout(e.levels, e.body), isAI: true, body: e.body, entrantId: e.id }));
    setScreen({
      name: 'race',
      setup: {
        track, mode: 'gp', laps: round.laps, weather: round.weather, pitRule: true,
        racers, playerIndex: champ.roster.findIndex((e) => e.id === 'player'),
        socket: null, serverCarIds: null, championshipRound: roundIndex,
      },
    });
  };

  const handleRaceEnd = (results: RaceResults): number => {
    if (results.spectator) return 0;
    const trackId = screen.name === 'race' ? screen.setup.track.id : '';
    const prevBest = trackId ? raceBaselineBestLaps.current[trackId]?.lapTime : undefined;
    const isRecord = !!(results.playerBestLap && prevBest && results.playerBestLap < prevBest);
    if (results.mode === 'timetrial') {
      // Solo session ended early via "Finish session": only a genuine new
      // record pays (+100); no position/race-count farming.
      const rec = isRecord ? 100 : 0;
      if (rec > 0) applySave((prev) => ({ ...prev, credits: prev.credits + rec }));
      return rec;
    }
    if (results.mode === 'gp' && screen.name === 'race' && screen.setup.championshipRound !== undefined) {
      // Championship round (decision 5): the purse replaces per-race position
      // rewards; clean-racing / best-lap / record bonuses still pay per race.
      // The round applies exactly once — a restart re-fire finds roundIndex
      // already advanced and earns nothing.
      const roundIndex = screen.setup.championshipRound;
      const champNow = save.championship;
      if (!champNow || champNow.roundIndex !== roundIndex) return 0;
      let bonus = 0;
      bonus += cleanRacingBonus(results.rows);
      if (results.playerBestLap) bonus += 40;
      if (isRecord) bonus += 100;
      const mapped = results.rows.map((r) => {
        // Stable id carried from the roster setup wins; fall back to the
        // player flag / roster name for rows built without one (additive).
        const byId = r.entrantId && champNow.roster.some((e) => e.id === r.entrantId) ? r.entrantId : undefined;
        const entrantId = byId ?? (r.isPlayer ? 'player' : (champNow.roster.find((e) => e.id !== 'player' && e.name === r.name)?.id ?? ''));
        return { entrantId, position: r.position, finished: !!r.finished, dnf: !!r.dnf, bestLap: r.bestLap };
      });
      const won = results.playerPosition === 1 && results.rows.length > 1;
      if (mapped.some((m) => !m.entrantId)) {
        console.warn(`[gp] round ${roundIndex}: result rows did not map to championship entrants; awarding per-race bonus only`, results.rows.filter((_, i) => !mapped[i].entrantId).map((r) => r.name));
        applySave((prev) => ({ ...prev, credits: prev.credits + bonus, races: prev.races + 1, wins: prev.wins + (won ? 1 : 0) }));
        return bonus;
      }
      const preview = applyRoundResult(champNow, roundIndex, mapped);
      if (!preview.applied) {
        // Phase 3: a round that cannot apply must not silently discard the
        // per-race bonus — same treatment as the unmapped-rows path above.
        console.warn(`[gp] round ${roundIndex}: round result did not apply to championship state; awarding per-race bonus only`);
        applySave((prev) => ({ ...prev, credits: prev.credits + bonus, races: prev.races + 1, wins: prev.wins + (won ? 1 : 0) }));
        return bonus;
      }
      // Credit EXACTLY what the state update actually applies (Phase 3): the
      // inner re-check against the latest save can diverge from the preview
      // (championship abandoned/advanced in between). The returned — and
      // displayed — reward must never promise a purse that wasn't granted,
      // nor silently drop the bonus when the round fails to apply.
      let earned = bonus;
      applySave((prev) => {
        const res = prev.championship ? applyRoundResult(prev.championship, roundIndex, mapped) : null;
        if (!res?.applied) {
          console.warn(`[gp] round ${roundIndex}: latest championship state diverged from preview; awarding per-race bonus only`);
          return { ...prev, credits: prev.credits + bonus, races: prev.races + 1, wins: prev.wins + (won ? 1 : 0) };
        }
        earned = bonus + res.purseAwarded;
        return {
          ...prev, championship: res.state,
          credits: prev.credits + earned,
          races: prev.races + 1, wins: prev.wins + (won ? 1 : 0),
        };
      });
      return earned;
    }
    const base = POSITION_REWARDS[Math.min(5, results.playerPosition - 1)] ?? 30;
    let reward = base;
    // Clean Racing Bonus: finished (not DNF/spectator — spectator returned
    // above) with zero real collisions earns +5. Deslots don't affect it and
    // anti-grief phasing pass-throughs never count as collisions.
    reward += cleanRacingBonus(results.rows);
    if (results.playerBestLap) reward += 40;
    if (isRecord) reward += 100;
    reward = Math.max(10, reward);
    const won = results.playerPosition === 1 && results.rows.length > 1;
    applySave((prev) => ({ ...prev, credits: prev.credits + reward, races: prev.races + 1, wins: prev.wins + (won ? 1 : 0) }));
    return reward;
  };

  const handleGhostLap = (g: { trackId: string; lapTime: number; samples: Array<{ t: number; s: number; lateral: number }> }) => {
    applySave((prev) => {
      const prevBest = prev.bestLaps[g.trackId];
      if (prevBest && g.lapTime >= prevBest.lapTime) return prev;
      // Recency stamp: quota pruning drops least-recently-updated ghosts
      // first (Phase 3), not insertion order.
      return { ...prev, bestLaps: { ...prev.bestLaps, [g.trackId]: { ...g, updated: Date.now() } } };
    });
  };

  const exitRace = (socket: Socket | null, wasOnline: boolean) => {
    if (socket) socket.disconnect();
    setScreen(wasOnline ? { name: 'lobby' } : { name: 'menu' });
  };

  const toggleMute = () => {
    audio.setMuted(!save.muted);
    applySave((prev) => ({ ...prev, muted: !prev.muted }));
  };

  const publishTrack = (track: TrackDefinition) => {
    applySave((prev) => ({
      ...prev,
      customTracks: prev.customTracks.some((t) => t.id === track.id)
        ? prev.customTracks.map((t) => (t.id === track.id ? track : t))
        : [track, ...prev.customTracks],
    }));
  };

  const startOnline = (session: OnlineSession) => {
    raceBaselineBestLaps.current = { ...save.bestLaps };
    setRaceSeq((k) => k + 1);
    setScreen({
      name: 'race',
      setup: {
        track: session.track, mode: 'online', laps: session.laps, weather: session.weather,
        pitRule: session.pitRule,
        racers: session.racers, playerIndex: session.playerIndex,
        socket: session.socket, serverCarIds: session.serverCarIds, spectator: session.spectator, code: session.code,
      },
    });
  };

  // Phase 6: post-rematch new-race revival. RaceScreen (sitting on results)
  // hands us the race-start payload of a NEW race that began while we were
  // disconnected; rebuild the online session exactly like Lobby's race-start
  // handler and re-enter the race (startOnline bumps raceSeq → fresh mount).
  const reviveOnline = (payload: OnlineRaceStart) => {
    if (screen.name !== 'race' || !screen.setup.socket) return;
    const socket = screen.setup.socket;
    const u = save.upgrades;
    const base = statsForLevels(u.top, u.acc, u.grip, u.lane);
    const mods = bodyById(save.selectedBody).mods;
    const playerStats: CarStats = { ...base, topSpeed: base.topSpeed + mods.top, grip: base.grip + mods.grip, acceleration: base.acceleration + mods.acc };
    const spectator = payload.mySlot < 0;
    const racers: RacerSetup[] = payload.grid.map((g, i) => ({
      name: g.name, color: g.color, isAI: spectator ? true : g.isAI,
      stats: g.stats ?? (i === payload.mySlot ? playerStats : g.isAI ? statsForLevels(2, 2, 2, 2) : statsForLevels(4, 4, 4, 4)),
      body: g.body ?? (i === payload.mySlot ? save.selectedBody : 'studio-gt'),
    }));
    startOnline({
      socket, code: payload.code || screen.setup.code || '', track: payload.track, laps: payload.laps,
      weather: payload.weather, pitRule: payload.pitRule === true,
      racers, playerIndex: Math.max(0, payload.mySlot), serverCarIds: payload.carIds, spectator,
    });
  };

  const saveToastEl = saveToast ? (
    <div className="toast">{saveToast.text}</div>
  ) : null;

  // ── Screens ──
  if (screen.name === 'race') {
    const s = screen.setup;
    const exitCrashedRace = () => (s.championshipRound !== undefined ? setScreen({ name: 'grandprix' }) : exitRace(s.socket, s.mode === 'online'));
    return (
      <>
      <ScreenBoundary
        title="⚠ The race hit a problem"
        message="Something went wrong loading the race — a bad track or a graphics failure is the usual culprit. Your saved progress is untouched."
        onRecover={exitCrashedRace}
        recoverLabel={s.championshipRound !== undefined ? 'Back to championship' : s.mode === 'online' ? 'Back to lobby' : 'Back to menu'}
      >
      <RaceScreen
        key={raceSeq}
        track={s.track}
        mode={s.mode}
        laps={s.laps}
        weather={s.weather}
        pitRule={s.pitRule}
        racers={s.racers}
        playerIndex={s.playerIndex}
        ghost={s.mode === 'timetrial' ? (save.bestLaps[s.track.id] ?? null) : null}
        socket={s.socket}
        serverCarIds={s.serverCarIds}
        roomCode={s.code}
        spectator={s.spectator}
        muted={save.muted}
        onToggleMute={toggleMute}
        onExit={() => (s.championshipRound !== undefined ? setScreen({ name: 'grandprix' }) : exitRace(s.socket, s.mode === 'online'))}
        onBackToLobby={s.mode === 'online' ? () => setScreen({ name: 'lobby', socket: s.socket, code: s.code }) : undefined}
        onReviveOnline={s.mode === 'online' ? reviveOnline : undefined}
        onRaceEnd={handleRaceEnd}
        onGhostLap={handleGhostLap}
        onEditTrack={() => setScreen({ name: 'editor', track: s.track })}
      />
      </ScreenBoundary>
      {saveToastEl}
      </>
    );
  }

  if (screen.name === 'grandprix') {
    return (
      <div className="app-bg">
        <GrandPrix
          save={save}
          onExit={() => setScreen({ name: 'menu' })}
          onCreateChampionship={startChampionship}
          onAbandonChampionship={abandonChampionship}
          onStartRound={startChampionshipRound}
        />
        {saveToastEl}
      </div>
    );
  }

  if (screen.name === 'garage') {
    return (
      <div className="app-bg">
        <ScreenBoundary
          title="⚠ The garage hit a problem"
          message="Something went wrong loading the garage — a car preview failing to create its graphics context is the usual culprit. Your saved progress is untouched."
          onRecover={() => setScreen({ name: 'menu' })}
          recoverLabel="Back to menu"
        >
          <Garage save={save} onChange={updateSave} onExit={() => setScreen({ name: 'menu' })} />
        </ScreenBoundary>
        {saveToastEl}
      </div>
    );
  }
  if (screen.name === 'editor') {
    return (
      <div className="app-bg">
        <Editor
          initial={screen.track}
          playerName={save.name}
          ownerId={save.ownerId}
          adminToken={save.adminToken}
          onExit={() => setScreen({ name: 'hub' })}
          onPlay={(track) => startLocalRace(track, 'custom', 3, 'dry', false, 4)}
          onPublish={publishTrack}
        />
        {saveToastEl}
      </div>
    );
  }
  if (screen.name === 'hub') {
    return (
      <div className="app-bg">
        <TrackHub
          save={save}
          onChangeSave={updateSave}
          onExit={() => setScreen({ name: 'menu' })}
          onPlay={(track) => startLocalRace(track, 'custom', 3, 'dry', false, 6)}
          onEdit={(track) => setScreen({ name: 'editor', track })}
        />
        {saveToastEl}
      </div>
    );
  }
  if (screen.name === 'lobby') {
    return (
      <div className="app-bg">
        <Lobby
          save={save}
          existingSocket={screen.socket ?? null}
          initialCode={screen.code}
          onExit={() => setScreen({ name: 'menu' })}
          onStartOnline={startOnline}
          onStartOffline={(track, laps, weather) => startLocalRace(track, 'quick', laps, weather, false, 6)}
        />
        {saveToastEl}
      </div>
    );
  }

  // ── Main menu ──
  const menuTrack = allPlayable.find((t) => t.id === menuTrackId) ?? allPlayable[0];
  return (
    <div className="app-bg">
      <div className="screen menu-screen">
        <header className="menu-hero">
          <div className="menu-hero-text">
            <div className="logo-badge">🏎️ APEX SLOTS</div>
            <h1>Web Edition</h1>
            <p>Physics-driven slot car racing on a wooden table in a warm room. Pin the throttle, mind the grip, and don't deslot in the hairpin.</p>
            <div className="menu-pills">
              <span>🎚️ Analog throttle</span><span>⇄ Lane changers</span><span>💥 Deslot physics</span><span>🛠️ Track editor</span><span>🌐 6-player online</span>
            </div>
          </div>
          <div className="credits-chip big">◆ {save.credits}<small>credits · {save.races} races · {save.wins} wins</small></div>
        </header>

        <div className="menu-track-row panel">
          <label className="field-label grow">Circuit{menuTrack.difficulty ? ` · ${menuTrack.difficulty}` : ''}{menuTrack.blurb ? ` — ${menuTrack.blurb}` : ''}
            <select value={menuTrackId} onChange={(e) => setMenuTrackId(e.target.value)}>
              {allPlayable.map((t) => <option key={t.id} value={t.id}>{t.name}{t.difficulty ? ` · ${t.difficulty}` : ''} — {t.author}</option>)}
            </select>
          </label>
          <label className="field-label">Laps
            <select value={menuLaps} onChange={(e) => setMenuLaps(Number(e.target.value))}>
              {[2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="field-label">Racers
            <select value={menuRacers} onChange={(e) => setMenuRacers(Number(e.target.value))}>
              {[2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>

        <div className="menu-grid">
          <section className="panel mode-card mode-quick">
            <h2>🏁 Quick Race</h2>
            <p>3–5 lap sprint against AI on official or your own circuits. Earn credits for every finish.</p>
            <button className="btn btn-primary btn-block" onClick={() => startLocalRace(menuTrack, 'quick', menuLaps, 'dry', false, menuRacers)}>Start quick race</button>
          </section>

          <section className="panel mode-card mode-gp">
            <h2>🏆 Grand Prix</h2>
            <p>Seven-round championship over every official circuit: fixed rivals, points table, weather progression, pit rule (one slow pass per race) and a podium purse.</p>
            <button className="btn btn-primary btn-block" onClick={() => setScreen({ name: 'grandprix' })}>Open championship</button>
            {save.championship && (
              <p className="fine-print">{isChampionshipComplete(save.championship) ? 'Championship complete — view the champion.' : `In progress: round ${save.championship.roundIndex + 1} of 7 next.`}</p>
            )}
          </section>

          <section className="panel mode-card mode-tt">
            <h2>⏱️ Time Trial</h2>
            <p>Solo against the clock. Your best lap becomes a translucent ghost you chase next time out.</p>
            <button className="btn btn-primary btn-block" onClick={() => startLocalRace(menuTrack, 'timetrial', 99, 'dry', false, 1)}>Start time trial</button>
            <p className="fine-print">{save.bestLaps[menuTrackId] ? `Record on this track: chase it!` : 'No ghost recorded on this track yet.'}</p>
          </section>

          <section className="panel mode-card mode-online">
            <h2>🌐 Multiplayer</h2>
            <p>Private rooms with 6-digit codes, up to 6 drivers, authoritative server physics. Or practice vs AI offline.</p>
            <button className="btn btn-primary btn-block" onClick={() => setScreen({ name: 'lobby' })}>Go to lobby</button>
          </section>

          <section className="panel mode-card mode-editor">
            <h2>🛠️ Track Editor & Hub</h2>
            <p>Real catalog pieces — straights, Radius 1–4 curves, hairpins, banked bends, lane changers, ramps — validated before publishing, shareable by link or JSON.</p>
            <div className="row-gap">
              <button className="btn btn-primary grow" onClick={() => setScreen({ name: 'hub' })}>Track Hub</button>
              <button className="btn grow" onClick={() => setScreen({ name: 'editor', track: null })}>New track</button>
            </div>
          </section>

          <section className="panel mode-card mode-garage">
            <h2>📚 The Garage Rack</h2>
            <p>Display your collection on the shelf, tune top speed / acceleration / grip / lane-change, buy new bodies.</p>
            <button className="btn btn-primary btn-block" onClick={() => setScreen({ name: 'garage' })}>Open garage</button>
          </section>
        </div>

        <div className="panel controls-panel">
          <h3>Controls</h3>
          <div className="controls-grid">
            <span><b>W / ↑</b> hold throttle (analog trigger)</span>
            <span><b>S / ↓</b> brake</span>
            <span><b>Space / A / D</b> change lane (only on yellow chevron zones)</span>
            <span><b>R</b> reset after deslot (+3s)</span>
            <span><b>C</b> camera (cycle) · <b>V</b> chase camera · <b>Esc</b> pause · <b>M</b> mute</span>
            <span>📱 Touch GAS / BRAKE / LANE buttons on mobile</span>
          </div>
          <p className="fine-print">Online play needs the game server: run <code>npm run server</code> alongside <code>npm run dev</code>. Without it, the lobby offers offline AI racing.</p>
        </div>
      </div>
      {saveToastEl}
    </div>
  );
}
