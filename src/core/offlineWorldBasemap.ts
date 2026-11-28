/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Always-Offline World Basemap & Plug-and-Play PMTiles Helpers (OFFLINE-WORLD-01)
 */

import {
  GEODESY_ORIGIN_LAT_DEG,
  METERS_PER_DEG_LAT,
  METERS_PER_DEG_LON,
} from './geodesy';

export interface OfflineWorldCityPoint {
  readonly name: string;
  readonly region?: string;
  readonly lon: number;
  readonly lat: number;
}

export interface OfflineWorldPolyline {
  readonly name: string;
  readonly coords: readonly (readonly [number, number])[];
  readonly minLon: number;
  readonly maxLon: number;
  readonly minLat: number;
  readonly maxLat: number;
}

export interface OfflineWorldPolygon {
  readonly name: string;
  readonly rings: readonly (readonly (readonly [number, number])[])[];
  readonly minLon: number;
  readonly maxLon: number;
  readonly minLat: number;
  readonly maxLat: number;
}

export interface OfflineWorldBasemapData {
  readonly landPolygons: readonly OfflineWorldPolygon[];
  readonly borders: readonly OfflineWorldPolyline[];
  readonly cities: readonly OfflineWorldCityPoint[];
}

export interface OfflineWorldViewportLike {
  readonly width: number;
  readonly height: number;
  readonly rangeM: number;
  readonly panOffsetX_m?: number;
  readonly panOffsetY_m?: number;
}

export interface OfflinePmtilesHeaderLike {
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly tileType: number;
  readonly minLon?: number;
  readonly minLat?: number;
  readonly maxLon?: number;
  readonly maxLat?: number;
  readonly centerLon?: number;
  readonly centerLat?: number;
  readonly centerZoom?: number;
}

export interface OfflinePmtilesTileResponse {
  readonly data: ArrayBuffer;
}

export interface OfflinePmtilesArchiveLike {
  getHeader(): Promise<OfflinePmtilesHeaderLike>;
  getZxy(z: number, x: number, y: number): Promise<OfflinePmtilesTileResponse | undefined>;
}

export interface OfflinePmtilesSourceInfo {
  readonly label: string;
  readonly sourceUrl: string;
  readonly kind: 'raster' | 'vector';
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly tileType: number;
  readonly archive: OfflinePmtilesArchiveLike;
}

export const OFFLINE_WORLD_BASEMAP_REL_PATH = 'terrain/world_basemap_offline.geojson';

let cachedBasemapData: OfflineWorldBasemapData | null = null;
let inflightBasemapPromise: Promise<OfflineWorldBasemapData | null> | null = null;

export function resolveOfflineWorldBasemapUrl(): string {
  const baseEnv =
    typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL;
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
    try {
      return new URL(`./${OFFLINE_WORLD_BASEMAP_REL_PATH}`, document.baseURI).href;
    } catch {
      // Fall through to BASE_URL / relative path
    }
  }
  if (typeof baseEnv === 'string' && baseEnv.length > 0) {
    const normalized = baseEnv.endsWith('/') ? baseEnv : `${baseEnv}/`;
    return `${normalized}${OFFLINE_WORLD_BASEMAP_REL_PATH}`;
  }
  return `./${OFFLINE_WORLD_BASEMAP_REL_PATH}`;
}

function computeCoordsBounds(
  coords: readonly (readonly [number, number])[]
): { minLon: number; maxLon: number; minLat: number; maxLat: number } {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (let i = 0; i < coords.length; i++) {
    const lon = coords[i][0];
    const lat = coords[i][1];
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

function normalizeCoordPair(pt: unknown): readonly [number, number] | null {
  if (!Array.isArray(pt) || pt.length < 2) return null;
  const lon = Number(pt[0]);
  const lat = Number(pt[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return [lon, lat];
}

function normalizeRing(rawRing: unknown): (readonly [number, number])[] | null {
  if (!Array.isArray(rawRing)) return null;
  const pts: (readonly [number, number])[] = [];
  for (let i = 0; i < rawRing.length; i++) {
    const pair = normalizeCoordPair(rawRing[i]);
    if (pair) pts.push(pair);
  }
  return pts.length >= 2 ? pts : null;
}

export function parseOfflineWorldGeoJson(raw: unknown): OfflineWorldBasemapData {
  const landPolygons: OfflineWorldPolygon[] = [];
  const borders: OfflineWorldPolyline[] = [];
  const cities: OfflineWorldCityPoint[] = [];

  if (!raw || typeof raw !== 'object') {
    return { landPolygons, borders, cities };
  }
  const features = (raw as { features?: unknown }).features;
  if (!Array.isArray(features)) {
    return { landPolygons, borders, cities };
  }

  for (let i = 0; i < features.length; i++) {
    const feat = features[i] as {
      properties?: Record<string, unknown>;
      geometry?: { type?: string; coordinates?: unknown };
    };
    if (!feat || typeof feat !== 'object' || !feat.geometry) continue;
    const props = feat.properties ?? {};
    const kind = typeof props.kind === 'string' ? props.kind : '';
    const name = typeof props.name === 'string' ? props.name : '';
    const geomType = feat.geometry.type;
    const coords = feat.geometry.coordinates;

    if (kind === 'city' && geomType === 'Point') {
      const pt = normalizeCoordPair(coords);
      if (pt) {
        cities.push({
          name,
          region: typeof props.region === 'string' ? props.region : undefined,
          lon: pt[0],
          lat: pt[1],
        });
      }
      continue;
    }

    if (kind === 'border' && geomType === 'LineString') {
      const line = normalizeRing(coords);
      if (line) {
        const bounds = computeCoordsBounds(line);
        borders.push({ name, coords: line, ...bounds });
      }
      continue;
    }

    if (kind === 'land' && geomType === 'Polygon' && Array.isArray(coords)) {
      const rings: (readonly [number, number])[][] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (let r = 0; r < coords.length; r++) {
        const ring = normalizeRing(coords[r]);
        if (ring && ring.length >= 3) {
          rings.push(ring);
          const b = computeCoordsBounds(ring);
          if (b.minLon < minLon) minLon = b.minLon;
          if (b.maxLon > maxLon) maxLon = b.maxLon;
          if (b.minLat < minLat) minLat = b.minLat;
          if (b.maxLat > maxLat) maxLat = b.maxLat;
        }
      }
      if (rings.length > 0) {
        landPolygons.push({ name, rings, minLon, maxLon, minLat, maxLat });
      }
    } else if (kind === 'land' && geomType === 'MultiPolygon' && Array.isArray(coords)) {
      for (let p = 0; p < coords.length; p++) {
        const polyCoords = coords[p];
        if (!Array.isArray(polyCoords)) continue;
        const rings: (readonly [number, number])[][] = [];
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (let r = 0; r < polyCoords.length; r++) {
          const ring = normalizeRing(polyCoords[r]);
          if (ring && ring.length >= 3) {
            rings.push(ring);
            const b = computeCoordsBounds(ring);
            if (b.minLon < minLon) minLon = b.minLon;
            if (b.maxLon > maxLon) maxLon = b.maxLon;
            if (b.minLat < minLat) minLat = b.minLat;
            if (b.maxLat > maxLat) maxLat = b.maxLat;
          }
        }
        if (rings.length > 0) {
          landPolygons.push({ name, rings, minLon, maxLon, minLat, maxLat });
        }
      }
    }
  }

  return { landPolygons, borders, cities };
}

export function getCachedOfflineWorldBasemap(): OfflineWorldBasemapData | null {
  return cachedBasemapData;
}

export function setCachedOfflineWorldBasemapForTest(data: OfflineWorldBasemapData | null): void {
  cachedBasemapData = data;
  inflightBasemapPromise = null;
}

export async function loadOfflineWorldBasemap(): Promise<OfflineWorldBasemapData | null> {
  if (cachedBasemapData) return cachedBasemapData;
  if (inflightBasemapPromise) return inflightBasemapPromise;
  if (typeof fetch !== 'function') return null;

  inflightBasemapPromise = (async () => {
    try {
      const url = resolveOfflineWorldBasemapUrl();
      const resp = await fetch(url, { cache: 'force-cache' });
      if (!resp || !resp.ok) return null;
      const json = await resp.json();
      const parsed = parseOfflineWorldGeoJson(json);
      cachedBasemapData = parsed;
      return parsed;
    } catch {
      return null;
    } finally {
      inflightBasemapPromise = null;
    }
  })();

  return inflightBasemapPromise;
}

/**
 * Projects and renders the bundled offline world GeoJSON onto the 2D Radar canvas
 * using the active theater's equirectangular ENU projection.
 */
export function drawOfflineWorldBasemapOnCanvas(
  ctx: CanvasRenderingContext2D,
  viewport: OfflineWorldViewportLike,
  origin: { latDeg: number; lonDeg: number },
  data: OfflineWorldBasemapData
): number {
  const w = viewport.width;
  const h = viewport.height;
  if (w <= 0 || h <= 0) return 0;

  const validRange = Math.max(10, Number.isFinite(viewport.rangeM) ? viewport.rangeM : 35_000);
  const centerX = w / 2;
  const centerY = h / 2;
  const scale = (Math.min(centerX, centerY) * 0.94) / validRange;
  if (!Number.isFinite(scale) || scale <= 0) return 0;

  const panX = viewport.panOffsetX_m ?? 0;
  const panY = viewport.panOffsetY_m ?? 0;
  const cosOrigin = Math.max(0.15, Math.cos((origin.latDeg * Math.PI) / 180.0));
  const mPerDegLon =
    (METERS_PER_DEG_LON / Math.cos((GEODESY_ORIGIN_LAT_DEG * Math.PI) / 180.0)) * cosOrigin;

  const minXM = panX - centerX / scale;
  const maxXM = panX + centerX / scale;
  const minYM = panY - centerY / scale;
  const maxYM = panY + centerY / scale;
  const minLon = origin.lonDeg + minXM / mPerDegLon;
  const maxLon = origin.lonDeg + maxXM / mPerDegLon;
  const minLat = origin.latDeg + minYM / METERS_PER_DEG_LAT;
  const maxLat = origin.latDeg + maxYM / METERS_PER_DEG_LAT;

  const projectX = (lon: number): number =>
    centerX + ((lon - origin.lonDeg) * mPerDegLon - panX) * scale;
  const projectY = (lat: number): number =>
    centerY - ((lat - origin.latDeg) * METERS_PER_DEG_LAT - panY) * scale;

  ctx.save();
  // Deep navy ocean substrate
  ctx.fillStyle = '#070d17';
  ctx.fillRect(0, 0, w, h);

  let drawnFeatures = 0;

  // Landmass polygons
  ctx.fillStyle = '#111827';
  ctx.strokeStyle = '#2e425c';
  ctx.lineWidth = 1.25;
  ctx.lineJoin = 'round';
  for (let i = 0; i < data.landPolygons.length; i++) {
    const poly = data.landPolygons[i];
    if (
      poly.maxLon < minLon ||
      poly.minLon > maxLon ||
      poly.maxLat < minLat ||
      poly.minLat > maxLat
    ) {
      continue;
    }
    ctx.beginPath();
    for (let r = 0; r < poly.rings.length; r++) {
      const ring = poly.rings[r];
      for (let p = 0; p < ring.length; p++) {
        const sx = projectX(ring[p][0]);
        const sy = projectY(ring[p][1]);
        if (p === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
    }
    ctx.fill();
    ctx.stroke();
    drawnFeatures++;
  }

  // Country / regional boundary polylines
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 0.9;
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([4, 3]);
  }
  for (let i = 0; i < data.borders.length; i++) {
    const border = data.borders[i];
    if (
      border.maxLon < minLon ||
      border.minLon > maxLon ||
      border.maxLat < minLat ||
      border.minLat > maxLat
    ) {
      continue;
    }
    ctx.beginPath();
    for (let p = 0; p < border.coords.length; p++) {
      const sx = projectX(border.coords[p][0]);
      const sy = projectY(border.coords[p][1]);
      if (p === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.stroke();
    drawnFeatures++;
  }
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([]);
  }

  // Reference cities (visible at regional/continental zoom; cull overlapping labels)
  const placedLabels: Array<{ x: number; y: number }> = [];
  ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < data.cities.length; i++) {
    const city = data.cities[i];
    if (city.lon < minLon || city.lon > maxLon || city.lat < minLat || city.lat > maxLat) {
      continue;
    }
    const sx = projectX(city.lon);
    const sy = projectY(city.lat);
    if (sx < -40 || sx > w + 40 || sy < -20 || sy > h + 20) continue;

    let overlaps = false;
    for (let j = 0; j < placedLabels.length; j++) {
      if (Math.abs(placedLabels[j].x - sx) < 68 && Math.abs(placedLabels[j].y - sy) < 16) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    placedLabels.push({ x: sx, y: sy });

    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
    ctx.fill();

    if (city.name) {
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(city.name, sx + 5, sy);
    }
    drawnFeatures++;
  }

  ctx.restore();
  return drawnFeatures;
}

export async function loadPmtilesFromFile(file: File): Promise<OfflinePmtilesSourceInfo> {
  const { PMTiles, FileSource, TileType } = await import('pmtiles');
  const source = new FileSource(file);
  const archive = new PMTiles(source);
  const header = await archive.getHeader();
  const isVector = header.tileType === TileType.Mvt;
  const key = source.getKey();
  const label = file.name || key || 'local.pmtiles';
  const sourceUrl = `pmtiles://${key}`;
  return {
    label,
    sourceUrl,
    kind: isVector ? 'vector' : 'raster',
    minZoom: Number.isFinite(header.minZoom) ? header.minZoom : 0,
    maxZoom: Number.isFinite(header.maxZoom) ? header.maxZoom : 15,
    tileType: header.tileType,
    archive,
  };
}

export async function loadPmtilesFromUrl(
  httpOrTauriUrl: string,
  label?: string
): Promise<OfflinePmtilesSourceInfo> {
  const { PMTiles, TileType } = await import('pmtiles');
  const archive = new PMTiles(httpOrTauriUrl);
  const header = await archive.getHeader();
  const isVector = header.tileType === TileType.Mvt;
  const pmtilesUrl = httpOrTauriUrl.startsWith('pmtiles://')
    ? httpOrTauriUrl
    : `pmtiles://${httpOrTauriUrl}`;
  return {
    label: label || httpOrTauriUrl.split('/').pop() || 'offline.pmtiles',
    sourceUrl: pmtilesUrl,
    kind: isVector ? 'vector' : 'raster',
    minZoom: Number.isFinite(header.minZoom) ? header.minZoom : 0,
    maxZoom: Number.isFinite(header.maxZoom) ? header.maxZoom : 15,
    tileType: header.tileType,
    archive,
  };
}
