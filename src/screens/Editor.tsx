import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { io } from 'socket.io-client';
import {
  TrackDefinition, SeqPiece, CATALOG, CatalogEntry, catalogByKey, isCurve,
  starterTrack, templateTracks, reverseTrack, findCrossings, MIN_LAP_LENGTH, CLOSURE_TOLERANCE,
  walkSequence, validateTrackShape, ControlPoint, TurnDir,
} from '../../shared/trackModel.js';
import { fullValidation } from '../../shared/spline.js';
import { SOCKET_URL } from '../socketUrl.js';

interface Props {
  initial: TrackDefinition | null;
  playerName: string;
  ownerId: string;
  adminToken?: string;
  onExit: () => void;
  onPlay: (track: TrackDefinition) => void;
  onPublish: (track: TrackDefinition) => void;
}

// ── Piece glyphs (shared by palette & sequence chips) ─────────────────────
interface GlyphGeom { d: string; hatches: Array<{ x1: number; y1: number; x2: number; y2: number }> }

export function glyphGeom(entry: CatalogEntry, dir: TurnDir): GlyphGeom {
  const y = 15;
  if (entry.kind === 'straight') {
    const frac = Math.max(0.35, Math.min(1, (entry.length ?? 16) / 16));
    const x1 = 22 - 19 * frac, x2 = 22 + 19 * frac;
    if (entry.bulge) {
      const s = dir === 'L' ? -1 : 1;
      return { d: `M${x1},${y} Q22,${y - 8 * s} ${x2},${y}`, hatches: [] };
    }
    if (entry.sway) {
      const s = dir === 'L' ? -1 : 1;
      return { d: `M${x1},${y} C ${x1 + 10},${y + 7 * s} ${x2 - 10},${y - 7 * s} ${x2},${y}`, hatches: [] };
    }
    return { d: `M${x1},${y} L${x2},${y}`, hatches: [] };
  }
  // Curve glyph: arc of the entry's angle, scaled & recentered to fill the 44×30 box.
  const rBase = entry.radius === 1 ? 8 : entry.radius === 2 ? 11 : entry.radius === 3 ? 13.5 : 15.5;
  const a = (entry.angle ?? 45) * Math.PI / 180;
  const sgn = dir === 'R' ? 1 : -1;
  const rot = (x: number, yy: number, ang: number): [number, number] => {
    const c = Math.cos(ang), s = Math.sin(ang);
    return [x * c - yy * s, x * s + yy * c];
  };
  // First pass at base radius to measure the arc's bounding box, then rescale.
  const measure = (r: number) => {
    const c: [number, number] = [0, r * sgn];
    const e0 = rot(-c[0], -c[1], sgn * a);
    const end: [number, number] = [c[0] + e0[0], c[1] + e0[1]];
    const m0 = rot(-c[0], -c[1], sgn * a / 2);
    const mid: [number, number] = [c[0] + m0[0], c[1] + m0[1]];
    return { c, end, mid };
  };
  const m1 = measure(rBase);
  const bw = Math.max(...[0, m1.end[0], m1.mid[0]]) - Math.min(...[0, m1.end[0], m1.mid[0]]);
  const bh = Math.max(...[0, m1.end[1], m1.mid[1]]) - Math.min(...[0, m1.end[1], m1.mid[1]]);
  const scale = Math.min(32 / Math.max(1e-6, bw), 20 / Math.max(1e-6, bh));
  const r = rBase * scale;
  const { c, end, mid } = measure(r);
  const xs = [0, end[0], mid[0]], ys = [0, end[1], mid[1]];
  const shiftX = 22 - (Math.min(...xs) + Math.max(...xs)) / 2;
  const shiftY = 15 - (Math.min(...ys) + Math.max(...ys)) / 2;
  const large = a > Math.PI ? 1 : 0;
  let d: string;
  if (entry.swayAmp) {
    // Curved chicane: sample the arc with a radial wiggle.
    const pts: string[] = [];
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      const v = rot(-c[0], -c[1], sgn * a * t);
      const vl = Math.hypot(v[0], v[1]) || 1;
      const rr = r + Math.sin(t * Math.PI * 2) * entry.swayAmp * 2.2;
      const px = c[0] + (v[0] / vl) * rr + shiftX;
      const py = c[1] + (v[1] / vl) * rr + shiftY;
      pts.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`);
    }
    d = pts.join(' ');
  } else {
    d = `M${shiftX.toFixed(1)},${shiftY.toFixed(1)} A${r},${r} 0 ${large} ${sgn > 0 ? 1 : 0} ${(end[0] + shiftX).toFixed(1)},${(end[1] + shiftY).toFixed(1)}`;
  }
  const hatches = entry.zone === 'banked' ? [0.25, 0.5, 0.75].map((t) => {
    const v = rot(-c[0], -c[1], sgn * a * t);
    const vl = Math.hypot(v[0], v[1]) || 1;
    const ox = c[0] + (v[0] / vl) * (r + 5), oy = c[1] + (v[1] / vl) * (r + 5);
    return {
      x1: ox + shiftX, y1: oy + shiftY,
      x2: ox + shiftX - (v[0] / vl) * 3.2, y2: oy + shiftY - (v[1] / vl) * 3.2,
    };
  }) : [];
  return { d, hatches };
}

function PieceGlyph({ entry, dir = 'R', ghost = false }: { entry: CatalogEntry; dir?: TurnDir; ghost?: boolean }) {
  const { d, hatches } = glyphGeom(entry, dir);
  const stroke = entry.zone === 'pit' ? '#274d68' : entry.zone === 'lane' ? '#5a4a16' : entry.zone === 'banked' ? '#2c4a34' : '#3d4046';
  const hatchEls = hatches.map((h, i) => (
    <line key={i} x1={h.x1} y1={h.y1} x2={h.x2} y2={h.y2} stroke="#6fce62" strokeWidth="1.6" />
  ));
  return (
    <g opacity={ghost ? 0.55 : 1}>
      <path d={d} fill="none" stroke={stroke} strokeWidth="6.5" strokeLinecap="round" />
      <path d={d} fill="none" stroke="#e8e4d8" strokeWidth="1.1" strokeDasharray="3 2.4" opacity="0.85" />
      {hatchEls}
      {entry.zone === 'lane' && (
        <path d="M19,11 L24,15 L19,19" fill="none" stroke="#f2b705" strokeWidth="2.2" strokeLinejoin="round" />
      )}
      {entry.zone === 'pit' && (
        <text x="22" y="19" textAnchor="middle" fontSize="11" fontWeight="bold" fill="#7cc4ff">P</text>
      )}
      {entry.zone === 'bridge' && (
        <g stroke="#ff9a3d" strokeWidth="1.8">
          <line x1="15" y1="8" x2="15" y2="22" />
          <line x1="22" y1="8" x2="22" y2="22" />
          <line x1="29" y1="8" x2="29" y2="22" />
        </g>
      )}
      {entry.key === 'starting-straight' && (
        <g>
          <rect x="19" y="11.5" width="3.4" height="3.4" fill="#f2efe6" />
          <rect x="22.4" y="11.5" width="3.4" height="3.4" fill="#141416" />
          <rect x="19" y="14.9" width="3.4" height="3.4" fill="#141416" />
          <rect x="22.4" y="14.9" width="3.4" height="3.4" fill="#f2efe6" />
        </g>
      )}
      {entry.elevation === 1 && <path d="M34,19 L34,10 M30,14 L34,9 L38,14" fill="none" stroke="#9fe08a" strokeWidth="2" />}
      {entry.elevation === -1 && <path d="M34,11 L34,20 M30,16 L34,21 L38,16" fill="none" stroke="#ff9a8a" strokeWidth="2" />}
    </g>
  );
}

// ── Share-link codec ───────────────────────────────────────────────────────
// UTF-8 bytes (TextEncoder) -> chunked binary string -> base64url without
// padding. This is byte-identical to the legacy escape/unescape codec (same
// UTF-8 bytes, same base64url alphabet/padding stripping), so old links
// decode unchanged and links minted here still decode in older builds.
export function encodeShare(def: TrackDefinition): string {
  const bytes = new TextEncoder().encode(JSON.stringify(def));
  let bin = '';
  const CHUNK = 8192; // chunked: String.fromCharCode spread over a whole track could overflow the arg stack
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeShare(code: string): TrackDefinition | null {
  try {
    const b64 = code.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4); // old links are unpadded; atob wants full quads
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return validateTrackShape(parsed);
  } catch { return null; }
}

let pieceCounter = 0;
const newPiece = (kind: string, dir: TurnDir = 'R'): SeqPiece => ({ id: `e${++pieceCounter}-${Date.now().toString(36)}`, kind, dir });

function ptsPath(pts: ControlPoint[]): string {
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.z.toFixed(1)}`).join(' ');
}
function offsetPath(pts: ControlPoint[], off: number): string {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b.x - a.x, dz = b.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    dx /= l; dz /= l;
    return `${i === 0 ? 'M' : 'L'}${(p.x - dz * off).toFixed(1)},${(p.z + dx * off).toFixed(1)}`;
  }).join(' ');
}

const DRAFT_KEY = 'apexslots-editor-draft';

function EditorInner(props: Props) {
  const restoredDraftRef = useRef(false);
  const [def, setDef] = useState<TrackDefinition>(() => {
    const m = window.location.hash.match(/#track=([A-Za-z0-9_-]+)/);
    if (m) {
      const decoded = decodeShare(m[1]);
      if (decoded) return decoded;
    }
    if (props.initial) {
      const valid = validateTrackShape(props.initial);
      if (valid) return valid;
    }
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) {
        const draft = validateTrackShape(JSON.parse(raw) as unknown);
        if (draft) {
          restoredDraftRef.current = true;
          return draft;
        }
      }
    } catch { /* corrupted draft ignored */ }
    return starterTrack();
  });
  // Consume the share hash once, so it can't override later editor visits.
  useEffect(() => {
    if (window.location.hash.includes('#track=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);
  const defRef = useRef(def);
  defRef.current = def;
  const [selectedIdx, setSelectedIdx] = useState(def.pieces.length - 1);
  const [hoverKind, setHoverKind] = useState<string | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState('');
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [past, setPast] = useState<TrackDefinition[]>([]);
  const [future, setFuture] = useState<TrackDefinition[]>([]);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [finishing, setFinishing] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const walk = useMemo(() => {
    try { return walkSequence(def); } catch { return walkSequence({ ...def, pieces: [] }); }
  }, [def]);
  const crossings = useMemo(() => findCrossings(walk.points), [walk]);
  const validation = useMemo(() => {
    try { return fullValidation(def); }
    catch (e) { return { ok: false, issues: [String(e)], warnings: [] as string[], lapLength: 0, curveCount: 0, laneChangerCount: 0, tightestRadius: 0, minCornerSpeed: 0, closureError: 0, headingErrorDeg: 0, selfIntersects: false, bridgedCrossings: 0, clashCrossings: 0, pieceCount: def.pieces.length, elasticFlexDeg: 0 }; }
  }, [def]);

  // Ghost walk with the hovered catalog piece inserted at the insertion point.
  const insertAt = selectedIdx >= 0 ? Math.min(selectedIdx + 1, def.pieces.length) : 0;
  const ghost = useMemo(() => {
    if (!hoverKind) return null;
    try {
      const pieces = [...def.pieces];
      pieces.splice(insertAt, 0, newPiece(hoverKind));
      const gw = walkSequence({ ...def, pieces });
      const span = gw.spans[insertAt];
      if (!span) return null;
      return { pts: gw.points.slice(span.startIndex, span.endIndex + 1), index: insertAt };
    } catch { return null; }
  }, [def, hoverKind, insertAt]);

  const bounds = useMemo(() => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const eat = (pts: ControlPoint[]) => { for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); } };
    eat(walk.points);
    if (ghost) eat(ghost.pts);
    if (!isFinite(minX)) { minX = -30; maxX = 30; minZ = -30; maxZ = 30; }
    const pad = 16;
    return { x: minX - pad, y: minZ - pad, w: (maxX - minX) + pad * 2, h: (maxZ - minZ) + pad * 2 };
  }, [walk, ghost]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3800);
    return () => clearTimeout(t);
  }, [toast]);

  // Autosave the working draft so a reload doesn't lose a half-built circuit.
  // Debounced (not per-keystroke), but flushed synchronously on pagehide and
  // on unmount so a draft edited within the debounce window still survives
  // tab-close / leaving the editor.
  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(def)); } catch { /* storage unavailable */ }
    }, 300);
    return () => clearTimeout(t);
  }, [def]);

  useEffect(() => {
    const flush = () => {
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(defRef.current)); } catch { /* storage unavailable */ }
    };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, []);

  useEffect(() => {
    if (restoredDraftRef.current) setToast('Restored your last editor draft.');
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyY') { e.preventDefault(); redo(); return; }
      if (e.code === 'KeyF') flipSelected();
      if (e.code === 'Delete' || e.code === 'Backspace') deleteSelected();
      if (e.code === 'ArrowRight') setSelectedIdx((i) => Math.min(def.pieces.length - 1, i + 1));
      if (e.code === 'ArrowLeft') setSelectedIdx((i) => Math.max(0, i - 1));
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def, selectedIdx, past, future]);

  // ── Undo/redo history (whole-definition snapshots: pieces + metadata) ──
  const pushHistory = () => {
    setPast((p) => [...p.slice(-119), structuredClone(def)]);
    setFuture([]);
  };
  const undo = () => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setFuture((f) => [structuredClone(def), ...f]);
    setPast(past.slice(0, -1));
    setDef(structuredClone(prev));
    setSelectedIdx((i) => Math.max(0, Math.min(i, prev.pieces.length - 1)));
  };
  const redo = () => {
    if (future.length === 0) return;
    const next = future[0];
    setPast((p) => [...p, structuredClone(def)]);
    setFuture(future.slice(1));
    setDef(structuredClone(next));
    setSelectedIdx((i) => Math.max(0, Math.min(i, next.pieces.length - 1)));
  };

  const mutate = (pieces: SeqPiece[], select?: number) => {
    pushHistory();
    setDef((d) => ({ ...d, pieces }));
    if (select !== undefined) setSelectedIdx(select);
  };

  const applyTemplate = (t: TrackDefinition) => {
    pushHistory();
    setDef((d) => ({ ...structuredClone(t), id: d.id, author: props.playerName }));
    setSelectedIdx(t.pieces.length - 1);
    setToast(`Loaded “${t.name}” template — make it yours.`);
  };

  const clearCanvas = () => {
    if (!window.confirm('Remove every piece and start a fresh circuit?')) return;
    pushHistory();
    setDef((d) => ({
      ...d, pieces: [], name: '', id: `custom-${Date.now().toString(36)}`,
      author: props.playerName, difficulty: undefined, blurb: '', startHeadingDeg: 0,
    }));
    setSelectedIdx(-1);
    setToast('Fresh canvas — add pieces from the catalog to begin.');
  };

  const finishCircuit = async () => {
    if (finishing || def.pieces.length < 2) return;
    setFinishing(true);
    setToast('Searching for a clean way back to the start line…');
    const snapshot = defRef.current;
    const baseIds = snapshot.pieces.map((p) => p.id).join('|');
    try {
      // Search in a worker: the planner can take seconds on hard layouts
      // and must not freeze the editor tab.
      const plan = await new Promise<SeqPiece[] | null>((resolve, reject) => {
        const worker = new Worker(new URL('../game/finishWorker.ts', import.meta.url), { type: 'module' });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('search timed out')); }, 30_000);
        worker.onmessage = (ev) => { clearTimeout(timer); worker.terminate(); resolve((ev.data as { plan: SeqPiece[] | null }).plan); };
        worker.onerror = (err) => { clearTimeout(timer); worker.terminate(); reject(err instanceof ErrorEvent ? err.error : new Error('worker error')); };
        worker.postMessage({ def: snapshot });
      });
      // The UI stayed live during the search: if the pieces changed under
      // us, discard the stale plan instead of overwriting the edit.
      const live = defRef.current;
      if (live.pieces.map((p) => p.id).join('|') !== baseIds) {
        setToast('Track changed while searching — Finish Circuit discarded. Try again.');
        return;
      }
      if (!plan) {
        setToast(`No clean closure found (gap ${validation.closureError.toFixed(1)}u). Add a few pieces by hand and try again.`);
        return;
      }
      if (plan.length === 0) { setToast('Already closed ✓'); return; }
      mutate([...live.pieces, ...plan], live.pieces.length);
      setToast(`Finish circuit added ${plan.length} piece${plan.length === 1 ? '' : 's'} — loop closed ✓`);
    } catch {
      setToast('Finish Circuit search failed — add pieces by hand instead.');
    } finally {
      setFinishing(false);
    }
  };

  const insertPiece = (kind: string) => {
    const pieces = [...def.pieces];
    pieces.splice(insertAt, 0, newPiece(kind));
    mutate(pieces, insertAt);
  };

  const selected = selectedIdx >= 0 && selectedIdx < def.pieces.length ? def.pieces[selectedIdx] : null;

  function flipSelected() {
    if (!selected || !isCurve(selected)) return;
    mutate(def.pieces.map((p, i) => (i === selectedIdx ? { ...p, dir: (p.dir === 'L' ? 'R' : 'L') as TurnDir } : p)));
  }
  function deleteSelected() {
    if (!selected) return;
    const pieces = def.pieces.filter((_, i) => i !== selectedIdx);
    mutate(pieces, Math.max(0, Math.min(selectedIdx, pieces.length - 1)));
  }
  function duplicateSelected() {
    if (!selected) return;
    const pieces = [...def.pieces];
    pieces.splice(selectedIdx + 1, 0, { ...selected, id: newPiece(selected.kind).id });
    mutate(pieces, selectedIdx + 1);
  }
  function moveSelected(delta: number) {
    const to = selectedIdx + delta;
    if (!selected || to < 0 || to >= def.pieces.length) return;
    const pieces = [...def.pieces];
    const [p] = pieces.splice(selectedIdx, 1);
    pieces.splice(to, 0, p);
    mutate(pieces, to);
  }

  const svgPoint = (e: React.MouseEvent) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const pt = new DOMPoint(e.clientX, e.clientY);
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const p = pt.matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  };

  const nearestSpan = (e: React.MouseEvent): number | null => {
    const p = svgPoint(e);
    if (!p || walk.points.length === 0) return null;
    let best = -1, bestD = Infinity;
    walk.points.forEach((pt, i) => {
      const d = (pt.x - p.x) ** 2 + (pt.z - p.y) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    });
    const span = walk.spans.findIndex((s) => best >= s.startIndex && best <= s.endIndex);
    return span >= 0 ? span : null;
  };

  const currentDef = (): TrackDefinition => ({
    ...def,
    name: (def.name ?? '').trim() || 'Untitled Circuit',
    author: (def.author ?? '').trim() || props.playerName,
  });
  const ensureCustomId = (): TrackDefinition => {
    const d = currentDef();
    if (/^(official|community|template|pub)-/.test(d.id)) d.id = `custom-${Date.now().toString(36)}`;
    return d;
  };
  const updateMeta = (patch: Partial<TrackDefinition>) => setDef((d) => ({ ...d, ...patch }));
  const updateMetaUndoable = (patch: Partial<TrackDefinition>) => { pushHistory(); updateMeta(patch); };

  const publish = () => {
    if (!validation.ok) { setToast('Fix the validation issues before publishing.'); return; }
    const d = ensureCustomId();
    // Normalising id/name/author on publish is undoable — but only push a
    // history entry when one of those fields actually changed.
    if (d.id !== def.id || d.name !== def.name || d.author !== def.author) pushHistory();
    setDef(d);
    props.onPublish(d); // always saved to the local garage/Track Hub
    // Also publish to the community hub via the game server (the button's
    // actual promise). Ownership is the handshake identity token.
    setToast('Publishing to the Track Hub…');
    const socket = io(SOCKET_URL, { transports: ['websocket', 'polling'], timeout: 6000, auth: { ownerId: props.ownerId, adminToken: props.adminToken || undefined } });
    let settled = false;
    const done = (msg: string) => { if (settled) return; settled = true; setToast(msg); socket.disconnect(); };
    socket.on('connect', () => socket.emit('publish-track', { track: d }));
    socket.once('publish-result', (r: { ok: boolean; id?: string; status?: string; error?: string }) =>
      done(r.ok
        ? (r.status === 'pending'
          ? `“${d.name}” saved to your garage & submitted to the community Track Hub — pending approval before other players can see it.`
          : `“${d.name}” published to your garage & the community Track Hub.`)
        : `Saved locally. Server publish failed: ${r.error ?? 'unknown error'}`));
    socket.once('connect_error', () => done('Saved locally — game server unreachable, so not published to the community hub. (Run `npm run server`.)'));
    setTimeout(() => done('Saved locally — server publish timed out.'), 8000);
  };

  const exportJson = () => {
    const d = ensureCustomId();
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${d.name.toLowerCase().replace(/\s+/g, '-')}.apex-track.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); // immediate revoke can cancel the download in some browsers
  };

  const doImport = (text: string) => {
    try {
      const parsed: unknown = JSON.parse(text);
      const valid = validateTrackShape(parsed);
      if (!valid) {
        // Only a JSON *object* without version 2 reads as legacy format;
        // non-objects (strings, numbers, arrays, null) are just malformed.
        const isObj = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
        const v = isObj ? (parsed as { version?: unknown }).version : undefined;
        throw new Error(isObj && v !== 2 ? 'old' : 'bad');
      }
      valid.id = `custom-${Date.now().toString(36)}`;
      pushHistory();
      setDef({ ...valid, name: valid.name || 'Imported Circuit' });
      setSelectedIdx(Math.max(0, valid.pieces.length - 1));
      setToast('Track imported.');
      setShowImport(false);
    } catch (e) {
      setToast(e instanceof Error && e.message === 'old'
        ? 'That file is a legacy grid-format track (no longer supported). Build with catalog pieces instead.'
        : 'Import failed — that track JSON is malformed (bad pieces or fields).');
    }
  };

  const shareLink = async () => {
    const d = ensureCustomId();
    const url = `${window.location.origin}${window.location.pathname}#track=${encodeShare(d)}`;
    try { await navigator.clipboard.writeText(url); setToast('Share link copied — anyone opening it loads this track in the editor.'); }
    catch { setToast(url); }
  };

  const fullPts = walk.points;
  // Joint-smoothing projection: the tail section the walk bends onto the
  // start line is drawn as a ghost outline (it only exists once the lap is
  // at least minimum length — below that the chain is shown exactly as placed).
  const blendFrom = walk.jointBlendFrom;
  const solidPts = blendFrom >= 0 ? fullPts.slice(0, blendFrom + 1) : fullPts;
  const ghostPts = blendFrom >= 0 ? [...fullPts.slice(blendFrom), fullPts[0]] : [];
  const gapBad = validation.closureError > CLOSURE_TOLERANCE || Math.abs(validation.headingErrorDeg) > 1.5;

  return (
    <div className="screen editor-screen">
      <header className="screen-head">
        <button className="btn" onClick={props.onExit}>← Track Hub</button>
        <div className="head-title">
          <h1>Track Editor</h1>
          <p>Catalog pieces snap end-to-end like a real set. Hover a piece to preview it, click to place it after the selected piece.</p>
        </div>
        <div className="head-actions">
          <button className="btn" disabled={past.length === 0} onClick={undo} title="Undo (Ctrl/⌘+Z)">↶ Undo</button>
          <button className="btn" disabled={future.length === 0} onClick={redo} title="Redo (Ctrl/⌘+Shift+Z)">↷ Redo</button>
          <button className="btn" disabled={!selected || !isCurve(selected)} onClick={flipSelected} title="Flip bend direction (F)">⟲ Flip bend</button>
          <button className="btn btn-primary" disabled={finishing || def.pieces.length < 2} onClick={finishCircuit} title="Automatically add pieces that link the end of the chain back to the start/finish">⛓ Finish circuit</button>
          <button className="btn btn-primary" disabled={!validation.ok} onClick={() => validation.ok && props.onPlay(ensureCustomId())}>▶ Test drive</button>
        </div>
      </header>

      <div className="editor-layout">
        {/* ── Catalog ── */}
        <aside className="panel editor-palette">
          <h3>Piece Catalog</h3>
          <input
            className="palette-search"
            placeholder="🔎 Search pieces… (hairpin, banked, chicane)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="palette-group">
            <h4>Start from a simple layout</h4>
            <div className="template-grid">
              {templateTracks().map((t) => (
                <button key={t.id} className="btn btn-small" onClick={() => applyTemplate(t)} title={`Load the ${t.name} template (undoable)`}>
                  {t.name}
                </button>
              ))}
            </div>
          </div>
          {(['Straights', 'Curves', 'Specials'] as const).map((group) => {
            const q = query.trim().toLowerCase();
            const items = CATALOG.filter((c) => c.group === group &&
              (!q || `${c.label} ${c.descriptor} ${c.key}`.toLowerCase().includes(q)));
            if (q && items.length === 0) return null;
            const open = !collapsed[group] || !!q;
            return (
              <div key={group} className="palette-group">
                <button
                  className="palette-group-head"
                  onClick={() => setCollapsed((c) => ({ ...c, [group]: !c[group] }))}
                  title={open ? 'Collapse group' : 'Expand group'}
                >
                  <span>{open ? '▾' : '▸'} {group}</span>
                  <span className="palette-count">{CATALOG.filter((c) => c.group === group).length}</span>
                </button>
                {open && (
                  <div className="palette-tiles">
                    {items.map((entry) => (
                      <button
                        key={entry.key}
                        className={`palette-tile ${hoverKind === entry.key ? 'active' : ''}`}
                        onClick={() => insertPiece(entry.key)}
                        onMouseEnter={() => setHoverKind(entry.key)}
                        onMouseLeave={() => setHoverKind(null)}
                        onFocus={() => setHoverKind(entry.key)}
                        onBlur={() => setHoverKind(null)}
                        title={`${entry.label}${entry.ref ? ` (${entry.ref})` : ''} — ${entry.descriptor}. Click to add after piece ${insertAt}.`}
                      >
                        <svg viewBox="0 0 44 30" className="palette-glyph"><PieceGlyph entry={entry} /></svg>
                        <span>{entry.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {query.trim() && CATALOG.filter((c) => `${c.label} ${c.descriptor} ${c.key}`.toLowerCase().includes(query.trim().toLowerCase())).length === 0 && (
            <p className="fine-print">No pieces match “{query}”.</p>
          )}
          <button className="btn btn-block" onClick={clearCanvas}>Clear canvas</button>
          <p className="fine-print">Hover previews the piece at the insertion point. Curves: Radius 1 (tight) → Radius 4 (widest sweeper).</p>
        </aside>

        {/* ── Canvas + sequence ── */}
        <div className="editor-main">
          <div className="panel editor-canvas-wrap">
            <svg
              ref={svgRef}
              className="editor-svg"
              viewBox={`${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}`}
              onMouseMove={(e) => setHoverIdx(nearestSpan(e))}
              onMouseLeave={() => setHoverIdx(null)}
              onClick={(e) => { const idx = nearestSpan(e); if (idx !== null) setSelectedIdx(idx); }}
              preserveAspectRatio="xMidYMid meet"
            >
              <rect x={bounds.x} y={bounds.y} width={bounds.w} height={bounds.h} fill="#241a10" rx="6" />
              {fullPts.length > 1 && (
                <>
                  {/* zone tints under the road casing (solid section only) */}
                  {walk.spans.map((span, i) => {
                    if (blendFrom >= 0 && span.startIndex >= blendFrom) return null;
                    const entry = catalogByKey(span.piece.kind);
                    if (!entry.zone) return null;
                    const col = entry.zone === 'lane' ? '#f2b705' : entry.zone === 'pit' ? '#2e9be3' : entry.zone === 'bridge' ? '#ff9a3d' : '#37b24d';
                    return <path key={`z${i}`} d={ptsPath(fullPts.slice(span.startIndex, span.endIndex + 1))} fill="none" stroke={col} strokeWidth="7.6" opacity="0.35" strokeLinejoin="round" strokeLinecap="round" />;
                  })}
                  <path d={ptsPath(solidPts)} fill="none" stroke="#15171a" strokeWidth="8.8" strokeLinejoin="round" strokeLinecap="round" />
                  <path d={ptsPath(solidPts)} fill="none" stroke="#34373d" strokeWidth="7.4" strokeLinejoin="round" strokeLinecap="round" />
                  <path d={offsetPath(solidPts, 1.9)} fill="none" stroke="#141518" strokeWidth="0.55" opacity="0.8" />
                  <path d={offsetPath(solidPts, -1.9)} fill="none" stroke="#141518" strokeWidth="0.55" opacity="0.8" />
                  <path d={ptsPath(solidPts)} fill="none" stroke="#e8e4d8" strokeWidth="0.55" strokeDasharray="2.4 2.4" opacity="0.8" />
                  {/* ghost outline: the projected closing section (joint smoothing) */}
                  {ghostPts.length > 1 && (
                    <g>
                      <path d={ptsPath(ghostPts)} fill="none" stroke="rgba(255,217,160,0.10)" strokeWidth="7.4" strokeLinejoin="round" strokeLinecap="round" />
                      <path d={offsetPath(ghostPts, 3.7)} fill="none" stroke="#ffd9a0" strokeWidth="0.5" strokeDasharray="1.8 1.4" opacity="0.9" />
                      <path d={offsetPath(ghostPts, -3.7)} fill="none" stroke="#ffd9a0" strokeWidth="0.5" strokeDasharray="1.8 1.4" opacity="0.9" />
                      <path d={ptsPath(ghostPts)} fill="none" stroke="#e8e4d8" strokeWidth="0.5" strokeDasharray="2.4 2.4" opacity="0.45" />
                      <text x={ghostPts[Math.floor(ghostPts.length / 2)].x} y={ghostPts[Math.floor(ghostPts.length / 2)].z - 5.5} textAnchor="middle" fontSize="3.2" fill="#ffd9a0" opacity="0.85">projected close</text>
                    </g>
                  )}
                  {/* piece joints (solid section only) */}
                  {walk.spans.map((span, i) => {
                    if (blendFrom >= 0 && span.startIndex >= blendFrom) return null;
                    const p = fullPts[span.startIndex];
                    if (!p) return null;
                    const q = fullPts[Math.min(fullPts.length - 1, span.startIndex + 1)];
                    const dx = q.x - p.x, dz = q.z - p.z;
                    const l = Math.hypot(dx, dz) || 1;
                    const px = (-dz / l) * 4.4, pz = (dx / l) * 4.4;
                    return <line key={`j${i}`} x1={p.x - px} y1={p.z - pz} x2={p.x + px} y2={p.z + pz} stroke="rgba(255,255,255,0.28)" strokeWidth="0.5" />;
                  })}
                  {/* hover + selected highlights */}
                  {hoverIdx !== null && walk.spans[hoverIdx] && hoverIdx !== selectedIdx && (
                    <path d={ptsPath(fullPts.slice(walk.spans[hoverIdx].startIndex, walk.spans[hoverIdx].endIndex + 1))} fill="none" stroke="#ffffff" strokeWidth="8" opacity="0.18" strokeLinejoin="round" strokeLinecap="round" />
                  )}
                  {selected && walk.spans[selectedIdx] && (
                    <path d={ptsPath(fullPts.slice(walk.spans[selectedIdx].startIndex, walk.spans[selectedIdx].endIndex + 1))} fill="none" stroke="#f2b705" strokeWidth="8.2" opacity="0.4" strokeLinejoin="round" strokeLinecap="round" />
                  )}
                  {/* bridge decks at crossings: a short deck segment along the upper strand */}
                  {crossings.map((c, i) => {
                    const upIdx = c.levelA >= c.levelB ? c.indexA : c.indexB;
                    const p0 = fullPts[upIdx];
                    const p1 = fullPts[Math.min(fullPts.length - 1, upIdx + 1)];
                    if (!p0 || !p1) return null;
                    let dx = p1.x - p0.x, dz = p1.z - p0.z;
                    const l = Math.hypot(dx, dz) || 1;
                    dx /= l; dz /= l;
                    const half = 5.5;
                    return (
                      <g key={`br${i}`}>
                        <line x1={c.x - dx * half} y1={c.z - dz * half} x2={c.x + dx * half} y2={c.z + dz * half}
                          stroke={c.bridged ? '#15171a' : '#e3402e'} strokeWidth="9" strokeLinecap="round" opacity="0.95" />
                        <line x1={c.x - dx * half} y1={c.z - dz * half} x2={c.x + dx * half} y2={c.z + dz * half}
                          stroke={c.bridged ? '#ff9a3d' : '#e3402e'} strokeWidth="7.4" strokeLinecap="round" strokeDasharray="2.2 1.4" />
                        <text x={c.x} y={c.z - 6.5} textAnchor="middle" fontSize="3.2" fontWeight="bold" fill={c.bridged ? '#ffb066' : '#ff8a75'} stroke="#241a10" strokeWidth="0.9" paintOrder="stroke">
                          {c.bridged ? 'BRIDGE' : 'CLASH'}
                        </text>
                      </g>
                    );
                  })}
                  {/* closure gap */}
                  <line x1={fullPts[fullPts.length - 1].x} y1={fullPts[fullPts.length - 1].z} x2={fullPts[0].x} y2={fullPts[0].z}
                    stroke={gapBad ? '#e3402e' : '#6fce62'} strokeWidth="0.8" strokeDasharray="1.6 1.2" opacity="0.9" />
                  {(() => {
                    const startSpanIdx = walk.spans.findIndex((s) => s.piece.kind === 'starting-straight');
                    // Race start/finish line sits at the tail (end) of the starting straight.
                    const sp = startSpanIdx >= 0 ? fullPts[walk.spans[startSpanIdx].endIndex] : fullPts[0];
                    return (
                      <>
                        <circle cx={sp.x} cy={sp.z} r="2.2" fill="#f2b705" stroke="#15171a" strokeWidth="0.6" />
                        <text x={sp.x + 3} y={sp.z - 3} fontSize="3.4" fill="#ffd35c" fontWeight="bold">START</text>
                      </>
                    );
                  })()}
                </>
              )}
              {fullPts.length <= 1 && (
                <text x={bounds.x + bounds.w / 2} y={bounds.y + bounds.h / 2} textAnchor="middle" fontSize={Math.max(4, bounds.w / 60)} fill="#c9b296">
                  Add pieces from the catalog to start building →
                </text>
              )}
              {ghost && (
                <path d={ptsPath(ghost.pts)} fill="none" stroke="#ffd9a0" strokeWidth="7.4" strokeDasharray="2.4 1.6" opacity="0.75" strokeLinejoin="round" strokeLinecap="round" />
              )}
            </svg>
            <div className="editor-canvas-foot">
              <span>{def.pieces.length} pieces · lap ≈ {Math.round(validation.lapLength)} units · {validation.curveCount} bends · {validation.laneChangerCount} lane changers</span>
              <span className={gapBad ? 'foot-bad' : 'foot-good'}>
                {fullPts.length > 1 ? (gapBad ? `gap ${validation.closureError.toFixed(1)}u · heading ${validation.headingErrorDeg.toFixed(1)}°` : '✓ loop closes') : ''}
              </span>
            </div>
          </div>

          {/* build order strip */}
          <div className="panel sequence-panel">
            <div className="sequence-head">
              <h3 style={{ margin: 0 }}>Build order</h3>
              <span className="fine-print">Pieces snap head-to-tail in this order · drag to reorder · click to select</span>
              <div className="sequence-actions">
                <button className="btn btn-small" disabled={!selected} onClick={() => moveSelected(-1)} title="Move earlier">◀</button>
                <button className="btn btn-small" disabled={!selected} onClick={() => moveSelected(1)} title="Move later">▶</button>
                <button className="btn btn-small" disabled={!selected || !isCurve(selected)} onClick={flipSelected} title="Flip bend (F)">⟲ Flip</button>
                <button className="btn btn-small" disabled={def.pieces.length < 2} onClick={() => { pushHistory(); setDef((d) => reverseTrack(d)); setToast('Direction reversed — start/finish now runs the circuit the other way.'); }} title="Reverse the whole circuit: start/finish direction flips">⇄ Reverse</button>
                <button className="btn btn-small" disabled={!selected} onClick={duplicateSelected}>Duplicate</button>
                <button className="btn btn-small btn-danger" disabled={!selected} onClick={deleteSelected} title="Delete (Del)">Delete</button>
              </div>
            </div>
            <div className="seq-strip" onDragOver={(e) => e.preventDefault()} onDrop={() => {
              if (dragIdx === null) return;
              const pieces = [...def.pieces];
              const [p] = pieces.splice(dragIdx, 1);
              pieces.push(p);
              mutate(pieces, pieces.length - 1);
              setDragIdx(null);
            }}>
              {def.pieces.map((p, i) => {
                const entry = catalogByKey(p.kind);
                return (
                  <div
                    key={p.id}
                    className={`seq-chip ${i === selectedIdx ? 'selected' : ''} ${i === hoverIdx ? 'hovered' : ''}`}
                    draggable
                    onDragStart={() => setDragIdx(i)}
                    onDragEnd={() => setDragIdx(null)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (dragIdx === null || dragIdx === i) return;
                      const pieces = [...def.pieces];
                      const [moved] = pieces.splice(dragIdx, 1);
                      pieces.splice(i, 0, moved);
                      mutate(pieces, i);
                      setDragIdx(null);
                    }}
                    onClick={() => setSelectedIdx(i)}
                    onMouseEnter={() => setHoverIdx(i)}
                    onMouseLeave={() => setHoverIdx(null)}
                    title={`${entry.label}${entry.ref ? ` (${entry.ref})` : ''} — ${entry.descriptor}${isCurve(p) ? ` · turning ${p.dir === 'R' ? 'right' : 'left'}` : ''}`}
                  >
                    <span className="seq-idx">{i + 1}</span>
                    <svg viewBox="0 0 44 30" className="seq-glyph"><PieceGlyph entry={entry} dir={p.dir} /></svg>
                    <span className="seq-label">{entry.label}{isCurve(p) ? ` ${p.dir === 'R' ? '↱' : '↰'}` : ''}</span>
                    <span className="seq-sub">{entry.descriptor.split('—')[0].split('·')[0]}</span>
                  </div>
                );
              })}
              {def.pieces.length === 0 && <p className="fine-print">No pieces yet — hover the catalog to preview, click to place the first piece.</p>}
              {hoverKind && (
                <div className="seq-chip ghost-chip" title="Click a catalog piece to place it here">
                  <span className="seq-idx">+</span>
                  <svg viewBox="0 0 44 30" className="seq-glyph"><PieceGlyph entry={catalogByKey(hoverKind)} ghost /></svg>
                  <span className="seq-label">{catalogByKey(hoverKind).label}</span>
                  <span className="seq-sub">click to place</span>
                </div>
              )}
            </div>
            <p className="fine-print" style={{ marginBottom: 0 }}>
              Insertion point: <b>after piece {insertAt}</b>{selected ? ` (${catalogByKey(selected.kind).label})` : ''}. New catalog pieces land there — the dashed ghost shows exactly where.
            </p>
          </div>
        </div>

        {/* ── Details + validation ── */}
        <aside className="panel editor-side">
          <h3>Track details</h3>
          <label className="field-label">Circuit name
            <input value={def.name ?? ''} onFocus={() => pushHistory()} onChange={(e) => updateMeta({ name: e.target.value })} placeholder="My awesome circuit" />
          </label>
          <label className="field-label">Author
            <input value={def.author ?? ''} onFocus={() => pushHistory()} onChange={(e) => updateMeta({ author: e.target.value })} placeholder={props.playerName} />
          </label>
          <label className="field-label">Difficulty
            <select value={def.difficulty ?? ''} onChange={(e) => updateMetaUndoable({ difficulty: (e.target.value || undefined) as TrackDefinition['difficulty'] })}>
              <option value="">— unset —</option>
              <option value="Beginner">Beginner</option>
              <option value="Easy">Easy</option>
              <option value="Medium">Medium</option>
              <option value="Technical">Technical</option>
              <option value="Expert">Expert</option>
            </select>
          </label>
          <label className="field-label">Start heading
            <select value={def.startHeadingDeg ?? 0} onChange={(e) => updateMetaUndoable({ startHeadingDeg: Number(e.target.value) })} title="Direction the first piece leaves the start line (rotates the whole layout)">
              <option value={0}>→ East</option>
              <option value={45}>↘ South-east</option>
              <option value={90}>↓ South</option>
              <option value={135}>↙ South-west</option>
              <option value={180}>← West</option>
              <option value={225}>↖ North-west</option>
              <option value={270}>↑ North</option>
              <option value={315}>↗ North-east</option>
            </select>
          </label>
          <label className="field-label">Blurb
            <input value={def.blurb ?? ''} onFocus={() => pushHistory()} onChange={(e) => updateMeta({ blurb: e.target.value })} placeholder="One line that sells this circuit…" />
          </label>

          <h3 style={{ marginTop: 18 }}>Validation {validation.ok ? '✅' : '⚠️'}</h3>
          <ul className="validation-list">
            <li className={!gapBad && def.pieces.length > 0 ? 'good' : 'bad'}>
              {!gapBad && def.pieces.length > 0 ? '✓' : '✗'} Loop closure · gap {validation.closureError.toFixed(1)}/{CLOSURE_TOLERANCE}
            </li>
            <li className={Math.abs(validation.headingErrorDeg) <= 1.5 ? 'good' : 'bad'}>
              {Math.abs(validation.headingErrorDeg) <= 1.5 ? '✓' : '✗'} Heading · {validation.headingErrorDeg.toFixed(1)}° off
            </li>
            {validation.elasticFlexDeg > 0 && (
              <li className="warn">Elastic closure · curves flexed up to {validation.elasticFlexDeg.toFixed(1)}° (plastic flex)</li>
            )}
            <li className={validation.lapLength >= MIN_LAP_LENGTH ? 'good' : 'bad'}>
              {validation.lapLength >= MIN_LAP_LENGTH ? '✓' : '✗'} Minimum length · {Math.round(validation.lapLength)}/{MIN_LAP_LENGTH}
            </li>
            <li className={validation.laneChangerCount > 0 ? 'good' : 'warn'}>
              {validation.laneChangerCount > 0 ? '✓' : '○'} Lane changers · {validation.laneChangerCount}
            </li>
            <li className={validation.tightestRadius > 0 ? 'good' : 'bad'}>
              {validation.tightestRadius > 0 ? '✓' : '✗'} Physics check · tightest radius {validation.tightestRadius ? validation.tightestRadius.toFixed(1) : '—'}
            </li>
            <li className={validation.clashCrossings > 0 ? 'bad' : 'good'}>
              {validation.clashCrossings > 0
                ? `✗ Same-level crossing ×${validation.clashCrossings} — bridge it with ramps`
                : validation.bridgedCrossings > 0
                  ? `✓ Bridged crossover ×${validation.bridgedCrossings}`
                  : '✓ No crossings'}
            </li>
          </ul>
          {validation.issues.map((issue, i) => <p key={i} className="issue">✗ {issue}</p>)}
          {validation.warnings.map((w, i) => <p key={i} className="warning">⚠ {w}</p>)}

          <div className="editor-actions">
            <button className="btn btn-primary btn-block" disabled={!validation.ok} onClick={publish}>Publish to Track Hub</button>
            <button className="btn btn-block" onClick={exportJson}>Export JSON</button>
            <button className="btn btn-block" onClick={() => setShowImport((v) => !v)}>Import JSON…</button>
            <button className="btn btn-block" onClick={shareLink}>Copy share link</button>
          </div>

          {showImport && (
            <div className="import-box">
              <textarea value={importText} onChange={(e) => setImportText(e.target.value)} placeholder="Paste track JSON here…" rows={5} />
              <div className="row-gap">
                <button className="btn btn-primary" onClick={() => doImport(importText)}>Import</button>
                <button className="btn" onClick={() => fileRef.current?.click()}>From file…</button>
                <input ref={fileRef} type="file" accept=".json,application/json" style={{ display: 'none' }}
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f) doImport(await f.text());
                    e.target.value = '';
                  }} />
              </div>
            </div>
          )}
          <p className="fine-print">Tracks are lightweight JSON — a full layout is a few KB. Publishing submits the track to the community hub, where it appears for other players once approved (pending until then; deletable only by you); credits are local, so racing others' tracks earns you a small discovery bonus.</p>
          <p className="fine-print">Tip: a loop only closes when every bend adds up to 360° and the straights bring you home. Quarter straights and 22½° curves are your fine-adjustment pieces.</p>
        </aside>
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

// ── Error boundary: a malformed track must fail here with a recovery path,
// never as a white screen / crashed React tree. ────────────────────────────
class EditorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) { console.error('[editor] render failed', e); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="app-bg">
        <div className="screen">
          <div className="panel">
            <h2>⚠ The editor hit a bad track</h2>
            <p>That track data couldn't be loaded safely. Your saved draft is the likely culprit — clear it and reload to start from the starter circuit.</p>
            <button className="btn btn-primary" onClick={() => {
              try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
              window.history.replaceState(null, '', window.location.pathname + window.location.search);
              window.location.reload();
            }}>Clear draft &amp; reload</button>
          </div>
        </div>
      </div>
    );
  }
}

export default function Editor(props: Props) {
  return (
    <EditorBoundary>
      <EditorInner {...props} />
    </EditorBoundary>
  );
}
