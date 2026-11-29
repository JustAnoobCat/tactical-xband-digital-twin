/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Global Radar DEM & Slippy-Tile Renderer for 2D Radar Canvas
 *
 * Projects global Web Mercator Terrarium elevation tiles onto the 2D Radar canvas's
 * equirectangular ENU coordinate system and shades every tile using the exact
 * dark-mode tactical Lambertian hillshade palette from hillshadeGenerator.ts.
 * This ensures every tile across the entire globe renders in unified Radar mode
 * (never MapLibre full-color satellite photography) when zoomed out in Radar SAT mode.
 */

import {
  GEODESY_ORIGIN_LAT_DEG,
  GEODESY_ORIGIN_LON_DEG,
  METERS_PER_DEG_LAT,
  METERS_PER_DEG_LON,
} from '../core/geodesy';
import type { BiomeId } from '../core/biomePhysics';
import { BIOME_DEM_METADATA } from '../core/terrain';
import type { RadarViewport } from './controllers/radar2dRenderer';
import {
  getCachedOfflineWorldBasemap,
  loadOfflineWorldBasemap,
  type OfflinePmtilesArchiveLike,
  type OfflineWorldBasemapData,
  type OfflineWorldViewportLike,
} from '../core/offlineWorldBasemap';

export interface SectorTheaterTarget {
  readonly sectorKey: string;
  readonly biomeId: BiomeId;
  readonly terrainMode: 'real' | 'synthetic';
  readonly centerLatDeg: number;
  readonly centerLonDeg: number;
  readonly isCustomOrigin: boolean;
}

/**
 * Resolves a `#dem-sector-select` option value into authoritative theater biome,
 * terrain mode, and WGS-84 origin coordinates across 2D Radar, Geo, and 3D views.
 */
export function resolveSectorTheaterTarget(sectorVal: string): SectorTheaterTarget {
  const normalized = String(sectorVal || 'ladakh').trim().toLowerCase();
  if (normalized === 'synthetic') {
    const meta = BIOME_DEM_METADATA.alpine_mountain;
    return {
      sectorKey: 'synthetic',
      biomeId: 'alpine_mountain',
      terrainMode: 'synthetic',
      centerLatDeg: meta.centerLatDeg,
      centerLonDeg: meta.centerLonDeg,
      isCustomOrigin: false,
    };
  }
  if (normalized === 'kargil' || normalized === 'kargil_corridor') {
    return {
      sectorKey: 'kargil',
      biomeId: 'alpine_mountain',
      terrainMode: 'synthetic',
      centerLatDeg: 34.5,
      centerLonDeg: 76.1,
      isCustomOrigin: true,
    };
  }
  if (normalized === 'ladakh' || normalized === 'alpine_mountain') {
    const meta = BIOME_DEM_METADATA.alpine_mountain;
    return {
      sectorKey: 'ladakh',
      biomeId: 'alpine_mountain',
      terrainMode: 'real',
      centerLatDeg: meta.centerLatDeg,
      centerLonDeg: meta.centerLonDeg,
      isCustomOrigin: false,
    };
  }
  if (normalized in BIOME_DEM_METADATA) {
    const biomeId = normalized as BiomeId;
    const meta = BIOME_DEM_METADATA[biomeId];
    return {
      sectorKey: biomeId,
      biomeId,
      terrainMode: 'synthetic',
      centerLatDeg: meta.centerLatDeg,
      centerLonDeg: meta.centerLonDeg,
      isCustomOrigin: false,
    };
  }
  const fallback = BIOME_DEM_METADATA.alpine_mountain;
  return {
    sectorKey: 'ladakh',
    biomeId: 'alpine_mountain',
    terrainMode: 'real',
    centerLatDeg: fallback.centerLatDeg,
    centerLonDeg: fallback.centerLonDeg,
    isCustomOrigin: false,
  };
}

export const DEFAULT_WORLD_SATELLITE_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

export const DEFAULT_WORLD_SATELLITE_ATTRIBUTION =
  'Esri, Maxar, Earthstar Geographics, and the GIS User Community';

export const DEFAULT_WORLD_RADAR_DEM_TILE_URL =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

const MAX_MERCATOR_LAT_DEG = 85.05112878;
export const MAX_VISIBLE_TILES_PER_FRAME = 48;
const MIN_WORLD_TILE_ZOOM = 2;
export const DEFAULT_MAX_NATIVE_TILE_ZOOM = 15;
export const MAX_WORLD_TILE_ZOOM = 22;
const TILE_ERROR_RETRY_COOLDOWN_MS = 30_000;
const DEFAULT_WORLD_TILE_CACHE_SIZE = 64;
const DEFAULT_TERRARIUM_SCRATCH_PIXELS = 65536;

export const AIRGAP_OFFLINE_STORAGE_KEY = 'xband_airgap_offline_only';

let sharedTerrariumElevScratch = new Float32Array(DEFAULT_TERRARIUM_SCRATCH_PIXELS);

function getTerrariumElevScratch(totalPixels: number): Float32Array {
  if (totalPixels <= sharedTerrariumElevScratch.length) {
    return sharedTerrariumElevScratch;
  }
  sharedTerrariumElevScratch = new Float32Array(totalPixels);
  return sharedTerrariumElevScratch;
}

export function isAirGapDefaultEnvironment(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent.includes('Electron')) {
    return true;
  }
  if (typeof window !== 'undefined' && window !== null) {
    if ('__TAURI__' in window || '__TAURI_INTERNALS__' in window) {
      return true;
    }
  }
  if (typeof location !== 'undefined') {
    if (
      typeof location.protocol === 'string' &&
      (location.protocol === 'file:' || location.protocol === 'tauri:' || location.protocol === 'app:')
    ) {
      return true;
    }
    if (
      typeof location.hostname === 'string' &&
      (location.hostname === 'tauri.localhost' || location.hostname.endsWith('.tauri.localhost'))
    ) {
      return true;
    }
  }
  return false;
}

export function getAirGapOfflineOnly(): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(AIRGAP_OFFLINE_STORAGE_KEY);
      if (stored === '1' || stored === 'true') return true;
      if (stored === '0' || stored === 'false') return false;
    }
  } catch {
    // Ignore storage access restrictions
  }
  return isAirGapDefaultEnvironment();
}

export function setAirGapOfflineOnly(enabled: boolean): boolean {
  const next = Boolean(enabled);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(AIRGAP_OFFLINE_STORAGE_KEY, next ? '1' : '0');
    }
  } catch {
    // Ignore storage access restrictions
  }
  return next;
}

export function isExternalHttpUrl(url: string): boolean {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

export interface VisibleWorldTile {
  readonly z: number;
  readonly tx: number;
  readonly ty: number;
  readonly key: string;
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

export function tileXToLonDeg(tx: number, z: number): number {
  return (tx / Math.pow(2, z)) * 360.0 - 180.0;
}

export function tileYToLatDeg(ty: number, z: number): number {
  const n = Math.PI - (2.0 * Math.PI * ty) / Math.pow(2, z);
  return (180.0 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function lonDegToTileX(lonDeg: number, z: number): number {
  return Math.floor(((lonDeg + 180.0) / 360.0) * Math.pow(2, z));
}

export function latDegToTileY(latDeg: number, z: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT_DEG, Math.min(MAX_MERCATOR_LAT_DEG, latDeg));
  const latRad = (clamped * Math.PI) / 180.0;
  const mercN = Math.log(Math.tan(latRad) + 1.0 / Math.cos(latRad));
  const y = ((1.0 - mercN / Math.PI) / 2.0) * Math.pow(2, z);
  return Math.floor(y);
}

function resolveMetersPerDegLon(originLatDeg: number): number {
  if (Math.abs(originLatDeg - GEODESY_ORIGIN_LAT_DEG) < 1e-9) {
    return METERS_PER_DEG_LON;
  }
  return Math.max(1000.0, METERS_PER_DEG_LAT * Math.cos((originLatDeg * Math.PI) / 180.0));
}

/**
 * Unwrapped linear conversion from geodetic (lat, lon) to local Radar ENU meters.
 */
export function geodeticToUnwrappedEnu(
  latDeg: number,
  lonDeg: number,
  originLatDeg: number = GEODESY_ORIGIN_LAT_DEG,
  originLonDeg: number = GEODESY_ORIGIN_LON_DEG
): { xM: number; yM: number } {
  const mPerDegLon = resolveMetersPerDegLon(originLatDeg);
  return {
    xM: (lonDeg - originLonDeg) * mPerDegLon,
    yM: (latDeg - originLatDeg) * METERS_PER_DEG_LAT,
  };
}

export function formatSlippyTileUrl(template: string, z: number, tx: number, ty: number): string {
  return template
    .replace(/\{z\}/g, String(z))
    .replace(/\{x\}/g, String(tx))
    .replace(/\{y\}/g, String(ty));
}

/**
 * Decodes AWS Terrarium RGB pixel into elevation in metres MSL.
 * Formula: elevation_m = (R * 256 + G + B / 256) - 32768
 */
export function decodeTerrariumElevationM(r: number, g: number, b: number): number {
  return r * 256.0 + g + b / 256.0 - 32768.0;
}

/**
 * Maps elevation (m MSL) and Lambertian shade factor [0.22..1.0] into the
 * dark-mode tactical Radar military color ramp matching hillshadeGenerator.ts.
 */
export function shadeRadarElevationRgb(
  elevM: number,
  shade: number,
  isCoastline = false
): [number, number, number] {
  if (elevM <= 0.0) {
    // Ocean / bathymetry: deep tactical abyssal navy
    const tOcean = Math.max(0.0, Math.min(1.0, (elevM + 5000.0) / 5000.0));
    const oceanShade = 0.78 + 0.22 * shade;
    const r = Math.min(255, Math.max(5, Math.floor((6 + tOcean * 5) * oceanShade)));
    const g = Math.min(255, Math.max(8, Math.floor((10 + tOcean * 6) * oceanShade)));
    const b = Math.min(255, Math.max(13, Math.floor((16 + tOcean * 9) * oceanShade)));
    return [r, g, b];
  }

  let rBase: number;
  let gBase: number;
  let bBase: number;

  if (elevM < 1200.0) {
    // Coastal plains & lowlands: crisp dark tactical slate clearly distinct from ocean
    const t = elevM / 1200.0;
    rBase = 17 + t * 5;
    gBase = 23 + t * 6;
    bBase = 33 + t * 7;
  } else if (elevM < 2800.0) {
    // Foothills & plateaus transitioning smoothly into Ladakh's valley palette
    const t = (elevM - 1200.0) / 1600.0;
    rBase = 22 + t * 3;
    gBase = 29 + t * 3;
    bBase = 40 + t * 4;
  } else if (elevM < 4450.0) {
    // Mid-elevation slopes & ridges: tactical steel (matches hillshadeGenerator.ts)
    const t = (elevM - 2800.0) / 1650.0;
    rBase = 25 + t * 13;
    gBase = 32 + t * 16;
    bBase = 44 + t * 20;
  } else if (elevM < 5350.0) {
    // High alpine massifs: dark granite (matches hillshadeGenerator.ts)
    const t = (elevM - 4450.0) / 900.0;
    rBase = 38 + t * 24;
    gBase = 48 + t * 28;
    bBase = 64 + t * 34;
  } else {
    // Summit crests: subtle frosted peaks (matches hillshadeGenerator.ts)
    const t = Math.max(0.0, Math.min(1.0, (elevM - 5350.0) / 1200.0));
    rBase = 62 + t * 26;
    gBase = 76 + t * 30;
    bBase = 98 + t * 36;
  }

  let red = Math.min(255, Math.max(10, Math.floor(rBase * shade)));
  let green = Math.min(255, Math.max(14, Math.floor(gBase * shade)));
  let blue = Math.min(255, Math.max(20, Math.floor(bBase * shade)));

  if (isCoastline) {
    // Subtle radar shoreline accent for crisp global continent silhouettes
    red = Math.min(255, red + 14);
    green = Math.min(255, green + 22);
    blue = Math.min(255, blue + 30);
  }

  return [red, green, blue];
}

/**
 * Converts raw Terrarium RGBA pixel buffer (width x height) into a shaded
 * dark-mode tactical Radar hillshade RGBA buffer using NW 315° Lambertian lighting.
 */
export function shadeTerrariumTileRgba(
  srcRgba: Uint8ClampedArray,
  dstRgba: Uint8ClampedArray,
  width: number,
  height: number,
  z: number,
  centerLatDeg: number
): void {
  const total = width * height;
  const elev = getTerrariumElevScratch(total);
  for (let i = 0; i < total; i++) {
    const p = i << 2;
    elev[i] = decodeTerrariumElevationM(srcRgba[p], srcRgba[p + 1], srcRgba[p + 2]);
  }

  const latRad = (Math.max(-80, Math.min(80, centerLatDeg)) * Math.PI) / 180.0;
  const metersPerPixel = Math.max(1.0, (156543.03392 * Math.cos(latRad)) / Math.pow(2, z));
  // Boost vertical relief gently at continental/world zooms so mountain chains stay crisp
  const ex = z >= 8 ? 2.4 : z >= 5 ? 4.5 : 8.5;

  // NW 315° / 45° Sun illumination matching hillshadeGenerator.ts
  const lx = -0.5;
  const ly = 0.5;
  const lz = 0.7071;

  for (let r = 0; r < height; r++) {
    const rPrev = r > 0 ? r - 1 : 0;
    const rNext = r < height - 1 ? r + 1 : height - 1;
    const rowOff = r * width;
    const rowPrevOff = rPrev * width;
    const rowNextOff = rNext * width;
    const spanY = Math.max(1, rNext - rPrev) * metersPerPixel;

    for (let c = 0; c < width; c++) {
      const cPrev = c > 0 ? c - 1 : 0;
      const cNext = c < width - 1 ? c + 1 : width - 1;
      const spanX = Math.max(1, cNext - cPrev) * metersPerPixel;

      const idx = rowOff + c;
      const zVal = elev[idx];
      const dzdx = (elev[rowOff + cNext] - elev[rowOff + cPrev]) / spanX;
      // rPrev is North (+Y), rNext is South (-Y)
      const dzdy = (elev[rowPrevOff + c] - elev[rowNextOff + c]) / spanY;

      const nx = -dzdx * ex;
      const ny = -dzdy * ex;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);
      const dot = (nx * lx + ny * ly + nz * lz) * invLen;
      const shade = Math.max(0.24, Math.min(1.0, 0.46 + 0.54 * dot));

      const isCoast =
        zVal > 0.0 &&
        (elev[rowOff + cPrev] <= 0.0 ||
          elev[rowOff + cNext] <= 0.0 ||
          elev[rowPrevOff + c] <= 0.0 ||
          elev[rowNextOff + c] <= 0.0);

      const [red, green, blue] = shadeRadarElevationRgb(zVal, shade, isCoast);
      const p = idx << 2;
      dstRgba[p] = red;
      dstRgba[p + 1] = green;
      dstRgba[p + 2] = blue;
      dstRgba[p + 3] = 255;
    }
  }
}

/**
 * Computes the list of visible Web Mercator tiles projected into exact
 * screen rectangles for the current 2D Radar viewport.
 */
export function computeVisibleWorldTiles(
  viewport: RadarViewport,
  origin?: { readonly latDeg: number; readonly lonDeg: number }
): VisibleWorldTile[] {
  const w = viewport.width;
  const h = viewport.height;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];

  const originLatDeg =
    origin && Number.isFinite(origin.latDeg)
      ? Math.max(-MAX_MERCATOR_LAT_DEG, Math.min(MAX_MERCATOR_LAT_DEG, origin.latDeg))
      : GEODESY_ORIGIN_LAT_DEG;
  const originLonDeg =
    origin && Number.isFinite(origin.lonDeg) ? origin.lonDeg : GEODESY_ORIGIN_LON_DEG;
  const mPerDegLon = resolveMetersPerDegLon(originLatDeg);

  const validRange = Number.isFinite(viewport.rangeM) && viewport.rangeM > 0 ? viewport.rangeM : 60000;
  const centerX = w / 2;
  const centerY = h / 2;
  const scale = (Math.min(centerX, centerY) * 0.94) / validRange;
  if (!Number.isFinite(scale) || scale <= 0) return [];

  const panX = viewport.panOffsetX_m ?? 0;
  const panY = viewport.panOffsetY_m ?? 0;

  const minXM = panX - centerX / scale;
  const maxXM = panX + centerX / scale;
  const minYM = panY - centerY / scale;
  const maxYM = panY + centerY / scale;

  const minLon = originLonDeg + minXM / mPerDegLon;
  const maxLon = originLonDeg + maxXM / mPerDegLon;
  const minLat = Math.max(-MAX_MERCATOR_LAT_DEG, originLatDeg + minYM / METERS_PER_DEG_LAT);
  const maxLat = Math.min(MAX_MERCATOR_LAT_DEG, originLatDeg + maxYM / METERS_PER_DEG_LAT);

  if (minLat >= maxLat) return [];

  const spanLonDeg = Math.max(1e-4, maxLon - minLon);
  const degPerPx = spanLonDeg / Math.max(1, w);
  const rawZoom = Math.log2(360.0 / (256.0 * degPerPx));
  // Prefer z >= 3 at continental/world scale so each Mercator latitude band is thin
  // enough to reproject accurately onto the equirectangular Radar canvas.
  let z = Math.max(3, Math.min(MAX_WORLD_TILE_ZOOM, Math.round(rawZoom)));

  const computeBoundsForZoom = (zoom: number) => {
    const n = 1 << zoom;
    const rawMinTx = Math.floor(((minLon + 180.0) / 360.0) * n);
    const rawMaxTx = Math.floor(((maxLon + 180.0) / 360.0) * n);
    const minTx = Math.max(-n, rawMinTx);
    const maxTx = Math.min(2 * n - 1, rawMaxTx);
    const minTy = Math.max(0, latDegToTileY(maxLat, zoom));
    const maxTy = Math.min(n - 1, latDegToTileY(minLat, zoom));
    return { n, minTx, maxTx, minTy, maxTy };
  };

  let bounds = computeBoundsForZoom(z);
  while (
    z > MIN_WORLD_TILE_ZOOM &&
    (bounds.maxTx - bounds.minTx + 1) * (bounds.maxTy - bounds.minTy + 1) > MAX_VISIBLE_TILES_PER_FRAME
  ) {
    z -= 1;
    bounds = computeBoundsForZoom(z);
  }

  const { n, minTx, maxTx, minTy, maxTy } = bounds;
  if (minTx > maxTx || minTy > maxTy) return [];

  const tiles: VisibleWorldTile[] = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    const latNorth = tileYToLatDeg(ty, z);
    const latSouth = tileYToLatDeg(ty + 1, z);
    const yNorthM = (latNorth - originLatDeg) * METERS_PER_DEG_LAT;
    const ySouthM = (latSouth - originLatDeg) * METERS_PER_DEG_LAT;
    const sy0 = centerY - (yNorthM - panY) * scale;
    const sy1 = centerY - (ySouthM - panY) * scale;
    const dh = sy1 - sy0;
    if (dh <= 0 || sy1 < -2 || sy0 > h + 2) continue;

    for (let txRaw = minTx; txRaw <= maxTx; txRaw++) {
      const lonWest = (txRaw / n) * 360.0 - 180.0;
      const lonEast = ((txRaw + 1) / n) * 360.0 - 180.0;
      const xWestM = (lonWest - originLonDeg) * mPerDegLon;
      const xEastM = (lonEast - originLonDeg) * mPerDegLon;
      const sx0 = centerX + (xWestM - panX) * scale;
      const sx1 = centerX + (xEastM - panX) * scale;
      const dw = sx1 - sx0;
      if (dw <= 0 || sx1 < -2 || sx0 > w + 2) continue;

      const tx = ((txRaw % n) + n) % n;
      tiles.push({
        z,
        tx,
        ty,
        key: `${z}/${tx}/${ty}`,
        dx: sx0,
        dy: sy0,
        dw,
        dh,
      });
    }
  }

  return tiles;
}

export type WorldTileRenderMode = 'radar-terrarium' | 'raster';

interface CachedTileEntry {
  status: 'loading' | 'loaded' | 'error';
  source: HTMLCanvasElement | HTMLImageElement | ImageBitmap;
  width: number;
  height: number;
  lastUsed: number;
  errorTimestampMs?: number;
}

export interface OverzoomTilePlan {
  readonly targetZ: number;
  readonly targetX: number;
  readonly targetY: number;
  readonly fetchZ: number;
  readonly fetchX: number;
  readonly fetchY: number;
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

/**
 * Computes parent-tile fetch coordinates and exact sub-quadrant crop rectangle
 * when target zoom exceeds `maxNativeZoom` (e.g. Z17 overzooming Z15).
 */
export function computeOverzoomTilePlan(
  targetZ: number,
  targetX: number,
  targetY: number,
  maxNativeZoom: number = DEFAULT_MAX_NATIVE_TILE_ZOOM,
  tileWidth: number = 256,
  tileHeight: number = tileWidth
): OverzoomTilePlan {
  const safeTargetZ = Math.max(0, Math.floor(targetZ));
  const safeMaxZ = Math.max(0, Math.floor(maxNativeZoom));
  if (safeTargetZ <= safeMaxZ) {
    return {
      targetZ: safeTargetZ,
      targetX,
      targetY,
      fetchZ: safeTargetZ,
      fetchX: targetX,
      fetchY: targetY,
      sx: 0,
      sy: 0,
      sw: tileWidth,
      sh: tileHeight,
    };
  }

  const dz = safeTargetZ - safeMaxZ;
  const fetchX = dz >= 30 ? 0 : (targetX >> dz);
  const fetchY = dz >= 30 ? 0 : (targetY >> dz);
  const scaleDiv = Math.pow(2, dz);
  const subX = dz >= 30 ? 0 : (targetX - (fetchX << dz));
  const subY = dz >= 30 ? 0 : (targetY - (fetchY << dz));
  const rawSw = tileWidth / scaleDiv;
  const rawSh = tileHeight / scaleDiv;
  const sw = Math.max(1, rawSw);
  const sh = Math.max(1, rawSh);
  const sx = Math.max(0, Math.min(tileWidth - sw, subX * rawSw));
  const sy = Math.max(0, Math.min(tileHeight - sh, subY * rawSh));

  return {
    targetZ: safeTargetZ,
    targetX,
    targetY,
    fetchZ: safeMaxZ,
    fetchX,
    fetchY,
    sx,
    sy,
    sw,
    sh,
  };
}

/**
 * Pure, zero-allocation-per-pixel 3x3 Contrast-Adaptive Sharpening (AMD FidelityFX CAS-inspired).
 * Computes local min/max luminance across 4-connected cross neighbors to adapt sharpening weight
 * and strictly clamps RGB channels to local neighborhood bounds [min, max] in [0, 255] to prevent
 * haloing/ringing overshoot while preserving alpha identically and leaving flat regions unchanged.
 */
export function applyContrastAdaptiveSharpenRgba(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  strength: number
): void {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w <= 0 || h <= 0) return;
  const totalPixels = w * h;
  const requiredBytes = totalPixels * 4;
  if (src.length < requiredBytes || dst.length < requiredBytes) return;

  const s = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0;
  if (s <= 0) {
    dst.set(src.subarray(0, requiredBytes));
    return;
  }

  for (let y = 0; y < h; y++) {
    const yPrev = y > 0 ? y - 1 : 0;
    const yNext = y < h - 1 ? y + 1 : h - 1;
    const rowOff = y * w;
    const rowPrevOff = yPrev * w;
    const rowNextOff = yNext * w;

    for (let x = 0; x < w; x++) {
      const xPrev = x > 0 ? x - 1 : 0;
      const xNext = x < w - 1 ? x + 1 : w - 1;

      const pC = (rowOff + x) << 2;
      const pN = (rowPrevOff + x) << 2;
      const pS = (rowNextOff + x) << 2;
      const pW = (rowOff + xPrev) << 2;
      const pE = (rowOff + xNext) << 2;

      const rC = src[pC];
      const gC = src[pC + 1];
      const bC = src[pC + 2];
      const aC = src[pC + 3];

      const rN = src[pN];
      const gN = src[pN + 1];
      const bN = src[pN + 2];

      const rS = src[pS];
      const gS = src[pS + 1];
      const bS = src[pS + 2];

      const rW = src[pW];
      const gW = src[pW + 1];
      const bW = src[pW + 2];

      const rE = src[pE];
      const gE = src[pE + 1];
      const bE = src[pE + 2];

      let rMin = rC;
      let rMax = rC;
      if (rN < rMin) rMin = rN; else if (rN > rMax) rMax = rN;
      if (rS < rMin) rMin = rS; else if (rS > rMax) rMax = rS;
      if (rW < rMin) rMin = rW; else if (rW > rMax) rMax = rW;
      if (rE < rMin) rMin = rE; else if (rE > rMax) rMax = rE;

      let gMin = gC;
      let gMax = gC;
      if (gN < gMin) gMin = gN; else if (gN > gMax) gMax = gN;
      if (gS < gMin) gMin = gS; else if (gS > gMax) gMax = gS;
      if (gW < gMin) gMin = gW; else if (gW > gMax) gMax = gW;
      if (gE < gMin) gMin = gE; else if (gE > gMax) gMax = gE;

      let bMin = bC;
      let bMax = bC;
      if (bN < bMin) bMin = bN; else if (bN > bMax) bMax = bN;
      if (bS < bMin) bMin = bS; else if (bS > bMax) bMax = bS;
      if (bW < bMin) bMin = bW; else if (bW > bMax) bMax = bW;
      if (bE < bMin) bMin = bE; else if (bE > bMax) bMax = bE;

      // Exact bit-identity on uniform flat regions (zero noise amplification)
      if (rMin === rMax && gMin === gMax && bMin === bMax) {
        dst[pC] = rC;
        dst[pC + 1] = gC;
        dst[pC + 2] = bC;
        dst[pC + 3] = aC;
        continue;
      }

      // Compute 4-connected luminance extrema to adapt CAS sharpening weight
      const lC = 0.299 * rC + 0.587 * gC + 0.114 * bC;
      const lN = 0.299 * rN + 0.587 * gN + 0.114 * bN;
      const lS = 0.299 * rS + 0.587 * gS + 0.114 * bS;
      const lW = 0.299 * rW + 0.587 * gW + 0.114 * bW;
      const lE = 0.299 * rE + 0.587 * gE + 0.114 * bE;

      let lMin = lC;
      let lMax = lC;
      if (lN < lMin) lMin = lN; else if (lN > lMax) lMax = lN;
      if (lS < lMin) lMin = lS; else if (lS > lMax) lMax = lS;
      if (lW < lMin) lMin = lW; else if (lW > lMax) lMax = lW;
      if (lE < lMin) lMin = lE; else if (lE > lMax) lMax = lE;

      if (lMax <= 0) {
        dst[pC] = rC;
        dst[pC + 1] = gC;
        dst[pC + 2] = bC;
        dst[pC + 3] = aC;
        continue;
      }

      const dMin = lMin + 16.0;
      const dMax = 255.0 - lMax + 16.0;
      const amp = Math.sqrt(Math.max(0.0, Math.min(dMin, dMax)) / (lMax + 16.0));
      // Negative cross weight in [-0.22, 0] ensures denom = 1 + 4*weight >= 0.12 > 0
      const weight = -0.22 * s * amp;
      const invDenom = 1.0 / (1.0 + 4.0 * weight);

      const rSharp = Math.round(((rN + rS + rW + rE) * weight + rC) * invDenom);
      const gSharp = Math.round(((gN + gS + gW + gE) * weight + gC) * invDenom);
      const bSharp = Math.round(((bN + bS + bW + bE) * weight + bC) * invDenom);

      dst[pC] = rSharp < rMin ? rMin : rSharp > rMax ? rMax : rSharp;
      dst[pC + 1] = gSharp < gMin ? gMin : gSharp > gMax ? gMax : gSharp;
      dst[pC + 2] = bSharp < bMin ? bMin : bSharp > bMax ? bMax : bSharp;
      dst[pC + 3] = aC;
    }
  }
}

function drawEnhancedOfflineWorldBasemap(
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
  const mPerDegLon = resolveMetersPerDegLon(origin.latDeg);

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
  // Deep ocean background (#050d1a)
  ctx.fillStyle = '#050d1a';
  ctx.fillRect(0, 0, w, h);

  // Faint lat/lon graticule lines every 15 deg (sub) / 30 deg (major)
  const gratMinLon = Math.max(-180, Math.floor(minLon / 15) * 15);
  const gratMaxLon = Math.min(180, Math.ceil(maxLon / 15) * 15);
  const gratMinLat = Math.max(-75, Math.floor(minLat / 15) * 15);
  const gratMaxLat = Math.min(75, Math.ceil(maxLat / 15) * 15);
  const yTop = projectY(85);
  const yBot = projectY(-85);
  const xWest = projectX(-180);
  const xEast = projectX(180);

  for (let lon = gratMinLon; lon <= gratMaxLon; lon += 15) {
    const sx = projectX(lon);
    if (sx < -2 || sx > w + 2) continue;
    const isMajor = lon % 30 === 0;
    ctx.strokeStyle = isMajor ? 'rgba(59, 85, 120, 0.24)' : 'rgba(59, 85, 120, 0.11)';
    ctx.lineWidth = isMajor ? 0.9 : 0.6;
    ctx.beginPath();
    ctx.moveTo(sx, Math.max(0, yTop));
    ctx.lineTo(sx, Math.min(h, yBot));
    ctx.stroke();
  }
  for (let lat = gratMinLat; lat <= gratMaxLat; lat += 15) {
    const sy = projectY(lat);
    if (sy < -2 || sy > h + 2) continue;
    const isMajor = lat % 30 === 0;
    ctx.strokeStyle = isMajor ? 'rgba(59, 85, 120, 0.24)' : 'rgba(59, 85, 120, 0.11)';
    ctx.lineWidth = isMajor ? 0.9 : 0.6;
    ctx.beginPath();
    ctx.moveTo(Math.max(0, xWest), sy);
    ctx.lineTo(Math.min(w, xEast), sy);
    ctx.stroke();
  }

  let drawnFeatures = 0;

  // High-contrast landmass polygons (#142033) + crisp coastlines (#3b5578, 1.2px)
  ctx.fillStyle = '#142033';
  ctx.strokeStyle = '#3b5578';
  ctx.lineWidth = 1.2;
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

  // Country borders (#475569, 0.8px)
  ctx.strokeStyle = '#475569';
  ctx.lineWidth = 0.8;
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

  // Strategic reference cities with label collision culling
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

export interface WorldTileLayerOptions {
  readonly tileUrlTemplate?: string;
  readonly renderMode?: WorldTileRenderMode;
  readonly maxCacheSize?: number;
  readonly maxNativeZoom?: number;
  readonly opacity?: number;
  readonly allowExternalTiles?: boolean;
  readonly airGapOfflineOnly?: boolean;
  readonly originLatDeg?: number;
  readonly originLonDeg?: number;
}

/**
 * Stateful LRU-cached global tile layer for 2D Radar canvas rendering.
 * In default 'radar-terrarium' mode, decodes global Terrarium elevation PNGs into
 * cached dark-mode tactical Radar hillshade canvases matching hillshadeGenerator.ts.
 */
export class WorldTileLayer {
  private tileUrlTemplate: string;
  private readonly renderMode: WorldTileRenderMode;
  private readonly maxCacheSize: number;
  private maxNativeZoom: number;
  private readonly opacity: number;
  private allowExternalTilesOption: boolean | undefined;
  private airGapOfflineOnlyOption: boolean | undefined;
  private originLatDeg: number;
  private originLonDeg: number;
  private readonly cache = new Map<string, CachedTileEntry>();
  private accessTick = 0;
  private loadGeneration = 0;
  private pendingNotify = false;
  private offlinePmtilesArchive: OfflinePmtilesArchiveLike | null = null;
  private offlinePmtilesMaxZoom: number | null = null;
  private offlineBasemapLoadStarted = false;
  private overzoomScratchCanvas: HTMLCanvasElement | null = null;
  private overzoomScratchCtx: CanvasRenderingContext2D | null = null;
  private overzoomDstImageData: ImageData | null = null;

  constructor(options: WorldTileLayerOptions = {}) {
    this.renderMode = options.renderMode ?? 'radar-terrarium';
    this.tileUrlTemplate =
      options.tileUrlTemplate ||
      (this.renderMode === 'radar-terrarium'
        ? DEFAULT_WORLD_RADAR_DEM_TILE_URL
        : DEFAULT_WORLD_SATELLITE_TILE_URL);
    this.maxCacheSize = options.maxCacheSize ?? DEFAULT_WORLD_TILE_CACHE_SIZE;
    this.maxNativeZoom =
      options.maxNativeZoom !== undefined && Number.isFinite(options.maxNativeZoom)
        ? Math.max(MIN_WORLD_TILE_ZOOM, Math.min(MAX_WORLD_TILE_ZOOM, Math.floor(options.maxNativeZoom)))
        : DEFAULT_MAX_NATIVE_TILE_ZOOM;
    this.opacity = options.opacity ?? 0.96;
    this.allowExternalTilesOption = options.allowExternalTiles;
    this.airGapOfflineOnlyOption = options.airGapOfflineOnly;
    this.originLatDeg =
      options.originLatDeg !== undefined && Number.isFinite(options.originLatDeg)
        ? Math.max(-MAX_MERCATOR_LAT_DEG, Math.min(MAX_MERCATOR_LAT_DEG, options.originLatDeg))
        : GEODESY_ORIGIN_LAT_DEG;
    this.originLonDeg =
      options.originLonDeg !== undefined && Number.isFinite(options.originLonDeg)
        ? options.originLonDeg
        : GEODESY_ORIGIN_LON_DEG;
  }

  public getMaxCacheSize(): number {
    return this.maxCacheSize;
  }

  public isAirGapOfflineOnly(): boolean {
    if (this.airGapOfflineOnlyOption !== undefined) {
      return this.airGapOfflineOnlyOption;
    }
    return getAirGapOfflineOnly();
  }

  public setAirGapOfflineOnly(enabled: boolean | undefined): void {
    const prev = this.isAirGapOfflineOnly();
    this.airGapOfflineOnlyOption = enabled;
    const next = this.isAirGapOfflineOnly();
    if (prev !== next) {
      this.loadGeneration++;
      if (!next) {
        // Clear stale error entries so live Esri/Terrarium tiles fetch cleanly when online
        for (const [key, entry] of this.cache.entries()) {
          if (entry.status === 'error') {
            this.releaseEntryMemory(entry);
            this.cache.delete(key);
          }
        }
      }
    }
  }

  public isExternalTilesAllowed(): boolean {
    if (this.isAirGapOfflineOnly() && isExternalHttpUrl(this.tileUrlTemplate)) {
      return false;
    }
    if (this.allowExternalTilesOption !== undefined) {
      return this.allowExternalTilesOption;
    }
    if (typeof navigator !== 'undefined') {
      if (typeof navigator.userAgent === 'string' && navigator.userAgent.includes('Electron')) {
        return false;
      }
      if (navigator.onLine === false) {
        return false;
      }
    }
    return true;
  }

  public setAllowExternalTiles(allow: boolean | undefined): void {
    this.allowExternalTilesOption = allow;
  }

  public getMaxNativeZoom(): number {
    return this.maxNativeZoom;
  }

  public setMaxNativeZoom(maxNativeZoom: number): void {
    if (!Number.isFinite(maxNativeZoom)) return;
    const clamped = Math.max(MIN_WORLD_TILE_ZOOM, Math.min(MAX_WORLD_TILE_ZOOM, Math.floor(maxNativeZoom)));
    if (clamped !== this.maxNativeZoom) {
      this.maxNativeZoom = clamped;
      this.clear();
    }
  }

  public setOfflinePmtilesArchive(
    archive: OfflinePmtilesArchiveLike | null,
    nativeMaxZoom?: number
  ): void {
    this.offlinePmtilesArchive = archive;
    if (archive && nativeMaxZoom !== undefined && Number.isFinite(nativeMaxZoom)) {
      const clamped = Math.max(MIN_WORLD_TILE_ZOOM, Math.min(MAX_WORLD_TILE_ZOOM, Math.floor(nativeMaxZoom)));
      this.offlinePmtilesMaxZoom = clamped;
      this.maxNativeZoom = clamped;
    } else if (!archive) {
      this.offlinePmtilesMaxZoom = null;
      this.maxNativeZoom = DEFAULT_MAX_NATIVE_TILE_ZOOM;
    }
    this.clear();
  }

  public hasOfflinePmtilesArchive(): boolean {
    return this.offlinePmtilesArchive !== null;
  }

  private offlineXyzTileCount = 0;

  public setOfflineXyzTileCount(count: number): void {
    this.offlineXyzTileCount = Math.max(0, count);
  }

  public getOfflineXyzTileCount(): number {
    return this.offlineXyzTileCount;
  }

  public hasOfflineCachedTiles(): boolean {
    if (this.offlineXyzTileCount > 0) return true;
    for (const entry of this.cache.values()) {
      if (entry.status === 'loaded' && entry.width > 0) return true;
    }
    return false;
  }

  public getActiveNativeMaxZoom(): number {
    return this.offlinePmtilesMaxZoom ?? this.maxNativeZoom;
  }

  public setOrigin(latDeg: number, lonDeg: number): void {
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return;
    const clampedLat = Math.max(-MAX_MERCATOR_LAT_DEG, Math.min(MAX_MERCATOR_LAT_DEG, latDeg));
    const changed =
      Math.abs(clampedLat - this.originLatDeg) > 1e-9 || Math.abs(lonDeg - this.originLonDeg) > 1e-9;
    this.originLatDeg = clampedLat;
    this.originLonDeg = lonDeg;
    if (changed) {
      this.clear();
    } else {
      this.loadGeneration++;
    }
  }

  public getOrigin(): { latDeg: number; lonDeg: number } {
    return { latDeg: this.originLatDeg, lonDeg: this.originLonDeg };
  }

  public getLoadGeneration(): number {
    return this.loadGeneration;
  }

  public setTileUrlTemplate(template: string): void {
    if (template && template !== this.tileUrlTemplate) {
      this.tileUrlTemplate = template;
      this.clear();
    }
  }

  public getTileUrlTemplate(): string {
    return this.tileUrlTemplate;
  }

  public getLoadedTileCount(): number {
    let count = 0;
    for (const entry of this.cache.values()) {
      if (entry.status === 'loaded') count++;
    }
    return count;
  }

  private releaseEntryMemory(entry: CachedTileEntry | undefined): void {
    if (!entry) return;
    const src = entry.source as unknown as {
      width?: number;
      height?: number;
      getContext?: unknown;
      close?: () => void;
      src?: string;
      onload?: unknown;
      onerror?: unknown;
    };
    if (typeof src.close === 'function') {
      try {
        src.close();
      } catch {
        // Ignore already-closed ImageBitmap
      }
    } else {
      const isCanvasLike =
        typeof src.getContext === 'function' ||
        (typeof HTMLCanvasElement !== 'undefined' && entry.source instanceof HTMLCanvasElement) ||
        (!('src' in src) && typeof src.width === 'number' && typeof src.height === 'number');
      if (isCanvasLike) {
        src.width = 0;
        src.height = 0;
      } else if ('src' in src) {
        try {
          src.onload = null;
          src.onerror = null;
        } catch {
          // Ignore read-only mock properties
        }
      }
    }
    entry.width = 0;
    entry.height = 0;
  }

  public clear(): void {
    this.loadGeneration++;
    for (const entry of this.cache.values()) {
      this.releaseEntryMemory(entry);
    }
    this.cache.clear();
  }

  private evictIfNeeded(): void {
    if (this.cache.size <= this.maxCacheSize) return;
    const entries = Array.from(this.cache.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const excess = this.cache.size - Math.floor(this.maxCacheSize * 0.8);
    for (let i = 0; i < excess && i < entries.length; i++) {
      this.releaseEntryMemory(entries[i][1]);
      this.cache.delete(entries[i][0]);
    }
  }

  private buildRadarTileCanvas(
    img: HTMLImageElement,
    z: number,
    ty: number
  ): HTMLCanvasElement | HTMLImageElement {
    if (this.renderMode !== 'radar-terrarium' || typeof document === 'undefined') {
      return img;
    }
    const w = img.naturalWidth || 256;
    const h = img.naturalHeight || 256;
    if (w <= 0 || h <= 0) return img;
    try {
      const cvs = document.createElement('canvas');
      cvs.width = w;
      cvs.height = h;
      const c = cvs.getContext('2d', { willReadFrequently: true });
      if (!c) return img;
      c.drawImage(img, 0, 0, w, h);
      const srcData = c.getImageData(0, 0, w, h);
      const dstData = c.createImageData(w, h);
      const centerLatDeg = (tileYToLatDeg(ty, z) + tileYToLatDeg(ty + 1, z)) * 0.5;
      shadeTerrariumTileRgba(srcData.data, dstData.data, w, h, z, centerLatDeg);
      c.putImageData(dstData, 0, 0);
      return cvs;
    } catch {
      return img;
    }
  }

  private drawParentFallback(
    ctx: CanvasRenderingContext2D,
    tile: VisibleWorldTile,
    startParentZoom: number = tile.z - 1,
    cachePrefix: string = ''
  ): boolean {
    for (let pz = Math.min(tile.z - 1, startParentZoom); pz >= MIN_WORLD_TILE_ZOOM; pz--) {
      const shift = tile.z - pz;
      const ptx = tile.tx >> shift;
      const pty = tile.ty >> shift;
      const parent = this.cache.get(`${cachePrefix}${pz}/${ptx}/${pty}`);
      if (parent && parent.status === 'loaded' && parent.width > 0 && parent.height > 0) {
        parent.lastUsed = ++this.accessTick;
        const scaleDiv = 1 << shift;
        const subX = tile.tx - (ptx << shift);
        const subY = tile.ty - (pty << shift);
        const sw = parent.width / scaleDiv;
        const sh = parent.height / scaleDiv;
        ctx.drawImage(
          parent.source,
          subX * sw,
          subY * sh,
          sw,
          sh,
          tile.dx,
          tile.dy,
          tile.dw + 0.75,
          tile.dh + 0.75
        );
        return true;
      }
    }
    return false;
  }

  private async decodePmtilesImage(data: ArrayBuffer): Promise<ImageBitmap | HTMLImageElement | null> {
    if (typeof Blob === 'undefined') return null;
    const blob = new Blob([data]);
    if (typeof createImageBitmap === 'function') {
      try {
        return await createImageBitmap(blob);
      } catch {
        // Fallback to HTMLImageElement
      }
    }
    if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      return await new Promise((resolve) => {
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(objUrl);
          resolve(img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(objUrl);
          resolve(null);
        };
        img.src = objUrl;
      });
    }
    return null;
  }

  public draw(
    ctx: CanvasRenderingContext2D,
    viewport: RadarViewport,
    onTileLoaded?: () => void
  ): number {
    const canFetchExternal = this.isExternalTilesAllowed();
    const hasPmtiles = this.offlinePmtilesArchive !== null;

    const triggerNotify = () => {
      if (!onTileLoaded || this.pendingNotify) return;
      this.pendingNotify = true;
      const flush = () => {
        this.pendingNotify = false;
        onTileLoaded();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(flush);
      } else {
        setTimeout(flush, 16);
      }
    };

    let offlineBasemapDrawn = 0;
    if (!hasPmtiles && !canFetchExternal) {
      const cachedOffline = getCachedOfflineWorldBasemap();
      if (cachedOffline) {
        offlineBasemapDrawn = drawEnhancedOfflineWorldBasemap(
          ctx,
          viewport,
          { latDeg: this.originLatDeg, lonDeg: this.originLonDeg },
          cachedOffline
        );
      } else if (!this.offlineBasemapLoadStarted) {
        this.offlineBasemapLoadStarted = true;
        void loadOfflineWorldBasemap().then((loaded) => {
          if (loaded) {
            this.loadGeneration++;
            triggerNotify();
          }
        });
      }
    }

    if (!hasPmtiles && typeof Image === 'undefined') return offlineBasemapDrawn;
    const tiles = computeVisibleWorldTiles(viewport, {
      latDeg: this.originLatDeg,
      lonDeg: this.originLonDeg,
    });
    if (tiles.length === 0) return 0;

    const nowMs = Date.now();
    let drawnCount = 0;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = this.opacity;

    const cachePrefix = !hasPmtiles && !canFetchExternal ? 'offline_sat:' : '';

    for (const tile of tiles) {
      const plan = computeOverzoomTilePlan(tile.z, tile.tx, tile.ty, this.maxNativeZoom, 256);
      const fetchKey = `${cachePrefix}${plan.fetchZ}/${plan.fetchX}/${plan.fetchY}`;
      let entry = this.cache.get(fetchKey);
      const canRetryError =
        entry?.status === 'error' &&
        typeof entry.errorTimestampMs === 'number' &&
        nowMs - entry.errorTimestampMs >= TILE_ERROR_RETRY_COOLDOWN_MS;

      if ((!entry || canRetryError) && hasPmtiles && this.offlinePmtilesArchive) {
        const placeholderSource =
          typeof HTMLCanvasElement !== 'undefined' && typeof document !== 'undefined'
            ? document.createElement('canvas')
            : ({} as HTMLCanvasElement);
        entry = {
          status: 'loading',
          source: placeholderSource,
          width: 0,
          height: 0,
          lastUsed: ++this.accessTick,
        };
        this.cache.set(fetchKey, entry);
        this.evictIfNeeded();
        const capturedEntry = entry;
        const capturedKey = fetchKey;
        const capturedGeneration = this.loadGeneration;
        const archive = this.offlinePmtilesArchive;
        void archive
          .getZxy(plan.fetchZ, plan.fetchX, plan.fetchY)
          .then(async (tileResp) => {
            if (
              capturedGeneration !== this.loadGeneration ||
              this.cache.get(capturedKey) !== capturedEntry
            ) {
              return;
            }
            if (!tileResp || !tileResp.data || tileResp.data.byteLength === 0) {
              capturedEntry.status = 'error';
              capturedEntry.errorTimestampMs = Date.now();
              return;
            }
            const decoded = await this.decodePmtilesImage(tileResp.data);
            if (
              capturedGeneration !== this.loadGeneration ||
              this.cache.get(capturedKey) !== capturedEntry
            ) {
              if (decoded && 'close' in decoded && typeof decoded.close === 'function') {
                decoded.close();
              }
              return;
            }
            if (!decoded) {
              capturedEntry.status = 'error';
              capturedEntry.errorTimestampMs = Date.now();
              return;
            }
            capturedEntry.source = decoded;
            capturedEntry.width =
              'naturalWidth' in decoded ? decoded.naturalWidth || 256 : decoded.width || 256;
            capturedEntry.height =
              'naturalHeight' in decoded ? decoded.naturalHeight || 256 : decoded.height || 256;
            capturedEntry.status = 'loaded';
            capturedEntry.errorTimestampMs = undefined;
            triggerNotify();
          })
          .catch(() => {
            if (
              capturedGeneration !== this.loadGeneration ||
              this.cache.get(capturedKey) !== capturedEntry
            ) {
              return;
            }
            capturedEntry.status = 'error';
            capturedEntry.errorTimestampMs = Date.now();
          });
      } else if ((!entry || canRetryError) && canFetchExternal && typeof Image !== 'undefined') {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        entry = { status: 'loading', source: img, width: 0, height: 0, lastUsed: ++this.accessTick };
        this.cache.set(fetchKey, entry);
        this.evictIfNeeded();
        const capturedEntry = entry;
        const capturedZ = plan.fetchZ;
        const capturedTy = plan.fetchY;
        const capturedKey = fetchKey;
        const capturedGeneration = this.loadGeneration;
        img.onload = () => {
          if (
            capturedGeneration !== this.loadGeneration ||
            this.cache.get(capturedKey) !== capturedEntry
          ) {
            img.onload = null;
            img.onerror = null;
            return;
          }
          const rendered = this.buildRadarTileCanvas(img, capturedZ, capturedTy);
          if (
            capturedGeneration !== this.loadGeneration ||
            this.cache.get(capturedKey) !== capturedEntry
          ) {
            if (rendered !== img && 'width' in rendered) {
              (rendered as HTMLCanvasElement).width = 0;
              (rendered as HTMLCanvasElement).height = 0;
            }
            return;
          }
          capturedEntry.source = rendered;
          capturedEntry.width = img.naturalWidth || 256;
          capturedEntry.height = img.naturalHeight || 256;
          capturedEntry.status = 'loaded';
          capturedEntry.errorTimestampMs = undefined;
          triggerNotify();
        };
        img.onerror = () => {
          if (
            capturedGeneration !== this.loadGeneration ||
            this.cache.get(capturedKey) !== capturedEntry
          ) {
            return;
          }
          capturedEntry.status = 'error';
          capturedEntry.errorTimestampMs = Date.now();
        };
        img.src = formatSlippyTileUrl(this.tileUrlTemplate, plan.fetchZ, plan.fetchX, plan.fetchY);
      } else if ((!entry || canRetryError) && !hasPmtiles && !canFetchExternal) {
        if (this.offlineXyzTileCount <= 0) {
          continue;
        }
        const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
        const hasBrowserCache = typeof caches !== 'undefined';
        if (isTauri && typeof Image !== 'undefined') {
          const img = new Image();
          entry = {
            status: 'loading',
            source: img,
            width: 0,
            height: 0,
            lastUsed: ++this.accessTick,
          };
          this.cache.set(fetchKey, entry);
          this.evictIfNeeded();
          const capturedEntry = entry;
          const capturedKey = fetchKey;
          const capturedGeneration = this.loadGeneration;
          img.onload = () => {
            if (
              capturedGeneration !== this.loadGeneration ||
              this.cache.get(capturedKey) !== capturedEntry
            ) {
              return;
            }
            const w = img.naturalWidth || 256;
            const h = img.naturalHeight || 256;
            if (w > 0 && h > 0) {
              // Offline Esri RGB satellite imagery must never be decoded as Terrarium elevation
              capturedEntry.source = img;
              capturedEntry.width = w;
              capturedEntry.height = h;
              capturedEntry.status = 'loaded';
              capturedEntry.errorTimestampMs = undefined;
              triggerNotify();
            } else {
              capturedEntry.status = 'error';
              capturedEntry.errorTimestampMs = Date.now();
            }
          };
          img.onerror = () => {
            if (capturedGeneration !== this.loadGeneration) return;
            capturedEntry.status = 'error';
            capturedEntry.errorTimestampMs = Date.now();
          };
          img.src = `xband-tile://localhost/offline_sat/${plan.fetchZ}/${plan.fetchX}/${plan.fetchY}.jpg`;
        } else if (hasBrowserCache && typeof Image !== 'undefined') {
          const esriUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${plan.fetchZ}/${plan.fetchY}/${plan.fetchX}`;
          const placeholder =
            typeof HTMLCanvasElement !== 'undefined' && typeof document !== 'undefined'
              ? document.createElement('canvas')
              : ({} as HTMLCanvasElement);
          entry = {
            status: 'loading',
            source: placeholder,
            width: 0,
            height: 0,
            lastUsed: ++this.accessTick,
          };
          this.cache.set(fetchKey, entry);
          this.evictIfNeeded();
          const capturedEntry = entry;
          const capturedKey = fetchKey;
          const capturedGeneration = this.loadGeneration;
          void caches
            .match(esriUrl)
            .then(async (match) => {
              if (
                capturedGeneration !== this.loadGeneration ||
                this.cache.get(capturedKey) !== capturedEntry
              ) {
                return;
              }
              if (match) {
                const blob = await match.blob();
                const objUrl = URL.createObjectURL(blob);
                const img = new Image();
                img.onload = () => {
                  URL.revokeObjectURL(objUrl);
                  if (
                    capturedGeneration !== this.loadGeneration ||
                    this.cache.get(capturedKey) !== capturedEntry
                  ) {
                    return;
                  }
                  const w = img.naturalWidth || 256;
                  const h = img.naturalHeight || 256;
                  if (w > 0 && h > 0) {
                    // Offline Esri RGB satellite imagery must never be decoded as Terrarium elevation
                    capturedEntry.source = img;
                    capturedEntry.width = w;
                    capturedEntry.height = h;
                    capturedEntry.status = 'loaded';
                    capturedEntry.errorTimestampMs = undefined;
                    triggerNotify();
                  } else {
                    capturedEntry.status = 'error';
                    capturedEntry.errorTimestampMs = Date.now();
                  }
                };
                img.onerror = () => {
                  URL.revokeObjectURL(objUrl);
                  if (capturedGeneration !== this.loadGeneration) return;
                  capturedEntry.status = 'error';
                  capturedEntry.errorTimestampMs = Date.now();
                };
                img.src = objUrl;
              } else {
                capturedEntry.status = 'error';
                capturedEntry.errorTimestampMs = Date.now();
              }
            })
            .catch(() => {
              capturedEntry.status = 'error';
              capturedEntry.errorTimestampMs = Date.now();
            });
        }
      } else if (entry) {
        entry.lastUsed = ++this.accessTick;
      }

      if (entry && entry.status === 'loaded' && entry.width > 0) {
        const activeMaxNativeZoom = this.getActiveNativeMaxZoom();
        if (plan.fetchZ < tile.z) {
          const crop = computeOverzoomTilePlan(
            tile.z,
            tile.tx,
            tile.ty,
            activeMaxNativeZoom,
            entry.width,
            entry.height || entry.width
          );
          const sharpened = this.drawOverzoomSharpenedTile(
            ctx,
            entry.source,
            crop,
            tile,
            activeMaxNativeZoom
          );
          if (!sharpened) {
            ctx.drawImage(
              entry.source,
              crop.sx,
              crop.sy,
              crop.sw,
              crop.sh,
              tile.dx,
              tile.dy,
              tile.dw + 0.75,
              tile.dh + 0.75
            );
          }
        } else {
          ctx.drawImage(entry.source, tile.dx, tile.dy, tile.dw + 0.75, tile.dh + 0.75);
        }
        drawnCount++;
      } else if (this.drawParentFallback(ctx, tile, plan.fetchZ - 1, cachePrefix)) {
        drawnCount++;
      }
    }

    ctx.restore();
    return drawnCount + offlineBasemapDrawn;
  }

  private drawOverzoomSharpenedTile(
    ctx: CanvasRenderingContext2D,
    source: HTMLCanvasElement | HTMLImageElement | ImageBitmap,
    crop: OverzoomTilePlan,
    tile: VisibleWorldTile,
    maxNativeZoom: number
  ): boolean {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return false;
    }
    const isDomDrawable =
      (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) ||
      (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) ||
      (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap);
    if (!isDomDrawable) {
      return false;
    }

    try {
      const SCRATCH_SIZE = 256;
      if (!this.overzoomScratchCanvas) {
        this.overzoomScratchCanvas = document.createElement('canvas');
        this.overzoomScratchCanvas.width = SCRATCH_SIZE;
        this.overzoomScratchCanvas.height = SCRATCH_SIZE;
        this.overzoomScratchCtx = this.overzoomScratchCanvas.getContext('2d', {
          willReadFrequently: true,
        });
      }
      const sCtx = this.overzoomScratchCtx;
      if (!this.overzoomScratchCanvas || !sCtx) return false;

      if (!this.overzoomDstImageData) {
        this.overzoomDstImageData = sCtx.createImageData(SCRATCH_SIZE, SCRATCH_SIZE);
      }

      sCtx.clearRect(0, 0, SCRATCH_SIZE, SCRATCH_SIZE);
      sCtx.imageSmoothingEnabled = true;
      sCtx.imageSmoothingQuality = 'high';
      sCtx.drawImage(
        source,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        SCRATCH_SIZE,
        SCRATCH_SIZE
      );

      const srcImgData = sCtx.getImageData(0, 0, SCRATCH_SIZE, SCRATCH_SIZE);
      const strength = Math.max(0.2, Math.min(0.75, (tile.z - maxNativeZoom) * 0.22));
      applyContrastAdaptiveSharpenRgba(
        srcImgData.data,
        this.overzoomDstImageData.data,
        SCRATCH_SIZE,
        SCRATCH_SIZE,
        strength
      );
      sCtx.putImageData(this.overzoomDstImageData, 0, 0);
      ctx.drawImage(
        this.overzoomScratchCanvas,
        0,
        0,
        SCRATCH_SIZE,
        SCRATCH_SIZE,
        tile.dx,
        tile.dy,
        tile.dw + 0.75,
        tile.dh + 0.75
      );
      return true;
    } catch {
      return false;
    }
  }
}
