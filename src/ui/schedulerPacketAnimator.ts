/**
 * Scheduler-Synchronized Bidirectional Packet Travel Animator
 *
 * Pure extraction + Canvas2D rendering of Uplink (Node -> ACN), Downlink (ACN -> Node),
 * 2-hop relayed (Node -> Relay -> ACN), and Wasted Static TDMA packet pulses driven
 * directly by live TelemetryFrame TDMA scheduler allocations & downlink telemetry.
 */

import type { TelemetryFrame, TelemetryGanttAllocation, NodeTelemetryItem } from '../shared/workerProtocol';

export type PacketDirection = 'ul' | 'dl' | 'wasted';

export interface WorldPoint2D {
  readonly x: number;
  readonly y: number;
}

export interface ScheduledPacketPulse {
  readonly id: string;
  readonly nodeId: number;
  readonly direction: PacketDirection;
  readonly from: WorldPoint2D;
  readonly to: WorldPoint2D;
  /** Optional intermediate relay waypoint for 2-hop MANET/ridge relay */
  readonly via?: WorldPoint2D | null;
  /** Normalized progress along path in [0, 1] */
  readonly progress: number;
  /** Hex color driven by 3GPP 5QI bearer class or downlink control channel */
  readonly color: string;
  /** Compact bearer tag (e.g. 'C2', 'VOX', 'VID', 'DL', 'WASTE') */
  readonly bearerTag: string;
  /** Allocated TDMA slot duration in ms (0 for DL broadcast) */
  readonly slotDurationMs: number;
  /** True when the node is in pre-occlusion flush */
  readonly isFlush: boolean;
  /** True when the packet belongs to the currently selected node */
  readonly isSelectedNode: boolean;
}

export interface PacketExtractionOptions {
  readonly animationTimeS: number;
  readonly selectedNodeId?: number;
  readonly acnPosition?: WorldPoint2D;
}

export interface PacketRenderOptions {
  readonly alpha?: number;
  readonly monoFont?: string;
  readonly showSelectedBadge?: boolean;
}

const BEARER_COLORS = {
  flush: '#a78bfa',    // Violet — Pre-occlusion flush
  c2: '#ff2a54',       // Crimson — 5QI-69 C2 Control
  voice: '#00e5ff',    // Cyan — 5QI-65 PTT Voice
  video: '#34d399',    // Emerald — 5QI-67 ISR Video
  photo: '#f59e0b',    // Amber — 5QI-70 Photo Burst
  downlink: '#38bdf8', // Sky Cyan — ACN Downlink Control/Data
  wasted: '#ef4444',   // Red — Wasted Static TDMA slot on blocked link
} as const;

type ExtendedFrame = TelemetryFrame & {
  readonly active_scheduler_mode?: string;
  readonly static_gantt?: readonly TelemetryGanttAllocation[];
  readonly tac_gantt?: readonly TelemetryGanttAllocation[];
  readonly relay_active?: boolean;
  readonly relay_mast_pos_enu?: readonly number[];
};

type ExtendedAlloc = TelemetryGanttAllocation & {
  readonly nodeId?: number;
  readonly startMs?: number;
  readonly durationMs?: number;
  readonly c2Bytes?: number;
  readonly voiceBytes?: number;
  readonly videoBytes?: number;
  readonly photoBytes?: number;
  readonly isPreOcclusionFlush?: boolean;
};

function wrap01(v: number): number {
  const m = v % 1;
  return m < 0 ? m + 1 : m;
}

function resolveBearerVisual(
  alloc: ExtendedAlloc | undefined,
  node: NodeTelemetryItem,
  isPreOcclusion: boolean,
  isRelayed: boolean
): { color: string; tag: string } {
  if (isPreOcclusion) {
    return { color: BEARER_COLORS.flush, tag: 'FLUSH' };
  }
  const c2 = Number(alloc?.c2_bytes ?? alloc?.c2Bytes ?? node.c2_bytes ?? node.c2_backlog ?? 0);
  const voice = Number(alloc?.voice_bytes ?? alloc?.voiceBytes ?? node.voice_bytes ?? node.voice_backlog ?? 0);
  const video = Number(alloc?.video_bytes ?? alloc?.videoBytes ?? node.video_bytes ?? node.video_backlog ?? 0);
  const photo = Number(alloc?.photo_bytes ?? alloc?.photoBytes ?? node.photo_bytes ?? node.photo_backlog ?? 0);

  if (c2 > 0) return { color: BEARER_COLORS.c2, tag: 'C2' };
  if (voice > 0) return { color: BEARER_COLORS.voice, tag: 'VOX' };
  if (video > 0) return { color: BEARER_COLORS.video, tag: 'VID' };
  if (photo > 0) return { color: BEARER_COLORS.photo, tag: 'IMG' };
  if (isRelayed) return { color: BEARER_COLORS.video, tag: '2-HOP' };
  return { color: BEARER_COLORS.voice, tag: 'UL' };
}

/**
 * Extracts active bidirectional TDMA packet pulses synchronized to the active scheduler frame.
 */
export function extractScheduledLinkPackets(
  frame: TelemetryFrame | null | undefined,
  options: PacketExtractionOptions
): ScheduledPacketPulse[] {
  if (!frame || !Array.isArray(frame.nodes_telemetry) || frame.nodes_telemetry.length === 0) {
    return [];
  }

  const ext = frame as ExtendedFrame;
  const acnPt: WorldPoint2D = options.acnPosition ?? {
    x: Number(frame.acn_telemetry?.pos_x ?? 0),
    y: Number(frame.acn_telemetry?.pos_y ?? 0),
  };
  if (!Number.isFinite(acnPt.x) || !Number.isFinite(acnPt.y)) return [];

  const schedMode = String(ext.active_scheduler_mode || frame.scheduler_mode || 'tac_tad').toLowerCase();
  const isStaticSched = schedMode === 'static' || schedMode === 'static_tdma';

  const activeGantt: readonly ExtendedAlloc[] =
    (isStaticSched
      ? ext.static_gantt || frame.static_gantt_allocations
      : ext.tac_gantt || frame.tac_gantt_allocations) ||
    frame.active_gantt_allocations ||
    ext.tac_gantt ||
    ext.static_gantt ||
    [];

  const allocByNode = new Map<number, ExtendedAlloc>();
  for (let i = 0; i < activeGantt.length; i++) {
    const a = activeGantt[i];
    if (!a || a.is_out_of_frame) continue;
    const nid = Number(a.node_id ?? a.nodeId);
    if (Number.isFinite(nid) && !allocByNode.has(nid)) {
      allocByNode.set(nid, a);
    }
  }

  const frameDurationMs = Math.max(
    1,
    Number(frame.tdma_frame_config?.frameDurationMs ?? 20)
  );
  // Use continuous visual time while running; freeze cleanly at sim_time_s when paused
  const clockS = frame.paused
    ? Number(frame.sim_time_s ?? 0)
    : Number.isFinite(options.animationTimeS)
      ? options.animationTimeS
      : Number(frame.sim_time_s ?? 0);

  const isRelayActive = Boolean(ext.relay_active && Array.isArray(ext.relay_mast_pos_enu));
  const relayVia: WorldPoint2D | null =
    isRelayActive &&
    ext.relay_mast_pos_enu &&
    Number.isFinite(ext.relay_mast_pos_enu[0]) &&
    Number.isFinite(ext.relay_mast_pos_enu[1])
      ? { x: ext.relay_mast_pos_enu[0], y: ext.relay_mast_pos_enu[1] }
      : null;

  const dlTel = frame.downlink_telemetry;
  const downlinkActive = Boolean(
    dlTel?.broadcast_active ||
      dlTel?.is_control_broadcast ||
      Number(dlTel?.dl_duration_ms ?? 0) > 0 ||
      Number(dlTel?.ctrl_duration_ms ?? 0) > 0
  );

  const selectedId = options.selectedNodeId ?? frame.selected_node_id ?? -1;
  const pulses: ScheduledPacketPulse[] = [];

  for (let i = 0; i < frame.nodes_telemetry.length; i++) {
    const node = frame.nodes_telemetry[i];
    const nx = Number(node.x_m ?? node.position?.[0]);
    const ny = Number(node.y_m ?? node.position?.[1]);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;

    const nodePt: WorldPoint2D = { x: nx, y: ny };
    const alloc = allocByNode.get(node.node_id);
    const isScheduled = Boolean(alloc) || Boolean(node.is_transmitting) || Number(node.allocated_slot_ms ?? 0) > 0;
    const isOutage = Boolean(
      node.link_outage ||
        node.state_name === 'OUTAGE' ||
        node.state_name === 'HARD_SHADOW_CUTOFF'
    );
    const isWasting = Boolean(node.is_wasting_airtime) || (isStaticSched && isOutage && Boolean(alloc));
    const isSelectedNode = node.node_id === selectedId;
    const isPreOcclusion = Boolean(
      node.state_name === 'PRE_OCCLUSION_FLUSH' ||
        alloc?.is_pre_occlusion_flush ||
        alloc?.isPreOcclusionFlush
    );
    const isRelayed = Boolean(relayVia && (node as { is_relayed?: boolean }).is_relayed);

    const startMs = Number(alloc?.start_ms ?? alloc?.startMs ?? (i * 1.1) % frameDurationMs);
    const durationMs = Number(
      alloc?.duration_ms ??
        alloc?.durationMs ??
        (typeof alloc?.duration_s === 'number' ? alloc.duration_s * 1000 : node.allocated_slot_ms || 4)
    );
    // Slot phase offset aligns packet cadence to the node's TDMA slot position within the superframe
    const slotOffset = wrap01(startMs / frameDurationMs);

    // 1. Wasted Static TDMA slot on a blocked link: travels partially toward ACN and aborts at obstruction
    if (isWasting) {
      const wastePhase = wrap01(clockS * 1.35 + slotOffset) * 0.58;
      pulses.push({
        id: `waste-${node.node_id}`,
        nodeId: node.node_id,
        direction: 'wasted',
        from: nodePt,
        to: acnPt,
        via: null,
        progress: wastePhase,
        color: BEARER_COLORS.wasted,
        bearerTag: 'WASTE',
        slotDurationMs: durationMs,
        isFlush: false,
        isSelectedNode,
      });
      continue;
    }

    // 2. Active Uplink (Node -> ACN) synchronized to scheduler slot
    if (isScheduled && !isOutage) {
      const { color, tag } = resolveBearerVisual(alloc, node, isPreOcclusion, isRelayed);
      const speedHz = isPreOcclusion ? 1.55 : 1.15;
      const ulPhase = wrap01(clockS * speedHz + slotOffset);

      pulses.push({
        id: `ul-${node.node_id}-0`,
        nodeId: node.node_id,
        direction: 'ul',
        from: nodePt,
        to: acnPt,
        via: isRelayed ? relayVia : null,
        progress: ulPhase,
        color,
        bearerTag: tag,
        slotDurationMs: durationMs,
        isFlush: isPreOcclusion,
        isSelectedNode,
      });

      // Emit a second trailing burst packet when slot allocation is wide (>= 4 ms) or flushing
      if (durationMs >= 4 || isPreOcclusion) {
        pulses.push({
          id: `ul-${node.node_id}-1`,
          nodeId: node.node_id,
          direction: 'ul',
          from: nodePt,
          to: acnPt,
          via: isRelayed ? relayVia : null,
          progress: wrap01(ulPhase + 0.5),
          color,
          bearerTag: tag,
          slotDurationMs: durationMs,
          isFlush: isPreOcclusion,
          isSelectedNode: false,
        });
      }
    }

    // 3. Active Downlink (ACN -> Node) during ACN control/DL burst phase to healthy connected nodes
    if (downlinkActive && !isOutage && (isScheduled || node.communication_eligible !== false)) {
      // Offset DL phase relative to UL so uplink and downlink visibly alternate in sync with TDMA epochs
      const dlPhase = wrap01(clockS * 0.92 + (1 - slotOffset) * 0.5);
      pulses.push({
        id: `dl-${node.node_id}`,
        nodeId: node.node_id,
        direction: 'dl',
        from: acnPt,
        to: nodePt,
        via: isRelayed ? relayVia : null,
        progress: dlPhase,
        color: BEARER_COLORS.downlink,
        bearerTag: dlTel?.is_control_broadcast ? 'DL-CTRL' : 'DL',
        slotDurationMs: Number(dlTel?.dl_duration_ms ?? dlTel?.ctrl_duration_ms ?? 2),
        isFlush: false,
        isSelectedNode,
      });
    }
  }

  return pulses;
}

function interpolatePathPoint(
  start: WorldPoint2D,
  end: WorldPoint2D,
  via: WorldPoint2D | null | undefined,
  t: number
): { x: number; y: number; dx: number; dy: number } {
  const clamped = Math.max(0, Math.min(1, t));
  if (via) {
    if (clamped < 0.5) {
      const st = clamped * 2;
      return {
        x: start.x + (via.x - start.x) * st,
        y: start.y + (via.y - start.y) * st,
        dx: via.x - start.x,
        dy: via.y - start.y,
      };
    }
    const st = (clamped - 0.5) * 2;
    return {
      x: via.x + (end.x - via.x) * st,
      y: via.y + (end.y - via.y) * st,
      dx: end.x - via.x,
      dy: end.y - via.y,
    };
  }
  return {
    x: start.x + (end.x - start.x) * clamped,
    y: start.y + (end.y - start.y) * clamped,
    dx: end.x - start.x,
    dy: end.y - start.y,
  };
}

/**
 * Renders scheduler-synchronized directional packet pulses onto any 2D Canvas
 * (2D Radar or MapLibre kinetic overlay) using an explicit projection callback.
 */
export function renderScheduledPackets2d(
  ctx: CanvasRenderingContext2D,
  packets: readonly ScheduledPacketPulse[],
  projectWorldToScreen: (xM: number, yM: number) => { x: number; y: number } | null,
  opts?: PacketRenderOptions
): void {
  if (!packets.length) return;
  const baseAlpha = Math.max(0, Math.min(1, opts?.alpha ?? 0.94));
  if (baseAlpha <= 0.02) return;
  const monoFont = opts?.monoFont ?? 'ui-monospace, SFMono-Regular, Menlo, monospace';
  const showSelectedBadge = opts?.showSelectedBadge ?? true;

  ctx.save();
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    const sFrom = projectWorldToScreen(pkt.from.x, pkt.from.y);
    const sTo = projectWorldToScreen(pkt.to.x, pkt.to.y);
    if (!sFrom || !sTo) continue;
    const sVia = pkt.via ? projectWorldToScreen(pkt.via.x, pkt.via.y) : null;

    const head = interpolatePathPoint(sFrom, sTo, sVia, pkt.progress);
    const segLen = Math.hypot(head.dx, head.dy);
    if (!Number.isFinite(segLen) || segLen < 12) continue;

    const ux = head.dx / segLen;
    const uy = head.dy / segLen;
    const px = -uy;
    const py = ux;

    // 1. Comet motion trail behind the packet head
    const tailLenPx = Math.min(segLen * 0.24, pkt.direction === 'dl' ? 16 : 22);
    const tailStartX = head.x - ux * tailLenPx;
    const tailStartY = head.y - uy * tailLenPx;

    ctx.globalAlpha = baseAlpha * (pkt.direction === 'dl' ? 0.55 : 0.72);
    ctx.strokeStyle = pkt.color;
    ctx.lineWidth = pkt.direction === 'dl' ? 1.8 : 2.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(tailStartX, tailStartY);
    ctx.lineTo(head.x, head.y);
    ctx.stroke();

    // 2. Packet body: aborted X burst for wasted Static TX, directional chevron for UL/DL
    if (pkt.direction === 'wasted') {
      const fade = Math.max(0.25, 1 - pkt.progress / 0.62);
      ctx.globalAlpha = baseAlpha * fade;
      ctx.strokeStyle = pkt.color;
      ctx.lineWidth = 2;
      const r = 4.2;
      ctx.beginPath();
      ctx.moveTo(head.x - r, head.y - r);
      ctx.lineTo(head.x + r, head.y + r);
      ctx.moveTo(head.x + r, head.y - r);
      ctx.lineTo(head.x - r, head.y + r);
      ctx.stroke();
    } else {
      const isDl = pkt.direction === 'dl';
      const tipLen = isDl ? 5.0 : 6.0;
      const wingBack = isDl ? 3.8 : 4.6;
      const wingHalf = isDl ? 3.2 : 3.9;

      // Subtle outer halo
      ctx.globalAlpha = baseAlpha * 0.32;
      ctx.fillStyle = pkt.color;
      ctx.beginPath();
      ctx.arc(head.x, head.y, isDl ? 5.2 : 6.2, 0, Math.PI * 2);
      ctx.fill();

      // Directional chevron pointing strictly toward receiver (ACN for UL, Node for DL)
      ctx.globalAlpha = baseAlpha;
      ctx.fillStyle = pkt.color;
      ctx.beginPath();
      ctx.moveTo(head.x + ux * tipLen, head.y + uy * tipLen);
      ctx.lineTo(head.x - ux * wingBack + px * wingHalf, head.y - uy * wingBack + py * wingHalf);
      ctx.lineTo(head.x - ux * (wingBack * 0.4), head.y - uy * (wingBack * 0.4));
      ctx.lineTo(head.x - ux * wingBack - px * wingHalf, head.y - uy * wingBack - py * wingHalf);
      ctx.closePath();
      ctx.fill();

      // Crisp bright core dot
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(head.x, head.y, isDl ? 1.5 : 1.9, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. Compact live tag on the selected node's primary UL packet
    if (showSelectedBadge && pkt.isSelectedNode && pkt.direction === 'ul') {
      const label = pkt.isFlush
        ? 'FLUSH'
        : `${pkt.bearerTag} ${Math.max(1, Math.round(pkt.slotDurationMs))}ms`;
      ctx.globalAlpha = baseAlpha * 0.94;
      ctx.font = `700 8.5px ${monoFont}`;
      const tw = ctx.measureText(label).width || label.length * 5.2;
      const bx = head.x + 8;
      const by = head.y - 12;
      ctx.fillStyle = 'rgba(9, 13, 20, 0.88)';
      ctx.fillRect(bx - 3, by - 6, tw + 6, 12);
      ctx.strokeStyle = pkt.color;
      ctx.lineWidth = 0.9;
      ctx.strokeRect(bx - 3, by - 6, tw + 6, 12);
      ctx.fillStyle = pkt.color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx, by);
    }
  }
  ctx.restore();
}
