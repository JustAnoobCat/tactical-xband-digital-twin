import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NetworkPerformanceHistory,
} from '../ui/networkPerformanceDashboard';
import { NetworkTrafficTracker } from '../ui/networkTrafficInventory';
import {
  enumerateTilesForBbox,
  isAllowedTileUrl,
  MAX_ALLOWED_OFFLINE_TILES,
} from '../core/offlineTileDownloader';
import type { TelemetryFrame } from '../shared/workerProtocol';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function buildMockTelemetryFrame(timeSec: number, uavAlt = 4500, uavBank = 12.5): TelemetryFrame {
  return {
    timestamp: timeSec,
    simulationTimeS: timeSec,
    frameIndex: Math.round(timeSec * 50),
    acnAltitudeM: uavAlt,
    acnBankDeg: uavBank,
    uav: {
      latitude: 34.5,
      longitude: 76.5,
      altitude_m: uavAlt,
      heading_deg: 90,
      pitch_deg: 1.5,
      roll_deg: uavBank,
      speed_mps: 85,
      battery_pct: 95,
      sector_antennas: [
        { sector_id: 0, azimuth_deg: 0, active: true },
        { sector_id: 1, azimuth_deg: 90, active: true },
        { sector_id: 2, azimuth_deg: 180, active: true },
        { sector_id: 3, azimuth_deg: 270, active: true },
      ],
    },
    nodes: [
      {
        node_id: 0,
        name: 'ACN-1 Relay',
        is_uav: true,
        latitude: 34.5,
        longitude: 76.5,
        altitude_m: uavAlt,
        snr_db: 25.0,
        sinr_db: 24.0,
        link_outage: false,
        terrain_is_los: true,
        obstacle_blocked: false,
        is_transmitting: true,
        sector_id: 0,
        antenna_sector_id: 0,
        active_sector_id: 0,
        c2_backlog: 0,
        voice_backlog: 0,
        video_backlog: 0,
        photo_backlog: 0,
        c2_bytes: 0,
        voice_bytes: 0,
        video_bytes: 0,
        photo_bytes: 0,
        transfer_state: {
          current_rate_bps: 20_000_000,
          current_rate_mbps: 20.0,
          delivered_bytes: 5_000_000,
          status: 'TRANSMITTING',
        },
      },
      {
        node_id: 1,
        name: 'Alpha-1 Command',
        team_id: 'alpha',
        team_name: 'Alpha Squad',
        latitude: 34.48,
        longitude: 76.48,
        altitude_m: 3500,
        snr_db: 22.0,
        sinr_db: 20.0,
        link_outage: false,
        terrain_is_los: true,
        obstacle_blocked: false,
        is_transmitting: true,
        sector_id: 0,
        antenna_sector_id: 0,
        active_sector_id: 0,
        c2_backlog: 2,
        voice_backlog: 1,
        video_backlog: 3,
        photo_backlog: 0,
        c2_bytes: 256,
        voice_bytes: 320,
        video_bytes: 3600,
        photo_bytes: 0,
        transfer_state: {
          current_rate_bps: 4_000_000,
          current_rate_mbps: 4.0,
          delivered_bytes: 1_000_000,
          status: 'TRANSMITTING',
        },
      },
      {
        node_id: 2,
        name: 'Bravo-2 Patrol',
        team_id: 'bravo',
        team_name: 'Bravo Team',
        latitude: 34.52,
        longitude: 76.55,
        altitude_m: 3700,
        snr_db: 18.0,
        sinr_db: 16.0,
        link_outage: false,
        terrain_is_los: true,
        obstacle_blocked: false,
        is_transmitting: true,
        sector_id: 1,
        antenna_sector_id: 1,
        active_sector_id: 1,
        c2_backlog: 1,
        voice_backlog: 2,
        video_backlog: 0,
        photo_backlog: 1,
        c2_bytes: 128,
        voice_bytes: 640,
        video_bytes: 0,
        photo_bytes: 1400,
        transfer_state: {
          current_rate_bps: 3_000_000,
          current_rate_mbps: 3.0,
          delivered_bytes: 800_000,
          status: 'TRANSMITTING',
        },
      },
      {
        node_id: 3,
        name: 'Delta-3 Outpost',
        team_id: 'delta',
        team_name: 'Delta Team',
        latitude: 34.45,
        longitude: 76.52,
        altitude_m: 4100,
        snr_db: 14.0,
        sinr_db: 12.0,
        link_outage: false,
        terrain_is_los: true,
        obstacle_blocked: false,
        is_transmitting: true,
        sector_id: 2,
        antenna_sector_id: 2,
        active_sector_id: 2,
        c2_backlog: 0,
        voice_backlog: 0,
        video_backlog: 1,
        photo_backlog: 0,
        c2_bytes: 0,
        voice_bytes: 0,
        video_bytes: 1200,
        photo_bytes: 0,
        transfer_state: {
          current_rate_bps: 1_500_000,
          current_rate_mbps: 1.5,
          delivered_bytes: 400_000,
          status: 'TRANSMITTING',
        },
      },
      {
        node_id: 4,
        name: 'Offline-4',
        team_id: 'alpha',
        team_name: 'Alpha Squad',
        latitude: 34.40,
        longitude: 76.40,
        altitude_m: 3200,
        snr_db: -5.0,
        sinr_db: -10.0,
        link_outage: true,
        terrain_is_los: false,
        obstacle_blocked: false,
        is_transmitting: false,
        sector_id: 3,
        antenna_sector_id: 3,
        active_sector_id: 3,
        c2_backlog: 5,
        voice_backlog: 0,
        video_backlog: 0,
        photo_backlog: 0,
        c2_bytes: 640,
        voice_bytes: 0,
        video_bytes: 0,
        photo_bytes: 0,
        transfer_state: {
          current_rate_bps: 0,
          current_rate_mbps: 0.0,
          delivered_bytes: 50_000,
          status: 'OUTAGE',
        },
      },
    ],
    links: [
      {
        source: 1,
        target: 0,
        snr_db: 22.0,
        sinr_db: 20.0,
        link_outage: false,
        terrain_is_los: true,
        sector_id: 0,
      },
      {
        source: 2,
        target: 0,
        snr_db: 18.0,
        sinr_db: 16.0,
        link_outage: false,
        terrain_is_los: true,
        sector_id: 1,
      },
      {
        source: 3,
        target: 0,
        snr_db: 14.0,
        sinr_db: 12.0,
        link_outage: false,
        terrain_is_los: true,
        sector_id: 2,
      },
      {
        source: 4,
        target: 0,
        snr_db: -5.0,
        sinr_db: -10.0,
        link_outage: true,
        terrain_is_los: false,
        sector_id: 3,
      },
    ],
  } as unknown as TelemetryFrame;
}

describe('V53-POLISH-01: ACN Performance, Offline Tile Downloader & Standards Alignment', () => {
  it('T1: NetworkPerformanceHistory tracks and retrieves dedicated ACN airborne relay aggregate series', () => {
    const history = new NetworkPerformanceHistory(60, 1.0);

    const f1 = buildMockTelemetryFrame(1.0, 4500, 12.5);
    const f2 = buildMockTelemetryFrame(2.0, 4520, 14.0);

    history.ingest(f1);
    history.ingest(f2);

    const acnSeries = history.getAcnSeries();
    expect(acnSeries.length).toBe(2);

    const latest = acnSeries[1];
    expect(latest.simulationTimeS).toBe(2.0);
    expect(latest.altitudeM).toBe(4520);
    expect(latest.bankDeg).toBe(14.0);
    // Ground nodes 1 (4 Mbps), 2 (3 Mbps), 3 (1.5 Mbps) transmitting = 8.5 Mbps uplink + 20 Mbps ACN downlink = 28.5 Mbps
    expect(latest.rateMbps).toBeCloseTo(28.5, 1);
    // Active nodes with link_outage = false are nodes 0, 1, 2, 3 = 4 connected nodes out of 5 total nodes
    expect(latest.connectedCount).toBe(4);
    expect(latest.totalNodes).toBe(5);
    // Mean SINR across active links: (24.0 + 20.0 + 16.0 + 12.0) / 4 = 18.0 dB
    expect(latest.sinrDb).toBeCloseTo(18.0, 1);
    // Sector counts: Sector 0 (node 0 & 1), Sector 1 (node 2), Sector 2 (node 3), Sector 3 (node 4 is outage)
    expect(latest.sectorCounts).toEqual([2, 1, 1, 0]);

    // Check generic getSeries('acn') polymorphism
    const genericAcn = history.getSeries('acn');
    expect(genericAcn.length).toBe(2);
    expect(genericAcn[1].rateMbps).toBeCloseTo(28.5, 1);
    expect(genericAcn[1].sinrDb).toBeCloseTo(18.0, 1);

    const rates = genericAcn.map((p) => p.rateMbps);
    const meanRate = rates.reduce((a, b) => a + b, 0) / rates.length;
    const peakRate = Math.max(...rates);
    expect(meanRate).toBeCloseTo(28.5, 1);
    expect(peakRate).toBeCloseTo(28.5, 1);
  });

  it('T2: NetworkTrafficTracker computes honest ACN traffic aggregate summary', () => {
    const tracker = new NetworkTrafficTracker();
    const frame = buildMockTelemetryFrame(1.0, 4500, 10.0);

    const acnSummary = tracker.getAcnSummary(frame);
    expect(acnSummary.callsign).toContain('ACN');
    expect(acnSummary.altitudeM).toBe(4500);
    expect(acnSummary.activeLinksCount).toBe(4);
    expect(acnSummary.totalNodesCount).toBe(5);
    expect(acnSummary.currentUploadRateMbps).toBeGreaterThan(0);
    expect(acnSummary.currentDownloadRateMbps).toBeGreaterThan(0);
    expect(acnSummary.c2Packets).toBe(8); // nodes 1,2,4 c2 packets (2 + 1 + 5 = 8)
  });

  it('T3: enumerateTilesForBbox generates exact Web Mercator Slippy-Tile grid with bounding and clamping', () => {
    // Ladakh bounding box
    const ladakhBounds = {
      minLat: 34.0,
      maxLat: 35.0,
      minLon: 76.0,
      maxLon: 78.0,
    };

    // Zoom 6 to 8: small regional set
    const regional = enumerateTilesForBbox(ladakhBounds, 6, 8, 500);
    expect(regional.tiles.length).toBeGreaterThan(0);
    expect(regional.truncated).toBe(false);

    // Check every tile is within valid Mercator ranges for its zoom level
    for (const tile of regional.tiles) {
      expect(tile.z).toBeGreaterThanOrEqual(6);
      expect(tile.z).toBeLessThanOrEqual(8);
      const maxIndex = (1 << tile.z) - 1;
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.x).toBeLessThanOrEqual(maxIndex);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeLessThanOrEqual(maxIndex);
      expect(Number.isInteger(tile.x)).toBe(true);
      expect(Number.isInteger(tile.y)).toBe(true);
      expect(Number.isInteger(tile.z)).toBe(true);
    }

    // Zoom 6 to 14: large set that exceeds maxTiles = 25
    const clamped = enumerateTilesForBbox(ladakhBounds, 6, 14, 25);
    expect(clamped.tiles.length).toBe(25);
    expect(clamped.truncated).toBe(true);

    // Default max cap verification
    expect(MAX_ALLOWED_OFFLINE_TILES).toBe(600);
  });

  it('T4: isAllowedTileUrl enforces strict offline air-gap origin allowlist', () => {
    expect(isAllowedTileUrl('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/6/24/45')).toBe(true);
    expect(isAllowedTileUrl('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/8/12/34.png')).toBe(true);

    // Reject unapproved origins or malicious targets
    expect(isAllowedTileUrl('https://evil-site.com/tile/1/2/3')).toBe(false);
    expect(isAllowedTileUrl('https://tile.openstreetmap.org/1/2/3.png')).toBe(false);
    expect(isAllowedTileUrl('http://insecure-server.arcgisonline.com/tile')).toBe(false);
    expect(isAllowedTileUrl('not-a-valid-url')).toBe(false);
  });

  it('T5: CSS hygiene verifies vertical select clipping is resolved globally without !important in toolbox', () => {
    const cssPath = path.join(ROOT_DIR, 'frontend/c2-console-theme.css');
    const css = readFileSync(cssPath, 'utf8');

    // Check base select has min-height and line-height
    expect(css).toMatch(/select\s*\{[^}]*min-height:\s*30px/);
    expect(css).toMatch(/select\s*\{[^}]*line-height:\s*1\.35/);

    // Check topbar compact select has min-height: 26px and line-height: 1.3
    expect(css).toMatch(/\.topbar\s+select[^{]*\{[^}]*min-height:\s*26px/);
    expect(css).toMatch(/\.topbar\s+select[^{]*\{[^}]*line-height:\s*1\.3/);

    // Check no select has fixed height < 26px that cuts off text
    const fixedHeightMatches = css.match(/(?:^|[\s,}])select\s*\{[^}]*height:\s*(\d+)px/g) || [];
    for (const match of fixedHeightMatches) {
      const heightVal = parseInt(match.match(/height:\s*(\d+)px/)![1], 10);
      expect(heightVal).toBeGreaterThanOrEqual(26);
    }

    // Zero backdrop-filter: blur in whole CSS
    expect(css.includes('backdrop-filter: blur')).toBe(false);

    // Toolbox rule checks: no !important inside direct manipulation toolbox classes
    const toolboxMatch = css.match(/\.tb-[\s\S]*?(?=\n\.[a-z]|\n#|\n@media|$)/g) || [];
    for (const block of toolboxMatch) {
      expect(block.includes('!important')).toBe(false);
    }
  });

  it('T6: Manifest alignment verifies all project manifests and docs are synced to v5.5.0', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    expect(pkg.version).toBe('5.5.0');

    const pkgLockPath = path.join(ROOT_DIR, 'package-lock.json');
    if (existsSync(pkgLockPath)) {
      const pkgLock = JSON.parse(readFileSync(pkgLockPath, 'utf8'));
      expect(pkgLock.version).toBe('5.5.0');
      expect(pkgLock.packages[''].version).toBe('5.5.0');
    }

    const tauriConf = JSON.parse(readFileSync(path.join(ROOT_DIR, 'src-tauri/tauri.conf.json'), 'utf8'));
    expect(tauriConf.version).toBe('5.5.0');

    const tauriCargo = readFileSync(path.join(ROOT_DIR, 'src-tauri/Cargo.toml'), 'utf8');
    expect(tauriCargo).toMatch(/version\s*=\s*"5\.5\.0"/);

    const physicsCargo = readFileSync(path.join(ROOT_DIR, 'crates/xband-physics/Cargo.toml'), 'utf8');
    expect(physicsCargo).toMatch(/version\s*=\s*"5\.5\.0"/);

    const readme = readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    expect(readme).toMatch(/version\s*=\s*\{5\.5\.0\}/);

    const docs = readFileSync(path.join(ROOT_DIR, 'docs.html'), 'utf8');
    expect(docs).toContain('v5.5.0');
    expect(docs).toContain('Research &amp; Mathematical Reference (v5.5.0 · Offline)');
  });

  it('T7: Strict CSP and dynamic mapController isolation invariants are preserved', () => {
    const indexHtml = readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const docsHtml = readFileSync(path.join(ROOT_DIR, 'docs.html'), 'utf8');

    // Zero inline on* attributes (onclick, onchange, onload, etc.)
    expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);
    expect(docsHtml).not.toMatch(/\son[a-z]+\s*=/i);

    // Zero inline <script> tags with raw executable JS (must have type="module" src= or type="application/json")
    const inlineScriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = inlineScriptRegex.exec(indexHtml)) !== null) {
      const scriptContent = match[1].trim();
      expect(scriptContent.length).toBe(0);
    }
    while ((match = inlineScriptRegex.exec(docsHtml)) !== null) {
      const scriptContent = match[1].trim();
      expect(scriptContent.length).toBe(0);
    }

    // Zero @ts-nocheck, @ts-ignore, @ts-expect-error in production TypeScript files under src/
    function checkTsFiles(dir: string) {
      const files = readdirSync(dir);
      for (const file of files) {
        const fullPath = path.join(dir, file);
        const stat = statSync(fullPath);
        if (stat.isDirectory()) {
          if (file !== 'tests') {
            checkTsFiles(fullPath);
          }
        } else if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
          const content = readFileSync(fullPath, 'utf8');
          expect(content).not.toContain('@ts-nocheck');
          expect(content).not.toContain('@ts-ignore');
          expect(content).not.toContain('@ts-expect-error');
        }
      }
    }
    checkTsFiles(path.join(ROOT_DIR, 'src'));

    // Zero static imports of mapController or maplibre-gl in src/main.ts or src/app/*
    const mainTs = readFileSync(path.join(ROOT_DIR, 'src/main.ts'), 'utf8');
    expect(mainTs).not.toMatch(/import\s+[^'"]*from\s+['"][^'"]*mapController/);
    expect(mainTs).not.toMatch(/import\s+[^'"]*from\s+['"]maplibre-gl/);

    const appDir = path.join(ROOT_DIR, 'src/app');
    for (const appFile of readdirSync(appDir)) {
      if (appFile.endsWith('.ts')) {
        const appContent = readFileSync(path.join(appDir, appFile), 'utf8');
        expect(appContent).not.toMatch(/import\s+[^'"]*from\s+['"][^'"]*mapController/);
        expect(appContent).not.toMatch(/import\s+[^'"]*from\s+['"]maplibre-gl/);
      }
    }
  });
});
