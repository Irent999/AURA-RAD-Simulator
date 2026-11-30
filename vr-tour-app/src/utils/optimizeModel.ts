import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface MergeStats {
  meshesBefore: number;
  meshesAfter: number;
  merged: number;
}

export interface InstanceStats {
  groupsInstanced: number;
  meshesInstanced: number;
}

export interface ModelRenderStats {
  meshes: number;
  triangles: number;
}

const GRID = 4; // пространственные чанки: сохраняют frustum culling после слияния

const _box = new THREE.Box3();
const _c = new THREE.Vector3();
const _s = new THREE.Vector3();
const _rootInv = new THREE.Matrix4();
const _rel = new THREE.Matrix4();
const _triA = new THREE.Vector3();
const _triB = new THREE.Vector3();
const _triC = new THREE.Vector3();

/**
 * Вычисляет мировой Box3 только по видимым мешам (Three.js Box3.setFromObject учитывает и скрытые).
 */
export function computeVisibleBox(root: THREE.Object3D, out = new THREE.Box3()): THREE.Box3 {
  root.updateMatrixWorld(true);
  out.makeEmpty();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab || !mesh.geometry) return;
    _box.setFromObject(mesh);
    if (!_box.isEmpty()) out.union(_box);
  });
  return out;
}

function isGreenGrassMaterial(mat: THREE.Material | THREE.Material[]): boolean {
  const list = Array.isArray(mat) ? mat : [mat];
  return list.some((m) => {
    const col = (m as THREE.MeshStandardMaterial)?.color;
    if (!col) return false;
    return col.g > col.r * 1.05 && col.g >= col.b * 0.96 && col.g > 0.14;
  });
}

function isMonochromeGrayMaterial(mat: THREE.Material | THREE.Material[]): boolean {
  const list = Array.isArray(mat) ? mat : [mat];
  if (list.length === 0) return false;
  return list.every((m) => {
    const std = m as THREE.MeshStandardMaterial;
    if (!std || !std.color) return false;
    if (std.transparent && std.opacity < 0.85) return false;
    const { r, g, b } = std.color;
    const chMax = Math.max(r, g, b);
    const chMin = Math.min(r, g, b);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return chMax - chMin < 0.09 && lum >= 0.08 && lum <= 0.85;
  });
}

/**
 * Обнаруживает и полностью удаляет из сцены плоскую серую подложку/плиту, выступающую по периметру
 * вокруг зелёного ландшафтного участка модели (не затрагивая внутренние дороги и площадки внутри АЭС).
 */
export function hideOuterGrayPerimeterSlabs(root: THREE.Object3D): number {
  root.updateMatrixWorld(true);
  const wholeBox = computeVisibleBox(root);
  if (wholeBox.isEmpty()) return 0;
  const wholeSize = wholeBox.getSize(new THREE.Vector3());
  const wholeArea = Math.max(wholeSize.x * wholeSize.z, 1e-3);

  const greenBox = new THREE.Box3();
  let greenMinY = Infinity;
  let greenMaxY = -Infinity;

  const candidates: Array<{
    mesh: THREE.Mesh;
    box: THREE.Box3;
    size: THREE.Vector3;
    area: number;
  }> = [];

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || !mesh.geometry) return;
    _box.setFromObject(mesh);
    if (_box.isEmpty()) return;
    _box.getSize(_s);
    const area = _box.getSize(_s).x * _s.z;
    const maxH = Math.max(_s.x, _s.z, 1e-6);
    const thinness = _s.y / maxH;

    if (
      mesh.material &&
      isGreenGrassMaterial(mesh.material) &&
      area >= wholeArea * 0.05 &&
      thinness <= 0.16 &&
      _box.min.y <= wholeBox.min.y + wholeSize.y * 0.38
    ) {
      greenBox.union(_box);
      if (_box.min.y < greenMinY) greenMinY = _box.min.y;
      if (_box.max.y > greenMaxY) greenMaxY = _box.max.y;
    }

    candidates.push({
      mesh,
      box: _box.clone(),
      size: _s.clone(),
      area,
    });
  });

  const toRemove: THREE.Mesh[] = [];
  const gSize = greenBox.isEmpty() ? wholeSize : greenBox.getSize(new THREE.Vector3());
  const epsX = Math.max(gSize.x * 0.012, 1e-3);
  const epsZ = Math.max(gSize.z * 0.012, 1e-3);

  for (const item of candidates) {
    const { mesh, box, size, area } = item;
    const name = (mesh.name || '').toLowerCase();
    const maxH = Math.max(size.x, size.z, 1e-6);
    const thinness = size.y / maxH;
    const posAttr = mesh.geometry.attributes.position as THREE.BufferAttribute | undefined;
    const vertCount = posAttr?.count ?? 0;

    if (/baseplate|siteslab|groundplane|подлож|плита_основ|perimeter_slab/i.test(name) && thinness < 0.08) {
      toRemove.push(mesh);
      continue;
    }

    if (!mesh.material || !isMonochromeGrayMaterial(mesh.material)) continue;
    if (thinness > 0.075 || size.y > Math.max(wholeSize.y * 0.14, maxH * 0.06)) continue;
    if (box.min.y > wholeBox.min.y + wholeSize.y * 0.30) continue;

    if (!greenBox.isEmpty()) {
      const protrudesOut =
        box.min.x < greenBox.min.x - epsX ||
        box.max.x > greenBox.max.x + epsX ||
        box.min.z < greenBox.min.z - epsZ ||
        box.max.z > greenBox.max.z + epsZ;

      const sitsAtOrBelowGreen = box.max.y <= greenMaxY + Math.max(wholeSize.y * 0.04, 1e-3);
      const isHugeOuterSlab = area >= (gSize.x * gSize.z) * 0.85 && protrudesOut && sitsAtOrBelowGreen;
      const isSimplePerimeterRing =
        vertCount <= 256 &&
        protrudesOut &&
        sitsAtOrBelowGreen &&
        area >= (gSize.x * gSize.z) * 0.28;

      if (isHugeOuterSlab || isSimplePerimeterRing) {
        toRemove.push(mesh);
      }
    } else if (vertCount <= 64 && area >= wholeArea * 0.82 && box.max.y <= wholeBox.min.y + wholeSize.y * 0.12) {
      toRemove.push(mesh);
    }
  }

  for (const mesh of toRemove) {
    mesh.visible = false;
    mesh.userData.hiddenGraySlab = true;
    mesh.removeFromParent();
    mesh.geometry?.dispose();
  }

  return toRemove.length;
}

/**
 * Пространственная кластеризация зданий/сооружений по сетке высот XZ.
 * Работает даже для CAD-сборок, где здания объединены по материалам в один гигантский меш
 * размером во всю карту: отсекает пустые поля и дальний рельеф, оставляя компактный `stationBox`.
 */
export function computeElevatedClusterBox(
  root: THREE.Object3D,
  wholeBox: THREE.Box3,
  wholeSize: THREE.Vector3,
  lowGroundY: number
): THREE.Box3 {
  const GRID_N = 96;
  const spanX = Math.max(wholeSize.x, 1e-3);
  const spanZ = Math.max(wholeSize.z, 1e-3);
  const maxHoriz = Math.max(spanX, spanZ);
  const elevThresh = Math.max(wholeSize.y * 0.05, maxHoriz * 0.0045);
  const minStructY = lowGroundY + elevThresh;

  const cellCount = new Uint32Array(GRID_N * GRID_N);
  const cellMaxY = new Float32Array(GRID_N * GRID_N);
  cellMaxY.fill(-Infinity);

  const markPoint = (px: number, py: number, pz: number) => {
    if (py <= minStructY) return;
    const gx = Math.min(GRID_N - 1, Math.max(0, Math.floor(((px - wholeBox.min.x) / spanX) * GRID_N)));
    const gz = Math.min(GRID_N - 1, Math.max(0, Math.floor(((pz - wholeBox.min.z) / spanZ) * GRID_N)));
    const idx = gz * GRID_N + gx;
    cellCount[idx] = (cellCount[idx] ?? 0) + 1;
    if (py > cellMaxY[idx]!) cellMaxY[idx] = py;
  };

  root.updateMatrixWorld(true);
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (
      !mesh.isMesh ||
      !mesh.visible ||
      mesh.userData.hiddenGraySlab ||
      mesh.userData.isTerrainMesh ||
      !mesh.geometry
    ) {
      return;
    }
    const pos = mesh.geometry.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos || pos.count === 0) return;

    _box.setFromObject(mesh);
    if (_box.isEmpty() || _box.max.y <= minStructY) return;
    _box.getSize(_s);
    const mw = mesh.matrixWorld;

    const index = mesh.geometry.index;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    const isLargeSpread = _s.x > spanX * 0.14 || _s.z > spanZ * 0.14;

    if (isLargeSpread && triCount > 0) {
      const step = Math.max(1, Math.floor(triCount / 22000));
      for (let t = 0; t < triCount; t += step) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        _triA.fromBufferAttribute(pos, i0).applyMatrix4(mw);
        _triB.fromBufferAttribute(pos, i1).applyMatrix4(mw);
        _triC.fromBufferAttribute(pos, i2).applyMatrix4(mw);
        if (Math.max(_triA.y, _triB.y, _triC.y) <= minStructY) continue;
        markPoint(_triA.x, _triA.y, _triA.z);
        markPoint(_triB.x, _triB.y, _triB.z);
        markPoint(_triC.x, _triC.y, _triC.z);
        markPoint(
          (_triA.x + _triB.x + _triC.x) / 3,
          (_triA.y + _triB.y + _triC.y) / 3,
          (_triA.z + _triB.z + _triC.z) / 3
        );
      }
    } else {
      const step = Math.max(1, Math.floor(pos.count / 12000));
      for (let i = 0; i < pos.count; i += step) {
        _triA.fromBufferAttribute(pos, i).applyMatrix4(mw);
        markPoint(_triA.x, _triA.y, _triA.z);
      }
    }
  });

  // Кластеризация занятых ячеек (связность с шагом <= 2 ячейки)
  const visited = new Uint8Array(GRID_N * GRID_N);
  interface GridCluster {
    minGx: number;
    maxGx: number;
    minGz: number;
    maxGz: number;
    minY: number;
    maxY: number;
    cells: number;
    weight: number;
  }
  const clusters: GridCluster[] = [];
  const queue: number[] = [];

  for (let gz = 0; gz < GRID_N; gz += 1) {
    for (let gx = 0; gx < GRID_N; gx += 1) {
      const start = gz * GRID_N + gx;
      if (visited[start] || cellCount[start]! === 0) continue;
      visited[start] = 1;
      queue.length = 0;
      queue.push(start);

      const cl: GridCluster = {
        minGx: gx,
        maxGx: gx,
        minGz: gz,
        maxGz: gz,
        minY: lowGroundY,
        maxY: cellMaxY[start]!,
        cells: 0,
        weight: 0,
      };

      while (queue.length > 0) {
        const cur = queue.pop()!;
        const cgx = cur % GRID_N;
        const cgz = Math.floor(cur / GRID_N);
        cl.cells += 1;
        cl.minGx = Math.min(cl.minGx, cgx);
        cl.maxGx = Math.max(cl.maxGx, cgx);
        cl.minGz = Math.min(cl.minGz, cgz);
        cl.maxGz = Math.max(cl.maxGz, cgz);
        const cMax = cellMaxY[cur]!;
        if (cMax > cl.maxY) cl.maxY = cMax;
        cl.weight += Math.max(0.01, cMax - lowGroundY) * Math.log(1 + cellCount[cur]!);

        for (let dz = -2; dz <= 2; dz += 1) {
          const nz = cgz + dz;
          if (nz < 0 || nz >= GRID_N) continue;
          for (let dx = -2; dx <= 2; dx += 1) {
            const nx = cgx + dx;
            if (nx < 0 || nx >= GRID_N) continue;
            const nIdx = nz * GRID_N + nx;
            if (!visited[nIdx] && cellCount[nIdx]! > 0) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }
      }

      if (cl.cells >= 2) {
        clusters.push(cl);
      }
    }
  }

  if (clusters.length === 0) {
    return new THREE.Box3();
  }

  clusters.sort((a, b) => b.weight - a.weight);
  const core = clusters[0]!;
  let minGx = core.minGx;
  let maxGx = core.maxGx;
  let minGz = core.minGz;
  let maxGz = core.maxGz;
  let maxY = core.maxY;

  // Присоединяем только крупные соседние технологические группы (например, градирни/ОРУ рядом с ядром),
  // игнорируя мелкие далёкие объекты в поле.
  let mergedAny = true;
  const usedCl = new Uint8Array(clusters.length);
  usedCl[0] = 1;
  while (mergedAny) {
    mergedAny = false;
    const bridgeCells = Math.max(5, Math.min(12, Math.round(Math.max(maxGx - minGx, maxGz - minGz) * 0.25)));
    for (let i = 1; i < clusters.length; i += 1) {
      if (usedCl[i]) continue;
      const cl = clusters[i]!;
      if (cl.cells < 4 && cl.weight < core.weight * 0.04) continue;
      const gapX = Math.max(0, cl.minGx - maxGx, minGx - cl.maxGx);
      const gapZ = Math.max(0, cl.minGz - maxGz, minGz - cl.maxGz);
      if (Math.hypot(gapX, gapZ) <= bridgeCells) {
        minGx = Math.min(minGx, cl.minGx);
        maxGx = Math.max(maxGx, cl.maxGx);
        minGz = Math.min(minGz, cl.minGz);
        maxGz = Math.max(maxGz, cl.maxGz);
        maxY = Math.max(maxY, cl.maxY);
        usedCl[i] = 1;
        mergedAny = true;
      }
    }
  }

  const cellW = spanX / GRID_N;
  const cellD = spanZ / GRID_N;
  const marginX = cellW * 1.5;
  const marginZ = cellD * 1.5;

  return new THREE.Box3(
    new THREE.Vector3(
      Math.max(wholeBox.min.x, wholeBox.min.x + minGx * cellW - marginX),
      lowGroundY,
      Math.max(wholeBox.min.z, wholeBox.min.z + minGz * cellD - marginZ)
    ),
    new THREE.Vector3(
      Math.min(wholeBox.max.x, wholeBox.min.x + (maxGx + 1) * cellW + marginX),
      Math.min(wholeBox.max.y, maxY),
      Math.min(wholeBox.max.z, wholeBox.min.z + (maxGz + 1) * cellD + marginZ)
    )
  );
}

export function countGeometryStats(root: THREE.Object3D): ModelRenderStats {
  let meshes = 0;
  let triangles = 0;
  root.traverse((o) => {
    const m = o as THREE.Mesh & { isInstancedMesh?: boolean; count?: number };
    if (!m.isMesh || !m.visible || m.userData.hiddenGraySlab || !m.geometry) return;
    meshes += 1;
    const pos = m.geometry.attributes.position;
    const baseTris = m.geometry.index
      ? Math.floor(m.geometry.index.count / 3)
      : pos
        ? Math.floor(pos.count / 3)
        : 0;
    const copies = m.isInstancedMesh ? (m.count ?? 1) : 1;
    triangles += baseTris * copies;
  });
  return { meshes, triangles };
}

function materialSignature(mat: THREE.Material): string | null {
  if (
    !(mat instanceof THREE.MeshStandardMaterial) &&
    !(mat instanceof THREE.MeshPhysicalMaterial) &&
    !(mat instanceof THREE.MeshBasicMaterial)
  ) {
    return null;
  }
  const std = mat as THREE.MeshStandardMaterial;
  const colorHex = std.color ? std.color.getHexString() : 'ffffff';
  const emissiveHex = std.emissive ? std.emissive.getHexString() : '000000';
  const roughness = typeof std.roughness === 'number' ? std.roughness.toFixed(3) : 'na';
  const metalness = typeof std.metalness === 'number' ? std.metalness.toFixed(3) : 'na';
  return [
    mat.type,
    colorHex,
    emissiveHex,
    roughness,
    metalness,
    mat.opacity.toFixed(3),
    mat.transparent ? 1 : 0,
    mat.alphaTest.toFixed(3),
    mat.side,
    mat.vertexColors ? 1 : 0,
    std.map?.uuid ?? '',
    std.normalMap?.uuid ?? '',
    std.roughnessMap?.uuid ?? '',
    std.metalnessMap?.uuid ?? '',
  ].join('|');
}

/**
 * Дедупликация материалов CAD-сборки: многие экспортёры (STEP/SolidWorks) создают
 * сотни отдельных материалов с идентичными параметрами. Объединение в общий
 * пул позволяет mergeStaticMeshes склеить в разы больше геометрий.
 */
export function deduplicateMaterials(root: THREE.Object3D): number {
  const pool = new Map<string, THREE.Material>();
  const obsolete = new Set<THREE.Material>();
  let replaced = 0;

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const replaceMat = (mat: THREE.Material): THREE.Material => {
      const sig = materialSignature(mat);
      if (!sig) return mat;
      const existing = pool.get(sig);
      if (existing) {
        if (existing !== mat) {
          obsolete.add(mat);
          replaced += 1;
        }
        return existing;
      }
      pool.set(sig, mat);
      return mat;
    };

    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map(replaceMat);
    } else {
      mesh.material = replaceMat(mesh.material);
    }
  });

  for (const m of obsolete) {
    m.dispose();
  }
  return replaced;
}

function attributeSignature(geo: THREE.BufferGeometry): string {
  const names = Object.keys(geo.attributes).sort();
  const parts = names.map((n) => {
    const a = geo.attributes[n] as THREE.BufferAttribute;
    return `${n}:${a.itemSize}:${a.normalized ? 1 : 0}:${a.array.constructor.name}`;
  });
  return `${parts.join('|')}#${geo.index ? 'i' : 'n'}`;
}

/**
 * Склеивает статические меши с одинаковым материалом и одинаковой схемой атрибутов в чанки сетки GRID³.
 * Это снижает число draw calls, не теряя frustum culling целиком.
 */
export function mergeStaticMeshes(
  root: THREE.Object3D,
  unitScale = 1,
  groundY = 0
): MergeStats {
  root.updateMatrixWorld(true);
  const all: THREE.Mesh[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh && mesh.visible && !mesh.userData.hiddenGraySlab && !mesh.userData.isCadGlass) {
      all.push(mesh);
    }
  });

  const rootBox = computeVisibleBox(root);
  const size = rootBox.getSize(new THREE.Vector3());
  _rootInv.copy(root.matrixWorld).invert();

  const minFloorHoriz = Math.max(0.8, 2.0 * unitScale);
  const maxFloorTop = groundY + Math.max(24 * unitScale, size.y * 0.55);
  const maxFlatHeight = Math.max(2.2, 5.0 * unitScale);
  const minSlabArea = Math.max(12, 32 * unitScale * unitScale);
  const maxSlabThick = Math.max(size.y * 0.25, 8.0 * unitScale);

  const groups = new Map<string, THREE.Mesh[]>();
  for (const mesh of all) {
    const m = mesh as THREE.Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean };
    const mat = mesh.material;
    if (
      m.isSkinnedMesh ||
      m.isInstancedMesh ||
      Array.isArray(mat) ||
      !mesh.geometry ||
      (mesh.geometry.morphAttributes && Object.keys(mesh.geometry.morphAttributes).length > 0)
    ) {
      continue;
    }
    _rel.multiplyMatrices(_rootInv, mesh.matrixWorld);
    if (_rel.determinant() < 0) continue;
    if (!mesh.geometry.attributes.position) continue;

    _box.setFromObject(mesh);
    _box.getCenter(_c);
    _box.getSize(_s);
    const area = _s.x * _s.z;
    const isFloorCandidate =
      Boolean(mesh.userData.isTerrainMesh) ||
      (_box.min.y <= maxFloorTop &&
        _s.x >= minFloorHoriz &&
        _s.z >= minFloorHoriz &&
        (_s.y <= maxFlatHeight || (area >= minSlabArea && _s.y <= maxSlabThick)));
    if (isFloorCandidate) {
      mesh.userData.isWalkableFloor = true;
    }

    const cell = (axis: 'x' | 'y' | 'z') => {
      const span = Math.max(size[axis], 1e-6);
      return Math.min(GRID - 1, Math.max(0, Math.floor(((_c[axis] - rootBox.min[axis]) / span) * GRID)));
    };
    const tFlag = mesh.userData.isTerrainMesh ? 't' : 's';
    const key = `${(mat as THREE.Material).uuid}|${attributeSignature(mesh.geometry)}|${tFlag}|${isFloorCandidate ? 'f' : 'w'}|${cell('x')}.${cell('y')}.${cell('z')}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(mesh);
  }

  let merged = 0;
  let created = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const geos: THREE.BufferGeometry[] = [];
    for (const mesh of list) {
      const g = mesh.geometry.clone();
      _rel.multiplyMatrices(_rootInv, mesh.matrixWorld);
      g.applyMatrix4(_rel);
      geos.push(g);
    }
    const mergedGeo = mergeGeometries(geos, false);
    for (const g of geos) g.dispose();
    if (!mergedGeo) continue;
    mergedGeo.computeBoundingBox();
    mergedGeo.computeBoundingSphere();
    const out = new THREE.Mesh(mergedGeo, list[0]!.material);
    out.name = `merged_${created}`;
    out.userData.isCadStaticMesh = true;
    if (list[0]!.userData.isTerrainMesh) {
      out.userData.isTerrainMesh = true;
    }
    if (list[0]!.userData.isWalkableFloor) {
      out.userData.isWalkableFloor = true;
    }
    root.add(out);
    created += 1;
    for (const mesh of list) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      merged += 1;
    }
  }
  return { meshesBefore: all.length, meshesAfter: all.length - merged + created, merged };
}

/**
 * Конвертирует оставшиеся повторяющиеся элементы (например, с отрицательным определителем
 * матрицы или общим geometry.uuid) в THREE.InstancedMesh для сокращения draw calls.
 */
export function instanceRepeatedMeshes(root: THREE.Object3D, minCount = 6): InstanceStats {
  root.updateMatrixWorld(true);
  _rootInv.copy(root.matrixWorld).invert();

  const buckets = new Map<string, THREE.Mesh[]>();
  root.traverse((o) => {
    const m = o as THREE.Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean };
    if (
      !m.isMesh ||
      !m.visible ||
      m.userData.hiddenGraySlab ||
      m.userData.isCadGlass ||
      m.isSkinnedMesh ||
      m.isInstancedMesh
    ) {
      return;
    }
    if (Array.isArray(m.material) || !m.geometry || m.name.startsWith('merged_')) return;
    const key = `${m.geometry.uuid}|${m.material.uuid}`;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(m);
  });

  let groupsInstanced = 0;
  let meshesInstanced = 0;
  for (const list of buckets.values()) {
    if (list.length < minCount) continue;
    const first = list[0]!;
    const inst = new THREE.InstancedMesh(first.geometry, first.material, list.length);
    inst.name = `instanced_${groupsInstanced}`;
    inst.frustumCulled = true;
    inst.userData.isCadStaticMesh = true;
    if (first.userData.isWalkableFloor) inst.userData.isWalkableFloor = true;
    for (let i = 0; i < list.length; i += 1) {
      _rel.multiplyMatrices(_rootInv, list[i]!.matrixWorld);
      inst.setMatrixAt(i, _rel);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    root.add(inst);

    for (const m of list) {
      m.removeFromParent();
    }
    groupsInstanced += 1;
    meshesInstanced += list.length;
  }

  return { groupsInstanced, meshesInstanced };
}

/**
 * Извлекает укрупнённые AABB-коллайдеры зданий, контайнментов и градирен (до слияния в чанки),
 * в том числе раскладывая объединённые по материалу мега-меши по сетке возвышенностей,
 * чтобы внутренние дороги оставались свободными, а постройки — непроходимыми.
 */
export function extractBuildingColliders(
  root: THREE.Object3D,
  stationSize: THREE.Vector3,
  unitScale = 1,
  groundY = 0,
  stationBox?: THREE.Box3
): THREE.Box3[] {
  root.updateMatrixWorld(true);
  const raw: THREE.Box3[] = [];
  const compactLimitX = stationSize.x * 0.42;
  const compactLimitZ = stationSize.z * 0.42;
  const pad = 2.0 * unitScale;

  const boxMinX = stationBox ? stationBox.min.x - pad : -stationSize.x * 0.6;
  const boxMaxX = stationBox ? stationBox.max.x + pad : stationSize.x * 0.6;
  const boxMinZ = stationBox ? stationBox.min.z - pad : -stationSize.z * 0.6;
  const boxMaxZ = stationBox ? stationBox.max.z + pad : stationSize.z * 0.6;
  const spanX = Math.max(boxMaxX - boxMinX, 1);
  const spanZ = Math.max(boxMaxZ - boxMinZ, 1);

  const G = 64;
  const megaTriCounts = new Uint16Array(G * G);
  const megaMaxY = new Float32Array(G * G);
  megaMaxY.fill(-Infinity);
  const megaMinElevatedY = groundY + 2.4 * unitScale;
  const megaMaxRoofY = groundY + 65.0 * unitScale;
  let hasMegaBuildingTris = false;

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || mesh.userData.hiddenGraySlab || mesh.userData.isCadGlass) return;
    if (mesh.userData.isTerrainMesh) return;
    _box.setFromObject(mesh);
    if (_box.isEmpty()) return;
    _box.getSize(_s);
    _box.getCenter(_c);

    if (
      _box.max.x < boxMinX ||
      _box.min.x > boxMaxX ||
      _box.max.z < boxMinZ ||
      _box.min.z > boxMaxZ
    ) {
      return;
    }

    if (_box.min.y > groundY + 4.5 * unitScale || _box.max.y < megaMinElevatedY) return;
    if (_s.y < 1.8 * unitScale || Math.max(_s.x, _s.z) < 2.2 * unitScale) return;

    if (_s.x <= compactLimitX && _s.z <= compactLimitZ) {
      if (
        _c.x >= boxMinX &&
        _c.x <= boxMaxX &&
        _c.z >= boxMinZ &&
        _c.z <= boxMaxZ
      ) {
        raw.push(_box.clone());
      }
      return;
    }

    // Гигантский меш с несколькими сгруппированными по материалу зданиями: раскладываем его здания на 64×64
    const pos = mesh.geometry?.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos || pos.count < 3) return;
    const index = mesh.geometry.index;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    const step = Math.max(1, Math.floor(triCount / 28000));
    const mw = mesh.matrixWorld;

    for (let t = 0; t < triCount; t += step) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      _triA.fromBufferAttribute(pos, i0).applyMatrix4(mw);
      _triB.fromBufferAttribute(pos, i1).applyMatrix4(mw);
      _triC.fromBufferAttribute(pos, i2).applyMatrix4(mw);

      const tMaxY = Math.max(_triA.y, _triB.y, _triC.y);
      const tMinY = Math.min(_triA.y, _triB.y, _triC.y);
      if (tMaxY < megaMinElevatedY || tMinY > megaMaxRoofY) continue;

      const tMinX = Math.min(_triA.x, _triB.x, _triC.x);
      const tMaxX = Math.max(_triA.x, _triB.x, _triC.x);
      const tMinZ = Math.min(_triA.z, _triB.z, _triC.z);
      const tMaxZ = Math.max(_triA.z, _triB.z, _triC.z);
      if (tMaxX < boxMinX || tMinX > boxMaxX || tMaxZ < boxMinZ || tMinZ > boxMaxZ) continue;

      const gx0 = Math.max(0, Math.floor(((tMinX - boxMinX) / spanX) * G));
      const gx1 = Math.min(G - 1, Math.floor(((tMaxX - boxMinX) / spanX) * G));
      const gz0 = Math.max(0, Math.floor(((tMinZ - boxMinZ) / spanZ) * G));
      const gz1 = Math.min(G - 1, Math.floor(((tMaxZ - boxMinZ) / spanZ) * G));

      // Игнорируем одиночный гигантский треугольник плиты, покрывающий четверть площадки
      if ((gx1 - gx0 + 1) * (gz1 - gz0 + 1) > G * 4) continue;

      for (let gz = gz0; gz <= gz1; gz += 1) {
        const off = gz * G;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          const idx = off + gx;
          if (megaTriCounts[idx]! < 65000) megaTriCounts[idx]! += 1;
          if (tMaxY > megaMaxY[idx]!) megaMaxY[idx] = tMaxY;
          hasMegaBuildingTris = true;
        }
      }
    }
  });

  if (hasMegaBuildingTris) {
    const visited = new Uint8Array(G * G);
    const queue: number[] = [];
    const cellW = spanX / G;
    const cellD = spanZ / G;

    for (let gz = 0; gz < G; gz += 1) {
      for (let gx = 0; gx < G; gx += 1) {
        const start = gz * G + gx;
        if (visited[start] || megaTriCounts[start]! === 0 || megaMaxY[start]! < megaMinElevatedY) continue;
        visited[start] = 1;
        queue.length = 0;
        queue.push(start);

        let minGx = gx;
        let maxGx = gx;
        let minGz = gz;
        let maxGz = gz;
        let compMaxY = megaMaxY[start]!;
        let cells = 0;

        while (queue.length > 0) {
          const cur = queue.pop()!;
          const cx = cur % G;
          const cz = Math.floor(cur / G);
          cells += 1;
          minGx = Math.min(minGx, cx);
          maxGx = Math.max(maxGx, cx);
          minGz = Math.min(minGz, cz);
          maxGz = Math.max(maxGz, cz);
          if (megaMaxY[cur]! > compMaxY) compMaxY = megaMaxY[cur]!;

          const nbs = [
            cx > 0 ? cur - 1 : -1,
            cx + 1 < G ? cur + 1 : -1,
            cz > 0 ? cur - G : -1,
            cz + 1 < G ? cur + G : -1,
          ];
          for (const nIdx of nbs) {
            if (
              nIdx >= 0 &&
              !visited[nIdx] &&
              megaTriCounts[nIdx]! > 0 &&
              megaMaxY[nIdx]! >= megaMinElevatedY
            ) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }

        if (cells >= 2) {
          const bW = (maxGx - minGx + 1) * cellW;
          const bD = (maxGz - minGz + 1) * cellD;
          if (bW <= compactLimitX * 1.35 && bD <= compactLimitZ * 1.35) {
            raw.push(
              new THREE.Box3(
                new THREE.Vector3(boxMinX + minGx * cellW, groundY, boxMinZ + minGz * cellD),
                new THREE.Vector3(boxMinX + (maxGx + 1) * cellW, compMaxY, boxMinZ + (maxGz + 1) * cellD)
              )
            );
          }
        }
      }
    }
  }

  raw.sort((a, b) => {
    const areaA = (a.max.x - a.min.x) * (a.max.z - a.min.z);
    const areaB = (b.max.x - b.min.x) * (b.max.z - b.min.z);
    return areaB - areaA;
  });

  const filtered: THREE.Box3[] = [];
  for (const b of raw) {
    const contained = filtered.some(
      (outer) =>
        b.min.x >= outer.min.x - 0.3 * unitScale &&
        b.max.x <= outer.max.x + 0.3 * unitScale &&
        b.min.z >= outer.min.z - 0.3 * unitScale &&
        b.max.z <= outer.max.z + 0.3 * unitScale &&
        b.max.y <= outer.max.y + 0.5 * unitScale
    );
    if (!contained) {
      filtered.push(b);
      if (filtered.length >= 64) break;
    }
  }
  return filtered;
}

/**
 * Финальная подготовка статичной модели: frustumCulled, сохранение raycast на всех дорогах,
 * площадках, перекрытиях и зданиях (отсекаются только стёкла/скрытые плиты/мелкий декор).
 */
export function finalizeStaticModel(
  root: THREE.Object3D,
  shadowMinSize: number,
  unitScale = 1,
  groundY = 0
): { shadowCasters: number; walkableCount: number } {
  root.updateMatrixWorld(true);
  let shadowCasters = 0;
  let walkableCount = 0;
  const minFloorHoriz = Math.max(0.8, 2.0 * unitScale);
  const maxFloorTop = groundY + Math.max(24 * unitScale, 12);
  const maxFlatHeight = Math.max(2.5, 6.0 * unitScale);
  const minSlabArea = Math.max(16, 36 * unitScale * unitScale);
  const maxSlabThick = Math.max(8 * unitScale, 6);

  root.traverse((o) => {
    o.matrixAutoUpdate = false;
    o.matrixWorldAutoUpdate = false;
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;

    if (!mesh.visible || mesh.userData.hiddenGraySlab) {
      mesh.raycast = () => undefined;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      return;
    }

    mesh.frustumCulled = true;
    mesh.userData.isCadStaticMesh = true;

    _box.setFromObject(mesh);
    _box.getSize(_s);
    if (mesh.geometry) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
    }

    const maxHoriz = Math.max(_s.x, _s.z);
    const area = _s.x * _s.z;
    const isWalkable =
      Boolean(mesh.userData.isWalkableFloor) ||
      Boolean(mesh.userData.isTerrainMesh) ||
      (_box.min.y <= maxFloorTop &&
        _s.x >= minFloorHoriz &&
        _s.z >= minFloorHoriz &&
        (_s.y <= maxFlatHeight || (area >= minSlabArea && _s.y <= maxSlabThick)));
    if (isWalkable) {
      mesh.userData.isWalkableFloor = true;
      walkableCount += 1;
    }

    if (mesh.userData.isCadGlass || (maxHoriz < 0.75 * unitScale && _s.y < 0.75 * unitScale)) {
      mesh.raycast = () => undefined;
    }

    const isMajorBuilding =
      !mesh.userData.isTerrainMesh &&
      maxHoriz >= shadowMinSize &&
      _s.y >= Math.max(1.5, 3.2 * unitScale);
    mesh.castShadow = isMajorBuilding;
    mesh.receiveShadow = Boolean(mesh.userData.isTerrainMesh) || maxHoriz >= shadowMinSize * 0.85;
    if (isMajorBuilding) shadowCasters += 1;
  });
  return { shadowCasters, walkableCount };
}

const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();
const _vc = new THREE.Vector3();
const _ab = new THREE.Vector3();
const _ac = new THREE.Vector3();
const _fn = new THREE.Vector3();

/**
 * Извлекает точные AABB-препятствия стен, колонн и крупного оборудования внутри
 * заданных CAD-залов (Машзал, Центральный зал) по 3 высотным поясам.
 * Мелкие декоративные элементы, поручни и тонкие отсечки (высота < 0.42 м или < 2 треугольников на ячейку) исключаются.
 */
export function extractCadInteriorObstacles(
  root: THREE.Object3D,
  regions: THREE.Box3[],
  unitScale = 1,
  groundY = 0
): THREE.Box3[] {
  if (regions.length === 0) return [];
  root.updateMatrixWorld(true);

  const unionRegion = regions[0]!.clone();
  for (let r = 1; r < regions.length; r += 1) {
    unionRegion.union(regions[r]!);
  }

  const cell = Math.max(0.65, 2.2 * unitScale);
  const minX = unionRegion.min.x;
  const maxX = unionRegion.max.x;
  const minZ = unionRegion.min.z;
  const maxZ = unionRegion.max.z;
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell));
  const rows = Math.max(1, Math.ceil((maxZ - minZ) / cell));

  const band0Min = groundY + 0.1 * unitScale;
  const band0Max = groundY + 3.8 * unitScale;
  const band1Max = groundY + 12.0 * unitScale;
  const band2Max = groundY + 24.0 * unitScale;
  const bands = [
    { minY: band0Min, maxY: band0Max, minHits: 2, counts: new Uint16Array(cols * rows) },
    { minY: band0Max, maxY: band1Max, minHits: 2, counts: new Uint16Array(cols * rows) },
    { minY: band1Max, maxY: band2Max, minHits: 3, counts: new Uint16Array(cols * rows) },
  ];

  root.traverse((o) => {
    const mesh = o as THREE.Mesh & { isInstancedMesh?: boolean; isSkinnedMesh?: boolean };
    if (!mesh.isMesh || !mesh.visible || mesh.isInstancedMesh || mesh.isSkinnedMesh || !mesh.geometry) return;
    if (mesh.userData.nonWalkable || mesh.userData.hiddenGraySlab || mesh.userData.isCadGlass) return;

    _box.setFromObject(mesh);
    if (_box.isEmpty()) return;
    _box.getSize(_s);

    // Исключаем мелкие декоративные детали, поручни и тонкие накладки
    if (Math.max(_s.x, _s.y, _s.z) < 0.8 * unitScale) return;
    if (Math.min(_s.x, _s.y, _s.z) < 0.15 * unitScale && Math.max(_s.x, _s.y, _s.z) < 2.2 * unitScale) return;
    if (_box.max.y < band0Min || _box.min.y > band2Max) return;
    if (!regions.some((reg) => reg.intersectsBox(_box))) return;

    const pos = mesh.geometry.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos || pos.count < 3) return;
    const index = mesh.geometry.index;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    const mw = mesh.matrixWorld;

    for (let t = 0; t < triCount; t += 1) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      _va.fromBufferAttribute(pos, i0).applyMatrix4(mw);
      _vb.fromBufferAttribute(pos, i1).applyMatrix4(mw);
      _vc.fromBufferAttribute(pos, i2).applyMatrix4(mw);

      const tMinX = Math.min(_va.x, _vb.x, _vc.x);
      const tMaxX = Math.max(_va.x, _vb.x, _vc.x);
      const tMinZ = Math.min(_va.z, _vb.z, _vc.z);
      const tMaxZ = Math.max(_va.z, _vb.z, _vc.z);
      if (tMaxX < minX || tMinX > maxX || tMaxZ < minZ || tMinZ > maxZ) continue;

      const tMinY = Math.min(_va.y, _vb.y, _vc.y);
      const tMaxY = Math.max(_va.y, _vb.y, _vc.y);
      if (tMaxY < band0Min || tMinY > band2Max) continue;
      // Пропускаем тонкие горизонтальные кромки/поручни
      if (tMaxY - tMinY < 0.42 * unitScale) continue;

      _ab.subVectors(_vb, _va);
      _ac.subVectors(_vc, _va);
      _fn.crossVectors(_ab, _ac);
      const len = _fn.length();
      if (len < 1e-6) continue;
      // Только вертикальные/крутые грани (стены, колонны, корпуса турбин)
      if (Math.abs(_fn.y / len) >= 0.45) continue;

      const gx0 = Math.max(0, Math.floor((tMinX - minX) / cell));
      const gx1 = Math.min(cols - 1, Math.floor((tMaxX - minX) / cell));
      const gz0 = Math.max(0, Math.floor((tMinZ - minZ) / cell));
      const gz1 = Math.min(rows - 1, Math.floor((tMaxZ - minZ) / cell));

      for (let bIdx = 0; bIdx < bands.length; bIdx += 1) {
        const band = bands[bIdx]!;
        if (tMaxY < band.minY + 0.12 * unitScale || tMinY > band.maxY - 0.1 * unitScale) continue;
        for (let gz = gz0; gz <= gz1; gz += 1) {
          const rowOff = gz * cols;
          for (let gx = gx0; gx <= gx1; gx += 1) {
            const idx = rowOff + gx;
            if (band.counts[idx]! < 65000) band.counts[idx]! += 1;
          }
        }
      }
    }
  });

  // Жадное слияние смежных занятых ячеек в компактные Box3
  const out: THREE.Box3[] = [];
  const used = new Uint8Array(cols * rows);
  for (let bIdx = 0; bIdx < bands.length; bIdx += 1) {
    const band = bands[bIdx]!;
    used.fill(0);
    for (let gz = 0; gz < rows; gz += 1) {
      for (let gx = 0; gx < cols; gx += 1) {
        const startIdx = gz * cols + gx;
        if (used[startIdx] || band.counts[startIdx]! < band.minHits) continue;
        // Проверяем принадлежность хотя бы одному из целевых залов
        const cx = minX + (gx + 0.5) * cell;
        const cz = minZ + (gz + 0.5) * cell;
        if (!regions.some((reg) => cx >= reg.min.x && cx <= reg.max.x && cz >= reg.min.z && cz <= reg.max.z)) {
          used[startIdx] = 1;
          continue;
        }

        let w = 1;
        while (
          gx + w < cols &&
          !used[gz * cols + gx + w] &&
          band.counts[gz * cols + gx + w]! >= band.minHits
        ) {
          w += 1;
        }

        let h = 1;
        outer: while (gz + h < rows) {
          const rowOff = (gz + h) * cols;
          for (let k = 0; k < w; k += 1) {
            const idx2 = rowOff + gx + k;
            if (used[idx2] || band.counts[idx2]! < band.minHits) break outer;
          }
          h += 1;
        }

        for (let dz = 0; dz < h; dz += 1) {
          const rowOff = (gz + dz) * cols;
          for (let dx = 0; dx < w; dx += 1) {
            used[rowOff + gx + dx] = 1;
          }
        }

        out.push(
          new THREE.Box3(
            new THREE.Vector3(minX + gx * cell, band.minY, minZ + gz * cell),
            new THREE.Vector3(minX + (gx + w) * cell, band.maxY, minZ + (gz + h) * cell)
          )
        );
      }
    }
  }

  return out;
}
