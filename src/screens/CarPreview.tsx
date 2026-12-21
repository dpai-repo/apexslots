import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { buildCarMesh } from '../game/buildCar.js';

/** Small rotating shelf preview used by the Garage and Lobby car select (spec §7 rack). */
export default function CarPreview({ body, color, number = 1, height = 170 }: { body: string; color: string; number?: number; height?: number }) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1.6, 0.1, 100);
    camera.position.set(5.2, 3.1, 6.4);
    camera.lookAt(0, 0.7, 0);

    scene.add(new THREE.HemisphereLight('#ffdcb0', '#241408', 0.9));
    const key = new THREE.SpotLight('#ffd9a0', 260, 60, Math.PI / 3.4, 0.5, 1.8);
    key.position.set(4, 9, 4);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    scene.add(key);
    const rim = new THREE.PointLight('#7fb2ff', 60, 30, 1.8);
    rim.position.set(-6, 3, -4);
    scene.add(rim);

    // display shelf plank
    const shelf = new THREE.Mesh(
      new THREE.BoxGeometry(7.4, 0.35, 5.2),
      new THREE.MeshStandardMaterial({ color: '#5d3b29', roughness: 0.7 }),
    );
    shelf.position.y = -0.18;
    shelf.receiveShadow = true;
    scene.add(shelf);

    const car = buildCarMesh(body, color, number);
    car.group.position.y = 0.02;
    scene.add(car.group);
    const turntable = new THREE.Group();
    // rotate around car by spinning the car itself
    let raf = 0;
    const resize = () => {
      const w = mount.clientWidth || 1, h = mount.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    const loop = () => {
      raf = requestAnimationFrame(loop);
      car.group.rotation.y += 0.006;
      renderer.render(scene, camera);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      // Material.dispose() does not dispose textures — collect maps
      // (shared ones once) or every preview remount leaks GPU textures.
      const textures = new Set<THREE.Texture>();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
        for (const x of mats) {
          const map = (x as { map?: THREE.Texture | null }).map;
          if (map) textures.add(map);
          x.dispose();
        }
      });
      textures.forEach((t) => t.dispose());
      renderer.dispose();
      renderer.domElement.remove();
      void turntable;
    };
  }, [body, color, number]);

  return <div ref={mountRef} style={{ width: '100%', height }} />;
}
