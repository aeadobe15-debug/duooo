const gridTarget = 320;
const epsilon = 0.000001;

function sampleSupportSurface(geometry, scale, {
  bedHalfSize = 130, layerHeight = 0.2, minimumDownward = Math.SQRT1_2, sampleTarget = gridTarget, maxPitch = 8,
} = {}) {
  const positions = geometry?.getAttribute('position');
  if (!positions || !positions.count || !Number.isFinite(scale) || scale <= 0) return null;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  const lowX = Math.max(-bedHalfSize, min.x * scale);
  const highX = Math.min(bedHalfSize, max.x * scale);
  const lowY = Math.max(-bedHalfSize, min.y * scale);
  const highY = Math.min(bedHalfSize, max.y * scale);
  const width = highX - lowX;
  const depth = highY - lowY;
  if (!Number.isFinite(width + depth) || width <= 0 || depth <= 0) return null;

  // Keep ordinary models on a sparse grid. Densify narrow models enough to
  // get a few samples, then expand the pitch for very large footprints.
  const pitch = Math.max(2, Math.min(maxPitch, Math.min(width, depth) / 3), Math.sqrt(width * depth / sampleTarget));
  const columns = Math.ceil(width / pitch);
  const rows = Math.ceil(depth / pitch);
  const stepX = width / columns;
  const stepY = depth / rows;
  const originX = lowX + stepX / 2;
  const originY = lowY + stepY / 2;
  const hitZ = new Float64Array(columns * rows).fill(Infinity);
  const hitNormalZ = new Float64Array(hitZ.length);
  const indices = geometry.index?.array;
  const count = indices?.length ?? positions.count;
  let volume = 0;
  let absoluteVolume = 0;
  let fluxX = 0;
  let fluxY = 0;
  let fluxZ = 0;
  let surfaceArea = 0;

  for (let i = 0; i + 2 < count; i += 3) {
    const a = indices ? indices[i] : i;
    const b = indices ? indices[i + 1] : i + 1;
    const c = indices ? indices[i + 2] : i + 2;
    const ax = positions.getX(a) * scale;
    const ay = positions.getY(a) * scale;
    const az = positions.getZ(a) * scale;
    const bx = positions.getX(b) * scale;
    const by = positions.getY(b) * scale;
    const bz = positions.getZ(b) * scale;
    const cx = positions.getX(c) * scale;
    const cy = positions.getY(c) * scale;
    const cz = positions.getZ(c) * scale;
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    const normalX = uy * vz - uz * vy;
    const normalY = uz * vx - ux * vz;
    const area = ux * vy - uy * vx;
    const normalLength = Math.sqrt(normalX * normalX + normalY * normalY + area * area);
    const signedVolume = ax * normalX + ay * normalY + az * area;
    volume += signedVolume;
    absoluteVolume += Math.abs(signedVolume);
    fluxX += normalX;
    fluxY += normalY;
    fluxZ += area;
    surfaceArea += normalLength;
    if (Math.abs(area) < epsilon) continue;

    const left = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - originX) / stepX - epsilon));
    const right = Math.min(columns - 1, Math.floor((Math.max(ax, bx, cx) - originX) / stepX + epsilon));
    const front = Math.max(0, Math.ceil((Math.min(ay, by, cy) - originY) / stepY - epsilon));
    const back = Math.min(rows - 1, Math.floor((Math.max(ay, by, cy) - originY) / stepY + epsilon));
    if (left > right || front > back) continue;

    const minZ = Math.min(az, bz, cz);
    const normalZ = area / normalLength;
    // Record the first surface a column from the bed would encounter, even
    // when that surface does not itself qualify for support.
    for (let row = front; row <= back; row++) {
      const py = originY + row * stepY - ay;
      for (let column = left; column <= right; column++) {
        const index = row * columns + column;
        if (minZ > hitZ[index] + epsilon) continue;
        const px = originX + column * stepX - ax;
        const bWeight = (px * vy - py * vx) / area;
        const cWeight = (ux * py - uy * px) / area;
        if (bWeight < -epsilon || cWeight < -epsilon || bWeight + cWeight > 1 + epsilon) continue;
        const z = az + uz * bWeight + vz * cWeight;
        if (z < hitZ[index] - epsilon
          || (Math.abs(z - hitZ[index]) <= epsilon && Math.abs(normalZ) > Math.abs(hitNormalZ[index]))) {
          hitZ[index] = z;
          hitNormalZ[index] = normalZ;
        }
      }
    }
  }

  // A negative volume on a balanced, closed shell indicates inverted winding.
  // Avoid flipping an open shelf just because its only face points down.
  const balanced = Math.abs(fluxX) + Math.abs(fluxY) + Math.abs(fluxZ) <= surfaceArea * 0.00001;
  const winding = balanced && volume < -absoluteVolume * 0.05 ? -1 : 1;
  const minimumHeight = Math.max(1, layerHeight * 3);
  const radius = Math.min(1.55, stepX / 4, stepY / 4);
  const supports = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const index = row * columns + column;
      if (!Number.isFinite(hitZ[index]) || hitZ[index] <= minimumHeight) continue;
      if (hitNormalZ[index] * winding > -minimumDownward + epsilon) continue;
      supports.push({
        x: originX + column * stepX,
        y: originY + row * stepY,
        top: hitZ[index] - layerHeight,
        radius,
      });
    }
  }
  return { supports, hitZ, columns, rows, lowX, lowY, stepX, stepY, bedHalfSize, layerHeight };
}

export function generatePrintSupports(geometry, scale, options) {
  return sampleSupportSurface(geometry, scale, options)?.supports ?? [];
}

export function generateGridSupports(geometry, scale, options) {
  const surface = sampleSupportSurface(geometry, scale, { ...options, sampleTarget: 2400, maxPitch: 3.2 });
  const walls = [];
  if (!surface) return { walls, tipCount: 0 };

  const { supports, hitZ, columns, rows, lowX, lowY, stepX, stepY, layerHeight } = surface;
  const thickness = Math.min(0.46, stepX / 3, stepY / 3);
  const growth = Math.max(stepX, stepY) * 2;
  const contactHeights = new Float64Array(hitZ.length);
  const tips = supports.map(tip => {
    const column = Math.floor((tip.x - lowX) / stepX);
    const row = Math.floor((tip.y - lowY) / stepY);
    const index = row * columns + column;
    contactHeights[index] = tip.top;
    return { column, row, index, top: tip.top };
  });
  const heights = contactHeights.slice();
  for (const { column, row, index, top: contact } of tips) {
    // Widen thin footprints where contacts at similar heights cannot brace both axes.
    const threshold = Math.max(1, contact - growth);
    const joinsX = (column > 0 && contactHeights[index - 1] >= threshold)
      || (column + 1 < columns && contactHeights[index + 1] >= threshold);
    const joinsY = contactHeights[index - columns] >= threshold || contactHeights[index + columns] >= threshold;
    const spreadX = joinsX ? 0 : 1;
    const spreadY = joinsY ? 0 : 1;
    for (let y = Math.max(0, row - spreadY); y <= Math.min(rows - 1, row + spreadY); y++) {
      for (let x = Math.max(0, column - spreadX); x <= Math.min(columns - 1, column + spreadX); x++) {
        const target = y * columns + x;
        const offset = Math.hypot((x - column) * stepX, (y - row) * stepY);
        const top = Math.min(contact - offset * 0.5, hitZ[target] - layerHeight);
        if (top > threshold) heights[target] = Math.max(heights[target], top);
      }
    }
  }

  const rails = [];
  const bracedHeights = new Float64Array(heights.length);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const index = row * columns + column;
      if (!heights[index]) continue;
      const x = lowX + (column + 0.5) * stepX;
      const y = lowY + (row + 0.5) * stepY;
      if (column + 1 < columns && heights[index + 1]) {
        const top = Math.min(heights[index], heights[index + 1]);
        rails.push({ x: x + stepX / 2, y, width: stepX - thickness, depth: thickness, top });
        bracedHeights[index] = Math.max(bracedHeights[index], top);
        bracedHeights[index + 1] = Math.max(bracedHeights[index + 1], top);
      }
      if (row + 1 < rows && heights[index + columns]) {
        const top = Math.min(heights[index], heights[index + columns]);
        rails.push({ x, y: y + stepY / 2, width: thickness, depth: stepY - thickness, top });
        bracedHeights[index] = Math.max(bracedHeights[index], top);
        bracedHeights[index + columns] = Math.max(bracedHeights[index + columns], top);
      }
    }
  }

  const foot = Math.min(1.65, stepX * 0.8, stepY * 0.8);
  for (let index = 0; index < heights.length; index++) {
    if (!bracedHeights[index]) continue;
    const x = lowX + (index % columns + 0.5) * stepX;
    const y = lowY + (Math.floor(index / columns) + 0.5) * stepY;
    const height = Math.min(heights[index], bracedHeights[index] + growth);
    walls.push({ x, y, width: foot, depth: foot, height: 0.4 });
    walls.push({ x, y, width: thickness, depth: thickness, height: height - 0.4, bottom: 0.4 });
  }

  const railHeight = Math.min(0.4, layerHeight * 3);
  const combinedHeight = rails.reduce((total, rail) => total + rail.top, 0);
  const bandPitch = Math.max(4, combinedHeight / 6000);
  for (const { top, ...rail } of rails) {
    for (let bottom = 0.4; bottom < top - railHeight * 2; bottom += bandPitch) {
      walls.push({ ...rail, height: railHeight, bottom });
    }
    walls.push({ ...rail, height: railHeight, bottom: top - railHeight });
  }
  const tipCount = tips.filter(({ index, top }) => bracedHeights[index] > 0 && top <= bracedHeights[index] + growth).length;
  return { walls, tipCount };
}

function findJunction(tips, surface) {
  const average = tips.reduce((sum, tip) => [sum[0] + tip.x / tips.length, sum[1] + tip.y / tips.length], [0, 0]);
  const lowest = Math.min(...tips.map(tip => tip.top));
  const starts = [average, ...tips.map(tip => [tip.x, tip.y])];
  for (const [x, y] of starts) {
    const branchRise = tips.map(tip => tip.top - Math.hypot(x - tip.x, y - tip.y) / 0.9);
    const z = Math.min(lowest * 0.56, ...branchRise);
    if (z < 3) continue;
    const junction = [x, y, z];
    if (clearBelowSurface([x, y, 0], junction, surface)
      && tips.every(tip => clearBelowSurface(junction, [tip.x, tip.y, tip.top], surface))) return junction;
  }
  return null;
}

function clearBelowSurface(start, end, surface) {
  const { hitZ, columns, rows, lowX, lowY, stepX, stepY } = surface;
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const dz = end[2] - start[2];
  const samples = Math.max(1, Math.ceil(3 * Math.max(Math.abs(dx) / stepX, Math.abs(dy) / stepY)));
  for (let step = 0; step <= samples; step++) {
    const t = step / samples;
    const col = Math.floor((start[0] + dx * t - lowX) / stepX);
    const row = Math.floor((start[1] + dy * t - lowY) / stepY);
    if (col < 0 || col >= columns || row < 0 || row >= rows) continue;
    if (hitZ[row * columns + col] + epsilon < start[2] + dz * t) return false;
  }
  return true;
}

export function generateTreeSupports(geometry, scale, options) {
  const surface = sampleSupportSurface(geometry, scale, options);
  const tips = surface?.supports.sort((a, b) => b.top - a.top) ?? [];
  const segments = [];
  const feet = [];
  const remaining = new Set(tips);

  for (const first of tips) {
    if (!remaining.delete(first)) continue;
    const group = [first];
    let junction = null;
    const nearest = [...remaining].map(tip => ({ tip, distance: Math.hypot(tip.x - first.x, tip.y - first.y) }))
      .filter(({ tip, distance }) => distance <= 25 && distance <= 0.86 * Math.min(tip.top, first.top))
      .sort((a, b) => a.distance - b.distance);
    for (const { tip } of nearest) {
      const nextJunction = findJunction([...group, tip], surface);
      if (!nextJunction) continue;
      group.push(tip);
      remaining.delete(tip);
      junction = nextJunction;
      if (group.length === 4) break;
    }

    const [x, y] = junction ?? [first.x, first.y];
    const edgeClearance = Math.min(surface.bedHalfSize - Math.abs(x), surface.bedHalfSize - Math.abs(y));
    const thickness = Math.min(...group.map(tip => tip.radius));
    const footRadius = Math.min(edgeClearance, thickness * (2.65 + group.length * 0.38));
    const rootRadius = Math.min(footRadius * 0.78, thickness * (1.65 + group.length * 0.3));
    const taper = Math.min(rootRadius, thickness * 1.12);
    feet.push({ x, y, radius: footRadius });

    if (!junction) {
      const shoulder = [x, y, first.top * 0.68];
      segments.push({ start: [x, y, 0], end: shoulder, startRadius: rootRadius, endRadius: taper });
      segments.push({ start: shoulder, end: [x, y, first.top], startRadius: taper, endRadius: first.radius * 0.69 });
      continue;
    }

    segments.push({ start: [x, y, 0], end: junction, startRadius: rootRadius, endRadius: taper });
    for (const tip of group) {
      const end = [tip.x, tip.y, tip.top];
      const shoulder = [x + (tip.x - x) * 0.73, y + (tip.y - y) * 0.73, junction[2] + (tip.top - junction[2]) * 0.63];
      if (clearBelowSurface(junction, shoulder, surface) && clearBelowSurface(shoulder, end, surface)) {
        segments.push({ start: junction, end: shoulder, startRadius: taper, endRadius: tip.radius * 0.88 });
        segments.push({ start: shoulder, end, startRadius: tip.radius * 0.88, endRadius: tip.radius * 0.69 });
      } else {
        segments.push({ start: junction, end, startRadius: taper, endRadius: tip.radius * 0.69 });
      }
    }
  }

  return { segments, feet, tipCount: tips.length };
}
