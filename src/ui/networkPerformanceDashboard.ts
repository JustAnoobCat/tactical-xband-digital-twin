import { nodeMatchesTeam, parseTeamSelection } from '../core/nodeRegistry';

export { parseTeamSelection };

export interface NetworkNodeTelemetry {
  readonly node_id: number;
  readonly name?: string;
  readonly team_id?: string;
  readonly team_name?: string;
  readonly snr_db?: number;
  readonly sinr_db?: number;
  readonly bitrate_mbps?: number;
  readonly link_outage?: boolean;
  readonly transfer_state?: {
    readonly current_rate_bps?: number;
    readonly delivered_bytes?: number;
  } | null;
}

export interface NetworkAcnAggregateSample {
  readonly simulationTimeS: number;
  readonly rateMbps: number;
  readonly transferredMb: number;
  readonly sinrDb: number | null;
  readonly connectedCount: number;
  readonly totalNodes: number;
  readonly altitudeM: number;
  readonly bankDeg: number;
  readonly sectorCounts: readonly [number, number, number, number];
}

export interface NetworkSeriesPoint {
  readonly simulationTimeS: number;
  readonly rateMbps: number;
  readonly transferredMb: number;
  readonly snrDb: number | null;
  readonly sinrDb: number | null;
  readonly linkValid: boolean;
  readonly connectedCount?: number;
  readonly totalNodes?: number;
}

export interface NetworkPerformanceFrame {
  readonly frameIndex: number;
  readonly simulationTimeS: number;
  readonly nodes: readonly NetworkNodeTelemetry[];
  readonly acn?: {
    readonly altitudeM?: number;
    readonly altitude_msl_m?: number;
    readonly bankDeg?: number;
    readonly bank_deg?: number;
    readonly sectorCounts?: readonly [number, number, number, number] | readonly number[];
    readonly sector_counts?: readonly [number, number, number, number] | readonly number[];
    readonly [key: string]: unknown;
  } | null;
  readonly downlinkBroadcastRateMbps?: number;
  readonly downlinkRateMbps?: number;
  readonly [key: string]: unknown;
}

export interface NetworkNodeSample {
  readonly nodeId: number;
  readonly teamId?: string;
  readonly teamName?: string;
  readonly snrDb: number | null;
  readonly sinrDb: number | null;
  readonly rateMbps: number;
  readonly transferredMb: number;
  readonly linkValid: boolean;
}

export interface NetworkTeamAggregateSample {
  readonly simulationTimeS: number;
  readonly teamId: string;
  readonly teamName: string;
  readonly memberCount: number;
  readonly activeMemberCount: number;
  readonly outageMemberCount: number;
  readonly averageSnrDb: number | null;
  readonly averageSinrDb: number | null;
  readonly totalRateMbps: number;
  readonly totalTransferredMb: number;
}

export interface NetworkPerformanceSample {
  readonly frameIndex: number;
  readonly simulationTimeS: number;
  readonly nodes: readonly NetworkNodeSample[];
}

export interface NetworkAggregateSample {
  readonly simulationTimeS: number;
  readonly averageSnrDb: number | null;
  readonly averageSinrDb: number | null;
  readonly minimumSnrDb: number | null;
  readonly totalRateMbps: number;
  readonly totalTransferredMb: number;
  readonly validLinkCount: number;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function isValidLink(node: NetworkNodeTelemetry): boolean {
  return node.link_outage === false && finite(node.snr_db);
}

export function aggregateNetworkSample(sample: NetworkPerformanceSample): NetworkAggregateSample {
  const valid = sample.nodes.filter(node => node.linkValid && finite(node.snrDb));
  const snrs = valid.map(node => node.snrDb as number);
  const sinrs = valid
    .map(node => (finite(node.sinrDb) ? node.sinrDb : node.snrDb))
    .filter((v): v is number => finite(v));
  return {
    simulationTimeS: sample.simulationTimeS,
    averageSnrDb: snrs.length ? snrs.reduce((sum, value) => sum + value, 0) / snrs.length : null,
    averageSinrDb: sinrs.length ? sinrs.reduce((sum, value) => sum + value, 0) / sinrs.length : null,
    minimumSnrDb: snrs.length ? Math.min(...snrs) : null,
    totalRateMbps: sample.nodes.reduce((sum, node) => sum + Math.max(0, node.rateMbps), 0),
    totalTransferredMb: sample.nodes.reduce((sum, node) => sum + Math.max(0, node.transferredMb), 0),
    validLinkCount: snrs.length,
  };
}

export function aggregateTeamNetworkSample(
  sample: NetworkPerformanceSample,
  teamIdOrSelection: string
): NetworkTeamAggregateSample {
  const key = parseTeamSelection(teamIdOrSelection) ?? teamIdOrSelection;
  const members = sample.nodes.filter(node => nodeMatchesTeam(node, key));
  const validSnrs = members
    .filter(node => node.linkValid && finite(node.snrDb))
    .map(node => node.snrDb as number);
  const validSinrs = members
    .filter(node => node.linkValid && finite(node.sinrDb ?? node.snrDb))
    .map(node => (node.sinrDb ?? node.snrDb) as number);
  const activeCount = members.filter(node => node.linkValid).length;
  const resolvedName = members.find(m => m.teamName)?.teamName ?? key;
  return {
    simulationTimeS: sample.simulationTimeS,
    teamId: key,
    teamName: resolvedName,
    memberCount: members.length,
    activeMemberCount: activeCount,
    outageMemberCount: Math.max(0, members.length - activeCount),
    averageSnrDb: validSnrs.length ? validSnrs.reduce((sum, v) => sum + v, 0) / validSnrs.length : null,
    averageSinrDb: validSinrs.length ? validSinrs.reduce((sum, v) => sum + v, 0) / validSinrs.length : null,
    totalRateMbps: members.reduce((sum, node) => sum + Math.max(0, node.rateMbps), 0),
    totalTransferredMb: members.reduce((sum, node) => sum + Math.max(0, node.transferredMb), 0),
  };
}

export class NetworkPerformanceHistory {
  readonly capacity: number;
  private readonly samples: NetworkPerformanceSample[] = [];
  private readonly acnHistory: NetworkAcnAggregateSample[] = [];
  private readonly lastDeliveredBytes = new Map<number, number>();
  private readonly cumulativeTransferredBytes = new Map<number, number>();
  private frameCounter = 0;
  private readonly sampleEveryFrames: number;

  constructor(capacity = 600, sampleEveryFrames = 5) {
    if (!Number.isInteger(capacity) || capacity < 2) throw new Error('History capacity must be at least 2.');
    if (!Number.isInteger(sampleEveryFrames) || sampleEveryFrames < 1) throw new Error('Sample interval must be positive.');
    this.capacity = capacity;
    this.sampleEveryFrames = sampleEveryFrames;
  }

  clear(): void {
    this.samples.length = 0;
    this.acnHistory.length = 0;
    this.lastDeliveredBytes.clear();
    this.cumulativeTransferredBytes.clear();
    this.frameCounter = 0;
  }

  ingest(frame: NetworkPerformanceFrame, enabled = true): NetworkPerformanceSample | null {
    if (!enabled || !finite(frame.simulationTimeS) || !Number.isInteger(frame.frameIndex)) return null;
    this.frameCounter += 1;
    if (this.frameCounter % this.sampleEveryFrames !== 0) return null;

    // Prune deleted node entries so removed node IDs do not retain stale byte accumulators
    const activeIds = new Set(frame.nodes.map(n => n.node_id));
    for (const id of this.lastDeliveredBytes.keys()) {
      if (!activeIds.has(id)) this.lastDeliveredBytes.delete(id);
    }
    for (const id of this.cumulativeTransferredBytes.keys()) {
      if (!activeIds.has(id)) this.cumulativeTransferredBytes.delete(id);
    }

    const nodes = frame.nodes.map(node => {
      const delivered = node.transfer_state && finite(node.transfer_state.delivered_bytes)
        ? Math.max(0, node.transfer_state.delivered_bytes)
        : 0;
      const previous = this.lastDeliveredBytes.get(node.node_id);
      if (previous === undefined) {
        this.cumulativeTransferredBytes.set(node.node_id, (this.cumulativeTransferredBytes.get(node.node_id) ?? 0) + delivered);
      } else if (delivered >= previous) {
        this.cumulativeTransferredBytes.set(
          node.node_id,
          (this.cumulativeTransferredBytes.get(node.node_id) ?? 0) + delivered - previous
        );
      } else {
        // A lower counter marks a new transfer. Its already-delivered prefix is
        // new payload, while the previous transfer was fully accounted for.
        this.cumulativeTransferredBytes.set(
          node.node_id,
          (this.cumulativeTransferredBytes.get(node.node_id) ?? 0) + delivered
        );
      }
      this.lastDeliveredBytes.set(node.node_id, delivered);

      const rateBps = node.transfer_state && finite(node.transfer_state.current_rate_bps)
        ? Math.max(0, node.transfer_state.current_rate_bps)
        : 0;
      const valid = isValidLink(node);
      const rawSinr = finite(node.sinr_db) ? node.sinr_db : node.snr_db;
      return {
        nodeId: node.node_id,
        ...(node.team_id ? { teamId: node.team_id } : {}),
        ...(node.team_name ? { teamName: node.team_name } : {}),
        snrDb: valid ? (node.snr_db as number) : null,
        sinrDb: valid && finite(rawSinr) ? rawSinr : null,
        rateMbps: rateBps / 1e6,
        transferredMb: ((this.cumulativeTransferredBytes.get(node.node_id) ?? 0) * 8) / 1e6,
        linkValid: valid,
      };
    });

    const sample = Object.freeze({
      frameIndex: frame.frameIndex,
      simulationTimeS: frame.simulationTimeS,
      nodes: Object.freeze(nodes),
    });
    this.samples.push(sample);
    if (this.samples.length > this.capacity) this.samples.shift();

    // ACN-1 Aggregate ingestion
    const uplinkRateMbps = nodes.reduce((sum, n) => sum + Math.max(0, n.rateMbps), 0);
    const dlRateMbps = finite(frame.downlinkBroadcastRateMbps)
      ? Math.max(0, frame.downlinkBroadcastRateMbps)
      : finite(frame.downlinkRateMbps)
        ? Math.max(0, frame.downlinkRateMbps)
        : finite((frame as any).downlink_telemetry?.bitrate_mbps)
          ? Math.max(0, (frame as any).downlink_telemetry.bitrate_mbps)
          : 0;
    const totalAcnRateMbps = Number((uplinkRateMbps + dlRateMbps).toFixed(2));
    const cumulativeRelayedMb = Number(
      (Array.from(this.cumulativeTransferredBytes.values()).reduce((sum, b) => sum + (b * 8) / 1e6, 0)).toFixed(2)
    );
    const activeSinrs = nodes
      .filter(n => n.linkValid && finite(n.sinrDb))
      .map(n => n.sinrDb as number);
    const meanAcnSinr = activeSinrs.length > 0
      ? Number((activeSinrs.reduce((a, b) => a + b, 0) / activeSinrs.length).toFixed(1))
      : NaN;
    const connectedCount = nodes.filter(n => n.linkValid).length;
    const altM = frame.acn?.altitudeM ?? frame.acn?.altitude_msl_m ?? (frame as any).acnAltitudeM ?? (frame as any).acn_telemetry?.altitude_msl_m ?? 8500;
    const bankDeg = frame.acn?.bankDeg ?? frame.acn?.bank_deg ?? (frame as any).acnBankDeg ?? (frame as any).acn_telemetry?.bank_deg ?? 0;

    const rawSectors = frame.acn?.sectorCounts ?? frame.acn?.sector_counts ?? (frame as any).sector_node_counts;
    let sectorCounts: [number, number, number, number] = [0, 0, 0, 0];
    if (Array.isArray(rawSectors) && rawSectors.length >= 4) {
      sectorCounts = [rawSectors[0] || 0, rawSectors[1] || 0, rawSectors[2] || 0, rawSectors[3] || 0];
    } else {
      for (const node of frame.nodes) {
        if (isValidLink(node)) {
          const secId = Number((node as any).antenna_sector_id ?? (node as any).sector_id ?? 0);
          const idx = secId >= 0 && secId <= 3 ? secId : 0;
          sectorCounts[idx] = (sectorCounts[idx] || 0) + 1;
        }
      }
    }

    const acnSample: NetworkAcnAggregateSample = Object.freeze({
      simulationTimeS: frame.simulationTimeS,
      rateMbps: totalAcnRateMbps,
      transferredMb: cumulativeRelayedMb,
      sinrDb: Number.isNaN(meanAcnSinr) ? null : meanAcnSinr,
      connectedCount,
      totalNodes: nodes.length,
      altitudeM: finite(altM) ? altM : 8500,
      bankDeg: finite(bankDeg) ? bankDeg : 0,
      sectorCounts: Object.freeze(sectorCounts),
    });
    this.acnHistory.push(acnSample);
    if (this.acnHistory.length > this.capacity) this.acnHistory.shift();

    return sample;
  }

  getSamples(): readonly NetworkPerformanceSample[] {
    return this.samples;
  }

  getAcnSeries(): readonly NetworkAcnAggregateSample[] {
    return this.acnHistory;
  }

  getSeries(selection: string | number): readonly NetworkSeriesPoint[] {
    const selStr = String(selection ?? '').trim().toLowerCase();
    if (selStr === 'acn') {
      return this.acnHistory.map(acn => ({
        simulationTimeS: acn.simulationTimeS,
        rateMbps: acn.rateMbps,
        transferredMb: acn.transferredMb,
        snrDb: acn.sinrDb,
        sinrDb: acn.sinrDb,
        linkValid: acn.connectedCount > 0,
        connectedCount: acn.connectedCount,
        totalNodes: acn.totalNodes,
      }));
    }
    if (selStr === 'all') {
      return this.samples.map(sample => {
        const agg = aggregateNetworkSample(sample);
        return {
          simulationTimeS: agg.simulationTimeS,
          rateMbps: agg.totalRateMbps,
          transferredMb: agg.totalTransferredMb,
          snrDb: agg.averageSnrDb,
          sinrDb: agg.averageSinrDb,
          linkValid: agg.validLinkCount > 0,
          connectedCount: agg.validLinkCount,
          totalNodes: sample.nodes.length,
        };
      });
    }
    const teamKey = parseTeamSelection(selStr);
    if (teamKey) {
      return this.samples.map(sample => {
        const teamAgg = aggregateTeamNetworkSample(sample, teamKey);
        return {
          simulationTimeS: teamAgg.simulationTimeS,
          rateMbps: teamAgg.totalRateMbps,
          transferredMb: teamAgg.totalTransferredMb,
          snrDb: teamAgg.averageSnrDb,
          sinrDb: teamAgg.averageSinrDb,
          linkValid: teamAgg.activeMemberCount > 0,
          connectedCount: teamAgg.activeMemberCount,
          totalNodes: teamAgg.memberCount,
        };
      });
    }
    const nid = Number(selStr);
    return this.samples.map(sample => {
      const node = sample.nodes.find(n => n.nodeId === nid);
      return {
        simulationTimeS: sample.simulationTimeS,
        rateMbps: node ? node.rateMbps : 0,
        transferredMb: node ? node.transferredMb : 0,
        snrDb: node ? node.snrDb : null,
        sinrDb: node ? node.sinrDb : null,
        linkValid: node ? node.linkValid : false,
      };
    });
  }

  getNodeIds(): readonly number[] {
    const ids = new Set<number>();
    for (const sample of this.samples) for (const node of sample.nodes) ids.add(node.nodeId);
    return [...ids].sort((a, b) => a - b);
  }

  getTeamSeries(
    teamIdOrSelection: string,
    samples: readonly NetworkPerformanceSample[] = this.samples
  ): readonly NetworkTeamAggregateSample[] {
    return samples.map(sample => aggregateTeamNetworkSample(sample, teamIdOrSelection));
  }
}
