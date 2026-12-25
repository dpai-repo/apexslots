// Soak / abuse test (Session 6): hammers a THROWAWAY server (temp data dir,
// small env caps) with many rooms, junk publishes, repeated create-room and
// reconnect storms, and asserts the admission caps hold, the registry can
// never deadlock (admin purge frees space), the server stays healthy, and
// the persisted registry stays valid JSON after a SIGTERM flush. Phase 4
// adds ops-durability coverage: data-dir lock refusal, save-failure health
// flips (503 → 200) and corrupt-main/.bak anti-poisoning.
//   npm run test:soak
import { io, type Socket } from 'socket.io-client';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { officialTracks } from '../shared/trackModel.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(join(tmpdir(), 'apexslots-soak-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const url = `http://127.0.0.1:${port}`;
const ADMIN = 'soak-admin-token';
const CAPS = {
  MAX_ROOMS: 12, MAX_TRACKS_TOTAL: 30, APPROVED: 5,
};
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const once = (s: Socket, ev: string, ms = 4000) => new Promise<unknown>((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  s.once(ev, (v: unknown) => { clearTimeout(t); resolve(v); });
});
const health = async () => (await (await fetch(new URL('/health', url))).json()) as { ok: boolean; rooms: number };
const healthy = async () => { try { return (await fetch(new URL('/health', url))).ok; } catch { return false; } };
let seq = 0;
function connect(ownerId: string | null = `soak-owner-${++seq}`): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(url, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 8000);
  });
}
const base = structuredClone(officialTracks()[0]);

const child = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')], {
  cwd: root, stdio: 'ignore',
  env: {
    ...process.env, PORT: String(port), APEX_DATA_DIR: dataDir, ADMIN_TOKEN: ADMIN,
    APEX_MAX_ROOMS: String(CAPS.MAX_ROOMS), APEX_MAX_SOCKETS: '80', APEX_MAX_SOCKETS_PER_IP: '100',
    APEX_MAX_TRACKS: String(CAPS.APPROVED), APEX_MAX_TRACKS_TOTAL: String(CAPS.MAX_TRACKS_TOTAL),
    APEX_MAX_TRACKS_PER_OWNER: '1000',
    APEX_IP_PUBLISH_PER_MIN: '10000', APEX_IP_ROOM_PER_MIN: '10000',
    APEX_IP_REPORT_PER_MIN: '10000', APEX_IP_RATE_PER_MIN: '10000', APEX_IP_REJOIN_PER_MIN: '10000',
    APEX_IP_JOIN_PER_MIN: '10000',
    // Phase 2 grace would keep empty lobby/finished rooms ~60s; the soak
    // asserts instant retirement, so collapse the grace window here.
    APEX_ROOM_GRACE_MS: '1',
  },
});
const sockets: Socket[] = [];
async function cleanup() {
  for (const s of sockets) { try { s.disconnect(); } catch { /* gone */ } }
  try { child.kill('SIGTERM'); } catch { /* gone */ }
  await wait(800);
  try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
}

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = await healthy(); if (!up) await wait(250); }
  check('throwaway soak server starts', up);
  if (!up) throw new Error('server did not start');

  // ── Phase 1: many rooms + repeated create-room (orphan/cap behaviour) ──
  console.log('\n-- phase 1: room flood (cap ' + CAPS.MAX_ROOMS + ') --');
  let created = 0, rejectedFull = 0;
  const roomSockets: Socket[] = [];
  for (let i = 0; i < 30; i++) {
    const s = await connect();
    sockets.push(s); roomSockets.push(s);
    const resP = Promise.race([
      once(s, 'room-created').then((v) => ({ ok: v !== null })),
      once(s, 'error-msg').then((v) => ({ ok: false, full: typeof v === 'string' && /Server is full/.test(v) })),
    ]) as Promise<{ ok: boolean; full?: boolean }>;
    s.emit('create-room', { name: 'Soak', levels: [0, 0, 0, 0] });
    const res = await resP;
    if (res.ok) created++;
    else if (res.full) rejectedFull++;
  }
  const roomsAfterFlood = (await health()).rooms;
  check('room cap holds under flood (health rooms <= cap)', roomsAfterFlood <= CAPS.MAX_ROOMS, `rooms=${roomsAfterFlood} createdEvents=${created} fullEvents=${rejectedFull}`);

  // Repeated create-room on ONE socket must not grow the room count.
  // Drop below the cap first (at-cap creates are rejected before detach),
  // leaving the repeater as the only room holder.
  for (const s of roomSockets.slice(1)) { try { s.disconnect(); } catch { /* gone */ } }
  await wait(1000);
  const repeater = roomSockets[0];
  const beforeRepeat = (await health()).rooms;
  let repeatCreated = 0;
  for (let i = 0; i < 5; i++) {
    const p = once(repeater, 'room-created', 3000);
    repeater.emit('create-room', { name: 'Again', levels: [0, 0, 0, 0] });
    if ((await p) !== null) repeatCreated++;
  }
  const afterRepeat = (await health()).rooms;
  check('repeated create-room does not leak orphan rooms',
    repeatCreated === 5 && beforeRepeat === 1 && afterRepeat === 1,
    `created=${repeatCreated} before=${beforeRepeat} after=${afterRepeat}`);
  for (const s of roomSockets) { try { s.disconnect(); } catch { /* gone */ } }
  await wait(1200);
  check('rooms retire when their sockets leave', (await health()).rooms === 0, `rooms=${(await health()).rooms}`);
  check('server healthy after room flood', await healthy());

  // ── Phase 2: junk publishes to the total cap, then admin purge recovery ──
  console.log('\n-- phase 2: junk publish flood + purge recovery --');
  const stamp = Date.now().toString(36);
  const accepted: string[] = [];
  let rejectedFullReg = 0;
  for (let i = 0; i < 45; i++) {
    const s = await connect(`soak-junk-${i}`); // fresh self-minted identity each time
    const p = once(s, 'publish-result', 5000) as Promise<{ ok: boolean; id?: string; error?: string } | null>;
    s.emit('publish-track', { track: { ...base, id: `soak-junk-${i}-${stamp}`, name: `Junk ${i}` } });
    const r = await p;
    if (r?.ok && r.id) accepted.push(r.id);
    else if (r && /registry is full/.test(r.error ?? '')) rejectedFullReg++;
    s.disconnect();
    await wait(30);
  }
  check('junk publishes accepted only up to the total cap', accepted.length === CAPS.MAX_TRACKS_TOTAL && rejectedFullReg > 0,
    `accepted=${accepted.length} rejectedFull=${rejectedFullReg}`);
  check('server healthy after publish flood', await healthy());

  const adm = await connect(ADMIN);
  sockets.push(adm);
  let admList: Array<{ def: { id: string } }> = [];
  adm.on('published-tracks', (l: Array<{ def: { id: string } }>) => { admList = Array.isArray(l) ? l : []; });
  await wait(600);
  for (const id of accepted.slice(0, 5)) {
    const p = once(adm, 'moderate-result', 4000) as Promise<{ ok: boolean } | null>;
    adm.emit('moderate-track', { id, action: 'purge' });
    await p;
  }
  await wait(800);
  check('admin purge removed junk from the registry', !accepted.slice(0, 5).some((id) => admList.some((e) => e.def.id === id)),
    `adminList=${admList.length}`);

  let republished = 0;
  for (let i = 0; i < 5; i++) {
    const s = await connect(`soak-after-purge-${i}`);
    const p = once(s, 'publish-result', 5000) as Promise<{ ok: boolean } | null>;
    s.emit('publish-track', { track: { ...base, id: `soak-repub-${i}-${stamp}`, name: `Repub ${i}` } });
    const r = await p;
    if (r?.ok) republished++;
    s.disconnect();
    await wait(30);
  }
  check('publishing recovers after purge (no registry deadlock)', republished === 5, `republished=${republished}`);

  // ── Phase 3: garbage flood + reconnect storm ──
  console.log('\n-- phase 3: garbage + reconnect storm --');
  const g = await connect('soak-garbage');
  sockets.push(g);
  let garbageRejected = 0;
  for (let i = 0; i < 30; i++) {
    const p = once(g, 'publish-result', 3000) as Promise<{ ok: boolean } | null>;
    g.emit('publish-track', { track: { version: 2, pieces: [null, 42, { kind: 'nope' }], id: `soak-garbage-${i}` } });
    if ((await p)?.ok === false) garbageRejected++;
  }
  check('garbage publishes all rejected', garbageRejected === 30, `rejected=${garbageRejected}/30`);
  g.disconnect();

  for (let i = 0; i < 25; i++) {
    const s = await connect(`soak-storm-${i}`);
    s.emit('create-room', { name: 'Storm', levels: [0, 0, 0, 0] });
    await once(s, 'room-created', 1000);
    s.disconnect(); // abrupt drop, mid-lobby
  }
  await wait(1500);
  const afterStorm = await health();
  check('server healthy after reconnect storm, no leaked rooms/sockets',
    afterStorm.ok && afterStorm.rooms === 0, `rooms=${afterStorm.rooms}`);
  check('no orphaned temp files after storm', !readdirSync(dataDir).some((f) => f.includes('.tmp-')));

  // ── Phase 4: spoofed rotating first-XFF must not reset socket slots ──
  // Separate throwaway server with APEX_TRUST_PROXY=1 (as deployed behind
  // nginx) and a small per-IP socket cap: clients rotate the attacker-
  // controlled first XFF hop while the proxy-appended last hop stays the
  // same, so all of them share one bucket and the cap still holds.
  console.log('\n-- phase 4: spoofed XFF identity (trust-proxy) --');
  {
    let port2 = 20000 + Math.floor(Math.random() * 20000);
    while (port2 === port) port2++;
    const url2 = `http://127.0.0.1:${port2}`;
    const dataDir2 = mkdtempSync(join(tmpdir(), 'apexslots-soak-proxy-'));
    const child2 = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')], {
      cwd: root, stdio: 'ignore',
      env: {
        ...process.env, PORT: String(port2), APEX_DATA_DIR: dataDir2, ADMIN_TOKEN: ADMIN,
        APEX_TRUST_PROXY: '1', APEX_MAX_SOCKETS_PER_IP: '3',
      },
    });
    const connectProxy2 = (headers: Record<string, string>, ownerId: string): Promise<Socket> => new Promise((resolve, reject) => {
      const s = io(url2, { transports: ['websocket'], timeout: 6000, auth: { ownerId }, extraHeaders: headers });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
      setTimeout(() => reject(new Error('proxy connect timeout')), 8000);
    });
    const held2: Socket[] = [];
    try {
      let up2 = false;
      for (let i = 0; i < 60 && !up2; i++) {
        try { up2 = (await fetch(new URL('/health', url2))).ok; } catch { /* not up yet */ }
        if (!up2) await wait(250);
      }
      check('soak proxy-identity server (APEX_TRUST_PROXY) starts', up2);
      if (up2) {
        for (let i = 0; i < 3; i++) {
          held2.push(await connectProxy2({ 'x-forwarded-for': `198.51.100.${71 + i}, 203.0.113.7` }, `soak-proxy-${i}`));
        }
        let fourthRejected = false;
        try {
          const s4 = await connectProxy2({ 'x-forwarded-for': '198.51.100.79, 203.0.113.7' }, 'soak-proxy-3');
          s4.disconnect();
        } catch { fourthRejected = true; }
        check('rotating spoofed first-XFF does not reset socket slots (same last hop, 4th rejected)', fourthRejected);
        const distinct = await connectProxy2({ 'x-forwarded-for': '198.51.100.71, 203.0.113.8' }, 'soak-proxy-distinct');
        check('distinct last-XFF hop gets its own socket bucket', !!distinct);
        distinct.disconnect();
      }
    } finally {
      for (const s of held2) { try { s.disconnect(); } catch { /* gone */ } }
      try { child2.kill('SIGTERM'); } catch { /* gone */ }
      await wait(800);
      try { if (child2.exitCode === null) child2.kill('SIGKILL'); } catch { /* gone */ }
      rmSync(dataDir2, { recursive: true, force: true });
    }
  }
  check('main soak server healthy after proxy-identity phase', await healthy());

  // ── Phase 5 (Phase-4 ops): lock refusal, save-failure health flip,
  // corrupt-main/.bak survival — on the MAIN soak server's data dir ──
  console.log('\n-- phase 5: data-dir lock, save health, .bak anti-poisoning --');
  {
    // A second server on the SAME data dir must refuse to start (lock).
    let portL = 20000 + Math.floor(Math.random() * 20000);
    while (portL === port) portL++;
    let outL = '';
    const childL = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(portL), APEX_DATA_DIR: dataDir, ADMIN_TOKEN: ADMIN },
    });
    childL.stdout?.on('data', (d: Buffer) => { outL += d.toString(); });
    childL.stderr?.on('data', (d: Buffer) => { outL += d.toString(); });
    const exitedL = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 15000);
      childL.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    check('second server on the same data dir refuses to start (exclusive lock)',
      exitedL && childL.exitCode !== null && childL.exitCode !== 0 && /REFUSING TO START/.test(outL), `code=${childL.exitCode}`);
    try { if (childL.exitCode === null) childL.kill('SIGKILL'); } catch { /* gone */ }
    check('lock holder still healthy after the refusal', await healthy());
  }
  {
    // Disk failure: read-only data dir → the next save fails → /health 503;
    // writable again → the retry loop recovers → 200. The admin socket rates
    // (pending junk is only rateable by its owner or an admin).
    chmodSync(dataDir, 0o555);
    const rp = once(adm, 'rate-result', 4000);
    adm.emit('rate-track', { id: accepted[10], stars: 4 });
    await rp; // in-memory rating succeeds; the debounced save fails
    let failStatus = 0; let failBody: { reason?: string } = {};
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(new URL('/health', url));
        failStatus = r.status; failBody = await r.json() as { reason?: string };
        if (failStatus === 503) break;
      } catch { /* keep polling */ }
      await wait(150);
    }
    check('ongoing save failure flips /health to 503 (reason save-failing)',
      failStatus === 503 && failBody.reason === 'save-failing', JSON.stringify(failBody));
    chmodSync(dataDir, 0o755);
    let recOk = false;
    for (let i = 0; i < 40 && !recOk; i++) { recOk = await healthy(); if (!recOk) await wait(150); }
    check('/health recovers to 200 on the next successful save', recOk);
  }
  {
    // .bak poisoning: externally corrupt main, then save — the last-good
    // backup must survive byte-for-byte; main is rewritten valid from memory.
    const bakBefore = readFileSync(join(dataDir, 'published-tracks.json.bak'));
    writeFileSync(join(dataDir, 'published-tracks.json'), 'soak external corruption');
    const rp = once(adm, 'rate-result', 4000);
    adm.emit('rate-track', { id: accepted[11], stars: 3 });
    await rp;
    await wait(700); // debounced save lands
    const bakAfter = readFileSync(join(dataDir, 'published-tracks.json.bak'));
    const mainNow = JSON.parse(readFileSync(join(dataDir, 'published-tracks.json'), 'utf8')) as unknown[];
    check('corrupt-main + save leaves .bak intact (no poisoning)',
      bakAfter.equals(bakBefore) && Array.isArray(mainNow) && mainNow.length > 0, `bak ${bakBefore.length}B -> ${bakAfter.length}B`);
  }

  // ── Phase 7: lock concurrency & the .bak trust window (isolated dirs) ──
  console.log('\n-- phase 7: flock crash auto-release, stale-lock race, .bak trust window --');
  const spawnP7 = (dir: string, extra: Record<string, string> = {}) => {
    const p = 20000 + Math.floor(Math.random() * 20000);
    const u = `http://127.0.0.1:${p}`;
    const c = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(p), APEX_DATA_DIR: dir, ADMIN_TOKEN: ADMIN, ...extra },
    });
    let out = '';
    c.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    c.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    return { c, u, getOut: () => out };
  };
  const healthP7 = async (u: string, ms = 12000): Promise<Record<string, unknown> | null> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const r = await fetch(new URL('/health', u)); if (r.ok) return await r.json() as Record<string, unknown>; } catch { /* not up yet */ }
      await wait(150);
    }
    return null;
  };
  const killP7 = async (s: ReturnType<typeof spawnP7>) => {
    try { s.c.kill('SIGTERM'); } catch { /* gone */ }
    await wait(800);
    try { if (s.c.exitCode === null && s.c.signalCode === null) s.c.kill('SIGKILL'); } catch { /* gone */ }
  };
  {
    // SIGKILL of the REAL server → kernel releases the flock (watchdog pipe
    // EOF) → the next boot takes over with no stale-pid logic at all.
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-soak-kill-'));
    const a = spawnP7(dir);
    let b: ReturnType<typeof spawnP7> | null = null;
    try {
      const h = await healthP7(a.u);
      check('soak p7: crash-test server starts in flock mode', h?.lock === 'flock', JSON.stringify(h?.lock));
      const realPid = Number.parseInt(readFileSync(join(dir, 'server.pid'), 'utf8').trim(), 10);
      process.kill(realPid, 'SIGKILL');
      await wait(700);
      b = spawnP7(dir);
      const hb = await healthP7(b.u);
      check('soak p7: SIGKILL crash auto-releases the lock — next boot takes over', !!hb);
    } finally {
      await killP7(a);
      if (b) await killP7(b);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    // Two servers race a STALE lock (dead pid content) → exactly one writer.
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-soak-race-'));
    const dead = spawnSync(process.execPath, ['-e', '']);
    writeFileSync(join(dir, 'server.lock'), `${dead.pid}\n`);
    const s1 = spawnP7(dir), s2 = spawnP7(dir);
    try {
      const [h1, h2] = await Promise.all([healthP7(s1.u, 15000), healthP7(s2.u, 15000)]);
      check('soak p7: concurrent stale-lock boot yields exactly one writer', [h1, h2].filter(Boolean).length === 1, `h1=${!!h1} h2=${!!h2}`);
      const loser = h1 ? s2 : s1;
      await wait(1000);
      check('soak p7: the loser refuses to start', loser.c.exitCode !== null && loser.c.exitCode !== 0 && /REFUSING TO START/.test(loser.getOut()), `code=${loser.c.exitCode}`);
    } finally {
      await killP7(s1); await killP7(s2);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    // .bak trust window, SYNC flush path: two publishes during pending boot
    // validation (the first save must not establish trust), then SIGTERM with
    // the second still in debounce — the shutdown flush must persist main but
    // never rotate .bak from the unvalidated state.
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-soak-bak-'));
    const officials = officialTracks();
    const stamp = Date.now().toString(36);
    const seed = Array.from({ length: 700 }, (_, i) => ({
      def: { ...structuredClone(officials[i % officials.length]), id: `soak7-seed-${i}-${stamp}`, name: `Seed ${i}` },
      ownerHash: null, plays: 0, publishedAt: 1700000000000, status: 'approved',
    }));
    writeFileSync(join(dir, 'published-tracks.json'), JSON.stringify(seed));
    const s = spawnP7(dir);
    try {
      const h = await healthP7(s.u);
      check('soak p7: trust-window server starts with validation pending', !!h && (h.pendingValidation as number) > 0, `pending=${h?.pendingValidation}`);
      const sock = await new Promise<Socket>((resolve, reject) => {
        const sk = io(s.u, { transports: ['websocket'], timeout: 6000, auth: { ownerId: 'soak7-owner' } });
        sk.on('connect', () => resolve(sk));
        sk.on('connect_error', reject);
        setTimeout(() => reject(new Error('soak7 connect timeout')), 8000);
      });
      const pub1 = `soak7-pub1-${stamp}`, pub2 = `soak7-pub2-${stamp}`;
      const p1 = once(sock, 'publish-result', 4000) as Promise<{ ok: boolean } | null>;
      sock.emit('publish-track', { track: { ...base, id: pub1, name: 'Soak7 Pub1' } });
      const r1 = await p1;
      // Wait for the first debounced save to land (inside the window).
      let landed = false;
      for (let i = 0; i < 50 && !landed; i++) {
        await wait(100);
        const mm = JSON.parse(readFileSync(join(dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
        landed = mm.some((e) => e.def.id === pub1);
      }
      const p2 = once(sock, 'publish-result', 4000) as Promise<{ ok: boolean } | null>;
      sock.emit('publish-track', { track: { ...base, id: pub2, name: 'Soak7 Pub2' } });
      const r2 = await p2;
      sock.disconnect();
      check('soak p7: publishes accepted during pending validation', r1?.ok === true && r2?.ok === true && landed);
      await killP7(s); // SIGTERM inside the validation window → sync flush of pub2
      const main = JSON.parse(readFileSync(join(dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
      check('soak p7: SIGTERM flush persisted the in-debounce publish', main.some((e) => e.def.id === pub1) && main.some((e) => e.def.id === pub2));
      check('soak p7: SIGTERM flush did NOT rotate .bak from unvalidated state', !existsSync(join(dir, 'published-tracks.json.bak')), readdirSync(dir).join(','));
    } finally {
      await killP7(s);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  check('main soak server healthy after phase 7', await healthy());

  // Final publish is in-flight inside the 250 ms debounce when cleanup()
  // SIGTERMs the server — the shutdown flush must still persist it. Free
  // one total-cap slot first (the registry is back at the cap by now).
  const purgeFinP = once(adm, 'moderate-result', 4000);
  adm.emit('moderate-track', { id: `soak-repub-0-${stamp}`, action: 'purge' });
  await purgeFinP;
  const fin = await connect('soak-final');
  const finP = once(fin, 'publish-result', 5000) as Promise<{ ok: boolean; id?: string } | null>;
  fin.emit('publish-track', { track: { ...base, id: `soak-final-${stamp}`, name: 'Soak Final' } });
  const finRes = await finP;
  check('final publish accepted (shutdown-flush probe)', finRes?.ok === true && finRes?.id === `soak-final-${stamp}`, JSON.stringify(finRes));
  fin.disconnect();
} catch (e) {
  console.error('soak aborted:', e);
  failures++;
} finally {
  await cleanup();
}

// ── Persistence verdict: SIGTERM flushed a valid registry ──
try {
  const files = readdirSync(dataDir);
  const main = JSON.parse(readFileSync(join(dataDir, 'published-tracks.json'), 'utf8')) as Array<{ def?: { id?: string } }>;
  check('registry file valid after SIGTERM flush', Array.isArray(main) && main.length > 0, `tracks=${main.length} files=${files.join(',')}`);
  check('SIGTERM flush persisted the in-debounce final publish', main.some((e) => e.def?.id?.startsWith('soak-final-')));
  check('last-good .bak exists and parses', files.includes('published-tracks.json.bak')
    && Array.isArray(JSON.parse(readFileSync(join(dataDir, 'published-tracks.json.bak'), 'utf8'))));
} catch (e) {
  check('registry file valid after SIGTERM flush', false, String(e));
}
rmSync(dataDir, { recursive: true, force: true });

console.log(failures === 0 ? '\nSOAK PASSED' : `\n${failures} FAILED`);
process.exit(failures ? 1 : 0);
