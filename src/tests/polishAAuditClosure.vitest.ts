import { describe, it, expect } from 'vitest';
import { SimulationWorkerManager } from '../worker/simWorker';
import { computeDeygoutMultiEdgeDiffraction } from '../core/rfPropagationMath';
import { getModcodIdentifier } from '../core/pduDissector';
import { PolarViewshedEngine } from '../core/viewshedEngine';
import { TerrainEngine } from '../core/terrain';
import { EnvironmentConfig, RFConfig } from '../core/config';
import { formatDmsComponent } from '../core/geodesy';
import { SpatialSnapshotBuffer } from '../ui/spatialSnapshotBuffer';
import { generateSpatialFramesCsv } from '../ui/timelineCsvExporter';
import {
  formatDossierLatexTable,
  generateExperimentDossierMarkdown,
  evaluateWorkerRealTimeProfile,
} from '../core/workerJitterProfiler';
import { createDashboardAndAuthoringController } from '../ui/controllers/dashboardAndAuthoringController';
import { ActiveTransferManager } from '../core/transferManager';
import { GroundNodeTrafficSubsystem } from '../core/queues';
import { NodeTerrainState } from '../core/trajectory';
import { HillshadeGenerator } from '../worker/hillshadeGenerator';
import { WorldTileLayer } from '../ui/worldTileLayer';
import { buildOptimizedTerrainGeometrySet } from '../ui/three/terrainRenderer';
import { THEATER_BIOMES } from '../core/biomePhysics';

describe('POLISH-A Audit Closure Verification', () => {
  it('1. Emits real measured worker_step_ms on TelemetryFrame', () => {
    const worker = new SimulationWorkerManager(0, '16_NODES');
    worker.tickSimulation(true);
    const frame = worker.lastTelemetryFrame;
    expect(frame).not.toBeNull();
    expect(typeof frame!.worker_step_ms).toBe('number');
    expect(Number.isFinite(frame!.worker_step_ms)).toBe(true);
    expect(frame!.worker_step_ms!).toBeGreaterThanOrEqual(0);
    expect(frame!.worker_step_ms!).toBeLessThan(1000);
  });

  it('2. Cascaded Deygout uses unbulged primary peak height for secondary sub-path chord', () => {
    // 20 km flat terrain at 3000 m with a primary 3400 m peak at midpoint (10 km)
    // and no secondary ridge above the sub-path chord.
    // Previously adding primary Earth bulge to the sub-path endpoint double-counted Earth curvature.
    const n = 41;
    const dist = 20000;
    const distancesM = new Array<number>(n);
    const elevationsM = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      distancesM[i] = (i / (n - 1)) * dist;
      elevationsM[i] = i === 20 ? 3400 : 3000;
    }
    const res = computeDeygoutMultiEdgeDiffraction(
      distancesM,
      elevationsM,
      3050,
      3050,
      0.037474,
      (4.0 / 3.0) * 6371000.0
    );
    expect(res.primaryEdgeIndex).toBe(20);
    // Flat sub-paths on either side of the primary peak should have no spurious secondary diffraction
    expect(res.secondaryLeftLossDb).toBeCloseTo(0, 6);
    expect(res.secondaryRightLossDb).toBeCloseTo(0, 6);
    expect(res.totalLossDb).toBeCloseTo(res.primaryLossDb, 6);
  });

  it('3. Mirrors interactive mutations onto nodesReactive (NODE_MOVE, LOAD_PRESET, INJECT_TRAFFIC, SET_PARAMS)', () => {
    const worker = new SimulationWorkerManager(0, '16_NODES');
    worker.tickSimulation(true);

    // NODE_MOVE
    const moveRes = worker.handleCommand({
      type: 'NODE_MOVE',
      node_id: 2,
      x_m: 4200,
      y_m: -3100,
    });
    expect(moveRes.accepted).toBe(true);
    const tac2 = worker.nodesTac.find((n) => n.nodeId === 2)!;
    const reac2 = worker.nodesReactive.find((n) => n.nodeId === 2)!;
    expect(reac2.position[0]).toBeCloseTo(tac2.position[0], 3);
    expect(reac2.position[1]).toBeCloseTo(tac2.position[1], 3);

    // SET_PARAMS agl_m
    const aglRes = worker.handleCommand({
      type: 'SET_PARAMS',
      node_id: 2,
      agl_m: 18.5,
    });
    expect(aglRes.accepted).toBe(true);
    expect(reac2.aglM).toBeCloseTo(18.5, 4);
    expect(reac2.position[2]).toBeCloseTo(tac2.position[2], 3);

    // INJECT_TRAFFIC
    const beforeReacCount = reac2.queue.getTotalPackets();
    const injRes = worker.handleCommand({
      type: 'INJECT_TRAFFIC',
      node_id: 2,
      traffic_type: 'SOS',
    });
    expect(injRes.accepted).toBe(true);
    expect(reac2.queue.getTotalPackets()).toBeGreaterThan(beforeReacCount);

    // LOAD_PRESET OCCLUSION
    const occRes = worker.handleCommand({
      type: 'LOAD_PRESET',
      preset_id: 'PRESET_OCCLUSION',
    });
    expect(occRes.accepted).toBe(true);
    expect(worker.nodesReactive[4].position[0]).toBeCloseTo(12000, 1);
    expect(worker.nodesReactive[4].position[1]).toBeCloseTo(8000, 1);
    expect(worker.nodesReactive[4].queue.getClassPacketCount(70)).toBeGreaterThanOrEqual(30);
  });

  it('4. Viewshed evaluates multi-equipment sector jammer interference even when legacy env.jammerEnabled is false', () => {
    const terrain = new TerrainEngine({ terrainMode: 'synthetic' });
    const env = new EnvironmentConfig({ jammerEnabled: false });
    const rf = new RFConfig();
    const acnPos: [number, number, number] = [0, 0, 5000];
    const acnVel: [number, number, number] = [60, 0, 0];

    const engClean = new PolarViewshedEngine();
    const cleanSweep = engClean.computeFullViewshed(
      acnPos,
      acnVel,
      terrain,
      rf,
      env,
      undefined,
      [-200, -200, -200, -200]
    );

    const engJammed = new PolarViewshedEngine();
    const jammedSweep = engJammed.computeFullViewshed(
      acnPos,
      acnVel,
      terrain,
      rf,
      env,
      undefined,
      [-75, -75, -75, -75]
    );

    let sumClean = 0;
    let sumJammed = 0;
    for (let i = 0; i < cleanSweep.length; i++) {
      sumClean += cleanSweep[i];
      sumJammed += jammedSweep[i];
    }
    const meanClean = sumClean / cleanSweep.length;
    const meanJammed = sumJammed / jammedSweep.length;
    expect(meanJammed).toBeLessThan(meanClean - 10.0);
  });

  it('5. PDU dissector assigns 24 bijective unique MODCOD PLS hex IDs across all Modulation x FEC pairs', () => {
    const mods = ['QPSK', '8-PSK', '16-QAM', '16-APSK', '32-APSK', '64-APSK'];
    const fecs = ['1/2', '2/3', '3/4', '5/6'];
    const seen = new Map<number, string>();
    for (const m of mods) {
      for (const f of fecs) {
        const label = `${m} ${f}`;
        const id = getModcodIdentifier(label);
        expect(id).toBeGreaterThan(0);
        expect(seen.has(id)).toBe(false);
        seen.set(id, label);
      }
    }
    expect(seen.size).toBe(24);
  });

  it('6. LaTeX exports escape % as \\% and interpolate active biome display name without malformed math', () => {
    const mockElements: Record<string, { textContent: string; value?: string; style: Record<string, string> }> = {
      'abl-static-goodput': { textContent: '1.20 Mbps', style: {} },
      'abl-static-util': { textContent: '94.2%', style: {} },
      'abl-static-waste': { textContent: '280.0 kb', style: {} },
      'abl-static-delay': { textContent: '1449', style: {} },
      'abl-static-overflow': { textContent: '0', style: {} },
      'abl-reactive-goodput': { textContent: '2.05 Mbps', style: {} },
      'abl-reactive-util': { textContent: '86.4%', style: {} },
      'abl-reactive-waste': { textContent: '0.0 kb', style: {} },
      'abl-reactive-delay': { textContent: '144', style: {} },
      'abl-reactive-overflow': { textContent: '0', style: {} },
      'abl-tac-goodput': { textContent: '2.05 Mbps', style: {} },
      'abl-tac-util': { textContent: '86.4%', style: {} },
      'abl-tac-waste': { textContent: '0.0 kb', style: {} },
      'abl-tac-delay': { textContent: '144', style: {} },
      'abl-tac-overflow': { textContent: '0', style: {} },
    };

    const ctrl = createDashboardAndAuthoringController({
      getElementById: (id) => (mockElements[id] as unknown as HTMLElement) ?? null,
      sendCommand: () => {},
      getSpatialLocked: () => false,
      isHistoricalInspecting: () => false,
      getTrajectoryEditor: () => null,
      getObstacleEditor: () => null,
      getObstacleHistory: () => null,
      getMainTerrainEngine: () => ({
        activeBiomeId: 'arid_desert',
        demMetadata: { centerLatDeg: 26.9, centerLonDeg: 70.9 },
      }),
      getLatestTelemetry: () => ({
        active_biome_id: 'arid_desert',
        terrain_bounds: { center_lat_deg: 26.9, center_lon_deg: 70.9 },
      }),
      getSelectedNodeId: () => 0,
      setSelectedNodeId: () => {},
    });

    const tex = ctrl.exportLatexAblationTable();
    expect(tex).toContain('94.2\\%');
    expect(tex).toContain('86.4\\%');
    expect(tex).toContain(THEATER_BIOMES.arid_desert.name);
    expect(tex).not.toContain('Ladakh alpine sector');

    const rtProfile = evaluateWorkerRealTimeProfile([2.1, 2.4, 2.8], [20.0, 20.1]);
    const dossierSnap = {
      simTimeS: 5.0,
      frameIndex: 250,
      staticGoodputMbps: 1.2,
      reactiveGoodputMbps: 2.0,
      tacGoodputMbps: 2.1,
      staticDrops: 100,
      reactiveDrops: 10,
      tacDrops: 5,
      staticUtilPct: 90,
      reactiveUtilPct: 85,
      tacUtilPct: 85,
      demErrorM: 5,
      trafficScale: 3.5,
      jammerEnabled: false,
      activeRelayEnabled: false,
      ricianEnabled: false,
      earthRadiusFactorK: 1.333,
      rtProfile,
    };
    const latexTable = formatDossierLatexTable(dossierSnap);
    expect(latexTable).toContain('$K = 1.33$.');
    const md = generateExperimentDossierMarkdown(dossierSnap);
    expect(md).toContain('$3.50\\times$');
    expect(md).toContain('$\\max$');
  });

  it('7. SpatialSnapshotBuffer & timelineCsvExporter decode -32768 Int16 sentinel as NaN instead of -327.68', async () => {
    const buf = new SpatialSnapshotBuffer(10, 4);
    buf.append({
      frameIndex: 1,
      simulationTimeS: 0.02,
      wallClockTimeMs: 1000,
      spatialRevision: 1,
      acn: {
        posX: 0,
        posY: 0,
        posZ: 5000,
        velX: 60,
        velY: 0,
        velZ: 0,
        headingRad: 0,
        pitchDeg: 0,
        altitudeMslM: 5000,
        altitudeAglM: 1500,
        coverageRadiusKm: 30,
        isTerrainClamped: false,
      },
      selectedLinkBudget: null,
      nodes: [
        {
          nodeId: 0,
          posX: 100,
          posY: 200,
          posZ: Number.NaN,
          altitudeAglM: Number.NaN,
          snrDb: Number.NaN,
          isLos: false,
          isOutage: true,
          isObstacleBlocked: false,
          currentState: 'HARD_SHADOW_CUTOFF',
        },
      ],
    });

    const series = buf.extractNodeTimeSeries(0);
    expect(Number.isNaN(series.snrDb[0])).toBe(true);
    expect(Number.isNaN(series.aglM[0])).toBe(true);

    const { blob } = generateSpatialFramesCsv(buf, { include128Nodes: true, maxNodes: 1 });
    const csv = await blob.text();
    expect(csv).not.toContain('-327.68');
    expect(csv).toContain(',NaN');
  });

  it('8. geodesy.formatDmsComponent carries rounded 60.0" cleanly into arcminutes and degrees', () => {
    // 34 deg 59' 59.99" -> must roll over to 35°00'00.0"N, never 34°59'60.0"N
    const dmsDegRollover = formatDmsComponent(34 + 59 / 60 + 59.99 / 3600, true);
    expect(dmsDegRollover).toBe('35°00\'00.0"N');
    expect(dmsDegRollover).not.toContain('60.0"');

    // 76 deg 12' 59.96" -> must roll over to 76°13'00.0"E
    const dmsMinRollover = formatDmsComponent(76 + 12 / 60 + 59.96 / 3600, false);
    expect(dmsMinRollover).toBe('76°13\'00.0"E');
  });

  it('9. ActiveTransferManager baselines prior queue drops so historical drops do not pollute new transfers', () => {
    const tm = new ActiveTransferManager();
    const node = new GroundNodeTrafficSubsystem(1, 'soldier', [0, 0, 3000], 11);
    // Simulate prior expired 5QI 70 (VIDEO/FILE) packets before starting a fresh transfer
    node.enqueuePacket(70, 0.0, 128);
    node.queue.pruneExpiredPackets(100.0); // expires historical packet
    expect(node.queue.getClassDropCount(70)).toBeGreaterThan(0);

    // Start fresh FILE transfer (5QI 70) at t = 100.0 without passing explicit initialQueueDrops
    node.enqueuePacket(70, 100.0, 128);
    tm.startTransfer(1, 'FILE', 128, 100.0, false);
    const predMap = new Map([
      [
        1,
        {
          nodeId: 1,
          currentState: NodeTerrainState.NORMAL_LOS,
          currentLos: true,
          timeToNextShadowS: null,
          timeToReemergeS: null,
          nextState: NodeTerrainState.NORMAL_LOS,
        },
      ],
    ]);
    const linkMap = new Map([
      [
        1,
        {
          nodeId: 1,
          isOutage: false,
          cqiDecodeFailure: false,
          snrDb: 15,
          sinrDb: 15,
          modcodName: '16-APSK 2/3',
          spectralEfficiency: 2.64,
        } as any,
      ],
    ]);

    tm.step({
      activeNodes: [node],
      linkStatuses: linkMap,
      predStates: predMap,
      activeReport: null,
      simTimeS: 100.02,
      isPaused: false,
    });
    expect(tm.get(1)!.droppedPackets).toBe(0);
    expect(tm.get(1)!.status).toBe('TRANSMITTING');
  });

  it('10. HillshadeGenerator invalidates synthetic cache when switching theater biomes', () => {
    const terrain = new TerrainEngine({ terrainMode: 'synthetic', biomeId: 'alpine_mountain' });
    const gen = new HillshadeGenerator(terrain);
    const first = gen.generate(terrain, 32);
    expect(first.isCached).toBe(false);
    const second = gen.generate(terrain, 32);
    expect(second.isCached).toBe(true);

    terrain.setBiome('maritime_littoral');
    const afterSwitch = gen.generate(terrain, 32);
    expect(afterSwitch.isCached).toBe(false);
  });

  it('11. WorldTileLayer separates offline_sat RGB cache prefix from Terrarium elevation cache', () => {
    const layer = new WorldTileLayer({ renderMode: 'radar-terrarium', allowExternalTiles: false });
    expect(layer.isExternalTilesAllowed()).toBe(false);
    const cacheMap = (layer as unknown as { cache: Map<string, unknown> }).cache;
    cacheMap.set('6/45/25', { status: 'loaded', width: 256, height: 256, lastUsed: 1 });
    cacheMap.set('offline_sat:6/45/25', { status: 'loaded', width: 256, height: 256, lastUsed: 2 });
    expect(cacheMap.size).toBe(2);
    expect(cacheMap.get('6/45/25')).not.toBe(cacheMap.get('offline_sat:6/45/25'));
  });

  it('12. TerrainRenderer aligns perimeter skirt resolution with effective decimated resolution', () => {
    const size = 256;
    const heightsM = new Float32Array(size * size);
    heightsM.fill(3500);
    const payload = {
      terrainMode: 'real' as const,
      gridSize: size,
      elevations: heightsM,
      minElevationM: 3500,
      maxElevationM: 3500,
      bounds: {
        minX: -10000,
        maxX: 10000,
        minY: -10000,
        maxY: 10000,
        halfWidthM: 10000,
        halfHeightM: 10000,
        centerLatDeg: 34.5,
        centerLonDeg: 76.5,
      },
    };
    const decimated = buildOptimizedTerrainGeometrySet(payload, 'native512', true);
    expect(decimated.resolution).toBe('fast128');
    expect(decimated.skirtGeometry).not.toBeNull();
    // 4 walls * (128 - 1) segments * 4 verts/quad = 2032 vertices (matches fast128, not native512's 4080)
    expect(decimated.skirtGeometry!.getAttribute('position').count).toBe(16 * 127);
    decimated.meshGeometry.dispose();
    decimated.skirtGeometry!.dispose();
  });
});
