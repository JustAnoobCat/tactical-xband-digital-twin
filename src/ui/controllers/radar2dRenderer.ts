/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Strictly Typed 2D Radar Canvas Renderer & Precision Overlays (SPEC-V3-10)
 *
 * Extracted from monolithic index.html into a modular, headless-testable,
 * strictly typed controller.
 *
 * Responsibilities:
 * 1. Pure 2D Radar coordinate transforms (ENU <-> Radar Screen Canvas).
 * 2. Hit-testing for comm links, ground nodes, and CAD obstacle handles.
 * 3. 4 CAD Precision Tool Overlays:
 *    - Tool #1: Geodetic & RF Ruler overlay (Fresnel clearance, blocking crests)
 *    - Tool #2: Precision Cursor Signal Probe overlay (concentric rings, live SNR)
 *    - Tool #3: Area of Operations (AO) Swath Coverage overlay (grid, corners)
 *    - Tool #4: CAD Precision Obstacle & Link Slicer overlay (barriers, handles)
 * 4. Master 2D Radar Scene Renderer:
 *    - Matte basalt tactical canvas base
 *    - Terrain hillshade/relief with authoritative aspect ratio
 *    - DEM boundary and coverage indicators
 *    - Cartographic overlays (metric scale bar, true north rose, MGRS 10km grid)
 *    - Comm links with dynamic coloring, Fresnel zones, and line-of-sight status
 *    - ACN orbit trail, heading indicator, and secondary constellation relays
 *    - Ground nodes (MCPs, soldiers, labels using LabelPlacer de-cluttering)
 */

import { createLabelPlacer, CanvasLabelPlacer } from '../canvasLabelPlacer';
import { getLatticeCanvasPalette } from '../canvasTheme';
import { drawCartographicOverlays } from '../cartographyRenderer';
import type { BiomeId } from '../../core/biomePhysics';
import { HIGHLAND_THEME } from '../workbench/chartTheme';
import {
  computeTerrainScreenBounds,
  computeDemBoundaryGeometry,
  renderDemCoverageBoundary,
} from '../terrainMapRenderer';
import {
  classifyAndStyleLink,
  getMapLinkStyle,
  getStatusBadgeInfo,
} from '../mapLinkStyles';
import { obstacleContainsPoint } from '../../core/obstacles';
import { escapeHtml } from '../domSafety';
import type { WorldTileLayer } from '../worldTileLayer';
import { resolveAcnHeadingDeg } from '../tacticalCompassWidget';
import {
  formatRadarNodeTag,
  resolveRadarNodeMarkerStatus,
  type RadarCameraSignature,
  type RadarMarkerProjection,
  type RadarNodeMarkerLayer,
} from '../radarNodeMarkerLayer';
import {
  renderAutoCadRulerOverlay,
  renderCadBarrierOverlay,
  renderQgisAoSwathOverlay,
  renderRfFieldProbeOverlay,
} from '../toolboxPrecisionSuite';
import { computeRfOverlayGeometry, renderRadarRfOverlay } from '../workbench/mapRfOverlay';
import { extractScheduledLinkPackets, renderScheduledPackets2d } from '../schedulerPacketAnimator';

// ============================================================================
// Types & Interfaces
// ============================================================================

export interface RadarViewport {
  readonly width: number;
  readonly height: number;
  readonly rangeM: number;
  readonly panOffsetX_m?: number;
  readonly panOffsetY_m?: number;
  readonly bearingDeg?: number;
}

export interface RadarPoint2D {
  readonly x: number;
  readonly y: number;
}

export interface RadarWorldPoint2D {
  readonly xM: number;
  readonly yM: number;
}

export interface ObstacleEndpoints {
  readonly v1: RadarPoint2D;
  readonly v2: RadarPoint2D;
  readonly center: RadarPoint2D;
  readonly lengthM: number;
  readonly heightM: number;
  readonly shape: string;
  readonly material: string;
}

export interface Radar2dRendererDeps {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly getRangeM: () => number;
  readonly getPanOffset: () => { xM: number; yM: number };
  readonly getBearingDeg?: () => number;
  readonly getMapBearingDeg?: () => number;
  readonly getViewshedHeatmapEnabled?: () => boolean;
  readonly getStageViewMode: () => string;
  readonly getTerrainMapMode: () => string;
  readonly getTerrainMode?: () => string;
  readonly getWorldTileLayer?: () => WorldTileLayer | null;
  readonly getNodeMarkerLayer?: () => RadarNodeMarkerLayer | null;
  readonly getSweepTimeS?: () => number;
  readonly projectEnuToScreen?: (xM: number, yM: number) => RadarPoint2D | null;
  readonly getLatestTelemetry: () => any;
  readonly getHistoricalSnapshot: () => any;
  readonly getActiveTerrainBounds: () => any;
  readonly getHillshadeCanvas: () => HTMLCanvasElement | null;
  readonly getBackdropCanvas: () => HTMLCanvasElement | null;
  readonly getBackdropMode: () => string;
  readonly getMapLayerRegistry: () => any;
  readonly getContextualMapContext: () => any;
  readonly getSelectedNodeId: () => number | string | null;
  readonly getToolboxState: () => any;
  readonly getObstacleEditor: () => any;
  readonly isMgrsGridActive: () => boolean;
  readonly onSelectNode?: (nodeId: number) => void;
  readonly onDismissInspector?: () => void;
  readonly markDirty?: () => void;
  readonly setRangeM?: (rangeM: number) => void;
  readonly setPanOffset?: (xM: number, yM: number) => void;
}

const TAU = Math.PI * 2;
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export interface AcnSectorWedgeSpec {
  readonly index: 0 | 1 | 2 | 3;
  readonly code: 'S0' | 'S1' | 'S2' | 'S3';
  readonly label: 'FWD' | 'STBD' | 'AFT' | 'PORT';
  readonly startRad: number;
  readonly endRad: number;
  readonly midRad: number;
  readonly rgb: readonly [number, number, number];
  readonly hex: string;
}

export interface AcnPerSectorSweep {
  readonly sectorIndex: 0 | 1 | 2 | 3;
  readonly beamAngleRad: number;
  readonly tailStartRad: number;
  readonly tailEndRad: number;
  readonly direction: 1 | -1;
}

export interface AcnSectorSweepState {
  readonly headingDeg: number;
  readonly sweepAngleRad: number;
  readonly tailArcRad: number;
  readonly wedges: readonly AcnSectorWedgeSpec[];
  readonly sectorSweeps: readonly AcnPerSectorSweep[];
}

const ACN_SECTOR_PALETTE: ReadonlyArray<{
  readonly index: 0 | 1 | 2 | 3;
  readonly code: 'S0' | 'S1' | 'S2' | 'S3';
  readonly label: 'FWD' | 'STBD' | 'AFT' | 'PORT';
  readonly boresightOffsetDeg: number;
  readonly rgb: readonly [number, number, number];
  readonly hex: string;
}> = Object.freeze([
  { index: 0, code: 'S0', label: 'FWD', boresightOffsetDeg: 0, rgb: [56, 189, 248], hex: '#38bdf8' },
  { index: 1, code: 'S1', label: 'STBD', boresightOffsetDeg: 90, rgb: [245, 158, 11], hex: '#f59e0b' },
  { index: 2, code: 'S2', label: 'AFT', boresightOffsetDeg: 180, rgb: [96, 165, 250], hex: '#60a5fa' },
  { index: 3, code: 'S3', label: 'PORT', boresightOffsetDeg: 270, rgb: [192, 132, 252], hex: '#c084fc' },
]);

/**
 * Computes pure 2D canvas angular geometry for the ACN 4-sector footprint
 * and 4 independent per-sector AESA electronic scanning beams.
 */
export function computeAcnSectorSweepState(
  acnHeadingDeg: number,
  simTimeS: number
): AcnSectorSweepState {
  const headingDeg = Number.isFinite(acnHeadingDeg) ? ((acnHeadingDeg % 360) + 360) % 360 : 0;
  const safeTime = Number.isFinite(simTimeS) && simTimeS >= 0 ? simTimeS : 0;
  const sweepAngleRad = (safeTime * 1.4) % TAU;
  const tailArcRad = (20 * Math.PI) / 180;
  const sectorScanHz = 0.38;

  const wedges: AcnSectorWedgeSpec[] = ACN_SECTOR_PALETTE.map((sec) => {
    const centerDeg = headingDeg + sec.boresightOffsetDeg;
    const startRad = ((centerDeg - 45 - 90) * Math.PI) / 180;
    const endRad = ((centerDeg + 45 - 90) * Math.PI) / 180;
    const midRad = ((centerDeg - 90) * Math.PI) / 180;
    return {
      index: sec.index,
      code: sec.code,
      label: sec.label,
      startRad,
      endRad,
      midRad,
      rgb: sec.rgb,
      hex: sec.hex,
    };
  });

  const sectorSweeps: AcnPerSectorSweep[] = wedges.map((wedge) => {
    const rawPhase = (((safeTime * sectorScanHz + wedge.index * 0.25) % 1) + 1) % 1;
    const direction: 1 | -1 = rawPhase < 0.5 ? 1 : -1;
    const u = rawPhase < 0.5 ? rawPhase * 2 : (1 - rawPhase) * 2;
    const beamAngleRad = wedge.startRad + u * (wedge.endRad - wedge.startRad);
    const tailStartRad =
      direction === 1
        ? Math.max(wedge.startRad, beamAngleRad - tailArcRad)
        : beamAngleRad;
    const tailEndRad =
      direction === 1
        ? beamAngleRad
        : Math.min(wedge.endRad, beamAngleRad + tailArcRad);
    return {
      sectorIndex: wedge.index,
      beamAngleRad,
      tailStartRad,
      tailEndRad,
      direction,
    };
  });

  return {
    headingDeg,
    sweepAngleRad,
    tailArcRad,
    wedges,
    sectorSweeps,
  };
}

function drawAcn4SectorAndSweepOverlay(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  coverageRadiusPx: number,
  viewportW: number,
  viewportH: number,
  acnHeadingDeg: number,
  simTimeS: number,
  activeSectorId: number | null
): void {
  const sweepState = computeAcnSectorSweepState(acnHeadingDeg, simTimeS);
  const wedgeRadiusPx = Math.max(42, coverageRadiusPx);
  const hudRingRadiusPx = Math.max(48, Math.min(wedgeRadiusPx, Math.min(viewportW, viewportH) * 0.43));

  ctx.save();

  // 1. Translucent 4-sector wedges rotated by ACN heading
  for (const wedge of sweepState.wedges) {
    const isServing = activeSectorId === wedge.index;
    const fillAlpha = isServing ? 0.22 : 0.09;
    const [r, g, b] = wedge.rgb;

    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.arc(centerX, centerY, wedgeRadiusPx, wedge.startRad, wedge.endRad);
    ctx.closePath();
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${fillAlpha})`;
    ctx.fill();

    if (isServing) {
      ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, 0.55)`;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  // 2. Thin quadrant divider radials & outer coverage ring
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  for (const wedge of sweepState.wedges) {
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(
      centerX + Math.cos(wedge.startRad) * wedgeRadiusPx,
      centerY + Math.sin(wedge.startRad) * wedgeRadiusPx
    );
    ctx.stroke();
  }
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(centerX, centerY, wedgeRadiusPx, 0, TAU);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.28)';
  ctx.lineWidth = 1.1;
  ctx.stroke();

  if (wedgeRadiusPx > hudRingRadiusPx * 1.15) {
    ctx.beginPath();
    ctx.arc(centerX, centerY, hudRingRadiusPx, 0, TAU);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 3. 4 independent per-sector AESA electronic scanning beams + trailing phosphor wedges
  for (const sweep of sweepState.sectorSweeps) {
    const wedge = sweepState.wedges[sweep.sectorIndex];
    const isServing = activeSectorId === wedge.index;
    const [r, g, b] = wedge.rgb;

    if (sweep.tailEndRad - sweep.tailStartRad > 1e-4) {
      ctx.beginPath();
      ctx.moveTo(centerX, centerY);
      ctx.arc(centerX, centerY, hudRingRadiusPx, sweep.tailStartRad, sweep.tailEndRad);
      ctx.closePath();

      if (typeof ctx.createRadialGradient === 'function') {
        const grad = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, hudRingRadiusPx);
        grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${isServing ? 0.4 : 0.24})`);
        grad.addColorStop(0.65, `rgba(${r}, ${g}, ${b}, ${isServing ? 0.2 : 0.11})`);
        grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, ${isServing ? 0.04 : 0.02})`);
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${isServing ? 0.2 : 0.11})`;
      }
      ctx.fill();
    }

    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(
      centerX + Math.cos(sweep.beamAngleRad) * hudRingRadiusPx,
      centerY + Math.sin(sweep.beamAngleRad) * hudRingRadiusPx
    );
    ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${isServing ? 0.96 : 0.78})`;
    ctx.lineWidth = isServing ? 1.9 : 1.4;
    ctx.stroke();
  }

  // 4. Compact FWD / STBD / AFT / PORT sector labels inside the scope
  const labelR = Math.max(30, hudRingRadiusPx * 0.72);
  ctx.font = `600 10px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const wedge of sweepState.wedges) {
    const lx = centerX + Math.cos(wedge.midRad) * labelR;
    const ly = centerY + Math.sin(wedge.midRad) * labelR;
    if (lx < 16 || lx > viewportW - 16 || ly < 16 || ly > viewportH - 16) continue;
    const isServing = activeSectorId === wedge.index;
    const [r, g, b] = wedge.rgb;
    ctx.fillStyle = isServing ? `rgba(${r}, ${g}, ${b}, 0.98)` : `rgba(${r}, ${g}, ${b}, 0.72)`;
    ctx.fillText(wedge.label, lx, ly);
  }

  ctx.restore();
}

function drawAcnTrajectoryTrack2d(
  ctx: CanvasRenderingContext2D,
  worldToScreenFn: (xM: number, yM: number) => RadarPoint2D,
  flightPath: ReadonlyArray<readonly [number, number]> | undefined,
  trajectoryConfig: {
    readonly trajectory_mode?: string;
    readonly center_x_m?: number;
    readonly center_y_m?: number;
    readonly orbit_a_m?: number;
    readonly orbit_b_m?: number;
    readonly orbit_rotation_deg?: number;
    readonly waypoints?: ReadonlyArray<{ readonly x_m: number; readonly y_m: number }>;
  } | null | undefined,
  accentColor: string
): void {
  const pts: Array<{ xM: number; yM: number }> = [];
  if (Array.isArray(flightPath) && flightPath.length >= 2) {
    for (const p of flightPath) {
      if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
        pts.push({ xM: p[0], yM: p[1] });
      }
    }
  } else if (trajectoryConfig?.trajectory_mode === 'waypoints' && Array.isArray(trajectoryConfig.waypoints)) {
    for (const wp of trajectoryConfig.waypoints) {
      if (Number.isFinite(wp.x_m) && Number.isFinite(wp.y_m)) {
        pts.push({ xM: wp.x_m, yM: wp.y_m });
      }
    }
  } else {
    const mode = String(trajectoryConfig?.trajectory_mode ?? 'ellipse').toLowerCase();
    if (mode === 'ellipse' || mode === 'elliptical') {
      const cx = Number.isFinite(trajectoryConfig?.center_x_m) ? Number(trajectoryConfig?.center_x_m) : 0;
      const cy = Number.isFinite(trajectoryConfig?.center_y_m) ? Number(trajectoryConfig?.center_y_m) : 0;
      const a = Number.isFinite(trajectoryConfig?.orbit_a_m) && Number(trajectoryConfig?.orbit_a_m) > 0
        ? Number(trajectoryConfig?.orbit_a_m)
        : 20000;
      const b = Number.isFinite(trajectoryConfig?.orbit_b_m) && Number(trajectoryConfig?.orbit_b_m) > 0
        ? Number(trajectoryConfig?.orbit_b_m)
        : 10000;
      const rotDeg = Number.isFinite(trajectoryConfig?.orbit_rotation_deg) ? Number(trajectoryConfig?.orbit_rotation_deg) : 35;
      const phi = (rotDeg * Math.PI) / 180;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);
      const segments = 64;
      for (let i = 0; i < segments; i++) {
        const theta = (i / segments) * TAU;
        const xr = a * Math.cos(theta);
        const yr = b * Math.sin(theta);
        pts.push({
          xM: cx + xr * cosPhi - yr * sinPhi,
          yM: cy + xr * sinPhi + yr * cosPhi,
        });
      }
    }
  }

  if (pts.length < 2) return;

  ctx.save();
  ctx.strokeStyle = accentColor;
  ctx.globalAlpha = 0.42;
  ctx.lineWidth = 1.25;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  const p0 = worldToScreenFn(pts[0].xM, pts[0].yM);
  ctx.moveTo(p0.x, p0.y);
  for (let i = 1; i < pts.length; i++) {
    const p = worldToScreenFn(pts[i].xM, pts[i].yM);
    ctx.lineTo(p.x, p.y);
  }
  ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

function formatNodeRadarCallout(nodeId: number, callsign?: string | null, teamName?: string | null): string {
  const baseTag = formatRadarNodeTag(nodeId, callsign);
  if (typeof teamName !== 'string' || !teamName.trim()) return baseTag;
  const trimmed = teamName.trim();
  const shortWord = trimmed.split(/\s+/)[0] || trimmed;
  const badge = shortWord.length > 10 ? shortWord.slice(0, 10) : shortWord;
  return `${baseTag} [${badge}]`;
}

const BIOME_AO_LABELS: Readonly<Record<string, string>> = Object.freeze({
  alpine_mountain: 'LADAKH AO',
  arid_desert: 'THAR DESERT AO',
  open_plains: 'OPEN PLAINS AO',
  tropical_jungle: 'JUNGLE AO',
  maritime_littoral: 'LITTORAL AO',
});

function resolveActiveAoLabel(activeBounds: any, telemetry: any): string {
  const biomeId = telemetry?.biome_id ?? activeBounds?.biomeId;
  if (typeof biomeId === 'string' && BIOME_AO_LABELS[biomeId]) {
    return BIOME_AO_LABELS[biomeId];
  }
  const rawTileName =
    typeof activeBounds?.tileName === 'string' && activeBounds.tileName.trim()
      ? activeBounds.tileName.trim().replace(/_/g, ' ').toUpperCase()
      : '';
  if (rawTileName) {
    return rawTileName.endsWith('AO') ? rawTileName : `${rawTileName} AO`;
  }
  return 'THEATER AO';
}

// ============================================================================
// Pure Coordinate Transforms
// ============================================================================

/**
 * Computes radar canvas projection center and scale factor.
 */
export function getRadarGeometry(w: number, h: number, rangeM: number): {
  centerX: number;
  centerY: number;
  scale: number;
} {
  const centerX = w / 2;
  const centerY = h / 2;
  const validRange = Number.isFinite(rangeM) && rangeM > 0 ? rangeM : 60000;
  const scale = (Math.min(centerX, centerY) * 0.94) / validRange;
  return { centerX, centerY, scale };
}

/**
 * Projects local ENU coordinates (meters) to radar canvas screen pixels,
 * supporting clockwise map camera bearing rotation (`bearingDeg`, matching MapLibre).
 */
export function worldEnuToRadarCanvas(
  xM: number,
  yM: number,
  viewport: RadarViewport
): RadarPoint2D {
  const g = getRadarGeometry(viewport.width, viewport.height, viewport.rangeM);
  const panX = viewport.panOffsetX_m ?? 0;
  const panY = viewport.panOffsetY_m ?? 0;
  const dx = xM - panX;
  const dy = yM - panY;
  const bearingDeg = viewport.bearingDeg ?? 0;
  if (!Number.isFinite(bearingDeg) || Math.abs(bearingDeg) < 1e-9) {
    return {
      x: g.centerX + dx * g.scale,
      y: g.centerY - dy * g.scale,
    };
  }
  const rad = (bearingDeg * Math.PI) / 180;
  const cosB = Math.cos(rad);
  const sinB = Math.sin(rad);
  const rx = dx * cosB - dy * sinB;
  const ry = dx * sinB + dy * cosB;
  return {
    x: g.centerX + rx * g.scale,
    y: g.centerY - ry * g.scale,
  };
}

/**
 * Un-projects radar canvas screen pixels to local ENU coordinates (meters),
 * exact inverse of `worldEnuToRadarCanvas` for any `bearingDeg`.
 */
export function radarCanvasToWorldEnu(
  canvasX: number,
  canvasY: number,
  viewport: RadarViewport
): RadarWorldPoint2D {
  const g = getRadarGeometry(viewport.width, viewport.height, viewport.rangeM);
  const panX = viewport.panOffsetX_m ?? 0;
  const panY = viewport.panOffsetY_m ?? 0;
  const rx = (canvasX - g.centerX) / g.scale;
  const ry = (g.centerY - canvasY) / g.scale;
  const bearingDeg = viewport.bearingDeg ?? 0;
  if (!Number.isFinite(bearingDeg) || Math.abs(bearingDeg) < 1e-9) {
    return {
      xM: rx + panX,
      yM: ry + panY,
    };
  }
  const rad = (bearingDeg * Math.PI) / 180;
  const cosB = Math.cos(rad);
  const sinB = Math.sin(rad);
  const dx = rx * cosB + ry * sinB;
  const dy = -rx * sinB + ry * cosB;
  return {
    xM: panX + dx,
    yM: panY + dy,
  };
}

const VIEWSHED_NUM_AZIMUTHS = 36;
const VIEWSHED_NUM_RANGES = 16;
const VIEWSHED_R_MIN_M = 1500;
const VIEWSHED_R_STEP_M = 1500;

function sinrDbToHeatmapFill(sinrDb: number): string {
  if (!Number.isFinite(sinrDb) || sinrDb < -1.5) return 'rgba(224, 83, 71, 0.34)';
  if (sinrDb < 4.0) return 'rgba(217, 119, 54, 0.34)';
  if (sinrDb < 10.0) return 'rgba(233, 196, 106, 0.34)';
  if (sinrDb < 16.0) return 'rgba(56, 189, 248, 0.34)';
  return 'rgba(82, 183, 136, 0.36)';
}

/**
 * Renders the live 36×16 polar X-Band SINR viewshed grid around the ACN in
 * BOTH 2D Radar and Geo (MapLibre) modes using a unified ENU projection seam.
 */
function drawPolarSinrViewshedOverlay(
  ctx: CanvasRenderingContext2D,
  grid: ArrayLike<number> | null | undefined,
  acnX: number,
  acnY: number,
  project: (xM: number, yM: number) => RadarPoint2D
): void {
  if (!grid || grid.length < VIEWSHED_NUM_AZIMUTHS * VIEWSHED_NUM_RANGES) return;
  if (!Number.isFinite(acnX) || !Number.isFinite(acnY)) return;

  ctx.save();
  const azStepDeg = 360 / VIEWSHED_NUM_AZIMUTHS;
  for (let a = 0; a < VIEWSHED_NUM_AZIMUTHS; a++) {
    const az0Rad = ((a * azStepDeg - azStepDeg * 0.5) * Math.PI) / 180;
    const az1Rad = ((a * azStepDeg + azStepDeg * 0.5) * Math.PI) / 180;
    const sin0 = Math.sin(az0Rad);
    const cos0 = Math.cos(az0Rad);
    const sin1 = Math.sin(az1Rad);
    const cos1 = Math.cos(az1Rad);

    for (let r = 0; r < VIEWSHED_NUM_RANGES; r++) {
      const sinrDb = grid[a * VIEWSHED_NUM_RANGES + r];
      if (!Number.isFinite(sinrDb) || sinrDb <= -95) continue;

      const rInner = r === 0 ? 0 : VIEWSHED_R_MIN_M + (r - 1) * VIEWSHED_R_STEP_M;
      const rOuter = VIEWSHED_R_MIN_M + r * VIEWSHED_R_STEP_M;

      const p00 = project(acnX + rInner * sin0, acnY + rInner * cos0);
      const p10 = project(acnX + rOuter * sin0, acnY + rOuter * cos0);
      const p11 = project(acnX + rOuter * sin1, acnY + rOuter * cos1);
      const p01 = project(acnX + rInner * sin1, acnY + rInner * cos1);

      ctx.fillStyle = sinrDbToHeatmapFill(sinrDb);
      ctx.beginPath();
      ctx.moveTo(p00.x, p00.y);
      ctx.lineTo(p10.x, p10.y);
      ctx.lineTo(p11.x, p11.y);
      ctx.lineTo(p01.x, p01.y);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}

// ============================================================================
// Pure Obstacle & Hit-Testing Utilities
// ============================================================================

/**
 * Calculates geometric endpoints and center for an obstacle.
 */
export function getObstacleEndpoints(obs: any): ObstacleEndpoints | null {
  if (!obs) return null;
  const cx = Number(obs.xM ?? obs.x_m ?? 0);
  const cy = Number(obs.yM ?? obs.y_m ?? 0);
  if (obs.shape === 'cone') {
    const r = Number(obs.radiusM ?? obs.radius_m ?? 100);
    return {
      v1: { x: cx - r, y: cy },
      v2: { x: cx + r, y: cy },
      center: { x: cx, y: cy },
      lengthM: r * 2,
      heightM: Number(obs.heightM ?? obs.height_m ?? 120),
      shape: 'peak',
      material: 'granite',
    };
  }
  const w = Number(obs.widthM ?? obs.width_m ?? 40);
  const d = Number(obs.depthM ?? obs.depth_m ?? 500);
  const rotRad = ((Number(obs.rotationDeg ?? obs.rotation_deg ?? 0)) * Math.PI) / 180.0;
  const len = Math.max(w, d);
  const halfL = len * 0.5;
  let nx = 0;
  let ny = 0;
  if (d >= w) {
    nx = -Math.sin(rotRad);
    ny = Math.cos(rotRad);
  } else {
    nx = Math.cos(rotRad);
    ny = Math.sin(rotRad);
  }
  return {
    v1: { x: cx - nx * halfL, y: cy - ny * halfL },
    v2: { x: cx + nx * halfL, y: cy + ny * halfL },
    center: { x: cx, y: cy },
    lengthM: len,
    heightM: Number(obs.heightM ?? obs.height_m ?? 120),
    shape: obs.shape || 'wall',
    material: 'granite',
  };
}

/**
 * Tests if screen coordinate hit an obstacle handle (V1, V2, or CENTER).
 */
export function findCadObstacleHandleHit(
  px: number,
  py: number,
  viewport: RadarViewport,
  targetObs: any,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): { handle: string; obstacle: any } | null {
  if (!targetObs) return null;
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  const ep = getObstacleEndpoints(targetObs);
  if (!ep) return null;

  const p1 = project(ep.v1.x, ep.v1.y);
  const p2 = project(ep.v2.x, ep.v2.y);
  const pc = project(ep.center.x, ep.center.y);
  const hitDistPx = 14;

  if (p1 && Math.hypot(px - p1.x, py - p1.y) <= hitDistPx) {
    return { handle: 'V1', obstacle: targetObs };
  }
  if (p2 && Math.hypot(px - p2.x, py - p2.y) <= hitDistPx) {
    return { handle: 'V2', obstacle: targetObs };
  }
  if (pc && Math.hypot(px - pc.x, py - pc.y) <= hitDistPx) {
    return { handle: 'CENTER', obstacle: targetObs };
  }
  return null;
}

/**
 * Tests if screen coordinate hit an Area of Operations (AO) swath corner.
 */
export function findAoSwathCornerHit(
  px: number,
  py: number,
  viewport: RadarViewport,
  box: { x1: number; y1: number; x2: number; y2: number } | null,
  thresholdPx = 14,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): string | null {
  if (!box) return null;
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  const minX = Math.min(box.x1, box.x2);
  const maxX = Math.max(box.x1, box.x2);
  const minY = Math.min(box.y1, box.y2);
  const maxY = Math.max(box.y1, box.y2);

  const corners: Array<{ id: string; p: RadarPoint2D }> = [
    { id: 'NW', p: project(minX, maxY) },
    { id: 'NE', p: project(maxX, maxY) },
    { id: 'SW', p: project(minX, minY) },
    { id: 'SE', p: project(maxX, minY) },
  ];

  for (const c of corners) {
    if (c.p && Math.hypot(px - c.p.x, py - c.p.y) <= thresholdPx) {
      return c.id;
    }
  }
  return null;
}

/**
 * Hit-test links between primary ACN and ground nodes.
 */
export function hitTestRadarLink(
  px: number,
  py: number,
  viewport: RadarViewport,
  acnPosWorld: { x: number; y: number },
  nodes: ReadonlyArray<{ nodeId: number; posX: number; posY: number }>,
  radiusPx = 6
): { nodeId: number; distance: number } | null {
  if (!acnPosWorld || !Number.isFinite(acnPosWorld.x) || !Number.isFinite(acnPosWorld.y)) {
    return null;
  }
  const a = worldEnuToRadarCanvas(acnPosWorld.x, acnPosWorld.y, viewport);
  let bestNode: number | null = null;
  let bestDistance = radiusPx;

  for (const node of nodes) {
    const b = worldEnuToRadarCanvas(node.posX, node.posY, viewport);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const denominator = dx * dx + dy * dy;
    const t = denominator ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / denominator)) : 0;
    const distance = Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestNode = node.nodeId;
    }
  }

  return bestNode !== null ? { nodeId: bestNode, distance: bestDistance } : null;
}

/**
 * Hit-test ground nodes on radar canvas.
 */
export function hitTestRadarNode(
  px: number,
  py: number,
  viewport: RadarViewport,
  nodes: ReadonlyArray<{ nodeId: number; posX: number; posY: number }>,
  radiusPx = 14
): { nodeId: number; distance: number } | null {
  let bestNode: number | null = null;
  let bestDistance = radiusPx;

  for (const node of nodes) {
    const sp = worldEnuToRadarCanvas(node.posX, node.posY, viewport);
    const dist = Math.hypot(px - sp.x, py - sp.y);
    if (dist < bestDistance) {
      bestDistance = dist;
      bestNode = node.nodeId;
    }
  }

  return bestNode !== null ? { nodeId: bestNode, distance: bestDistance } : null;
}

// ============================================================================
// Precision Overlay Renderers
// ============================================================================

export function renderPrecisionCadObstacleOverlay(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tbState: any,
  viewport: RadarViewport,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): void {
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  renderCadBarrierOverlay(ctx, w, h, tbState, viewport, project);
}

export function renderGeodeticRulerOverlay(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tbState: any,
  viewport: RadarViewport,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): void {
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  renderAutoCadRulerOverlay(ctx, w, h, tbState, viewport, project);
}

export function renderPrecisionCursorProbeOverlay(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tbState: any,
  viewport: RadarViewport,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): void {
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  renderRfFieldProbeOverlay(ctx, w, h, tbState, viewport, project);
}

export function renderPrecisionAoSwathOverlay(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tbState: any,
  viewport: RadarViewport,
  projectFn?: (xM: number, yM: number) => RadarPoint2D
): void {
  const project = projectFn || ((xM: number, yM: number) => worldEnuToRadarCanvas(xM, yM, viewport));
  renderQgisAoSwathOverlay(ctx, w, h, tbState, viewport, project);
}

// ============================================================================
// Factory: createRadar2dRenderer
// ============================================================================

function drawTacticalEquipmentOverlays(
  ctx: CanvasRenderingContext2D,
  equipment: readonly any[],
  worldToScreen: (xM: number, yM: number) => RadarPoint2D,
  acnPosWorld: { x: number; y: number },
  scale: number,
  sweepTimeS: number,
  labelPlacer: CanvasLabelPlacer | null
): void {
  if (!equipment || equipment.length === 0) return;
  const pulse = (Math.max(0, sweepTimeS) * 0.85) % 1.0;

  ctx.save();
  for (let i = 0; i < equipment.length; i++) {
    const eq = equipment[i];
    if (!eq || !Number.isFinite(eq.x_m) || !Number.isFinite(eq.y_m)) continue;
    const pt = worldToScreen(eq.x_m, eq.y_m);
    const active = eq.enabled !== false;
    const alphaScale = active ? 1.0 : 0.35;
    const rawRadiusPx = (Number.isFinite(eq.effective_radius_m) ? eq.effective_radius_m : 4500) * scale;
    const ringPx = Math.max(16, Math.min(90, rawRadiusPx));

    if (eq.type === 'barrage_jammer' || eq.type === 'spot_jammer') {
      // Pulsing red interference rings + diamond (JMR)
      if (active) {
        const pulseR = ringPx * (0.35 + 0.65 * pulse);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pulseR, 0, TAU);
        ctx.strokeStyle = `rgba(239, 68, 68, ${(1 - pulse) * 0.65})`;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, ringPx, 0, TAU);
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.42 * alphaScale})`;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      if (eq.type === 'spot_jammer') {
        const aimDeg = typeof eq.azimuth_deg === 'number' && Number.isFinite(eq.azimuth_deg)
          ? eq.azimuth_deg
          : (((Math.atan2(acnPosWorld.x - eq.x_m, acnPosWorld.y - eq.y_m) * 180) / Math.PI) + 360) % 360;
        const bwRad = ((typeof eq.beamwidth_deg === 'number' ? eq.beamwidth_deg : 35) * Math.PI) / 180;
        const aimCanvasRad = ((aimDeg - 90) * Math.PI) / 180;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        ctx.arc(pt.x, pt.y, ringPx * 1.15, aimCanvasRad - bwRad * 0.5, aimCanvasRad + bwRad * 0.5);
        ctx.closePath();
        ctx.fillStyle = `rgba(239, 68, 68, ${0.18 * alphaScale})`;
        ctx.fill();
      }

      ctx.fillStyle = active ? '#ef4444' : '#7f1d1d';
      ctx.strokeStyle = '#090b10';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y - 7);
      ctx.lineTo(pt.x + 7, pt.y);
      ctx.lineTo(pt.x, pt.y + 7);
      ctx.lineTo(pt.x - 7, pt.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      const tag = eq.type === 'spot_jammer' ? 'JMR-S' : 'JMR';
      ctx.font = `bold 10px ${MONO}`;
      const tagW = Math.max(24, ctx.measureText(tag).width || tag.length * 6.5);
      const placed = labelPlacer
        ? labelPlacer.placeLabel(pt.x + 9, pt.y - 10, tagW, 12, pt.x, pt.y)
        : { x: pt.x + 9, y: pt.y - 10 };
      ctx.fillStyle = `rgba(248, 113, 113, ${alphaScale})`;
      ctx.fillText(tag, placed.x, placed.y + 10);
    } else if (eq.type === 'relay_mast') {
      // Emerald mast + halo (RLY)
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, ringPx, 0, TAU);
      ctx.strokeStyle = `rgba(16, 185, 129, ${0.32 * alphaScale})`;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 11, 0, TAU);
      ctx.fillStyle = `rgba(16, 185, 129, ${0.22 * alphaScale})`;
      ctx.fill();

      ctx.strokeStyle = active ? '#10b981' : '#065f46';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y - 8);
      ctx.lineTo(pt.x, pt.y + 7);
      ctx.moveTo(pt.x - 5, pt.y - 4);
      ctx.lineTo(pt.x + 5, pt.y - 4);
      ctx.moveTo(pt.x - 4, pt.y + 7);
      ctx.lineTo(pt.x + 4, pt.y + 7);
      ctx.stroke();

      const tag = 'RLY';
      ctx.font = `bold 10px ${MONO}`;
      const tagW = Math.max(24, ctx.measureText(tag).width || 24);
      const placed = labelPlacer
        ? labelPlacer.placeLabel(pt.x + 9, pt.y - 10, tagW, 12, pt.x, pt.y)
        : { x: pt.x + 9, y: pt.y - 10 };
      ctx.fillStyle = `rgba(52, 211, 153, ${alphaScale})`;
      ctx.fillText(tag, placed.x, placed.y + 10);
    } else if (eq.type === 'esm_sensor') {
      // Amber intercept sector (ESM)
      const sweepCenter = ((sweepTimeS * 0.7) % TAU) - Math.PI / 2;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.arc(pt.x, pt.y, ringPx * 0.9, sweepCenter - 0.55, sweepCenter + 0.55);
      ctx.closePath();
      ctx.fillStyle = eq.intercept_detected
        ? `rgba(245, 158, 11, ${0.28 * alphaScale})`
        : `rgba(245, 158, 11, ${0.14 * alphaScale})`;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, ringPx * 0.9, 0, TAU);
      ctx.strokeStyle = `rgba(245, 158, 11, ${0.4 * alphaScale})`;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([2, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = active ? '#f59e0b' : '#78350f';
      ctx.strokeStyle = '#090b10';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 5.5, 0, TAU);
      ctx.fill();
      ctx.stroke();

      const tag = eq.intercept_detected ? 'ESM*' : 'ESM';
      ctx.font = `bold 10px ${MONO}`;
      const tagW = Math.max(24, ctx.measureText(tag).width || 24);
      const placed = labelPlacer
        ? labelPlacer.placeLabel(pt.x + 9, pt.y - 10, tagW, 12, pt.x, pt.y)
        : { x: pt.x + 9, y: pt.y - 10 };
      ctx.fillStyle = `rgba(251, 191, 36, ${alphaScale})`;
      ctx.fillText(tag, placed.x, placed.y + 10);
    }
  }
  ctx.restore();
}

export function createRadar2dRenderer(deps: Radar2dRendererDeps) {
  let activeLabelPlacer: CanvasLabelPlacer | null = null;
  let staticBgCanvas: HTMLCanvasElement | null = null;
  let staticBgCtx: CanvasRenderingContext2D | null = null;
  let staticCacheKey = '';
  let staticCacheHits = 0;
  let staticCacheMisses = 0;
  let staticTileRevision = 0;
  let backdropRefRevision = 0;
  let lastBackdropRef: HTMLCanvasElement | null = null;
  let vsCanvasRefRevision = 0;
  let lastVsCanvasRef: HTMLCanvasElement | null = null;

  const getViewport = (w: number, h: number): RadarViewport => {
    const pan = deps.getPanOffset();
    const rawBearing = deps.getBearingDeg?.() ?? 0;
    return {
      width: w,
      height: h,
      rangeM: deps.getRangeM(),
      panOffsetX_m: pan.xM,
      panOffsetY_m: pan.yM,
      bearingDeg: Number.isFinite(rawBearing) ? rawBearing : 0,
    };
  };

  const worldToScreen = (xM: number, yM: number, w?: number, h?: number): RadarPoint2D => {
    const width = w ?? (deps.canvas.parentElement?.clientWidth || deps.canvas.width || 600);
    const height = h ?? (deps.canvas.parentElement?.clientHeight || deps.canvas.height || 500);
    return worldEnuToRadarCanvas(xM, yM, getViewport(width, height));
  };

  const screenToWorld = (px: number, py: number, w?: number, h?: number): RadarWorldPoint2D => {
    const width = w ?? (deps.canvas.parentElement?.clientWidth || deps.canvas.width || 600);
    const height = h ?? (deps.canvas.parentElement?.clientHeight || deps.canvas.height || 500);
    return radarCanvasToWorldEnu(px, py, getViewport(width, height));
  };

  const renderRadar = () => {
    const cvs = deps.canvas;
    const nodeMarkerLayer = deps.getNodeMarkerLayer?.() ?? null;
    if (!cvs || deps.getStageViewMode() === '3d') {
      nodeMarkerLayer?.hide();
      return;
    }

    const w = cvs.parentElement?.clientWidth || cvs.width || 600;
    const h = cvs.parentElement?.clientHeight || cvs.height || 500;
    if (w <= 0 || h <= 0) return;

    const ctx = deps.ctx;
    ctx.clearRect(0, 0, w, h);

    const vp = getViewport(w, h);

    // In MapLibre Geo mode, MapLibre renders the geographic world basemap, DEM, links,
    // nodes, and ACN natively. Keep radar-canvas transparent and draw parity tactical overlays
    // (SINR viewshed, ACN 4-sector scanning overlay, deployed equipment markers, and CAD tools)
    // projected through MapLibre's live camera.
    if (deps.getTerrainMapMode() === 'maplibre') {
      nodeMarkerLayer?.hide();
      const proj = deps.projectEnuToScreen;
      if (proj) {
        const safeProj = (xM: number, yM: number): RadarPoint2D => proj(xM, yM) ?? { x: -1e6, y: -1e6 };
        const focusCtx = deps.getContextualMapContext();
        const mapLayers = deps.getMapLayerRegistry();
        const isHist = Boolean(deps.getHistoricalSnapshot());
        const histSnap = isHist ? deps.getHistoricalSnapshot() : null;
        const liveTelemetry = deps.getLatestTelemetry();
        const acnPosWorld = histSnap
          ? { x: histSnap.acn.posX, y: histSnap.acn.posY }
          : { x: liveTelemetry?.acn_telemetry?.pos_x ?? 0, y: liveTelemetry?.acn_telemetry?.pos_y ?? 0 };

        // 1. Live Polar SINR Viewshed Heatmap (when enabled via SINR Map button)
        if (
          deps.getViewshedHeatmapEnabled?.() &&
          liveTelemetry?.viewshed_sinr_grid &&
          Number.isFinite(acnPosWorld.x) &&
          Number.isFinite(acnPosWorld.y)
        ) {
          drawPolarSinrViewshedOverlay(
            ctx,
            liveTelemetry.viewshed_sinr_grid,
            acnPosWorld.x,
            acnPosWorld.y,
            safeProj
          );
        }

        // 2. ACN 4-Sector Scanning Overlay & Rotating AESA Beams
        const visAcnSectors = mapLayers?.getEffectiveVisibility('rf.acnSectors', focusCtx) ?? true;
        if (visAcnSectors && Number.isFinite(acnPosWorld.x) && Number.isFinite(acnPosWorld.y)) {
          const acnPt = proj(acnPosWorld.x, acnPosWorld.y);
          if (acnPt) {
            const rawHeadingDeg = histSnap?.acn_heading_deg ?? liveTelemetry?.acn_heading_deg;
            const rawHeadingRad = histSnap?.acn?.headingRad ?? liveTelemetry?.acn_telemetry?.heading_rad;
            const headingDeg =
              typeof rawHeadingDeg === 'number' && Number.isFinite(rawHeadingDeg)
                ? rawHeadingDeg
                : typeof rawHeadingRad === 'number' && Number.isFinite(rawHeadingRad)
                  ? ((Math.PI / 2 - rawHeadingRad) * 180) / Math.PI
                  : 0;
            const mapBearingDeg = deps.getMapBearingDeg?.() ?? 0;
            const covKm = Number(
              histSnap?.acn?.coverageRadiusKm ?? liveTelemetry?.acn_telemetry?.coverage_radius_km ?? 35
            );
            const covRadiusM = Number.isFinite(covKm) && covKm > 0 ? covKm * 1000 : 35000;
            const edgePt = proj(acnPosWorld.x + covRadiusM, acnPosWorld.y);
            const covRadiusPx = edgePt
              ? Math.hypot(edgePt.x - acnPt.x, edgePt.y - acnPt.y)
              : Math.min(w, h) * 0.28;
            const sweepTimeS =
              deps.getSweepTimeS?.() ??
              Number(histSnap?.simulationTimeS ?? liveTelemetry?.sim_time_s ?? 0);
            const selectedNodeId = deps.getSelectedNodeId();
            const liveNodes = liveTelemetry?.nodes_telemetry || [];
            const selNodeObj = liveNodes.find((n: any) => String(n.node_id) === String(selectedNodeId));
            const rawSector =
              selNodeObj?.active_sector ?? selNodeObj?.serving_sector ?? selNodeObj?.active_sector_id;
            const activeSectorId =
              typeof rawSector === 'number' && Number.isFinite(rawSector) ? rawSector : null;

            drawAcn4SectorAndSweepOverlay(
              ctx,
              acnPt.x,
              acnPt.y,
              covRadiusPx,
              w,
              h,
              headingDeg - mapBearingDeg,
              sweepTimeS,
              activeSectorId
            );
          }
        }

        // 3. Deployed Tactical RF Equipment Markers (Jammers, Relay Masts, ESM Sensors)
        if (!histSnap && Array.isArray(liveTelemetry?.tactical_equipment) && liveTelemetry.tactical_equipment.length > 0) {
          const eqPlacer = createLabelPlacer(w, h, 4, 3);
          eqPlacer.reserveRect(0, 0, 48, h);
          eqPlacer.reserveRect(Math.max(0, w - 96), 0, 96, 118);
          eqPlacer.reserveRect(44, Math.max(0, h - 46), Math.max(0, w - 52), 46);
          const refPtA = proj(acnPosWorld.x, acnPosWorld.y);
          const refPtB = proj(acnPosWorld.x + 1000, acnPosWorld.y);
          const scalePxPerM =
            refPtA && refPtB ? Math.max(1e-5, Math.hypot(refPtB.x - refPtA.x, refPtB.y - refPtA.y) / 1000) : 0.005;
          const eqSweepTimeS = deps.getSweepTimeS?.() ?? Number(liveTelemetry?.sim_time_s ?? 0);
          drawTacticalEquipmentOverlays(
            ctx,
            liveTelemetry.tactical_equipment,
            safeProj,
            acnPosWorld,
            scalePxPerM,
            eqSweepTimeS,
            eqPlacer
          );
        }

        // 4. Precision CAD Tool Overlays
        const tbState = deps.getToolboxState();
        renderGeodeticRulerOverlay(ctx, w, h, tbState, vp, safeProj);
        renderPrecisionCursorProbeOverlay(ctx, w, h, tbState, vp, safeProj);
        renderPrecisionAoSwathOverlay(ctx, w, h, tbState, vp, safeProj);
        renderPrecisionCadObstacleOverlay(ctx, w, h, tbState, vp, safeProj);
      }
      return;
    }

    const geometry = getRadarGeometry(w, h, vp.rangeM);
    const focusCtx = deps.getContextualMapContext();
    const mapLayers = deps.getMapLayerRegistry();
    const palette = getLatticeCanvasPalette();

    // 1–4. Cached static background layer (substrate, world tiles, DEM hillshade/slope/ridge, probe heatmap, cartography/MGRS)
    const visTerrainDem = mapLayers?.getEffectiveVisibility('base.terrainDem', focusCtx) ?? true;
    const opTerrainDem = mapLayers?.getLayerOpacity('base.terrainDem') ?? 0.8;
    const backdropMode = deps.getBackdropMode();
    const activeBackdrop = backdropMode !== 'relief' ? deps.getBackdropCanvas() : deps.getHillshadeCanvas();
    const terrainMode = deps.getTerrainMode?.() ?? '';
    const isSatelliteTerrainMode = terrainMode === 'real';
    const worldTileLayer = deps.getWorldTileLayer?.() ?? null;
    const visDemBoundary = mapLayers?.getEffectiveVisibility('base.demBoundary', focusCtx) ?? true;
    const rawTbState = deps.getToolboxState() || {};
    const vsRes = rawTbState.viewshedResult;
    const vsCanvas = rawTbState.viewshedCanvas as HTMLCanvasElement | null | undefined;
    const hmCfg = rawTbState.probeHeatmapConfig;
    const hmEnabled = hmCfg ? hmCfg.enabled !== false : true;
    const showProbeHm =
      rawTbState.activeMode === 'probe' ||
      rawTbState.activeMode === 'dem' ||
      rawTbState.toolMode === 'probe';

    if (activeBackdrop !== lastBackdropRef) {
      lastBackdropRef = activeBackdrop;
      backdropRefRevision++;
    }
    if ((vsCanvas ?? null) !== lastVsCanvasRef) {
      lastVsCanvasRef = vsCanvas ?? null;
      vsCanvasRefRevision++;
    }

    const activeBoundsForCarto = deps.getActiveTerrainBounds() as any;
    const activeTelForCarto = deps.getLatestTelemetry();
    const activeBiomeIdForCarto = (activeTelForCarto?.biome_id ?? activeBoundsForCarto?.biomeId) as BiomeId | undefined;
    const panOffset = deps.getPanOffset();
    const mgrsActive = deps.isMgrsGridActive();
    const dpr =
      typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const tileLoadGen = worldTileLayer?.getLoadGeneration?.() ?? 0;
    const tileLoadedCnt = worldTileLayer?.getLoadedTileCount?.() ?? 0;
    const airGap = worldTileLayer?.isAirGapOfflineOnly?.() ?? false;
    const hasPmtiles = worldTileLayer?.hasOfflinePmtilesArchive?.() ? 1 : 0;
    const nativeMaxZoom = worldTileLayer?.getActiveNativeMaxZoom?.() ?? 15;
    const boundsSig = activeBoundsForCarto
      ? `${activeBoundsForCarto.centerLatDeg ?? ''},${activeBoundsForCarto.centerLonDeg ?? ''},${activeBoundsForCarto.minX ?? ''},${activeBoundsForCarto.maxX ?? ''},${activeBoundsForCarto.minY ?? ''},${activeBoundsForCarto.maxY ?? ''},${activeBoundsForCarto.halfWidthM ?? ''},${activeBoundsForCarto.halfHeightM ?? ''}`
      : '';
    const probeHmSig =
      showProbeHm && hmEnabled && vsCanvas && vsRes?.isSiteWithinCoverage && Number.isFinite(vsRes.radiusM)
        ? `${vsCanvasRefRevision}:${vsRes.siteXM}:${vsRes.siteYM}:${vsRes.radiusM}:${Number(vsRes.clearPct ?? 0).toFixed(2)}:${Number(vsRes.shadowPct ?? 0).toFixed(2)}:${hmCfg?.mode ?? ''}:${hmCfg?.palette ?? ''}:${hmCfg?.opacity ?? ''}:${hmCfg?.showContours ?? ''}`
        : 'none';
    const bearingDeg = vp.bearingDeg ?? 0;
    const bearingRad = (bearingDeg * Math.PI) / 180;
    const isRotated = Math.abs(bearingDeg) > 1e-4;
    const nextStaticKey = [
      w,
      h,
      dpr,
      vp.rangeM,
      panOffset.xM,
      panOffset.yM,
      bearingDeg.toFixed(2),
      activeBiomeIdForCarto ?? '',
      terrainMode,
      backdropMode,
      backdropRefRevision,
      boundsSig,
      staticTileRevision,
      tileLoadGen,
      tileLoadedCnt,
      airGap ? 1 : 0,
      hasPmtiles,
      nativeMaxZoom,
      visTerrainDem ? 1 : 0,
      opTerrainDem,
      visDemBoundary ? 1 : 0,
      mgrsActive ? 1 : 0,
      palette.voidBg,
      probeHmSig,
    ].join('|');

    const renderStaticLayerInto = (bgCtx: CanvasRenderingContext2D): void => {
      // 1. Base substrate
      bgCtx.fillStyle = palette.voidBg;
      bgCtx.fillRect(0, 0, w, h);

      // 2. Terrain DEM bounds & exterior world satellite basemap (rotated cleanly around center when bearingDeg != 0)
      bgCtx.save();
      if (isRotated) {
        bgCtx.translate(w * 0.5, h * 0.5);
        bgCtx.rotate(-bearingRad);
        bgCtx.translate(-w * 0.5, -h * 0.5);
      }

      const terrainBounds = (activeBackdrop && visTerrainDem)
        ? computeTerrainScreenBounds(
            deps.getActiveTerrainBounds(),
            300000,
            geometry,
            panOffset
          )
        : null;

      if ((isSatelliteTerrainMode || hasPmtiles || airGap) && worldTileLayer) {
        const diag = Math.ceil(Math.hypot(w, h));
        const padX = isRotated ? Math.ceil((diag - w) * 0.5) : 0;
        const padY = isRotated ? Math.ceil((diag - h) * 0.5) : 0;
        const fullyCoveredByDem = Boolean(
          terrainBounds &&
          terrainBounds.isRealMode &&
          terrainBounds.tl.x <= -padX &&
          terrainBounds.tl.y <= -padY &&
          terrainBounds.br.x >= w + padX &&
          terrainBounds.br.y >= h + padY
        );
        if (!fullyCoveredByDem) {
          bgCtx.save();
          if (terrainBounds && terrainBounds.isRealMode && terrainBounds.width > 1 && terrainBounds.height > 1) {
            bgCtx.beginPath();
            bgCtx.rect(-padX, -padY, w + padX * 2, h + padY * 2);
            bgCtx.rect(terrainBounds.tl.x, terrainBounds.tl.y, terrainBounds.width, terrainBounds.height);
            bgCtx.clip('evenodd');
          }
          if (isRotated) {
            const extW = diag;
            const extH = diag;
            const extRangeM = (Math.min(extW * 0.5, extH * 0.5) * 0.94) / Math.max(1e-9, geometry.scale);
            bgCtx.translate(-(extW - w) * 0.5, -(extH - h) * 0.5);
            worldTileLayer.draw(
              bgCtx,
              {
                width: extW,
                height: extH,
                rangeM: extRangeM,
                panOffsetX_m: vp.panOffsetX_m,
                panOffsetY_m: vp.panOffsetY_m,
              },
              () => {
                staticTileRevision++;
                staticCacheKey = '';
                deps.markDirty?.();
              }
            );
          } else {
            worldTileLayer.draw(bgCtx, vp, () => {
              staticTileRevision++;
              staticCacheKey = '';
              deps.markDirty?.();
            });
          }
          bgCtx.restore();
        }
      }

      if (activeBackdrop && visTerrainDem && terrainBounds) {
        bgCtx.save();
        bgCtx.imageSmoothingEnabled = true;
        bgCtx.globalAlpha = opTerrainDem;
        bgCtx.drawImage(activeBackdrop, terrainBounds.tl.x, terrainBounds.tl.y, terrainBounds.width, terrainBounds.height);
        bgCtx.restore();

        // Satellite DEM coverage boundary if in real mode
        if (visDemBoundary && terrainBounds.isRealMode) {
          if (terrainBounds.width >= 20 && terrainBounds.height >= 20) {
            const boundaryGeom = computeDemBoundaryGeometry(terrainBounds, w, h, deps.getActiveTerrainBounds());
            if (boundaryGeom) {
              renderDemCoverageBoundary(bgCtx, boundaryGeom, MONO);
            }
          } else {
            const cx = (terrainBounds.tl.x + terrainBounds.br.x) * 0.5;
            const cy = (terrainBounds.tl.y + terrainBounds.br.y) * 0.5;
            const aoLabel = resolveActiveAoLabel(deps.getActiveTerrainBounds(), deps.getLatestTelemetry());
            bgCtx.save();
            bgCtx.strokeStyle = palette.degraded;
            bgCtx.lineWidth = 1.5;
            bgCtx.strokeRect(cx - 7, cy - 7, 14, 14);
            bgCtx.font = `bold 10px ${MONO}`;
            bgCtx.fillStyle = palette.degraded;
            bgCtx.fillText(aoLabel, cx - 24, cy + 17);
            bgCtx.restore();
          }
        }
      }

      // 2b. Probe RF Signal Propagation Heat Map Overlay (draped over DEM relief, under links/nodes/HUD)
      if (showProbeHm && hmEnabled && vsCanvas && vsRes?.isSiteWithinCoverage && Number.isFinite(vsRes.radiusM)) {
        const r = vsRes.radiusM;
        const nwX = geometry.centerX + (vsRes.siteXM - r - panOffset.xM) * geometry.scale;
        const nwY = geometry.centerY - (vsRes.siteYM + r - panOffset.yM) * geometry.scale;
        const seX = geometry.centerX + (vsRes.siteXM + r - panOffset.xM) * geometry.scale;
        const seY = geometry.centerY - (vsRes.siteYM - r - panOffset.yM) * geometry.scale;
        const drawW = seX - nwX;
        const drawH = seY - nwY;
        if (drawW > 4 && drawH > 4) {
          const opacity = Number.isFinite(hmCfg?.opacity)
            ? Math.max(0.15, Math.min(0.95, Number(hmCfg.opacity)))
            : 0.72;
          bgCtx.save();
          bgCtx.imageSmoothingEnabled = hmCfg?.mode !== 'viewshed';
          bgCtx.globalAlpha = opacity;
          bgCtx.drawImage(vsCanvas, nwX, nwY, drawW, drawH);
          bgCtx.restore();
        }
      }

      bgCtx.restore();

      // 4. Cartographic Overlays (Optional MGRS grid only — Compass, Scale Bar & Zoom live in dedicated DOM HUD!)
      drawCartographicOverlays(bgCtx, {
        width: w,
        height: h,
        metersPerPixel: 1.0 / (geometry.scale || 1.0),
        showMgrsGrid: mgrsActive,
        showCompassRose: false,
        showScaleBar: false,
        showZoomBadge: false,
        biomeId: activeBiomeIdForCarto,
        originLatDeg: activeBoundsForCarto?.centerLatDeg ?? worldTileLayer?.getOrigin?.()?.latDeg,
        originLonDeg: activeBoundsForCarto?.centerLonDeg ?? worldTileLayer?.getOrigin?.()?.lonDeg,
        nativeMaxZoom,
        screenToWorld: (sx, sy) => {
          const pt = screenToWorld(sx, sy, w, h);
          return { x: pt.xM, y: pt.yM };
        },
        worldToScreen: (wx, wy) => worldToScreen(wx, wy, w, h),
      });
    };

    const canUseOffscreen =
      typeof document !== 'undefined' && typeof document.createElement === 'function';
    if (canUseOffscreen) {
      if (!staticBgCanvas) {
        staticBgCanvas = document.createElement('canvas');
        staticBgCtx = staticBgCanvas.getContext('2d');
      }
      const targetPxW = Math.max(1, Math.round(w * dpr));
      const targetPxH = Math.max(1, Math.round(h * dpr));
      if (staticBgCanvas && staticBgCtx) {
        if (staticBgCanvas.width !== targetPxW || staticBgCanvas.height !== targetPxH) {
          staticBgCanvas.width = targetPxW;
          staticBgCanvas.height = targetPxH;
          staticCacheKey = '';
        }
        if (staticCacheKey === nextStaticKey) {
          staticCacheHits++;
        } else {
          staticCacheMisses++;
          staticBgCtx.save();
          staticBgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          staticBgCtx.clearRect(0, 0, w, h);
          renderStaticLayerInto(staticBgCtx);
          staticBgCtx.restore();
          staticCacheKey = nextStaticKey;
        }
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(staticBgCanvas, 0, 0, w, h);
        ctx.restore();
      } else {
        staticCacheMisses++;
        renderStaticLayerInto(ctx);
      }
    } else {
      staticCacheMisses++;
      renderStaticLayerInto(ctx);
    }

    // 3. Label placer initialization (dynamic nodes/ACNs placed per frame)
    activeLabelPlacer = createLabelPlacer(w, h, 4, 3);
    activeLabelPlacer.reserveRect(0, 0, 48, h);
    activeLabelPlacer.reserveRect(Math.max(0, w - 96), 0, 96, 118);
    activeLabelPlacer.reserveRect(44, Math.max(0, h - 46), Math.max(0, w - 52), 46);

    // 5. Telemetry & Links
    const isHist = Boolean(deps.getHistoricalSnapshot());
    const histSnap = isHist ? deps.getHistoricalSnapshot() : null;
    const liveTelemetry = deps.getLatestTelemetry();

    const acnPosWorld = histSnap
      ? { x: histSnap.acn.posX, y: histSnap.acn.posY }
      : { x: liveTelemetry?.acn_telemetry?.pos_x ?? 0, y: liveTelemetry?.acn_telemetry?.pos_y ?? 0 };

    const nodes = histSnap
      ? histSnap.nodes.map((n: any) => ({
          nodeId: Number(n.nodeId),
          callsign: n.callsign ?? null,
          teamName: n.teamName ?? n.team_name ?? null,
          posX: Number(n.posX),
          posY: Number(n.posY),
          snrDb: n.snrDb,
          isLos: Boolean(n.isLos),
          colorHex: typeof n.colorHex === 'string' ? n.colorHex : (typeof n.color_hex === 'string' ? n.color_hex : null),
          raw: n,
          markerStatus: resolveRadarNodeMarkerStatus(n),
        }))
      : (liveTelemetry?.nodes_telemetry || []).map((n: any) => ({
          nodeId: Number(n.node_id),
          callsign: n.callsign ?? n.label ?? n.name ?? null,
          teamName: n.team_name ?? n.teamName ?? null,
          posX: Number(n.x_m ?? n.position?.[0] ?? 0),
          posY: Number(n.y_m ?? n.position?.[1] ?? 0),
          snrDb: n.snr_db,
          isLos: Boolean(n.terrain_is_los),
          colorHex: typeof n.color_hex === 'string' ? n.color_hex : null,
          raw: n,
          markerStatus: resolveRadarNodeMarkerStatus(n),
        }));

    const selectedNodeId = deps.getSelectedNodeId();

    // 5.0 Planned ACN Elliptical / Waypoint Trajectory Orbit Track
    const visTrajectory = mapLayers?.getEffectiveVisibility('entities.trajectory', focusCtx) ?? true;
    if (visTrajectory) {
      drawAcnTrajectoryTrack2d(
        ctx,
        (xM, yM) => worldToScreen(xM, yM, w, h),
        !histSnap ? liveTelemetry?.acn_telemetry?.flight_path : undefined,
        !histSnap ? liveTelemetry?.trajectory_config : undefined,
        palette.accent
      );
    }

    // 5.05 Live Polar SINR Viewshed Heatmap (when enabled via SINR Map button)
    if (
      deps.getViewshedHeatmapEnabled?.() &&
      liveTelemetry?.viewshed_sinr_grid &&
      Number.isFinite(acnPosWorld.x) &&
      Number.isFinite(acnPosWorld.y)
    ) {
      drawPolarSinrViewshedOverlay(
        ctx,
        liveTelemetry.viewshed_sinr_grid,
        acnPosWorld.x,
        acnPosWorld.y,
        (xM, yM) => worldToScreen(xM, yM, w, h)
      );
    }

    const acnVelX = Number(
      histSnap
        ? histSnap.acn?.velX ?? 0
        : (liveTelemetry?.acn_telemetry as { velocity?: readonly number[]; vel_x?: number } | undefined)?.velocity?.[0] ??
            liveTelemetry?.acn_telemetry?.vel_x ??
            0
    );
    const acnVelY = Number(
      histSnap
        ? histSnap.acn?.velY ?? 0
        : (liveTelemetry?.acn_telemetry as { velocity?: readonly number[]; vel_y?: number } | undefined)?.velocity?.[1] ??
            liveTelemetry?.acn_telemetry?.vel_y ??
            0
    );
    const resolvedAcnHeadingDeg = resolveAcnHeadingDeg({
      velX: acnVelX,
      velY: acnVelY,
      acnHeadingDeg: histSnap?.acn_heading_deg ?? liveTelemetry?.acn_heading_deg,
      headingRad: histSnap?.acn?.headingRad ?? liveTelemetry?.acn_telemetry?.heading_rad,
    });

    // 5a. ACN 4-Sector Footprint & Rotating Radar Sweep Overlay
    const visAcnSectors = mapLayers?.getEffectiveVisibility('rf.acnSectors', focusCtx) ?? true;
    if (visAcnSectors && Number.isFinite(acnPosWorld.x) && Number.isFinite(acnPosWorld.y)) {
      const acnPt = worldToScreen(acnPosWorld.x, acnPosWorld.y, w, h);
      const covKm = Number(
        histSnap?.acn?.coverageRadiusKm ?? liveTelemetry?.acn_telemetry?.coverage_radius_km ?? 35
      );
      const covRadiusM = Number.isFinite(covKm) && covKm > 0 ? covKm * 1000 : 35000;
      const sweepTimeS =
        deps.getSweepTimeS?.() ??
        Number(histSnap?.simulationTimeS ?? liveTelemetry?.sim_time_s ?? 0);
      const selNodeObj = nodes.find((n: any) => String(n.nodeId) === String(selectedNodeId));
      const rawSector =
        selNodeObj?.raw?.active_sector ??
        selNodeObj?.raw?.serving_sector ??
        selNodeObj?.raw?.active_sector_id;
      const activeSectorId =
        typeof rawSector === 'number' && Number.isFinite(rawSector) ? rawSector : null;

      drawAcn4SectorAndSweepOverlay(
        ctx,
        acnPt.x,
        acnPt.y,
        covRadiusM * geometry.scale,
        w,
        h,
        resolvedAcnHeadingDeg - bearingDeg,
        sweepTimeS,
        activeSectorId
      );
    }

    const visLinks = mapLayers?.getEffectiveVisibility('comm.links', focusCtx) ?? true;
    if (visLinks && Number.isFinite(acnPosWorld.x) && Number.isFinite(acnPosWorld.y)) {
      const acnPt = worldToScreen(acnPosWorld.x, acnPosWorld.y, w, h);
      ctx.save();
      for (const node of nodes) {
        const nodePt = worldToScreen(node.posX, node.posY, w, h);
        const isSelected = String(selectedNodeId) === String(node.nodeId);
        const linkStyle =
          node.markerStatus === 'connected'
            ? getMapLinkStyle('CONNECTED')
            : node.markerStatus === 'degraded'
              ? getMapLinkStyle('DEGRADED')
              : node.markerStatus === 'blocked-terrain'
                ? getMapLinkStyle('BLOCKED_TERRAIN')
                : node.markerStatus === 'blocked-obstacle'
                  ? getMapLinkStyle('BLOCKED_OBSTACLE')
                  : node.markerStatus === 'outage'
                    ? getMapLinkStyle('OUTAGE_DISCONNECTED')
                    : getMapLinkStyle('UNKNOWN');

        ctx.strokeStyle = isSelected ? linkStyle.selectedStrokeColor : linkStyle.strokeColor;
        ctx.lineWidth = isSelected ? linkStyle.selectedLineWidth : linkStyle.lineWidth;
        ctx.setLineDash([...linkStyle.lineDash]);

        ctx.beginPath();
        ctx.moveTo(acnPt.x, acnPt.y);
        ctx.lineTo(nodePt.x, nodePt.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // 5b. Selected-Link RF Overlays (0.6 F1 Fresnel Corridor, LOS Ray & Margin Pill, Crest / Obstacle Hits)
    const visRfLos = mapLayers?.getEffectiveVisibility('rf.losAnalysis', focusCtx) ?? false;
    const visRfFresnel = mapLayers?.getEffectiveVisibility('rf.fresnelZone', focusCtx) ?? false;
    const visRfObstructions = mapLayers?.getEffectiveVisibility('rf.obstructionPoints', focusCtx) ?? false;
    if ((visRfLos || visRfFresnel || visRfObstructions) && typeof selectedNodeId === 'number' && selectedNodeId >= 0) {
      const rfProfile = liveTelemetry?.selected_node_fresnel?.profile ?? null;
      const rfOverlay = computeRfOverlayGeometry(rfProfile, { expectedNodeId: selectedNodeId });
      if (rfOverlay) {
        renderRadarRfOverlay(ctx, rfOverlay, {
          showLos: visRfLos,
          showFresnel: visRfFresnel,
          showObstructions: visRfObstructions || visRfLos || visRfFresnel,
          fresnelOpacity: mapLayers?.getLayerOpacity('rf.fresnelZone') ?? 0.45,
          monoFont: MONO,
          projectWorldToScreen: (xM, yM) => worldToScreen(xM, yM, w, h),
          viewportW: w,
          viewportH: h,
        });
      }
    }

    // 5c. Scheduler-Synchronized Bidirectional Packet Travel Animation (UL Node -> ACN & DL ACN -> Node)
    const visTransmissions = mapLayers?.getEffectiveVisibility('comm.transmissions', focusCtx) ?? true;
    const txAlpha = typeof mapLayers?.getEffectiveAlpha === 'function'
      ? (mapLayers.getEffectiveAlpha('comm.transmissions', focusCtx) ?? 0.92)
      : 1.0;
    if (visTransmissions && !histSnap && liveTelemetry && Number.isFinite(acnPosWorld.x) && Number.isFinite(acnPosWorld.y)) {
      const animTimeS =
        deps.getSweepTimeS?.() ??
        Number(liveTelemetry.sim_time_s ?? 0);
      const scheduledPackets = extractScheduledLinkPackets(liveTelemetry, {
        animationTimeS: animTimeS,
        selectedNodeId: typeof selectedNodeId === 'number' ? selectedNodeId : -1,
        acnPosition: acnPosWorld,
      });
      if (scheduledPackets.length > 0) {
        renderScheduledPackets2d(
          ctx,
          scheduledPackets,
          (xM, yM) => worldToScreen(xM, yM, w, h),
          {
            alpha: txAlpha,
            monoFont: MONO,
            showSelectedBadge: !(visRfLos || visRfFresnel),
          }
        );
      }
    }

    // 6. Ground Nodes (GPU-composited DOM marker overlay with CSS/WAAPI transitions,
    //    falling back to canvas dots in headless environments without a DOM overlay)
    const visGroundNodes = mapLayers?.getEffectiveVisibility('entities.groundNodes', focusCtx) ?? true;
    if (nodeMarkerLayer) {
      const pan = deps.getPanOffset();
      const cameraSig: RadarCameraSignature = {
        width: w,
        height: h,
        rangeM: vp.rangeM,
        panX: pan.xM,
        panY: pan.yM,
        bearingDeg,
      };
      const projections: RadarMarkerProjection[] = visGroundNodes
        ? nodes.map((node: any) => {
            const nodePt = worldToScreen(node.posX, node.posY, w, h);
            return {
              nodeId: node.nodeId,
              x: nodePt.x,
              y: nodePt.y,
              status: node.markerStatus,
              selected: String(selectedNodeId) === String(node.nodeId),
              label: formatNodeRadarCallout(node.nodeId, node.callsign, node.teamName),
              snrDb: typeof node.snrDb === 'number' ? node.snrDb : null,
              colorHex: node.colorHex ?? null,
            };
          })
        : [];
      nodeMarkerLayer.sync(projections, cameraSig, visGroundNodes);
    } else if (visGroundNodes) {
      ctx.save();
      for (const node of nodes) {
        const nodePt = worldToScreen(node.posX, node.posY, w, h);
        const isSelected = String(selectedNodeId) === String(node.nodeId);

        ctx.fillStyle = node.colorHex || (isSelected ? palette.accent : palette.textSecondary);
        ctx.strokeStyle = palette.voidBg;
        ctx.lineWidth = 1.5;

        ctx.beginPath();
        ctx.arc(nodePt.x, nodePt.y, isSelected ? 6 : 4, 0, TAU);
        ctx.fill();
        ctx.stroke();

        const nodeTag = formatNodeRadarCallout(node.nodeId, node.callsign, node.teamName);
        ctx.font = `10px ${MONO}`;
        const tagW = Math.max(20, ctx.measureText(nodeTag).width || nodeTag.length * 6.5);
        const placed = activeLabelPlacer.placeLabel(nodePt.x + 8, nodePt.y - 12, tagW, 12, nodePt.x, nodePt.y);
        ctx.fillStyle = isSelected ? palette.accent : palette.textPrimary;
        ctx.fillText(nodeTag, placed.x, placed.y + 10);
      }
      ctx.restore();
    }

    // 7. Primary & Secondary Constellation ACNs
    const visAcn = mapLayers?.getEffectiveVisibility('entities.acn', focusCtx) ?? true;
    if (visAcn && Number.isFinite(acnPosWorld.x) && Number.isFinite(acnPosWorld.y)) {
      const acnPt = worldToScreen(acnPosWorld.x, acnPosWorld.y, w, h);
      const secondaryAcns: any[] = !histSnap && Array.isArray(liveTelemetry?.constellation_mobility_telemetry?.secondary_acns)
        ? liveTelemetry.constellation_mobility_telemetry.secondary_acns
        : [];

      ctx.save();

      // Secondary ACNs + dashed A2A cross-links back to primary ACN-1
      if (secondaryAcns.length > 0) {
        for (let sIdx = 0; sIdx < secondaryAcns.length; sIdx++) {
          const sec = secondaryAcns[sIdx];
          if (!sec || !Number.isFinite(sec.pos_x) || !Number.isFinite(sec.pos_y)) continue;
          const secPt = worldToScreen(sec.pos_x, sec.pos_y, w, h);

          // Dashed A2A cross-link back to primary ACN-1
          ctx.strokeStyle = palette.relay;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(acnPt.x, acnPt.y);
          ctx.lineTo(secPt.x, secPt.y);
          ctx.stroke();
          ctx.setLineDash([]);

          // Secondary ACN marker rotated along its travel heading
          const secHdgDeg = resolveAcnHeadingDeg({
            velX: sec.vel_x ?? sec.velocity?.[0],
            velY: sec.vel_y ?? sec.velocity?.[1],
            acnHeadingDeg: sec.heading_deg,
            headingRad: sec.heading_rad,
          });
          const secRad = ((secHdgDeg - bearingDeg) * Math.PI) / 180;
          const secCos = Math.cos(secRad);
          const secSin = Math.sin(secRad);
          const secRot = (lx: number, ly: number): [number, number] => [
            secPt.x + lx * secCos - ly * secSin,
            secPt.y + lx * secSin + ly * secCos,
          ];
          const secPoly: ReadonlyArray<readonly [number, number]> = [
            secRot(0, -8.5),
            secRot(6.5, 5.5),
            secRot(1.6, 2.8),
            secRot(0, 4.6),
            secRot(-1.6, 2.8),
            secRot(-6.5, 5.5),
          ];
          ctx.fillStyle = palette.relay;
          ctx.strokeStyle = palette.voidBg;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(secPoly[0][0], secPoly[0][1]);
          for (let pi = 1; pi < secPoly.length; pi++) {
            ctx.lineTo(secPoly[pi][0], secPoly[pi][1]);
          }
          ctx.closePath();
          ctx.fill();
          ctx.stroke();

          const secLabel = String(sec.id || sec.name || `ACN-${sIdx + 2}`);
          ctx.font = `bold 10px ${MONO}`;
          const secLabelW = Math.max(28, ctx.measureText(secLabel).width || secLabel.length * 6.5);
          const secPlaced = activeLabelPlacer.placeLabel(secPt.x + 9, secPt.y - 11, secLabelW, 12, secPt.x, secPt.y);
          ctx.fillStyle = palette.relay;
          ctx.fillText(secLabel, secPlaced.x, secPlaced.y + 10);
        }
      }

      // Primary ACN marker — rotated swept-wing chevron facing direction of travel
      const acnRad = ((resolvedAcnHeadingDeg - bearingDeg) * Math.PI) / 180;
      const acnCos = Math.cos(acnRad);
      const acnSin = Math.sin(acnRad);
      const acnRot = (lx: number, ly: number): [number, number] => [
        acnPt.x + lx * acnCos - ly * acnSin,
        acnPt.y + lx * acnSin + ly * acnCos,
      ];

      // Short forward heading vector tick
      const [noseBaseX, noseBaseY] = acnRot(0, -9);
      const [noseTipX, noseTipY] = acnRot(0, -15.5);
      ctx.beginPath();
      ctx.moveTo(noseBaseX, noseBaseY);
      ctx.lineTo(noseTipX, noseTipY);
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      const acnPoly: ReadonlyArray<readonly [number, number]> = [
        acnRot(0, -9),
        acnRot(8.5, 6.5),
        acnRot(2.2, 3.2),
        acnRot(0, 5.5),
        acnRot(-2.2, 3.2),
        acnRot(-8.5, 6.5),
      ];
      ctx.fillStyle = palette.accent;
      ctx.strokeStyle = palette.voidBg;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(acnPoly[0][0], acnPoly[0][1]);
      for (let pi = 1; pi < acnPoly.length; pi++) {
        ctx.lineTo(acnPoly[pi][0], acnPoly[pi][1]);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Center fuselage beacon dot
      const [beaconX, beaconY] = acnRot(0, -1.5);
      ctx.beginPath();
      ctx.arc(beaconX, beaconY, 1.5, 0, TAU);
      ctx.fillStyle = palette.voidBg;
      ctx.fill();

      const acnLabel = secondaryAcns.length > 0 ? 'ACN-1' : 'ACN';
      ctx.font = `bold 10px ${MONO}`;
      const acnLabelW = Math.max(24, ctx.measureText(acnLabel).width || acnLabel.length * 6.5);
      const acnPlaced = activeLabelPlacer.placeLabel(acnPt.x + 12, acnPt.y - 12, acnLabelW, 12, acnPt.x, acnPt.y);
      ctx.fillStyle = palette.accent;
      ctx.fillText(acnLabel, acnPlaced.x, acnPlaced.y + 10);
      ctx.restore();
    }

    // 7b. Deployed Tactical RF Equipment (Barrage/Spot Jammers, Relay Masts, ESM Sensors)
    if (!histSnap && Array.isArray(liveTelemetry?.tactical_equipment) && liveTelemetry.tactical_equipment.length > 0) {
      const eqSweepTimeS = deps.getSweepTimeS?.() ?? Number(liveTelemetry?.sim_time_s ?? 0);
      drawTacticalEquipmentOverlays(
        ctx,
        liveTelemetry.tactical_equipment,
        (xM, yM) => worldToScreen(xM, yM, w, h),
        acnPosWorld,
        geometry.scale,
        eqSweepTimeS,
        activeLabelPlacer
      );
    }

    // 8. Precision Tool Overlays (AutoCAD Ruler, RF Field Probe, QGIS AO Swath, CAD 3D Barriers)
    const tbState = { ...rawTbState, acnPosWorld };
    renderPrecisionCadObstacleOverlay(ctx, w, h, tbState, vp, (xM, yM) => worldToScreen(xM, yM, w, h));
    renderPrecisionAoSwathOverlay(ctx, w, h, tbState, vp, (xM, yM) => worldToScreen(xM, yM, w, h));
    renderGeodeticRulerOverlay(ctx, w, h, tbState, vp, (xM, yM) => worldToScreen(xM, yM, w, h));
    renderPrecisionCursorProbeOverlay(ctx, w, h, tbState, vp, (xM, yM) => worldToScreen(xM, yM, w, h));
  };

  const radarLinkHit = (px: number, py: number, radiusPx = 6): number | null => {
    const isHist = Boolean(deps.getHistoricalSnapshot());
    const histSnap = isHist ? deps.getHistoricalSnapshot() : null;
    const liveTelemetry = deps.getLatestTelemetry();

    const acnPosWorld = histSnap
      ? { x: histSnap.acn.posX, y: histSnap.acn.posY }
      : { x: liveTelemetry?.acn_telemetry?.pos_x ?? 0, y: liveTelemetry?.acn_telemetry?.pos_y ?? 0 };

    const nodes = histSnap
      ? histSnap.nodes.map((n: any) => ({ nodeId: n.nodeId, posX: n.posX, posY: n.posY }))
      : (liveTelemetry?.nodes_telemetry || []).map((n: any) => ({
          nodeId: n.node_id,
          posX: Number(n.x_m ?? n.position?.[0] ?? 0),
          posY: Number(n.y_m ?? n.position?.[1] ?? 0),
        }));

    const w = deps.canvas.parentElement?.clientWidth || deps.canvas.width || 600;
    const h = deps.canvas.parentElement?.clientHeight || deps.canvas.height || 500;
    const hit = hitTestRadarLink(px, py, getViewport(w, h), acnPosWorld, nodes, radiusPx);
    return hit ? hit.nodeId : null;
  };

  return {
    renderRadar,
    worldToScreen,
    screenToWorld,
    radarLinkHit,
    getRadarGeometry: (w: number, h: number) => getRadarGeometry(w, h, deps.getRangeM()),
    findCadObstacleHandleHit: (px: number, py: number) => {
      const w = deps.canvas.parentElement?.clientWidth || deps.canvas.width || 600;
      const h = deps.canvas.parentElement?.clientHeight || deps.canvas.height || 500;
      const editor = deps.getObstacleEditor();
      const targetObs = editor?.draft?.find((o: any) => o.id === editor?.selectedId);
      return findCadObstacleHandleHit(px, py, getViewport(w, h), targetObs, (x, y) => worldToScreen(x, y, w, h));
    },
    findAoSwathCornerHit: (px: number, py: number, thresholdPx = 14) => {
      const w = deps.canvas.parentElement?.clientWidth || deps.canvas.width || 600;
      const h = deps.canvas.parentElement?.clientHeight || deps.canvas.height || 500;
      const tbState = deps.getToolboxState();
      return findAoSwathCornerHit(px, py, getViewport(w, h), tbState?.aoSwathBox, thresholdPx, (x, y) => worldToScreen(x, y, w, h));
    },
    getActiveLabelPlacer: () => activeLabelPlacer,
    getStaticCacheStats: () => ({
      hits: staticCacheHits,
      misses: staticCacheMisses,
      key: staticCacheKey,
    }),
    invalidateStaticCache: () => {
      staticCacheKey = '';
      staticTileRevision++;
    },
  };
}

export interface HeadlessRadar2dOptions {
  readonly width: number;
  readonly height: number;
  readonly rangeM?: number;
  readonly panOffsetX_m?: number;
  readonly panOffsetY_m?: number;
  readonly flightTrajectoryMode?: 'ELLIPTICAL' | 'WAYPOINTS' | 'ellipse' | 'waypoints';
  readonly acnPositionEnu?: readonly [number, number, number];
  readonly telemetry?: any;
  readonly selectedNodeId?: number | string | null;
}

/**
 * Direct headless entry point sharing the authoritative 2D Radar renderer pipeline.
 */
export function drawRadar2D(ctx: CanvasRenderingContext2D, options: HeadlessRadar2dOptions): void {
  const width = options.width;
  const height = options.height;
  const rangeM = options.rangeM ?? 60000;
  const panX = options.panOffsetX_m ?? 0;
  const panY = options.panOffsetY_m ?? 0;
  const modeNormalized =
    String(options.flightTrajectoryMode ?? options.telemetry?.trajectory_config?.trajectory_mode ?? 'ellipse')
      .toLowerCase() === 'waypoints'
      ? 'waypoints'
      : 'ellipse';
  const acnPos = options.acnPositionEnu;
  const baseTel = options.telemetry ?? {};
  const mergedTelemetry = {
    ...baseTel,
    trajectory_config: {
      ...(baseTel.trajectory_config ?? {}),
      trajectory_mode: modeNormalized,
    },
    acn_telemetry: {
      ...(baseTel.acn_telemetry ?? {}),
      ...(acnPos
        ? {
            pos_x: acnPos[0],
            pos_y: acnPos[1],
            pos_z: acnPos[2],
          }
        : {}),
    },
  };
  const stubCanvas = {
    width,
    height,
    parentElement: { clientWidth: width, clientHeight: height },
  } as unknown as HTMLCanvasElement;
  const renderer = createRadar2dRenderer({
    canvas: stubCanvas,
    ctx,
    getRangeM: () => rangeM,
    getPanOffset: () => ({ xM: panX, yM: panY }),
    getStageViewMode: () => '2d',
    getTerrainMapMode: () => 'radar',
    getLatestTelemetry: () => mergedTelemetry,
    getHistoricalSnapshot: () => null,
    getActiveTerrainBounds: () => null,
    getHillshadeCanvas: () => null,
    getBackdropCanvas: () => null,
    getBackdropMode: () => 'relief',
    getMapLayerRegistry: () => null,
    getContextualMapContext: () => ({}),
    getSelectedNodeId: () => options.selectedNodeId ?? null,
    getToolboxState: () => ({}),
    getObstacleEditor: () => null,
    isMgrsGridActive: () => false,
  });
  renderer.renderRadar();
}
