/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Pure Shape Geometry Engine for Tool #3 (Area Coverage Scan)
 *
 * Supports selectable AO shapes (Rectangle, Circle, Hexagon, Free Polygon) with:
 * - True shape polygon generation (no outer bounding rectangle around non-rect shapes)
 * - Exact ray-casting point-in-polygon masking for RF coverage cells
 * - Interactive resize handles per shape + interior drag translation + uniform scaling
 */

export type RegionShapeType = 'rectangle' | 'circle' | 'hexagon' | 'polygon';

export interface RegionPoint2D {
  readonly x: number;
  readonly y: number;
}

export interface ActiveAoRegionShape {
  readonly shape: RegionShapeType;
  readonly points: readonly RegionPoint2D[];
  readonly centerX: number;
  readonly centerY: number;
  readonly radiusM: number;
  readonly rotationDeg: number;
}

export interface RegionBounds2D {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly cx: number;
  readonly cy: number;
}

export interface RegionResizeHandle {
  readonly id: string;
  readonly kind: 'corner' | 'radius' | 'vertex';
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly cursor: string;
}

const MIN_RADIUS_M = 250;
const MAX_RADIUS_M = 55000;
const MIN_RECT_SPAN_M = 300;
const CIRCLE_SEGMENTS = 48;

export function buildRectanglePolygon(x1: number, y1: number, x2: number, y2: number): RegionPoint2D[] {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  // Ordered NW -> NE -> SE -> SW (clockwise in ENU where +Y is North)
  return [
    { x: minX, y: maxY },
    { x: maxX, y: maxY },
    { x: maxX, y: minY },
    { x: minX, y: minY },
  ];
}

export function buildCirclePolygon(
  cx: number,
  cy: number,
  radiusM: number,
  segments: number = CIRCLE_SEGMENTS
): RegionPoint2D[] {
  const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Number.isFinite(radiusM) ? radiusM : 3500));
  const n = Math.max(12, Math.round(segments));
  const pts: RegionPoint2D[] = [];
  for (let i = 0; i < n; i++) {
    const angle = (i / n) * Math.PI * 2;
    pts.push({
      x: cx + r * Math.sin(angle),
      y: cy + r * Math.cos(angle),
    });
  }
  return pts;
}

export function buildHexagonPolygon(
  cx: number,
  cy: number,
  radiusM: number,
  rotationDeg: number = 0
): RegionPoint2D[] {
  const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Number.isFinite(radiusM) ? radiusM : 3500));
  const rotRad = ((Number.isFinite(rotationDeg) ? rotationDeg : 0) * Math.PI) / 180;
  const pts: RegionPoint2D[] = [];
  for (let i = 0; i < 6; i++) {
    // 0° puts vertex 0 at North (+Y)
    const angle = rotRad + (i * Math.PI) / 3;
    pts.push({
      x: cx + r * Math.sin(angle),
      y: cy + r * Math.cos(angle),
    });
  }
  return pts;
}

export function computeRegionBounds(pts: ReadonlyArray<RegionPoint2D>): RegionBounds2D {
  if (!pts.length) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, widthM: 0, heightM: 0, cx: 0, cy: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    widthM: Math.max(0, maxX - minX),
    heightM: Math.max(0, maxY - minY),
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
  };
}

export function computePolygonAreaKm2(pts: ReadonlyArray<RegionPoint2D>): number {
  if (pts.length < 3) return 0;
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area2) * 0.5 / 1_000_000;
}

export function pointInPolygon(x: number, y: number, pts: ReadonlyArray<RegionPoint2D>): boolean {
  const n = pts.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;
    const intersects =
      (yi > y) !== (yj > y) &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function createAoRegionFromAnchor(
  shape: RegionShapeType,
  anchorX: number,
  anchorY: number,
  curX: number,
  curY: number,
  shiftKey: boolean = false
): ActiveAoRegionShape {
  if (shape === 'circle') {
    const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.hypot(curX - anchorX, curY - anchorY)));
    return {
      shape: 'circle',
      points: buildCirclePolygon(anchorX, anchorY, r),
      centerX: anchorX,
      centerY: anchorY,
      radiusM: r,
      rotationDeg: 0,
    };
  }

  if (shape === 'hexagon') {
    const dx = curX - anchorX;
    const dy = curY - anchorY;
    const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.hypot(dx, dy)));
    let rotDeg = r > 1 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : 0;
    if (shiftKey) {
      rotDeg = Math.round(rotDeg / 15) * 15;
    }
    return {
      shape: 'hexagon',
      points: buildHexagonPolygon(anchorX, anchorY, r, rotDeg),
      centerX: anchorX,
      centerY: anchorY,
      radiusM: r,
      rotationDeg: rotDeg,
    };
  }

  // Rectangle (also fallback)
  let x2 = curX;
  let y2 = curY;
  if (shiftKey) {
    const dx = curX - anchorX;
    const dy = curY - anchorY;
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    x2 = anchorX + (dx >= 0 ? side : -side);
    y2 = anchorY + (dy >= 0 ? side : -side);
  }
  const pts = buildRectanglePolygon(anchorX, anchorY, x2, y2);
  const b = computeRegionBounds(pts);
  return {
    shape: 'rectangle',
    points: pts,
    centerX: b.cx,
    centerY: b.cy,
    radiusM: Math.hypot(b.widthM, b.heightM) * 0.5,
    rotationDeg: 0,
  };
}

export function createDefaultAoRegionAt(
  shape: RegionShapeType,
  cx: number,
  cy: number,
  defaultRadiusM: number = 3500
): ActiveAoRegionShape {
  const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, defaultRadiusM));
  if (shape === 'circle') {
    return {
      shape: 'circle',
      points: buildCirclePolygon(cx, cy, r),
      centerX: cx,
      centerY: cy,
      radiusM: r,
      rotationDeg: 0,
    };
  }
  if (shape === 'hexagon') {
    return {
      shape: 'hexagon',
      points: buildHexagonPolygon(cx, cy, r, 0),
      centerX: cx,
      centerY: cy,
      radiusM: r,
      rotationDeg: 0,
    };
  }
  const pts = buildRectanglePolygon(cx - r, cy - r * 0.75, cx + r, cy + r * 0.75);
  return {
    shape: 'rectangle',
    points: pts,
    centerX: cx,
    centerY: cy,
    radiusM: r,
    rotationDeg: 0,
  };
}

export function createPolygonAoRegion(pts: ReadonlyArray<RegionPoint2D>): ActiveAoRegionShape {
  const copied = pts.map(p => ({ x: p.x, y: p.y }));
  const b = computeRegionBounds(copied);
  return {
    shape: 'polygon',
    points: copied,
    centerX: b.cx,
    centerY: b.cy,
    radiusM: Math.max(MIN_RADIUS_M, Math.hypot(b.widthM, b.heightM) * 0.5),
    rotationDeg: 0,
  };
}

export function getRegionResizeHandles(region: ActiveAoRegionShape | null | undefined): RegionResizeHandle[] {
  if (!region || region.points.length < 3) return [];

  if (region.shape === 'rectangle') {
    const b = computeRegionBounds(region.points);
    return [
      { id: 'NW', kind: 'corner', index: 0, x: b.minX, y: b.maxY, cursor: 'nwse-resize' },
      { id: 'NE', kind: 'corner', index: 1, x: b.maxX, y: b.maxY, cursor: 'nesw-resize' },
      { id: 'SE', kind: 'corner', index: 2, x: b.maxX, y: b.minY, cursor: 'nwse-resize' },
      { id: 'SW', kind: 'corner', index: 3, x: b.minX, y: b.minY, cursor: 'nesw-resize' },
    ];
  }

  if (region.shape === 'circle') {
    const { centerX: cx, centerY: cy, radiusM: r } = region;
    return [
      { id: 'N', kind: 'radius', index: 0, x: cx, y: cy + r, cursor: 'ns-resize' },
      { id: 'E', kind: 'radius', index: 1, x: cx + r, y: cy, cursor: 'ew-resize' },
      { id: 'S', kind: 'radius', index: 2, x: cx, y: cy - r, cursor: 'ns-resize' },
      { id: 'W', kind: 'radius', index: 3, x: cx - r, y: cy, cursor: 'ew-resize' },
    ];
  }

  // Hexagon (6 vertices) or Free Polygon (N vertices)
  return region.points.map((p, idx) => ({
    id: `V${idx}`,
    kind: 'vertex',
    index: idx,
    x: p.x,
    y: p.y,
    cursor: 'grab',
  }));
}

export function applyRegionHandleDrag(
  region: ActiveAoRegionShape,
  handleId: string,
  worldX: number,
  worldY: number,
  shiftKey: boolean = false
): ActiveAoRegionShape {
  if (region.shape === 'circle') {
    const r = Math.max(
      MIN_RADIUS_M,
      Math.min(MAX_RADIUS_M, Math.hypot(worldX - region.centerX, worldY - region.centerY))
    );
    return {
      ...region,
      radiusM: r,
      points: buildCirclePolygon(region.centerX, region.centerY, r),
    };
  }

  if (region.shape === 'hexagon') {
    const dx = worldX - region.centerX;
    const dy = worldY - region.centerY;
    const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.hypot(dx, dy)));
    const idx = Number.parseInt(handleId.replace(/^V/, ''), 10);
    const vertexAngleOffsetDeg = Number.isFinite(idx) ? idx * 60 : 0;
    let rotDeg = r > 1 ? ((Math.atan2(dx, dy) * 180) / Math.PI - vertexAngleOffsetDeg + 720) % 360 : region.rotationDeg;
    if (shiftKey) {
      rotDeg = Math.round(rotDeg / 15) * 15;
    }
    return {
      ...region,
      radiusM: r,
      rotationDeg: rotDeg,
      points: buildHexagonPolygon(region.centerX, region.centerY, r, rotDeg),
    };
  }

  if (region.shape === 'rectangle') {
    const b = computeRegionBounds(region.points);
    let anchorX = b.minX;
    let anchorY = b.minY;
    if (handleId === 'NW') {
      anchorX = b.maxX;
      anchorY = b.minY;
    } else if (handleId === 'NE') {
      anchorX = b.minX;
      anchorY = b.minY;
    } else if (handleId === 'SE') {
      anchorX = b.minX;
      anchorY = b.maxY;
    } else if (handleId === 'SW') {
      anchorX = b.maxX;
      anchorY = b.maxY;
    }
    let tx = worldX;
    let ty = worldY;
    if (Math.abs(tx - anchorX) < MIN_RECT_SPAN_M) {
      tx = anchorX + (tx >= anchorX ? MIN_RECT_SPAN_M : -MIN_RECT_SPAN_M);
    }
    if (Math.abs(ty - anchorY) < MIN_RECT_SPAN_M) {
      ty = anchorY + (ty >= anchorY ? MIN_RECT_SPAN_M : -MIN_RECT_SPAN_M);
    }
    return createAoRegionFromAnchor('rectangle', anchorX, anchorY, tx, ty, shiftKey);
  }

  // Free polygon vertex drag
  const vIdx = Number.parseInt(handleId.replace(/^V/, ''), 10);
  if (!Number.isInteger(vIdx) || vIdx < 0 || vIdx >= region.points.length) return region;
  const nextPts = region.points.map((p, idx) => (idx === vIdx ? { x: worldX, y: worldY } : { ...p }));
  return createPolygonAoRegion(nextPts);
}

export function scaleAoRegion(region: ActiveAoRegionShape, factor: number): ActiveAoRegionShape {
  const safeFactor = Number.isFinite(factor) && factor > 0.1 ? factor : 1;
  if (region.shape === 'circle') {
    const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, region.radiusM * safeFactor));
    return {
      ...region,
      radiusM: r,
      points: buildCirclePolygon(region.centerX, region.centerY, r),
    };
  }
  if (region.shape === 'hexagon') {
    const r = Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, region.radiusM * safeFactor));
    return {
      ...region,
      radiusM: r,
      points: buildHexagonPolygon(region.centerX, region.centerY, r, region.rotationDeg),
    };
  }

  const b = computeRegionBounds(region.points);
  const nextPts = region.points.map(p => ({
    x: b.cx + (p.x - b.cx) * safeFactor,
    y: b.cy + (p.y - b.cy) * safeFactor,
  }));
  const nb = computeRegionBounds(nextPts);
  if (nb.widthM < MIN_RECT_SPAN_M && nb.heightM < MIN_RECT_SPAN_M) {
    return region;
  }
  return {
    ...region,
    points: nextPts,
    centerX: nb.cx,
    centerY: nb.cy,
    radiusM: Math.max(MIN_RADIUS_M, Math.hypot(nb.widthM, nb.heightM) * 0.5),
  };
}

export function translateAoRegion(region: ActiveAoRegionShape, dx: number, dy: number): ActiveAoRegionShape {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return region;
  return {
    ...region,
    centerX: region.centerX + dx,
    centerY: region.centerY + dy,
    points: region.points.map(p => ({ x: p.x + dx, y: p.y + dy })),
  };
}

export function formatRegionHudSummary(
  region: ActiveAoRegionShape,
  areaKm2: number,
  losCoveragePct?: number
): string {
  const losTag = typeof losCoveragePct === 'number' && Number.isFinite(losCoveragePct)
    ? ` · ${Math.round(losCoveragePct)}% LOS`
    : '';
  if (region.shape === 'circle') {
    return `CIRCLE R=${(region.radiusM / 1000).toFixed(1)} km (${areaKm2.toFixed(1)} km²)${losTag}`;
  }
  if (region.shape === 'hexagon') {
    return `HEX R=${(region.radiusM / 1000).toFixed(1)} km (${areaKm2.toFixed(1)} km²)${losTag}`;
  }
  if (region.shape === 'polygon') {
    return `POLY ${region.points.length} pts (${areaKm2.toFixed(1)} km²)${losTag}`;
  }
  const b = computeRegionBounds(region.points);
  return `RECT ${(b.widthM / 1000).toFixed(1)}×${(b.heightM / 1000).toFixed(1)} km (${areaKm2.toFixed(1)} km²)${losTag}`;
}
