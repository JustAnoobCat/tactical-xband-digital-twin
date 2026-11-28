/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Bounded Concurrency Offline Satellite Tile Downloader & Cache Manager
 *
 * Implements:
 * 1. Web Mercator Slippy-Tile Bbox Enumeration (Z0-Z16 clamped).
 * 2. Bounded concurrency (4 workers) tile fetching with strict origin allowlist
 *    (https://server.arcgisonline.com and https://s3.amazonaws.com only).
 * 3. Atomic persistence via native Tauri IPC (`save_offline_xyz_tile`) or browser `CacheStorage`
 *    (`xband-offline-sat-tiles-v1`).
 * 4. Cache statistics inspection & safe teardown.
 */

export interface BoundingBox {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

export interface TileCoord {
  readonly z: number;
  readonly x: number;
  readonly y: number;
}

export interface EnumerateTilesResult {
  readonly tiles: readonly TileCoord[];
  readonly truncated: boolean;
}

export interface TileDownloadProgress {
  readonly completed: number;
  readonly total: number;
  readonly failed: number;
  readonly bytesSaved: number;
}

export interface OfflineTileStats {
  readonly tileCount: number;
  readonly totalBytes: number;
}

export const OFFLINE_SAT_CACHE_NAME = 'xband-offline-sat-tiles-v1';
export const ALLOWED_TILE_ORIGINS = [
  'https://server.arcgisonline.com',
  'https://s3.amazonaws.com',
] as const;

export const MAX_BATCH_TILES = 600;
export const MAX_ALLOWED_OFFLINE_TILES = MAX_BATCH_TILES;
export const MAX_OFFLINE_ZOOM = 16;
export const DEFAULT_CONCURRENCY = 4;

const DEG_TO_RAD = Math.PI / 180;
const MAX_LAT = 85.05112878;

export function lonToTileX(lonDeg: number, z: number): number {
  const n = 1 << z;
  const clampedLon = Math.max(-180, Math.min(180, lonDeg));
  const x = Math.floor(((clampedLon + 180) / 360) * n);
  return Math.max(0, Math.min(n - 1, x));
}

export function latToTileY(latDeg: number, z: number): number {
  const n = 1 << z;
  const clampedLat = Math.max(-MAX_LAT, Math.min(MAX_LAT, latDeg));
  const latRad = clampedLat * DEG_TO_RAD;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return Math.max(0, Math.min(n - 1, y));
}

export function tileXToLon(x: number, z: number): number {
  const n = 1 << z;
  return (x / n) * 360 - 180;
}

export function tileYToLat(y: number, z: number): number {
  const n = 1 << z;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  return latRad / DEG_TO_RAD;
}

/**
 * Pure Web Mercator tile bounding box enumerator.
 * Clamps zoom levels to Z0–Z16 and tile batch to `maxTiles` (capped at 600).
 */
export function enumerateTilesForBbox(
  bounds: BoundingBox,
  minZoom: number,
  maxZoom: number,
  maxTiles = 500
): EnumerateTilesResult {
  const cap = Math.min(MAX_BATCH_TILES, Math.max(1, maxTiles));
  const zStart = Math.max(0, Math.min(MAX_OFFLINE_ZOOM, Math.floor(Math.min(minZoom, maxZoom))));
  const zEnd = Math.max(0, Math.min(MAX_OFFLINE_ZOOM, Math.floor(Math.max(minZoom, maxZoom))));

  const tiles: TileCoord[] = [];
  let truncated = false;

  for (let z = zStart; z <= zEnd; z++) {
    const minX = lonToTileX(Math.min(bounds.minLon, bounds.maxLon), z);
    const maxX = lonToTileX(Math.max(bounds.minLon, bounds.maxLon), z);
    const minY = latToTileY(Math.max(bounds.minLat, bounds.maxLat), z);
    const maxY = latToTileY(Math.min(bounds.minLat, bounds.maxLat), z);

    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        if (tiles.length >= cap) {
          truncated = true;
          return { tiles: Object.freeze(tiles), truncated };
        }
        tiles.push({ z, x, y });
      }
    }
  }

  return { tiles: Object.freeze(tiles), truncated };
}

export function isAllowedTileUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ALLOWED_TILE_ORIGINS.some((origin) => parsed.origin === origin);
  } catch {
    return false;
  }
}

export function buildEsriTileUrl(z: number, x: number, y: number): string {
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
}

export interface DownloadOfflineRegionOptions {
  readonly bounds: BoundingBox;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly maxTiles?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TileDownloadProgress) => void;
}

export function isTauriEnvironment(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as any)?.__TAURI_INTERNALS__?.invoke === 'function'
  );
}

/**
 * Downloads satellite tiles for the given bounding box and zoom range.
 * Concurrency is bounded to 4. Persists into Tauri native directory or browser CacheStorage.
 */
export async function downloadOfflineRegionTiles(
  options: DownloadOfflineRegionOptions
): Promise<TileDownloadProgress> {
  const { tiles } = enumerateTilesForBbox(
    options.bounds,
    options.minZoom,
    options.maxZoom,
    options.maxTiles ?? 500
  );

  let completed = 0;
  let failed = 0;
  let bytesSaved = 0;

  const report = () => {
    options.onProgress?.({
      completed,
      total: tiles.length,
      failed,
      bytesSaved,
    });
  };

  report();

  if (tiles.length === 0 || options.signal?.aborted) {
    return { completed, total: tiles.length, failed, bytesSaved };
  }

  const isTauri = isTauriEnvironment();
  const tauriInvoke = isTauri ? (window as any).__TAURI_INTERNALS__.invoke : null;
  const browserCache =
    !isTauri && typeof caches !== 'undefined'
      ? await caches.open(OFFLINE_SAT_CACHE_NAME)
      : null;

  let nextIndex = 0;
  const concurrency = Math.min(DEFAULT_CONCURRENCY, tiles.length);

  async function worker(): Promise<void> {
    while (nextIndex < tiles.length) {
      if (options.signal?.aborted) break;
      const currentIndex = nextIndex++;
      const tile = tiles[currentIndex];
      const url = buildEsriTileUrl(tile.z, tile.x, tile.y);

      if (!isAllowedTileUrl(url)) {
        failed++;
        report();
        continue;
      }

      try {
        const resp = await fetch(url, { signal: options.signal });
        if (!resp.ok) {
          failed++;
          report();
          continue;
        }

        const buffer = await resp.arrayBuffer();
        bytesSaved += buffer.byteLength;

        if (isTauri && tauriInvoke) {
          await tauriInvoke('save_offline_xyz_tile', {
            z: tile.z,
            x: tile.x,
            y: tile.y,
            ext: 'jpg',
            bytes: Array.from(new Uint8Array(buffer)),
          });
        } else if (browserCache) {
          const tileResponse = new Response(buffer, {
            headers: {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'public, max-age=31536000',
            },
          });
          await browserCache.put(url, tileResponse);
        }

        completed++;
      } catch (err: any) {
        if (options.signal?.aborted || err?.name === 'AbortError') {
          break;
        }
        failed++;
      }
      report();
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  return { completed, total: tiles.length, failed, bytesSaved };
}

/**
 * Returns the current count of cached offline XYZ satellite tiles and total bytes.
 */
export async function getOfflineCachedTileStats(): Promise<OfflineTileStats> {
  if (isTauriEnvironment()) {
    try {
      const res: any = await (window as any).__TAURI_INTERNALS__.invoke(
        'get_offline_xyz_cache_stats',
        {}
      );
      if (res && typeof res.tile_count === 'number') {
        return {
          tileCount: res.tile_count,
          totalBytes: Number(res.total_bytes ?? 0),
        };
      }
    } catch {
      // Fallback
    }
  }

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(OFFLINE_SAT_CACHE_NAME);
      const keys = await cache.keys();
      return {
        tileCount: keys.length,
        totalBytes: keys.length * 18000, // Estimated average JPEG tile size ~18 KB
      };
    } catch {
      // Ignore
    }
  }

  return { tileCount: 0, totalBytes: 0 };
}

/**
 * Clears all cached offline XYZ satellite tiles.
 */
export async function clearOfflineCachedTiles(): Promise<number> {
  let cleared = 0;
  if (isTauriEnvironment()) {
    try {
      const res: any = await (window as any).__TAURI_INTERNALS__.invoke(
        'clear_offline_xyz_tiles',
        {}
      );
      if (typeof res === 'number') {
        cleared = res;
      }
    } catch {
      // Ignore
    }
  }

  if (typeof caches !== 'undefined') {
    try {
      const hadCache = await caches.has(OFFLINE_SAT_CACHE_NAME);
      if (hadCache) {
        const cache = await caches.open(OFFLINE_SAT_CACHE_NAME);
        const keys = await cache.keys();
        cleared = Math.max(cleared, keys.length);
        await caches.delete(OFFLINE_SAT_CACHE_NAME);
      }
    } catch {
      // Ignore
    }
  }

  return cleared;
}
