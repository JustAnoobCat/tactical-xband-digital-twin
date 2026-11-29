import { describe, expect, it } from 'vitest';
import { DataCommVisualizer } from '../ui/dataCommVisualization.ts';
import {
  clampPlaybackSpeed,
  formatSpeedDisplayText,
  formatSpeedInputValue,
  parseLiveTypedPlaybackSpeed,
  parseTypedPlaybackSpeed,
  stepPlaybackSpeed,
} from '../ui/playbackSpeedHelpers.ts';

function makeMockTelemetryFrame(overrides: Record<string, any> = {}) {
  return {
    frame_index: 1,
    sim_time_s: 0.02,
    scheduler_mode: 'tac_tad',
    tdma_frame_config: {
      frameDurationMs: 20.0,
      ctrlDurationMs: 1.0,
      dlMinDurationMs: 3.0,
    },
    downlink_telemetry: {
      ctrl_duration_ms: 1.0,
      dl_duration_ms: 3.0,
      broadcast_active: true,
    },
    active_gantt_allocations: [
      { node_id: 1, duration_ms: 6.0, sinr_db: 18.0 },
      { node_id: 2, duration_ms: 5.0, sinr_db: 14.0 },
    ],
    nodes_telemetry: [
      { node_id: 1, callsign: 'ALPHA-1', status: 'CONNECTED' },
      { node_id: 2, callsign: 'BRAVO-2', status: 'CONNECTED' },
    ],
    ...overrides,
  };
}

describe('Superframe airtime allocation live playback (DataCommVisualizer)', () => {
  it('advances subframe offset across [0.0ms, 20.0ms] and rolls over with pending snapshots', () => {
    const viz = new DataCommVisualizer();
    expect(viz.getCurrentSubframeOffsetMs()).toBe(0);

    viz.ingestLiveTelemetry(makeMockTelemetryFrame({ frame_index: 1, sim_time_s: 0.02 }));
    expect(viz.getActiveSnapshot()?.frameIndex).toBe(1);

    // At 1.0x speed, BASE_VISUAL_CYCLE_MS = 1000ms maps to 20.0ms superframe
    const offsetHalf = viz.tickPlayback(500, 1.0, false);
    expect(offsetHalf).toBeCloseTo(10.0, 2);

    // Queue newer frame mid-cycle without tearing active snapshot
    viz.ingestLiveTelemetry(makeMockTelemetryFrame({ frame_index: 2, sim_time_s: 0.04 }));
    expect(viz.getActiveSnapshot()?.frameIndex).toBe(1);
    expect(viz.getPendingSnapshot()?.frameIndex).toBe(2);

    // Advancing past rollover promotes pending snapshot and wraps offset
    const offsetAfterRollover = viz.tickPlayback(600, 1.0, false);
    expect(viz.getActiveSnapshot()?.frameIndex).toBe(2);
    expect(offsetAfterRollover).toBeCloseTo(2.0, 2);
  });

  it('scales superframe sweep rate with playback speed and freezes cleanly while paused', () => {
    const viz = new DataCommVisualizer();
    viz.ingestLiveTelemetry(makeMockTelemetryFrame({ frame_index: 1, sim_time_s: 0.02 }));

    // 2.0x speed halves cycle duration to 500ms, so 250ms wall = 10.0ms superframe
    const offsetAt2x = viz.tickPlayback(250, 2.0, false);
    expect(offsetAt2x).toBeCloseTo(10.0, 2);

    // Pausing freezes playhead offset
    const offsetWhilePaused = viz.tickPlayback(400, 2.0, true);
    expect(offsetWhilePaused).toBeCloseTo(10.0, 2);
  });

  it('plays a complete 0.0ms -> 20.0ms cycle during stepped playback and resets on backward sim_time_s', () => {
    const viz = new DataCommVisualizer();
    const reqId = viz.requestStep();
    expect(reqId).not.toBeNull();

    viz.ingestLiveTelemetry(
      makeMockTelemetryFrame({
        frame_index: 10,
        sim_time_s: 2.0,
        step_request_id: reqId,
      })
    );
    expect(viz.getSteppedLifecycle()).toBe('playing');

    const mid = viz.tickPlayback(400, 1.0, true); // stepped ignores sim paused flag
    expect(mid).toBeCloseTo(8.0, 2);

    const done = viz.tickPlayback(700, 1.0, true);
    expect(done).toBeCloseTo(20.0, 2);
    expect(viz.getSteppedLifecycle()).toBe('complete');

    // Reset detection when simulation restarts to sim_time_s = 0.0
    viz.ingestLiveTelemetry(makeMockTelemetryFrame({ frame_index: 0, sim_time_s: 0.0 }));
    expect(viz.getActiveSnapshot()?.frameIndex).toBe(0);
    expect(viz.getCurrentSubframeOffsetMs()).toBe(0);
  });
});

describe('Direct-entry playback speed multiplier helpers', () => {
  it('parses committed typed values including decimal and trailing ×/x suffix and clamps to [0.1, 10]', () => {
    expect(parseTypedPlaybackSpeed('2.5')).toBe(2.5);
    expect(parseTypedPlaybackSpeed('0.25')).toBe(0.25);
    expect(parseTypedPlaybackSpeed('4x')).toBe(4);
    expect(parseTypedPlaybackSpeed('3.5×')).toBe(3.5);
    expect(parseTypedPlaybackSpeed('99')).toBe(10);
    expect(parseTypedPlaybackSpeed('0.01')).toBe(0.1);
    expect(parseTypedPlaybackSpeed('')).toBeNull();
    expect(parseTypedPlaybackSpeed('abc')).toBeNull();
  });

  it('handles in-progress live typing without prematurely clobbering partial decimals or leading zero', () => {
    expect(parseLiveTypedPlaybackSpeed('')).toBeNull();
    expect(parseLiveTypedPlaybackSpeed('0')).toBeNull();
    expect(parseLiveTypedPlaybackSpeed('0.')).toBeNull();
    expect(parseLiveTypedPlaybackSpeed('2.')).toBeNull();
    expect(parseLiveTypedPlaybackSpeed('0.25')).toBe(0.25);
    expect(parseLiveTypedPlaybackSpeed('2.5')).toBe(2.5);
    expect(parseLiveTypedPlaybackSpeed('99')).toBeNull();
  });

  it('formats speed values cleanly and steps smoothly on scroll / arrows', () => {
    expect(clampPlaybackSpeed(Number.NaN)).toBe(1);
    expect(formatSpeedInputValue(1)).toBe('1.0');
    expect(formatSpeedInputValue(2.5)).toBe('2.5');
    expect(formatSpeedInputValue(0.25)).toBe('0.25');
    expect(formatSpeedInputValue(10)).toBe('10.0');
    expect(formatSpeedDisplayText(2.5)).toBe('2.5×');

    expect(stepPlaybackSpeed(10.0, -1)).toBe(9.5);
    expect(stepPlaybackSpeed(1.0, 1)).toBe(1.25);
    expect(stepPlaybackSpeed(1.0, -1)).toBe(0.9);
    expect(stepPlaybackSpeed(0.1, -1)).toBe(0.1);
    expect(stepPlaybackSpeed(1.0, 1, true)).toBe(1.05);
  });
});
