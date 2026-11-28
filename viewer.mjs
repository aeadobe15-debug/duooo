import * as THREE from './vendor/three.module.mjs';
import { gunzipSync, strFromU8, unzipSync } from './vendor/fflate.mjs';
import { estimateWallThickness } from './mesh-checks.mjs';
import { createReferenceObjects } from './reference-objects.mjs';
import { createPrintSurface } from './print-surface.mjs';
import { installPrintLighting } from './print-lighting.mjs';
import { generateGridSupports, generateTreeSupports } from './print-supports.mjs';

const maxTriangles = 500_000;
const previewByteBudget = 64 * 1024 * 1024;
const unitFactors = new Map([
  ['micron', 0.001], ['millimeter', 1], ['centimeter', 10],
  ['inch', 25.4], ['foot', 304.8], ['meter', 1000],
]);

function makeGeometry(positions, indices) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (indices) geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function previewUnavailable() {
  const error = new Error('此模型需要人工预览，仍可提交原文件。');
  error.code = 'PREVIEW_UNAVAILABLE';
  return error;
}

function verifyPreviewHeader(buffer, fileSize, extension) {
  const bytes = new Uint8Array(buffer);
  if (extension === '3mf') {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4) return;
    throw new Error('文件内容无法识别为 3MF。');
  }
  const faceCount = buffer.byteLength >= 84 ? new DataView(buffer).getUint32(80, true) : 0;
  if (faceCount && 84 + faceCount * 50 <= fileSize) return;
  if (/^\s*solid\b/i.test(new TextDecoder().decode(bytes))) return;
  throw new Error('文件内容无法识别为 STL。');
}

export function readStl(buffer) {
  const bytes = new DataView(buffer);
  const faceCount = buffer.byteLength >= 84 ? bytes.getUint32(80, true) : 0;
  const binaryLength = 84 + faceCount * 50;
  const startsWithSolid = /^\s*solid\b/i.test(new TextDecoder().decode(buffer.slice(0, 128)));
  if (faceCount && binaryLength <= buffer.byteLength && (binaryLength === buffer.byteLength || !startsWithSolid)) {
    if (faceCount > maxTriangles) throw previewUnavailable();
    const positions = new Float32Array(faceCount * 9);
    for (let face = 0; face < faceCount; face++) {
      const vertices = 96 + face * 50;
      for (let coord = 0; coord < 9; coord++) positions[face * 9 + coord] = bytes.getFloat32(vertices + 4 * coord, true);
    }
    return makeGeometry(positions);
  }

  const source = new TextDecoder().decode(buffer);
  if (!/^\s*solid\b/i.test(source)) throw new Error('STL 文件无法读取，请重新导出。');
  const number = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
  const vertex = new RegExp('\\bvertex\\s+(' + number + ')\\s+(' + number + ')\\s+(' + number + ')', 'gi');
  const positions = [];
  for (const match of source.matchAll(vertex)) {
    positions.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (positions.length > maxTriangles * 9) throw previewUnavailable();
  }
  if (!positions.length || positions.length % 9) throw new Error('STL 文件中没有完整的三角面。');
  return makeGeometry(positions);
}

function elements(parent, name) {
  return Array.from(parent.children).filter((node) => node.localName === name);
}

function attr(element, name) {
  return element.getAttribute(name);
}

function parseXml(bytes) {
  const xml = new DOMParser().parseFromString(strFromU8(bytes), 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('3MF 包含无法解析的文件。');
  return xml.documentElement;
}

function modelPath(rawPath, parent = '') {
  const absolute = new URL(rawPath, 'https://package.local/' + parent);
  return decodeURIComponent(absolute.pathname).slice(1).toLowerCase();
}

function componentPath(element, parent) {
  const path = Array.from(element.attributes).find((item) => item.localName === 'path')?.value;
  return path ? modelPath(path, parent) : parent;
}

function transformOf(element) {
  const transform = attr(element, 'transform');
  if (!transform) return new THREE.Matrix4();
  const a = transform.trim().split(/\s+/).map(Number);
  if (a.length !== 12 || a.some((n) => !Number.isFinite(n))) throw new Error('模型变换参数无效。');
  return new THREE.Matrix4().set(
    a[0], a[3], a[6], a[9],
    a[1], a[4], a[7], a[10],
    a[2], a[5], a[8], a[11],
    0, 0, 0, 1,
  );
}

export function read3mf(buffer) {
  let totalInflated = 0;
  const files = unzipSync(new Uint8Array(buffer), {
    filter({ name, originalSize }) {
      if (!/\.model$|^_rels\/\.rels$/i.test(name)) return false;
      totalInflated += originalSize;
      if (totalInflated > 96 * 1024 * 1024) throw previewUnavailable();
      return true;
    },
  });
  const entries = new Map(Object.entries(files).map(([key, data]) => [key.toLowerCase(), data]));
  const paths = Array.from(entries.keys()).filter((key) => key.endsWith('.model'));
  if (!paths.length) throw new Error('3MF 中没有可读的模型。');

  const rels = entries.get('_rels/.rels');
  const relationship = rels && elements(parseXml(rels), 'Relationship')
    .find((item) => /\/3dmodel$/i.test(attr(item, 'Type')));
  const rootPath = relationship ? modelPath(attr(relationship, 'Target'))
    : paths.find((path) => path === '3d/3dmodel.model') || paths[0];
  const models = new Map();

  function getModel(path) {
    if (models.has(path)) return models.get(path);
    if (!entries.has(path)) throw new Error('3MF 缺少关联部件。');
    const xml = parseXml(entries.get(path));
    const unit = attr(xml, 'unit') || 'millimeter';
    if (!unitFactors.has(unit)) throw new Error('3MF 使用了无法识别的尺寸单位。');
    const resources = elements(xml, 'resources')[0];
    const objects = new Map((resources ? elements(resources, 'object') : [])
      .map((item) => [attr(item, 'id'), item]));
    const model = { objects, build: elements(xml, 'build')[0], mm: unitFactors.get(unit) };
    models.set(path, model);
    return model;
  }

  const positions = [];
  const vertex = new THREE.Vector3();
  const first = getModel(rootPath);
  const rootTransform = new THREE.Matrix4().makeScale(first.mm, first.mm, first.mm);
  const ancestry = new Set();

  function appendObject(path, id, transform) {
    const key = path + '#' + id;
    if (ancestry.has(key) || ancestry.size > 35) throw new Error('3MF 的部件引用无法展开。');
    ancestry.add(key);
    const object = getModel(path).objects.get(id);
    if (!object) throw new Error('3MF 的部件定义不完整。');
    const mesh = elements(object, 'mesh')[0];
    if (mesh) {
      const vertexGroup = elements(mesh, 'vertices')[0];
      const triangleGroup = elements(mesh, 'triangles')[0];
      if (!vertexGroup || !triangleGroup) throw new Error('3MF 网格缺少顶点或三角面。');
      const vertices = elements(vertexGroup, 'vertex');
      const faces = elements(triangleGroup, 'triangle');
      if (positions.length / 9 + faces.length > maxTriangles) throw previewUnavailable();
      const result = new Float64Array(vertices.length * 3);
      vertices.forEach((item, index) => {
        vertex.set(Number(attr(item, 'x')), Number(attr(item, 'y')), Number(attr(item, 'z'))).applyMatrix4(transform);
        vertex.toArray(result, index * 3);
      });
      const reversed = transform.determinant() < 0;
      const order = reversed ? ['v1', 'v3', 'v2'] : ['v1', 'v2', 'v3'];
      for (const face of faces) {
        for (const name of order) {
          const index = Number(attr(face, name));
          if (!face.hasAttribute(name) || !Number.isInteger(index) || index < 0 || index >= vertices.length) {
            throw new Error('3MF 包含失效的顶点引用。');
          }
          positions.push(result[3 * index], result[3 * index + 1], result[3 * index + 2]);
        }
      }
    }
    const components = elements(object, 'components')[0];
    if (components) for (const component of elements(components, 'component')) {
      const target = componentPath(component, path);
      const units = getModel(target).mm / getModel(path).mm;
      const matrix = transform.clone().multiply(transformOf(component)).scale(new THREE.Vector3(units, units, units));
      appendObject(target, attr(component, 'objectid'), matrix);
    }
    ancestry.delete(key);
  }

  const items = first.build ? elements(first.build, 'item') : [];
  for (const item of items) {
    if (attr(item, 'printable') === '0' || attr(item, 'printable') === 'false') continue;
    const target = componentPath(item, rootPath);
    const units = getModel(target).mm / first.mm;
    const matrix = rootTransform.clone().multiply(transformOf(item)).scale(new THREE.Vector3(units, units, units));
    appendObject(target, attr(item, 'objectid'), matrix);
  }
  if (!positions.length) throw new Error('3MF 的打印平台上没有可打印的模型。');
  return makeGeometry(positions);
}

export function readDemoMesh(buffer) {
  const bytes = gunzipSync(new Uint8Array(buffer));
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The vertex count is followed by Float32 XYZ vertices and Uint32 triangle indices.
  const vertexCount = data.getUint32(0, true);
  const faceOffset = 4 + vertexCount * 12;
  const faceCount = (bytes.length - faceOffset) / 12;
  if (!vertexCount || !Number.isInteger(faceCount) || faceCount < 1 || faceCount > maxTriangles) {
    throw new Error('示例模型文件不完整。');
  }

  const positions = new Float32Array(faceCount * 9);
  for (let corner = 0; corner < faceCount * 3; corner++) {
    const vertex = data.getUint32(faceOffset + corner * 4, true);
    if (vertex >= vertexCount) throw new Error('示例模型文件不完整。');
    const offset = 4 + vertex * 12;
    positions[corner * 3] = data.getFloat32(offset, true);
    positions[corner * 3 + 1] = data.getFloat32(offset + 4, true);
    positions[corner * 3 + 2] = data.getFloat32(offset + 8, true);
  }
  return makeGeometry(positions);
}

function mapFaces(geometry, visit, step = 1) {
  const position = geometry.attributes.position;
  const index = geometry.index?.array;
  const count = (index ? index.length : position.count) / 3;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let face = 0; face < count; face += step) {
    const i = face * 3;
    a.fromBufferAttribute(position, index ? index[i] : i);
    b.fromBufferAttribute(position, index ? index[i + 1] : i + 1);
    c.fromBufferAttribute(position, index ? index[i + 2] : i + 2);
    visit(a, b, c, face);
  }
}

function inspectTopology(geometry, dimensions, triangles) {
  const topologyComplete = triangles <= 180_000;
  const vertices = new Map();
  const edges = new Map();
  const parents = new Int32Array(topologyComplete ? triangles : 0);
  const ranks = new Uint8Array(parents.length);
  const stride = triangles * 3 + 1;
  const tolerance = Math.max(0.000001, Math.max(...dimensions) * 0.000001);
  const minimumCrossProductSquared = tolerance ** 4;
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  let degenerateTriangles = 0;
  let components = 0;

  function vertexIndex(point) {
    const key = Math.round(point.x / tolerance) + ':' + Math.round(point.y / tolerance)
      + ':' + Math.round(point.z / tolerance);
    const index = vertices.get(key);
    if (index !== undefined) return index;
    const next = vertices.size;
    vertices.set(key, next);
    return next;
  }

  function root(face) {
    while (parents[face] !== face) {
      parents[face] = parents[parents[face]];
      face = parents[face];
    }
    return face;
  }

  function connect(a, b) {
    const first = root(a);
    const second = root(b);
    if (first === second) return;
    if (ranks[first] < ranks[second]) parents[first] = second;
    else {
      parents[second] = first;
      if (ranks[first] === ranks[second]) ranks[first]++;
    }
    components--;
  }

  function addEdge(a, b, face) {
    const forward = a < b;
    const key = forward ? a * stride + b : b * stride + a;
    const direction = forward ? 1 : -1;
    const edge = edges.get(key);
    if (edge) {
      edge.uses++;
      edge.direction += direction;
      connect(face, edge.face);
    } else {
      edges.set(key, { uses: 1, direction, face });
    }
  }

  mapFaces(geometry, (a, b, c, face) => {
    u.subVectors(b, a);
    v.subVectors(c, a);
    if (u.cross(v).lengthSq() <= minimumCrossProductSquared) {
      degenerateTriangles++;
      return;
    }
    if (!topologyComplete) return;
    const first = vertexIndex(a);
    const second = vertexIndex(b);
    const third = vertexIndex(c);
    if (first === second || second === third || third === first) {
      degenerateTriangles++;
      return;
    }
    parents[face] = face;
    components++;
    addEdge(first, second, face);
    addEdge(second, third, face);
    addEdge(third, first, face);
  });

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let windingEdges = 0;
  for (const edge of edges.values()) {
    if (edge.uses === 1) boundaryEdges++;
    else if (edge.uses > 2) nonManifoldEdges++;
    else if (edge.direction !== 0) windingEdges++;
  }
  const watertight = components > 0
    && boundaryEdges === 0 && nonManifoldEdges === 0 && windingEdges === 0 && degenerateTriangles === 0;
  return {
    boundaryEdges: topologyComplete ? boundaryEdges : null,
    nonManifoldEdges: topologyComplete ? nonManifoldEdges : null,
    windingEdges: topologyComplete ? windingEdges : null,
    components: topologyComplete ? components : null,
    watertight: topologyComplete ? watertight : null,
    degenerateTriangles,
    checkedTriangles: triangles,
    topologyComplete,
  };
}

export function inspectGeometry(geometry, name, unitKnown) {
  const positions = geometry.attributes.position.array;
  for (const coordinate of positions) if (!Number.isFinite(coordinate)) throw new Error('模型包含无效的坐标。');
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  const dimensions = max.clone().sub(min).toArray();
  if (dimensions.filter((measure) => measure > 0).length < 2 || Math.max(...dimensions) > 1e6) {
    throw new Error('模型尺寸异常，请检查导出单位。');
  }
  const middle = min.clone().add(max).multiplyScalar(0.5);
  geometry.translate(-middle.x, -middle.y, -min.z);
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  let volume = 0;
  let surface = 0;
  let triangles = 0;
  mapFaces(geometry, (a, b, c) => {
    u.subVectors(b, a);
    v.subVectors(c, a);
    surface += u.cross(v).length() * 0.5;
    volume += a.dot(u) / 6;
    triangles++;
  });
  if (!surface) throw new Error('模型没有可显示的有效表面。');
  const topology = inspectTopology(geometry, dimensions, triangles);
  return {
    name, dimensions, volumeMm3: Math.abs(volume), surfaceMm2: surface, triangles, unitKnown,
    diagnostics: { ...topology, ...estimateWallThickness(geometry, topology, dimensions) },
  };
}

function triangleSection(a, b, c, height) {
  const points = [];
  const corners = [a, b, c];
  for (let index = 0; index < 3; index++) {
    const first = corners[index];
    const second = corners[(index + 1) % 3];
    if ((first.z <= height) === (second.z <= height)) continue;
    const fraction = (height - first.z) / (second.z - first.z);
    points.push(new THREE.Vector3(
      first.x + (second.x - first.x) * fraction,
      first.y + (second.y - first.y) * fraction,
      height,
    ));
  }
  return points;
}

function shadowTexture() {
  const bitmap = document.createElement('canvas');
  bitmap.width = bitmap.height = 128;
  const ctx = bitmap.getContext('2d');
  const radial = ctx.createRadialGradient(64, 64, 0, 64, 64, 63);
  radial.addColorStop(0, 'rgba(21, 50, 104, 0.34)');
  radial.addColorStop(0.5, 'rgba(40, 78, 144, 0.15)');
  radial.addColorStop(1, 'rgba(40, 78, 144, 0)');
  ctx.fillStyle = radial;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(bitmap);
}

function canvasStyle(canvas) {
  Object.assign(canvas.style, {
    position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block',
  });
}

function scaledDimensions(info, scale) {
  return info ? info.dimensions.map((value) => value * scale) : [1, 1, 1];
}

const buildVolume = { width: 260, depth: 260, height: 300, gridStep: 10 };
const centimeterFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function printerGuides({ width, depth, height, gridStep }) {
  const left = -width / 2;
  const right = width / 2;
  const front = -depth / 2;
  const back = depth / 2;
  const grid = [];
  const major = [];
  for (let x = gridStep; x < width; x += gridStep) {
    (x % 50 === 0 ? major : grid).push(left + x, front, -0.05, left + x, back, -0.05);
  }
  for (let y = gridStep; y < depth; y += gridStep) {
    (y % 50 === 0 ? major : grid).push(left, front + y, -0.05, right, front + y, -0.05);
  }
  const corners = [[left, front], [right, front], [right, back], [left, back]];
  const frame = [];
  for (const [index, first] of corners.entries()) {
    const next = corners[(index + 1) % corners.length];
    frame.push(...first, 0, ...next, 0, ...first, height, ...next, height, ...first, 0, ...first, height);
  }
  return { grid, major, frame, corners };
}

const guides = printerGuides(buildVolume);
const guideStyles = [
  [guides.grid, 0x85a5ce, 0.29],
  [guides.major, 0x99b8e4, 0.52],
  [guides.frame, 0x9cb5da, 0.71],
];

function frameFor(boxes) {
  const bounds = new THREE.Box3();
  for (const box of boxes) bounds.union(box);
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const corners = [];
  for (const box of boxes) {
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z).sub(center));
      }
    }
  }
  return { center, corners, extent: Math.max(size.x, size.y, size.z, 0.001) };
}

function supportMeshGeometry({ segments = [], feet = [], walls = [] }) {
  const positions = [];
  const normals = [];
  const faces = [];
  const nodes = new Map();
  const vertical = new THREE.Vector3(0, 1, 0);
  function append(geometry) {
    const offset = positions.length / 3;
    positions.push(...geometry.attributes.position.array);
    normals.push(...geometry.attributes.normal.array);
    for (const corner of geometry.index.array) faces.push(offset + corner);
    geometry.dispose();
  }
  for (const { start, end, startRadius, endRadius } of segments) {
    const bottom = new THREE.Vector3(...start);
    const top = new THREE.Vector3(...end);
    const direction = top.clone().sub(bottom);
    const length = direction.length();
    if (length < 0.001) continue;
    const center = bottom.clone().add(top).multiplyScalar(0.5);
    const rotation = new THREE.Quaternion().setFromUnitVectors(vertical, direction.normalize());
    append(new THREE.CylinderGeometry(endRadius, startRadius, length, 14)
      .applyQuaternion(rotation).translate(center.x, center.y, center.z));
    for (const [point, radius] of [[start, startRadius], [end, endRadius]]) {
      const id = point.map(value => value.toFixed(3)).join(',');
      const node = nodes.get(id) ?? { point, radius, links: 0 };
      node.radius = Math.max(node.radius, radius);
      node.links++;
      nodes.set(id, node);
    }
  }
  for (const { point, radius, links } of nodes.values()) {
    if (links >= 3 && point[2] > radius) {
      append(new THREE.SphereGeometry(radius * 0.98, 12, 8).translate(...point));
    }
  }
  for (const { x, y, radius } of feet) {
    append(new THREE.CylinderGeometry(radius * 0.96, radius, 0.4, 24).rotateX(Math.PI / 2).translate(x, y, 0.2));
    append(new THREE.CylinderGeometry(radius * 0.56, radius * 0.78, 0.68, 20).rotateX(Math.PI / 2).translate(x, y, 0.73));
  }
  for (const { x, y, width, depth, height, bottom = 0 } of walls) {
    append(new THREE.BoxGeometry(width, depth, height).translate(x, y, bottom + height / 2));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(faces);
  return geometry;
}

export function createViewer(container, callbacks = {}) {
  const scene = new THREE.Scene();
  const perspective = new THREE.PerspectiveCamera(35, 1, 0.01, 10_000);
  const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10_000);
  const target = new THREE.Vector3();
  const panOffset = new THREE.Vector3();
  const cutPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
  const layerSpacing = { value: 0.2 };
  const partColor = new THREE.Color('#6599e0');

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.localClippingEnabled = true;
    renderer.setClearColor(0xffffff, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
  } catch {
    renderer = null;
  }
  const canvas = renderer?.domElement || document.createElement('canvas');
  const fallbackContext = renderer ? null : canvas.getContext('2d');
  const annotations = document.createElement('canvas');
  const ctx = annotations.getContext('2d');
  canvasStyle(canvas);
  canvasStyle(annotations);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  canvas.style.touchAction = 'none';
  canvas.style.cursor = 'grab';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', `模型预览，打印平台 ${buildVolume.width / 10} × ${buildVolume.depth / 10} 厘米，限高 ${buildVolume.height / 10} 厘米。平台边缘和高度尺每格 ${buildVolume.gridStep / 10} 厘米。鼠标中键平移，方向键旋转，加号和减号缩放。`);
  annotations.style.pointerEvents = 'none';
  annotations.setAttribute('aria-hidden', 'true');
  container.append(canvas, annotations);

  const lighting = installPrintLighting(scene, renderer, buildVolume);
  const material = createPrintSurface(partColor, layerSpacing);
  const tabletopMaterial = new THREE.MeshStandardMaterial({
    color: '#373943', roughness: 0.94, transparent: true, depthWrite: false,
  });
  tabletopMaterial.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 stageFloor;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nstageFloor = position.xy;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 stageFloor;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= 1.0 - smoothstep(0.15, 0.49, length(stageFloor));');
  };
  const tabletop = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), tabletopMaterial);
  tabletop.receiveShadow = true;
  tabletop.visible = false;
  scene.add(tabletop);

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false }),
  );
  shadow.position.z = -0.001;
  scene.add(shadow);

  const references = createReferenceObjects();
  scene.add(references.group);
  references.group.updateMatrixWorld(true);
  const referenceMeshes = [];
  references.group.traverse(object => {
    if (object.isMesh) {
      object.castShadow = true;
      referenceMeshes.push(object);
    }
  });
  const referenceContacts = new THREE.Group();
  for (const item of references.items) {
    const contact = new THREE.Mesh(shadow.geometry, shadow.material);
    contact.position.set(item.center[0], item.center[1], -0.002);
    contact.scale.set(item.width * 1.55, item.depth * 1.55, 1);
    contact.rotation.z = item.yaw ?? 0;
    referenceContacts.add(contact);
  }
  scene.add(referenceContacts);

  const platformBounds = new THREE.Box3(
    new THREE.Vector3(-buildVolume.width / 2, -buildVolume.depth / 2, 0),
    new THREE.Vector3(buildVolume.width / 2, buildVolume.depth / 2, buildVolume.height),
  );
  const referenceBounds = new THREE.Box3().setFromObject(references.group);
  const workbenchFrame = frameFor([platformBounds, referenceBounds]);

  const printerLines = new THREE.Group();
  for (const [vertices, color, opacity] of guideStyles) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
      color, opacity, transparent: true, depthWrite: false, toneMapped: false,
    }));
    printerLines.add(line);
  }
  scene.add(printerLines);

  const contour = new THREE.LineSegments(
    new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ color: 0xc3fbff, transparent: true, opacity: 0.98 }),
  );
  contour.renderOrder = 3;
  contour.visible = false;
  scene.add(contour);

  const supportColumns = new THREE.Group();
  const supportSpacing = { value: 0.2 };
  const supportMaterial = createPrintSurface('#e3a361', supportSpacing);
  scene.add(supportColumns);

  let active;
  let info;
  let scale = 1;
  let view = 'model';
  let layerFraction = 0.62;
  let layerHeight = 0.2;
  let section = [];
  let azimuth = -1.0;
  let elevation = 0.36;
  let zoom = 1;
  let closeupFrame;
  let mmPerPixel = 1;
  let supportsEnabled = false;
  let supportStyle = 'tree';
  let demoMesh;
  let width = 1;
  let height = 1;
  let pixelRatio = 1;
  let renderPending = false;
  let uploadRevision = 0;

  function updateShadow() {
    const [x, y, z] = scaledDimensions(info, scale);
    const extent = Math.max(x, y, z, 1);
    shadow.scale.set(Math.max(x, extent * 0.35) * 1.58, Math.max(y, extent * 0.35) * 1.58, 1);
  }

  function rebuildSupports(requested = supportsEnabled) {
    for (const mesh of supportColumns.children) mesh.geometry.dispose();
    supportColumns.clear();
    const generateSupports = supportStyle === 'grid' ? generateGridSupports : generateTreeSupports;
    const support = requested && active ? generateSupports(active.geometry, scale, {
      bedHalfSize: buildVolume.width / 2, layerHeight,
    }) : { tipCount: 0 };
    if (support.tipCount) {
      const mesh = new THREE.Mesh(supportMeshGeometry(support), supportMaterial);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      supportColumns.add(mesh);
    }
    supportsEnabled = support.tipCount > 0;
    supportColumns.visible = supportsEnabled && view === 'model';
    const status = { enabled: supportsEnabled, count: support.tipCount };
    callbacks.onSupportsChange?.(status);
    lighting.invalidateShadows();
    queueRender();
    return status;
  }

  function toggleSupports() {
    const requested = !supportsEnabled;
    return { ...rebuildSupports(requested), enabled: requested };
  }

  function setSupportStyle(style) {
    if (style === supportStyle) return;
    supportStyle = style;
    if (supportsEnabled) rebuildSupports();
  }

  function updateSection() {
    if (view !== 'layers' || !active) return;
    const z = info.dimensions[2];
    const top = z * scale;
    const closestLayer = Math.round(top * layerFraction / layerHeight) * layerHeight;
    const precision = Math.max(0.00001, top * 0.000001);
    const worldHeight = Math.max(precision, Math.min(top - precision, closestLayer));
    const localHeight = worldHeight / scale;
    cutPlane.constant = worldHeight;
    section = [];
    mapFaces(active.geometry, (a, b, c) => {
      if (Math.min(a.z, b.z, c.z) >= localHeight || Math.max(a.z, b.z, c.z) < localHeight) return;
      const segment = triangleSection(a, b, c, localHeight);
      if (segment.length === 2) {
        for (const point of segment) section.push(point.x * scale, point.y * scale, worldHeight + precision * 0.5);
      }
    });
    contour.geometry.dispose();
    contour.geometry = new THREE.BufferGeometry();
    contour.geometry.setAttribute('position', new THREE.Float32BufferAttribute(section, 3));
  }

  function queueRender() {
    if (!renderPending) {
      renderPending = true;
      requestAnimationFrame(render);
    }
  }

  function applyGeometry(geometry, name, unitKnown) {
    const metrics = inspectGeometry(geometry, name, unitKnown);
    if (active) {
      scene.remove(active);
      active.geometry.dispose();
    }
    info = metrics;
    active = new THREE.Mesh(geometry, material);
    active.castShadow = view !== 'layers';
    active.receiveShadow = view !== 'photo';
    scene.add(active);
    scale = 1;
    rebuildSupports(false);
    layerSpacing.value = layerHeight;
    updateShadow();
    updateSection();
    lighting.invalidateShadows();
    queueRender();
    callbacks.onModelChange?.(metrics);
    return metrics;
  }

  async function loadDemo() {
    const revision = ++uploadRevision;
    demoMesh ??= fetch(new URL('./models/cat1.mesh', import.meta.url)).then(response => {
      if (!response.ok) throw new Error('示例模型下载失败。');
      return response.arrayBuffer();
    }).catch(error => {
      demoMesh = undefined;
      throw error;
    });
    const data = await demoMesh;
    if (revision !== uploadRevision) return null;
    return applyGeometry(readDemoMesh(data), 'cat1.stl', false);
  }

  async function loadFile(file) {
    const revision = ++uploadRevision;
    const name = file.name || '';
    const extension = name.toLowerCase().split('.').pop();
    if (extension !== 'stl' && extension !== '3mf') throw new Error('请选择 STL 或 3MF 文件。');
    if (file.size > previewByteBudget) {
      const header = await file.slice(0, 128).arrayBuffer();
      if (revision !== uploadRevision) throw new Error('已切换到其他文件。');
      verifyPreviewHeader(header, file.size, extension);
      throw previewUnavailable();
    }
    const buffer = await file.arrayBuffer();
    if (revision !== uploadRevision) throw new Error('已切换到其他文件。');
    const geometry = extension === 'stl' ? readStl(buffer) : read3mf(buffer);
    try {
      return applyGeometry(geometry, name, extension === '3mf');
    } catch (error) {
      geometry.dispose();
      throw error;
    }
  }

  function reset() {
    const photo = view === 'photo';
    azimuth = photo ? -1.18 : view === 'size' ? -1.08 : -1.0;
    elevation = photo ? 0.22 : view === 'size' ? 0.46 : 0.36;
    zoom = 1;
    panOffset.set(0, 0, 0);
    if (photo && info) {
      const [x, y, z] = scaledDimensions(info, scale);
      closeupFrame = frameFor([new THREE.Box3(new THREE.Vector3(-x / 2, -y / 2, 0), new THREE.Vector3(x / 2, y / 2, z))]);
      tabletop.scale.setScalar(Math.max(420, closeupFrame.extent * 9));
      tabletop.position.z = -Math.max(0.00001, closeupFrame.extent * 0.00002);
    }
    queueRender();
  }

  function setView(next) {
    if (!['model', 'layers', 'size', 'photo'].includes(next) || next === view) return;
    const switchingProjection = next === 'size' || view === 'size' || next === 'photo' || view === 'photo';
    view = next;
    const photo = view === 'photo';
    material.clippingPlanes = view === 'layers' ? [cutPlane] : null;
    material.needsUpdate = true;
    contour.visible = view === 'layers';
    printerLines.visible = references.group.visible = referenceContacts.visible = !photo;
    tabletop.visible = photo;
    supportColumns.visible = supportsEnabled && view === 'model';
    if (lighting.ground) lighting.ground.visible = !photo;
    lighting.key.shadow.radius = photo ? 5.5 : 3.2;
    if (active) {
      active.castShadow = view !== 'layers';
      active.receiveShadow = !photo;
    }
    lighting.invalidateShadows();
    updateSection();
    if (switchingProjection) reset();
    else queueRender();
    callbacks.onViewChange?.(view);
  }

  function setScale(factor) {
    if (!Number.isFinite(factor) || factor <= 0 || factor === scale) return;
    scale = factor;
    if (active) active.scale.setScalar(factor);
    layerSpacing.value = layerHeight / scale;
    updateShadow();
    updateSection();
    if (supportsEnabled) rebuildSupports();
    lighting.invalidateShadows();
    queueRender();
  }

  function setColor(hex) {
    partColor.set(hex);
    material.color.copy(partColor);
    queueRender();
  }

  function setLayer(fraction) {
    if (!Number.isFinite(fraction)) return;
    layerFraction = THREE.MathUtils.clamp(fraction, 0, 1);
    updateSection();
    queueRender();
  }

  function setLayerHeight(mm) {
    if (!Number.isFinite(mm) || mm <= 0) return;
    layerHeight = mm;
    layerSpacing.value = layerHeight / scale;
    supportSpacing.value = mm;
    updateSection();
    queueRender();
  }

  function fitCamera() {
    const camera = view === 'size' ? orthographic : perspective;
    const { extent, corners, center } = view === 'photo' && closeupFrame ? closeupFrame : workbenchFrame;
    const aspect = width / height;
    const s = Math.sin(azimuth);
    const c = Math.cos(azimuth);
    const rise = Math.sin(elevation);
    const reach = Math.cos(elevation);
    const tangent = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
    const usableWidth = 0.82;
    const usableHeight = 0.84;
    let perspectiveDistance = 0;
    let orthoHeight = 0;
    const eye = new THREE.Vector3(c * reach, s * reach, rise);
    for (const corner of corners) {
      const { x, y, z } = corner;
      const screenX = Math.abs(-s * x + c * y) / (aspect * usableWidth);
      const screenY = Math.abs(-rise * (c * x + s * y) + reach * z) / usableHeight;
      const screenExtent = Math.max(screenX, screenY);
      perspectiveDistance = Math.max(perspectiveDistance, eye.dot(corner) + screenExtent / tangent);
      orthoHeight = Math.max(orthoHeight, screenExtent * 2);
    }
    target.copy(center).add(panOffset);
    const distance = camera.isOrthographicCamera ? extent * 3 : perspectiveDistance / zoom;
    camera.up.set(0, 0, 1);
    camera.position.copy(eye).multiplyScalar(distance).add(target);
    camera.near = Math.max(0.0001, extent / 1000);
    camera.far = Math.max(20, distance + extent * 26);
    camera.aspect = aspect;
    if (camera.isOrthographicCamera) {
      const vertical = orthoHeight / zoom;
      mmPerPixel = vertical / height;
      camera.left = -vertical * aspect / 2;
      camera.right = vertical * aspect / 2;
      camera.bottom = -vertical / 2;
      camera.top = vertical / 2;
    } else {
      mmPerPixel = 2 * distance * tangent / height;
    }
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    return camera;
  }

  function project(camera, x, y, z) {
    const point = new THREE.Vector3(x, y, z).project(camera);
    return { x: (point.x + 1) * width * 0.5, y: (1 - point.y) * height * 0.5, depth: point.z };
  }

  function drawReferenceLabels(camera) {
    const { x: platformCenter } = project(camera, 0, 0, 0);
    const detailed = view === 'size';
    const rowHeight = detailed ? 29 : 18;
    const gap = rowHeight + 5;
    const maxTop = height - rowHeight - 30;
    const labels = references.items.map(item => ({ item, point: project(camera, ...item.anchor) }))
      .filter(({ point }) => point.depth >= -1 && point.depth <= 1 && point.x >= -5 && point.x <= width + 5 && point.y >= 0 && point.y < height)
      .sort((first, second) => first.point.y - second.point.y);
    if (!labels.length) return;
    let top = 36 - gap;
    for (const label of labels) {
      label.top = Math.max(top + gap, label.point.y - rowHeight / 2);
      top = label.top;
    }
    const overflow = Math.max(0, top - maxTop);

    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const { item, point, top: requestedTop } of labels) {
      ctx.font = '600 11px system-ui, sans-serif';
      const labelWidth = ctx.measureText(item.label).width;
      ctx.font = '500 9px system-ui, sans-serif';
      const widthWithPadding = Math.max(labelWidth, detailed ? ctx.measureText(item.dimensionsText).width : 0) + 15;
      const outside = point.x < platformCenter ? -1 : 1;
      const left = THREE.MathUtils.clamp(point.x + outside * 12 - (outside < 0 ? widthWithPadding : 0), 6, width - widthWithPadding - 6);
      const top = requestedTop - overflow;
      ctx.beginPath();
      ctx.moveTo(point.x, point.y);
      ctx.lineTo(THREE.MathUtils.clamp(point.x, left, left + widthWithPadding), top + rowHeight / 2);
      ctx.strokeStyle = '#9faec4';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(left + 0.5, top + 0.5, widthWithPadding - 1, rowHeight - 1, 5);
      ctx.fillStyle = '#17202e';
      ctx.strokeStyle = '#4a5b72';
      ctx.fill();
      ctx.stroke();
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.fillStyle = '#e3ecf9';
      ctx.fillText(item.label, left + 7, top + 9.5);
      if (detailed) {
        ctx.font = '500 9px system-ui, sans-serif';
        ctx.fillStyle = '#a8b9d2';
        ctx.fillText(item.dimensionsText, left + 7, top + 21);
      }
    }
    ctx.restore();
  }

  function drawPrinterRulers(camera) {
    const x = buildVolume.width / 2;
    const y = buildVolume.depth / 2;
    const maxZ = buildVolume.height;
    const nearX = camera.position.x < 0 ? -x : x;
    const nearY = camera.position.y < 0 ? -y : y;
    const corner = [nearX, nearY, 0];
    const toScreen = point => project(camera, ...point);

    function ruler(start, end, interior, endLabel, showZero = false) {
      const first = toScreen(start);
      const last = toScreen(end);
      const inside = toScreen(interior);
      const dx = last.x - first.x;
      const dy = last.y - first.y;
      const distance = Math.hypot(dx, dy);
      if (distance < 24 || first.depth < -1 || last.depth < -1) return;
      const nx = -dy / distance;
      const ny = dx / distance;
      const inward = nx * (inside.x - first.x) + ny * (inside.y - first.y);
      const direction = inward > 0 ? -1 : 1;
      const outX = nx * direction;
      const outY = ny * direction;
      const worldLength = Math.hypot(...end.map((value, index) => value - start[index]));
      const majorStep = distance < 174 ? 100 : 50;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.textAlign = outX < -0.42 ? 'right' : outX > 0.42 ? 'left' : 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '600 10px system-ui, sans-serif';
      for (let mm = 0; mm <= worldLength; mm += buildVolume.gridStep) {
        const point = toScreen(start.map((value, index) => value + (end[index] - value) * mm / worldLength));
        const endpoint = mm === worldLength;
        const major = endpoint || mm % 50 === 0;
        const tickLength = major ? 7 : 3.4;
        if (point.depth > 1 || point.x < -8 || point.x > width + 8 || point.y < -8 || point.y > height + 8) continue;
        ctx.beginPath();
        ctx.moveTo(point.x, point.y);
        ctx.lineTo(point.x + outX * tickLength, point.y + outY * tickLength);
        ctx.strokeStyle = major ? '#c1d3ed' : '#839abd';
        ctx.lineWidth = major ? 1.15 : 0.8;
        ctx.stroke();

        const text = endpoint ? endLabel : mm === 0 ? (showZero ? '0' : '')
          : mm % majorStep === 0 && worldLength - mm > 25 ? String(mm / 10) : '';
        if (!text) continue;
        const labelWidth = ctx.measureText(text).width;
        const left = ctx.textAlign === 'right' ? labelWidth : ctx.textAlign === 'center' ? labelWidth / 2 : 0;
        const tx = THREE.MathUtils.clamp(point.x + outX * 11, left + 4, width - (labelWidth - left) - 4);
        const ty = THREE.MathUtils.clamp(point.y + outY * 11, 9, height - 9);
        ctx.strokeStyle = '#151c2b';
        ctx.lineWidth = 3;
        ctx.strokeText(text, tx, ty);
        ctx.fillStyle = endpoint ? '#f0f5ff' : '#b9cbe5';
        ctx.fillText(text, tx, ty);
      }
      ctx.restore();
    }

    ruler(corner, [-nearX, nearY, 0], [0, 0, 0], `${buildVolume.width / 10} cm`, true);
    ruler(corner, [nearX, -nearY, 0], [0, 0, 0], `${buildVolume.depth / 10} cm`);
    const [, [left, front]] = guides.corners.map(point => [toScreen([...point, maxZ / 2]).x, point])
      .sort((first, second) => first[0] - second[0])[0];
    ruler([left, front, 0], [left, front, maxZ], [0, 0, maxZ / 2], `限高 ${maxZ / 10} cm`);
  }

  function drawSizeGuides(camera) {
    const [x, y, z] = scaledDimensions(info, scale);
    const pad = Math.max(x, y, z) * 0.104;
    const unitText = (mm) => `${centimeterFormat.format(mm / 10)} cm`;
    const from = (values) => project(camera, values[0], values[1], values[2]);
    const stroke = '#467bb8';

    function path(a, b) {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    function badge(text, x, y) {
      ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
      const boxWidth = ctx.measureText(text).width + 15;
      const left = THREE.MathUtils.clamp(x - boxWidth / 2, 4, Math.max(4, width - boxWidth - 4));
      const top = THREE.MathUtils.clamp(y - 10, 4, Math.max(4, height - 24));
      ctx.fillStyle = '#f3f8ff';
      ctx.strokeStyle = '#b3cae9';
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.roundRect(left, top, boxWidth, 20, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#2a527e';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, left + 7.5, top + 10.5);
    }

    function dimension(start, end, baseStart, baseEnd, label, offsetX, offsetY) {
      const a = from(start);
      const b = from(end);
      const p = from(baseStart);
      const q = from(baseEnd);
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#7e9dc0';
      ctx.setLineDash([3, 3]);
      path(p, a);
      path(q, b);
      ctx.strokeStyle = stroke;
      ctx.setLineDash([]);
      path(a, b);
      const angle = Math.atan2(b.y - a.y, b.x - a.x) + Math.PI / 2;
      for (const point of [a, b]) {
        const dx = Math.cos(angle) * 4;
        const dy = Math.sin(angle) * 4;
        path({ x: point.x - dx, y: point.y - dy }, { x: point.x + dx, y: point.y + dy });
      }
      badge(label, (a.x + b.x) / 2 + offsetX, (a.y + b.y) / 2 + offsetY);
    }

    const left = -x / 2;
    const front = -y / 2;
    dimension(
      [left, front - pad, 0], [-left, front - pad, 0],
      [left, front, 0], [-left, front, 0], '长 ' + unitText(x), 0, 13,
    );
    dimension(
      [-left + pad, front, 0], [-left + pad, -front, 0],
      [-left, front, 0], [-left, -front, 0], '宽 ' + unitText(y), 9, 11,
    );
    dimension(
      [left - pad, front, 0], [left - pad, front, z],
      [left, front, 0], [left, front, z], '高 ' + unitText(z), -31, 0,
    );

    const pixelsPerMm = width / (camera.right - camera.left);
    const ideal = Math.min(110, width * 0.22) / pixelsPerMm;
    const factor = Math.pow(10, Math.floor(Math.log10(ideal)));
    const ruler = factor * (ideal >= 5 * factor ? 5 : ideal >= 2 * factor ? 2 : 1);
    const length = ruler * pixelsPerMm;
    const leftEdge = 23;
    const topEdge = height - 28;
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#385e8d';
    path({ x: leftEdge, y: topEdge }, { x: leftEdge + length, y: topEdge });
    for (let tick = 0; tick <= 5; tick++) {
      const tickX = leftEdge + tick * length / 5;
      path({ x: tickX, y: topEdge - (tick % 5 ? 3 : 5) }, { x: tickX, y: topEdge });
    }
    ctx.font = '600 9px ui-sans-serif, system-ui, sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#385e8d';
    ctx.fillText(unitText(ruler), leftEdge, topEdge + 4);
  }

  function drawFallback(camera) {
    const paint = fallbackContext;
    if (!paint || !active) return;
    paint.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    paint.clearRect(0, 0, width, height);
    const [x, y, z] = scaledDimensions(info, scale);
    const extent = Math.max(x, y, z, 1);
    for (const [vertices, color, opacity] of view === 'photo' ? [] : guideStyles) {
      paint.save();
      paint.strokeStyle = `#${color.toString(16).padStart(6, '0')}`;
      paint.globalAlpha = opacity;
      paint.lineWidth = 1;
      paint.beginPath();
      for (let offset = 0; offset < vertices.length; offset += 6) {
        const a = project(camera, vertices[offset], vertices[offset + 1], vertices[offset + 2]);
        const b = project(camera, vertices[offset + 3], vertices[offset + 4], vertices[offset + 5]);
        if (a.depth >= -1 && b.depth >= -1 && a.depth <= 1 && b.depth <= 1) {
          paint.moveTo(a.x, a.y);
          paint.lineTo(b.x, b.y);
        }
      }
      paint.stroke();
      paint.restore();
    }
    const center = project(camera, 0, 0, 0);
    const edge = project(camera, extent * 0.47, 0, 0);
    const shadowSize = Math.max(8, Math.abs(edge.x - center.x));
    paint.save();
    paint.translate(center.x, center.y);
    paint.scale(1, 0.42);
    const shade = paint.createRadialGradient(0, 0, 0, 0, 0, shadowSize);
    shade.addColorStop(0, 'rgba(38,70,118,0.32)');
    shade.addColorStop(1, 'rgba(38,70,118,0)');
    paint.fillStyle = shade;
    paint.fillRect(-shadowSize, -shadowSize, shadowSize * 2, shadowSize * 2);
    paint.restore();

    const light = new THREE.Vector3(-0.25, -0.75, 1.2).normalize();
    const normal = new THREE.Vector3();
    const cross = new THREE.Vector3();
    const point = new THREE.Vector3();
    const cameraNormal = camera.position.clone().sub(target).normalize();
    const faces = [];
    scene.updateMatrixWorld(true);
    function addMeshFaces(mesh, sliceHeight, step = 1) {
      const tint = mesh.material.color.clone().convertLinearToSRGB();
      mapFaces(mesh.geometry, (a, b, c) => {
        let vertices = [a, b, c];
        if (sliceHeight !== null) {
          const clipped = [];
          for (let index = 0; index < vertices.length; index++) {
            const first = vertices[index];
            const second = vertices[(index + 1) % vertices.length];
            if (first.z <= sliceHeight) clipped.push(first);
            if ((first.z <= sliceHeight) !== (second.z <= sliceHeight)) {
              const fraction = (sliceHeight - first.z) / (second.z - first.z);
              clipped.push(first.clone().lerp(second, fraction));
            }
          }
          if (clipped.length < 3) return;
          vertices = clipped;
        }
        normal.subVectors(b, a).cross(cross.subVectors(c, a)).transformDirection(mesh.matrixWorld);
        if (normal.dot(cameraNormal) < 0) normal.negate();
        const points = vertices.map(vertex => {
          point.copy(vertex).applyMatrix4(mesh.matrixWorld);
          return project(camera, point.x, point.y, point.z);
        });
        const depth = points.reduce((sum, point) => sum + point.depth, 0) / points.length;
        const luminance = 0.52 + 0.39 * Math.max(0, normal.dot(light)) + 0.14 * Math.abs(normal.z);
        faces.push({ points, depth, luminance, tint });
      }, step);
    }
    const planeHeight = view === 'layers' ? cutPlane.constant / scale : null;
    addMeshFaces(active, planeHeight, Math.max(1, Math.ceil(info.triangles / 75_000)));
    if (view !== 'photo') {
      for (const mesh of referenceMeshes) addMeshFaces(mesh, null);
    }
    if (supportColumns.visible) {
      for (const mesh of supportColumns.children) addMeshFaces(mesh, null);
    }
    faces.sort((a, b) => b.depth - a.depth);
    for (const { points, luminance, tint } of faces) {
      const channel = (value) => Math.min(255, Math.round(value * 255 * luminance + 18));
      paint.fillStyle = paint.strokeStyle = 'rgb(' + channel(tint.r) + ','
        + channel(tint.g) + ',' + channel(tint.b) + ')';
      paint.lineWidth = 0.55;
      paint.beginPath();
      paint.moveTo(points[0].x, points[0].y);
      for (const point of points.slice(1)) paint.lineTo(point.x, point.y);
      paint.closePath();
      paint.fill();
      paint.stroke();
    }
    if (view === 'layers') {
      paint.lineWidth = 1.05;
      paint.strokeStyle = '#bef4ff';
      paint.beginPath();
      for (let i = 0; i < section.length; i += 6) {
        const a = project(camera, section[i], section[i + 1], section[i + 2]);
        const b = project(camera, section[i + 3], section[i + 4], section[i + 5]);
        paint.moveTo(a.x, a.y);
        paint.lineTo(b.x, b.y);
      }
      paint.stroke();
    }
  }

  function render() {
    renderPending = false;
    const nextWidth = Math.max(1, Math.round(container.clientWidth));
    const nextHeight = Math.max(1, Math.round(container.clientHeight));
    const nextRatio = Math.min(devicePixelRatio || 1, 2);
    if (width !== nextWidth || height !== nextHeight || pixelRatio !== nextRatio || annotations.width === 300) {
      width = nextWidth;
      height = nextHeight;
      pixelRatio = nextRatio;
      if (renderer) {
        renderer.setPixelRatio(pixelRatio);
        renderer.setSize(width, height, false);
      } else {
        canvas.width = Math.round(width * pixelRatio);
        canvas.height = Math.round(height * pixelRatio);
      }
      annotations.width = Math.round(width * pixelRatio);
      annotations.height = Math.round(height * pixelRatio);
    }
    const camera = fitCamera();
    if (renderer) renderer.render(scene, camera);
    else drawFallback(camera);
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (info && view !== 'photo') {
      drawPrinterRulers(camera);
      if (view === 'size') drawSizeGuides(camera);
      drawReferenceLabels(camera);
    }
  }

  function downloadImage() {
    if (!info) return;
    render();
    const image = document.createElement('canvas');
    image.width = canvas.width;
    image.height = canvas.height;
    const composite = image.getContext('2d');
    const gradient = composite.createLinearGradient(0, 0, 0, image.height);
    gradient.addColorStop(0, view === 'photo' ? '#424656' : '#222b3b');
    gradient.addColorStop(1, view === 'photo' ? '#252a36' : '#11161f');
    composite.fillStyle = gradient;
    composite.fillRect(0, 0, image.width, image.height);
    composite.drawImage(canvas, 0, 0);
    composite.drawImage(annotations, 0, 0);
    const link = document.createElement('a');
    link.download = info.name.replace(/\.[^.]+$/, '') + '-打印预览.png';
    link.href = image.toDataURL('image/png');
    link.click();
  }

  function changeZoom(factor) {
    zoom = THREE.MathUtils.clamp(zoom * factor, 0.5, 3.5);
    queueRender();
  }

  function orbit(dx, dy) {
    azimuth -= dx * 0.009;
    elevation = THREE.MathUtils.clamp(elevation + dy * 0.007, -0.18, 1.45);
    queueRender();
  }

  function pan(dx, dy) {
    const sinAzimuth = Math.sin(azimuth);
    const cosAzimuth = Math.cos(azimuth);
    const rise = Math.sin(elevation);
    const x = -sinAzimuth * -dx - rise * cosAzimuth * dy;
    const y = cosAzimuth * -dx - rise * sinAzimuth * dy;
    panOffset.x += x * mmPerPixel;
    panOffset.y += y * mmPerPixel;
    panOffset.z += Math.cos(elevation) * dy * mmPerPixel;
    queueRender();
  }

  const pointers = new Map();
  function gap() {
    const [a, b] = pointers.values();
    return Math.hypot(b.x - a.x, b.y - a.y);
  }
  canvas.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 1) return;
    const panning = event.pointerType === 'mouse' && event.button === 1;
    if (panning) event.preventDefault();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, panning });
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = panning ? 'move' : 'grabbing';
  });
  canvas.addEventListener('pointermove', (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const distance = pointers.size === 2 ? gap() : null;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, panning: previous.panning });
    if (distance) changeZoom(gap() / distance);
    else if (pointers.size === 1) {
      const dx = event.clientX - previous.x;
      const dy = event.clientY - previous.y;
      if (previous.panning) pan(dx, dy);
      else orbit(dx, dy);
    }
  });
  function stopPointer(event) {
    pointers.delete(event.pointerId);
    if (!pointers.size) canvas.style.cursor = 'grab';
  }
  canvas.addEventListener('pointerup', stopPointer);
  canvas.addEventListener('pointercancel', stopPointer);
  canvas.addEventListener('lostpointercapture', stopPointer);
  canvas.addEventListener('auxclick', event => {
    if (event.button === 1) event.preventDefault();
  });
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    changeZoom(Math.exp(-THREE.MathUtils.clamp(event.deltaY, -140, 140) * 0.0027));
  }, { passive: false });
  canvas.addEventListener('keydown', (event) => {
    const actions = {
      ArrowLeft: () => orbit(-11, 0), ArrowRight: () => orbit(11, 0),
      ArrowUp: () => orbit(0, -11), ArrowDown: () => orbit(0, 11),
      '+': () => changeZoom(1.12), '=': () => changeZoom(1.12), '-': () => changeZoom(0.89), Home: reset,
    };
    const action = actions[event.key];
    if (action) {
      event.preventDefault();
      action();
    }
  });

  new ResizeObserver(queueRender).observe(container);
  queueRender();
  return { loadFile, loadDemo, setView, setScale, setColor, setLayer, setLayerHeight, reset, downloadImage, toggleSupports, setSupportStyle };
}
