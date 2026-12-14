import * as THREE from 'three';

export interface CarVisual {
  group: THREE.Group;
  wheels: THREE.Group[]; // spin these around their local X
  frontAxles: THREE.Group[];
}

/** Build a stylised ~1:32 slot car. Forward is +Z, up is +Y. */
export function buildCarMesh(bodyId: string, color: string, number: number, ghost = false): CarVisual {
  const group = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({
    color, roughness: ghost ? 0.4 : 0.35, metalness: ghost ? 0 : 0.25,
    transparent: ghost, opacity: ghost ? 0.35 : 1,
    emissive: ghost ? new THREE.Color('#35d5ff') : new THREE.Color('#000000'),
    emissiveIntensity: ghost ? 0.7 : 0,
  });
  const dark = new THREE.MeshStandardMaterial({ color: ghost ? '#35d5ff' : '#15181c', roughness: 0.6, metalness: 0.3, transparent: ghost, opacity: ghost ? 0.35 : 1 });
  const chrome = new THREE.MeshStandardMaterial({ color: ghost ? '#bffbff' : '#cfd6dd', roughness: 0.25, metalness: 0.9, transparent: ghost, opacity: ghost ? 0.35 : 1 });
  const glass = new THREE.MeshStandardMaterial({ color: ghost ? '#35d5ff' : '#101820', roughness: 0.15, metalness: 0.6, transparent: ghost, opacity: ghost ? 0.45 : 1 });
  const tyre = new THREE.MeshStandardMaterial({ color: '#0c0c0d', roughness: 0.95, transparent: ghost, opacity: ghost ? 0.35 : 1 });

  const box = (w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material, rx = 0) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z); m.rotation.x = rx; m.castShadow = !ghost; m.receiveShadow = false;
    group.add(m); return m;
  };

  const isF1 = bodyId === 'classic-f1';
  const isGroupC = bodyId === 'groupc';
  const isDtm = bodyId === 'dtm';
  const isConcept = bodyId === 'vortex';

  // Chassis + guide pin (the pin that rides in the slot!)
  box(1.5, 0.18, 3.7, 0, 0.22, 0, dark);
  box(0.16, 0.3, 0.5, 0, 0.2, 1.75, dark);

  if (isF1) {
    box(0.85, 0.42, 3.2, 0, 0.5, 0.1, paint);                    // spine
    box(0.55, 0.3, 1.5, 0, 0.42, 1.7, paint);                    // nose
    box(1.7, 0.1, 0.45, 0, 0.95, -1.7, paint);                   // rear wing
    box(0.8, 0.5, 0.35, 0, 0.8, -1.62, dark);
    const cowl = new THREE.Mesh(new THREE.SphereGeometry(0.42, 14, 10), paint);
    cowl.scale.set(0.72, 0.62, 1.7); cowl.position.set(0, 0.72, -0.35); cowl.castShadow = !ghost; group.add(cowl);
  } else if (isGroupC) {
    box(1.75, 0.4, 3.9, 0, 0.48, 0, paint, -0.06);               // wedge body
    box(1.8, 0.12, 0.5, 0, 0.85, -1.85, paint);                  // rear wing
    box(0.1, 0.4, 0.3, -0.6, 0.65, -1.8, dark); box(0.1, 0.4, 0.3, 0.6, 0.65, -1.8, dark);
    const canopy = new THREE.Mesh(new THREE.SphereGeometry(0.62, 16, 12), glass);
    canopy.scale.set(0.95, 0.55, 1.9); canopy.position.set(0, 0.68, 0.25); canopy.castShadow = !ghost; group.add(canopy);
  } else if (isDtm) {
    box(1.8, 0.55, 3.9, 0, 0.52, 0, paint);                      // boxy body
    box(1.6, 0.5, 1.9, 0, 0.95, -0.2, paint);                    // cabin
    box(1.65, 0.35, 1.7, 0, 0.98, -0.2, glass);                  // glasshouse band
    box(1.85, 0.1, 0.5, 0, 1.05, -1.95, dark);                   // rear wing
    box(1.85, 0.22, 0.3, 0, 0.3, 1.95, dark);                    // splitter
  } else if (isConcept) {
    box(1.7, 0.38, 4.0, 0, 0.5, 0, paint, -0.05);
    // Wedge nose: sloped panel sweeping down from the body to a front splitter.
    box(1.5, 0.16, 1.7, 0, 0.45, 2.3, paint, 0.3);
    box(1.62, 0.09, 0.5, 0, 0.22, 3.15, dark);
    box(0.5, 0.07, 0.35, -0.95, 0.35, 2.6, paint, 0.15); // canards
    box(0.5, 0.07, 0.35, 0.95, 0.35, 2.6, paint, 0.15);
    box(1.9, 0.16, 0.4, 0, 0.95, -1.95, paint);                  // blade wing
    const canopy = new THREE.Mesh(new THREE.SphereGeometry(0.55, 16, 12), glass);
    canopy.scale.set(0.9, 0.5, 1.8); canopy.position.set(0, 0.66, 0.15); group.add(canopy);
    const glowMat = new THREE.MeshBasicMaterial({ color: '#57f7ff', transparent: ghost, opacity: ghost ? 0.3 : 0.95 });
    const glow = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.07, 3.6), glowMat);
    glow.position.set(0, 0.3, 0); group.add(glow);
    const fin = box(0.08, 0.45, 1.1, 0, 0.85, -1.15, paint, -0.35);
    void fin;
  } else {
    // Studio GT (starter)
    box(1.7, 0.5, 3.8, 0, 0.52, 0, paint);
    box(1.45, 0.45, 1.8, 0, 0.92, -0.25, glass);
    box(1.72, 0.09, 0.4, 0, 0.85, -1.9, dark);
  }

  // Racing stripe
  const stripe = new THREE.MeshStandardMaterial({ color: ghost ? '#bffbff' : '#f5f2ea', roughness: 0.4, transparent: ghost, opacity: ghost ? 0.35 : 1 });
  box(0.34, 0.04, isF1 ? 2.6 : 3.5, 0, isGroupC || isConcept ? 0.72 : 0.79, isF1 ? 0 : 0.05, stripe);

  // Number roundel on the sides + roof
  const numTex = makeNumberTexture(number);
  const numMat = new THREE.MeshBasicMaterial({ map: numTex, transparent: true, opacity: ghost ? 0.3 : 1 });
  for (const sx of [-1, 1]) {
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.85, 0.5), numMat);
    plate.position.set(sx * 0.9, 0.55, -0.2);
    plate.rotation.y = sx > 0 ? Math.PI / 2 : -Math.PI / 2;
    group.add(plate);
  }

  // Headlights
  const hl = new THREE.MeshBasicMaterial({ color: ghost ? '#bffbff' : '#ffe9a8' });
  for (const sx of [-0.55, 0.55]) {
    const lamp = new THREE.Mesh(new THREE.CircleGeometry(0.12, 10), hl);
    lamp.position.set(sx, 0.52, isF1 ? 2.05 : 1.96);
    group.add(lamp);
  }

  // Wheels (fronts steer a touch by putting them in axle groups)
  const wheels: THREE.Group[] = [];
  const frontAxles: THREE.Group[] = [];
  const wheelGeo = new THREE.CylinderGeometry(0.4, 0.4, 0.3, 18);
  const hubGeo = new THREE.CylinderGeometry(0.18, 0.18, 0.32, 12);
  const mkWheel = (x: number, z: number, big: boolean) => {
    const pivot = new THREE.Group();
    pivot.position.set(x, big ? 0.46 : 0.4, z);
    const spin = new THREE.Group();
    const w = new THREE.Mesh(wheelGeo, tyre);
    w.rotation.z = Math.PI / 2; w.scale.setScalar(big ? 1.18 : 1); w.castShadow = !ghost;
    const hub = new THREE.Mesh(hubGeo, chrome);
    hub.rotation.z = Math.PI / 2; hub.scale.setScalar(big ? 1.18 : 1);
    spin.add(w, hub);
    pivot.add(spin);
    group.add(pivot);
    wheels.push(spin);
    return pivot;
  };
  const fl = mkWheel(-0.85, 1.3, isF1); const fr = mkWheel(0.85, 1.3, isF1);
  mkWheel(-0.85, -1.3, isF1); mkWheel(0.85, -1.3, isF1);
  frontAxles.push(fl, fr);

  return { group, wheels, frontAxles };
}

function makeNumberTexture(n: number): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#f5f2ea';
  g.beginPath(); g.arc(64, 64, 58, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#22252b'; g.lineWidth = 6; g.stroke();
  g.fillStyle = '#22252b';
  g.font = 'bold 68px system-ui, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(String(n), 64, 68);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}
