// Phase-7 boot benchmark (reproducible): measures the REAL server boot path
// at the 2,000-track registry cap — parse+sanitize (loadRegistry) and the
// asynchronous full-validation pass — plus time-to-/health-200 (boot
// responsiveness incl. tsx startup). The numbers are the server's OWN log
// timings, not a reimplementation, so they match what operators see:
//   [apexslots] registry loaded: 2000 tracks ... (parse+sanitize N ms)
//   [apexslots] registry validation complete in M ms: 2000 tracks available...
//
//   npx tsx scripts/bench-boot.ts [iterations]     (default 3)
//
// Corpus: 2,000 valid tracks cycling the official catalog with unique ids —
// every entry passes fullValidation (0 quarantined), representative of a
// full healthy registry. README "Boot geometry validation" cites this bench.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { officialTracks } from '../shared/trackModel.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAP = 2000; // APEX_MAX_TRACKS_TOTAL default
const iters = Math.max(1, Number.parseInt(process.argv[2] ?? '3', 10) || 3);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const officials = officialTracks();
const corpus = Array.from({ length: CAP }, (_, i) => ({
  def: { ...structuredClone(officials[i % officials.length]), id: `bench-boot-${i}`, name: `Bench Boot ${i}` },
  ownerHash: null, plays: 0, publishedAt: 1700000000000, status: 'approved',
}));
const payload = JSON.stringify(corpus);
console.log(`corpus: ${CAP} valid tracks (official catalog cycled, unique ids), ${(payload.length / 1e6).toFixed(2)} MB JSON`);
console.log(`node ${process.version}, ${iters} iteration(s)\n`);

interface Sample { parseMs: number; validateMs: number; readyMs: number; available: number; quarantined: number }
const samples: Sample[] = [];

for (let it = 0; it < iters; it++) {
  const dir = mkdtempSync(join(tmpdir(), 'apexslots-bench-boot-'));
  writeFileSync(join(dir, 'published-tracks.json'), payload);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const url = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  const child = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir },
  });
  let out = '';
  child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
  try {
    // Time-to-ready: the server accepts connections while validation runs.
    let readyMs = -1;
    for (let i = 0; i < 200 && readyMs < 0; i++) {
      try { const r = await fetch(new URL('/health', url)); if (r.ok) readyMs = Date.now() - t0; } catch { /* not up yet */ }
      if (readyMs < 0) await wait(50);
    }
    // Wait for the server's own validation-complete log line.
    let m: RegExpMatchArray | null = null;
    for (let i = 0; i < 2400 && !m; i++) {
      m = out.match(/registry validation complete in (\d+) ms: (\d+) tracks available, (\d+) quarantined/);
      if (!m) await wait(50);
    }
    const p = out.match(/registry loaded: (\d+) tracks[^\n]*\(parse\+sanitize (\d+) ms\)/);
    if (!m || !p || readyMs < 0) {
      console.error(`iteration ${it + 1}: missing timings (ready=${readyMs}, parse=${!!p}, validate=${!!m})\n${out.slice(-800)}`);
      process.exitCode = 1;
    } else {
      const s: Sample = { parseMs: Number(p[2]), validateMs: Number(m[1]), readyMs, available: Number(m[2]), quarantined: Number(m[3]) };
      samples.push(s);
      console.log(`iter ${it + 1}: parse+sanitize=${s.parseMs} ms  fullValidation=${s.validateMs} ms (${(s.validateMs / CAP).toFixed(2)} ms/track)  time-to-health=${s.readyMs} ms  available=${s.available} quarantined=${s.quarantined}`);
      if (s.available !== CAP || s.quarantined !== 0) {
        console.error(`iteration ${it + 1}: expected ${CAP} available / 0 quarantined — corpus or validation gate changed`);
        process.exitCode = 1;
      }
    }
  } finally {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(900);
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

if (samples.length) {
  const med = (f: (s: Sample) => number) => {
    const v = samples.map(f).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  console.log(`\nmedian of ${samples.length}: parse+sanitize=${med((s) => s.parseMs)} ms  fullValidation=${med((s) => s.validateMs)} ms (~${(med((s) => s.validateMs) / CAP).toFixed(1)} ms/track)  time-to-health=${med((s) => s.readyMs)} ms`);
  console.log('fullValidation runs asynchronously in ~40 ms chunks: loaded tracks stay unavailable until checked; officials race immediately.');
}
