import * as THREE from './vendor/three.module.mjs';

function finish(color, roughness = 0.64, metalness = 0.08) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function roundedOutline(width, depth, radius) {
  const outline = new THREE.Shape();
  const left = -width / 2;
  const right = width / 2;
  const bottom = -depth / 2;
  const top = depth / 2;
  outline.moveTo(left + radius, bottom);
  outline.lineTo(right - radius, bottom);
  outline.quadraticCurveTo(right, bottom, right, bottom + radius);
  outline.lineTo(right, top - radius);
  outline.quadraticCurveTo(right, top, right - radius, top);
  outline.lineTo(left + radius, top);
  outline.quadraticCurveTo(left, top, left, top - radius);
  outline.lineTo(left, bottom + radius);
  outline.quadraticCurveTo(left, bottom, left + radius, bottom);
  outline.closePath();
  return outline;
}

function part(group, geometry, material, x, y, z) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  group.add(mesh);
  return mesh;
}

function slab(group, width, depth, radius, thickness, material, x, y, z) {
  const geometry = new THREE.ExtrudeGeometry(roundedOutline(width, depth, radius), {
    depth: thickness, bevelEnabled: false, curveSegments: 8,
  });
  return part(group, geometry, material, x, y, z);
}

function pill(group, width, depth, material, x, y, z) {
  const radius = Math.min(width, depth) / 2;
  return part(group, new THREE.ShapeGeometry(roundedOutline(width, depth, radius), 7), material, x, y, z);
}

function circle(group, radius, material, x, y, z) {
  return part(group, new THREE.CircleGeometry(radius, 36), material, x, y, z);
}

function stand(group, offsetY, offsetZ, angle = Math.PI / 2) {
  const object = new THREE.Group();
  group.position.set(0, offsetY, offsetZ);
  group.rotation.x = angle;
  object.add(group);
  return object;
}

function card(width, depth, height) {
  const group = new THREE.Group();
  const teal = finish('#238789', 0.75, 0.04);
  const gold = finish('#dec088', 0.42, 0.38);
  const engraving = finish('#8f734e', 0.7, 0.07);
  const pale = finish('#a7e3dc');
  const light = finish('#69bab6');
  slab(group, width, depth, 3.2, height - 0.035, teal, 0, 0, 0);
  slab(group, 13.4, 11.1, 1.7, 0.035, gold, -23.0, 7.5, height - 0.035);
  for (const y of [4.8, 7.5, 10.2]) {
    pill(group, 12.6, 0.22, engraving, -23, y, height);
  }
  for (const x of [-26.5, -19.6]) {
    pill(group, 0.22, 9.8, engraving, x, 7.5, height);
  }
  pill(group, 29, 2.1, pale, -19, -13, height - 0.013);
  pill(group, 18, 1.5, light, -24.5, -18, height - 0.013);
  circle(group, 4.7, pale, 27, -14, height - 0.012);
  circle(group, 4.3, light, 31.5, -14, height - 0.011);
  return stand(group, height / 2, depth / 2);
}

function phone(width, depth, height) {
  const group = new THREE.Group();
  const neutral = finish('#b6bfca', 0.88, 0);
  slab(group, width, depth, 9.3, height - 0.4, neutral, 0, 0, 0);
  slab(group, width - 3.0, depth - 3.0, 8.3, 0.4, neutral, 0, 0, height - 0.4);
  return stand(group, height / 2, depth / 2);
}

function pen(width, depth) {
  const group = new THREE.Group();
  const body = finish('#e9a249', 0.52);
  const grip = finish('#384250', 0.75);
  const cap = finish('#513a38', 0.47);
  const metal = finish('#dac4a1', 0.35, 0.44);
  const tip = finish('#7d8c9d', 0.46, 0.32);
  const radius = width / 2;
  const start = -depth / 2;
  const end = depth / 2;

  function cylinder(low, high, bottom, top, material, facets = 32) {
    return part(group, new THREE.CylinderGeometry(top, bottom, high - low, facets), material, 0, (low + high) / 2, radius);
  }

  cylinder(start, -64.2, 0.45, 3.9, tip);
  cylinder(-64.2, -40, 3.9, 4.05, grip);
  cylinder(-40, 35.5, 4.05, 4.1, body, 12);
  cylinder(35.5, 38.2, 4.1, 4.92, metal);
  cylinder(38.2, 68.8, radius, radius, cap);
  cylinder(68.8, end, radius, 3.6, cap);
  slab(group, 2.4, 24, 1.15, 0.48, metal, 0, 55.5, 9.52);
  return stand(group, -radius, depth / 2, -Math.PI / 2);
}

function sodaCan(width, height) {
  const group = new THREE.Group();
  const red = finish('#d95955', 0.52, 0.17);
  const crimson = finish('#ae4b50', 0.56, 0.15);
  const pale = finish('#efb9a7', 0.59, 0.10);
  const silver = finish('#b7c1cc', 0.38, 0.36);
  const silverDark = finish('#78879a', 0.47, 0.28);
  const opening = finish('#2c3744', 0.74);
  const radius = width / 2;

  function profile(points, material) {
    const geometry = new THREE.LatheGeometry(points.map(([r, z]) => new THREE.Vector2(r, z)), 64);
    geometry.rotateX(Math.PI / 2);
    return part(group, geometry, material, 0, 0, 0);
  }

  profile([[0, 0], [30.8, 0], [31.9, 0.75], [32.3, 2.6], [radius, 4.8]], silverDark);
  profile([[radius, 4.8], [radius, 14.5]], crimson);
  profile([[radius, 14.5], [radius, 18.3]], pale);
  profile([[radius, 18.3], [radius, 104.2], [32.6, 106.8], [30.3, 111.3], [30.3, 113.4]], red);
  profile([[30.3, 112.6], [32.1, 113.35], [32.1, 114.2]], silver);
  const lip = new THREE.TorusGeometry(32, 1, 12, 64);
  part(group, lip, silver, 0, 0, height - 1);
  circle(group, 31.3, silver, 0, 0, height - 1.55);

  const drinkOpening = circle(group, 5.4, opening, 1.1, 15.2, height - 1.53);
  drinkOpening.scale.set(1.31, 0.73, 1);
  const tab = roundedOutline(12.9, 21.2, 4.6);
  const hole = new THREE.Path();
  hole.absellipse(0, -3.1, 3.1, 4.3, Math.PI * 2, 0, true);
  tab.holes.push(hole);
  part(group, new THREE.ShapeGeometry(tab, 14), silverDark, 0, 0.3, height - 0.48);
  circle(group, 1.9, silver, 0, 3.3, height - 0.44);
  return group;
}

export function createReferenceObjects() {
  const frontFacingYaw = Math.PI / 2 - 1;
  const specs = [
    { id: 'bank-card', label: '银行卡', dimensionsText: '8.56 × 5.4 cm', color: '#44a9a9', x: 187, y: -114, width: 85.6, depth: 0.76, height: 53.98, yaw: frontFacingYaw, create: (width, depth, height) => card(width, height, depth) },
    { id: 'phone', label: '手机', dimensionsText: '高 14.76 cm', color: '#b6bfca', x: 202, y: 5, width: 71.6, depth: 7.8, height: 147.6, yaw: frontFacingYaw, create: (width, depth, height) => phone(width, height, depth) },
    { id: 'pen', label: '圆珠笔', dimensionsText: '高 14.5 cm', color: '#e9a249', x: 254, y: 10, width: 10, depth: 10, height: 145, create: (width, _depth, height) => pen(width, height) },
    { id: 'soda-can', label: '330 mL 饮料罐', dimensionsText: 'Ø6.6 × 11.52 cm', color: '#d95955', x: 219, y: 139, width: 66, depth: 66, height: 115.2, create: (width, _depth, height) => sodaCan(width, height) },
  ];
  const group = new THREE.Group();
  group.name = 'reference-objects';
  const items = specs.map(({ id, label, dimensionsText, color, x, y, width, depth, height, yaw = 0, create }) => {
    const object = create(width, depth, height);
    object.name = id;
    object.position.set(x, y, 0);
    object.rotation.z = yaw;
    group.add(object);
    return {
      id, label, dimensionsText, color, width, depth, height, yaw,
      anchor: [x, y, height], center: [x, y, height / 2],
    };
  });
  return { group, items };
}
