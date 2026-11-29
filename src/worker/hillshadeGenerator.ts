/**
 * Hillshade Relief Generator for the X-Band Aerial Communication Network Digital Twin.
 *
 * Encapsulates:
 * 1. 3D Lambertian shaded relief grid calculation across genuine real DEM coverage
 *    and synthetic full-theater procedural terrain.
 * 2. Internal caching of computed relief grids across mode switches and static DEM references.
 * 3. Continuous elevation sampling (direct-raster satellite DEM access and interpolated queries).
 * 4. Gradient, surface normal, and illumination calculations with NaN-safe boundary handling.
 * 5. Dark-mode tactical military color grading based on absolute altitude.
 */

import {
  REAL_LADAKH_DEM_METADATA,
  TerrainBoundsTelemetry,
  TerrainEngine,
} from '../core/terrain';
import { isWasmPhysicsReady, wasmGenerateHillshadeRgba } from '../core/wasmPhysicsBridge';
import { THEATER_HALF_M } from '../shared/constants';
import type { HillshadeReadyMessage } from '../shared/workerProtocol';

/**
 * Result of a hillshade relief generation or cache retrieval operation.
 */
export interface HillshadeResult {
  readonly grid: number[][];
  readonly gridSize: number;
  readonly boundsKm: number;
  readonly bounds: TerrainBoundsTelemetry;
  readonly terrainMode: 'real' | 'synthetic';
  /** True if the result was retrieved from internal cache without recomputation */
  readonly isCached: boolean;
  /** Ready-to-emit host telemetry message matching the authoritative worker protocol */
  readonly message: HillshadeReadyMessage;
}

/**
 * Cached hillshade entry for internal reuse.
 */
export interface CachedHillshadeEntry {
  readonly grid: number[][];
  readonly size: number;
  readonly demRef?: Float32Array | null;
}

/**
 * Computes dark-mode tactical hypsometric base RGB across the full 0 m – 6,500 m
 * elevation range: bathymetry/coastal blue-teal at 0 m, lowland desert/plains/jungle
 * relief from 5 m to 2,800 m, and alpine steel/granite/snow from 2,800 m to 6,500 m.
 */
export function computeHillshadeHypsometricRgb(z: number): [number, number, number] {
  if (z <= 0.0) {
    // Sea surface / bathymetry: deep coastal blue-teal
    const tOcean = Math.max(0.0, Math.min(1.0, (z + 500.0) / 500.0));
    return [7 + tOcean * 3, 18 + tOcean * 8, 30 + tOcean * 14];
  }
  if (z < 5.0) {
    // Littoral shoreline transition (0 - 5 m)
    const t = z / 5.0;
    return [12 + t * 10, 30 + t * 6, 44 - t * 10];
  }
  if (z < 400.0) {
    // Coastal plains, arid desert dunes, and river basins (5 - 400 m)
    const t = (z - 5.0) / 395.0;
    return [22 + t * 24, 36 + t * 14, 34 + t * 4];
  }
  if (z < 1500.0) {
    // Dissected jungle hills & upland plateaus (400 - 1,500 m)
    const t = (z - 400.0) / 1100.0;
    return [46 - t * 14, 50 - t * 8, 38 + t * 6];
  }
  if (z < 2800.0) {
    // Sub-alpine transition into high-mountain valleys (1,500 - 2,800 m)
    const t = (z - 1500.0) / 1300.0;
    return [32 - t * 18, 42 - t * 23, 44 - t * 16];
  }

  // Alpine Ladakh & Himalayan massifs (2,800 - 6,500 m)
  const tElev = Math.max(0.0, Math.min(1.0, (z - 2800.0) / 3000.0));
  if (tElev < 0.18) {
    const t = tElev / 0.18;
    return [14 + t * 6, 19 + t * 7, 28 + t * 8];
  }
  if (tElev < 0.55) {
    const t = (tElev - 0.18) / 0.37;
    return [20 + t * 18, 26 + t * 22, 36 + t * 28];
  }
  if (tElev < 0.85) {
    const t = (tElev - 0.55) / 0.30;
    return [38 + t * 24, 48 + t * 28, 64 + t * 34];
  }
  const tSnow = Math.max(0.0, Math.min(1.0, (z - 5350.0) / 1150.0));
  return [62 + tSnow * 25, 76 + tSnow * 28, 98 + tSnow * 32];
}

/**
 * Dedicated hillshade generator encapsulating relief computation and caching.
 */
export class HillshadeGenerator {
  private cachedRealHillshade: { grid: number[][]; demRef: Float32Array | null; size: number; cacheKey: string } | null = null;
  private cachedSynthHillshade: { grid: number[][]; size: number; cacheKey: string } | null = null;
  private currentGrid: number[][] = [];

  constructor(private readonly defaultEngine?: TerrainEngine) {}

  /** Authoritative grid from the most recent generation or cache hit */
  public get hillshadeGrid(): number[][] {
    return this.currentGrid;
  }

  /** Read-only snapshot of cached real DEM hillshade entry */
  public get realCache(): Readonly<{ grid: number[][]; demRef: Float32Array | null; size: number; cacheKey: string }> | null {
    return this.cachedRealHillshade;
  }

  /** Read-only snapshot of cached synthetic hillshade entry */
  public get synthCache(): Readonly<{ grid: number[][]; size: number; cacheKey: string }> | null {
    return this.cachedSynthHillshade;
  }

  /**
   * Invalidate real DEM hillshade cache (e.g. when custom DEM elevations are loaded).
   */
  public invalidateRealCache(): void {
    this.cachedRealHillshade = null;
  }

  /**
   * Invalidate synthetic hillshade cache.
   */
  public invalidateSyntheticCache(): void {
    this.cachedSynthHillshade = null;
  }

  /**
   * Invalidate all hillshade caches.
   */
  public invalidateAll(): void {
    this.cachedRealHillshade = null;
    this.cachedSynthHillshade = null;
  }

  /**
   * Generates or retrieves a shaded relief grid across genuine terrain coverage:
   * - In real DEM mode: uses genuine Ladakh DEM coordinates (+/-91.8 km E-W, +/-110.9 km N-S, aspect ratio ~1.2079),
   *   exact metric ground resolution (dx=359.45m, dy=434.17m), and 512x512 matrix.
   * - In synthetic mode: covers full 1,200x1,200 km regional domain (+/-600 km).
   *
   * Static terrain hillshades are cached to avoid recomputation across frames or mode toggles.
   *
   * @param terrainEngine Authoritative TerrainEngine instance (defaults to constructor instance if provided)
   * @param gridSize Dimension of square hillshade output grid (defaults to 512)
   */
  public generate(terrainEngine?: TerrainEngine, gridSize: number = 512): HillshadeResult {
    const engine = terrainEngine ?? this.defaultEngine;
    if (!engine) {
      throw new Error('HillshadeGenerator: TerrainEngine is required to generate hillshade.');
    }

    const size = gridSize;
    const isReal = engine.terrainMode === 'real' && engine.hasRealDem && engine.realDemGrid !== null;
    const bounds = engine.getTerrainBoundsTelemetry();
    const meta = engine.demMetadata ?? REAL_LADAKH_DEM_METADATA;
    const hasCustomElevFn = Boolean((engine as unknown as { customElevationFn?: unknown }).customElevationFn);
    const cacheKey = `${engine.activeBiomeId}|${meta.tileName ?? ''}|${meta.rasterWidth}x${meta.rasterHeight}|${bounds.minX.toFixed(1)},${bounds.maxX.toFixed(1)},${bounds.minY.toFixed(1)},${bounds.maxY.toFixed(1)}|${meta.minElevationM ?? 0}`;

    // Check cache first to avoid recomputing static DEM hillshades (bypass if custom elevation hook active)
    if (!hasCustomElevFn && isReal) {
      if (
        this.cachedRealHillshade &&
        this.cachedRealHillshade.demRef === engine.realDemGrid &&
        this.cachedRealHillshade.size === size &&
        this.cachedRealHillshade.cacheKey === cacheKey
      ) {
        this.currentGrid = this.cachedRealHillshade.grid;
        return {
          grid: this.currentGrid,
          gridSize: size,
          boundsKm: bounds.halfWidthM / 1000.0,
          bounds,
          terrainMode: engine.terrain_mode,
          isCached: true,
          message: {
            type: 'HILLSHADE_READY',
            grid_size: size,
            bounds_km: bounds.halfWidthM / 1000.0,
            bounds,
            data: this.currentGrid,
            terrain_mode: engine.terrain_mode,
          },
        };
      }
    } else if (!hasCustomElevFn) {
      if (
        this.cachedSynthHillshade &&
        this.cachedSynthHillshade.size === size &&
        this.cachedSynthHillshade.cacheKey === cacheKey
      ) {
        this.currentGrid = this.cachedSynthHillshade.grid;
        return {
          grid: this.currentGrid,
          gridSize: size,
          boundsKm: bounds.halfWidthM / 1000.0,
          bounds,
          terrainMode: engine.terrain_mode,
          isCached: true,
          message: {
            type: 'HILLSHADE_READY',
            grid_size: size,
            bounds_km: bounds.halfWidthM / 1000.0,
            bounds,
            data: this.currentGrid,
            terrain_mode: engine.terrain_mode,
          },
        };
      }
    }

    const stepX = isReal ? (bounds.maxX - bounds.minX) / (size - 1) : (THEATER_HALF_M * 2.0) / (size - 1);
    const stepY = isReal ? (bounds.maxY - bounds.minY) / (size - 1) : (THEATER_HALF_M * 2.0) / (size - 1);

    // Optional WASM acceleration path for real DEM grids (exact pure-TS fallback below)
    if (isWasmPhysicsReady() && isReal && !hasCustomElevFn && engine.realDemGrid && size >= 2) {
      const rgba = wasmGenerateHillshadeRgba(
        engine.realDemGrid,
        meta.rasterWidth,
        meta.rasterHeight,
        size,
        bounds.minX,
        bounds.maxX,
        bounds.minY,
        bounds.maxY,
        meta.minElevationM ?? 0.0
      );
      if (rgba && rgba.length >= size * size * 4) {
        const wasmGrid: number[][] = new Array(size);
        for (let r = 0; r < size; r++) {
          const rowPack: number[] = new Array(size);
          const rowBase = r * size * 4;
          for (let c = 0; c < size; c++) {
            const p = rowBase + c * 4;
            rowPack[c] = rgba[p + 3] === 0 ? 0 : (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
          }
          wasmGrid[r] = rowPack;
        }
        this.cachedRealHillshade = {
          grid: wasmGrid,
          demRef: engine.realDemGrid,
          size,
          cacheKey,
        };
        this.currentGrid = wasmGrid;
        return {
          grid: wasmGrid,
          gridSize: size,
          boundsKm: bounds.halfWidthM / 1000.0,
          bounds,
          terrainMode: engine.terrain_mode,
          isCached: false,
          message: {
            type: 'HILLSHADE_READY',
            grid_size: size,
            bounds_km: bounds.halfWidthM / 1000.0,
            bounds,
            data: wasmGrid,
            terrain_mode: engine.terrain_mode,
          },
        };
      }
    }

    // Northwest Sun Illumination: Azimuth 315°, Altitude 45°
    const lx = -0.5;
    const ly = 0.5;
    const lz = 0.7071;

    // 1. Pre-sample continuous elevations across genuine coverage domain
    const elevMatrix: Float32Array[] = [];
    if (isReal && size === meta.rasterWidth && meta.rasterHeight === 512 && engine.realDemGrid && engine.realDemGrid.length === size * size) {
      // Direct access from point-registered satellite DEM raster (zero interpolation overhead)
      const realGrid = engine.realDemGrid;
      for (let r = 0; r < size; r++) {
        const row = new Float32Array(size);
        const offset = r * size;
        for (let c = 0; c < size; c++) {
          row[c] = realGrid[offset + c];
        }
        elevMatrix.push(row);
      }
    } else if (isReal) {
      for (let r = 0; r < size; r++) {
        const y = bounds.maxY - r * stepY;
        const row = new Float32Array(size);
        for (let c = 0; c < size; c++) {
          const x = bounds.minX + c * stepX;
          const val = engine.getElevation(x, y);
          row[c] = Number.isFinite(val) ? val : (meta.minElevationM ?? 0);
        }
        elevMatrix.push(row);
      }
    } else {
      // Synthetic procedural terrain across full 1,200 km regional domain
      for (let r = 0; r < size; r++) {
        const y = THEATER_HALF_M - r * stepY;
        const row = new Float32Array(size);
        for (let c = 0; c < size; c++) {
          const x = -THEATER_HALF_M + c * stepX;
          row[c] = engine.getElevation(x, y);
        }
        elevMatrix.push(row);
      }
    }

    // 2. Calculate gradients, surface normals, and Lambertian lighting
    const grid: number[][] = [];
    for (let r = 0; r < size; r++) {
      const rowPack: number[] = [];
      const rPrev = Math.max(0, r - 1);
      const rNext = Math.min(size - 1, r + 1);

      for (let c = 0; c < size; c++) {
        const cPrev = Math.max(0, c - 1);
        const cNext = Math.min(size - 1, c + 1);

        const z = elevMatrix[r][c];

        // Explicit invalid / out-of-coverage handling: if elevation is NaN or non-finite, emit transparent/invalid pixel (0)
        if (!Number.isFinite(z)) {
          rowPack.push(0);
          continue;
        }

        // Compute x-gradient with NaN-safe finite difference
        let dzdx = 0.0;
        const zCNext = elevMatrix[r][cNext];
        const zCPrev = elevMatrix[r][cPrev];
        if (Number.isFinite(zCNext) && Number.isFinite(zCPrev) && cNext !== cPrev) {
          dzdx = (zCNext - zCPrev) / ((cNext - cPrev) * stepX);
        } else if (Number.isFinite(zCNext) && cNext !== c) {
          dzdx = (zCNext - z) / ((cNext - c) * stepX);
        } else if (Number.isFinite(zCPrev) && c !== cPrev) {
          dzdx = (z - zCPrev) / ((c - cPrev) * stepX);
        }

        // Compute y-gradient with NaN-safe finite difference
        // Note: rPrev is North (+Y) of rNext (South -Y), so (elev[rPrev] - elev[rNext]) / ((rNext - rPrev) * stepY)
        let dzdy = 0.0;
        const zRPrev = elevMatrix[rPrev][c];
        const zRNext = elevMatrix[rNext][c];
        if (Number.isFinite(zRPrev) && Number.isFinite(zRNext) && rNext !== rPrev) {
          dzdy = (zRPrev - zRNext) / ((rNext - rPrev) * stepY);
        } else if (Number.isFinite(zRPrev) && r !== rPrev) {
          dzdy = (zRPrev - z) / ((r - rPrev) * stepY);
        } else if (Number.isFinite(zRNext) && rNext !== r) {
          dzdy = (z - zRNext) / ((rNext - r) * stepY);
        }

        // Surface normal N = (-dzdx * exaggeration, -dzdy * exaggeration, 1.0)
        const ex = 2.4;
        const nx = -dzdx * ex;
        const ny = -dzdy * ex;
        const nz = 1.0;
        const lenN = Math.hypot(nx, ny, nz);

        // Dot product N . L
        const dot = (nx * lx + ny * ly + nz * lz) / lenN;
        const shade = Math.max(0.22, Math.min(1.0, 0.44 + 0.56 * dot));

        // Dark-mode full-range (0 m - 6,500 m) tactical hypsometric color grading
        const [rBase, gBase, bBase] = computeHillshadeHypsometricRgb(z);

        const red = Math.min(255, Math.max(7, Math.floor(rBase * shade)));
        const green = Math.min(255, Math.max(14, Math.floor(gBase * shade)));
        const blue = Math.min(255, Math.max(20, Math.floor(bBase * shade)));

        const packed = (red << 16) | (green << 8) | blue;
        rowPack.push(packed);
      }
      grid.push(rowPack);
    }

    // Cache generated hillshade (skip caching when custom elevation hook is active)
    if (!hasCustomElevFn) {
      if (isReal) {
        this.cachedRealHillshade = {
          grid,
          demRef: engine.realDemGrid,
          size,
          cacheKey,
        };
      } else {
        this.cachedSynthHillshade = {
          grid,
          size,
          cacheKey,
        };
      }
    }

    this.currentGrid = grid;
    return {
      grid,
      gridSize: size,
      boundsKm: bounds.halfWidthM / 1000.0,
      bounds,
      terrainMode: engine.terrain_mode,
      isCached: false,
      message: {
        type: 'HILLSHADE_READY',
        grid_size: size,
        bounds_km: bounds.halfWidthM / 1000.0,
        bounds,
        data: grid,
        terrain_mode: engine.terrain_mode,
      },
    };
  }
}
