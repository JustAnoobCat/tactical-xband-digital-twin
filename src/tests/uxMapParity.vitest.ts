import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  worldEnuToRadarCanvas,
  radarCanvasToWorldEnu,
} from '../ui/controllers/radar2dRenderer.ts';
import {
  normalizeHeadingDeg,
  formatHeadingReadout,
  resolveAcnHeadingDeg,
} from '../ui/tacticalCompassWidget.ts';
import {
  applyRegionHandleDrag,
  buildCirclePolygon,
  buildHexagonPolygon,
  computePolygonAreaKm2,
  createDefaultAoRegionAt,
  getRegionResizeHandles,
  pointInPolygon,
  scaleAoRegion,
  translateAoRegion,
} from '../core/aoShapeGeometry.ts';
import { evaluateAoSwathAnalysis } from '../core/aoSwathScannerEngine.ts';
import { getTheaterScenarioCardMeta } from '../ui/theaterScenarioMeta.ts';
import type { BiomeId } from '../shared/workerProtocol.ts';

const ROOT = path.resolve(process.cwd());

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'tests' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(test|vitest)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('UX-MAP-PARITY-01 Regression Suite', () => {
  it('2D Radar rotation round-trip worldEnuToRadarCanvas <-> radarCanvasToWorldEnu is exact (< 1e-6 m)', () => {
    const bearings = [0, 45, 137, 270];
    const points = [
      { xM: 0, yM: 0 },
      { xM: 12345.678, yM: -9876.543 },
      { xM: -24100.25, yM: 18420.5 },
      { xM: 4200, yM: 31100 },
    ];

    for (const bearingDeg of bearings) {
      const vp = {
        width: 1024,
        height: 768,
        rangeM: 60000,
        panOffsetX_m: 2750.5,
        panOffsetY_m: -4120.25,
        bearingDeg,
      };
      for (const pt of points) {
        const screen = worldEnuToRadarCanvas(pt.xM, pt.yM, vp);
        const roundTrip = radarCanvasToWorldEnu(screen.x, screen.y, vp);
        const errM = Math.hypot(roundTrip.xM - pt.xM, roundTrip.yM - pt.yM);
        expect(errM).toBeLessThan(1e-6);
      }
    }
  });

  it('Compass heading normalization wraps angles cleanly into [0, 360) and formats HDG readouts', () => {
    expect(normalizeHeadingDeg(0)).toBe(0);
    expect(normalizeHeadingDeg(360)).toBe(0);
    expect(normalizeHeadingDeg(-45)).toBe(315);
    expect(normalizeHeadingDeg(402.5)).toBeCloseTo(42.5, 6);
    expect(normalizeHeadingDeg(-720)).toBe(0);
    expect(normalizeHeadingDeg(Number.NaN)).toBe(0);

    expect(formatHeadingReadout(0)).toBe('HDG 000°');
    expect(formatHeadingReadout(359.9)).toBe('HDG 000°');
    expect(formatHeadingReadout(42)).toBe('HDG 042°');
    expect(formatHeadingReadout(-90)).toBe('HDG 270°');
  });

  it('Theater-adaptive scenario card meta updates across all 5 biomes and custom DEM without hardcoded Kargil', () => {
    const biomes: BiomeId[] = [
      'alpine_mountain',
      'arid_desert',
      'open_plains',
      'tropical_jungle',
      'maritime_littoral',
    ];

    const titles = new Set<string>();
    for (const biome of biomes) {
      const meta = getTheaterScenarioCardMeta(biome, false);
      expect(meta.title.length).toBeGreaterThan(3);
      expect(meta.subtitle.length).toBeGreaterThan(3);
      expect(meta.buttonLabel.length).toBeGreaterThan(3);
      expect(meta.title.toLowerCase()).not.toContain('kargil');
      expect(meta.subtitle.toLowerCase()).not.toContain('kargil');
      expect(meta.buttonLabel.toLowerCase()).not.toContain('kargil');
      titles.add(meta.title);
    }
    expect(titles.size).toBe(5);

    const desert = getTheaterScenarioCardMeta('arid_desert', false);
    expect(desert.title).toBe('Arid Desert Corridor');
    const maritime = getTheaterScenarioCardMeta('maritime_littoral', false);
    expect(maritime.title).toBe('Maritime Littoral Patrol');

    const customDem = getTheaterScenarioCardMeta('arid_desert', true);
    expect(customDem.title).toBe('Custom Terrain Corridor');
    expect(customDem.title.toLowerCase()).not.toContain('kargil');
  });

  it('Enforces strict CSP, CSS hygiene, strict TypeScript, and lazy map code-splitting invariants', () => {
    // 1. Strict CSP: zero inline <script> bodies and zero inline on[a-z]+= handlers in index.html & docs.html
    for (const htmlFile of ['index.html', 'docs.html']) {
      const fullPath = path.join(ROOT, htmlFile);
      if (!fs.existsSync(fullPath)) continue;
      const html = fs.readFileSync(fullPath, 'utf8');
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        (m) => !/\bsrc\s*=/i.test(m[1] || '') && (m[2] || '').trim().length > 0
      );
      expect(inlineScripts.length, `${htmlFile} must have zero inline <script> bodies`).toBe(0);
      const inlineHandlers = [...html.matchAll(/\son[a-z]+\s*=/gi)];
      expect(inlineHandlers.length, `${htmlFile} must have zero inline on*= attributes`).toBe(0);
    }

    // 2. CSS hygiene: zero !important and zero backdrop-filter: blur(...) in frontend/c2-console-theme.css
    const cssRaw = fs.readFileSync(path.join(ROOT, 'frontend/c2-console-theme.css'), 'utf8');
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/!important/i);
    expect(css).not.toMatch(/backdrop-filter\s*:\s*blur\s*\(/i);

    // 3. Strict TypeScript: zero @ts-nocheck / @ts-ignore / @ts-expect-error in production src/ files
    const prodTsFiles = walkTsFiles(path.join(ROOT, 'src'));
    for (const file of prodTsFiles) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src, `${path.relative(ROOT, file)} must not contain TS suppression pragmas`).not.toMatch(
        /@ts-(?:nocheck|ignore|expect-error)\b/
      );
    }

    // 4. Lazy code-splitting: zero static imports of mapController.ts or maplibre-gl in src/main.ts or src/app/*
    const appDir = path.join(ROOT, 'src/app');
    const lazyCheckedFiles = [
      path.join(ROOT, 'src/main.ts'),
      ...fs
        .readdirSync(appDir)
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
        .map((f) => path.join(appDir, f)),
    ];
    const staticImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s*['"][^'"]*(?:mapController\.ts|maplibre-gl)['"]/gm;
    for (const file of lazyCheckedFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const matches = [...src.matchAll(staticImportRe)];
      expect(matches.length, `${path.relative(ROOT, file)} must not statically import mapController/maplibre-gl`).toBe(
        0
      );
    }
  });

  it('resolveAcnHeadingDeg prioritizes instantaneous velocity vector (CW from North) and falls back cleanly', () => {
    expect(resolveAcnHeadingDeg({ velX: 0, velY: 80 })).toBeCloseTo(0, 5); // North
    expect(resolveAcnHeadingDeg({ velX: 80, velY: 0 })).toBeCloseTo(90, 5); // East
    expect(resolveAcnHeadingDeg({ velX: 0, velY: -80 })).toBeCloseTo(180, 5); // South
    expect(resolveAcnHeadingDeg({ velX: -80, velY: 0 })).toBeCloseTo(270, 5); // West
    expect(resolveAcnHeadingDeg({ velX: 50, velY: 50 })).toBeCloseTo(45, 5); // NE
    // Velocity overrides stale acnHeadingDeg=0 when moving South-West
    expect(resolveAcnHeadingDeg({ velX: -50, velY: -50, acnHeadingDeg: 0 })).toBeCloseTo(225, 5);
    // Stationary fallback uses acnHeadingDeg then headingRad
    expect(resolveAcnHeadingDeg({ velX: 0, velY: 0, acnHeadingDeg: 132 })).toBeCloseTo(132, 5);
    expect(resolveAcnHeadingDeg({ velX: 0, velY: 0, headingRad: Math.PI / 2 })).toBeCloseTo(90, 5);
  });

  it('AO Shape Geometry supports Circle, Hexagon, Rectangle resizing, translation, and masked RF evaluation', () => {
    const circle = createDefaultAoRegionAt('circle', 0, 0, 4000);
    expect(circle.points.length).toBeGreaterThanOrEqual(32);
    const circleArea = computePolygonAreaKm2(circle.points);
    expect(circleArea).toBeCloseTo(Math.PI * 16, 0); // ~50.27 km²
    expect(pointInPolygon(0, 0, circle.points)).toBe(true);
    expect(pointInPolygon(3900, 3900, circle.points)).toBe(false); // Outside circle corner

    const circleHandles = getRegionResizeHandles(circle);
    expect(circleHandles.map(h => h.id)).toEqual(['N', 'E', 'S', 'W']);
    const resizedCircle = applyRegionHandleDrag(circle, 'E', 6000, 0);
    expect(resizedCircle.radiusM).toBeCloseTo(6000, 2);

    const hex = createDefaultAoRegionAt('hexagon', 1000, -1000, 5000);
    expect(hex.points.length).toBe(6);
    const scaledHex = scaleAoRegion(hex, 1.2);
    expect(scaledHex.radiusM).toBeCloseTo(6000, 2);
    const movedHex = translateAoRegion(hex, 500, -500);
    expect(movedHex.centerX).toBeCloseTo(1500, 2);
    expect(movedHex.centerY).toBeCloseTo(-1500, 2);

    // Masked RF evaluation excludes bounding-box corner cells outside a circle
    const circPts = buildCirclePolygon(0, 0, 4000);
    const maskedReport = evaluateAoSwathAnalysis(
      -4000,
      -4000,
      4000,
      4000,
      [0, 0, 5000],
      90,
      () => 1200,
      10,
      undefined,
      undefined,
      circPts
    );
    expect(maskedReport.cells.length).toBeLessThan(100);
    expect(maskedReport.cells.length).toBeGreaterThan(60);
    expect(maskedReport.areaKm2).toBeCloseTo(Math.PI * 16, 0);
    for (const cell of maskedReport.cells) {
      expect(pointInPolygon(cell.xM, cell.yM, circPts)).toBe(true);
    }

    const hexPts = buildHexagonPolygon(0, 0, 4000);
    const hexReport = evaluateAoSwathAnalysis(
      -4000,
      -4000,
      4000,
      4000,
      [0, 0, 5000],
      0,
      () => 1200,
      10,
      undefined,
      undefined,
      hexPts
    );
    expect(hexReport.cells.length).toBeLessThan(100);
    expect(hexReport.areaKm2).toBeLessThan(64);
  });

  it('Removes Expand button from left rail and preserves required Mission tab & Area Shape DOM IDs', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(html).not.toContain('id="btn-expert"');
    expect(html).toContain('id="tb-region-shape-bar"');
    expect(html).toContain('id="btn-run-kargil-scenario"');
    expect(html).toContain('id="ops-fleet-tbody"');
    expect(html).toContain('id="ops-qos-overall-badge"');
    expect(html).toContain('id="btn-reset-theater"');
  });
});

