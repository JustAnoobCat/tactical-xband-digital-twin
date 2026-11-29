import { describe, it, expect } from 'vitest';
import {
  extractScheduledLinkPackets,
  renderScheduledPackets2d,
} from '../ui/schedulerPacketAnimator';
import { computeRfOverlayGeometry, renderRadarRfOverlay } from '../ui/workbench/mapRfOverlay';
import type { TelemetryFrame } from '../shared/workerProtocol';
import type { LinkProfile } from '../core/linkProfile';

function makeMockCanvasCtx() {
  const calls: string[] = [];
  const ctx = {
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    beginPath: () => calls.push('beginPath'),
    closePath: () => calls.push('closePath'),
    moveTo: () => calls.push('moveTo'),
    lineTo: () => calls.push('lineTo'),
    arc: () => calls.push('arc'),
    fill: () => calls.push('fill'),
    stroke: () => calls.push('stroke'),
    fillRect: () => calls.push('fillRect'),
    strokeRect: () => calls.push('strokeRect'),
    fillText: (text: string) => calls.push(`fillText:${text}`),
    setLineDash: () => calls.push('setLineDash'),
    translate: () => calls.push('translate'),
    rotate: () => calls.push('rotate'),
    measureText: (t: string) => ({ width: t.length * 6 }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: '',
    shadowBlur: 0,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('Scheduler-Synchronized Bidirectional Packet Travel Animator', () => {
  const baseFrame = {
    sim_time_s: 12.5,
    paused: false,
    scheduler_mode: 'tac_tad',
    acn_telemetry: { pos_x: 0, pos_y: 0, altitude_msl_m: 6500 },
    tdma_frame_config: { frameDurationMs: 20 },
    downlink_telemetry: {
      broadcast_active: true,
      dl_duration_ms: 2.0,
      is_control_broadcast: true,
    },
    tac_gantt_allocations: [
      {
        node_id: 1,
        start_ms: 2,
        duration_ms: 6,
        c2_bytes: 512,
        modcod_name: '16APSK 3/4',
      },
      {
        node_id: 2,
        start_ms: 8,
        duration_ms: 3,
        video_bytes: 2048,
        modcod_name: 'QPSK 1/2',
      },
    ],
    nodes_telemetry: [
      {
        node_id: 1,
        name: 'S1',
        x_m: -5000,
        y_m: 4000,
        pos_x: -5000,
        pos_y: 4000,
        link_outage: false,
        state_name: 'LOS_CLEAR',
        is_transmitting: true,
      },
      {
        node_id: 2,
        name: 'S2',
        x_m: 6000,
        y_m: -3000,
        pos_x: 6000,
        pos_y: -3000,
        link_outage: false,
        state_name: 'LOS_CLEAR',
        is_transmitting: true,
        is_relayed: true,
      },
      {
        node_id: 3,
        name: 'S3',
        x_m: 9000,
        y_m: 8000,
        pos_x: 9000,
        pos_y: 8000,
        link_outage: true,
        state_name: 'HARD_SHADOW_CUTOFF',
        is_transmitting: false,
      },
    ],
  } as unknown as TelemetryFrame;

  it('emits bidirectional UL (Node->ACN) and DL (ACN->Node) pulses with 5QI bearer colors', () => {
    const packets = extractScheduledLinkPackets(baseFrame, {
      animationTimeS: 1.25,
      selectedNodeId: 1,
    });

    const ulNode1 = packets.filter((p) => p.nodeId === 1 && p.direction === 'ul');
    const ulNode2 = packets.filter((p) => p.nodeId === 2 && p.direction === 'ul');
    const dlPackets = packets.filter((p) => p.direction === 'dl');
    const node3Packets = packets.filter((p) => p.nodeId === 3);

    // Node 1 has duration_ms=6 (>=4) -> 2 UL pulses with C2 crimson color
    expect(ulNode1.length).toBe(2);
    expect(ulNode1[0].color).toBe('#ff2a54');
    expect(ulNode1[0].bearerTag).toBe('C2');
    expect(ulNode1[0].from).toEqual({ x: -5000, y: 4000 });
    expect(ulNode1[0].to).toEqual({ x: 0, y: 0 });

    // Node 2 has duration_ms=3 (<4) -> 1 UL pulse with Video emerald color
    expect(ulNode2.length).toBe(1);
    expect(ulNode2[0].color).toBe('#34d399');
    expect(ulNode2[0].bearerTag).toBe('VID');

    // Downlink broadcast emits ACN -> Node pulses for eligible non-outage nodes (1 and 2, NOT outage node 3)
    expect(dlPackets.length).toBe(2);
    expect(dlPackets.every((p) => p.from.x === 0 && p.from.y === 0 && p.color === '#38bdf8')).toBe(true);
    expect(node3Packets.length).toBe(0);
  });

  it('advances packet progress with animationTimeS and freezes deterministically when paused', () => {
    const p1 = extractScheduledLinkPackets(baseFrame, { animationTimeS: 1.0, selectedNodeId: 1 });
    const p2 = extractScheduledLinkPackets(baseFrame, { animationTimeS: 1.4, selectedNodeId: 1 });
    expect(p1[0].progress).not.toBeCloseTo(p2[0].progress, 3);

    const pausedFrame = { ...baseFrame, paused: true } as unknown as TelemetryFrame;
    const f1 = extractScheduledLinkPackets(pausedFrame, { animationTimeS: 1.0, selectedNodeId: 1 });
    const f2 = extractScheduledLinkPackets(pausedFrame, { animationTimeS: 9.75, selectedNodeId: 1 });
    expect(f1[0].progress).toBeCloseTo(f2[0].progress, 6);
  });

  it('emits wasted TX pulses for blocked links scheduled in Static TDMA mode', () => {
    const staticFrame = {
      ...baseFrame,
      scheduler_mode: 'static',
      static_gantt_allocations: [
        { node_id: 3, start_ms: 12, duration_ms: 4 },
      ],
    } as unknown as TelemetryFrame;

    const packets = extractScheduledLinkPackets(staticFrame, { animationTimeS: 2.1, selectedNodeId: 3 });
    const wasted = packets.filter((p) => p.direction === 'wasted' && p.nodeId === 3);
    expect(wasted.length).toBe(1);
    expect(wasted[0].bearerTag).toBe('WASTE');
    expect(wasted[0].color).toBe('#ef4444');
  });

  it('renders scheduled UL, DL, and wasted pulses onto a 2D canvas without throwing', () => {
    const packets = extractScheduledLinkPackets(baseFrame, { animationTimeS: 1.5, selectedNodeId: 1 });
    const { ctx, calls } = makeMockCanvasCtx();
    renderScheduledPackets2d(
      ctx,
      packets,
      (xM, yM) => ({ x: 400 + xM * 0.01, y: 300 - yM * 0.01 }),
      { alpha: 0.9, monoFont: 'monospace', showSelectedBadge: true }
    );
    expect(calls.includes('stroke')).toBe(true);
    expect(calls.includes('fill')).toBe(true);
    expect(calls.some((c) => c.startsWith('fillText:'))).toBe(true);
  });
});

describe('2D Radar LOS & Fresnel RF Overlay Rendering', () => {
  it('computes and renders 0.6 F1 Fresnel corridor, LOS ray, and crest marker', () => {
    const profile: LinkProfile = {
      valid: true,
      isCoverageComplete: true,
      frameIndex: 42,
      selectedGroundNodeId: 1,
      groundNodePositionMslM: [-4000, 3000, 3200],
      acnPositionMslM: [0, 0, 6500],
      horizontalGroundDistanceM: 5000,
      slantRangeM: 5990,
      fresnelFraction: 0.6,
      terrainMinimumClearanceM: 84,
      terrainCriticalFresnelRadiusM: 18,
      diffractionLossDb: 0,
      terrainIsLos: true,
      obstacleBlocked: false,
      obstacleIntervals: [],
      samples: [
        { horizontalGroundDistanceM: 0, fresnelRadiusM: 0, effectiveTerrainClearanceM: 200 } as any,
        { horizontalGroundDistanceM: 2500, fresnelRadiusM: 18.5, effectiveTerrainClearanceM: 84 } as any,
        { horizontalGroundDistanceM: 5000, fresnelRadiusM: 0, effectiveTerrainClearanceM: 200 } as any,
      ],
    } as unknown as LinkProfile;

    const geom = computeRfOverlayGeometry(profile, { expectedNodeId: 1 });
    expect(geom).not.toBeNull();
    expect(geom!.status).toBe('clear');
    expect(geom!.polygonWorld.length).toBeGreaterThanOrEqual(6);

    const { ctx, calls } = makeMockCanvasCtx();
    renderRadarRfOverlay(ctx, geom!, {
      showLos: true,
      showFresnel: true,
      showObstructions: true,
      fresnelOpacity: 0.5,
      monoFont: 'monospace',
      projectWorldToScreen: (xM, yM) => ({ x: 400 + xM * 0.02, y: 300 - yM * 0.02 }),
      viewportW: 800,
      viewportH: 600,
    });

    expect(calls.some((c) => c.includes('LOS CLEAR'))).toBe(true);
    expect(calls.some((c) => c.includes('EXAGGERATED LATERAL SCALE'))).toBe(true);
  });
});
