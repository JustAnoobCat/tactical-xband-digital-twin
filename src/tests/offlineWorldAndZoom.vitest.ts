import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAPLIBRE_MAX_ZOOM,
  DEFAULT_MAPLIBRE_MIN_ZOOM,
  DEFAULT_REMOTE_RASTER_MAXZOOM,
  buildOfflineSafeMapStyle,
} from '../ui/mapController';
import { computeRadarCursorReadout, renderCursorHudHtml } from '../ui/radarCursorReadout';
import {
  MAX_WORLD_TILE_ZOOM,
  computeOverzoomTilePlan,
  WorldTileLayer,
} from '../ui/worldTileLayer';
import { formatZoomBadgeLabel } from '../ui/cartographyRenderer';
import {
  drawOfflineWorldBasemapOnCanvas,
  parseOfflineWorldGeoJson,
  setCachedOfflineWorldBasemapForTest,
} from '../core/offlineWorldBasemap';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

describe('OFFLINE-WORLD-01: Always-Offline World Basemap, PMTiles & Z22 Digital Zoom', () => {
  it('bundles valid <600 KB world_basemap_offline.geojson spanning all hemispheres with Leh/Kargil and zero external URLs', () => {
    const geoPath = path.join(ROOT_DIR, 'public', 'terrain', 'world_basemap_offline.geojson');
    expect(fs.existsSync(geoPath)).toBe(true);

    const stat = fs.statSync(geoPath);
    expect(stat.size).toBeGreaterThan(1024);
    expect(stat.size).toBeLessThan(600 * 1024);

    const rawText = fs.readFileSync(geoPath, 'utf8');
    expect(/https?:\/\//i.test(rawText)).toBe(false);

    const parsed = JSON.parse(rawText) as {
      type: string;
      features: Array<{
        type: string;
        properties?: { kind?: string; name?: string };
        geometry?: { type: string; coordinates: unknown };
      }>;
    };

    expect(parsed.type).toBe('FeatureCollection');
    expect(Array.isArray(parsed.features)).toBe(true);
    expect(parsed.features.length).toBeGreaterThan(20);

    const kinds = new Set(parsed.features.map((f) => f.properties?.kind));
    expect(kinds.has('land')).toBe(true);
    expect(kinds.has('border')).toBe(true);
    expect(kinds.has('city')).toBe(true);

    const cities = parsed.features.filter((f) => f.properties?.kind === 'city');
    const cityNames = new Set(cities.map((c) => c.properties?.name));
    expect(cityNames.has('Leh')).toBe(true);
    expect(cityNames.has('Kargil')).toBe(true);

    let hasNorth = false;
    let hasSouth = false;
    let hasWest = false;
    let hasEast = false;
    for (const c of cities) {
      const coords = c.geometry?.coordinates as [number, number];
      if (coords[1] > 0) hasNorth = true;
      if (coords[1] < 0) hasSouth = true;
      if (coords[0] < 0) hasWest = true;
      if (coords[0] > 0) hasEast = true;
    }
    expect(hasNorth && hasSouth && hasWest && hasEast).toBe(true);
  });

  it('computes Z22 overzoom tile plans cleanly from Z15 native tiles and sets MapLibre minZoom=1.0, maxZoom=22', () => {
    expect(DEFAULT_MAPLIBRE_MIN_ZOOM).toBe(1.0);
    expect(DEFAULT_MAPLIBRE_MAX_ZOOM).toBe(22);
    expect(DEFAULT_REMOTE_RASTER_MAXZOOM).toBe(15);
    expect(MAX_WORLD_TILE_ZOOM).toBe(22);

    const plan = computeOverzoomTilePlan(22, 2_989_100, 1_668_900, 15, 256, 256);
    expect(plan.targetZ).toBe(22);
    expect(plan.fetchZ).toBe(15);
    expect(plan.sx).toBeGreaterThanOrEqual(0);
    expect(plan.sx).toBeLessThan(256);
    expect(plan.sy).toBeGreaterThanOrEqual(0);
    expect(plan.sy).toBeLessThan(256);
    expect(plan.sw).toBeGreaterThan(0);
    expect(plan.sh).toBeGreaterThan(0);

    // Clamps extreme overzoom sw/sh to >= 1px
    const extremePlan = computeOverzoomTilePlan(22, 123456, 654321, 10, 256, 256);
    expect(extremePlan.sw).toBeGreaterThanOrEqual(1);
    expect(extremePlan.sh).toBeGreaterThanOrEqual(1);
  });

  it('formats digital zoom badge with · DIG when zoom exceeds nativeMaxZoom', () => {
    expect(formatZoomBadgeLabel(14.5, 15)).toBe('ZOOM Z14.5');
    expect(formatZoomBadgeLabel(15.0, 15)).toBe('ZOOM Z15.0');
    expect(formatZoomBadgeLabel(19.4, 15)).toBe('ZOOM Z19.4 · DIG');
    expect(formatZoomBadgeLabel(22.0, 15)).toBe('ZOOM Z22.0 · DIG');
  });

  it('builds offline-safe MapLibre styles with high-contrast Natural Earth substrate, graticule & PMTiles raster/vector sources', () => {
    const offlineStyle = buildOfflineSafeMapStyle({ airGapOfflineOnly: true });
    expect(offlineStyle.sources['offline-world']).toBeDefined();
    expect(offlineStyle.sources['offline-graticule']).toBeDefined();
    expect(offlineStyle.sources['maplibre-satellite']).toBeUndefined();
    const layers = offlineStyle.layers as Array<Record<string, any>>;
    expect(layers.find((l) => l.id === 'airgap-bg')?.paint?.['background-color']).toBe('#050d1a');
    expect(layers.find((l) => l.id === 'offline-world-land')?.paint?.['fill-color']).toBe('#142033');
    expect(layers.find((l) => l.id === 'offline-world-coastline')?.paint?.['line-color']).toBe('#3b5578');
    expect(layers.find((l) => l.id === 'offline-world-borders')?.paint?.['line-color']).toBe('#475569');

    const outOfDem = computeRadarCursorReadout({
      xM: 400_000,
      yM: 400_000,
      isInsideRadar: true,
      terrainMode: 'real',
      getElevation: () => Number.NaN,
      isWithinCoverage: () => false,
    });
    expect(outOfDem.hudLabel).toContain('Out of DEM');
    expect(renderCursorHudHtml(outOfDem)).toContain('Out of DEM');

    const pmtilesRasterStyle = buildOfflineSafeMapStyle({
      airGapOfflineOnly: true,
      pmtiles: {
        label: 'ladakh_sat.pmtiles',
        sourceUrl: 'pmtiles://ladakh_sat.pmtiles',
        kind: 'raster',
        minZoom: 0,
        maxZoom: 16,
        tileType: 2,
        archive: {
          getHeader: async () => ({ minZoom: 0, maxZoom: 16, tileType: 2 }),
          getZxy: async () => undefined,
        },
      },
    });
    expect(pmtilesRasterStyle.sources['pmtiles-raster']).toBeDefined();
    expect(pmtilesRasterStyle.sources['pmtiles-raster'].maxzoom).toBe(16);

    const pmtilesVectorStyle = buildOfflineSafeMapStyle({
      airGapOfflineOnly: true,
      pmtiles: {
        label: 'world.pmtiles',
        sourceUrl: 'pmtiles://world.pmtiles',
        kind: 'vector',
        minZoom: 0,
        maxZoom: 14,
        tileType: 1,
        archive: {
          getHeader: async () => ({ minZoom: 0, maxZoom: 14, tileType: 1 }),
          getZxy: async () => undefined,
        },
      },
    });
    expect(pmtilesVectorStyle.sources['pmtiles-vector']).toBeDefined();
    expect(pmtilesVectorStyle.sources['pmtiles-vector'].maxzoom).toBe(14);
  });

  it('draws offline world basemap on 2D Radar canvas when offline and no raster tiles are available', () => {
    const geoPath = path.join(ROOT_DIR, 'public', 'terrain', 'world_basemap_offline.geojson');
    const raw = JSON.parse(fs.readFileSync(geoPath, 'utf8'));
    const parsed = parseOfflineWorldGeoJson(raw);
    setCachedOfflineWorldBasemapForTest(parsed);

    let fills = 0;
    let strokes = 0;
    const mockCtx = {
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      closePath: () => {},
      arc: () => {},
      fillRect: () => {},
      fillText: () => {},
      setLineDash: () => {},
      fill: () => { fills++; },
      stroke: () => { strokes++; },
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;

    const drawn = drawOfflineWorldBasemapOnCanvas(
      mockCtx,
      { width: 800, height: 600, rangeM: 3_000_000, panOffsetX_m: 0, panOffsetY_m: 0 },
      { latDeg: 34.5, lonDeg: 76.5 },
      parsed
    );
    expect(drawn).toBeGreaterThan(5);
    expect(fills).toBeGreaterThan(0);
    expect(strokes).toBeGreaterThan(0);

    const layer = new WorldTileLayer({ airGapOfflineOnly: true });
    const layerDrawn = layer.draw(mockCtx, {
      width: 800,
      height: 600,
      rangeM: 3_000_000,
      panOffsetX_m: 0,
      panOffsetY_m: 0,
    });
    expect(layerDrawn).toBeGreaterThan(5);
    setCachedOfflineWorldBasemapForTest(null);
  });

  it('precaches world_basemap_offline.geojson and docs.html in public/sw.js with zero external URLs', () => {
    const swRaw = fs.readFileSync(path.join(ROOT_DIR, 'public', 'sw.js'), 'utf8');
    expect(swRaw).toContain("'./terrain/world_basemap_offline.geojson'");
    expect(swRaw).toContain("'./docs.html'");
    expect(/https?:\/\//i.test(swRaw)).toBe(false);
  });

  it('keeps index.html CSP-compliant and src/main.ts + src/app/* free of static mapController/maplibre-gl imports', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const scripts = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const [, attrs, body] of scripts) {
      expect(body.trim()).toBe('');
      expect(attrs).toMatch(/\bsrc=/i);
    }
    expect(/\son[a-z]+\s*=/i.test(indexHtml)).toBe(false);

    const filesToCheck = [
      path.join(ROOT_DIR, 'src', 'main.ts'),
      ...fs
        .readdirSync(path.join(ROOT_DIR, 'src', 'app'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join(ROOT_DIR, 'src', 'app', f)),
    ];
    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).not.toMatch(/^\s*import\s+(?!type\b)[\s\S]*?from\s+['"][^'"]*(mapController|maplibre-gl)['"]/m);
    }
  });
});
