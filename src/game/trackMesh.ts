import * as THREE from 'three';
import { Sample, TrackSpline } from '../../shared/spline.js';
import { TrackDefinition } from '../../shared/trackModel.js';
import { buildCarMesh } from './buildCar.js';

const ROAD_HALF = 3.5;
const CURB_HALF = ROAD_HALF + 0.75;

/** Height of the banked road surface at a lateral offset from the centreline.
 *  Pivots on the inside edge so ground-level corners never clip the table. */
function bankY(s: Sample, lateral: number): number {
  const pivot = Math.sign(s.bankAngle) * CURB_HALF;
  return s.y - (lateral - pivot) * Math.tan(s.bankAngle);
}

function woodTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#6b4530'; g.fillRect(0, 0, 512, 512);
  for (let plank = 0; plank < 6; plank++) {
    const y = plank * 86;
    const grad = g.createLinearGradient(0, y, 0, y + 86);
    grad.addColorStop(0, '#7a5138'); grad.addColorStop(0.5, '#6b4530'); grad.addColorStop(1, '#5d3b29');
    g.fillStyle = grad; g.fillRect(0, y, 512, 86);
    g.fillStyle = 'rgba(30,16,8,0.55)'; g.fillRect(0, y + 84, 512, 2);
    // grain strokes
    for (let i = 0; i < 22; i++) {
      g.strokeStyle = `rgba(${40 + Math.random() * 30},${22 + Math.random() * 16},10,${0.12 + Math.random() * 0.16})`;
      g.lineWidth = 1 + Math.random() * 1.6;
      g.beginPath();
      const gy = y + Math.random() * 84;
      g.moveTo(0, gy);
      g.bezierCurveTo(170, gy + (Math.random() * 6 - 3), 340, gy + (Math.random() * 6 - 3), 512, gy);
      g.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function asphaltTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#33353a'; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = `rgba(${Math.random() > 0.5 ? '255,255,255' : '0,0,0'},${Math.random() * 0.07})`;
    g.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  // edge lines
  g.fillStyle = '#e8e4d8'; g.fillRect(4, 0, 5, 256); g.fillRect(247, 0, 5, 256);
  // lane grooves at u≈0.23 / 0.77 → x≈59 / 197
  g.fillStyle = 'rgba(10,10,12,0.85)';
  g.fillRect(55, 0, 7, 256); g.fillRect(194, 0, 7, 256);
  g.fillStyle = 'rgba(255,255,255,0.16)';
  g.fillRect(62, 0, 2, 256); g.fillRect(201, 0, 2, 256);
  // centre dashes
  g.fillStyle = 'rgba(232,228,216,0.75)';
  g.fillRect(124, 16, 8, 90);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function checkerTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 64;
  const g = c.getContext('2d')!;
  const s = 16;
  for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
    g.fillStyle = (x + y) % 2 ? '#141416' : '#f2efe6';
    g.fillRect(x * s, y * s, s, s);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function bannerTexture(text: string): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#191d24'; g.fillRect(0, 0, 1024, 128);
  g.fillStyle = '#e3402e'; g.fillRect(0, 0, 1024, 10); g.fillRect(0, 118, 1024, 10);
  g.font = 'bold 64px system-ui, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = '#ffd9a0';
  g.fillText(text, 512, 66);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export interface TrackScene {
  group: THREE.Group;
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export function buildTrackScene(def: TrackDefinition, spline: TrackSpline): TrackScene {
  const group = new THREE.Group();
  const samples = spline.samples;
  const m = samples.length;
  const stride = 2; // every 1.5 world units

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of samples) {
    minX = Math.min(minX, s.x); maxX = Math.max(maxX, s.x);
    minZ = Math.min(minZ, s.z); maxZ = Math.max(maxZ, s.z);
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  const tableW = (maxX - minX) + 56;
  const tableD = (maxZ - minZ) + 44;

  // ── The wooden table the set sits on (macro-photography diorama) ──
  const wood = woodTexture();
  wood.repeat.set(tableW / 46, tableD / 46);
  const table = new THREE.Mesh(
    new THREE.BoxGeometry(tableW, 3.2, tableD),
    new THREE.MeshStandardMaterial({ map: wood, roughness: 0.75, metalness: 0.05 }),
  );
  table.position.set(cx, -1.6, cz);
  table.receiveShadow = true;
  group.add(table);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(1400, 1400),
    new THREE.MeshStandardMaterial({ color: '#120d09', roughness: 1 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(cx, -14, cz);
  group.add(floor);

  // ── Road ribbon ──
  const roadPos: number[] = [], roadUv: number[] = [], roadIdx: number[] = [];
  let vi = 0;
  for (let i = 0; i < m; i += stride) {
    const s = samples[i];
    const sDist = i * spline.spacing;
    for (const side of [-1, 1]) {
      roadPos.push(s.x + s.px * ROAD_HALF * side, bankY(s, ROAD_HALF * side) + 0.06, s.z + s.pz * ROAD_HALF * side);
      roadUv.push(side < 0 ? 0 : 1, sDist / 7);
    }
    if (vi >= 2) {
      const a = vi - 2, b = vi - 1, cIdx = vi, d = vi + 1;
      roadIdx.push(a, b, cIdx, b, d, cIdx);
    }
    vi += 2;
  }
  // close the loop
  {
    const a = vi - 2, b = vi - 1;
    roadIdx.push(a, b, 0, b, 1, 0);
  }
  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute('position', new THREE.Float32BufferAttribute(roadPos, 3));
  roadGeo.setAttribute('uv', new THREE.Float32BufferAttribute(roadUv, 2));
  roadGeo.setIndex(roadIdx);
  roadGeo.computeVertexNormals();
  const road = new THREE.Mesh(roadGeo, new THREE.MeshStandardMaterial({ map: asphaltTexture(), roughness: 0.55, metalness: 0.08, side: THREE.DoubleSide }));
  road.receiveShadow = true;
  group.add(road);

  // ── Red/white curbs (vertex-coloured strips) ──
  for (const side of [-1, 1]) {
    const pos: number[] = [], col: number[] = [], idx: number[] = [];
    let v2 = 0;
    const red = new THREE.Color('#c93a2c'), white = new THREE.Color('#ece7da');
    for (let i = 0; i < m; i += stride) {
      const s = samples[i];
      const segIndex = Math.floor(i / (stride * 6));
      const cc = segIndex % 2 === 0 ? red : white;
      for (const r of [ROAD_HALF, CURB_HALF]) {
        pos.push(s.x + s.px * r * side, bankY(s, r * side) + 0.03, s.z + s.pz * r * side);
        col.push(cc.r, cc.g, cc.b);
      }
      if (v2 >= 2) {
        const a = v2 - 2, b = v2 - 1, cIdx = v2, d = v2 + 1;
        if (side > 0) idx.push(a, b, cIdx, b, d, cIdx); else idx.push(a, cIdx, b, b, cIdx, d);
      }
      v2 += 2;
    }
    idx.push(v2 - 2, 0, v2 - 1, v2 - 1, 0, 1);
    const g2 = new THREE.BufferGeometry();
    g2.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g2.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g2.setIndex(idx);
    g2.computeVertexNormals();
    const mesh = new THREE.Mesh(g2, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, side: THREE.DoubleSide }));
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // ── Edge skirts: give the ribbon thickness so elevated/banked sections
  // read as solid plastic track instead of a vanishingly thin sheet. ──
  for (const side of [-1, 1]) {
    const pos: number[] = [], idx: number[] = [];
    let v3 = 0;
    for (let i = 0; i < m; i += stride) {
      const s = samples[i];
      const topY = bankY(s, CURB_HALF * side) + 0.02;
      const ex = s.x + s.px * CURB_HALF * side;
      const ez = s.z + s.pz * CURB_HALF * side;
      // Near the table the skirt reaches the tabletop (banked outer edges
      // would otherwise float); elevated sections keep a fixed 0.55 depth.
      const groundBlend = Math.min(1, Math.max(0, (s.y - 0.3) / 0.6));
      const bottomY = 0.02 * (1 - groundBlend) + (topY - 0.55) * groundBlend;
      pos.push(ex, topY, ez, ex, bottomY, ez);
      if (v3 >= 2) {
        const a = v3 - 2, b = v3 - 1, cIdx = v3, d = v3 + 1;
        if (side > 0) idx.push(a, b, cIdx, b, d, cIdx); else idx.push(a, cIdx, b, b, cIdx, d);
      }
      v3 += 2;
    }
    idx.push(v3 - 2, 0, v3 - 1, v3 - 1, 0, 1);
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    sg.setIndex(idx);
    sg.computeVertexNormals();
    const skirt = new THREE.Mesh(sg, new THREE.MeshStandardMaterial({ color: '#24262a', roughness: 0.85, side: THREE.DoubleSide }));
    skirt.castShadow = true;
    group.add(skirt);
  }

  // ── Start/finish line + gantry ── (just before s=0, at the tail of the starting straight)
  const s0 = spline.sampleAt(spline.length - 1.5);
  const heading0 = Math.atan2(s0.tx, s0.tz);
  const line = new THREE.Mesh(
    new THREE.PlaneGeometry(ROAD_HALF * 2, 2.2),
    new THREE.MeshBasicMaterial({ map: checkerTexture() }),
  );
  line.rotation.set(-Math.PI / 2, 0, 0);
  line.rotation.z = 0;
  const lineHolder = new THREE.Group();
  lineHolder.position.set(s0.x, s0.y + 0.13, s0.z);
  lineHolder.rotation.order = 'YXZ';
  lineHolder.rotation.y = heading0;
  lineHolder.rotation.z = s0.bankAngle;
  lineHolder.add(line);
  group.add(lineHolder);

  const gantry = new THREE.Group();
  const postMat = new THREE.MeshStandardMaterial({ color: '#2b2f36', roughness: 0.5, metalness: 0.6 });
  for (const sx of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.5, 7.5, 0.5), postMat);
    post.position.set(sx * (ROAD_HALF + 1.4), 3.75, 0);
    post.castShadow = true;
    gantry.add(post);
  }
  const banner = new THREE.Mesh(
    new THREE.BoxGeometry((ROAD_HALF + 1.4) * 2, 1.6, 0.3),
    new THREE.MeshStandardMaterial({ map: bannerTexture('★ APEX SLOTS ★'), roughness: 0.6 }),
  );
  banner.position.y = 7.2;
  banner.castShadow = true;
  gantry.add(banner);
  gantry.position.set(s0.x, s0.y, s0.z);
  gantry.rotation.y = heading0;
  group.add(gantry);

  // ── Spectator box(es) beside the start/finish straight ──
  // Placed on each side independently, only where the footprint does not
  // overlay any other part of the track (samples near the start segment
  // itself don't count — every stand is next to the road by design).
  const buildSpectatorBox = (): THREE.Group => {
    const g = new THREE.Group();
    const crowdCols = ['#c9452e', '#2e7fe3', '#f2b705', '#37b24d', '#e8e4d8', '#9b59d0', '#ff7a1a'];
    const base = new THREE.Mesh(new THREE.BoxGeometry(13.6, 0.35, 5.6), new THREE.MeshStandardMaterial({ color: '#4a4238', roughness: 0.9 }));
    base.position.set(0, 0.17, -1.2);
    base.castShadow = true; base.receiveShadow = true;
    g.add(base);
    const tierCols = ['#7a4a2c', '#8a5636', '#6e4025'];
    for (let t = 0; t < 3; t++) {
      const tier = new THREE.Mesh(new THREE.BoxGeometry(13, 1.05, 1.7), new THREE.MeshStandardMaterial({ color: tierCols[t], roughness: 0.85 }));
      tier.position.set(0, 0.85 + t * 1.05, 0.4 - t * 1.55);
      tier.castShadow = true; tier.receiveShadow = true;
      g.add(tier);
      for (let c = 0; c < 9; c++) {
        const person = new THREE.Mesh(
          new THREE.BoxGeometry(0.5, 0.95, 0.45),
          new THREE.MeshStandardMaterial({ color: crowdCols[(t * 9 + c) % crowdCols.length], roughness: 0.9 }),
        );
        person.position.set(-5.4 + c * 1.35 + ((t + c) % 2) * 0.3, 1.38 + t * 1.05 + 0.47, 0.4 - t * 1.55);
        g.add(person);
      }
    }
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(13, 3.4, 0.5), new THREE.MeshStandardMaterial({ color: '#5d3b29', roughness: 0.85 }));
    backWall.position.set(0, 1.7, -3.55);
    backWall.castShadow = true;
    g.add(backWall);
    const postMat = new THREE.MeshStandardMaterial({ color: '#23262b', roughness: 0.5, metalness: 0.6 });
    for (const px of [-6.2, 6.2]) {
      for (const pz of [0.9, -3.3]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 5.6, 8), postMat);
        post.position.set(px, 2.8, pz);
        post.castShadow = true;
        g.add(post);
      }
    }
    const roof = new THREE.Mesh(
      new THREE.BoxGeometry(14, 0.3, 5.8),
      new THREE.MeshStandardMaterial({ color: '#31435c', roughness: 0.6 }),
    );
    roof.position.set(0, 5.65, -1.2);
    roof.rotation.x = -0.07;
    roof.castShadow = true;
    g.add(roof);
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(9, 1.05, 0.15),
      new THREE.MeshStandardMaterial({ map: bannerTexture('★ SPECTATORS ★'), roughness: 0.7 }),
    );
    sign.position.set(0, 4.85, 0.85);
    g.add(sign);
    return g;
  };
  {
    const startSmp = spline.sampleAt(spline.length - 8);
    const startIdx = Math.round((spline.length - 8) / spline.spacing);
    for (const side of [-1, 1]) {
      const px = startSmp.x + startSmp.px * side * (ROAD_HALF + 4.3);
      const pz = startSmp.z + startSmp.pz * side * (ROAD_HALF + 4.3);
      if (px < minX - 24 || px > maxX + 24 || pz < minZ - 19 || pz > maxZ + 19) continue; // off the table
      let blocked = false;
      for (let idx = 0; idx < m && !blocked; idx += 3) {
        const circIdx = Math.min(Math.abs(idx - startIdx), m - Math.abs(idx - startIdx));
        if (circIdx <= 36) continue; // the start segment itself
        const o = samples[idx];
        if (Math.hypot(o.x - px, o.z - pz) < 9) blocked = true;
      }
      if (blocked) continue;
      const box = buildSpectatorBox();
      box.position.set(px, 0, pz);
      box.rotation.y = Math.atan2(-startSmp.px * side, -startSmp.pz * side);
      group.add(box);
    }
  }

  // ── Paddock: parked cars beside the start straight (only where the
  // footprint is clear of every strand of track). ──
  {
    const parkedCols = ['#e3402e', '#2e7fe3', '#f2b705', '#37b24d'];
    const parkedBodies = ['studio-gt', 'dtm', 'groupc', 'classic-f1'];
    for (let k = 0; k < 4; k++) {
      const sDistKm = spline.length - 15 + k * 4.6; // beside the starting straight, before the line
      const s = spline.sampleAt(sDistKm);
      const lat = -(ROAD_HALF + 3.1); // left of the start straight, on the table
      const px = s.x + s.px * lat;
      const pz = s.z + s.pz * lat;
      if (px < minX - 22 || px > maxX + 22 || pz < minZ - 17 || pz > maxZ + 17) continue;
      let blocked = false;
      for (let idx = 0; idx < m && !blocked; idx += 3) {
        const o = samples[idx];
        if (Math.hypot(o.x - px, o.z - pz) < 6.2) blocked = true;
      }
      if (blocked) continue;
      const parked = buildCarMesh(parkedBodies[k], parkedCols[k], k + 1);
      parked.group.position.set(px, 0.02, pz);
      parked.group.rotation.y = Math.atan2(s.tx, s.tz);
      group.add(parked.group);
    }
  }

  // ── Lane-changer chevrons + pit tinting ──
  const chevMat = new THREE.MeshBasicMaterial({ color: '#f2b705', transparent: true, opacity: 0.75, side: THREE.DoubleSide });
  const pitMat = new THREE.MeshBasicMaterial({ color: '#2e9be3', transparent: true, opacity: 0.22, side: THREE.DoubleSide });
  spline.laneZones.forEach((z) => {
    const len = zoneLength(z, spline.length);
    for (let d = 1; d < len - 1; d += 2.2) {
      const s = spline.sampleAt(mod(z.start + d, spline.length));
      const pl = new THREE.Mesh(new THREE.PlaneGeometry(ROAD_HALF * 2 - 0.6, 1.1), chevMat);
      pl.rotation.x = -Math.PI / 2;
      const holder = new THREE.Group();
      holder.position.set(s.x, bankY(s, 0) + 0.12, s.z);
      holder.rotation.order = 'YXZ';
      holder.rotation.y = Math.atan2(s.tx, s.tz);
      holder.rotation.z = s.bankAngle;
      holder.add(pl);
      group.add(holder);
    }
  });
  spline.pitZones.forEach((z) => {
    const len = zoneLength(z, spline.length);
    for (let d = 0; d < len; d += 1.5) {
      const s = spline.sampleAt(mod(z.start + d, spline.length));
      const pl = new THREE.Mesh(new THREE.PlaneGeometry(ROAD_HALF * 2, 1.5), pitMat);
      pl.rotation.x = -Math.PI / 2;
      const holder = new THREE.Group();
      holder.position.set(s.x, bankY(s, 0) + 0.1, s.z);
      holder.rotation.order = 'YXZ';
      holder.rotation.y = Math.atan2(s.tx, s.tz);
      holder.rotation.z = s.bankAngle;
      holder.add(pl);
      group.add(holder);
    }
  });

  // ── Elevation supports (skipped where a pillar would land on the track below) ──
  const supportMat = new THREE.MeshStandardMaterial({ color: '#4a4238', roughness: 0.9 });
  const pillarBlocked = (px: number, pz: number, topY: number): boolean => {
    for (let j = 0; j < m; j += 3) {
      const o = samples[j];
      if (o.y >= topY - 1.2) continue; // same deck level — pillar belongs under it
      const dx = o.x - px, dz = o.z - pz;
      if (dx * dx + dz * dz < 27) return true; // within ~5.2 of the lower road
    }
    return false;
  };
  for (let i = 0; i < m; i += 14) {
    const s = samples[i];
    if (s.y < 1.2) continue;
    for (const side of [-1, 1]) {
      const h = s.y;
      const px = s.x + s.px * (ROAD_HALF - 0.4) * side;
      const pz = s.z + s.pz * (ROAD_HALF - 0.4) * side;
      if (pillarBlocked(px, pz, h)) continue;
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.45, h, 8), supportMat);
      pillar.position.set(px, h / 2, pz);
      pillar.castShadow = true;
      group.add(pillar);
    }
  }

  // ── Diorama dressing: lamp, mug, books, trees (deterministic scatter) ──
  const lamp = new THREE.Group();
  const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 17, 10), new THREE.MeshStandardMaterial({ color: '#23262b', metalness: 0.7, roughness: 0.4 }));
  lampPole.position.y = 8.5;
  const shade = new THREE.Mesh(new THREE.ConeGeometry(3.4, 3, 20, 1, true), new THREE.MeshStandardMaterial({ color: '#24382e', roughness: 0.5, side: THREE.DoubleSide }));
  shade.position.y = 17.5;
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.85, 12, 10), new THREE.MeshBasicMaterial({ color: '#ffd9a0' }));
  bulb.position.y = 16.6;
  lamp.add(lampPole, shade, bulb);
  lamp.position.set(minX - 13, 0, minZ - 9);
  group.add(lamp);

  // coffee mug
  const mug = new THREE.Group();
  const cup = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.3, 2.6, 18), new THREE.MeshStandardMaterial({ color: '#b8452e', roughness: 0.35 }));
  cup.position.y = 1.3; cup.castShadow = true;
  const coffee = new THREE.Mesh(new THREE.CircleGeometry(1.35, 18), new THREE.MeshStandardMaterial({ color: '#2a1608', roughness: 0.25 }));
  coffee.rotation.x = -Math.PI / 2; coffee.position.y = 2.45;
  mug.add(cup, coffee);
  mug.position.set(maxX + 9, 0, maxZ - 6);
  group.add(mug);

  // stacked books
  const bookCols = ['#274156', '#6e2b20', '#2e4a34'];
  bookCols.forEach((col, i) => {
    const b = new THREE.Mesh(new THREE.BoxGeometry(11 - i, 1.1, 8 - i * 0.7), new THREE.MeshStandardMaterial({ color: col, roughness: 0.8 }));
    b.position.set(minX - 12 + i * 0.4, 0.55 + i * 1.12, maxZ + 7);
    b.rotation.y = i * 0.16;
    b.castShadow = true; b.receiveShadow = true;
    group.add(b);
  });

  // miniature trees scattered off-track (seeded by index for stability)
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#4a3220', roughness: 1 });
  const leafMats = ['#3d6b34', '#4d7d3a', '#597a2e'].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 }));
  let rngState = 42;
  const rand = () => { rngState = (rngState * 1103515245 + 12345) & 0x7fffffff; return rngState / 0x7fffffff; };
  for (let i = 0; i < m; i += 16) {
    if (rand() < 0.45) continue;
    const s = samples[i];
    const side = rand() > 0.5 ? 1 : -1;
    const off = ROAD_HALF + 2.5 + rand() * 5;
    const x = s.x + s.px * off * side, z = s.z + s.pz * off * side;
    if (x < minX - 2 || x > maxX + 2 || z < minZ - 2 || z > maxZ + 2) continue;
    // Keep well clear of the road at ANY height (trees sit on the table,
    // never on an elevated deck or under a bridge).
    let ok = true;
    for (let j = 0; j < m && ok; j += 4) {
      const o = samples[j];
      if (Math.hypot(o.x - x, o.z - z) < 6.5) ok = false;
    }
    if (!ok) continue;
    const tree = new THREE.Group();
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.2, 1.1, 6), trunkMat);
    trunk.position.y = 0.55;
    const h = 1.6 + rand() * 1.3;
    const cone = new THREE.Mesh(new THREE.ConeGeometry(h * 0.55, h * 1.7, 8), leafMats[i % 3]);
    cone.position.y = 1 + h * 0.8;
    cone.castShadow = true;
    tree.add(trunk, cone);
    tree.position.set(x, 0, z); // always rooted on the table
    group.add(tree);
  }

  // Banked-curve tinting (extra-grip zones)
  const bankedMat = new THREE.MeshBasicMaterial({ color: '#37b24d', transparent: true, opacity: 0.16, side: THREE.DoubleSide });
  spline.bankedZones.forEach((z) => {
    const len = zoneLength(z, spline.length);
    for (let d = 0; d < len; d += 1.5) {
      const s = spline.sampleAt(mod(z.start + d, spline.length));
      const pl = new THREE.Mesh(new THREE.PlaneGeometry(ROAD_HALF * 2, 1.5), bankedMat);
      pl.rotation.x = -Math.PI / 2;
      const holder = new THREE.Group();
      holder.position.set(s.x, bankY(s, 0) + 0.09, s.z);
      holder.rotation.order = 'YXZ';
      holder.rotation.y = Math.atan2(s.tx, s.tz);
      holder.rotation.z = s.bankAngle;
      holder.add(pl);
      group.add(holder);
    }
  });

  return { group, bounds: { minX, maxX, minZ, maxZ } };
}

function mod(a: number, n: number) { return ((a % n) + n) % n; }
function zoneLength(z: { start: number; end: number }, L: number) {
  return z.start <= z.end ? z.end - z.start : L - z.start + z.end;
}
