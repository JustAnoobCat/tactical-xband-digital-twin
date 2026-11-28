import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MapController,
  buildOfflineSafeMapStyle,
} from '../ui/mapController';
import {
  WorldTileLayer,
  applyContrastAdaptiveSharpenRgba,
} from '../ui/worldTileLayer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

describe('ONLINE-TOGGLE-01: 1-Click Offline/Online Toggle, Tauri Tile CSP & CAS Overzoom Sharpening', () => {
  it('strictly restricts Tauri CSP to local scripts/styles/workers and ONLY Esri/AWS tile origins in img-src & connect-src', () => {
    const confPath = path.join(ROOT_DIR, 'src-tauri', 'tauri.conf.json');
    const conf = JSON.parse(fs.readFileSync(confPath, 'utf8')) as {
      app?: { security?: { csp?: string } };
    };
    const csp = conf.app?.security?.csp ?? '';
    expect(csp.length).toBeGreaterThan(0);

    const directives = new Map<string, string[]>();
    for (const part of csp.split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length > 0) {
        directives.set(tokens[0].toLowerCase(), tokens.slice(1));
      }
    }

    const strictLocalDirectives = ['default-src', 'script-src', 'worker-src', 'style-src'];
    for (const dirName of strictLocalDirectives) {
      const tokens = directives.get(dirName) ?? [];
      for (const token of tokens) {
        if (/^https?:\/\//i.test(token)) {
          expect(dirName === 'default-src' && /^https?:\/\/tauri\.localhost$/i.test(token)).toBe(true);
        }
      }
      expect(tokens.some((t) => t.includes('arcgisonline.com') || t.includes('s3.amazonaws.com'))).toBe(false);
    }

    const allowedTileOrigins = ['https://server.arcgisonline.com', 'https://s3.amazonaws.com'];
    for (const tileDir of ['img-src', 'connect-src']) {
      const tokens = directives.get(tileDir) ?? [];
      for (const origin of allowedTileOrigins) {
        expect(tokens).toContain(origin);
      }
      for (const token of tokens) {
        if (/^https?:\/\//i.test(token)) {
          const isLocal = /^https?:\/\/(tauri\.localhost|xband-tile\.localhost)$/i.test(token);
          const isAllowedTile = allowedTileOrigins.includes(token);
          expect(isLocal || isAllowedTile).toBe(true);
        }
      }
    }
  });

  it('toggles WorldTileLayer offline/online cleanly and switches MapController styles with Z15->Z22 contrast tuning while preserving camera', () => {
    const layer = new WorldTileLayer({ airGapOfflineOnly: true });
    expect(layer.isAirGapOfflineOnly()).toBe(true);
    expect(layer.isExternalTilesAllowed()).toBe(false);

    const gen0 = layer.getLoadGeneration();
    layer.setAirGapOfflineOnly(false);
    const gen1 = layer.getLoadGeneration();
    expect(layer.isAirGapOfflineOnly()).toBe(false);
    expect(gen1).toBeGreaterThan(gen0);

    layer.setAirGapOfflineOnly(true);
    const gen2 = layer.getLoadGeneration();
    expect(layer.isAirGapOfflineOnly()).toBe(true);
    expect(layer.isExternalTilesAllowed()).toBe(false);
    expect(gen2).toBeGreaterThan(gen1);

    const onlineStyle = buildOfflineSafeMapStyle({ airGapOfflineOnly: false });
    expect(onlineStyle.sources['maplibre-satellite']).toBeDefined();
    expect(onlineStyle.sources['maplibre-satellite'].maxzoom).toBe(15);
    expect(onlineStyle.sources['offline-world']).toBeDefined();

    const satLayer = (onlineStyle.layers as Array<Record<string, any>>).find(
      (l) => l.id === 'maplibre-satellite-layer'
    );
    expect(satLayer).toBeDefined();
    expect(satLayer?.paint?.['raster-resampling']).toBe('linear');
    expect(satLayer?.paint?.['raster-contrast']).toEqual([
      'interpolate',
      ['linear'],
      ['zoom'],
      15,
      0.0,
      18,
      0.16,
      22,
      0.24,
    ]);
    expect(satLayer?.paint?.['raster-saturation']).toEqual([
      'interpolate',
      ['linear'],
      ['zoom'],
      15,
      0.0,
      19,
      0.08,
      22,
      0.12,
    ]);

    const offlineStyle = buildOfflineSafeMapStyle({ airGapOfflineOnly: true });
    expect(offlineStyle.sources['maplibre-satellite']).toBeUndefined();
    expect(offlineStyle.sources['offline-world']).toBeDefined();

    // Live MapController.setAirGapOfflineOnly preserves camera center & zoom up to Z22
    const appliedStyles: Array<Record<string, any>> = [];
    const jumpCalls: Array<Record<string, any>> = [];
    const mockMap = {
      getCenter: () => ({ lng: 76.5432, lat: 34.5123 }),
      getZoom: () => 20.5,
      getBearing: () => 12,
      getPitch: () => 25,
      setStyle: (s: Record<string, any>) => appliedStyles.push(s),
      jumpTo: (cam: Record<string, any>) => jumpCalls.push(cam),
    };
    const ctrl = new MapController(mockMap);
    expect(ctrl.getMaxZoom()).toBe(22);

    ctrl.setAirGapOfflineOnly(false);
    expect(ctrl.isAirGapOfflineOnly()).toBe(false);
    expect(appliedStyles[0].sources['maplibre-satellite']).toBeDefined();
    expect(jumpCalls[0]).toMatchObject({ center: [76.5432, 34.5123], zoom: 20.5, bearing: 12, pitch: 25 });

    ctrl.setAirGapOfflineOnly(true);
    expect(ctrl.isAirGapOfflineOnly()).toBe(true);
    expect(appliedStyles[1].sources['maplibre-satellite']).toBeUndefined();
    expect(jumpCalls[1]).toMatchObject({ center: [76.5432, 34.5123], zoom: 20.5, bearing: 12, pitch: 25 });
  });

  it('applyContrastAdaptiveSharpenRgba preserves flat gray bit-identically, sharpens edges without overshoot, and preserves alpha', () => {
    const w = 8;
    const h = 8;
    const totalBytes = w * h * 4;

    // 1. Uniform flat gray image: must be bit-identical
    const flatSrc = new Uint8ClampedArray(totalBytes);
    const flatDst = new Uint8ClampedArray(totalBytes);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      flatSrc[p] = 123;
      flatSrc[p + 1] = 123;
      flatSrc[p + 2] = 123;
      flatSrc[p + 3] = (i * 17) & 255;
    }
    applyContrastAdaptiveSharpenRgba(flatSrc, flatDst, w, h, 0.75);
    expect(Array.from(flatDst)).toEqual(Array.from(flatSrc));

    // 2. Blurred step-edge transition: contrast increases without NaN or local-bound ringing overshoot
    // Columns 0..2 = 40, col 3 = 95, col 4 = 165, cols 5..7 = 220
    const rowPattern = [40, 40, 40, 95, 165, 220, 220, 220];
    const edgeSrc = new Uint8ClampedArray(totalBytes);
    const edgeDst = new Uint8ClampedArray(totalBytes);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const v = rowPattern[x];
        edgeSrc[p] = v;
        edgeSrc[p + 1] = Math.min(255, v + 5);
        edgeSrc[p + 2] = Math.max(0, v - 5);
        edgeSrc[p + 3] = (100 + x * 13 + y * 7) & 255;
      }
    }
    applyContrastAdaptiveSharpenRgba(edgeSrc, edgeDst, w, h, 0.75);

    const midRow = 4 * w;
    const beforeStepDiff = edgeSrc[(midRow + 4) * 4] - edgeSrc[(midRow + 3) * 4];
    const afterStepDiff = edgeDst[(midRow + 4) * 4] - edgeDst[(midRow + 3) * 4];
    expect(afterStepDiff).toBeGreaterThan(beforeStepDiff);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        // Alpha preserved identically
        expect(edgeDst[p + 3]).toBe(edgeSrc[p + 3]);
        for (let ch = 0; ch < 3; ch++) {
          const val = edgeDst[p + ch];
          expect(Number.isNaN(val)).toBe(false);
          expect(val).toBeGreaterThanOrEqual(0);
          expect(val).toBeLessThanOrEqual(255);

          // Check no overshoot beyond local 4-connected cross neighborhood [min, max]
          const yPrev = Math.max(0, y - 1);
          const yNext = Math.min(h - 1, y + 1);
          const xPrev = Math.max(0, x - 1);
          const xNext = Math.min(w - 1, x + 1);
          const neighbors = [
            edgeSrc[(y * w + x) * 4 + ch],
            edgeSrc[(yPrev * w + x) * 4 + ch],
            edgeSrc[(yNext * w + x) * 4 + ch],
            edgeSrc[(y * w + xPrev) * 4 + ch],
            edgeSrc[(y * w + xNext) * 4 + ch],
          ];
          const localMin = Math.min(...neighbors);
          const localMax = Math.max(...neighbors);
          expect(val).toBeGreaterThanOrEqual(localMin);
          expect(val).toBeLessThanOrEqual(localMax);
        }
      }
    }
  });

  it('keeps index.html CSP-safe with #btn-map-connectivity in toolbar and zero static mapController/maplibre-gl imports in src/app/*', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    expect(indexHtml).toContain('id="btn-map-connectivity"');
    expect(indexHtml).not.toMatch(/id="btn-zoom-(in|out)"/i);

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
      expect(content).not.toMatch(
        /^\s*import\s+(?!type\b)[\s\S]*?from\s+['"][^'"]*(mapController|maplibre-gl)['"]/m
      );
    }
  });
});
