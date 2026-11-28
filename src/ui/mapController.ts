/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * MapLibre Subsystem Controller & Screen Projection Seam (M7.2)
 *
 * Implements high-performance screen-space projection from authoritative local Cartesian
 * ENU coordinates to MapLibre container pixels via WGS-84 Plate Carrée geodesy.
 * Powers 60 FPS transparent kinetic canvas animation overlays above MapLibre.
 */

import {
  cartesianToGeodetic,
  GEODESY_ORIGIN_LAT_DEG,
  GEODESY_ORIGIN_LON_DEG,
  METERS_PER_DEG_LAT,
  METERS_PER_DEG_LON,
} from '../core/geodesy';
import { THEATER_BIOMES, type BiomeId } from '../core/biomePhysics';
import { BIOME_DEM_METADATA } from '../core/terrain';
import {
  DEFAULT_WORLD_SATELLITE_ATTRIBUTION,
  DEFAULT_WORLD_SATELLITE_TILE_URL,
  getAirGapOfflineOnly,
  isExternalHttpUrl,
} from './worldTileLayer';
import {
  resolveOfflineWorldBasemapUrl,
  type OfflinePmtilesSourceInfo,
} from '../core/offlineWorldBasemap';

export const DEFAULT_REMOTE_RASTER_MAXZOOM = 15;
export const DEFAULT_MAPLIBRE_MIN_ZOOM = 1.0;
export const DEFAULT_MAPLIBRE_MAX_ZOOM = 22;

function buildOfflineGraticuleFeatureCollection(): Record<string, any> {
  const features: Record<string, any>[] = [];
  for (let lon = -180; lon <= 180; lon += 15) {
    features.push({
      type: 'Feature',
      properties: { major: lon % 30 === 0 ? 1 : 0 },
      geometry: {
        type: 'LineString',
        coordinates: [
          [lon, -80],
          [lon, 0],
          [lon, 80],
        ],
      },
    });
  }
  for (let lat = -75; lat <= 75; lat += 15) {
    features.push({
      type: 'Feature',
      properties: { major: lat % 30 === 0 ? 1 : 0 },
      geometry: {
        type: 'LineString',
        coordinates: [
          [-180, lat],
          [0, lat],
          [180, lat],
        ],
      },
    });
  }
  return {
    type: 'FeatureCollection',
    features,
  };
}

let sharedPmtilesProtocol: any = null;
const registeredMapLibreInstances = new WeakSet<object>();

export async function ensureMapLibrePmtilesProtocol(
  maplibreglObj: { addProtocol?: (scheme: string, handler: any) => void } | null | undefined,
  pmtilesInfo?: OfflinePmtilesSourceInfo | null
): Promise<void> {
  if (!sharedPmtilesProtocol) {
    const { Protocol } = await import('pmtiles');
    sharedPmtilesProtocol = new Protocol();
  }
  if (pmtilesInfo?.archive && typeof sharedPmtilesProtocol.add === 'function') {
    const arch = pmtilesInfo.archive as { source?: { getKey?: () => string } };
    if (arch.source && typeof arch.source.getKey === 'function') {
      sharedPmtilesProtocol.add(arch);
    }
  }
  if (
    maplibreglObj &&
    typeof maplibreglObj.addProtocol === 'function' &&
    !registeredMapLibreInstances.has(maplibreglObj)
  ) {
    maplibreglObj.addProtocol('pmtiles', sharedPmtilesProtocol.tile);
    registeredMapLibreInstances.add(maplibreglObj);
  }
}

export interface MapLibreStyleOptions {
  readonly airGapOfflineOnly?: boolean;
  readonly rasterTiles?: readonly string[];
  readonly attribution?: string;
  readonly maxzoom?: number;
  readonly offlineWorldUrl?: string;
  readonly pmtiles?: OfflinePmtilesSourceInfo | null;
  readonly hasOfflineXyzTiles?: boolean;
}

function buildPmtilesVectorLayers(sourceId: string): Record<string, any>[] {
  return [
    {
      id: 'pmtiles-water',
      type: 'fill',
      source: sourceId,
      'source-layer': 'water',
      paint: { 'fill-color': '#070d17' },
    },
    {
      id: 'pmtiles-earth',
      type: 'fill',
      source: sourceId,
      'source-layer': 'earth',
      paint: { 'fill-color': '#111827' },
    },
    {
      id: 'pmtiles-landuse',
      type: 'fill',
      source: sourceId,
      'source-layer': 'landuse',
      paint: { 'fill-color': '#162032', 'fill-opacity': 0.55 },
    },
    {
      id: 'pmtiles-buildings',
      type: 'fill',
      source: sourceId,
      'source-layer': 'buildings',
      minzoom: 13,
      paint: { 'fill-color': '#1e293b', 'fill-opacity': 0.75 },
    },
    {
      id: 'pmtiles-roads',
      type: 'line',
      source: sourceId,
      'source-layer': 'roads',
      paint: { 'line-color': '#334155', 'line-width': 1.1 },
    },
    {
      id: 'pmtiles-boundaries',
      type: 'line',
      source: sourceId,
      'source-layer': 'boundaries',
      paint: { 'line-color': '#475569', 'line-width': 1.0, 'line-dasharray': [4, 2] },
    },
    {
      id: 'pmtiles-places',
      type: 'symbol',
      source: sourceId,
      'source-layer': 'places',
      layout: {
        'text-field': ['coalesce', ['get', 'name'], ''],
        'text-size': 11,
      },
      paint: {
        'text-color': '#94a3b8',
        'text-halo-color': '#070d17',
        'text-halo-width': 1,
      },
    },
  ];
}

export function buildOfflineSafeMapStyle(options: MapLibreStyleOptions = {}): Record<string, any> {
  const airGap = options.airGapOfflineOnly ?? getAirGapOfflineOnly();
  const rawTiles = options.rasterTiles && options.rasterTiles.length > 0
    ? options.rasterTiles
    : [DEFAULT_WORLD_SATELLITE_TILE_URL];
  const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const tauriOfflineSatUrl = 'xband-tile://localhost/offline_sat/{z}/{x}/{y}.jpg';
  const effectiveRawTiles = [...rawTiles];
  if (airGap && isTauri && Boolean(options.hasOfflineXyzTiles) && !effectiveRawTiles.includes(tauriOfflineSatUrl)) {
    effectiveRawTiles.push(tauriOfflineSatUrl);
  }
  const allowedTiles = airGap
    ? effectiveRawTiles.filter((t) => typeof t === 'string' && t.trim().length > 0 && !isExternalHttpUrl(t))
    : effectiveRawTiles.filter((t) => typeof t === 'string' && t.trim().length > 0);

  const bgLayer = {
    id: 'airgap-bg',
    type: 'background',
    paint: { 'background-color': '#050d1a' },
  };

  const offlineWorldUrl = options.offlineWorldUrl ?? resolveOfflineWorldBasemapUrl();
  const sources: Record<string, any> = {
    'offline-world': {
      type: 'geojson',
      data: offlineWorldUrl,
    },
    'offline-graticule': {
      type: 'geojson',
      data: buildOfflineGraticuleFeatureCollection(),
    },
  };
  const layers: Record<string, any>[] = [
    bgLayer,
    {
      id: 'offline-world-graticule-minor',
      type: 'line',
      source: 'offline-graticule',
      filter: ['==', ['get', 'major'], 0],
      paint: { 'line-color': 'rgba(59, 85, 120, 0.14)', 'line-width': 0.6 },
    },
    {
      id: 'offline-world-graticule-major',
      type: 'line',
      source: 'offline-graticule',
      filter: ['==', ['get', 'major'], 1],
      paint: { 'line-color': 'rgba(59, 85, 120, 0.26)', 'line-width': 0.9 },
    },
    {
      id: 'offline-world-land',
      type: 'fill',
      source: 'offline-world',
      filter: ['==', ['get', 'kind'], 'land'],
      paint: { 'fill-color': '#142033' },
    },
    {
      id: 'offline-world-coastline',
      type: 'line',
      source: 'offline-world',
      filter: ['==', ['get', 'kind'], 'land'],
      paint: { 'line-color': '#3b5578', 'line-width': 1.2 },
    },
    {
      id: 'offline-world-borders',
      type: 'line',
      source: 'offline-world',
      filter: ['==', ['get', 'kind'], 'border'],
      paint: { 'line-color': '#475569', 'line-width': 0.8, 'line-dasharray': [4, 3] },
    },
    {
      id: 'offline-world-cities',
      type: 'circle',
      source: 'offline-world',
      filter: ['==', ['get', 'kind'], 'city'],
      paint: { 'circle-color': '#38bdf8', 'circle-radius': 2.5, 'circle-opacity': 0.85 },
    },
    {
      id: 'offline-world-city-labels',
      type: 'symbol',
      source: 'offline-world',
      filter: ['==', ['get', 'kind'], 'city'],
      layout: {
        'text-field': ['get', 'name'],
        'text-size': 10,
        'text-offset': [0.6, 0],
        'text-anchor': 'left',
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': '#94a3b8',
        'text-halo-color': '#050d1a',
        'text-halo-width': 1,
      },
    },
  ];

  const pmtiles = options.pmtiles ?? null;
  if (pmtiles) {
    if (pmtiles.kind === 'raster') {
      sources['pmtiles-raster'] = {
        type: 'raster',
        url: pmtiles.sourceUrl,
        tileSize: 256,
        maxzoom: pmtiles.maxZoom,
      };
      layers.push({
        id: 'pmtiles-raster-layer',
        type: 'raster',
        source: 'pmtiles-raster',
      });
    } else {
      sources['pmtiles-vector'] = {
        type: 'vector',
        url: pmtiles.sourceUrl,
        maxzoom: pmtiles.maxZoom,
      };
      layers.push(...buildPmtilesVectorLayers('pmtiles-vector'));
    }
    return {
      version: 8,
      sources,
      layers,
    };
  }

  if (allowedTiles.length === 0) {
    return {
      version: 8,
      sources,
      layers,
    };
  }

  const hasRemoteTiles = allowedTiles.some((t) => isExternalHttpUrl(t));
  const requestedMaxZoom = Number.isFinite(Number(options.maxzoom))
    ? Number(options.maxzoom)
    : undefined;
  const resolvedMaxZoom = hasRemoteTiles
    ? Math.min(DEFAULT_REMOTE_RASTER_MAXZOOM, requestedMaxZoom ?? DEFAULT_REMOTE_RASTER_MAXZOOM)
    : (requestedMaxZoom ?? DEFAULT_MAPLIBRE_MAX_ZOOM);

  sources['maplibre-satellite'] = {
    type: 'raster',
    tiles: [...allowedTiles],
    tileSize: 256,
    maxzoom: resolvedMaxZoom,
    attribution: options.attribution || DEFAULT_WORLD_SATELLITE_ATTRIBUTION,
  };
  layers.push({
    id: 'maplibre-satellite-layer',
    type: 'raster',
    source: 'maplibre-satellite',
    paint: {
      'raster-resampling': 'linear',
      'raster-contrast': ['interpolate', ['linear'], ['zoom'], 15, 0.0, 18, 0.16, 22, 0.24],
      'raster-saturation': ['interpolate', ['linear'], ['zoom'], 15, 0.0, 19, 0.08, 22, 0.12],
    },
  });

  return {
    version: 8,
    sources,
    layers,
  };
}

export class MapController {
  private map: any;
  private biomeId: BiomeId = 'alpine_mountain';
  private customOriginLatDeg: number | undefined;
  private customOriginLonDeg: number | undefined;
  private airGapOfflineOnlyOption: boolean | undefined;
  private lastStyleOptions: MapLibreStyleOptions | undefined;

  constructor(mapInstance?: any, biomeId: BiomeId = 'alpine_mountain') {
    this.map = mapInstance ?? null;
    if (biomeId && (biomeId in BIOME_DEM_METADATA || biomeId in THEATER_BIOMES)) {
      this.biomeId = biomeId;
    }
  }

  public setMapInstance(mapInstance: any): void {
    this.map = mapInstance;
  }

  public getMapInstance(): any {
    return this.map;
  }

  public getMinZoom(): number {
    return DEFAULT_MAPLIBRE_MIN_ZOOM;
  }

  public getMaxZoom(): number {
    return DEFAULT_MAPLIBRE_MAX_ZOOM;
  }

  public getZoom(): number | null {
    if (!this.map || typeof this.map.getZoom !== 'function') {
      return null;
    }
    const z = Number(this.map.getZoom());
    return Number.isFinite(z) ? z : null;
  }

  public setBiome(biomeId: BiomeId): void {
    if (biomeId && (biomeId in BIOME_DEM_METADATA || biomeId in THEATER_BIOMES)) {
      this.biomeId = biomeId;
      this.customOriginLatDeg = undefined;
      this.customOriginLonDeg = undefined;
    }
  }

  public getBiome(): BiomeId {
    return this.biomeId;
  }

  public setOrigin(latDeg: number, lonDeg: number): void {
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return;
    this.customOriginLatDeg = latDeg;
    this.customOriginLonDeg = lonDeg;
  }

  public getOrigin(): { latDeg: number; lonDeg: number } {
    if (
      this.customOriginLatDeg !== undefined &&
      this.customOriginLonDeg !== undefined
    ) {
      return { latDeg: this.customOriginLatDeg, lonDeg: this.customOriginLonDeg };
    }
    const meta = BIOME_DEM_METADATA[this.biomeId];
    const def = THEATER_BIOMES[this.biomeId];
    return {
      latDeg: meta?.centerLatDeg ?? def?.centerLatDeg ?? GEODESY_ORIGIN_LAT_DEG,
      lonDeg: meta?.centerLonDeg ?? def?.centerLonDeg ?? GEODESY_ORIGIN_LON_DEG,
    };
  }

  public buildMapLibreStyle(options: MapLibreStyleOptions = {}): Record<string, any> {
    this.lastStyleOptions = options;
    const resolvedOptions: MapLibreStyleOptions =
      options.airGapOfflineOnly === undefined && this.airGapOfflineOnlyOption !== undefined
        ? { ...options, airGapOfflineOnly: this.airGapOfflineOnlyOption }
        : options;
    return buildOfflineSafeMapStyle(resolvedOptions);
  }

  public isAirGapOfflineOnly(): boolean {
    if (this.airGapOfflineOnlyOption !== undefined) {
      return this.airGapOfflineOnlyOption;
    }
    return getAirGapOfflineOnly();
  }

  public setAirGapOfflineOnly(
    enabled: boolean,
    styleOptions?: Omit<MapLibreStyleOptions, 'airGapOfflineOnly'>
  ): Record<string, any> {
    const next = Boolean(enabled);
    this.airGapOfflineOnlyOption = next;
    const mergedOptions: MapLibreStyleOptions = {
      ...(this.lastStyleOptions ?? {}),
      ...(styleOptions ?? {}),
      airGapOfflineOnly: next,
    };
    this.lastStyleOptions = mergedOptions;
    const nextStyle = buildOfflineSafeMapStyle(mergedOptions);

    if (this.map && typeof this.map.setStyle === 'function') {
      const savedCenter = typeof this.map.getCenter === 'function' ? this.map.getCenter() : null;
      const savedZoom = typeof this.map.getZoom === 'function' ? Number(this.map.getZoom()) : null;
      const savedBearing =
        typeof this.map.getBearing === 'function' ? Number(this.map.getBearing()) : null;
      const savedPitch = typeof this.map.getPitch === 'function' ? Number(this.map.getPitch()) : null;

      this.map.setStyle(nextStyle);

      if (
        savedCenter &&
        Number.isFinite(savedCenter.lng) &&
        Number.isFinite(savedCenter.lat) &&
        savedZoom !== null &&
        Number.isFinite(savedZoom) &&
        typeof this.map.jumpTo === 'function'
      ) {
        const clampedZoom = Math.max(
          this.getMinZoom(),
          Math.min(this.getMaxZoom(), savedZoom)
        );
        const cam: Record<string, unknown> = {
          center: [savedCenter.lng, savedCenter.lat],
          zoom: clampedZoom,
        };
        if (savedBearing !== null && Number.isFinite(savedBearing)) cam.bearing = savedBearing;
        if (savedPitch !== null && Number.isFinite(savedPitch)) cam.pitch = savedPitch;
        this.map.jumpTo(cam);
      }
    }

    return nextStyle;
  }

  /**
   * Projects local ENU Cartesian coordinates (xM, yM in metres) to WGS-84 geodetic
   * coordinates using the active biome center (BIOME_DEM_METADATA / THEATER_BIOMES).
   */
  public projectEnuToGeodetic(xM: number, yM: number): { latDeg: number; lonDeg: number } {
    const hasCustom =
      this.customOriginLatDeg !== undefined && this.customOriginLonDeg !== undefined;
    if (!hasCustom && this.biomeId === 'alpine_mountain') {
      const geo = cartesianToGeodetic(xM, yM);
      return { latDeg: geo.latDeg, lonDeg: geo.lonDeg };
    }

    if (hasCustom) {
      const centerLat = this.customOriginLatDeg as number;
      const centerLon = this.customOriginLonDeg as number;
      const mPerDegLat = METERS_PER_DEG_LAT;
      const mPerDegLon = Math.max(
        1000.0,
        111320.0 * Math.cos((centerLat * Math.PI) / 180.0)
      );
      return {
        latDeg: centerLat + yM / mPerDegLat,
        lonDeg: centerLon + xM / mPerDegLon,
      };
    }

    const meta = BIOME_DEM_METADATA[this.biomeId];
    const def = THEATER_BIOMES[this.biomeId];
    const centerLat = meta?.centerLatDeg ?? def?.centerLatDeg ?? GEODESY_ORIGIN_LAT_DEG;
    const centerLon = meta?.centerLonDeg ?? def?.centerLonDeg ?? GEODESY_ORIGIN_LON_DEG;

    const hasBounds =
      meta !== undefined &&
      Number.isFinite(meta.minLatDeg) &&
      Number.isFinite(meta.maxLatDeg) &&
      Number.isFinite(meta.minLonDeg) &&
      Number.isFinite(meta.maxLonDeg);
    const mPerDegLat = hasBounds
      ? meta.halfHeightM / Math.max(1e-9, (meta.maxLatDeg - meta.minLatDeg) * 0.5)
      : METERS_PER_DEG_LAT;
    const mPerDegLon = hasBounds
      ? meta.halfWidthM / Math.max(1e-9, (meta.maxLonDeg - meta.minLonDeg) * 0.5)
      : (METERS_PER_DEG_LON / Math.cos((GEODESY_ORIGIN_LAT_DEG * Math.PI) / 180.0)) *
        Math.cos((centerLat * Math.PI) / 180.0);

    return {
      latDeg: centerLat + yM / mPerDegLat,
      lonDeg: centerLon + xM / mPerDegLon,
    };
  }

  /**
   * Projects local ENU Cartesian coordinates (xM, yM in metres) to screen container point { x, y }
   * via biome-aware WGS-84 geodetic conversion and MapLibre map.project([lon, lat]).
   * Returns null if MapLibre instance is unavailable or point projection fails.
   */
  public projectEnuToContainerPoint(xM: number, yM: number): { x: number; y: number } | null {
    if (!this.map || typeof this.map.project !== 'function') {
      return null;
    }
    try {
      const geo = this.projectEnuToGeodetic(xM, yM);
      const pt = this.map.project([geo.lonDeg, geo.latDeg]);
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        return null;
      }
      return { x: pt.x, y: pt.y };
    } catch {
      return null;
    }
  }
}
