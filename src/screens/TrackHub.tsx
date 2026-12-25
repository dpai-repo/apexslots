import { useEffect, useMemo, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { TrackDefinition, officialTracks, makeTrack, repeatPieces, piece, hairpinFallsPieces, chicaneForestPieces, tarndanyaPieces } from '../../shared/trackModel.js';
import { TrackSpline } from '../../shared/spline.js';
import { SaveData } from '../store/save.js';
import { SOCKET_URL } from '../socketUrl.js';

interface Props {
  save: SaveData;
  onExit: () => void;
  onPlay: (track: TrackDefinition) => void;
  onEdit: (track: TrackDefinition | null) => void;
  onChangeSave: (s: SaveData) => void;
}

type TrackStatus = 'pending' | 'approved' | 'rejected' | 'hidden';

interface ServerTrack {
  def: TrackDefinition; mine: boolean; plays: number; publishedAt: number;
  status?: TrackStatus; submittedAt?: number; updatedAt?: number; version?: number;
  ratingSum?: number; ratingCount?: number; reports?: number; isAdmin?: boolean;
}

function communityTracks(): TrackDefinition[] {
  // Neon Docks — wide Radius-4 sweepers all round, lane-change straight up top, pit at the back.
  const a = makeTrack('Neon Docks', 'vex.mp4', [
    piece('lane-straight'), piece('straight'), piece('straight'), piece('straight-half'),
    ...repeatPieces('curve-r4-22', 4),
    piece('straight'), piece('straight-half'), piece('straight-half'),
    ...repeatPieces('curve-r4-22', 4),
    piece('pit-straight'), ...repeatPieces('straight', 3), piece('straight-half'),
    ...repeatPieces('curve-r4-22', 4),
    piece('straight'), piece('straight-half'), piece('straight-half'),
    ...repeatPieces('curve-r4-22', 4),
  ], 'community-neon-docks');
  a.difficulty = 'Medium';
  a.blurb = 'Wide Radius-4 sweepers — flat out if you dare.';
  // Hairpin Falls — folded layout with a tight inner hairpin and bridge return.
  const b = makeTrack('Hairpin Falls', 'marla', hairpinFallsPieces(), 'community-hairpin-falls');
  b.difficulty = 'Medium';
  b.blurb = 'Banked sweeper, tight inner hairpin, assembled chicane and a bridge return.';
  // Chicane Forest — player-built, bridged crossover mid-lap.
  const c = makeTrack('Chicane Forest', 'd0gZpAw', chicaneForestPieces(), 'community-chicane-forest');
  c.difficulty = 'Technical';
  c.blurb = 'A forest of direction changes over a bridge — keep it smooth.';
  // Tarndanya GP — long player-built technical circuit.
  const d = makeTrack('Tarndanya GP', 'd0gZpAw', tarndanyaPieces(), 'community-tarndanya-gp');
  d.difficulty = 'Expert';
  d.blurb = '48-piece technical lap with double-inner hairpins at both ends.';
  return [a, b, c, d];
}

function MiniTrack({ track }: { track: TrackDefinition }) {
  const { path, len } = useMemo(() => {
    try {
      const spline = new TrackSpline(track);
      const pts = spline.samples.filter((_, i) => i % 8 === 0);
      const xs = pts.map((p) => p.x), zs = pts.map((p) => p.z);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
      const sx = (x: number) => 6 + ((x - minX) / Math.max(1, maxX - minX)) * 148;
      const sz = (z: number) => 6 + ((z - minZ) / Math.max(1, maxZ - minZ)) * 88;
      return { path: pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p.x).toFixed(1)},${sz(p.z).toFixed(1)}`).join(' ') + ' Z', len: spline.length };
    } catch { return { path: '', len: 0 }; }
  }, [track]);
  return (
    <svg viewBox="0 0 160 100" className="hub-mini">
      <path d={path} fill="none" stroke="#e8e4d8" strokeWidth="5" strokeLinejoin="round" opacity="0.9" />
      <path d={path} fill="none" stroke="#33353a" strokeWidth="3" strokeLinejoin="round" />
      <text x="80" y="96" textAnchor="middle" fontSize="9" className="hub-len">{len ? `${Math.round(len)}u` : ''}</text>
    </svg>
  );
}

export default function TrackHub(props: Props) {
  const [sort, setSort] = useState<'played' | 'rated' | 'new' | 'name'>('played');
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [serverTracks, setServerTracks] = useState<ServerTrack[]>([]);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    const socket = io(SOCKET_URL, { transports: ['websocket', 'polling'], auth: { ownerId: props.save.ownerId, adminToken: props.save.adminToken || undefined } });
    socketRef.current = socket;
    socket.on('published-tracks', (list: ServerTrack[]) => setServerTracks(Array.isArray(list) ? list : []));
    socket.on('publish-result', (r: { ok: boolean; status?: string; error?: string }) => {
      setToast(r.ok
        ? (r.status === 'pending' ? 'Submitted to the Track Hub — pending approval before other players can see it.' : 'Track published to the Hub for everyone.')
        : `Publish failed: ${r.error ?? 'unknown error'}`);
    });
    socket.on('rate-result', (r: { ok: boolean; stars?: number; error?: string }) => {
      setToast(r.ok ? `Rated ★${r.stars ?? ''} — thanks!` : `Rating failed: ${r.error ?? 'unknown error'}`);
    });
    socket.on('moderate-result', (r: { ok: boolean; status?: string; error?: string }) => {
      setToast(r.ok ? `Moderation applied — track is now ${r.status ?? 'updated'}.` : `Moderation failed: ${r.error ?? 'unknown error'}`);
    });
    socket.on('report-result', (r: { ok: boolean; error?: string }) => {
      setToast(r.ok ? 'Report submitted — thanks, an admin will take a look.' : `Report failed: ${r.error ?? 'unknown error'}`);
    });
    socket.on('error-msg', (m: string) => setToast(m));
    return () => { socket.disconnect(); socketRef.current = null; };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const serverIds = useMemo(() => new Set(serverTracks.map((e) => e.def.id)), [serverTracks]);

  const all = useMemo(() => {
    const officials = officialTracks().map((t) => ({ track: t, kind: 'Official' as const, server: null as ServerTrack | null }));
    const fromServer = serverTracks.map((e) => ({
      track: e.def,
      kind: (e.mine ? 'Yours' : 'Community') as 'Yours' | 'Community',
      server: e,
    }));
    const mineLocal = props.save.customTracks
      .filter((t) => !serverIds.has(t.id))
      .map((t) => ({ track: t, kind: 'Yours' as const, server: null as ServerTrack | null }));
    const comm = communityTracks()
      .filter((t) => !serverIds.has(t.id))
      .map((t) => ({ track: t, kind: 'Community' as const, server: null as ServerTrack | null }));
    return [...officials, ...fromServer, ...mineLocal, ...comm];
  }, [props.save.customTracks, serverTracks, serverIds, props.save.ownerId]);

  // Real server ratings (sum/count); unrated tracks average 0 and show "★ —".
  const ratingAvg = (e: ServerTrack | null) => (e?.ratingCount ? (e.ratingSum ?? 0) / e.ratingCount : 0);

  const filtered = all
    .filter(({ track }) => `${track.name} ${track.author}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => {
      const plays = (e: (typeof all)[number]) => e.server?.plays ?? props.save.communityPlays[e.track.id] ?? (e.track.id.startsWith('official') ? 1200 : e.track.id.startsWith('community') ? 300 : 0);
      switch (sort) {
        case 'rated': return ratingAvg(b.server) - ratingAvg(a.server);
        case 'new': return b.track.createdAt - a.track.createdAt;
        case 'name': return a.track.name.localeCompare(b.track.name);
        default: return plays(b) - plays(a);
      }
    });

  const download = (track: TrackDefinition) => {
    const blob = new Blob([JSON.stringify(track, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${track.name.toLowerCase().replace(/\s+/g, '-')}.apex-track.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); // immediate revoke can cancel the download in some browsers
  };

  return (
    <div className="screen">
      <header className="screen-head">
        <button className="btn" onClick={props.onExit}>← Menu</button>
        <div className="head-title">
          <h1>Track Hub</h1>
          <p>Official circuits, community creations and your published tracks.</p>
        </div>
        <button className="btn btn-primary" onClick={() => props.onEdit(null)}>+ Build a track</button>
      </header>

      <div className="hub-toolbar">
        <input className="hub-search" placeholder="Search tracks or authors…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="field-label inline">Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            <option value="played">Most played</option>
            <option value="rated">Highest rated</option>
            <option value="new">Newest</option>
            <option value="name">Name A–Z</option>
          </select>
        </label>
      </div>

      <div className="hub-grid">
        {filtered.map(({ track, kind, server }) => {
          const plays = server?.plays ?? props.save.communityPlays[track.id] ?? (track.id.startsWith('official') ? 1200 : track.id.startsWith('community') ? 300 : 0);
          const mine = kind === 'Yours';
          const status = server?.status ?? 'approved';
          const ratingLabel = server?.ratingCount ? `★ ${ratingAvg(server).toFixed(1)} (${server.ratingCount})` : '★ —';
          const publishTrack = () => socketRef.current?.emit('publish-track', { track });
          const rateTrack = (stars: number) => socketRef.current?.emit('rate-track', { id: track.id, stars });
          const moderateTrack = (action: string) => socketRef.current?.emit('moderate-track', { id: track.id, action });
          const reportTrack = () => socketRef.current?.emit('report-track', { id: track.id });
          const deleteTrack = () => {
            if (!window.confirm(`Delete “${track.name}” permanently?`)) return;
            if (server) socketRef.current?.emit('delete-track', { id: track.id });
            if (props.save.customTracks.some((t) => t.id === track.id)) {
              props.onChangeSave({ ...props.save, customTracks: props.save.customTracks.filter((t) => t.id !== track.id) });
            }
            setToast(`Deleted “${track.name}”.`);
          };
          return (
            <article key={track.id} className="hub-card panel">
              <div className="hub-card-head">
                <span className={`tag tag-${kind.toLowerCase()}`}>{kind}</span>
                {server && status !== 'approved' && <span className={`tag tag-${status}`}>{status}</span>}
                {track.difficulty && <span className="tag tag-difficulty">{track.difficulty}</span>}
                <span className="hub-plays">▶ {plays.toLocaleString()}</span>
              </div>
              <MiniTrack track={track} />
              <h3>{track.name}</h3>
              <p className="fine-print">by {track.author} · {track.pieces.length} pieces · {ratingLabel}{server?.version ? ` · v${server.version}` : ''}{server && (server.isAdmin || mine) && server.reports ? ` · ⚑ ${server.reports}` : ''}</p>
              {track.blurb && <p className="fine-print hub-blurb">{track.blurb}</p>}
              <div className="hub-actions">
                <button className="btn btn-primary" onClick={() => props.onPlay(track)}>Race</button>
                <button className="btn" onClick={() => props.onEdit(mine ? track : { ...structuredClone(track), id: `custom-${Date.now().toString(36)}`, name: `${track.name} (remix)` })}>{mine ? 'Edit' : 'Remix'}</button>
                <button className="btn" onClick={() => download(track)}>JSON</button>
                {mine && <button className="btn" onClick={publishTrack} title={server ? 'Re-publish: bumps the version and sends it back for approval' : 'Share this track with all players via the server (pending approval first)'}>{server ? 'Re-publish' : 'Publish'}</button>}
                {server && !mine && <button className="btn" onClick={reportTrack} title="Report this track to the admins">⚑ Report</button>}
                {mine && <button className="btn btn-danger" onClick={deleteTrack}>Delete</button>}
              </div>
              {server && (
                <div className="hub-stars">
                  <span className="fine-print">Rate:</span>
                  {[1, 2, 3, 4, 5].map((s) => (
                    <button key={s} className="btn btn-small" onClick={() => rateTrack(s)} title={`Rate ${s} star${s === 1 ? '' : 's'}`}>★{s}</button>
                  ))}
                </div>
              )}
              {server?.isAdmin && (
                <div className="hub-actions hub-admin">
                  {(status === 'pending' || status === 'rejected') && <button className="btn btn-primary" onClick={() => moderateTrack('approve')}>Approve</button>}
                  {status !== 'rejected' && <button className="btn btn-danger" onClick={() => moderateTrack('reject')}>Reject</button>}
                  {status === 'approved' && <button className="btn" onClick={() => moderateTrack('hide')}>Hide</button>}
                  {status === 'hidden' && <button className="btn btn-primary" onClick={() => moderateTrack('unhide')}>Unhide</button>}
                  <button className="btn btn-danger" onClick={() => { if (window.confirm(`Purge “${track.name}” permanently (any owner's track)?`)) moderateTrack('purge'); }} title="Admin: permanently remove this track, freeing registry space">Purge</button>
                </div>
              )}
            </article>
          );
        })}
        {filtered.length === 0 && <p className="empty-note">No tracks match “{query}”. Build the first one!</p>}
      </div>
      {toast && <div className="toast">{toast}</div>}
      <p className="fine-print center">Racing a community track earns you a ◆5 discovery bonus for its first few plays (credits are local to your profile).</p>
    </div>
  );
}
