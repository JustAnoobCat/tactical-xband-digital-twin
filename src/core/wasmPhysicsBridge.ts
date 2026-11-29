/**
 * Typed TypeScript bridge to the compiled `xband-physics` WebAssembly module.
 *
 * POLISH-B (v5.5.0):
 * - Automatic DEM linear-memory pinning (`ensureWasmDemPinned`, `unpinWasmDem`, `isWasmDemPinned`)
 *   eliminates per-call 1 MB Float32Array JS->WASM copies across batch rays, viewshed slices,
 *   hillshade generation, and A* walkable terrain pathfinding.
 * - Runtime feature-detection seamlessly uses the compiled `*_pinned` WASM exports when available
 *   and transparently falls back to existing stateless WASM exports when running against pre-v5.5
 *   compiled binaries.
 *
 * Invariants:
 * - Zero `eval` / `new Function` (compatible with strict `'self' 'wasm-unsafe-eval' blob:` CSP).
 * - Safe in Web Workers, browser main thread, and Node (`tsx` / `vite-node`).
 * - Graceful `null` returns when WASM has not been initialized so callers fall back
 *   seamlessly to the authoritative pure-TypeScript engine in `src/core/`.
 */

import * as wasmExports from '../wasm/xband_physics/xband_physics.js';
import initWasm, {
  initSync,
  wasm_compute_polar_viewshed,
  wasm_compute_polar_viewshed_slice,
  wasm_evaluate_batch_rays,
  wasm_generate_hillshade_rgba,
  wasm_knife_edge_loss_db,
  type InitInput,
  type SyncInitInput,
} from '../wasm/xband_physics/xband_physics.js';

interface OptionalPinnedWasmExports {
  readonly wasm_pin_dem?: (
    dem: Float32Array,
    cols: number,
    rows: number,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number
  ) => number;
  readonly wasm_unpin_dem?: () => void;
  readonly wasm_is_dem_pinned?: () => boolean;
  readonly wasm_evaluate_batch_rays_pinned?: (
    rayEndpoints: Float64Array,
    params: Float64Array,
    outResults: Float64Array
  ) => number;
  readonly wasm_compute_polar_viewshed_slice_pinned?: (
    params: Float64Array,
    sectorJammers: Float64Array,
    startBearing: number,
    bearingCount: number,
    outSinrDb: Float32Array,
    outHorizonElevDeg: Float32Array
  ) => number;
  readonly wasm_generate_hillshade_rgba_pinned?: (
    outSize: number,
    sunAzimuthDeg: number,
    sunAltitudeDeg: number,
    zFactor: number,
    outRgba: Uint8Array
  ) => number;
  readonly wasm_find_walkable_path_astar_pinned?: (
    startX: number,
    startY: number,
    goalX: number,
    goalY: number,
    maxSlopeDeg: number,
    isVehicle: boolean,
    obstaclesFlat: Float64Array,
    outWaypointsXyz: Float64Array,
    outMeta: Float64Array
  ) => number;
}

const pinnedApi = wasmExports as unknown as OptionalPinnedWasmExports;

let wasmReady = false;
let initInFlight: Promise<boolean> | null = null;

// Stateful Pinned DEM tracking (eliminates repeated 1 MB DEM uploads when reference & bounds match)
let lastPinnedDemRef: Float32Array | null = null;
let lastPinnedCols = 0;
let lastPinnedRows = 0;
let lastPinnedMinX = Number.NaN;
let lastPinnedMaxX = Number.NaN;
let lastPinnedMinY = Number.NaN;
let lastPinnedMaxY = Number.NaN;
let lastPinnedRevision = 0;
let pinUploadCount = 0;

// Reusable scratch typed arrays for zero-allocation pinned calls
const SHARED_RAY_PARAMS = new Float64Array(4);
const SHARED_VIEWSHED_PARAMS = new Float64Array(31);
const SHARED_PINNED_VIEWSHED_PARAMS = new Float64Array(33);
const SHARED_SECTOR_JAMMERS = new Float64Array(4);
const SHARED_ASTAR_META = new Float64Array(4);
const SHARED_ASTAR_WAYPOINTS = new Float64Array(512 * 3);

export function isWasmPhysicsReady(): boolean {
  return wasmReady;
}

/**
 * Returns total number of DEM pin uploads performed since initialization or last reset.
 * Primarily used by automated verification tests to assert zero redundant DEM copies.
 */
export function getWasmPinUploadCount(): number {
  return pinUploadCount;
}

/**
 * Resets pinned DEM tracking counters (intended for isolated unit test verification).
 */
export function resetWasmPinTrackingForTesting(): void {
  unpinWasmDem();
  pinUploadCount = 0;
  lastPinnedRevision = 0;
}

/**
 * Returns `true` when a DEM is currently pinned in the WASM bridge / linear memory.
 */
export function isWasmDemPinned(): boolean {
  if (!wasmReady) return false;
  if (typeof pinnedApi.wasm_is_dem_pinned === 'function') {
    return pinnedApi.wasm_is_dem_pinned();
  }
  return lastPinnedDemRef !== null;
}

/**
 * Ensures the given DEM raster is pinned in WASM linear memory, uploading ONLY when the
 * `Float32Array` reference, grid dimensions, or geographic bounds change.
 */
export function ensureWasmDemPinned(
  dem: Float32Array,
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number
): number {
  if (!wasmReady) return 0;

  const isSame =
    lastPinnedDemRef === dem &&
    lastPinnedCols === cols &&
    lastPinnedRows === rows &&
    lastPinnedMinX === minX &&
    lastPinnedMaxX === maxX &&
    lastPinnedMinY === minY &&
    lastPinnedMaxY === maxY &&
    (typeof pinnedApi.wasm_is_dem_pinned !== 'function' || pinnedApi.wasm_is_dem_pinned());

  if (isSame && lastPinnedRevision > 0) {
    return lastPinnedRevision;
  }

  let rev = lastPinnedRevision + 1;
  if (typeof pinnedApi.wasm_pin_dem === 'function') {
    rev = pinnedApi.wasm_pin_dem(dem, cols, rows, minX, maxX, minY, maxY);
    if (rev === 0) return 0;
  }

  lastPinnedDemRef = dem;
  lastPinnedCols = cols;
  lastPinnedRows = rows;
  lastPinnedMinX = minX;
  lastPinnedMaxX = maxX;
  lastPinnedMinY = minY;
  lastPinnedMaxY = maxY;
  lastPinnedRevision = rev;
  pinUploadCount++;
  return rev;
}

/**
 * Releases any pinned DEM from WASM linear memory (invoked on `UNLOAD_CUSTOM_TERRAIN`).
 */
export function unpinWasmDem(): void {
  if (wasmReady && typeof pinnedApi.wasm_unpin_dem === 'function') {
    try {
      pinnedApi.wasm_unpin_dem();
    } catch {
      // Ignore unpin errors on teardown
    }
  }
  lastPinnedDemRef = null;
  lastPinnedCols = 0;
  lastPinnedRows = 0;
  lastPinnedMinX = Number.NaN;
  lastPinnedMaxX = Number.NaN;
  lastPinnedMinY = Number.NaN;
  lastPinnedMaxY = Number.NaN;
}

/**
 * Asynchronously initializes the `xband-physics` WASM module.
 * Never throws; returns `false` if WASM cannot be loaded so pure-TS fallback remains active.
 */
export async function initWasmPhysics(wasmBytesOrUrl?: InitInput): Promise<boolean> {
  if (wasmReady) return true;
  if (initInFlight && wasmBytesOrUrl === undefined) {
    return initInFlight;
  }

  const run = async (): Promise<boolean> => {
    try {
      if (wasmBytesOrUrl !== undefined) {
        await initWasm({ module_or_path: wasmBytesOrUrl });
      } else {
        await initWasm();
      }
      wasmReady = true;
      return true;
    } catch {
      wasmReady = false;
      return false;
    } finally {
      if (wasmBytesOrUrl === undefined) {
        initInFlight = null;
      }
    }
  };

  if (wasmBytesOrUrl === undefined) {
    initInFlight = run();
    return initInFlight;
  }
  return run();
}

/**
 * Synchronously initializes the `xband-physics` WASM module from raw bytes or a compiled
 * `WebAssembly.Module` (ideal for Node / `tsx` / `vite-node` parity tests).
 */
export function initWasmPhysicsSync(wasmBytes: SyncInitInput): boolean {
  if (wasmReady) return true;
  try {
    initSync({ module: wasmBytes });
    wasmReady = true;
    return true;
  } catch {
    wasmReady = false;
    return false;
  }
}

export function wasmKnifeEdgeLossDb(v: number): number | null {
  if (!wasmReady) return null;
  return wasm_knife_edge_loss_db(v);
}

export function wasmEvaluateBatchRays(
  dem: Float32Array,
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  rays: Float64Array,
  wavelengthM: number,
  rEffM: number,
  stepIntervalM: number,
  pertStdM: number = 0.0
): Float64Array | null {
  if (!wasmReady) return null;

  ensureWasmDemPinned(dem, cols, rows, minX, maxX, minY, maxY);

  if (typeof pinnedApi.wasm_evaluate_batch_rays_pinned === 'function') {
    const rayCount = Math.floor(rays.length / 6);
    const out = new Float64Array(rayCount * 4);
    SHARED_RAY_PARAMS[0] = wavelengthM;
    SHARED_RAY_PARAMS[1] = rEffM;
    SHARED_RAY_PARAMS[2] = stepIntervalM;
    SHARED_RAY_PARAMS[3] = pertStdM;
    const count = pinnedApi.wasm_evaluate_batch_rays_pinned(rays, SHARED_RAY_PARAMS, out);
    if (count === rayCount) {
      return out;
    }
  }

  return wasm_evaluate_batch_rays(
    dem,
    cols,
    rows,
    minX,
    maxX,
    minY,
    maxY,
    rays,
    wavelengthM,
    rEffM,
    stepIntervalM,
    pertStdM
  );
}

export function wasmGenerateHillshadeRgba(
  dem: Float32Array,
  demCols: number,
  demRows: number,
  outSize: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  fallbackMinElevM: number = 0.0,
  sunAzimuthDeg: number = 315.0,
  sunAltitudeDeg: number = 45.0,
  zFactor: number = 2.4
): Uint8Array | null {
  if (!wasmReady) return null;

  ensureWasmDemPinned(dem, demCols, demRows, minX, maxX, minY, maxY);

  if (
    typeof pinnedApi.wasm_generate_hillshade_rgba_pinned === 'function' &&
    fallbackMinElevM === 0.0
  ) {
    const out = new Uint8Array(outSize * outSize * 4);
    const bytes = pinnedApi.wasm_generate_hillshade_rgba_pinned(
      outSize,
      sunAzimuthDeg,
      sunAltitudeDeg,
      zFactor,
      out
    );
    if (bytes === out.length) {
      return out;
    }
  }

  return wasm_generate_hillshade_rgba(
    dem,
    demCols,
    demRows,
    outSize,
    minX,
    maxX,
    minY,
    maxY,
    fallbackMinElevM
  );
}

export interface WasmPolarViewshedParams {
  readonly numBearings: number;
  readonly numRanges: number;
  readonly rMinM: number;
  readonly rStepM: number;
  readonly acnPos: readonly [number, number, number];
  readonly headingDeg: number;
  readonly pitchDeg: number;
  readonly bankDeg: number;
  readonly carrierFreqHz: number;
  readonly speedOfLight: number;
  readonly channelBandwidthHz: number;
  readonly acnAntennaGainDbi: number;
  readonly acnNoiseFigureDb: number;
  readonly soldierTxPowerDbm: number;
  readonly soldierAntennaGainDbi: number;
  readonly cableLossDb: number;
  readonly implementationMarginDb: number;
  readonly boltzmannConstant: number;
  readonly hpbwAzDeg: number;
  readonly hpbwElDeg: number;
  readonly downtiltDeg: number;
  readonly rEffM: number;
  readonly atmosphericTempK: number;
  readonly rainRateMmH: number;
  readonly rainCellLengthKm: number;
  readonly freezingIsothermM: number;
  readonly jammerEnabled: boolean;
  readonly jammerBySector?: readonly [number, number, number, number];
}

function packViewshedParams(p: WasmPolarViewshedParams): Float64Array {
  const arr = SHARED_VIEWSHED_PARAMS;
  arr[0] = p.rMinM;
  arr[1] = p.rStepM;
  arr[2] = p.acnPos[0];
  arr[3] = p.acnPos[1];
  arr[4] = p.acnPos[2];
  arr[5] = p.headingDeg;
  arr[6] = p.pitchDeg;
  arr[7] = p.bankDeg;
  arr[8] = p.carrierFreqHz;
  arr[9] = p.speedOfLight;
  arr[10] = p.channelBandwidthHz;
  arr[11] = p.acnAntennaGainDbi;
  arr[12] = p.acnNoiseFigureDb;
  arr[13] = p.soldierTxPowerDbm;
  arr[14] = p.soldierAntennaGainDbi;
  arr[15] = p.cableLossDb;
  arr[16] = p.implementationMarginDb;
  arr[17] = p.boltzmannConstant;
  arr[18] = p.hpbwAzDeg;
  arr[19] = p.hpbwElDeg;
  arr[20] = p.downtiltDeg;
  arr[21] = p.rEffM;
  arr[22] = p.atmosphericTempK;
  arr[23] = p.rainRateMmH;
  arr[24] = p.rainCellLengthKm;
  arr[25] = p.freezingIsothermM;
  arr[26] = p.jammerEnabled ? 1.0 : 0.0;
  const jb = p.jammerBySector;
  arr[27] = jb ? jb[0] : -150.0;
  arr[28] = jb ? jb[1] : -150.0;
  arr[29] = jb ? jb[2] : -150.0;
  arr[30] = jb ? jb[3] : -150.0;
  return arr;
}

export function wasmComputePolarViewshed(
  dem: Float32Array,
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  p: WasmPolarViewshedParams
): Float32Array | null {
  if (!wasmReady) return null;
  ensureWasmDemPinned(dem, cols, rows, minX, maxX, minY, maxY);

  if (typeof pinnedApi.wasm_compute_polar_viewshed_slice_pinned === 'function') {
    const nb = Math.max(0, Math.trunc(p.numBearings));
    const nr = Math.max(0, Math.trunc(p.numRanges));
    if (nb > 0 && nr > 0) {
      const base = packViewshedParams(p);
      SHARED_PINNED_VIEWSHED_PARAMS[0] = nb;
      SHARED_PINNED_VIEWSHED_PARAMS[1] = nr;
      SHARED_PINNED_VIEWSHED_PARAMS.set(base, 2);
      SHARED_SECTOR_JAMMERS[0] = base[27];
      SHARED_SECTOR_JAMMERS[1] = base[28];
      SHARED_SECTOR_JAMMERS[2] = base[29];
      SHARED_SECTOR_JAMMERS[3] = base[30];
      const gridLen = nb * nr;
      const outSinr = new Float32Array(gridLen);
      const outHorizon = new Float32Array(nb);
      const written = pinnedApi.wasm_compute_polar_viewshed_slice_pinned(
        SHARED_PINNED_VIEWSHED_PARAMS,
        SHARED_SECTOR_JAMMERS,
        0,
        nb,
        outSinr,
        outHorizon
      );
      if (written === nb) {
        const combined = new Float32Array(gridLen + nb);
        combined.set(outSinr, 0);
        combined.set(outHorizon, gridLen);
        return combined;
      }
    }
  }

  const arr = packViewshedParams(p);
  return wasm_compute_polar_viewshed(
    dem,
    cols,
    rows,
    minX,
    maxX,
    minY,
    maxY,
    p.numBearings,
    p.numRanges,
    arr
  );
}

export function wasmComputePolarViewshedSlice(
  dem: Float32Array,
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  startBearing: number,
  bearingCount: number,
  p: WasmPolarViewshedParams
): Float32Array | null {
  if (!wasmReady) return null;
  const nb = Math.max(0, Math.trunc(p.numBearings));
  const count = Math.max(0, Math.trunc(bearingCount));
  if (nb === 0 || count === 0) return new Float32Array(0);
  const normStart = ((Math.trunc(startBearing) % nb) + nb) % nb;

  ensureWasmDemPinned(dem, cols, rows, minX, maxX, minY, maxY);

  if (typeof pinnedApi.wasm_compute_polar_viewshed_slice_pinned === 'function') {
    const nr = Math.max(0, Math.trunc(p.numRanges));
    const base = packViewshedParams(p);
    SHARED_PINNED_VIEWSHED_PARAMS[0] = nb;
    SHARED_PINNED_VIEWSHED_PARAMS[1] = nr;
    SHARED_PINNED_VIEWSHED_PARAMS.set(base, 2);
    SHARED_SECTOR_JAMMERS[0] = base[27];
    SHARED_SECTOR_JAMMERS[1] = base[28];
    SHARED_SECTOR_JAMMERS[2] = base[29];
    SHARED_SECTOR_JAMMERS[3] = base[30];
    const sliceLen = count * nr;
    const outSinr = new Float32Array(sliceLen);
    const outHorizon = new Float32Array(count);
    const written = pinnedApi.wasm_compute_polar_viewshed_slice_pinned(
      SHARED_PINNED_VIEWSHED_PARAMS,
      SHARED_SECTOR_JAMMERS,
      normStart,
      count,
      outSinr,
      outHorizon
    );
    if (written === count) {
      const combined = new Float32Array(sliceLen + count);
      combined.set(outSinr, 0);
      combined.set(outHorizon, sliceLen);
      return combined;
    }
  }

  const arr = packViewshedParams(p);
  return wasm_compute_polar_viewshed_slice(
    dem,
    cols,
    rows,
    minX,
    maxX,
    minY,
    maxY,
    nb,
    p.numRanges,
    normStart,
    count,
    arr
  );
}

export interface WasmAStarPathResult {
  readonly waypoints: readonly (readonly [number, number, number])[];
  readonly totalEtaS: number;
  readonly totalDistM: number;
  readonly pathFound: boolean;
  readonly expansions: number;
}

/**
 * Runs 8-connected Tobler A* walkable terrain pathfinding in Rust/WASM using the pinned DEM.
 * Returns `null` if WASM is not initialized or the pinned A* export is unavailable (triggering
 * transparent pure-TypeScript fallback in `tacticalAiPathfinder.ts`).
 */
export function wasmFindWalkablePathAStar(
  dem: Float32Array,
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number,
  maxSlopeDeg: number,
  isVehicle: boolean,
  obstaclesFlat: Float64Array
): WasmAStarPathResult | null {
  if (!wasmReady || typeof pinnedApi.wasm_find_walkable_path_astar_pinned !== 'function') {
    return null;
  }

  const rev = ensureWasmDemPinned(dem, cols, rows, minX, maxX, minY, maxY);
  if (rev === 0) return null;

  const wpCount = pinnedApi.wasm_find_walkable_path_astar_pinned(
    startX,
    startY,
    goalX,
    goalY,
    maxSlopeDeg,
    isVehicle,
    obstaclesFlat,
    SHARED_ASTAR_WAYPOINTS,
    SHARED_ASTAR_META
  );

  const pathFound = SHARED_ASTAR_META[0] >= 0.5 && wpCount >= 2;
  const waypoints: [number, number, number][] = [];
  if (pathFound) {
    for (let i = 0; i < wpCount; i++) {
      const b = i * 3;
      waypoints.push([
        SHARED_ASTAR_WAYPOINTS[b],
        SHARED_ASTAR_WAYPOINTS[b + 1],
        SHARED_ASTAR_WAYPOINTS[b + 2],
      ]);
    }
  }

  return {
    waypoints,
    totalEtaS: SHARED_ASTAR_META[1],
    totalDistM: SHARED_ASTAR_META[2],
    pathFound,
    expansions: Math.trunc(SHARED_ASTAR_META[3]),
  };
}
