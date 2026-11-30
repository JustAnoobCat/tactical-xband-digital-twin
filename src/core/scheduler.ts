/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Dual-Scheduler Engine (TypeScript Port)
 *
 * Implements:
 * 1. Legacy Static Equal-Slot TDMA (rigid 988 us slots; high outage airtime waste).
 * 2. Terrain-Aware Dynamic Scheduler (Tac-TAD):
 *    - Zero-allocation outage reclamation (reclaims 100% time on severed links).
 *    - Priority-weighted urgency metric (Psi_i) protecting GBR C2 and voice.
 *    - Exact-fit dynamic slot sizing (tau_i = Q_i / R_i).
 *    - Predictive pre-occlusion queue evacuation (Phi_evac surge to 5.0x).
 */

import { FinalDropCaptureResult } from '../shared/workerProtocol';
import { SPEED_OF_LIGHT } from './config';
import { LinkStatus } from './linkBudget';
import { GroundNodeTrafficSubsystem, Packet, QOS_PROFILES } from './queues';
import { NodeTerrainState, PredictiveState } from './trajectory';
import { TdmaFrameConfig } from './tdmaConfig';

export type { FinalDropCaptureResult };

export const T_FRAME_S: number = 0.02; // 20 ms superframe
export const T_CTRL_S: number = 0.001; // 1 ms control subframe
export const T_DL_MIN_S: number = 0.003; // 3 ms minimum DL broadcast
export const T_DL_MAX_S: number = 0.007; // 7 ms maximum dynamic DL breathing
export const T_UL_NOMINAL_S: number = 0.016; // 16 ms nominal UL allocation
export const TAU_GUARD_S: number = 12e-6; // 12 us Timing Advance guard
export const TAU_MIN_S: number = 200e-6; // 200 us minimum allocatable slot

export interface SlotAllocation {
  readonly nodeId: number;
  readonly slotStartS: number;
  readonly durationS: number;
  readonly timingAdvanceS: number;
  readonly modcodName: string;
  readonly spectralEfficiency: number;
  readonly capacityBits: number;
  readonly isPreOcclusionFlush: boolean;
  readonly sectorId?: 0 | 1 | 2 | 3;
  readonly c2Bytes?: number;
  readonly voiceBytes?: number;
  readonly videoBytes?: number;
  readonly photoBytes?: number;
  readonly dynamicGuardOverheadScale?: number;
  readonly closedLoopCapacityScale?: number;
  readonly delayedCqiSnrDb?: number;
  readonly effectiveSnrDb?: number;
  readonly ollaOffsetDb?: number;
}

const DEQUEUE_TALLY = {
  bitsServed: 0,
  c2Bytes: 0,
  voiceBytes: 0,
  videoBytes: 0,
  photoBytes: 0,
};

/** Accumulates served bits and per-5QI dequeued bytes into a zero-allocation scratch tally. */
function tallyServedPackets(served: readonly Packet[]): typeof DEQUEUE_TALLY {
  let bitsServed = 0;
  let c2Bytes = 0;
  let voiceBytes = 0;
  let videoBytes = 0;
  let photoBytes = 0;
  for (let p = 0; p < served.length; p++) {
    const pkt = served[p];
    bitsServed += pkt.sizeBits;
    switch (pkt.qos5qi) {
      case 69: c2Bytes += pkt.sizeBytes; break;
      case 65: voiceBytes += pkt.sizeBytes; break;
      case 67: videoBytes += pkt.sizeBytes; break;
      case 70: photoBytes += pkt.sizeBytes; break;
    }
  }
  DEQUEUE_TALLY.bitsServed = bitsServed;
  DEQUEUE_TALLY.c2Bytes = c2Bytes;
  DEQUEUE_TALLY.voiceBytes = voiceBytes;
  DEQUEUE_TALLY.videoBytes = videoBytes;
  DEQUEUE_TALLY.photoBytes = photoBytes;
  return DEQUEUE_TALLY;
}

export interface SchedulerMacFeedbackOptions {
  /** Optional per-node dynamic guard overhead scale in [0, 1] derived from range/TA analysis */
  readonly nodeGuardScale?: ReadonlyMap<number, number> | Record<number, number>;
  /** Optional per-node delayed CQI SNR in dB */
  readonly nodeDelayedCqiSnrDb?: ReadonlyMap<number, number> | Record<number, number>;
  /** Optional per-node OLLA offset in dB */
  readonly nodeOllaOffsetDb?: ReadonlyMap<number, number> | Record<number, number>;
  /** Optional per-node closed-loop capacity scale in [0, 1] */
  readonly nodeClosedLoopCapacityScale?: ReadonlyMap<number, number> | Record<number, number>;
}

/**
 * Computes effective capacity in bits factoring in range-dependent dynamic guard overhead scale.
 */
export function computeRangeConstrainedSlotCapacity(
  rawCapacityBits: number,
  dynamicOverheadScale?: number
): number {
  if (dynamicOverheadScale === undefined || !Number.isFinite(dynamicOverheadScale)) {
    return rawCapacityBits;
  }
  const clampedScale = Math.max(0.0, Math.min(1.0, dynamicOverheadScale));
  return Math.floor(rawCapacityBits * clampedScale);
}

export interface FrameScheduleReport {
  readonly frameIndex: number;
  readonly timestampS: number;
  readonly schedulerName: string;
  readonly allocations: readonly SlotAllocation[];
  /** Scheduled uplink airtime including guard intervals, in seconds. */
  readonly totalUlScheduledS: number;
  /** Available uplink airtime for this frame, in seconds. */
  readonly totalUlAvailableS: number;
  /** Available airtime not scheduled to any node, in seconds. */
  readonly totalUlUnusedS: number;
  readonly totalUlUtilizationPct: number;
  /** Payload bits dequeued from queues, whether or not the link was in outage. */
  readonly totalPayloadBitsDequeued: number;
  /** Payload bits actually counted as goodput (dequeued while the link is usable). */
  readonly totalBitsTransmitted: number;
  /** Payload bits dequeued but not deliverable because the link was in outage. */
  readonly totalBitsWastedOnOutage: number;
  /** Cumulative queue drops at the end of this frame. */
  readonly packetsDroppedDelay: number;
  readonly packetsDroppedOverflow: number;
  /** New drops that occurred during this frame. */
  readonly packetsDroppedDelayThisFrame: number;
  readonly packetsDroppedOverflowThisFrame: number;
  /** Per-frame dropped bytes across all nodes (matches *ThisFrame). */
  readonly droppedDelayBytes: number;
  readonly droppedOverflowBytes: number;
  readonly totalDroppedBytes: number;
  /** Per-frame dropped bytes that occurred during this frame. */
  readonly droppedDelayBytesThisFrame: number;
  readonly droppedOverflowBytesThisFrame: number;
  readonly totalDroppedBytesThisFrame: number;
  /** Cumulative dropped bytes accumulated across the simulation run (including evicted nodes). */
  readonly runDroppedDelayBytes: number;
  readonly runDroppedOverflowBytes: number;
  readonly runTotalDroppedBytes: number;
  /** Queue backlog remaining after this frame, in bits. */
  readonly totalBacklogBits: number;
  /** Authoritative superframe duration in seconds (Resolving Audit Finding 5). */
  readonly superframeDurationS: number;
  /** Authoritative sync/C2 duration in seconds (Resolving Audit Finding 5). */
  readonly ctrlDurationS: number;
  /** Authoritative downlink duration in seconds (Resolving Audit Finding 5). */
  readonly dlDurationS: number;
  /** Authoritative available uplink duration in seconds (Resolving Audit Finding 5). */
  readonly ulAvailableDurationS: number;
  readonly sectorScheduledUlS?: readonly [number, number, number, number];
  readonly sectorAvailableUlS?: readonly [number, number, number, number];
  readonly sectorUnusedUlS?: readonly [number, number, number, number];
  readonly sectorUtilizationPct?: readonly [number, number, number, number];
  readonly sectorNodeCounts?: readonly [number, number, number, number];
  readonly sectorGoodputBits?: readonly [number, number, number, number];
}

interface NodeDropCounters {
  readonly delayPkts: number;
  readonly overflowPkts: number;
  readonly delayBytes: number;
  readonly overflowBytes: number;
  readonly totalBytes: number;
}

const ZERO_NODE_DROP_COUNTERS: NodeDropCounters = {
  delayPkts: 0,
  overflowPkts: 0,
  delayBytes: 0,
  overflowBytes: 0,
  totalBytes: 0,
};

const ZERO_DROP_CAPTURE: FinalDropCaptureResult = {
  captured: false,
  droppedDelayPkts: 0,
  droppedOverflowPkts: 0,
  totalDroppedPkts: 0,
  droppedDelayBytes: 0,
  droppedOverflowBytes: 0,
  totalDroppedBytes: 0,
};

interface DropMetrics {
  delayTotal: number;
  overflowTotal: number;
  delayThisFrame: number;
  overflowThisFrame: number;
  droppedDelayBytes: number;
  droppedOverflowBytes: number;
  totalDroppedBytes: number;
  droppedDelayBytesThisFrame: number;
  droppedOverflowBytesThisFrame: number;
  totalDroppedBytesThisFrame: number;
}

function diffDropCounter(curr: number, prev: number): number {
  return curr >= prev ? curr - prev : curr;
}

function captureNodeDropCounters(node: GroundNodeTrafficSubsystem): NodeDropCounters {
  const q = node.queue as unknown as {
    droppedDelayCount: number;
    droppedOverflowCount: number;
    droppedDelayBytes: number;
    droppedOverflowBytes: number;
    totalDroppedBytes: number;
    monotonicDroppedDelayCount?: number;
    monotonicDroppedOverflowCount?: number;
    monotonicDroppedDelayBytes?: number;
    monotonicDroppedOverflowBytes?: number;
    monotonicTotalDroppedBytes?: number;
  };
  return {
    delayPkts: q.monotonicDroppedDelayCount ?? q.droppedDelayCount,
    overflowPkts: q.monotonicDroppedOverflowCount ?? q.droppedOverflowCount,
    delayBytes: q.monotonicDroppedDelayBytes ?? q.droppedDelayBytes,
    overflowBytes: q.monotonicDroppedOverflowBytes ?? q.droppedOverflowBytes,
    totalBytes: q.monotonicTotalDroppedBytes ?? q.totalDroppedBytes,
  };
}

/** Queue counters are cumulative, so report cumulative totals plus non-negative per-frame deltas. */
function collectDropMetrics(
  nodes: readonly GroundNodeTrafficSubsystem[],
  previous: Map<number, NodeDropCounters>
): DropMetrics {
  let delayTotal = 0;
  let overflowTotal = 0;
  let delayThisFrame = 0;
  let overflowThisFrame = 0;
  let droppedDelayBytesThisFrame = 0;
  let droppedOverflowBytesThisFrame = 0;
  let totalDroppedBytesThisFrame = 0;
  for (const node of nodes) {
    const curr = captureNodeDropCounters(node);
    const prev = previous.get(node.nodeId) ?? ZERO_NODE_DROP_COUNTERS;
    delayTotal += curr.delayPkts;
    overflowTotal += curr.overflowPkts;
    delayThisFrame += diffDropCounter(curr.delayPkts, prev.delayPkts);
    overflowThisFrame += diffDropCounter(curr.overflowPkts, prev.overflowPkts);
    const dDelayBytes = diffDropCounter(curr.delayBytes, prev.delayBytes);
    const dOverflowBytes = diffDropCounter(curr.overflowBytes, prev.overflowBytes);
    const dTotalBytes = diffDropCounter(curr.totalBytes, prev.totalBytes);
    droppedDelayBytesThisFrame += dDelayBytes;
    droppedOverflowBytesThisFrame += dOverflowBytes;
    totalDroppedBytesThisFrame += dTotalBytes;
    previous.set(node.nodeId, curr);
  }
  return {
    delayTotal,
    overflowTotal,
    delayThisFrame,
    overflowThisFrame,
    droppedDelayBytes: droppedDelayBytesThisFrame,
    droppedOverflowBytes: droppedOverflowBytesThisFrame,
    totalDroppedBytes: totalDroppedBytesThisFrame,
    droppedDelayBytesThisFrame,
    droppedOverflowBytesThisFrame,
    totalDroppedBytesThisFrame,
  };
}

function totalBacklogBits(nodes: readonly GroundNodeTrafficSubsystem[]): number {
  return nodes.reduce((sum, node) => sum + node.queue.getTotalBacklogBits(), 0);
}

export interface BaseScheduler {
  readonly schedulerName: string;
  scheduleFrame(
    frameIndex: number,
    currentSimTimeS: number,
    nodes: readonly GroundNodeTrafficSubsystem[],
    linkStatuses: ReadonlyMap<number, LinkStatus> | Record<number, LinkStatus>,
    predictiveStates: ReadonlyMap<number, PredictiveState> | Record<number, PredictiveState>,
    dlBacklogBytes?: number,
    macFeedbackOptions?: SchedulerMacFeedbackOptions
  ): FrameScheduleReport;
  registerNode?(node: GroundNodeTrafficSubsystem): void;
  capturePendingDropsBeforeEviction?(node: GroundNodeTrafficSubsystem): FinalDropCaptureResult;
  evictNode?(nodeId: number, node?: GroundNodeTrafficSubsystem): FinalDropCaptureResult | null;
  getRunDropTotals?(): {
    readonly droppedDelayBytes: number;
    readonly droppedOverflowBytes: number;
    readonly totalDroppedBytes: number;
  };
  hasDropBaseline?(nodeId: number): boolean;
  hasTrackedNode?(nodeId: number): boolean;
}

abstract class DropTrackingScheduler implements BaseScheduler {
  public abstract readonly schedulerName: string;
  protected config: TdmaFrameConfig = new TdmaFrameConfig();
  protected readonly previousDropCounts = new Map<number, NodeDropCounters>();
  private readonly trackedNodes = new Map<number, GroundNodeTrafficSubsystem>();
  private readonly retiredNodeInstances = new WeakSet<GroundNodeTrafficSubsystem>();
  private _runDroppedDelayBytes: number = 0;
  private _runDroppedOverflowBytes: number = 0;

  protected get runDroppedDelayBytes(): number {
    return this._runDroppedDelayBytes;
  }

  protected get runDroppedOverflowBytes(): number {
    return this._runDroppedOverflowBytes;
  }

  protected get runTotalDroppedBytes(): number {
    return this._runDroppedDelayBytes + this._runDroppedOverflowBytes;
  }

  public setTdmaConfig(config: TdmaFrameConfig): void {
    this.config = config;
  }

  public registerNode(node: GroundNodeTrafficSubsystem): void {
    if (this.retiredNodeInstances.has(node)) {
      return;
    }
    const existing = this.trackedNodes.get(node.nodeId);
    if (!this.previousDropCounts.has(node.nodeId) || existing !== node) {
      this.previousDropCounts.set(node.nodeId, captureNodeDropCounters(node));
    }
    this.trackedNodes.set(node.nodeId, node);
  }

  protected trackScheduledNodes(nodes: readonly GroundNodeTrafficSubsystem[]): void {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!this.retiredNodeInstances.has(node)) {
        this.trackedNodes.set(node.nodeId, node);
      }
    }
  }

  protected applyFrameDropMetrics(drops: DropMetrics): void {
    this._runDroppedDelayBytes += drops.droppedDelayBytesThisFrame;
    this._runDroppedOverflowBytes += drops.droppedOverflowBytesThisFrame;
  }

  public capturePendingDropsBeforeEviction(node: GroundNodeTrafficSubsystem): FinalDropCaptureResult {
    if (this.retiredNodeInstances.has(node)) {
      return ZERO_DROP_CAPTURE;
    }
    const curr = captureNodeDropCounters(node);
    const prev = this.previousDropCounts.get(node.nodeId) ?? ZERO_NODE_DROP_COUNTERS;
    const droppedDelayPkts = diffDropCounter(curr.delayPkts, prev.delayPkts);
    const droppedOverflowPkts = diffDropCounter(curr.overflowPkts, prev.overflowPkts);
    const droppedDelayBytes = diffDropCounter(curr.delayBytes, prev.delayBytes);
    const droppedOverflowBytes = diffDropCounter(curr.overflowBytes, prev.overflowBytes);
    const totalDroppedBytes = diffDropCounter(curr.totalBytes, prev.totalBytes);
    this._runDroppedDelayBytes += droppedDelayBytes;
    this._runDroppedOverflowBytes += droppedOverflowBytes;
    this.previousDropCounts.set(node.nodeId, curr);
    this.retiredNodeInstances.add(node);
    return {
      captured: true,
      droppedDelayPkts,
      droppedOverflowPkts,
      totalDroppedPkts: droppedDelayPkts + droppedOverflowPkts,
      droppedDelayBytes,
      droppedOverflowBytes,
      totalDroppedBytes,
    };
  }

  public evictNode(nodeId: number, node?: GroundNodeTrafficSubsystem): FinalDropCaptureResult | null {
    const hadBaseline = this.previousDropCounts.has(nodeId);
    const hadTracked = this.trackedNodes.has(nodeId);
    if (!hadBaseline && !hadTracked) {
      return null;
    }
    const target = node ?? this.trackedNodes.get(nodeId);
    let result: FinalDropCaptureResult = ZERO_DROP_CAPTURE;
    if (target && !this.retiredNodeInstances.has(target)) {
      result = this.capturePendingDropsBeforeEviction(target);
    }
    this.previousDropCounts.delete(nodeId);
    this.trackedNodes.delete(nodeId);
    this.onNodeEvicted(nodeId);
    return result;
  }

  protected onNodeEvicted(_nodeId: number): void {
    // Optional subclass cleanup
  }

  public getRunDropTotals(): {
    readonly droppedDelayBytes: number;
    readonly droppedOverflowBytes: number;
    readonly totalDroppedBytes: number;
  } {
    return {
      droppedDelayBytes: this._runDroppedDelayBytes,
      droppedOverflowBytes: this._runDroppedOverflowBytes,
      totalDroppedBytes: this.runTotalDroppedBytes,
    };
  }

  public hasDropBaseline(nodeId: number): boolean {
    return this.previousDropCounts.has(nodeId);
  }

  public hasTrackedNode(nodeId: number): boolean {
    return this.trackedNodes.has(nodeId);
  }

  protected buildEmptyDropFields() {
    return {
      packetsDroppedDelay: 0,
      packetsDroppedOverflow: 0,
      packetsDroppedDelayThisFrame: 0,
      packetsDroppedOverflowThisFrame: 0,
      droppedDelayBytes: 0,
      droppedOverflowBytes: 0,
      totalDroppedBytes: 0,
      droppedDelayBytesThisFrame: 0,
      droppedOverflowBytesThisFrame: 0,
      totalDroppedBytesThisFrame: 0,
      runDroppedDelayBytes: this._runDroppedDelayBytes,
      runDroppedOverflowBytes: this._runDroppedOverflowBytes,
      runTotalDroppedBytes: this.runTotalDroppedBytes,
    };
  }

  protected buildDropReportFields(drops: DropMetrics) {
    return {
      packetsDroppedDelay: drops.delayTotal,
      packetsDroppedOverflow: drops.overflowTotal,
      packetsDroppedDelayThisFrame: drops.delayThisFrame,
      packetsDroppedOverflowThisFrame: drops.overflowThisFrame,
      droppedDelayBytes: drops.droppedDelayBytes,
      droppedOverflowBytes: drops.droppedOverflowBytes,
      totalDroppedBytes: drops.totalDroppedBytes,
      droppedDelayBytesThisFrame: drops.droppedDelayBytesThisFrame,
      droppedOverflowBytesThisFrame: drops.droppedOverflowBytesThisFrame,
      totalDroppedBytesThisFrame: drops.totalDroppedBytesThisFrame,
      runDroppedDelayBytes: this._runDroppedDelayBytes,
      runDroppedOverflowBytes: this._runDroppedOverflowBytes,
      runTotalDroppedBytes: this.runTotalDroppedBytes,
    };
  }

  public abstract scheduleFrame(
    frameIndex: number,
    currentSimTimeS: number,
    nodes: readonly GroundNodeTrafficSubsystem[],
    linkStatuses: ReadonlyMap<number, LinkStatus> | Record<number, LinkStatus>,
    predictiveStates: ReadonlyMap<number, PredictiveState> | Record<number, PredictiveState>,
    dlBacklogBytes?: number,
    macFeedbackOptions?: SchedulerMacFeedbackOptions
  ): FrameScheduleReport;
}

function resolveDynamicDlDurationS(config: TdmaFrameConfig, dlBacklogBytes: number): number {
  const minUlReserveS = config.minSlotDurationS + config.guardIntervalS;
  const maxAllowedDlS = config.frameDurationS - config.ctrlDurationS - minUlReserveS;
  if (!Number.isFinite(dlBacklogBytes) || dlBacklogBytes <= 5000) {
    return Math.min(config.dlMinDurationS, Math.max(config.dlMinDurationS, maxAllowedDlS));
  }
  const frac = Math.min(1.0, (dlBacklogBytes - 5000) / 15000.0);
  const targetDlS = config.dlMinDurationS + frac * Math.max(0.0, config.dlMaxDurationS - config.dlMinDurationS);
  return Math.min(targetDlS, Math.max(config.dlMinDurationS, maxAllowedDlS));
}

function isCqiDecodeFailurePlan(ls: LinkStatus | undefined, effSnr: number | undefined): boolean {
  return (
    ls?.cqiDecodeFailure === true ||
    (ls?.cqiDecodeFailure === undefined &&
      effSnr !== undefined &&
      ls !== undefined &&
      effSnr > ls.snrDb + 0.5)
  );
}

/**
 * Legacy Static Equal-Slot TDMA Scheduler.
 *
 * Divides uplink time equally across all N registered nodes:
 *   tauSlot = (T_UL_NOMINAL_S - N * TAU_GUARD_S) / N (exactly 988 us for N=16)
 * Blindly transmits into mountain shadow obstacles, wasting up to 33% of frame time.
 */
export class LegacyStaticScheduler extends DropTrackingScheduler {
  private static readonly CONSERVATIVE_OUTAGE_FALLBACK_BPS: number = 1.0e6; // QPSK 1/2 (~1.0 Mbps at 1 MHz BW)
  public readonly schedulerName: string = 'Legacy_Static_TDMA';
  public enableMultiSector: boolean = false;
  private readonly lastKnownLosBitrateBps: Map<number, number> = new Map();

  public reset(): void {
    this.lastKnownLosBitrateBps.clear();
  }

  protected override onNodeEvicted(nodeId: number): void {
    this.lastKnownLosBitrateBps.delete(nodeId);
  }

  private resolveTransmitRateBps(nodeId: number, ls: LinkStatus | undefined, isDepleted: boolean): number {
    if (isDepleted) {
      return 0;
    }
    if (ls && !ls.isOutage && ls.bitrateBps > 0) {
      this.lastKnownLosBitrateBps.set(nodeId, ls.bitrateBps);
      return ls.bitrateBps;
    }
    return this.lastKnownLosBitrateBps.get(nodeId) ?? LegacyStaticScheduler.CONSERVATIVE_OUTAGE_FALLBACK_BPS;
  }

  public scheduleFrame(
    frameIndex: number,
    currentSimTimeS: number,
    nodes: readonly GroundNodeTrafficSubsystem[],
    linkStatuses: ReadonlyMap<number, LinkStatus> | Record<number, LinkStatus>,
    predictiveStates: ReadonlyMap<number, PredictiveState> | Record<number, PredictiveState>,
    dlBacklogBytes: number = 0,
    macFeedbackOptions?: SchedulerMacFeedbackOptions
  ): FrameScheduleReport {
    const numNodes = nodes.length;
    const tDl = resolveDynamicDlDurationS(this.config, dlBacklogBytes);
    const tUlAvailable = this.config.frameDurationS - this.config.ctrlDurationS - tDl;

    const getLink = (id: number): LinkStatus | undefined =>
      linkStatuses instanceof Map
        ? linkStatuses.get(id)
        : (linkStatuses as Record<number, LinkStatus>)[id];

    const getPred = (id: number): PredictiveState | undefined => {
      if (predictiveStates instanceof Map) {
        return predictiveStates.get(id);
      }

      return (predictiveStates as Record<number, PredictiveState>)[id];
    };

    const getGuardScale = (id: number): number => {
      if (!macFeedbackOptions?.nodeGuardScale) return 1.0;
      const s = macFeedbackOptions.nodeGuardScale instanceof Map
        ? macFeedbackOptions.nodeGuardScale.get(id)
        : (macFeedbackOptions.nodeGuardScale as Record<number, number>)[id];
      return Number.isFinite(s) ? Math.max(0.0, Math.min(1.0, s!)) : 1.0;
    };

    const getDelayedSnr = (id: number): number | undefined => {
      if (!macFeedbackOptions?.nodeDelayedCqiSnrDb) return undefined;
      const val = macFeedbackOptions.nodeDelayedCqiSnrDb instanceof Map
        ? macFeedbackOptions.nodeDelayedCqiSnrDb.get(id)
        : (macFeedbackOptions.nodeDelayedCqiSnrDb as Record<number, number>)[id];
      return Number.isFinite(val) ? val : undefined;
    };

    const getOllaOffset = (id: number): number | undefined => {
      if (!macFeedbackOptions?.nodeOllaOffsetDb) return undefined;
      const val = macFeedbackOptions.nodeOllaOffsetDb instanceof Map
        ? macFeedbackOptions.nodeOllaOffsetDb.get(id)
        : (macFeedbackOptions.nodeOllaOffsetDb as Record<number, number>)[id];
      return Number.isFinite(val) ? val : undefined;
    };

    const getClosedLoopScale = (id: number): number => {
      if (!macFeedbackOptions?.nodeClosedLoopCapacityScale) return 1.0;
      const s = macFeedbackOptions.nodeClosedLoopCapacityScale instanceof Map
        ? macFeedbackOptions.nodeClosedLoopCapacityScale.get(id)
        : (macFeedbackOptions.nodeClosedLoopCapacityScale as Record<number, number>)[id];
      return Number.isFinite(s) ? Math.max(0.0, Math.min(1.0, s!)) : 1.0;
    };

    const isMultiSectorActive = this.enableMultiSector && nodes.some(n => getLink(n.nodeId)?.activeSectorId !== undefined);

    if (isMultiSectorActive) {
      const sectorBuckets: GroundNodeTrafficSubsystem[][] = [[], [], [], []];
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const secId = (getLink(node.nodeId)?.activeSectorId ?? 0) as 0 | 1 | 2 | 3;
        sectorBuckets[secId].push(node);
      }

      const sectorScheduledUlS: [number, number, number, number] = [0, 0, 0, 0];
      const sectorAvailableUlS: [number, number, number, number] = [tUlAvailable, tUlAvailable, tUlAvailable, tUlAvailable];
      const sectorUnusedUlS: [number, number, number, number] = [tUlAvailable, tUlAvailable, tUlAvailable, tUlAvailable];
      const sectorUtilizationPct: [number, number, number, number] = [0, 0, 0, 0];
      const sectorNodeCounts: [number, number, number, number] = [
        sectorBuckets[0].length,
        sectorBuckets[1].length,
        sectorBuckets[2].length,
        sectorBuckets[3].length,
      ];
      const sectorGoodputBits: [number, number, number, number] = [0, 0, 0, 0];

      const allocations: SlotAllocation[] = [];
      let totalBitsTx = 0;
      let totalBitsWasted = 0;
      let totalPayloadBitsDequeued = 0;

      for (let k = 0; k < 4; k++) {
        const bucket = sectorBuckets[k];
        if (bucket.length === 0) continue;

        const secK = bucket.length;
        const secTauSlot = Math.max(0.0, (tUlAvailable - secK * this.config.guardIntervalS) / secK);
        let secUsedTimeS = 0.0;
        let secSlotStartS = currentSimTimeS + this.config.ctrlDurationS + tDl;
        let secBitsTx = 0;

        for (let i = 0; i < bucket.length; i++) {
          const node = bucket[i];
          const ls = getLink(node.nodeId);
          const ps = getPred(node.nodeId);

          const isDepleted = node.batteryLevelPct <= 0 || node.isDepleted;
          const rate = this.resolveTransmitRateBps(node.nodeId, ls, isDepleted);
          const guardScale = getGuardScale(node.nodeId);
          const delayedSnr = getDelayedSnr(node.nodeId);
          const ollaOffset = getOllaOffset(node.nodeId);
          const effSnr = (delayedSnr !== undefined && ollaOffset !== undefined)
            ? (delayedSnr - ollaOffset)
            : (delayedSnr ?? (ls ? (ls.snrDb - (ollaOffset ?? 0)) : undefined));
          const closedLoopScale = getClosedLoopScale(node.nodeId);
          const effRate = rate * closedLoopScale;
          const capBits = isDepleted ? 0 : Math.floor(secTauSlot * effRate * guardScale);
          const capBytes = Math.floor(capBits / 8);

          let c2Bytes = 0;
          let voiceBytes = 0;
          let videoBytes = 0;
          let photoBytes = 0;

          if (!isDepleted) {
            const served = node.queue.dequeue(capBytes, currentSimTimeS);
            const tally = tallyServedPackets(served);
            const bitsServed = tally.bitsServed;
            c2Bytes = tally.c2Bytes;
            voiceBytes = tally.voiceBytes;
            videoBytes = tally.videoBytes;
            photoBytes = tally.photoBytes;

            const isGeometricOutage = Boolean(ls?.isOutage || !ls || ls.bitrateBps <= 0);
            const isCqiFail = !isGeometricOutage && isCqiDecodeFailurePlan(ls, effSnr);
            if (isGeometricOutage) {
              totalPayloadBitsDequeued += bitsServed;
              totalBitsWasted += bitsServed;
            } else if (isCqiFail) {
              totalBitsWasted += bitsServed;
              node.queue.requeueForHarq(served);
            } else {
              totalPayloadBitsDequeued += bitsServed;
              totalBitsTx += bitsServed;
              secBitsTx += bitsServed;
            }
          }

          allocations.push({
            nodeId: node.nodeId,
            slotStartS: secSlotStartS,
            durationS: secTauSlot,
            timingAdvanceS: (ls && ls.slantRangeM > 0) ? (2.0 * ls.slantRangeM) / SPEED_OF_LIGHT : 0.001,
            modcodName: isDepleted ? 'DEPLETED_OUTAGE' : (ls?.modcodName ?? 'LINK_OUTAGE'),
            spectralEfficiency: isDepleted ? 0.0 : (ls?.spectralEfficiency ?? 0.0),
            capacityBits: capBits,
            isPreOcclusionFlush: false,
            sectorId: k as 0 | 1 | 2 | 3,
            c2Bytes,
            voiceBytes,
            videoBytes,
            photoBytes,
            dynamicGuardOverheadScale: guardScale < 1.0 || macFeedbackOptions?.nodeGuardScale ? guardScale : undefined,
            closedLoopCapacityScale: closedLoopScale < 1.0 || macFeedbackOptions?.nodeClosedLoopCapacityScale ? closedLoopScale : undefined,
            delayedCqiSnrDb: delayedSnr,
            effectiveSnrDb: effSnr,
            ollaOffsetDb: ollaOffset,
          });

          secUsedTimeS += secTauSlot + this.config.guardIntervalS;
          secSlotStartS += secTauSlot + this.config.guardIntervalS;
        }

        sectorScheduledUlS[k] = secUsedTimeS;
        sectorAvailableUlS[k] = tUlAvailable;
        sectorUnusedUlS[k] = Math.max(0, tUlAvailable - secUsedTimeS);
        sectorUtilizationPct[k] = tUlAvailable > 0 ? (secUsedTimeS / tUlAvailable) * 100.0 : 0.0;
        sectorGoodputBits[k] = secBitsTx;
      }

      this.trackScheduledNodes(nodes);
      const drops = collectDropMetrics(nodes, this.previousDropCounts);
      this.applyFrameDropMetrics(drops);
      const backlogBits = totalBacklogBits(nodes);

      const totalUlAvailableS = 4 * tUlAvailable;
      const totalUlScheduledS = sectorScheduledUlS.reduce((a, b) => a + b, 0);
      const totalUlUnusedS = Math.max(0, totalUlAvailableS - totalUlScheduledS);
      const totalUlUtilizationPct = totalUlAvailableS > 0 ? (totalUlScheduledS / totalUlAvailableS) * 100.0 : 0.0;

      return {
        frameIndex,
        timestampS: currentSimTimeS,
        schedulerName: this.schedulerName,
        allocations,
        totalUlScheduledS,
        totalUlAvailableS,
        totalUlUnusedS,
        totalUlUtilizationPct,
        totalPayloadBitsDequeued,
        totalBitsTransmitted: totalBitsTx,
        totalBitsWastedOnOutage: totalBitsWasted,
        ...this.buildDropReportFields(drops),
        totalBacklogBits: backlogBits,
        superframeDurationS: this.config.frameDurationS,
        ctrlDurationS: this.config.ctrlDurationS,
        dlDurationS: tDl,
        ulAvailableDurationS: tUlAvailable,
        sectorScheduledUlS,
        sectorAvailableUlS,
        sectorUnusedUlS,
        sectorUtilizationPct,
        sectorNodeCounts,
        sectorGoodputBits,
      };
    }

    const K = this.config.fixedSlotCount ?? numNodes;

    if (K === 0) {
      return {
        frameIndex,
        timestampS: currentSimTimeS,
        schedulerName: this.schedulerName,
        allocations: [],
        totalUlScheduledS: 0,
        totalUlAvailableS: tUlAvailable,
        totalUlUnusedS: tUlAvailable,
        totalUlUtilizationPct: 0,
        totalPayloadBitsDequeued: 0,
        totalBitsTransmitted: 0,
        totalBitsWastedOnOutage: 0,
        ...this.buildEmptyDropFields(),
        totalBacklogBits: 0,
        superframeDurationS: this.config.frameDurationS,
        ctrlDurationS: this.config.ctrlDurationS,
        dlDurationS: tDl,
        ulAvailableDurationS: tUlAvailable,
        sectorScheduledUlS: [0, 0, 0, 0],
        sectorAvailableUlS: [tUlAvailable, 0, 0, 0],
        sectorUnusedUlS: [tUlAvailable, 0, 0, 0],
        sectorUtilizationPct: [0, 0, 0, 0],
        sectorNodeCounts: [0, 0, 0, 0],
        sectorGoodputBits: [0, 0, 0, 0],
      };
    }

    const tauSlot = Math.max(0.0, (tUlAvailable - K * this.config.guardIntervalS) / K);

    const allocations: SlotAllocation[] = [];
    let totalBitsTx = 0;
    let totalBitsWasted = 0;
    let totalPayloadBitsDequeued = 0;
    let usedTimeS = 0.0;
    let slotStartS = currentSimTimeS + this.config.ctrlDurationS + tDl;

    for (let i = 0; i < K; i++) {
      let node: GroundNodeTrafficSubsystem | undefined;
      if (numNodes <= K) {
        if (i < numNodes) {
          node = nodes[i];
        } else {
          // IDLE_UNALLOCATED slot (Resolving Audit Finding 6)
          allocations.push({
            nodeId: -1,
            slotStartS,
            durationS: tauSlot,
            timingAdvanceS: 0.001,
            modcodName: 'IDLE_UNALLOCATED',
            spectralEfficiency: 0.0,
            capacityBits: 0,
            isPreOcclusionFlush: false,
            c2Bytes: 0,
            voiceBytes: 0,
            videoBytes: 0,
            photoBytes: 0,
          });
          usedTimeS += tauSlot + this.config.guardIntervalS;
          slotStartS += tauSlot + this.config.guardIntervalS;
          continue;
        }
      } else {
        // numNodes > K: round-robin modulo airtime multiplexing (Resolving Audit Finding 6)
        const nodeIdx = (i + frameIndex * K) % numNodes;
        node = nodes[nodeIdx];
      }

      const ls = getLink(node.nodeId);
      const ps = getPred(node.nodeId);

      const isDepleted = node.batteryLevelPct <= 0 || node.isDepleted;
      const rate = this.resolveTransmitRateBps(node.nodeId, ls, isDepleted);
      const guardScale = getGuardScale(node.nodeId);
      const delayedSnr = getDelayedSnr(node.nodeId);
      const ollaOffset = getOllaOffset(node.nodeId);
      const effSnr = (delayedSnr !== undefined && ollaOffset !== undefined)
        ? (delayedSnr - ollaOffset)
        : (delayedSnr ?? (ls ? (ls.snrDb - (ollaOffset ?? 0)) : undefined));
      const closedLoopScale = getClosedLoopScale(node.nodeId);
      const effRate = rate * closedLoopScale;
      const capBits = isDepleted ? 0 : Math.floor(tauSlot * effRate * guardScale);
      const capBytes = Math.floor(capBits / 8);

      let c2Bytes = 0;
      let voiceBytes = 0;
      let videoBytes = 0;
      let photoBytes = 0;

      if (!isDepleted) {
        const served = node.queue.dequeue(capBytes, currentSimTimeS);
        const tally = tallyServedPackets(served);
        const bitsServed = tally.bitsServed;
        c2Bytes = tally.c2Bytes;
        voiceBytes = tally.voiceBytes;
        videoBytes = tally.videoBytes;
        photoBytes = tally.photoBytes;

        const isGeometricOutage = Boolean(ls?.isOutage || !ls || ls.bitrateBps <= 0);
        const isCqiFail = !isGeometricOutage && isCqiDecodeFailurePlan(ls, effSnr);
        if (isGeometricOutage) {
          totalPayloadBitsDequeued += bitsServed;
          totalBitsWasted += bitsServed;
        } else if (isCqiFail) {
          totalBitsWasted += bitsServed;
          node.queue.requeueForHarq(served);
        } else {
          totalPayloadBitsDequeued += bitsServed;
          totalBitsTx += bitsServed;
        }
      }

      allocations.push({
        nodeId: node.nodeId,
        slotStartS,
        durationS: tauSlot,
        timingAdvanceS: (ls && ls.slantRangeM > 0) ? (2.0 * ls.slantRangeM) / SPEED_OF_LIGHT : 0.001,
        modcodName: isDepleted ? 'DEPLETED_OUTAGE' : (ls?.modcodName ?? 'LINK_OUTAGE'),
        spectralEfficiency: isDepleted ? 0.0 : (ls?.spectralEfficiency ?? 0.0),
        capacityBits: capBits,
        isPreOcclusionFlush: false,
        c2Bytes,
        voiceBytes,
        videoBytes,
        photoBytes,
        dynamicGuardOverheadScale: guardScale < 1.0 || macFeedbackOptions?.nodeGuardScale ? guardScale : undefined,
        closedLoopCapacityScale: closedLoopScale < 1.0 || macFeedbackOptions?.nodeClosedLoopCapacityScale ? closedLoopScale : undefined,
        delayedCqiSnrDb: delayedSnr,
        effectiveSnrDb: effSnr,
        ollaOffsetDb: ollaOffset,
      });

      usedTimeS += tauSlot + this.config.guardIntervalS;
      slotStartS += tauSlot + this.config.guardIntervalS;
    }

    this.trackScheduledNodes(nodes);
    const drops = collectDropMetrics(nodes, this.previousDropCounts);
    this.applyFrameDropMetrics(drops);
    const backlogBits = totalBacklogBits(nodes);
    const utilPct = (usedTimeS / tUlAvailable) * 100.0;

    return {
      frameIndex,
      timestampS: currentSimTimeS,
      schedulerName: this.schedulerName,
      allocations,
      totalUlScheduledS: usedTimeS,
      totalUlAvailableS: tUlAvailable,
      totalUlUnusedS: Math.max(0, tUlAvailable - usedTimeS),
      totalUlUtilizationPct: utilPct,
      totalPayloadBitsDequeued,
      totalBitsTransmitted: totalBitsTx,
      totalBitsWastedOnOutage: totalBitsWasted,
      ...this.buildDropReportFields(drops),
      totalBacklogBits: backlogBits,
      superframeDurationS: this.config.frameDurationS,
      ctrlDurationS: this.config.ctrlDurationS,
      dlDurationS: tDl,
      ulAvailableDurationS: tUlAvailable,
      sectorScheduledUlS: [usedTimeS, 0, 0, 0],
      sectorAvailableUlS: [tUlAvailable, 0, 0, 0],
      sectorUnusedUlS: [Math.max(0, tUlAvailable - usedTimeS), 0, 0, 0],
      sectorUtilizationPct: [utilPct, 0, 0, 0],
      sectorNodeCounts: [numNodes, 0, 0, 0],
      sectorGoodputBits: [totalBitsTx, 0, 0, 0],
    };
  }
}

/**
 * Terrain-Aware Dynamic Scheduler (Tac-TAD).
 */
export class TerrainAwareDynamicScheduler extends DropTrackingScheduler {
  public readonly schedulerName: string = 'Tac_TAD';
  public readonly tauMaxNormalS: number;
  public enablePredictiveLookahead: boolean;

  private readonly rAvg: Map<number, number> = new Map();
  private readonly alphaPf: number = 0.05;
  private readonly weights: Readonly<Record<number, number>> = {
    69: 200.0,
    65: 50.0,
    67: 2.0,
    70: 1.0,
  };

  constructor(tauMaxNormalS: number = 0.008, enablePredictiveLookahead: boolean = true) {
    super();
    this.tauMaxNormalS = tauMaxNormalS;
    this.enablePredictiveLookahead = enablePredictiveLookahead;
  }

  protected override onNodeEvicted(nodeId: number): void {
    this.rAvg.delete(nodeId);
  }

  private rankCandidateNodes(
    candidateNodes: readonly GroundNodeTrafficSubsystem[],
    getLink: (id: number) => LinkStatus | undefined,
    getPred: (id: number) => PredictiveState | undefined,
    currentSimTimeS: number,
    macFeedbackOptions?: SchedulerMacFeedbackOptions
  ): Array<{ psi: number; node: GroundNodeTrafficSubsystem; phiEvac: number }> {
    const readScale = (mapOrObj: ReadonlyMap<number, number> | Record<number, number> | undefined, id: number): number => {
      if (!mapOrObj) return 1.0;
      const val = mapOrObj instanceof Map ? mapOrObj.get(id) : (mapOrObj as Record<number, number>)[id];
      return Number.isFinite(val) ? Math.max(0.0, Math.min(1.0, val!)) : 1.0;
    };
    const candMeta = candidateNodes.map(node => {
      const nid = node.nodeId;
      const ls = getLink(nid);
      const ps = getPred(nid);
      const q = node.queue;
      const qTotalBits = q.getTotalBacklogBits();
      const closedLoopScale = readScale(macFeedbackOptions?.nodeClosedLoopCapacityScale, nid);
      const guardScale = readScale(macFeedbackOptions?.nodeGuardScale, nid);
      const rInst = (ls?.bitrateBps ?? 1e6) * closedLoopScale * guardScale;
      const tauDrain = qTotalBits / Math.max(rInst, 1.0);

      let urgency = 0.0;
      let maxHolRatio = 0.0;
      let minTtl = Number.POSITIVE_INFINITY;
      let worstHol = 0.0;
      let worstPdb = 0.1;

      for (const [qidStr, weight] of Object.entries(this.weights)) {
        const qid = Number(qidStr);
        if (q.getClassBacklogBytes(qid) > 0) {
          const hol = q.getHolDelayS(qid, currentSimTimeS);
          const pdb = QOS_PROFILES[qid]?.pdbS ?? 0.1;
          const ratio = hol / pdb;
          if (ratio > maxHolRatio) {
            maxHolRatio = ratio;
            worstHol = hol;
            worstPdb = pdb;
          }
          const ttl = Math.max(0.001, pdb - hol);
          if (ttl < minTtl) {
            minTtl = ttl;
          }
          urgency += weight * Math.exp(Math.min(8.0, ratio));
        }
      }
      if (urgency === 0.0) urgency = 0.1;
      const tauTtl = Number.isFinite(minTtl) ? minTtl : 999.0;
      const isCriticalDanger = qTotalBits > 0 && (tauTtl <= 0.045 || maxHolRatio >= 0.70);

      const tOcc = (Number.isFinite(ps?.timeToOcclusionS) && (ps?.timeToOcclusionS ?? 0) > 0)
        ? ps!.timeToOcclusionS
        : Number.POSITIVE_INFINITY;
      const zeta = Number.isFinite(tOcc) ? (tauDrain / Math.max(tOcc, 0.020)) : 0.0;
      let rhoDeadline = Number.isFinite(tOcc) ? (tauTtl / Math.max(Math.min(tauTtl, tOcc), 0.020)) : 1.0;
      if (rhoDeadline < 1.0) rhoDeadline = 1.0;

      return {
        node,
        nid,
        ls,
        ps,
        qTotalBits,
        rInst,
        tauDrain,
        urgency,
        maxHolRatio,
        worstHol,
        worstPdb,
        tauTtl,
        isCriticalDanger,
        tOcc,
        zeta,
        rhoDeadline,
      };
    });

    const ranked: Array<{ psi: number; node: GroundNodeTrafficSubsystem; phiEvac: number }> = [];

    for (let i = 0; i < candMeta.length; i++) {
      const m = candMeta[i];
      let phiEvac = 1.0;
      let effHolRatio = m.maxHolRatio;
      let effUrgency = m.urgency;

      if (this.enablePredictiveLookahead) {
        // Imminent-Expiry Protection Gate (Critical Control Invariant):
        // Peer node only suppresses pre-occlusion flush when it has consumed >= 82% of PDB,
        // has <= 30ms remaining TTL, AND its expiration is strictly tighter than this node's outage.
        const otherInCriticalDanger = candMeta.some(other =>
          other.nid !== m.nid &&
          other.maxHolRatio >= 0.82 &&
          other.tauTtl <= 0.030 &&
          other.tauTtl < m.tOcc
        );

        // Effective Physical Deadline Compression (tau_eff-TTL = min(tau_TTL, tau_occ))
        if (Number.isFinite(m.tOcc) && m.tOcc > 0 && m.tOcc < m.tauTtl && !otherInCriticalDanger) {
          const compressionRatio = 1.0 - (m.tOcc / Math.max(m.tauTtl, 0.060)) * 0.5;
          const clampedCompression = Math.max(0.0, Math.min(0.95, compressionRatio));
          effHolRatio = Math.max(m.maxHolRatio, clampedCompression);
          if (effHolRatio > m.maxHolRatio && m.qTotalBits > 0) {
            effUrgency = Math.max(m.urgency, m.urgency * Math.exp(Math.min(6.0, 2.5 * (effHolRatio - m.maxHolRatio))));
          }
        }

        const isApproachingOutage =
          (m.ps?.currentState === NodeTerrainState.PRE_OCCLUSION_FLUSH || (Number.isFinite(m.tOcc) && m.tOcc > 0 && m.tOcc <= 3.0)) &&
          m.qTotalBits > 0;

        if (isApproachingOutage) {
          const rawWarning = 3.0;
          const evacRatio = Math.max(0.0, (rawWarning - m.tOcc) / rawWarning);
          const phiRaw = 1.0 + 5.0 * evacRatio * Math.min(1.0, m.qTotalBits / 20000.0);

          if (otherInCriticalDanger) {
            phiEvac = 1.0;
          } else {
            const pressureTerm = Math.max(0.15, Math.min(1.5, m.zeta + 0.25 / Math.max(m.tOcc, 0.05)));
            phiEvac = 1.0 + (phiRaw - 1.0) * pressureTerm;
            if (m.tOcc <= 1.5 && m.tOcc < m.tauTtl) {
              const deadlineCompressionBoost = 1.0 + 0.5 * ((1.5 - m.tOcc) / 1.5);
              phiEvac *= deadlineCompressionBoost;
            }
          }
        } else if (m.ps?.currentState === NodeTerrainState.RE_EMERGENCE_BURST) {
          const otherTighterDanger = candMeta.some(other =>
            other.nid !== m.nid &&
            other.maxHolRatio >= 0.82 &&
            other.tauTtl <= 0.030 &&
            other.tauTtl < m.tauTtl
          );
          if (m.worstHol > 0 && !otherTighterDanger) {
            phiEvac = 4.0;
          } else {
            phiEvac = 1.0;
          }
        }

        // Crossover boundary pre-flush boost (1.25x boost if isCrossoverZone === true)
        if (m.ls?.isCrossoverZone) {
          const anyOtherInCriticalDanger = candMeta.some(other =>
            other.nid !== m.nid &&
            other.maxHolRatio >= 0.82 &&
            other.tauTtl <= 0.030
          );
          if (m.zeta >= 0.10 && !anyOtherInCriticalDanger) {
            phiEvac *= 1.25;
          }
        }
      }

      // Exponential HoL delay urgency boost when approaching PDB (>= 50% PDB elapsed)
      const holDelayBoost = effHolRatio >= 0.5 ? Math.exp(Math.min(6.0, 3.0 * effHolRatio)) : 1.0;

      // Proportional fairness
      const rPrev = this.rAvg.get(m.nid) ?? 100000.0;
      let pfTerm = m.rInst / Math.max(1000.0, rPrev);

      if (this.enablePredictiveLookahead) {
        const isDegradedOrOccluding =
          (Number.isFinite(m.tOcc) && m.tOcc > 0) ||
          m.ps?.currentState === NodeTerrainState.RE_EMERGENCE_BURST ||
          m.ps?.imminentOcclusion === true ||
          ((m.ls?.diffractionLossDb ?? 0.0) > 3.0) ||
          Boolean(m.ls?.isCrossoverZone);

        if (isDegradedOrOccluding) {
          // Channel-degradation inversion: clamp channel quality factor so ridge-grazing/pre-occlusion
          // nodes are evacuated BEFORE link loss rather than deferred by low instantaneous bitrate!
          pfTerm = Math.max(1.0, pfTerm);
        }
      }

      // Backlog utility
      const backlogUtility = Math.max(1.0, Math.log2(1.0 + m.qTotalBits / 8000.0));

      const priorityMultiplier = Math.max(0.1, Math.min(5.0, m.node.tacticalPriority ?? 1.0));
      const psi = phiEvac * effUrgency * holDelayBoost * pfTerm * backlogUtility * priorityMultiplier;
      ranked.push({ psi, node: m.node, phiEvac });
    }

    ranked.sort((a, b) => b.psi - a.psi);
    return ranked;
  }

  public scheduleFrame(
    frameIndex: number,
    currentSimTimeS: number,
    nodes: readonly GroundNodeTrafficSubsystem[],
    linkStatuses: ReadonlyMap<number, LinkStatus> | Record<number, LinkStatus>,
    predictiveStates: ReadonlyMap<number, PredictiveState> | Record<number, PredictiveState>,
    dlBacklogBytes: number = 0,
    macFeedbackOptions?: SchedulerMacFeedbackOptions
  ): FrameScheduleReport {
    // Dynamic DL breathing symmetric across schedulers with reachable dlMaxDurationS
    const tDl = resolveDynamicDlDurationS(this.config, dlBacklogBytes);
    const tUlAvailable = this.config.frameDurationS - this.config.ctrlDurationS - tDl;

    if (nodes.length === 0) {
      return {
        frameIndex,
        timestampS: currentSimTimeS,
        schedulerName: this.schedulerName,
        allocations: [],
        totalUlScheduledS: 0,
        totalUlAvailableS: tUlAvailable,
        totalUlUnusedS: tUlAvailable,
        totalUlUtilizationPct: 0,
        totalPayloadBitsDequeued: 0,
        totalBitsTransmitted: 0,
        totalBitsWastedOnOutage: 0,
        ...this.buildEmptyDropFields(),
        totalBacklogBits: 0,
        superframeDurationS: this.config.frameDurationS,
        ctrlDurationS: this.config.ctrlDurationS,
        dlDurationS: tDl,
        ulAvailableDurationS: tUlAvailable,
        sectorScheduledUlS: [0, 0, 0, 0],
        sectorAvailableUlS: [tUlAvailable, 0, 0, 0],
        sectorUnusedUlS: [tUlAvailable, 0, 0, 0],
        sectorUtilizationPct: [0, 0, 0, 0],
        sectorNodeCounts: [0, 0, 0, 0],
        sectorGoodputBits: [0, 0, 0, 0],
      };
    }

    const getLink = (id: number): LinkStatus | undefined =>
      linkStatuses instanceof Map
        ? linkStatuses.get(id)
        : (linkStatuses as Record<number, LinkStatus>)[id];

    const getPred = (id: number): PredictiveState | undefined =>
      predictiveStates instanceof Map
        ? predictiveStates.get(id)
        : (predictiveStates as Record<number, PredictiveState>)[id];

    const getGuardScale = (id: number): number => {
      if (!macFeedbackOptions?.nodeGuardScale) return 1.0;
      const s = macFeedbackOptions.nodeGuardScale instanceof Map
        ? macFeedbackOptions.nodeGuardScale.get(id)
        : (macFeedbackOptions.nodeGuardScale as Record<number, number>)[id];
      return Number.isFinite(s) ? Math.max(0.0, Math.min(1.0, s!)) : 1.0;
    };

    const getDelayedSnr = (id: number): number | undefined => {
      if (!macFeedbackOptions?.nodeDelayedCqiSnrDb) return undefined;
      const val = macFeedbackOptions.nodeDelayedCqiSnrDb instanceof Map
        ? macFeedbackOptions.nodeDelayedCqiSnrDb.get(id)
        : (macFeedbackOptions.nodeDelayedCqiSnrDb as Record<number, number>)[id];
      return Number.isFinite(val) ? val : undefined;
    };

    const getOllaOffset = (id: number): number | undefined => {
      if (!macFeedbackOptions?.nodeOllaOffsetDb) return undefined;
      const val = macFeedbackOptions.nodeOllaOffsetDb instanceof Map
        ? macFeedbackOptions.nodeOllaOffsetDb.get(id)
        : (macFeedbackOptions.nodeOllaOffsetDb as Record<number, number>)[id];
      return Number.isFinite(val) ? val : undefined;
    };

    const getClosedLoopScale = (id: number): number => {
      if (!macFeedbackOptions?.nodeClosedLoopCapacityScale) return 1.0;
      const s = macFeedbackOptions.nodeClosedLoopCapacityScale instanceof Map
        ? macFeedbackOptions.nodeClosedLoopCapacityScale.get(id)
        : (macFeedbackOptions.nodeClosedLoopCapacityScale as Record<number, number>)[id];
      return Number.isFinite(s) ? Math.max(0.0, Math.min(1.0, s!)) : 1.0;
    };

    const isMultiSectorActive = nodes.some(n => getLink(n.nodeId)?.activeSectorId !== undefined);

    if (isMultiSectorActive) {
      const sectorBuckets: GroundNodeTrafficSubsystem[][] = [[], [], [], []];
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const secId = (getLink(node.nodeId)?.activeSectorId ?? 0) as 0 | 1 | 2 | 3;
        sectorBuckets[secId].push(node);
      }

      const sectorScheduledUlS: [number, number, number, number] = [0, 0, 0, 0];
      const sectorAvailableUlS: [number, number, number, number] = [tUlAvailable, tUlAvailable, tUlAvailable, tUlAvailable];
      const sectorUnusedUlS: [number, number, number, number] = [tUlAvailable, tUlAvailable, tUlAvailable, tUlAvailable];
      const sectorUtilizationPct: [number, number, number, number] = [0, 0, 0, 0];
      const sectorNodeCounts: [number, number, number, number] = [
        sectorBuckets[0].length,
        sectorBuckets[1].length,
        sectorBuckets[2].length,
        sectorBuckets[3].length,
      ];
      const sectorGoodputBits: [number, number, number, number] = [0, 0, 0, 0];

      const allocations: SlotAllocation[] = [];
      let totalBitsTx = 0;
      let totalBitsWasted = 0;
      let totalPayloadBitsDequeued = 0;
      const scheduledIds = new Set<number>();

      for (let k = 0; k < 4; k++) {
        const secNodes = sectorBuckets[k];
        if (secNodes.length === 0) continue;

        // Step 1: Reclaim 100% time on severed links (Filter out hard shadow or 0 rate nodes)
        const candidateNodes: GroundNodeTrafficSubsystem[] = [];
        for (let i = 0; i < secNodes.length; i++) {
          const node = secNodes[i];
          const ps = getPred(node.nodeId);
          const ls = getLink(node.nodeId);

          const isHardShadow = ps?.isHardShadow !== undefined
            ? ps.isHardShadow
            : (ps?.currentState === NodeTerrainState.HARD_SHADOW_CUTOFF);

          if (
            isHardShadow ||
            (ls && (ls.bitrateBps <= 0 || ls.isOutage))
          ) {
            continue; // Do not dequeue payload or allocate airtime to an unusable link.
          }

          const closedLoopScale = getClosedLoopScale(node.nodeId);
          if (closedLoopScale <= 0) {
            continue;
          }

          if (node.batteryLevelPct <= 0 || node.isDepleted) {
            continue; // Depleted battery cannot transmit.
          }

          if (node.queue.getTotalBacklogBits() <= 0) {
            continue;
          }

          candidateNodes.push(node);
        }

        // Step 2: Compute Lyapunov Composite Metric Psi_i with Imminent-Expiry Protection
        const ranked = this.rankCandidateNodes(candidateNodes, getLink, getPred, currentSimTimeS, macFeedbackOptions);

        // Step 3: Work-Conserving Multi-Pass Slot Sizing for Sector k
        const candidatePlan: Array<{
          node: GroundNodeTrafficSubsystem;
          nid: number;
          ls: LinkStatus | undefined;
          ps: PredictiveState | undefined;
          rInst: number;
          tauSlot: number;
          isFlush: boolean;
          remainingBacklogBits: number;
        }> = [];

        let secRemainingUlTimeS = tUlAvailable;

        const maxReactiveSlot = Math.min(
          this.tauMaxNormalS,
          this.config.maxSlotDurationS,
          tUlAvailable / Math.max(candidateNodes.length, 2)
        );

        // Pass 1: Primary allocation up to tauMaxNormalS (or flush duration)
        for (let i = 0; i < ranked.length; i++) {
          if (secRemainingUlTimeS < this.config.minSlotDurationS + this.config.guardIntervalS) break;

          const { node, phiEvac } = ranked[i];
          const nid = node.nodeId;
          const ps = getPred(nid);
          const ls = getLink(nid);
          const closedLoopScale = getClosedLoopScale(nid);
          const guardScale = getGuardScale(nid);
          const rInst = (ls?.bitrateBps ?? 1e6) * closedLoopScale;
          const rEff = Math.max(1.0, rInst * guardScale);
          const qTotalBits = node.queue.getTotalBacklogBits();
          if (qTotalBits === 0) continue;

          const tauReq = qTotalBits / rEff;
          const maxAvailSlot = secRemainingUlTimeS - this.config.guardIntervalS;
          let tauSlot: number;
          let isFlush = false;

          const hasUrgentSafetyTraffic =
            node.queue.getClassBacklogBytes(69) > 0 || node.queue.getClassBacklogBytes(65) > 0;
          const isPreFlush = (ps?.currentState === NodeTerrainState.PRE_OCCLUSION_FLUSH || ps?.imminentOcclusion === true || (Number.isFinite(ps?.timeToOcclusionS) && (ps?.timeToOcclusionS ?? 0) > 0 && (ps?.timeToOcclusionS ?? 0) <= 3.0));
          if (this.enablePredictiveLookahead && isPreFlush && phiEvac > 1.0) {
            tauSlot = Math.min(maxAvailSlot, Math.max(tauReq, this.config.minSlotDurationS));
            isFlush = true;
          } else if (this.enablePredictiveLookahead) {
            // Tac-TAD unlocks up to 15.0 ms in Pass-1 to evacuate high-priority/backlogged traffic
            const maxSlot = Math.min(0.015, maxAvailSlot);
            tauSlot = Math.min(tauReq, maxSlot, maxAvailSlot);
            if (hasUrgentSafetyTraffic && tauSlot < this.config.minSlotDurationS && maxSlot >= this.config.minSlotDurationS) {
              tauSlot = this.config.minSlotDurationS;
            }
          } else {
            // Reactive M-LWDF fair-share bound in Pass-1 (leftover airtime redistributed work-conservingly in Pass-2)
            const maxSlot = Math.min(maxReactiveSlot, maxAvailSlot);
            tauSlot = Math.min(tauReq, maxSlot, maxAvailSlot);
            if (hasUrgentSafetyTraffic && tauSlot < this.config.minSlotDurationS && maxSlot >= this.config.minSlotDurationS) {
              tauSlot = this.config.minSlotDurationS;
            }
          }

          if (tauSlot < this.config.minSlotDurationS) continue;

          const capBits = Math.floor(tauSlot * rEff);
          const remainingBacklog = Math.max(0, qTotalBits - capBits);

          candidatePlan.push({
            node,
            nid,
            ls,
            ps,
            rInst,
            tauSlot,
            isFlush,
            remainingBacklogBits: remainingBacklog,
          });

          secRemainingUlTimeS -= (tauSlot + this.config.guardIntervalS);
        }

        // Pass 2: Work-Conserving Deficit Drainage
        // Redistribute leftover sector airtime fairly to backlogged candidates without adding guard intervals
        if (secRemainingUlTimeS > 0.0001) {
          const maxAllowedSlot = this.enablePredictiveLookahead
            ? Math.min(0.016, tUlAvailable)
            : Math.min(this.config.maxSlotDurationS, tUlAvailable);
          for (let i = 0; i < candidatePlan.length && secRemainingUlTimeS > 0.0001; i++) {
            const plan = candidatePlan[i];
            if (plan.remainingBacklogBits <= 0) continue;

            const guardScale = getGuardScale(plan.nid);
            const rEff = Math.max(1.0, plan.rInst * guardScale);
            const extraTauReq = plan.remainingBacklogBits / rEff;
            const maxAddTau = Math.min(
              Math.max(0, maxAllowedSlot - plan.tauSlot),
              secRemainingUlTimeS
            );
            const addTau = Math.min(extraTauReq, maxAddTau);

            if (addTau > 0.00001) {
              plan.tauSlot += addTau;
              secRemainingUlTimeS -= addTau;
              const additionalBits = Math.floor(addTau * rEff);
              plan.remainingBacklogBits = Math.max(0, plan.remainingBacklogBits - additionalBits);
            }
          }
        }

        // Step 4: Dequeue and materialize allocations for Sector k
        let secUsedTimeS = 0.0;
        let secSlotStartS = currentSimTimeS + this.config.ctrlDurationS + tDl;
        let secBitsTx = 0;

        for (let i = 0; i < candidatePlan.length; i++) {
          const plan = candidatePlan[i];
          const tauSlot = plan.tauSlot;
          const guardScale = getGuardScale(plan.nid);
          const delayedSnr = getDelayedSnr(plan.nid);
          const ollaOffset = getOllaOffset(plan.nid);
          const effSnr = (delayedSnr !== undefined && ollaOffset !== undefined)
            ? (delayedSnr - ollaOffset)
            : (delayedSnr ?? (plan.ls ? (plan.ls.snrDb - (ollaOffset ?? 0)) : undefined));
          const capBits = Math.floor(tauSlot * plan.rInst * guardScale);
          const capBytes = Math.floor(capBits / 8);

          const served = plan.node.queue.dequeue(capBytes, currentSimTimeS);
          const tally = tallyServedPackets(served);
          const bitsServed = tally.bitsServed;
          const c2Bytes = tally.c2Bytes;
          const voiceBytes = tally.voiceBytes;
          const videoBytes = tally.videoBytes;
          const photoBytes = tally.photoBytes;

          allocations.push({
            nodeId: plan.nid,
            slotStartS: secSlotStartS,
            durationS: tauSlot,
            timingAdvanceS: (plan.ls && plan.ls.slantRangeM > 0) ? (2.0 * plan.ls.slantRangeM) / SPEED_OF_LIGHT : 0.001,
            modcodName: plan.ls?.modcodName ?? 'LINK_OUTAGE',
            spectralEfficiency: plan.ls?.spectralEfficiency ?? 0.0,
            capacityBits: capBits,
            isPreOcclusionFlush: plan.isFlush,
            sectorId: k as 0 | 1 | 2 | 3,
            c2Bytes,
            voiceBytes,
            videoBytes,
            photoBytes,
            dynamicGuardOverheadScale: guardScale < 1.0 || macFeedbackOptions?.nodeGuardScale ? guardScale : undefined,
            closedLoopCapacityScale: getClosedLoopScale(plan.nid) < 1.0 || macFeedbackOptions?.nodeClosedLoopCapacityScale ? getClosedLoopScale(plan.nid) : undefined,
            delayedCqiSnrDb: delayedSnr,
            effectiveSnrDb: effSnr,
            ollaOffsetDb: ollaOffset,
          });

          scheduledIds.add(plan.nid);

          const isCqiFail = isCqiDecodeFailurePlan(plan.ls, effSnr);
          if (isCqiFail) {
            totalBitsWasted += bitsServed;
            // HARQ retention: keep undecoded packets in queue for retransmission and do not count as dequeued payload
            plan.node.queue.requeueForHarq(served);
          } else {
            totalPayloadBitsDequeued += bitsServed;
            totalBitsTx += bitsServed;
            secBitsTx += bitsServed;
          }

          // Update Proportional Fairness moving average using variable superframe duration
          const rAchieved = isCqiFail ? 0.0 : bitsServed / this.config.frameDurationS;
          const rPrev = this.rAvg.get(plan.nid) ?? 100000.0;
          this.rAvg.set(plan.nid, (1.0 - this.alphaPf) * rPrev + this.alphaPf * rAchieved);

          const consumed = tauSlot + this.config.guardIntervalS;
          secUsedTimeS += consumed;
          secSlotStartS += consumed;
        }

        sectorScheduledUlS[k] = secUsedTimeS;
        sectorAvailableUlS[k] = tUlAvailable;
        sectorUnusedUlS[k] = Math.max(0, tUlAvailable - secUsedTimeS);
        sectorUtilizationPct[k] = tUlAvailable > 0 ? (secUsedTimeS / tUlAvailable) * 100.0 : 0.0;
        sectorGoodputBits[k] = secBitsTx;
      }

      // Decay PF throughput for unscheduled candidate nodes
      for (let i = 0; i < nodes.length; i++) {
        const nid = nodes[i].nodeId;
        if (!scheduledIds.has(nid)) {
          const rPrev = this.rAvg.get(nid) ?? 100000.0;
          this.rAvg.set(nid, (1.0 - this.alphaPf) * rPrev);
        }
      }

      this.trackScheduledNodes(nodes);
      const drops = collectDropMetrics(nodes, this.previousDropCounts);
      this.applyFrameDropMetrics(drops);
      const backlogBits = totalBacklogBits(nodes);

      const totalUlAvailableS = 4 * tUlAvailable;
      const totalUlScheduledS = sectorScheduledUlS.reduce((a, b) => a + b, 0);
      const totalUlUnusedS = Math.max(0, totalUlAvailableS - totalUlScheduledS);
      const utilPct = totalUlAvailableS > 0 ? (totalUlScheduledS / totalUlAvailableS) * 100.0 : 0.0;

      return {
        frameIndex,
        timestampS: currentSimTimeS,
        schedulerName: this.schedulerName,
        allocations,
        totalUlScheduledS,
        totalUlAvailableS,
        totalUlUnusedS,
        totalUlUtilizationPct: utilPct,
        totalPayloadBitsDequeued,
        totalBitsTransmitted: totalBitsTx,
        totalBitsWastedOnOutage: totalBitsWasted,
        ...this.buildDropReportFields(drops),
        totalBacklogBits: backlogBits,
        superframeDurationS: this.config.frameDurationS,
        ctrlDurationS: this.config.ctrlDurationS,
        dlDurationS: tDl,
        ulAvailableDurationS: tUlAvailable,
        sectorScheduledUlS,
        sectorAvailableUlS,
        sectorUnusedUlS,
        sectorUtilizationPct,
        sectorNodeCounts,
        sectorGoodputBits,
      };
    }

    // Step 1: Reclaim 100% time on severed links (Filter out hard shadow or 0 rate nodes)
    const candidateNodes: GroundNodeTrafficSubsystem[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const ps = getPred(node.nodeId);
      const ls = getLink(node.nodeId);

      const isHardShadow = ps?.isHardShadow !== undefined
        ? ps.isHardShadow
        : (ps?.currentState === NodeTerrainState.HARD_SHADOW_CUTOFF);

      if (
        isHardShadow ||
        (ls && (ls.bitrateBps <= 0 || ls.isOutage))
      ) {
        continue; // Do not dequeue payload or allocate airtime to an unusable link.
      }

      const closedLoopScale = getClosedLoopScale(node.nodeId);
      if (closedLoopScale <= 0) {
        continue;
      }

      if (node.batteryLevelPct <= 0 || node.isDepleted) {
        continue; // Depleted battery cannot transmit.
      }

      if (node.queue.getTotalBacklogBits() <= 0) {
        continue;
      }

      candidateNodes.push(node);
    }

    // Step 2: Compute Lyapunov Composite Metric Psi_i with Imminent-Expiry Protection
    const ranked = this.rankCandidateNodes(candidateNodes, getLink, getPred, currentSimTimeS, macFeedbackOptions);

    // Step 3: Work-Conserving Multi-Pass Slot Sizing
    const candidatePlan: Array<{
      node: GroundNodeTrafficSubsystem;
      nid: number;
      ls: LinkStatus | undefined;
      ps: PredictiveState | undefined;
      rInst: number;
      tauSlot: number;
      isFlush: boolean;
      remainingBacklogBits: number;
    }> = [];

    let remainingUlTimeS = tUlAvailable;

    const maxReactiveSlot = Math.min(
      this.tauMaxNormalS,
      this.config.maxSlotDurationS,
      tUlAvailable / Math.max(candidateNodes.length, 2)
    );

    // Pass 1: Primary allocation up to tauMaxNormalS (or flush duration)
    for (let i = 0; i < ranked.length; i++) {
      if (remainingUlTimeS < this.config.minSlotDurationS + this.config.guardIntervalS) break;

      const { node, phiEvac } = ranked[i];
      const nid = node.nodeId;
      const ps = getPred(nid);
      const ls = getLink(nid);
      const closedLoopScale = getClosedLoopScale(nid);
      const guardScale = getGuardScale(nid);
      const rInst = (ls?.bitrateBps ?? 1e6) * closedLoopScale;
      const rEff = Math.max(1.0, rInst * guardScale);
      const qTotalBits = node.queue.getTotalBacklogBits();
      if (qTotalBits === 0) continue;

      const tauReq = qTotalBits / rEff;
      const maxAvailSlot = remainingUlTimeS - this.config.guardIntervalS;
      let tauSlot: number;
      let isFlush = false;

      const hasUrgentSafetyTraffic =
        node.queue.getClassBacklogBytes(69) > 0 || node.queue.getClassBacklogBytes(65) > 0;
      const isPreFlush = (ps?.currentState === NodeTerrainState.PRE_OCCLUSION_FLUSH || ps?.imminentOcclusion === true || (Number.isFinite(ps?.timeToOcclusionS) && (ps?.timeToOcclusionS ?? 0) > 0 && (ps?.timeToOcclusionS ?? 0) <= 3.0));
      if (this.enablePredictiveLookahead && isPreFlush && phiEvac > 1.0) {
        tauSlot = Math.min(maxAvailSlot, Math.max(tauReq, this.config.minSlotDurationS));
        isFlush = true;
      } else if (this.enablePredictiveLookahead) {
        const maxSlot = Math.min(0.015, maxAvailSlot);
        tauSlot = Math.min(tauReq, maxSlot, maxAvailSlot);
        if (hasUrgentSafetyTraffic && tauSlot < this.config.minSlotDurationS && maxSlot >= this.config.minSlotDurationS) {
          tauSlot = this.config.minSlotDurationS;
        }
      } else {
        const maxSlot = Math.min(maxReactiveSlot, maxAvailSlot);
        tauSlot = Math.min(tauReq, maxSlot, maxAvailSlot);
        if (hasUrgentSafetyTraffic && tauSlot < this.config.minSlotDurationS && maxSlot >= this.config.minSlotDurationS) {
          tauSlot = this.config.minSlotDurationS;
        }
      }

      if (tauSlot < this.config.minSlotDurationS) continue;

      const capBits = Math.floor(tauSlot * rEff);
      const remainingBacklog = Math.max(0, qTotalBits - capBits);

      candidatePlan.push({
        node,
        nid,
        ls,
        ps,
        rInst,
        tauSlot,
        isFlush,
        remainingBacklogBits: remainingBacklog,
      });

      remainingUlTimeS -= (tauSlot + this.config.guardIntervalS);
    }

    // Pass 2: Work-Conserving Deficit Drainage
    if (remainingUlTimeS > 0.0001) {
      const maxAllowedSlot = this.enablePredictiveLookahead
        ? Math.min(0.016, tUlAvailable)
        : Math.min(this.config.maxSlotDurationS, tUlAvailable);
      for (let i = 0; i < candidatePlan.length && remainingUlTimeS > 0.0001; i++) {
        const plan = candidatePlan[i];
        if (plan.remainingBacklogBits <= 0) continue;

        const guardScale = getGuardScale(plan.nid);
        const rEff = Math.max(1.0, plan.rInst * guardScale);
        const extraTauReq = plan.remainingBacklogBits / rEff;
        const maxAddTau = Math.min(
          Math.max(0, maxAllowedSlot - plan.tauSlot),
          remainingUlTimeS
        );
        const addTau = Math.min(extraTauReq, maxAddTau);

        if (addTau > 0.00001) {
          plan.tauSlot += addTau;
          remainingUlTimeS -= addTau;
          const additionalBits = Math.floor(addTau * rEff);
          plan.remainingBacklogBits = Math.max(0, plan.remainingBacklogBits - additionalBits);
        }
      }
    }

    // Step 4: Dequeue and materialize allocations
    const allocations: SlotAllocation[] = [];
    let totalBitsTx = 0;
    let totalBitsWasted = 0;
    let totalPayloadBitsDequeued = 0;
    let usedTimeS = 0.0;
    let slotStartS = currentSimTimeS + this.config.ctrlDurationS + tDl;
    const scheduledIds = new Set<number>();

    for (let i = 0; i < candidatePlan.length; i++) {
      const plan = candidatePlan[i];
      const tauSlot = plan.tauSlot;
      const guardScale = getGuardScale(plan.nid);
      const delayedSnr = getDelayedSnr(plan.nid);
      const ollaOffset = getOllaOffset(plan.nid);
      const effSnr = (delayedSnr !== undefined && ollaOffset !== undefined)
        ? (delayedSnr - ollaOffset)
        : (delayedSnr ?? (plan.ls ? (plan.ls.snrDb - (ollaOffset ?? 0)) : undefined));
      const capBits = Math.floor(tauSlot * plan.rInst * guardScale);
      const capBytes = Math.floor(capBits / 8);

      const served = plan.node.queue.dequeue(capBytes, currentSimTimeS);
      const tally = tallyServedPackets(served);
      const bitsServed = tally.bitsServed;
      const c2Bytes = tally.c2Bytes;
      const voiceBytes = tally.voiceBytes;
      const videoBytes = tally.videoBytes;
      const photoBytes = tally.photoBytes;

      allocations.push({
        nodeId: plan.nid,
        slotStartS,
        durationS: tauSlot,
        timingAdvanceS: (plan.ls && plan.ls.slantRangeM > 0) ? (2.0 * plan.ls.slantRangeM) / SPEED_OF_LIGHT : 0.001,
        modcodName: plan.ls?.modcodName ?? 'LINK_OUTAGE',
        spectralEfficiency: plan.ls?.spectralEfficiency ?? 0.0,
        capacityBits: capBits,
        isPreOcclusionFlush: plan.isFlush,
        c2Bytes,
        voiceBytes,
        videoBytes,
        photoBytes,
        dynamicGuardOverheadScale: guardScale < 1.0 || macFeedbackOptions?.nodeGuardScale ? guardScale : undefined,
        closedLoopCapacityScale: getClosedLoopScale(plan.nid) < 1.0 || macFeedbackOptions?.nodeClosedLoopCapacityScale ? getClosedLoopScale(plan.nid) : undefined,
        delayedCqiSnrDb: delayedSnr,
        effectiveSnrDb: effSnr,
        ollaOffsetDb: ollaOffset,
      });

      scheduledIds.add(plan.nid);

      const isCqiFail = isCqiDecodeFailurePlan(plan.ls, effSnr);
      if (isCqiFail) {
        totalBitsWasted += bitsServed;
        // HARQ retention: undecoded packets return to head of queue and are not counted as dequeued payload
        plan.node.queue.requeueForHarq(served);
      } else {
        totalPayloadBitsDequeued += bitsServed;
        totalBitsTx += bitsServed;
      }

      // Update Proportional Fairness moving average using variable superframe duration
      const rAchieved = isCqiFail ? 0.0 : bitsServed / this.config.frameDurationS;
      const rPrev = this.rAvg.get(plan.nid) ?? 100000.0;
      this.rAvg.set(plan.nid, (1.0 - this.alphaPf) * rPrev + this.alphaPf * rAchieved);

      const consumed = tauSlot + this.config.guardIntervalS;
      usedTimeS += consumed;
      slotStartS += consumed;
    }

    // Decay PF throughput for unscheduled candidate nodes
    for (let i = 0; i < nodes.length; i++) {
      const nid = nodes[i].nodeId;
      if (!scheduledIds.has(nid)) {
        const rPrev = this.rAvg.get(nid) ?? 100000.0;
        this.rAvg.set(nid, (1.0 - this.alphaPf) * rPrev);
      }
    }

    this.trackScheduledNodes(nodes);
    const drops = collectDropMetrics(nodes, this.previousDropCounts);
    this.applyFrameDropMetrics(drops);
    const backlogBits = totalBacklogBits(nodes);
    const utilPct = (usedTimeS / tUlAvailable) * 100.0;

    return {
      frameIndex,
      timestampS: currentSimTimeS,
      schedulerName: this.schedulerName,
      allocations,
      totalUlScheduledS: usedTimeS,
      totalUlAvailableS: tUlAvailable,
      totalUlUnusedS: Math.max(0, tUlAvailable - usedTimeS),
      totalUlUtilizationPct: utilPct,
      totalPayloadBitsDequeued,
      totalBitsTransmitted: totalBitsTx,
      totalBitsWastedOnOutage: totalBitsWasted,
      ...this.buildDropReportFields(drops),
      totalBacklogBits: backlogBits,
      superframeDurationS: this.config.frameDurationS,
      ctrlDurationS: this.config.ctrlDurationS,
      dlDurationS: tDl,
      ulAvailableDurationS: tUlAvailable,
      sectorScheduledUlS: [usedTimeS, 0, 0, 0],
      sectorAvailableUlS: [tUlAvailable, 0, 0, 0],
      sectorUnusedUlS: [Math.max(0, tUlAvailable - usedTimeS), 0, 0, 0],
      sectorUtilizationPct: [utilPct, 0, 0, 0],
      sectorNodeCounts: [nodes.length, 0, 0, 0],
      sectorGoodputBits: [totalBitsTx, 0, 0, 0],
    };
  }
}

/**
 * Reactive M-LWDF Scheduler (ablation baseline: lookahead disabled, Phi_evac = 1.0).
 */
export class ReactiveMlwdfScheduler extends TerrainAwareDynamicScheduler {
  public override readonly schedulerName: string = 'Reactive_M_LWDF';

  constructor(tauMaxNormalS: number = 0.008) {
    super(tauMaxNormalS, false);
  }
}
