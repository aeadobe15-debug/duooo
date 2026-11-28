import { Box3, Ray, Vector3 } from './vendor/three.module.mjs';

const triangleLimit = 150_000;
const sampleLimit = 420;

function buildTree(read, count) {
  const order = new Uint32Array(count);
  const bounds = new Float32Array(count * 6);
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  for (let face = 0; face < count; face++) {
    order[face] = face;
    read(face, a, b, c);
    bounds.set([
      Math.min(a.x, b.x, c.x), Math.min(a.y, b.y, c.y), Math.min(a.z, b.z, c.z),
      Math.max(a.x, b.x, c.x), Math.max(a.y, b.y, c.y), Math.max(a.z, b.z, c.z),
    ], face * 6);
  }

  function build(start, end) {
    const lower = new Vector3(Infinity, Infinity, Infinity);
    const upper = new Vector3(-Infinity, -Infinity, -Infinity);
    const span = end - start;
    for (let i = start; i < end; i++) {
      const offset = order[i] * 6;
      lower.x = Math.min(lower.x, bounds[offset]);
      lower.y = Math.min(lower.y, bounds[offset + 1]);
      lower.z = Math.min(lower.z, bounds[offset + 2]);
      upper.x = Math.max(upper.x, bounds[offset + 3]);
      upper.y = Math.max(upper.y, bounds[offset + 4]);
      upper.z = Math.max(upper.z, bounds[offset + 5]);
    }
    const box = new Box3(lower, upper);
    if (span <= 12) return { box, start, end };

    const size = upper.clone().sub(lower);
    const axis = size.x >= size.y && size.x >= size.z ? 0 : size.y >= size.z ? 1 : 2;
    const split = lower.getComponent(axis) + upper.getComponent(axis);
    let middle = start;
    for (let i = start; i < end; i++) {
      const face = order[i];
      const offset = face * 6 + axis;
      if (bounds[offset] + bounds[offset + 3] < split) {
        order[i] = order[middle];
        order[middle++] = face;
      }
    }
    if (middle - start < span * 0.08 || end - middle < span * 0.08) {
      middle = start + Math.floor(span / 2);
    }
    return { box, left: build(start, middle), right: build(middle, end) };
  }
  return { root: build(0, count), order };
}

export function estimateWallThickness(geometry, diagnostics, dimensions) {
  const count = diagnostics.checkedTriangles;
  const result = (status, value = null, samples = 0) => ({
    wallThicknessStatus: status,
    wallThicknessMm: value,
    wallThicknessSamples: samples,
  });
  if (!diagnostics.topologyComplete || count > triangleLimit) return result('too-complex');
  if (!diagnostics.watertight || dimensions.some((edge) => edge <= 0)) return result('needs-closed-mesh');

  const position = geometry.attributes.position;
  const indices = geometry.index?.array;
  function read(face, a, b, c) {
    const offset = face * 3;
    a.fromBufferAttribute(position, indices ? indices[offset] : offset);
    b.fromBufferAttribute(position, indices ? indices[offset + 1] : offset + 1);
    c.fromBufferAttribute(position, indices ? indices[offset + 2] : offset + 2);
  }

  const { root, order } = buildTree(read, count);
  const offset = Math.max(Math.max(...dimensions) * 0.000001, 0.000002);
  const origin = new Vector3();
  const direction = new Vector3();
  const normal = new Vector3();
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const hitA = new Vector3();
  const hitB = new Vector3();
  const hitC = new Vector3();
  const cross = new Vector3();
  const hit = new Vector3();
  const ray = new Ray();

  function firstInteriorHit(face, side) {
    ray.origin.copy(origin).addScaledVector(normal, offset * side);
    ray.direction.copy(normal).multiplyScalar(side);
    const nodes = [root];
    const crossings = [];
    let nearest = Infinity;
    let nearestFace = -1;
    while (nodes.length) {
      const node = nodes.pop();
      if (!ray.intersectBox(node.box, hit)) continue;
      if (node.left) {
        nodes.push(node.left, node.right);
        continue;
      }
      for (let i = node.start; i < node.end; i++) {
        const other = order[i];
        if (other === face) continue;
        read(other, hitA, hitB, hitC);
        if (!ray.intersectTriangle(hitA, hitB, hitC, false, hit)) continue;
        const distance = hit.sub(ray.origin).dot(ray.direction);
        if (distance < offset * 0.01) continue;
        crossings.push(distance);
        if (distance < nearest) {
          nearest = distance;
          nearestFace = other;
        }
      }
    }
    crossings.sort((first, second) => first - second);
    let distinctCrossings = 0;
    let previous = -Infinity;
    for (const distance of crossings) {
      if (distance - previous > offset * 0.35) distinctCrossings++;
      previous = distance;
    }
    if (distinctCrossings % 2 === 0) return { inside: false, thickness: null };

    read(nearestFace, hitA, hitB, hitC);
    direction.subVectors(hitB, hitA).cross(cross.subVectors(hitC, hitA)).normalize();
    // An oblique hit may be a bevel or side wall rather than the opposing face.
    const canMeasure = Math.abs(direction.dot(normal)) >= 0.55;
    return { inside: true, thickness: canMeasure ? nearest + offset : null };
  }

  let minimum = Infinity;
  let samples = 0;
  const wanted = Math.min(count, sampleLimit);
  for (let sample = 0; sample < wanted; sample++) {
    const jitter = ((sample * 2654435761) >>> 0) / 4294967296;
    const face = Math.floor((sample + jitter) * count / wanted);
    read(face, a, b, c);
    origin.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    normal.subVectors(b, a).cross(cross.subVectors(c, a)).normalize();

    const first = firstInteriorHit(face, -1);
    const second = firstInteriorHit(face, 1);
    if (first.inside === second.inside) continue;
    const thickness = first.inside ? first.thickness : second.thickness;
    if (thickness === null) continue;
    samples++;
    minimum = Math.min(minimum, thickness);
  }
  if (!samples) return result('insufficient-samples');
  return result('estimated', Math.round(minimum * 1000) / 1000, samples);
}
