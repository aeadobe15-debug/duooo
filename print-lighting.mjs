import {
  DirectionalLight,
  HemisphereLight,
  Mesh,
  PCFShadowMap,
  PlaneGeometry,
  ShadowMaterial,
} from './vendor/three.module.mjs';

export function installPrintLighting(scene, renderer, { width = 260, depth = 260, height = 300 } = {}) {
  const extent = Math.max(width, depth, height);
  const ambient = new HemisphereLight(0xe5eeff, 0x5d6573, 0.86);
  const key = new DirectionalLight(0xfff2e4, 2.65);
  const fill = new DirectionalLight(0xcddfff, 0.62);
  const rim = new DirectionalLight(0xf1f5ff, 1.05);

  key.target.position.set(width * 0.19, 0, height * 0.19);
  key.position.copy(key.target.position).add({ x: -width * 0.95, y: -depth * 0.77, z: height * 0.93 });
  fill.position.set(width * 0.95, -depth * 0.40, height * 0.42);
  rim.position.set(width * 0.30, depth * 1.1, height * 0.84);
  scene.add(ambient, key, key.target, fill, rim);

  let ground = null;
  function invalidateShadows() {
    if (renderer) renderer.shadowMap.needsUpdate = true;
  }

  if (renderer) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    // The key stays in world space, so camera movement can reuse its shadow map.
    renderer.shadowMap.autoUpdate = false;
    invalidateShadows();

    key.castShadow = true;
    const mapSize = Math.min(1024, renderer.capabilities.maxTextureSize);
    key.shadow.mapSize.set(mapSize, mapSize);
    key.shadow.radius = 3.2;
    key.shadow.bias = -0.00015;
    key.shadow.normalBias = 0.24;
    const side = Math.max(width * 1.62, depth * 1.35, height * 1.20);
    const camera = key.shadow.camera;
    camera.left = camera.bottom = -side;
    camera.right = camera.top = side;
    camera.near = extent * 0.004;
    camera.far = key.position.distanceTo(key.target.position) + side * 1.45;
    camera.updateProjectionMatrix();

    ground = new Mesh(
      new PlaneGeometry(extent * 5, extent * 5),
      new ShadowMaterial({ color: 0x02070d, opacity: 0.56, depthWrite: false, toneMapped: false }),
    );
    ground.position.z = -0.09;
    ground.renderOrder = -1;
    ground.receiveShadow = true;
    scene.add(ground);
  }

  return { ground, key, invalidateShadows };
}
