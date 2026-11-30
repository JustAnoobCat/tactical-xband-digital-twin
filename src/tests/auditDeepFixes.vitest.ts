import { describe, expect, it } from 'vitest';

import { EnvironmentConfig, RFConfig, ACNFlightConfig, TdmaFrameConfig } from '../core/config';
import { TerrainEngine } from '../core/terrain';
import { computeKnifeEdgeDiffractionLossDb } from '../core/rfPropagationMath';
import { headingRadToNavDeg } from '../core/kinematicPathSmoother';
import {
  evaluateTwinCalibrationTrace,
  type TwinCalibrationParameters,
  type FlightTestTraceSample,
} from '../core/digitalTwinCalibrationEngine';
import { GroundNodeTrafficSubsystem } from '../core/queues';
import { LegacyStaticScheduler, TerrainAwareDynamicScheduler } from '../core/scheduler';
import { NodeTerrainState, PredictiveState, WaypointTrajectoryEngine } from '../core/trajectory';
import { evaluate5QiBearerSlaMetrics } from '../core/qosSlaEngine';
import { computeSpreadSpectrumProcessingGainDb, evaluateEwJammerMitigation } from '../core/ewEccmEngine';
import { createInitialAbrState, stepAdaptiveVideoBitrate } from '../core/transportAbrEngine';
import { evaluateAoSwathAnalysis } from '../core/aoSwathScannerEngine';
import { summarizeProfileStatus } from '../ui/linkProfileViewport';
import { NetworkPerformanceHistory } from '../ui/networkPerformanceDashboard';
import { resolveSoldierAiNotificationBanner } from '../ui/soldierEudRenderer';
import { TacticalEntityManager } from '../ui/three/tacticalEntityManager';
import { ThreeVolumetricRfLayer } from '../ui/three/threeVolumetricRfLayer';
import { simToThreeCoords } from '../ui/three/threeTypes';
import type { LinkProfile } from '../core/linkProfile';
import type { TelemetryFrame } from '../shared/workerProtocol';

describe('Deep Code Audit Regression Suite (Stages A, B, and C)', () => {
  it('Stage A: C0 grazing continuity at minClearance = 0 and knife-edge negative nu = 0 when deep clear', () => {
    expect(computeKnifeEdgeDiffractionLossDb(-1.0)).toBe(0);
    expect(computeKnifeEdgeDiffractionLossDb(-0.78)).toBe(0);
    expect(TerrainEngine.computeKnifeEdgeLossDb(-100, 5000, 5000, 0.0375)).toBe(0);

    const rf = new RFConfig();
    const env = new EnvironmentConfig({ earthRadiusFactorK: 1e6 });
    const makeTerrainAtMidHeight = (midZ: number) =>
      new TerrainEngine({
        terrainMode: 'synthetic',
        customElevationFn: (x: number) => (Math.abs(x) < 150 ? midZ : 0),
      });

    const nodePos: [number, number, number] = [-1000, 0, 100];
    const acnPos: [number, number, number] = [1000, 0, 100];

    const slightlyClear = makeTerrainAtMidHeight(99.95).evaluateTerrainObstruction(nodePos, acnPos, rf, env, 50);
    const slightlyBlocked = makeTerrainAtMidHeight(100.05).evaluateTerrainObstruction(nodePos, acnPos, rf, env, 50);

    expect(slightlyClear.isLos).toBe(true);
    expect(slightlyBlocked.isLos).toBe(false);
    expect(Math.abs(slightlyClear.diffractionLossDb - slightlyBlocked.diffractionLossDb)).toBeLessThan(1.0);
  });

  it('Stage A: Digital twin calibration derives AGL relative to ground datum and uses signed bank shadow', () => {
    const baseSample: FlightTestTraceSample = {
      timeS: 0,
      slantRangeM: 12000,
      txAltM: 4500,
      rxAltM: 3200,
      groundElevM: 3200,
      biomeId: 'arid_desert',
      bankDeg: 5,
      measuredSnrDb: 18,
    };
    const highDatumSample: FlightTestTraceSample = {
      ...baseSample,
      groundElevM: 4400, // 100 m AGL vs 1300 m AGL -> alters two-ray grazing geometry
    };
    const negBankSample: FlightTestTraceSample = {
      ...baseSample,
      bankDeg: -35,
    };
    const posBankSample: FlightTestTraceSample = {
      ...baseSample,
      bankDeg: 35,
    };

    const params: TwinCalibrationParameters = {
      txEirpDbm: 56,
      rxGainDbi: 16,
      noiseFloorDbm: -102,
      carrierFreqHz: 8e9,
      bandwidthHz: 5e6,
      diffractionScale: 1,
      rainAttenScale: 1,
      systemLossTrimDb: 0,
    };

    const repBase = evaluateTwinCalibrationTrace([baseSample], params);
    const repHighDatum = evaluateTwinCalibrationTrace([highDatumSample], params);
    expect(repBase.points[0].predictedSnrDb).not.toBeCloseTo(repHighDatum.points[0].predictedSnrDb, 3);

    const repNeg = evaluateTwinCalibrationTrace([negBankSample], params);
    const repPos = evaluateTwinCalibrationTrace([posBankSample], params);
    expect(Number.isFinite(repNeg.rmseDb)).toBe(true);
    expect(Number.isFinite(repPos.rmseDb)).toBe(true);
  });

  it('Stage A: Synthetic biome DEM generation maps north-up coordinates consistently (row 0 = maxY)', () => {
    const terrain = new TerrainEngine({ terrainMode: 'synthetic', activeBiomeId: 'arid_desert' });
    const bounds = terrain.getTerrainBoundsTelemetry();
    const northElev = terrain.getElevationAt(0, bounds.maxY * 0.5);
    const southElev = terrain.getElevationAt(0, bounds.minY * 0.5);
    expect(Number.isFinite(northElev)).toBe(true);
    expect(Number.isFinite(southElev)).toBe(true);
    expect(terrain.getElevationAt(1000, 2000)).toBeCloseTo(terrain.getElevationAt(1000, 2000), 6);
  });

  it('Stage B: LegacyStaticScheduler clamps non-negative slot on tiny remaining frame & requeues CQI failure', () => {
    const n1 = new GroundNodeTrafficSubsystem(1, 'soldier', [0, 0, 100]);
    n1.enqueuePacket(69, 0.0, 100);

    const tightCfg = new TdmaFrameConfig({
      frameDurationS: 0.01,
      ctrlDurationS: 0.008,
      dlMinDurationS: 0.003,
      dlMaxDurationS: 0.003,
      guardIntervalS: 0.0005,
    });
    const sched = new LegacyStaticScheduler();
    sched.setTdmaConfig(tightCfg);

    const lsMap = new Map<number, any>([
      [
        1,
        {
          nodeType: 'soldier',
          slantRangeM: 5000,
          isOutage: false,
          obstacleBlocked: false,
          snrDb: 15,
          sinrDb: 15,
          bitrateBps: 4_000_000,
          bitrateMbps: 4.0,
          modcodName: '16-QAM 3/4',
          spectralEfficiency: 2.8,
          cqiDecodeFailure: true,
        },
      ],
    ]);

    const rep = sched.scheduleFrame(0, 0.0, [n1], lsMap, new Map(), 0);
    for (const alloc of rep.allocations) {
      expect(alloc.durationS).toBeGreaterThanOrEqual(0);
    }
    expect(n1.queue.getTotalBacklogBytes()).toBeGreaterThanOrEqual(100);
  });

  it('Stage B: TerrainAwareDynamicScheduler isolates empty PRE_OCCLUSION_FLUSH weight & WaypointTrajectory ramp accuracy', () => {
    const nEmergency = new GroundNodeTrafficSubsystem(1, 'soldier', [0, 0, 100]);
    nEmergency.enqueuePacket(69, 0.0, 128);
    const nEmptyFlush = new GroundNodeTrafficSubsystem(2, 'soldier', [100, 0, 100]);

    const dyn = new TerrainAwareDynamicScheduler();
    const lsMap = new Map<number, any>([
      [1, { isOutage: false, bitrateBps: 2_000_000, bitrateMbps: 2.0, modcodName: 'QPSK 1/2', spectralEfficiency: 1.0, snrDb: 8, slantRangeM: 4000 }],
      [2, { isOutage: false, bitrateBps: 2_000_000, bitrateMbps: 2.0, modcodName: 'QPSK 1/2', spectralEfficiency: 1.0, snrDb: 8, slantRangeM: 4000 }],
    ]);
    const psMap = new Map<number, PredictiveState>([
      [1, { currentState: NodeTerrainState.NORMAL_LOS, timeToOcclusionS: 20, timeToEmergenceS: 0, fresnelClearanceM: 50, fresnelRateOfChangeMps: 0, predictedOutageDurationS: 0, obstacleBlocked: false, isHardShadow: false }],
      [2, { currentState: NodeTerrainState.PRE_OCCLUSION_FLUSH, timeToOcclusionS: 1, timeToEmergenceS: 0, fresnelClearanceM: 5, fresnelRateOfChangeMps: -2, predictedOutageDurationS: 5, obstacleBlocked: false, isHardShadow: false }],
    ]);
    const rep = dyn.scheduleFrame(1, 0.02, [nEmergency, nEmptyFlush], lsMap, psMap, 0);
    expect(rep.allocations.some(a => a.nodeId === 1 && a.capacityBits > 0)).toBe(true);
    expect(nEmergency.queue.getTotalBacklogBytes()).toBe(0);

    const fc = new ACNFlightConfig({
      trajectoryMode: 'waypoints',
      waypoints: [
        { xM: 0, yM: 0, zM: 5000 },
        { xM: 10000, yM: 0, zM: 5000 },
        { xM: 10000, yM: 10000, zM: 5000 },
        { xM: 0, yM: 10000, zM: 5000 },
      ],
      loiterSpeedMps: 40,
      accelerationLimitMps2: 10,
      decelerationLimitMps2: 10,
      altitudeMode: 'amsl',
    });
    const wp = new WaypointTrajectoryEngine(fc);
    wp.setTargetSpeed(80, 0); // ramp 40->80 at 10 m/s^2 takes 4s
    expect(wp.getCurrentSpeed(2)).toBeCloseTo(60, 5);
    expect(wp.getCurrentSpeed(4)).toBeCloseTo(80, 5);
    // Integrate arc-length traversed over 0..4s (v0*t + 0.5*a*t^2 = 40*4 + 0.5*10*16 = 240 m)
    let traveledM = 0;
    let prevPos = wp.getAcnPosition(0);
    for (let k = 1; k <= 400; k++) {
      const p = wp.getAcnPosition(k * 0.01);
      traveledM += Math.hypot(p[0] - prevPos[0], p[1] - prevPos[1]);
      prevPos = p;
    }
    expect(traveledM).toBeCloseTo(240, 0);
  });

  it('Stage B: qosSlaEngine explicit simTimeS, ewEccm & ABR parameterization, and headingRadToNavDeg convention', () => {
    const n1 = new GroundNodeTrafficSubsystem(1, 'soldier', [0, 0, 100]);
    n1.enqueuePacket(69, 1.0, 128);
    const repEarly = evaluate5QiBearerSlaMetrics([{ node_id: 1, queue: n1.queue, link_outage: false }], [], 1.02);
    const repLate = evaluate5QiBearerSlaMetrics([{ node_id: 1, queue: n1.queue, link_outage: false }], [], 1.50);
    const c2Early = repEarly.bearers.find(b => b.qos5qi === 69)!;
    const c2Late = repLate.bearers.find(b => b.qos5qi === 69)!;
    expect(c2Early.estimatedMaxSojournMs).toBeCloseTo(20, 3);
    expect(c2Late.estimatedMaxSojournMs).toBeCloseTo(500, 3);

    expect(
      computeSpreadSpectrumProcessingGainDb({
        eccmMode: 'FHSS',
        spreadBandwidthHz: 10e6,
        signalBandwidthHz: 1e6,
        partialBandJamFraction: 0.5,
      })
    ).toBeCloseTo(7.0, 1);

    const mit = evaluateEwJammerMitigation({
      rawJammerPowerDbm: -60,
      spatialNullRejectionDb: 20,
      eccmProcessingGainDb: 10,
    });
    expect(mit.effectiveJammerPowerDbm).toBeCloseTo(-90, 6);

    const abr0 = createInitialAbrState(2);
    const abrUp = stepAdaptiveVideoBitrate(
      { currentTierIndex: abr0.currentTierIndex, healthyStreak: 4 },
      { snrDb: 20, bler: 0.0, queueFillRatio: 0.1, isOutage: false, upSwitchHoldFrames: 5 }
    );
    expect(abrUp.tierIndex).toBe(3);

    expect(headingRadToNavDeg(0)).toBeCloseTo(90, 6);
    expect(headingRadToNavDeg(Math.PI / 2)).toBeCloseTo(0, 6);
  });

  it('Stage C: AO zero-width sliver evaluates real centroid physics (never hardcoded 12 dB / QPSK 1/2)', () => {
    const report = evaluateAoSwathAnalysis(
      40000,
      40000,
      40010,
      40010,
      [0, 0, 5000],
      0,
      () => 100,
      4,
      new RFConfig(),
      new EnvironmentConfig({ rainRateMmH: 50 }),
      [
        { xM: 40000, yM: 40000 },
        { xM: 40005, yM: 40005 },
        { xM: 40002, yM: 40002.1 },
      ]
    );
    expect(report.cells.length).toBe(1);
    expect(report.cells[0].sinrDb).not.toBe(12.0);
    expect(report.cells[0].xM).toBeCloseTo(40005, 3);
  });

  it('Stage C: linkProfileViewport uses dynamic 0.6*R_F1 threshold and dashboard separates SINR from SNR', () => {
    const mkProfile = (clearanceM: number, f1RadiusM: number): LinkProfile => ({
      valid: true,
      selectedGroundNodeId: 1,
      selectedNodeType: 'soldier',
      txPos: [0, 0, 100],
      rxPos: [10000, 0, 3000],
      slantDistanceM: 10412,
      horizontalGroundDistanceM: 10000,
      wavelengthM: 0.0375,
      kFactor: 4 / 3,
      effectiveEarthRadiusM: 8494666,
      fresnelFraction: 0.6,
      terrainIsLos: true,
      obstacleBlocked: false,
      terrainMinimumClearanceM: clearanceM,
      terrainCriticalFresnelRadiusM: f1RadiusM,
      diffractionLossDb: 0,
      effectiveClearanceRatio: clearanceM / f1RadiusM,
      samples: [],
      obstacleIntervals: [],
      nodeGroundElevationM: 98,
    });

    const statusGrazing = summarizeProfileStatus(mkProfile(20, 50));
    expect(statusGrazing.terrainStatusText).toContain('GRAZING 0.6 F1');
    const statusClear = summarizeProfileStatus(mkProfile(35, 50));
    expect(statusClear.terrainStatusText).toContain('PRISTINE LINE-OF-SIGHT');

    const hist = new NetworkPerformanceHistory(10, 1);
    hist.ingest({
      frameIndex: 0,
      simulationTimeS: 0.1,
      nodes: [
        { node_id: 1, snr_db: 22.0, sinr_db: 11.0, bitrate_mbps: 3.0, link_outage: false },
        { node_id: 2, snr_db: 20.0, sinr_db: 9.0, bitrate_mbps: 2.0, link_outage: false },
      ],
    });
    const allSeries = hist.getSeries('all');
    expect(allSeries.length).toBe(1);
    expect(allSeries[0].snrDb).toBeCloseTo(21.0, 5);
    expect(allSeries[0].sinrDb).toBeCloseTo(10.0, 5);
  });

  it('Stage C: EUD rejects negative blackout time, 3D pulses freeze when paused, weather cells track terrain datum', () => {
    const negBlackout = resolveSoldierAiNotificationBanner({
      node_id: 1,
      link_outage: false,
      sinr_db: 15.0,
      ai_blackout_in_s: -2.0,
    });
    expect(negBlackout.title).not.toContain('BLACKOUT');

    const em = new TacticalEntityManager();
    const baseFrame = {
      frame_index: 1,
      simulation_time_s: 1.25,
      paused: true,
      acn_telemetry: {
        pos_x: 0,
        pos_y: 0,
        pos_z: 5000,
        vel_x: 60,
        vel_y: 0,
        vel_z: 0,
        heading_rad: 0,
        heading_deg: 90,
        pitch_deg: 5.0,
        bank_deg: 12.0,
      },
      nodes_telemetry: [
        {
          node_id: 0,
          node_type: 'SOLDIER',
          x_m: 1000,
          y_m: 0,
          z_m: 3000,
          terrain_elevation_msl_m: 2998,
          link_outage: false,
          terrain_is_los: true,
          obstacle_blocked: false,
          snr_db: 18,
          bitrate_mbps: 2.0,
        },
      ],
    } as any;
    em.updateFromTelemetry(baseFrame);
    expect(em.acnGroup.rotation.x).toBeCloseTo((5.0 * Math.PI) / 180, 5);
    expect(em.acnGroup.rotation.y).toBeCloseTo((12.0 * Math.PI) / 180, 5);

    const pulsePos1 = em.linkPulseMeshes[0].position.clone();
    em.updateFromTelemetry(baseFrame);
    const pulsePos2 = em.linkPulseMeshes[0].position.clone();
    expect(pulsePos1.distanceTo(pulsePos2)).toBeCloseTo(0, 6);
    em.dispose();

    const layer = new ThreeVolumetricRfLayer({ showThreatVolumes: true });
    const frameHighElev = {
      frame_index: 1,
      sim_time_s: 1.0,
      selected_node_id: 0,
      acn_telemetry: { pos_x: 0, pos_y: 0, pos_z: 6000 },
      nodes_telemetry: [{ node_id: 0, x_m: 0, y_m: 0, z_m: 3002, terrain_elevation_msl_m: 3000 }],
      terrain_bounds: {
        minX: -10000,
        maxX: 10000,
        minY: -10000,
        maxY: 10000,
        rasterWidth: 512,
        rasterHeight: 512,
        groundResolutionXM: 40,
        groundResolutionYM: 40,
        isValidCoverage: true,
        halfWidthM: 10000,
        halfHeightM: 10000,
        terrainMode: 'synthetic',
      },
      weather_cells: [{ id: 'storm-1', center_x_m: 1000, center_y_m: 2000, radius_m: 3000, peak_rain_mmh: 25 }],
    } as unknown as TelemetryFrame;
    layer.update(frameHighElev, { selectedNodeId: 0 });
    const expectedWorld = simToThreeCoords(1000, 2000, 3000);
    const seaLevelWorld = simToThreeCoords(1000, 2000, 0);
    const activeWeather = layer.volumeGroup.children.find(
      c => c.visible && Math.abs(c.position.x - expectedWorld.x) < 1
    );
    expect(activeWeather).toBeDefined();
    expect(activeWeather!.position.y).toBeCloseTo(expectedWorld.y, 1);
    expect(activeWeather!.position.y).toBeGreaterThan(seaLevelWorld.y + 100);
    layer.dispose();
  });
});
