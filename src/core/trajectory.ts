/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Trajectory & Orbital Predictive Look-Ahead Engine (TypeScript Port)
 *
 * Implements:
 * 1. Constant True Airspeed (60.0 m/s +/- 0.5 m/s) along an inclined elliptical orbit
 *    parameterized via arc-length numerical integration.
 * 2. 4-State Predictive Occlusion Machine:
 *    NORMAL_LOS -> PRE_OCCLUSION_FLUSH -> HARD_SHADOW_CUTOFF -> RE_EMERGENCE_BURST.
 */

import { ACNFlightConfig, ACNWaypoint, EnvironmentConfig, RFConfig, DEFAULT_RF_CONFIG, DEFAULT_ENVIRONMENT_CONFIG } from './config';
import { LinkBudgetEngine, type LinkStatus } from './linkBudget';
import { TerrainEngine, type TerrainObstruction } from './terrain';
import type { Position3D } from '../shared/types';
import { validateClosedWaypointPath } from './waypoints';
import type { QuadSectorAntennaEngine } from './antennaArray';
import { CANONICAL_16_NODE_POSITIONS } from './nodeRegistry';
import { THEATER_BIOMES } from './biomePhysics';

export enum NodeTerrainState {
  NORMAL_LOS = 'NORMAL_LOS',
  PRE_OCCLUSION_FLUSH = 'PRE_OCCLUSION_FLUSH',
  HARD_SHADOW_CUTOFF = 'HARD_SHADOW_CUTOFF',
  RE_EMERGENCE_BURST = 'RE_EMERGENCE_BURST',
}

export interface PredictiveState {
  readonly currentState: NodeTerrainState;
  readonly timeToOcclusionS: number;
  readonly timeToEmergenceS: number;
  readonly fresnelClearanceM: number;
  readonly fresnelRateOfChangeMps: number;
  readonly predictedOutageDurationS: number;
  readonly obstacleBlocked?: boolean;
  readonly isHardShadow?: boolean;
  readonly imminentOcclusion?: boolean;
}

export interface TrajectoryKinematicsSnapshot {
  readonly t0S: number;
  readonly s0M: number;
  readonly v0Mps: number;
  readonly targetSpeedMps: number;
  readonly accelLimitMps2: number;
  readonly decelLimitMps2: number;
}

/** Position/velocity contract shared by the live simulation and look-ahead engine. */
export interface ACNTrajectory {
  getAcnPosition(tS: number): [number, number, number];
  getAcnVelocity(tS: number): [number, number, number];
  getPathPoints(numPoints?: number): [number, number][];
  getPathPoints3D(numPoints?: number): readonly (readonly [number, number, number])[];
  readonly totalLengthM: number;
  readonly currentSpeedMps: number;
  readonly targetSpeedMps: number;
  setTargetSpeed(targetSpeedMps: number, currentSimTimeS?: number): void;
  setLimits(accelLimitMps2?: number, decelLimitMps2?: number): void;
  getCurrentSpeed(tS: number): number;
  resetKinematics(initialSpeedMps?: number): void;
  getKinematicsState(): TrajectoryKinematicsSnapshot;
  restoreKinematicsState(snapshot: TrajectoryKinematicsSnapshot): void;
}

/**
 * Continuous speed-transition kinematics engine.
 *
 * Implements bounded acceleration/deceleration speed transitions:
 * v(t) ramps from v0 to targetSpeed at rates a_acc or a_dec.
 * The analytic integral of v(t) yields displacement Delta s(t - t0) in O(1) time
 * with exact position and velocity continuity at runtime speed changes and mode switches.
 */
export class TrajectoryKinematics {
  private t0S: number = 0.0;
  private s0M: number = 0.0;
  private v0Mps: number = 60.0;
  public targetSpeedMps: number = 60.0;
  public accelLimitMps2: number = 5.0;
  public decelLimitMps2: number = 5.0;

  constructor(
    initialSpeedMps: number = 60.0,
    accelLimitMps2: number = 5.0,
    decelLimitMps2: number = 5.0,
    initialDistanceM: number = 0.0,
    initialTimeS: number = 0.0
  ) {
    if (!Number.isFinite(initialSpeedMps) || initialSpeedMps < 0 || initialSpeedMps > 1000) {
      throw new Error('Initial speed must be finite and in [0, 1000] m/s.');
    }
    if (!Number.isFinite(accelLimitMps2) || accelLimitMps2 <= 0) {
      throw new Error('Acceleration limit must be a positive finite number.');
    }
    if (!Number.isFinite(decelLimitMps2) || decelLimitMps2 <= 0) {
      throw new Error('Deceleration limit must be a positive finite number.');
    }
    if (!Number.isFinite(initialDistanceM)) {
      throw new Error('Initial distance must be finite.');
    }
    if (!Number.isFinite(initialTimeS)) {
      throw new Error('Initial time must be finite.');
    }
    this.v0Mps = initialSpeedMps;
    this.targetSpeedMps = initialSpeedMps;
    this.accelLimitMps2 = accelLimitMps2;
    this.decelLimitMps2 = decelLimitMps2;
    this.s0M = initialDistanceM;
    this.t0S = initialTimeS;
  }

  public getSnapshot(): TrajectoryKinematicsSnapshot {
    return {
      t0S: this.t0S,
      s0M: this.s0M,
      v0Mps: this.v0Mps,
      targetSpeedMps: this.targetSpeedMps,
      accelLimitMps2: this.accelLimitMps2,
      decelLimitMps2: this.decelLimitMps2,
    };
  }

  public restoreSnapshot(snap: TrajectoryKinematicsSnapshot): void {
    this.t0S = snap.t0S;
    this.s0M = snap.s0M;
    this.v0Mps = snap.v0Mps;
    this.targetSpeedMps = snap.targetSpeedMps;
    this.accelLimitMps2 = snap.accelLimitMps2;
    this.decelLimitMps2 = snap.decelLimitMps2;
  }

  public setTargetSpeed(targetMps: number, currentSimTimeS: number = 0, totalLengthM: number = 1): void {
    if (!Number.isFinite(targetMps) || targetMps < 0 || targetMps > 1000) {
      throw new Error('Target speed must be finite and in [0, 1000] m/s.');
    }
    if (!Number.isFinite(currentSimTimeS)) {
      throw new Error('Current simulation time must be finite.');
    }
    if (!Number.isFinite(totalLengthM) || totalLengthM <= 0) {
      throw new Error('Trajectory total length must be a positive finite number.');
    }
    const curr = this.evaluateAtTime(currentSimTimeS, totalLengthM);
    this.t0S = currentSimTimeS;
    this.s0M = curr.distanceM;
    this.v0Mps = curr.speedMps;
    this.targetSpeedMps = targetMps;
  }

  public setLimits(accelLimitMps2?: number, decelLimitMps2?: number): void {
    if (accelLimitMps2 !== undefined) {
      if (!Number.isFinite(accelLimitMps2) || accelLimitMps2 <= 0) {
        throw new Error('Acceleration limit must be a positive finite number.');
      }
      this.accelLimitMps2 = accelLimitMps2;
    }
    if (decelLimitMps2 !== undefined) {
      if (!Number.isFinite(decelLimitMps2) || decelLimitMps2 <= 0) {
        throw new Error('Deceleration limit must be a positive finite number.');
      }
      this.decelLimitMps2 = decelLimitMps2;
    }
  }

  public reset(initialSpeedMps: number = 60.0): void {
    if (!Number.isFinite(initialSpeedMps) || initialSpeedMps < 0 || initialSpeedMps > 1000) {
      throw new Error('Initial speed must be finite and in [0, 1000] m/s.');
    }
    this.t0S = 0.0;
    this.s0M = 0.0;
    this.v0Mps = initialSpeedMps;
    this.targetSpeedMps = initialSpeedMps;
  }

  public evaluateAtTime(tS: number, totalLengthM: number): { distanceM: number; speedMps: number } {
    if (!Number.isFinite(tS)) {
      throw new Error('Simulation time must be finite.');
    }
    if (!Number.isFinite(totalLengthM) || totalLengthM <= 0) {
      throw new Error('Trajectory total length must be a positive finite number.');
    }
    const dt = tS - this.t0S;

    if (dt >= 0) {
      const v0 = this.v0Mps;
      const vt = this.targetSpeedMps;

      if (Math.abs(v0 - vt) < 1e-9) {
        let dist = (this.s0M + vt * dt) % totalLengthM;
        if (dist < 0) dist += totalLengthM;
        return { distanceM: dist, speedMps: vt };
      }

      if (v0 < vt) {
        const a = this.accelLimitMps2;
        const tRamp = (vt - v0) / a;
        if (dt <= tRamp) {
          const speed = v0 + a * dt;
          const deltaS = v0 * dt + 0.5 * a * dt * dt;
          let dist = (this.s0M + deltaS) % totalLengthM;
          if (dist < 0) dist += totalLengthM;
          return { distanceM: dist, speedMps: speed };
        } else {
          const deltaSRamp = v0 * tRamp + 0.5 * a * tRamp * tRamp;
          const deltaSConst = vt * (dt - tRamp);
          let dist = (this.s0M + deltaSRamp + deltaSConst) % totalLengthM;
          if (dist < 0) dist += totalLengthM;
          return { distanceM: dist, speedMps: vt };
        }
      } else {
        const d = this.decelLimitMps2;
        const tRamp = (v0 - vt) / d;
        if (dt <= tRamp) {
          const speed = v0 - d * dt;
          const deltaS = v0 * dt - 0.5 * d * dt * dt;
          let dist = (this.s0M + deltaS) % totalLengthM;
          if (dist < 0) dist += totalLengthM;
          return { distanceM: dist, speedMps: speed };
        } else {
          const deltaSRamp = v0 * tRamp - 0.5 * d * tRamp * tRamp;
          const deltaSConst = vt * (dt - tRamp);
          let dist = (this.s0M + deltaSRamp + deltaSConst) % totalLengthM;
          if (dist < 0) dist += totalLengthM;
          return { distanceM: dist, speedMps: vt };
        }
      }
    } else {
      const v0 = this.v0Mps;
      let dist = (this.s0M + v0 * dt) % totalLengthM;
      if (dist < 0) dist += totalLengthM;
      return { distanceM: dist, speedMps: v0 };
    }
  }
}

function safeElevationQuery(elevationFn: ((xM: number, yM: number) => number) | undefined, xM: number, yM: number, fallbackAlt: number = 3500.0): number {
  if (typeof elevationFn === 'function') {
    try {
      const val = elevationFn(xM, yM);
      if (Number.isFinite(val)) return val;
    } catch (_) {}
  }
  return Number.isFinite(fallbackAlt) ? fallbackAlt : 3500.0;
}

/**
 * Constant-Airspeed & Bounded-Acceleration Rotated Elliptical Kinematics Engine.
 *
 * Integrates arc-length parameterized orbit with bounded acceleration/deceleration
 * speed transitions and hover support.
 */
export class ACNTrajectoryEngine implements ACNTrajectory {
  public readonly flightConfig: ACNFlightConfig;
  public readonly numLutSamples: number;
  public readonly orbitPeriodS: number;
  public readonly totalLengthM: number;

  private readonly thetaLut: Float64Array;
  private readonly sLut: Float64Array;
  private readonly totalPerimeterM: number;
  private readonly kinematics: TrajectoryKinematics;
  private readonly elevationFn?: (xM: number, yM: number) => number;

  constructor(
    flightConfig: ACNFlightConfig,
    numLutSamples: number = 2048,
    elevationFn?: (xM: number, yM: number) => number
  ) {
    if (!Number.isFinite(flightConfig.loiterSpeedMps) || flightConfig.loiterSpeedMps < 0 || flightConfig.loiterSpeedMps > 1000) {
      throw new Error('Trajectory speed must be finite and in [0, 1000] m/s.');
    }
    if (!Number.isFinite(flightConfig.altitudeMslM) || !Number.isFinite(flightConfig.centerXm) || !Number.isFinite(flightConfig.centerYm) ||
        !Number.isFinite(flightConfig.loiterRadiusAM) || !Number.isFinite(flightConfig.loiterRadiusBM) ||
        flightConfig.loiterRadiusAM <= 0 || flightConfig.loiterRadiusBM <= 0 || !Number.isFinite(flightConfig.loiterRotationDeg)) {
      throw new Error('Ellipse trajectory configuration must contain finite coordinates, altitude, rotation, and positive axes.');
    }
    this.flightConfig = flightConfig;
    this.numLutSamples = numLutSamples;
    this.elevationFn = elevationFn;

    const a = this.flightConfig.loiterRadiusAM;
    const b = this.flightConfig.loiterRadiusBM;
    const v0 = this.flightConfig.loiterSpeedMps;

    this.thetaLut = new Float64Array(numLutSamples);
    this.sLut = new Float64Array(numLutSamples);

    const dTheta = (2.0 * Math.PI) / (numLutSamples - 1);
    let cumulativeS = 0.0;
    this.sLut[0] = 0.0;
    this.thetaLut[0] = 0.0;

    for (let i = 1; i < numLutSamples; i++) {
      const thetaPrev = (i - 1) * dTheta;
      const thetaCurr = i * dTheta;
      this.thetaLut[i] = thetaCurr;

      const dsPrev = Math.sqrt(
        Math.pow(a * Math.sin(thetaPrev), 2) + Math.pow(b * Math.cos(thetaPrev), 2)
      );
      const dsCurr = Math.sqrt(
        Math.pow(a * Math.sin(thetaCurr), 2) + Math.pow(b * Math.cos(thetaCurr), 2)
      );

      cumulativeS += 0.5 * (dsPrev + dsCurr) * dTheta;
      this.sLut[i] = cumulativeS;
    }

    this.totalPerimeterM = this.sLut[numLutSamples - 1];
    this.totalLengthM = this.totalPerimeterM;
    this.orbitPeriodS = v0 > 0 ? this.totalPerimeterM / v0 : Number.POSITIVE_INFINITY;

    this.kinematics = new TrajectoryKinematics(
      v0,
      flightConfig.accelerationLimitMps2,
      flightConfig.decelerationLimitMps2
    );
  }

  public get currentSpeedMps(): number {
    return this.kinematics.evaluateAtTime(0, this.totalPerimeterM).speedMps;
  }

  public get targetSpeedMps(): number {
    return this.kinematics.targetSpeedMps;
  }

  public getCurrentSpeed(tS: number): number {
    return this.kinematics.evaluateAtTime(tS, this.totalPerimeterM).speedMps;
  }

  public setTargetSpeed(targetSpeedMps: number, currentSimTimeS: number = 0): void {
    this.kinematics.setTargetSpeed(targetSpeedMps, currentSimTimeS, this.totalPerimeterM);
  }

  public setLimits(accelLimitMps2?: number, decelLimitMps2?: number): void {
    this.kinematics.setLimits(accelLimitMps2, decelLimitMps2);
  }

  public resetKinematics(initialSpeedMps?: number): void {
    this.kinematics.reset(initialSpeedMps ?? this.flightConfig.loiterSpeedMps);
  }

  public getKinematicsState(): TrajectoryKinematicsSnapshot {
    return this.kinematics.getSnapshot();
  }

  public restoreKinematicsState(snapshot: TrajectoryKinematicsSnapshot): void {
    this.kinematics.restoreSnapshot(snapshot);
  }

  /**
   * Resolves eccentric angle theta at arc-length distance using linear interpolation over arc-length LUT.
   */
  public getThetaAtDistance(dist: number): number {
    if (this.totalPerimeterM <= 0.0) return 0.0;
    let s = dist % this.totalPerimeterM;
    if (s < 0.0) s += this.totalPerimeterM;

    // Binary search over sLut
    let low = 0;
    let high = this.numLutSamples - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.sLut[mid] < s) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const idx = Math.max(1, Math.min(this.numLutSamples - 1, low));
    const s0 = this.sLut[idx - 1];
    const s1 = this.sLut[idx];
    const frac = s1 > s0 ? (s - s0) / (s1 - s0) : 0.0;

    return this.thetaLut[idx - 1] + frac * (this.thetaLut[idx] - this.thetaLut[idx - 1]);
  }

  /**
   * Resolves eccentric angle theta at time tS using current speed kinematics.
   */
  public getThetaAtTime(tS: number): number {
    if (this.totalPerimeterM <= 0.0) return 0.0;
    const { distanceM } = this.kinematics.evaluateAtTime(tS, this.totalPerimeterM);
    return this.getThetaAtDistance(distanceM);
  }

  /**
   * Calculates 3D Cartesian coordinates [x, y, z] (m) at time tS along rotated ellipse.
   */
  public getAcnPosition(tS: number): [number, number, number] {
    const a = this.flightConfig.loiterRadiusAM;
    const b = this.flightConfig.loiterRadiusBM;
    const phi = (this.flightConfig.loiterRotationDeg * Math.PI) / 180.0;
    const cx = this.flightConfig.centerXm;
    const cy = this.flightConfig.centerYm;

    const theta = this.getThetaAtTime(tS);
    const xRaw = a * Math.cos(theta);
    const yRaw = b * Math.sin(theta);

    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);

    const x = cx + xRaw * cosPhi - yRaw * sinPhi;
    const y = cy + xRaw * sinPhi + yRaw * cosPhi;
    let z = this.flightConfig.altitudeMslM;
    if (this.flightConfig.altitudeMode === 'agl') {
      const groundZ = safeElevationQuery(this.elevationFn, x, y, this.flightConfig.altitudeMslM);
      z = Math.max(groundZ + this.flightConfig.targetAglM, groundZ + 50.0);
    }

    return [x, y, z];
  }

  /**
   * Calculates tangent velocity vector [vx, vy, vz] (m/s).
   * Exact magnitude sqrt(vx^2 + vy^2) equals current speed m/s (0.0 m/s when hovering).
   */
  public getAcnVelocity(tS: number): [number, number, number] {
    const a = this.flightConfig.loiterRadiusAM;
    const b = this.flightConfig.loiterRadiusBM;
    const speed = this.getCurrentSpeed(tS);
    if (speed <= 1e-9) return [0.0, 0.0, 0.0];

    const phi = (this.flightConfig.loiterRotationDeg * Math.PI) / 180.0;

    const theta = this.getThetaAtTime(tS);
    const dsDtheta = Math.sqrt(
      Math.pow(a * Math.sin(theta), 2) + Math.pow(b * Math.cos(theta), 2)
    );
    if (dsDtheta < 1e-9) return [0.0, 0.0, 0.0];

    const dThetaDt = speed / dsDtheta;
    const vxRaw = -a * Math.sin(theta) * dThetaDt;
    const vyRaw = b * Math.cos(theta) * dThetaDt;

    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);

    const vx = vxRaw * cosPhi - vyRaw * sinPhi;
    const vy = vxRaw * sinPhi + vyRaw * cosPhi;

    let vz = 0.0;
    if (this.flightConfig.altitudeMode === 'agl') {
      const halfStepS = 0.01;
      const beforeZ = this.getAcnPosition(tS - halfStepS)[2];
      const afterZ = this.getAcnPosition(tS + halfStepS)[2];
      vz = (afterZ - beforeZ) / (2 * halfStepS);
    }

    return [vx, vy, vz];
  }

  public getPathPoints(numPoints: number = 64): [number, number][] {
    const a = this.flightConfig.loiterRadiusAM;
    const b = this.flightConfig.loiterRadiusBM;
    const phi = (this.flightConfig.loiterRotationDeg * Math.PI) / 180.0;
    const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
    const points: [number, number][] = [];
    for (let i = 0; i < numPoints; i++) {
      const theta = (2.0 * Math.PI * i) / numPoints;
      const xr = a * Math.cos(theta), yr = b * Math.sin(theta);
      points.push([
        this.flightConfig.centerXm + xr * cosPhi - yr * sinPhi,
        this.flightConfig.centerYm + xr * sinPhi + yr * cosPhi,
      ]);
    }
    return points;
  }

  public getPathPoints3D(numPoints: number = 64): readonly (readonly [number, number, number])[] {
    const a = this.flightConfig.loiterRadiusAM;
    const b = this.flightConfig.loiterRadiusBM;
    const phi = (this.flightConfig.loiterRotationDeg * Math.PI) / 180.0;
    const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
    const points: [number, number, number][] = [];
    for (let i = 0; i < numPoints; i++) {
      const theta = (2.0 * Math.PI * i) / numPoints;
      const xr = a * Math.cos(theta), yr = b * Math.sin(theta);
      const x = this.flightConfig.centerXm + xr * cosPhi - yr * sinPhi;
      const y = this.flightConfig.centerYm + xr * sinPhi + yr * cosPhi;
      let z = this.flightConfig.altitudeMslM;
      if (this.flightConfig.altitudeMode === 'agl') {
        const groundZ = safeElevationQuery(this.elevationFn, x, y, this.flightConfig.altitudeMslM);
        z = Math.max(groundZ + this.flightConfig.targetAglM, groundZ + 50.0);
      }
      points.push([x, y, z]);
    }
    return Object.freeze(points.map(p => Object.freeze(p)));
  }
}

interface WaypointSample {
  readonly distanceM: number;
  readonly segment: number;
  readonly u: number;
  readonly point: readonly [number, number];
}

/**
 * Closed, shape-limited cubic Hermite waypoint loop, sampled by arc length.
 * Shared bounded tangents keep the curve C1 at waypoints. Tangent arms are
 * limited by adjacent edge lengths to control excursions on irregular routes.
 */
export class WaypointTrajectoryEngine implements ACNTrajectory {
  public readonly flightConfig: ACNFlightConfig;
  public readonly totalLengthM: number;
  public readonly orbitPeriodS: number;

  private readonly points: readonly ACNWaypoint[];
  private readonly samples: WaypointSample[] = [];
  private readonly kinematics: TrajectoryKinematics;
  private readonly elevationFn?: (xM: number, yM: number) => number;

  constructor(
    flightConfig: ACNFlightConfig,
    samplesPerSegment: number = 512,
    elevationFn?: (xM: number, yM: number) => number
  ) {
    if (flightConfig.trajectoryMode !== 'waypoints') throw new Error('Waypoint trajectory mode must be explicit.');
    if (!Number.isFinite(flightConfig.loiterSpeedMps) || flightConfig.loiterSpeedMps < 0 || flightConfig.loiterSpeedMps > 1000) {
      throw new Error('Waypoint trajectory speed must be finite and in [0, 1000] m/s.');
    }
    if (!Number.isFinite(flightConfig.altitudeMslM)) throw new Error('ACN altitude must be finite.');
    const input = flightConfig.waypoints;
    if (!Number.isInteger(samplesPerSegment) || samplesPerSegment < 8) throw new Error('samplesPerSegment must be an integer of at least 8.');
    const copied = validateClosedWaypointPath(input);
    this.points = Object.freeze(copied);
    this.flightConfig = flightConfig;
    this.elevationFn = elevationFn;

    let distanceM = 0;
    let previous = this.evaluateSegment(0, 0);
    this.samples.push({ distanceM, segment: 0, u: 0, point: previous });
    for (let segment = 0; segment < copied.length; segment++) {
      if (segment > 0) {
        const start = this.evaluateSegment(segment, 0);
        this.samples.push({ distanceM, segment, u: 0, point: start });
        previous = start;
      }
      for (let step = 1; step <= samplesPerSegment; step++) {
        const u = step / samplesPerSegment;
        const point = this.evaluateSegment(segment, u);
        distanceM += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
        this.samples.push({ distanceM, segment, u, point });
        previous = point;
      }
    }
    if (!(distanceM > 1e-6) || !Number.isFinite(distanceM)) throw new Error('Waypoint loop is degenerate.');
    this.totalLengthM = distanceM;
    this.orbitPeriodS = flightConfig.loiterSpeedMps > 0 ? distanceM / flightConfig.loiterSpeedMps : Number.POSITIVE_INFINITY;

    this.kinematics = new TrajectoryKinematics(
      flightConfig.loiterSpeedMps,
      flightConfig.accelerationLimitMps2,
      flightConfig.decelerationLimitMps2
    );
  }

  public get currentSpeedMps(): number {
    return this.kinematics.evaluateAtTime(0, this.totalLengthM).speedMps;
  }

  public get targetSpeedMps(): number {
    return this.kinematics.targetSpeedMps;
  }

  public getCurrentSpeed(tS: number): number {
    return this.kinematics.evaluateAtTime(tS, this.totalLengthM).speedMps;
  }

  public setTargetSpeed(targetSpeedMps: number, currentSimTimeS: number = 0): void {
    this.kinematics.setTargetSpeed(targetSpeedMps, currentSimTimeS, this.totalLengthM);
  }

  public setLimits(accelLimitMps2?: number, decelLimitMps2?: number): void {
    this.kinematics.setLimits(accelLimitMps2, decelLimitMps2);
  }

  public resetKinematics(initialSpeedMps?: number): void {
    this.kinematics.reset(initialSpeedMps ?? this.flightConfig.loiterSpeedMps);
  }

  public getKinematicsState(): TrajectoryKinematicsSnapshot {
    return this.kinematics.getSnapshot();
  }

  public restoreKinematicsState(snapshot: TrajectoryKinematicsSnapshot): void {
    this.kinematics.restoreSnapshot(snapshot);
  }

  private evaluateSegment(segment: number, u: number): [number, number] {
    const count = this.points.length;
    const p1 = this.points[segment % count];
    const p2 = this.points[(segment + 1) % count];
    const tangentAt = (index: number): [number, number] => {
      const previous = this.points[(index + count - 1) % count];
      const current = this.points[index % count];
      const next = this.points[(index + 1) % count];
      const inX = current.xM - previous.xM, inY = current.yM - previous.yM;
      const outX = next.xM - current.xM, outY = next.yM - current.yM;
      const inLength = Math.hypot(inX, inY), outLength = Math.hypot(outX, outY);
      const inUx = inX / inLength, inUy = inY / inLength;
      const outUx = outX / outLength, outUy = outY / outLength;
      let tx = inUx + outUx, ty = inUy + outUy;
      let tangentLength = Math.hypot(tx, ty);
      if (tangentLength <= 1e-9) {
        tx = outUx;
        ty = outUy;
        tangentLength = 1;
      }
      // The Bézier-equivalent control arm is at most one quarter of either
      // adjacent edge, limiting excursions on acute and irregular corners.
      const magnitude = 0.75 * Math.min(inLength, outLength);
      return [tx / tangentLength * magnitude, ty / tangentLength * magnitude];
    };
    const [m1x, m1y] = tangentAt(segment);
    const [m2x, m2y] = tangentAt(segment + 1);
    const t = Math.max(0, Math.min(1, u));
    const t2 = t * t, t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return [
      h00 * p1.xM + h10 * m1x + h01 * p2.xM + h11 * m2x,
      h00 * p1.yM + h10 * m1y + h01 * p2.yM + h11 * m2y,
    ];
  }

  private distanceAtTime(tS: number): number {
    if (!Number.isFinite(tS)) throw new Error('Simulation time must be finite.');
    return this.kinematics.evaluateAtTime(tS, this.totalLengthM).distanceM;
  }

  private sampleAtDistance(distanceM: number): { segment: number; u: number; point: [number, number] } {
    let low = 0, high = this.samples.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.samples[mid].distanceM <= distanceM) low = mid + 1;
      else high = mid;
    }
    const leftIndex = Math.max(0, low - 1);
    const left = this.samples[leftIndex];
    const right = this.samples[Math.min(this.samples.length - 1, leftIndex + 1)];
    if (left.segment !== right.segment || right.distanceM <= left.distanceM) {
      return { segment: left.segment, u: left.u, point: [left.point[0], left.point[1]] };
    }
    const fraction = Math.max(0, Math.min(1, (distanceM - left.distanceM) / (right.distanceM - left.distanceM)));
    const u = left.u + fraction * (right.u - left.u);
    return { segment: left.segment, u, point: this.evaluateSegment(left.segment, u) };
  }

  private pointAtDistance(distanceM: number): [number, number] {
    return this.sampleAtDistance(distanceM).point;
  }

  private evaluateAltitude(segment: number, u: number, x: number, y: number): number {
    const count = this.points.length;
    const mode = this.flightConfig.altitudeMode;
    if (mode === 'amsl') {
      const p1 = this.points[segment % count];
      const p2 = this.points[(segment + 1) % count];
      const z1 = (p1.zM !== undefined && Number.isFinite(p1.zM)) ? p1.zM : this.flightConfig.altitudeMslM;
      const z2 = (p2.zM !== undefined && Number.isFinite(p2.zM)) ? p2.zM : this.flightConfig.altitudeMslM;
      const clampedU = Math.max(0, Math.min(1, u));
      return z1 + clampedU * (z2 - z1);
    } else if (mode === 'agl') {
      const p1 = this.points[segment % count];
      const p2 = this.points[(segment + 1) % count];
      const h1 = (p1.zM !== undefined && Number.isFinite(p1.zM)) ? p1.zM : this.flightConfig.targetAglM;
      const h2 = (p2.zM !== undefined && Number.isFinite(p2.zM)) ? p2.zM : this.flightConfig.targetAglM;
      const clampedU = Math.max(0, Math.min(1, u));
      const targetAgl = h1 + clampedU * (h2 - h1);
      const groundZ = safeElevationQuery(this.elevationFn, x, y, this.flightConfig.altitudeMslM);
      return Math.max(groundZ + targetAgl, groundZ + 50.0);
    }
    return this.flightConfig.altitudeMslM;
  }

  public getAcnPosition(tS: number): [number, number, number] {
    const dist = this.distanceAtTime(tS);
    const { segment, u, point } = this.sampleAtDistance(dist);
    const z = this.evaluateAltitude(segment, u, point[0], point[1]);
    return [point[0], point[1], z];
  }

  public getAcnVelocity(tS: number): [number, number, number] {
    const speed = this.getCurrentSpeed(tS);
    if (speed <= 1e-9) return [0, 0, 0];
    // Return the centered 20 ms position derivative used by the 50 Hz worker.
    // Its magnitude is deliberately not normalized: the arc-length table's
    // measured timing error must remain visible to link/telemetry consumers.
    const halfStepS = 0.01;
    const before = this.getAcnPosition(tS - halfStepS);
    const after = this.getAcnPosition(tS + halfStepS);
    return [
      (after[0] - before[0]) / (2 * halfStepS),
      (after[1] - before[1]) / (2 * halfStepS),
      (after[2] - before[2]) / (2 * halfStepS),
    ];
  }

  public getPathPoints(numPoints: number = 64): [number, number][] {
    if (!Number.isInteger(numPoints) || numPoints < 3) throw new Error('numPoints must be an integer of at least 3.');
    return Array.from({ length: numPoints }, (_, i) => this.pointAtDistance(this.totalLengthM * i / numPoints));
  }

  public getPathPoints3D(numPoints: number = 64): readonly (readonly [number, number, number])[] {
    if (!Number.isInteger(numPoints) || numPoints < 3) throw new Error('numPoints must be an integer of at least 3.');
    const result: [number, number, number][] = [];
    for (let i = 0; i < numPoints; i++) {
      const dist = (this.totalLengthM * i) / numPoints;
      const { segment, u, point } = this.sampleAtDistance(dist);
      const z = this.evaluateAltitude(segment, u, point[0], point[1]);
      result.push([point[0], point[1], z]);
    }
    return Object.freeze(result.map(p => Object.freeze(p)));
  }

  /** Segment starts derived from the same chord-length and kinematics table used for timing. */
  public getSegmentBoundaryTimesS(): number[] {
    const snap = this.kinematics.getSnapshot();
    const boundarySamples = this.samples.filter(sample => sample.u === 0);
    return boundarySamples.map(sample => {
      const targetS = sample.distanceM;
      // Uniform speed fast-path (preserves exact division when steady-state)
      if (Math.abs(snap.v0Mps - snap.targetSpeedMps) < 1e-9 && snap.s0M === 0 && snap.t0S === 0) {
        return snap.targetSpeedMps > 0 ? targetS / snap.targetSpeedMps : 0;
      }
      // Exact inverse integration from kinematics snapshot
      const dsNeeded = targetS - (snap.s0M % this.totalLengthM);
      const dsPos = dsNeeded >= 0 ? dsNeeded : dsNeeded + this.totalLengthM;
      const v0 = snap.v0Mps;
      const vt = snap.targetSpeedMps;
      if (Math.abs(v0 - vt) < 1e-9) {
        return vt > 0 ? snap.t0S + dsPos / vt : snap.t0S;
      }
      const accel = v0 < vt ? snap.accelLimitMps2 : -snap.decelLimitMps2;
      const tRamp = (vt - v0) / accel;
      const dsRamp = v0 * tRamp + 0.5 * accel * tRamp * tRamp;
      if (dsPos <= dsRamp + 1e-9) {
        const disc = Math.max(0, v0 * v0 + 2 * accel * dsPos);
        const dt = (-v0 + Math.sqrt(disc)) / accel;
        return snap.t0S + Math.max(0, dt);
      }
      const dtConst = vt > 0 ? (dsPos - dsRamp) / vt : 0;
      return snap.t0S + tRamp + dtConst;
    });
  }
}

export function createACNTrajectory(
  flightConfig: ACNFlightConfig,
  previousState?: TrajectoryKinematicsSnapshot,
  elevationFn?: (xM: number, yM: number) => number
): ACNTrajectory {
  const engine = flightConfig.trajectoryMode === 'waypoints'
    ? new WaypointTrajectoryEngine(flightConfig, 512, elevationFn)
    : new ACNTrajectoryEngine(flightConfig, 2048, elevationFn);
  if (previousState) {
    engine.restoreKinematicsState(previousState);
  }
  return engine;
}

export interface CachedLookaheadEntry {
  readonly nodeId: number;
  readonly evaluatedSimTimeS: number;
  readonly evaluatedFrameIndex: number;
  readonly nodePosition: Position3D;
  readonly rawPrediction: PredictiveState;
  readonly spatialRevision: number;
}

/**
 * Predictive Look-Ahead Machine.
 *
 * Forwards UAV trajectory across terrain to anticipate mountain shadow entry
 * and exit events before physical LOS collapse.
 */
export class PredictiveLookAheadEngine {
  public readonly terrainEngine: TerrainEngine;
  public readonly linkBudgetEngine: LinkBudgetEngine;
  public readonly rfConfig: RFConfig;
  public envConfig: EnvironmentConfig;
  public readonly flightConfig: ACNFlightConfig;
  public readonly trajectoryEngine: ACNTrajectory;

  public horizonS: number;
  public dtStepS: number;
  public warningTimeThresholdS: number;

  private readonly lookaheadCache: Map<number, CachedLookaheadEntry> = new Map();

  /**
   * Deterministically maps a stable node ID to an interleaved lookahead phase offset.
   * Using nodeId ensures assignment is invariant to array reordering, insertions, or deletions.
   */
  public static getNodeLookaheadPhase(nodeId: number, intervalFrames: number = 5): number {
    if (intervalFrames <= 1) return 0;
    return ((nodeId % intervalFrames) + intervalFrames) % intervalFrames;
  }

  public getCachedEntry(nodeId: number): CachedLookaheadEntry | undefined {
    return this.lookaheadCache.get(nodeId);
  }

  public storeCachedEntry(nodeId: number, entry: CachedLookaheadEntry): void {
    this.lookaheadCache.set(nodeId, entry);
  }

  public invalidateNode(nodeId: number): void {
    this.lookaheadCache.delete(nodeId);
  }

  public invalidateAll(): void {
    this.lookaheadCache.clear();
  }

  public getCacheSize(): number {
    return this.lookaheadCache.size;
  }

  /**
   * Propagates cached predictive state forward by dtElapsedS and reconciles with
   * authoritative instantaneous 50 Hz physical obstruction.
   *
   * Mathematical Safety Invariants:
   * 1. Physically blocked ray (LOS=false) CANNOT evaluate to NORMAL_LOS or PRE_OCCLUSION_FLUSH.
   * 2. Physically clear ray (LOS=true) CANNOT evaluate to HARD_SHADOW_CUTOFF or RE_EMERGENCE_BURST.
   * 3. Intervening frames advance T_occ and T_em monotonically by dtElapsedS.
   */
  public reconcilePredictiveState(
    cached: PredictiveState,
    dtElapsedS: number,
    currentObs: TerrainObstruction | { isLos: boolean; obstacleBlocked?: boolean; minClearanceM: number; isHardShadow?: boolean },
    ls?: LinkStatus
  ): PredictiveState {
    const isWorkingLink = Boolean(ls && !ls.isOutage && ls.bitrateBps > 0 && !ls.obstacleBlocked);
    const isPhysicallyBlocked = (ls?.isRelayed && isWorkingLink)
      ? false
      : (!currentObs.isLos || (currentObs.obstacleBlocked ?? false));
    const isHardShadow = isWorkingLink ? false : isPhysicallyBlocked;

    if (isPhysicallyBlocked) {
      const tEm = Number.isFinite(cached.timeToEmergenceS)
        ? Math.max(0.0, cached.timeToEmergenceS - dtElapsedS)
        : Number.POSITIVE_INFINITY;
      const state = tEm <= 1.0 ? NodeTerrainState.RE_EMERGENCE_BURST : NodeTerrainState.HARD_SHADOW_CUTOFF;
      return {
        currentState: state,
        timeToOcclusionS: 0.0,
        timeToEmergenceS: tEm,
        fresnelClearanceM: currentObs.minClearanceM,
        fresnelRateOfChangeMps: cached.fresnelRateOfChangeMps,
        predictedOutageDurationS: cached.predictedOutageDurationS,
        obstacleBlocked: currentObs.obstacleBlocked ?? false,
        isHardShadow,
        imminentOcclusion: false,
      };
    } else {
      const tOcc = Number.isFinite(cached.timeToOcclusionS)
        ? Math.max(0.0, cached.timeToOcclusionS - dtElapsedS)
        : Number.POSITIVE_INFINITY;
      const isImminent = Number.isFinite(tOcc) && tOcc > 0 && tOcc <= this.warningTimeThresholdS;
      const state = isImminent ? NodeTerrainState.PRE_OCCLUSION_FLUSH : NodeTerrainState.NORMAL_LOS;
      return {
        currentState: state,
        timeToOcclusionS: tOcc,
        timeToEmergenceS: 0.0,
        fresnelClearanceM: currentObs.minClearanceM,
        fresnelRateOfChangeMps: cached.fresnelRateOfChangeMps,
        predictedOutageDurationS: cached.predictedOutageDurationS,
        obstacleBlocked: currentObs.obstacleBlocked ?? false,
        isHardShadow: false,
        imminentOcclusion: isImminent,
      };
    }
  }

  constructor(
    terrainEngine: TerrainEngine,
    linkBudgetEngine: LinkBudgetEngine,
    rfConfig: RFConfig,
    envConfig: EnvironmentConfig,
    flightConfig: ACNFlightConfig,
    trajectoryEngine?: ACNTrajectory,
    options?: {
      horizonS?: number;
      dtStepS?: number;
      warningTimeThresholdS?: number;
    }
  ) {
    this.terrainEngine = terrainEngine;
    this.linkBudgetEngine = linkBudgetEngine;
    this.rfConfig = rfConfig;
    this.envConfig = envConfig;
    this.flightConfig = flightConfig;
    this.trajectoryEngine = trajectoryEngine ?? createACNTrajectory(
      flightConfig,
      undefined,
      (x, y) => terrainEngine.getElevation(x, y)
    );
    this.horizonS = options?.horizonS ?? 15.0;
    this.dtStepS = options?.dtStepS ?? 0.5;
    this.warningTimeThresholdS = options?.warningTimeThresholdS ?? 3.0;
  }

  public setEnvConfig(envConfig: EnvironmentConfig): void {
    this.envConfig = envConfig;
  }

  public setDemLookaheadErrorStdM(demErrorStdM: number): void {
    this.envConfig = new EnvironmentConfig({
      ...this.envConfig,
      demLookaheadErrorStdM: demErrorStdM,
    });
  }

  public evaluatePredictiveState(
    nodePos: Position3D,
    currentSimTimeS: number,
    currentObs?: TerrainObstruction,
    nodeId?: number,
    antennaEngine?: QuadSectorAntennaEngine,
    ls?: LinkStatus
  ): PredictiveState {
    const demError = this.envConfig.demLookaheadErrorStdM ?? 0.0;
    const obs =
      currentObs ??
      this.terrainEngine.evaluateTerrainObstruction(
        nodePos,
        this.trajectoryEngine.getAcnPosition(currentSimTimeS),
        this.rfConfig,
        this.envConfig
      );

    const nextPos = this.trajectoryEngine.getAcnPosition(currentSimTimeS + this.dtStepS);
    const nextObs = this.terrainEngine.evaluateTerrainObstruction(
      nodePos,
      nextPos,
      this.rfConfig,
      this.envConfig,
      100.0,
      demError
    );
    const fresnelRateOfChangeMps =
      (nextObs.minClearanceM - obs.minClearanceM) / this.dtStepS;

    const steps = Math.floor(this.horizonS / this.dtStepS);

    const isStepTotalOutage = (futureT: number, futureAcn: Position3D, futureObs: TerrainObstruction): boolean => {
      if (!futureObs.isLos || Boolean(futureObs.obstacleBlocked)) return true;
      if (antennaEngine && nodeId !== undefined) {
        const futureVel = this.trajectoryEngine.getAcnVelocity(futureT);
        const futureSectorEval = antennaEngine.evaluateNodeSector(
          nodeId,
          futureAcn,
          futureVel,
          nodePos,
          this.rfConfig.acnAntennaGainDbi,
          false
        );
        const dx = futureAcn[0] - nodePos[0];
        const dy = futureAcn[1] - nodePos[1];
        const dz = futureAcn[2] - nodePos[2];
        const slantRangeM = Math.hypot(dx, dy, dz);

        let futureJammerInterferenceDbm: number | undefined = undefined;
        if (this.envConfig.jammerEnabled) {
          const jX = this.envConfig.jammerPosEnu[0];
          const jY = this.envConfig.jammerPosEnu[1];
          const jZTerrain = this.terrainEngine.getElevation(jX, jY);
          const jZ = Number.isFinite(jZTerrain) ? jZTerrain + 3.0 : 3.0;
          const jammerPos: Position3D = [jX, jY, jZ];
          const dJ = Math.max(Math.hypot(futureAcn[0] - jX, futureAcn[1] - jY, futureAcn[2] - jZ), 1.0);
          const jammerObs = this.terrainEngine.evaluateTerrainObstruction(
            jammerPos,
            futureAcn,
            this.rfConfig,
            this.envConfig,
            100.0,
            demError
          );
          const fsplJ = LinkBudgetEngine.computeFsplDb(dJ, this.rfConfig.carrierFrequencyHz, this.rfConfig.speedOfLight);
          const gasJ = LinkBudgetEngine.computeGaseousAttenuationDb(dJ, jZ, futureAcn[2], this.rfConfig.carrierFrequencyHz);
          const freezingIsothermM = THEATER_BIOMES[this.terrainEngine.activeBiomeId]?.freezingIsothermM ?? 4800.0;
          const rainJ = LinkBudgetEngine.computeRainAttenuationDb(dJ, this.envConfig, jZ, futureAcn[2], freezingIsothermM, this.rfConfig.carrierFrequencyHz);
          const lossJ = fsplJ + (jammerObs.diffractionLossDb ?? 0.0) + gasJ + rainJ + this.rfConfig.cableLossDb;
          const jammerSectorEval = antennaEngine.evaluateNodeSector(
            -999,
            futureAcn,
            futureVel,
            jammerPos,
            this.rfConfig.acnAntennaGainDbi,
            false
          );
          const activeSec = futureSectorEval.activeSectorId;
          const gJammerSector = jammerSectorEval.allSectorGainsDbi[activeSec];
          futureJammerInterferenceDbm = this.envConfig.jammerEirpDbm + gJammerSector - lossJ;
        }

        const evalNodeType = ls?.nodeType ?? (nodeId === 0 ? 'mcp' : 'soldier');
        const futureLs = this.linkBudgetEngine.evaluateLink({
          nodeType: evalNodeType,
          slantRangeM,
          diffractionLossDb: futureObs.diffractionLossDb ?? 0.0,
          rf: this.rfConfig,
          env: this.envConfig,
          obstacleBlocked: Boolean(futureObs.obstacleBlocked),
          sectorEval: futureSectorEval,
          nodeAltM: nodePos[2],
          acnAltM: futureAcn[2],
          crestRadiusM: futureObs.crestRadiusM,
          curvatureLossDb: futureObs.curvatureLossDb,
          jammerInterferenceDbm: futureJammerInterferenceDbm,
          biomeId: this.terrainEngine.activeBiomeId,
        });
        if (futureLs.isOutage || futureLs.bitrateBps <= 0) return true;
      }
      return false;
    };

    const isStepOcclusionOrSevereDegradation = (
      futureT: number,
      futureAcn: Position3D,
      futureObs: TerrainObstruction
    ): boolean => {
      if (!futureObs.isLos || Boolean(futureObs.obstacleBlocked)) return true;
      const currentDiffDb = obs.diffractionLossDb ?? 0.0;
      const futureDiffDb = futureObs.diffractionLossDb ?? 0.0;
      if (futureDiffDb >= currentDiffDb + 8.0) return true;

      const dx = futureAcn[0] - nodePos[0];
      const dy = futureAcn[1] - nodePos[1];
      const dz = futureAcn[2] - nodePos[2];
      const slantRangeM = Math.hypot(dx, dy, dz);

      let futureSectorEval: any = undefined;
      let futureJammerInterferenceDbm: number | undefined = undefined;

      if (antennaEngine && nodeId !== undefined) {
        const futureVel = this.trajectoryEngine.getAcnVelocity(futureT);
        futureSectorEval = antennaEngine.evaluateNodeSector(
          nodeId,
          futureAcn,
          futureVel,
          nodePos,
          this.rfConfig.acnAntennaGainDbi,
          false
        );

        if (this.envConfig.jammerEnabled) {
          const jX = this.envConfig.jammerPosEnu[0];
          const jY = this.envConfig.jammerPosEnu[1];
          const jZTerrain = this.terrainEngine.getElevation(jX, jY);
          const jZ = Number.isFinite(jZTerrain) ? jZTerrain + 3.0 : 3.0;
          const jammerPos: Position3D = [jX, jY, jZ];
          const dJ = Math.max(Math.hypot(futureAcn[0] - jX, futureAcn[1] - jY, futureAcn[2] - jZ), 1.0);
          const jammerObs = this.terrainEngine.evaluateTerrainObstruction(
            jammerPos,
            futureAcn,
            this.rfConfig,
            this.envConfig,
            100.0,
            demError
          );
          const fsplJ = LinkBudgetEngine.computeFsplDb(dJ, this.rfConfig.carrierFrequencyHz, this.rfConfig.speedOfLight);
          const gasJ = LinkBudgetEngine.computeGaseousAttenuationDb(dJ, jZ, futureAcn[2], this.rfConfig.carrierFrequencyHz);
          const freezingIsothermM = THEATER_BIOMES[this.terrainEngine.activeBiomeId]?.freezingIsothermM ?? 4800.0;
          const rainJ = LinkBudgetEngine.computeRainAttenuationDb(dJ, this.envConfig, jZ, futureAcn[2], freezingIsothermM, this.rfConfig.carrierFrequencyHz);
          const lossJ = fsplJ + (jammerObs.diffractionLossDb ?? 0.0) + gasJ + rainJ + this.rfConfig.cableLossDb;
          const jammerSectorEval = antennaEngine.evaluateNodeSector(
            -999,
            futureAcn,
            futureVel,
            jammerPos,
            this.rfConfig.acnAntennaGainDbi,
            false
          );
          const activeSec = futureSectorEval.activeSectorId;
          const gJammerSector = jammerSectorEval.allSectorGainsDbi[activeSec];
          futureJammerInterferenceDbm = this.envConfig.jammerEirpDbm + gJammerSector - lossJ;
        }
      }

      const evalNodeType = ls?.nodeType ?? (nodeId === 0 ? 'mcp' : 'soldier');
      const futureLs = this.linkBudgetEngine.evaluateLink({
        nodeType: evalNodeType,
        slantRangeM,
        diffractionLossDb: futureObs.diffractionLossDb ?? 0.0,
        rf: this.rfConfig,
        env: this.envConfig,
        obstacleBlocked: Boolean(futureObs.obstacleBlocked),
        sectorEval: futureSectorEval,
        nodeAltM: nodePos[2],
        acnAltM: futureAcn[2],
        crestRadiusM: futureObs.crestRadiusM,
        curvatureLossDb: futureObs.curvatureLossDb,
        jammerInterferenceDbm: futureJammerInterferenceDbm,
        biomeId: this.terrainEngine.activeBiomeId,
      });

      if (futureLs.isOutage || futureLs.bitrateBps <= 0) return true;
      if (ls && ls.bitrateBps > 0 && futureLs.bitrateBps <= 0.5 * ls.bitrateBps) return true;
      if (ls && Number.isFinite(ls.snrDb) && Number.isFinite(futureLs.snrDb) && (ls.snrDb - futureLs.snrDb > 10.0)) return true;

      return false;
    };

    const isCurrentlyOutage = (ls?.isRelayed && !ls.isOutage && ls.bitrateBps > 0)
      ? false
      : (!obs.isLos || Boolean(obs.obstacleBlocked) || Boolean(ls && ls.isOutage));
    if (isCurrentlyOutage) {
      // Regime A: Hard shadow (Optical ray blocked)
      let timeToEmergenceS = Number.POSITIVE_INFINITY;

      for (let step = 1; step <= steps; step++) {
        const futureT = currentSimTimeS + step * this.dtStepS;
        const futureAcn = step === 1 ? nextPos : this.trajectoryEngine.getAcnPosition(futureT);
        const futureObs =
          step === 1
            ? nextObs
            : this.terrainEngine.evaluateTerrainObstruction(
                nodePos,
                futureAcn,
                this.rfConfig,
                this.envConfig,
                100.0,
                demError
              );
        if (!isStepTotalOutage(futureT, futureAcn, futureObs)) {
          timeToEmergenceS = step * this.dtStepS;
          break;
        }
      }

      const predictedOutageDurationS = Number.isFinite(timeToEmergenceS) ? timeToEmergenceS : 0.0;
      const state =
        timeToEmergenceS <= 1.0
          ? NodeTerrainState.RE_EMERGENCE_BURST
          : NodeTerrainState.HARD_SHADOW_CUTOFF;

      const isWorkingLink = Boolean(ls && !ls.isOutage && ls.bitrateBps > 0 && !ls.obstacleBlocked);
      const isHardShadow = isWorkingLink ? false : true;

      return {
        currentState: state,
        timeToOcclusionS: 0.0,
        timeToEmergenceS,
        fresnelClearanceM: obs.minClearanceM,
        fresnelRateOfChangeMps,
        predictedOutageDurationS,
        obstacleBlocked: obs.obstacleBlocked,
        isHardShadow,
        imminentOcclusion: false,
      };
    } else {
      // Regime B: Unobstructed Line-of-Sight
      let timeToOcclusionS = Number.POSITIVE_INFINITY;
      let predictedOutageDurationS = 0.0;
      let occlusionStep: number | null = null;

      for (let step = 1; step <= steps; step++) {
        const futureT = currentSimTimeS + step * this.dtStepS;
        const futureAcn = step === 1 ? nextPos : this.trajectoryEngine.getAcnPosition(futureT);
        const futureObs =
          step === 1
            ? nextObs
            : this.terrainEngine.evaluateTerrainObstruction(
                nodePos,
                futureAcn,
                this.rfConfig,
                this.envConfig,
                100.0,
                demError
              );
        if (isStepOcclusionOrSevereDegradation(futureT, futureAcn, futureObs)) {
          timeToOcclusionS = step * this.dtStepS;
          occlusionStep = step;
          break;
        }
      }

      if (occlusionStep !== null) {
        let emergenceFound = false;
        for (let step = occlusionStep + 1; step <= steps; step++) {
          const futureT = currentSimTimeS + step * this.dtStepS;
          const futureAcn = this.trajectoryEngine.getAcnPosition(futureT);
          const futureObs = this.terrainEngine.evaluateTerrainObstruction(
            nodePos,
            futureAcn,
            this.rfConfig,
            this.envConfig,
            100.0,
            demError
          );
          if (!isStepTotalOutage(futureT, futureAcn, futureObs)) {
            predictedOutageDurationS = (step - occlusionStep) * this.dtStepS;
            emergenceFound = true;
            break;
          }
        }
        if (!emergenceFound) {
          predictedOutageDurationS = (steps - occlusionStep) * this.dtStepS;
        }
      }

      const isImminent =
        Number.isFinite(timeToOcclusionS) &&
        timeToOcclusionS > 0 &&
        timeToOcclusionS <= this.warningTimeThresholdS;
      const state = isImminent
        ? NodeTerrainState.PRE_OCCLUSION_FLUSH
        : NodeTerrainState.NORMAL_LOS;

      return {
        currentState: state,
        timeToOcclusionS,
        timeToEmergenceS: 0.0,
        fresnelClearanceM: obs.minClearanceM,
        fresnelRateOfChangeMps,
        predictedOutageDurationS,
        obstacleBlocked: obs.obstacleBlocked,
        isHardShadow: false,
        imminentOcclusion: isImminent,
      };
    }
  }
}

// ----------------------------------------------------------------------------
// Aerospace Flight Pattern Generators & Flight Plan Profiler
// ----------------------------------------------------------------------------

export type FlightPatternType = 'ellipse_orbit' | 'racetrack_hold' | 'figure8_valley' | 'canyon_transit';

export interface FlightPatternOptions {
  readonly cruiseAltM?: number;
  readonly centerXm?: number;
  readonly centerYm?: number;
  readonly radiusAM?: number;
  readonly radiusBM?: number;
  readonly rotationDeg?: number;
  readonly legLengthM?: number;
  readonly turnRadiusM?: number;
}

export interface FlightPlanProfileSample {
  readonly distKm: number;
  readonly acnAltM: number;
  readonly demAltM: number;
  readonly aglM: number;
  readonly bankDeg: number;
  readonly cfitWarning: boolean;
}

export interface FlightPlanEnvelopeSummary {
  readonly totalDistanceKm: number;
  readonly orbitPeriodS: number;
  readonly minClearanceAglM: number;
  readonly minTurnRadiusM: number;
  readonly peakBankAngleDeg: number;
  readonly cfitWarningCount: number;
  readonly predictedLoSCoveragePct: number;
  readonly samples: readonly FlightPlanProfileSample[];
}

/**
 * Generates first-principles parameterized aerospace waypoint paths for tactical ACN flight plans.
 */
export function generateFlightPatternWaypoints(
  patternType: FlightPatternType,
  options: FlightPatternOptions = {}
): readonly ACNWaypoint[] {
  const cruiseAlt = Number.isFinite(options.cruiseAltM) ? options.cruiseAltM! : 5000.0;
  const centerX = options.centerXm ?? 0.0;
  const centerY = options.centerYm ?? 0.0;
  const rotationDeg = options.rotationDeg ?? (patternType === 'ellipse_orbit' ? 35.0 : 0.0);

  switch (patternType) {
    case 'ellipse_orbit': {
      const count = 8;
      const a = options.radiusAM ?? 20000.0;
      const b = options.radiusBM ?? 10000.0;
      const rad = (rotationDeg * Math.PI) / 180.0;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const waypoints: ACNWaypoint[] = [];

      for (let k = 0; k < count; k++) {
        const theta = (2.0 * Math.PI * k) / count;
        const xLoc = a * Math.cos(theta);
        const yLoc = b * Math.sin(theta);
        const x = centerX + xLoc * cosR - yLoc * sinR;
        const y = centerY + xLoc * sinR + yLoc * cosR;
        waypoints.push({
          xM: Math.round(x * 10) / 10,
          yM: Math.round(y * 10) / 10,
          zM: cruiseAlt,
        });
      }
      return validateClosedWaypointPath(waypoints);
    }

    case 'racetrack_hold': {
      const L = options.legLengthM ?? (options.radiusAM ? options.radiusAM * 1.5 : 24000.0);
      const R = options.turnRadiusM ?? (options.radiusBM ?? 8000.0);
      const rad = (rotationDeg * Math.PI) / 180.0;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const halfL = L / 2.0;

      // 8 waypoints: 2 straight parallel legs and 2 semicircular endcaps (constant radius R)
      // Leg 1 (Eastbound): WP0 -> WP1 along y = -R
      // Turn 1 (East endcap): WP2, WP3
      // Leg 2 (Westbound): WP4 -> WP5 along y = +R
      // Turn 2 (West endcap): WP6, WP7
      const localPoints: [number, number][] = [
        [-halfL, -R],
        [halfL, -R],
        [halfL + R * Math.SQRT1_2, -R * Math.SQRT1_2],
        [halfL + R * Math.SQRT1_2, R * Math.SQRT1_2],
        [halfL, R],
        [-halfL, R],
        [-halfL - R * Math.SQRT1_2, R * Math.SQRT1_2],
        [-halfL - R * Math.SQRT1_2, -R * Math.SQRT1_2],
      ];

      const waypoints: ACNWaypoint[] = localPoints.map(([xLoc, yLoc]) => {
        const x = centerX + xLoc * cosR - yLoc * sinR;
        const y = centerY + xLoc * sinR + yLoc * cosR;
        return {
          xM: Math.round(x * 10) / 10,
          yM: Math.round(y * 10) / 10,
          zM: cruiseAlt,
        };
      });
      return validateClosedWaypointPath(waypoints);
    }

    case 'figure8_valley': {
      const A = options.radiusAM ?? 18000.0;
      const B = options.radiusBM ?? 24000.0;
      const rad = (rotationDeg * Math.PI) / 180.0;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const count = 8;
      const waypoints: ACNWaypoint[] = [];

      for (let k = 0; k < count; k++) {
        const theta = (2.0 * Math.PI * k) / count;
        // Lemniscate of Gerono / Figure-8: x(theta) = A * sin(theta), y(theta) = B * sin(theta) * cos(theta)
        const xLoc = A * Math.sin(theta);
        const yLoc = B * Math.sin(theta) * Math.cos(theta);
        const x = centerX + xLoc * cosR - yLoc * sinR;
        const y = centerY + xLoc * sinR + yLoc * cosR;
        waypoints.push({
          xM: Math.round(x * 10) / 10,
          yM: Math.round(y * 10) / 10,
          zM: cruiseAlt,
        });
      }
      return validateClosedWaypointPath(waypoints);
    }

    case 'canyon_transit': {
      const rad = (rotationDeg * Math.PI) / 180.0;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const altDelta = cruiseAlt - 5000.0;

      // 6-waypoint terrain-skimming alpine corridor route with stepped waypoint altitudes:
      // 4,800 m -> 5,350 m (high mountain ridge/pass) -> 4,900 m MSL
      const localCorridor: [number, number, number][] = [
        [-16000.0, -10000.0, 4800.0 + altDelta],
        [-8000.0, -4000.0, 5050.0 + altDelta],
        [2000.0, 3000.0, 5350.0 + altDelta],
        [14000.0, 9000.0, 4900.0 + altDelta],
        [10000.0, 15000.0, 5100.0 + altDelta],
        [-6000.0, 8000.0, 4950.0 + altDelta],
      ];

      const waypoints: ACNWaypoint[] = localCorridor.map(([xLoc, yLoc, zAlt]) => {
        const x = centerX + xLoc * cosR - yLoc * sinR;
        const y = centerY + xLoc * sinR + yLoc * cosR;
        return {
          xM: Math.round(x * 10) / 10,
          yM: Math.round(y * 10) / 10,
          zM: Math.round(zAlt),
        };
      });
      return validateClosedWaypointPath(waypoints);
    }

    default:
      throw new Error(`Unsupported flight pattern type: ${patternType}`);
  }
}

/**
 * Evaluates the full aerodynamic envelope and vertical terrain clearance profile of a flight plan.
 * Samples N = 64 equidistant points, computing AGL, curvature kappa, coordinated bank angle phi,
 * minimum turn radius R_min, and predicted route Line-of-Sight coverage across tactical ground nodes.
 */
export function evaluateFlightPlanProfile(
  waypointsOrTrajectory: readonly ACNWaypoint[] | ACNTrajectory,
  airspeedMps: number = 50.0,
  terrainEngine?: TerrainEngine | { getElevation(x: number, y: number): number; getElevationAt?(x: number, y: number): number },
  groundNodes?: readonly { position: readonly [number, number] | Position3D; nodeId: number }[]
): FlightPlanEnvelopeSummary {
  const V = Number.isFinite(airspeedMps) && airspeedMps > 0 ? airspeedMps : 50.0;
  const G_CONST = 9.80665;

  const getElev = (x: number, y: number): number => {
    if (!terrainEngine) return 3500.0;
    const val = typeof (terrainEngine as any).getElevationAt === 'function'
      ? (terrainEngine as any).getElevationAt(x, y)
      : (typeof terrainEngine.getElevation === 'function' ? terrainEngine.getElevation(x, y) : 3500.0);
    return Number.isFinite(val) ? val : 3500.0;
  };

  let traj: ACNTrajectory;
  if (Array.isArray(waypointsOrTrajectory)) {
    const waypoints = validateClosedWaypointPath(waypointsOrTrajectory);
    const firstZ = waypoints.find(w => w.zM !== undefined && Number.isFinite(w.zM))?.zM ?? 5000.0;
    const flightConfig = new ACNFlightConfig({
      trajectoryMode: 'waypoints',
      waypoints,
      loiterSpeedMps: V,
      altitudeMode: 'amsl',
      altitudeMslM: firstZ,
    });
    traj = new WaypointTrajectoryEngine(flightConfig, 512, getElev);
  } else {
    traj = waypointsOrTrajectory as ACNTrajectory;
  }

  const N = 64;
  const totalLengthM = traj.totalLengthM;
  const orbitPeriodS = totalLengthM > 0 ? totalLengthM / V : 0;
  const samples: FlightPlanProfileSample[] = [];

  let peakBankAngleDeg = 0.0;
  let minClearanceAglM = Number.POSITIVE_INFINITY;
  let cfitWarningCount = 0;
  let maxCurvature = 0.0;

  for (let k = 0; k < N; k++) {
    const distM = (k / N) * totalLengthM;
    const distKm = Math.round((distM / 1000.0) * 100) / 100;
    const tS = orbitPeriodS > 0 ? (k / N) * orbitPeriodS : 0.0;

    const pos = traj.getAcnPosition(tS);
    const acnAltM = Math.round(pos[2] * 10) / 10;
    const demAltM = Math.round(getElev(pos[0], pos[1]) * 10) / 10;
    const aglM = Math.round((acnAltM - demAltM) * 10) / 10;
    const cfitWarning = aglM < 300.0;

    if (cfitWarning) {
      cfitWarningCount++;
    }
    if (aglM < minClearanceAglM) {
      minClearanceAglM = aglM;
    }

    // Robust centered finite differences for velocity and acceleration
    const dt = Math.max(0.2, Math.min(2.0, orbitPeriodS > 0 ? orbitPeriodS / 256.0 : 1.0));
    const pPrev = traj.getAcnPosition(tS - dt);
    const pNow = pos;
    const pNext = traj.getAcnPosition(tS + dt);

    const vx = (pNext[0] - pPrev[0]) / (2.0 * dt);
    const vy = (pNext[1] - pPrev[1]) / (2.0 * dt);
    const ax = (pNext[0] - 2.0 * pNow[0] + pPrev[0]) / (dt * dt);
    const ay = (pNext[1] - 2.0 * pNow[1] + pPrev[1]) / (dt * dt);

    const vHorizSq = vx * vx + vy * vy;
    const rawCurSpeed = typeof (traj as any).getCurrentSpeed === 'function'
      ? Number((traj as any).getCurrentSpeed(tS))
      : V;
    const vInstSq = Number.isFinite(rawCurSpeed) && rawCurSpeed > 1e-3 ? rawCurSpeed * rawCurSpeed : vHorizSq;
    let kappa = 0.0;
    let bankDeg = 0.0;

    if (vHorizSq > 1e-4) {
      const cross = Math.abs(vx * ay - vy * ax);
      kappa = cross / Math.pow(vHorizSq, 1.5);
      if (Number.isFinite(kappa)) {
        if (kappa > maxCurvature) maxCurvature = kappa;
        const tanPhi = (vInstSq * kappa) / G_CONST;
        bankDeg = (180.0 / Math.PI) * Math.atan(tanPhi);
        bankDeg = Math.round(bankDeg * 10) / 10;
      }
    }

    if (Math.abs(bankDeg) > peakBankAngleDeg) {
      peakBankAngleDeg = Math.abs(bankDeg);
    }

    samples.push({
      distKm,
      acnAltM,
      demAltM,
      aglM,
      bankDeg,
      cfitWarning,
    });
  }

  // Minimum turn radius: R_min = 1 / maxCurvature (derived directly from geometry) or V^2 / (g * tan(max|phi|))
  let minTurnRadiusM = Number.POSITIVE_INFINITY;
  if (maxCurvature > 1e-9) {
    minTurnRadiusM = Math.round(1.0 / maxCurvature);
  } else if (peakBankAngleDeg > 1e-4) {
    const tanPeak = Math.tan((peakBankAngleDeg * Math.PI) / 180.0);
    minTurnRadiusM = Math.round((V * V) / (G_CONST * tanPeak));
  }

  // 12 route samples for LoS coverage estimation
  let predictedLoSCoveragePct = 100.0;
  if (terrainEngine) {
    const nodes = (groundNodes && groundNodes.length > 0)
      ? groundNodes
      : CANONICAL_16_NODE_POSITIONS.map((pos, idx) => ({
          position: [pos[0], pos[1], getElev(pos[0], pos[1]) + 2.0] as Position3D,
          nodeId: idx,
        }));

    let sumCoveredPct = 0.0;
    const numPhases = 12;

    for (let m = 0; m < numPhases; m++) {
      const phaseTimeS = orbitPeriodS > 0 ? (m / numPhases) * orbitPeriodS : 0.0;
      const acnPos = traj.getAcnPosition(phaseTimeS);
      let losCount = 0;

      for (const node of nodes) {
        const nPos: Position3D = [
          node.position[0],
          node.position[1],
          node.position.length >= 3 && Number.isFinite(node.position[2])
            ? node.position[2]!
            : getElev(node.position[0], node.position[1]) + 2.0,
        ];

        let isLos = true;
        if (typeof (terrainEngine as any).evaluateTerrainObstruction === 'function') {
          const obs = (terrainEngine as any).evaluateTerrainObstruction(
            nPos,
            acnPos,
            DEFAULT_RF_CONFIG,
            DEFAULT_ENVIRONMENT_CONFIG,
            200.0
          );
          isLos = Boolean(obs.isLos || obs.minClearanceM > 0);
        } else {
          const steps = 16;
          for (let s = 1; s < steps; s++) {
            const frac = s / steps;
            const sx = nPos[0] + frac * (acnPos[0] - nPos[0]);
            const sy = nPos[1] + frac * (acnPos[1] - nPos[1]);
            const sz = nPos[2] + frac * (acnPos[2] - nPos[2]);
            const gz = getElev(sx, sy);
            if (gz > sz) {
              isLos = false;
              break;
            }
          }
        }

        if (isLos) losCount++;
      }

      const phasePct = nodes.length > 0 ? (losCount / nodes.length) * 100.0 : 100.0;
      sumCoveredPct += phasePct;
    }

    predictedLoSCoveragePct = Math.round((sumCoveredPct / numPhases) * 10) / 10;
  }

  return {
    totalDistanceKm: Math.round((totalLengthM / 1000.0) * 10) / 10,
    orbitPeriodS: Math.round(orbitPeriodS * 10) / 10,
    minClearanceAglM: Number.isFinite(minClearanceAglM) ? minClearanceAglM : 0.0,
    minTurnRadiusM,
    peakBankAngleDeg,
    cfitWarningCount,
    predictedLoSCoveragePct,
    samples: Object.freeze(samples),
  };
}

export interface AirframeAttitude {
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly rollDeg: number;
}

/**
 * Computes pure 3D coordinated-turn aircraft attitude (yaw, pitch, roll) from instantaneous
 * ENU velocity components and turn rate.
 *
 * @param velX Instantaneous East velocity in m/s
 * @param velY Instantaneous North velocity in m/s
 * @param velZ Instantaneous Up velocity in m/s
 * @param turnRateRadPerSec Yaw / turn rate omega in rad/s (positive = clockwise / right turn)
 * @param maxBankDeg Maximum aerodynamic bank limit in degrees (default 45.0°)
 * @returns Pure attitude object { yawDeg, pitchDeg, rollDeg }
 */
export function computeAirframeAttitude(
  velX: number,
  velY: number,
  velZ: number,
  turnRateRadPerSec: number = 0.0,
  maxBankDeg: number = 45.0
): AirframeAttitude {
  if (
    !Number.isFinite(velX) ||
    !Number.isFinite(velY) ||
    !Number.isFinite(velZ) ||
    !Number.isFinite(turnRateRadPerSec) ||
    !Number.isFinite(maxBankDeg)
  ) {
    return { yawDeg: 0.0, pitchDeg: 0.0, rollDeg: 0.0 };
  }

  const vHoriz = Math.hypot(velX, velY);
  const G_CONST = 9.80665;

  let yawDeg = 0.0;
  if (vHoriz > 1e-6) {
    yawDeg = ((Math.atan2(velX, velY) * 180.0) / Math.PI + 360.0) % 360.0;
  }

  let pitchDeg = 0.0;
  if (vHoriz > 1e-6 || Math.abs(velZ) > 1e-6) {
    pitchDeg = (Math.atan2(velZ, vHoriz) * 180.0) / Math.PI;
  }

  let rollDeg = 0.0;
  if (vHoriz > 1e-6 && Math.abs(turnRateRadPerSec) > 1e-9) {
    const rawBankRad = Math.atan2(vHoriz * turnRateRadPerSec, G_CONST);
    const rawBankDeg = (rawBankRad * 180.0) / Math.PI;
    const limit = Math.abs(maxBankDeg);
    rollDeg = Math.max(-limit, Math.min(limit, rawBankDeg));
  }

  return { yawDeg, pitchDeg, rollDeg };
}

