const FLOATS_PER_SEGMENT = 6;
const AXIS_READERS = ['getX', 'getY', 'getZ'];
const MAX_RAW_SEGMENTS = 32768;
const MAX_CHAIN_POINTS = 65;
const ENDPOINT_WELD_RATIO = 0.0002;
const CONTOUR_ERROR_RATIO = 0.016;

function readPositions(attribute) {
  const array = attribute?.array;
  if (ArrayBuffer.isView(array) && attribute.itemSize === 3
      && !attribute.normalized && !attribute.isInterleavedBufferAttribute
      && array.length >= attribute.count * 3 && typeof array[0] === 'number') {
    return (vertex, axis) => array[vertex * 3 + axis];
  }
  if (AXIS_READERS.every(name => typeof attribute?.[name] === 'function')) {
    return (vertex, axis) => attribute[AXIS_READERS[axis]](vertex);
  }
  return null;
}

function readIndex(attribute) {
  if (!attribute) return index => index;
  const array = attribute.array;
  if (ArrayBuffer.isView(array) && attribute.itemSize === 1
      && !attribute.normalized && !attribute.isInterleavedBufferAttribute
      && array.length >= attribute.count && typeof array[0] === 'number') {
    return index => array[index];
  }
  return typeof attribute.getX === 'function' ? index => attribute.getX(index) : null;
}

function makeGrid({axis, start, step, count} = {}) {
  if (!Number.isInteger(axis) || axis < 0 || axis > 2 || !Number.isFinite(start)
      || !Number.isFinite(step) || step <= 0 || !Number.isSafeInteger(count) || count <= 0) return null;
  const end = start + (count - 1) * step;
  if (!Number.isFinite(end) || (count > 1 && start + step <= start)) return null;
  return {axis, start, step, count, end};
}

function projectAxis(read, count, elements, axis) {
  const values = new Float64Array(count);
  const x = elements[axis], y = elements[axis + 4], z = elements[axis + 8], offset = elements[axis + 12];
  for (let vertex = 0; vertex < count; vertex += 1) {
    values[vertex] = x * read(vertex, 0) + y * read(vertex, 1) + z * read(vertex, 2) + offset;
  }
  return values;
}

function scanGrid(grid, projected, count, readVertex, visit) {
  const {start, step, count: planes, end} = grid;
  for (let i = 0; i + 2 < count; i += 3) {
    const a = readVertex(i), b = readVertex(i + 1), c = readVertex(i + 2);
    const pa = projected[a], pb = projected[b], pc = projected[c];
    const min = Math.min(pa, pb, pc), max = Math.max(pa, pb, pc);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max || min > end || max <= start) continue;

    let first = Math.max(0, Math.floor((min - start) / step));
    let last = Math.min(planes - 1, Math.floor((max - start) / step));
    // Include the lower edge of a triangle and exclude the upper edge.
    if (first > 0 && start + (first - 1) * step >= min) first -= 1;
    else if (start + first * step < min) first += 1;
    if (start + last * step >= max) last -= 1;
    else if (last + 1 < planes && start + (last + 1) * step < max) last += 1;
    // A plane touching a single vertex has no line segment.
    const lowVertices = Number(pa === min) + Number(pb === min) + Number(pc === min);
    if (lowVertices === 1 && start + first * step === min) first += 1;
    if (first <= last) visit(a, b, c, pa, pb, pc, first, last);
  }
}

function writeSegment(read, target, offset, plane, a, b, c, pa, pb, pc) {
  const highA = pa > plane, highB = pb > plane, highC = pc > plane;
  // Intersect the two edges incident to the vertex on its own side of the plane.
  if (highA === highB) {
    [a, b, c] = [c, a, b];
    [pa, pb, pc] = [pc, pa, pb];
  } else if (highA === highC) {
    [a, b] = [b, a];
    [pa, pb] = [pb, pa];
  }
  return writeCrossing(read, target, offset, plane, a, b, pa, pb)
    && writeCrossing(read, target, offset + 3, plane, a, c, pa, pc)
    && (target[offset] !== target[offset + 3]
      || target[offset + 1] !== target[offset + 4] || target[offset + 2] !== target[offset + 5]);
}

function writeCrossing(read, target, offset, plane, a, b, pa, pb) {
  // Evaluate shared edges in the same order, even if triangles have opposite windings.
  if (pa > pb) {
    [a, b] = [b, a];
    [pa, pb] = [pb, pa];
  }
  const ratio = (plane - pa) / (pb - pa);
  for (let axis = 0; axis < 3; axis += 1) {
    const value = Math.fround((1 - ratio) * read(a, axis) + ratio * read(b, axis));
    if (!Number.isFinite(value)) return false;
    target[offset + axis] = value;
  }
  return true;
}

function selectSegments(capacity, spill) {
  const positions = new Float32Array(capacity * FLOATS_PER_SEGMENT);
  const lengths = new Float64Array(capacity);
  const order = new Uint32Array(capacity);
  let size = 0;

  function offer(source, from, to, length) {
    const full = size === capacity;
    if (!capacity || (full && length <= lengths[order[0]])) {
      spill?.offer(source, from, to, length);
      return;
    }
    const slot = full ? order[0] : size++;
    const offset = slot * FLOATS_PER_SEGMENT;
    if (full) spill?.offer(positions, offset, offset + 3, lengths[slot]);
    for (let axis = 0; axis < 3; axis += 1) {
      positions[offset + axis] = source[from + axis];
      positions[offset + 3 + axis] = source[to + axis];
    }
    lengths[slot] = length;

    let at = full ? 0 : slot;
    if (full) {
      while (at * 2 + 1 < size) {
        const left = at * 2 + 1, right = left + 1;
        const child = right < size && lengths[order[right]] < lengths[order[left]] ? right : left;
        if (length <= lengths[order[child]]) break;
        order[at] = order[child];
        at = child;
      }
    } else {
      while (at > 0) {
        const parent = (at - 1) >>> 1;
        if (length >= lengths[order[parent]]) break;
        order[at] = order[parent];
        at = parent;
      }
    }
    order[at] = slot;
  }

  function appendTo(target, offset, count = size) {
    if (count === size) {
      target.set(positions.subarray(0, size * FLOATS_PER_SEGMENT), offset);
    } else if (count > 0) {
      const ranked = order.slice(0, size).sort((a, b) => lengths[b] - lengths[a] || a - b);
      for (let i = 0; i < count; i += 1) {
        const start = ranked[i] * FLOATS_PER_SEGMENT;
        target.set(positions.subarray(start, start + FLOATS_PER_SEGMENT), offset + i * FLOATS_PER_SEGMENT);
      }
    }
    return offset + count * FLOATS_PER_SEGMENT;
  }

  return {offer, appendTo, get size() { return size; }};
}

function simplifyChain(raw, chain, first, last, toleranceSquared, selection) {
  const start = chain[first], end = chain[last];
  const dx = raw[end] - raw[start], dy = raw[end + 1] - raw[start + 1], dz = raw[end + 2] - raw[start + 2];
  const length = dx * dx + dy * dy + dz * dz;
  let furthest = -1, maxError = toleranceSquared;
  for (let i = first + 1; i < last; i += 1) {
    const p = chain[i];
    const x = raw[p] - raw[start], y = raw[p + 1] - raw[start + 1], z = raw[p + 2] - raw[start + 2];
    const along = length > 0 ? Math.min(1, Math.max(0, (x * dx + y * dy + z * dz) / length)) : 0;
    const error = (x - along * dx) ** 2 + (y - along * dy) ** 2 + (z - along * dz) ** 2;
    if (error > maxError) {
      furthest = i;
      maxError = error;
    }
  }
  if (furthest >= 0) {
    simplifyChain(raw, chain, first, furthest, toleranceSquared, selection);
    simplifyChain(raw, chain, furthest, last, toleranceSquared, selection);
  } else if (length > 0) {
    selection.offer(raw, start, end, length);
  }
}

function collectContours(grid, projected, count, read, readVertex, weld, toleranceSquared, selection) {
  const slots = Math.min(MAX_RAW_SEGMENTS, Math.floor(count / 3) * grid.count);
  const raw = new Float32Array(slots * FLOATS_PER_SEGMENT);
  const next = new Int32Array(slots);
  const joins = new Int32Array(slots * 2);
  const seen = new Uint8Array(slots);
  const chain = new Int32Array(MAX_CHAIN_POINTS);
  const heads = new Map();
  let size = 0;

  function endpointKey(endpoint) {
    const at = endpoint * 3;
    const x = Math.round(raw[at] / weld), y = Math.round(raw[at + 1] / weld), z = Math.round(raw[at + 2] / weld);
    return `${x},${y},${z}`;
  }

  function trace(endpoint) {
    chain[0] = endpoint * 3;
    let length = 1;
    while (endpoint !== -1 && !seen[endpoint >>> 1]) {
      seen[endpoint >>> 1] = 1;
      const end = endpoint ^ 1;
      chain[length++] = end * 3;
      if (length === MAX_CHAIN_POINTS) {
        simplifyChain(raw, chain, 0, length - 1, toleranceSquared, selection);
        chain[0] = end * 3;
        length = 1;
      }
      endpoint = joins[end];
    }
    if (length > 1) simplifyChain(raw, chain, 0, length - 1, toleranceSquared, selection);
  }

  function flush() {
    joins.fill(-1, 0, size * 2);
    seen.fill(0, 0, size);
    const endpoints = new Map();
    // Trace each plane independently so vertices from different planes cannot join.
    for (const head of heads.values()) {
      endpoints.clear();
      for (let id = head; id !== -1; id = next[id]) {
        const left = id * 2, right = left + 1;
        const leftKey = endpointKey(left), rightKey = endpointKey(right);
        // A sub-tolerance interval joins no separate contour nodes.
        if (leftKey === rightKey) {
          seen[id] = 1;
          continue;
        }
        for (let endpoint = left; endpoint <= right; endpoint += 1) {
          const key = endpoint === left ? leftKey : rightKey;
          const prior = endpoints.get(key);
          if (prior === undefined) endpoints.set(key, endpoint);
          else if (prior >= 0) {
            const partner = joins[prior];
            if (partner === -1) {
              joins[prior] = endpoint;
              joins[endpoint] = prior;
            } else {
              // Leave junctions unmerged.
              joins[partner] = -1;
              joins[prior] = -1;
              endpoints.set(key, -1);
            }
          }
        }
      }
      for (let id = head; id !== -1; id = next[id]) {
        const left = id * 2, right = left + 1;
        if (!seen[id] && (joins[left] === -1 || joins[right] === -1)) trace(joins[left] === -1 ? left : right);
      }
      for (let id = head; id !== -1; id = next[id]) {
        if (!seen[id]) trace(id * 2);
      }
    }
    heads.clear();
    size = 0;
  }

  scanGrid(grid, projected, count, readVertex, (a, b, c, pa, pb, pc, first, last) => {
    for (let i = first; i <= last; i += 1) {
      const plane = grid.start + i * grid.step;
      if (!writeSegment(read, raw, size * FLOATS_PER_SEGMENT, plane, a, b, c, pa, pb, pc)) continue;
      next[size] = heads.get(i) ?? -1;
      heads.set(i, size);
      size += 1;
      if (size === slots) flush();
    }
  });
  if (size) flush();
}

// Each returned endpoint comes from a source edge in mesh-local space.
// Grid planes are defined in model-root space and the limit counts line segments.
export function createModelContourPositions(geometry, matrix, grids, limit) {
  if (!Array.isArray(grids) || !Number.isSafeInteger(limit)
      || limit < 1 || limit > Math.floor(0xffffffff / FLOATS_PER_SEGMENT)) return new Float32Array();
  const elements = matrix?.elements;
  if (elements?.length !== 16 || !Array.from(elements).every(Number.isFinite)) return new Float32Array();
  const position = geometry?.attributes?.position
    ?? (typeof geometry?.getAttribute === 'function' ? geometry.getAttribute('position') : null);
  const index = geometry?.index ?? (typeof geometry?.getIndex === 'function' ? geometry.getIndex() : null);
  const count = index?.count ?? position?.count;
  if (!Number.isSafeInteger(position?.count) || position.count < 3
      || !Number.isSafeInteger(count) || count < 3) return new Float32Array();
  const read = readPositions(position), readVertex = readIndex(index);
  if (!read || !readVertex) return new Float32Array();

  const sheets = grids.filter(Boolean).map(makeGrid).filter(Boolean);
  if (!sheets.length) return new Float32Array();
  const projections = new Map();
  // Guarantee each grid a fair share, then fill the slack with the longest remaining segments.
  const extras = selectSegments(limit);
  const selections = sheets.map((grid, i) => {
    const {axis} = grid;
    const localStep = grid.step / Math.hypot(elements[axis], elements[axis + 4], elements[axis + 8]);
    const weld = localStep * ENDPOINT_WELD_RATIO;
    const toleranceSquared = (localStep * CONTOUR_ERROR_RATIO) ** 2;
    const quota = Math.floor(limit / sheets.length) + Number(i < limit % sheets.length);
    const selected = selectSegments(quota, extras);
    if (Number.isFinite(toleranceSquared) && weld > 0) {
      if (!projections.has(axis)) projections.set(axis, projectAxis(read, position.count, elements, axis));
      collectContours(grid, projections.get(axis), count, read, readVertex, weld, toleranceSquared, selected);
    }
    return selected;
  });
  const reserved = selections.reduce((total, selected) => total + selected.size, 0);
  const extra = Math.min(extras.size, limit - reserved);
  const positions = new Float32Array((reserved + extra) * FLOATS_PER_SEGMENT);
  const offset = selections.reduce((at, selected) => selected.appendTo(positions, at), 0);
  extras.appendTo(positions, offset, extra);
  return positions;
}
