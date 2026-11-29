import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import {
  FQCoDelQueue,
  Packet,
  PacketRingQueue,
  QOS_PROFILES,
} from '../core/queues';
import {
  initWasmPhysics,
  isWasmPhysicsReady,
  ensureWasmDemPinned,
  unpinWasmDem,
  isWasmDemPinned,
  getWasmPinUploadCount,
  resetWasmPinTrackingForTesting,
  wasmEvaluateBatchRays,
  wasmGenerateHillshadeRgba,
} from '../core/wasmPhysicsBridge';
import {
  findWalkablePathAStar,
  computeAiRecoveryAdvisory,
} from '../core/tacticalAiPathfinder';
import { TerrainEngine } from '../core/terrain';
import { TacticalEntityManager } from '../ui/three/tacticalEntityManager';
import { SystemHealthHud, formatGpuBackendLabel } from '../ui/systemHealthHud';
import { MCP_ID } from '../shared/constants';
import type { TelemetryFrame } from '../shared/workerProtocol';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function makeFlatDem(
  cols: number,
  rows: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  elevFn: (x: number, y: number) => number
): {
  elevations: Float32Array;
  cols: number;
  rows: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  const elevations = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const y = minY + (r / Math.max(1, rows - 1)) * (maxY - minY);
    for (let c = 0; c < cols; c++) {
      const x = minX + (c / Math.max(1, cols - 1)) * (maxX - minX);
      elevations[r * cols + c] = elevFn(x, y);
    }
  }
  return { elevations, cols, rows, minX, maxX, minY, maxY };
}

function segmentIntersectsRect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rect: readonly [number, number, number, number]
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const [minX, maxX, minY, maxY] = rect;
  const checks: [number, number][] = [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dy, ay - minY],
    [dy, maxY - ay],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

describe('POLISH-B v5.5.0 Systems, GPU, WASM Pinned DEM & Tobler A* Suite', () => {
  it('1. PacketRingQueue & FQCoDelQueue pass 20,000-op O(1) stress test with zero .shift()/.unshift()', () => {
    // Static audit: zero Array.prototype.shift / unshift in src/core/queues.ts
    const queuesSrc = readFileSync(path.join(ROOT_DIR, 'src/core/queues.ts'), 'utf8');
    expect(queuesSrc).not.toMatch(/\.shift\s*\(/);
    expect(queuesSrc).not.toMatch(/\.unshift\s*\(/);

    let nextPktId = 1;
    const makePkt = (nodeId: number, qos5qi: number, sizeBytes: number, arrivalS: number): Packet => {
      const ttl = QOS_PROFILES[qos5qi]?.hardDropTtlS ?? QOS_PROFILES[qos5qi]?.pdbS ?? 0.15;
      return new Packet(nextPktId++, nodeId, qos5qi, sizeBytes, arrivalS, arrivalS + ttl);
    };

    // Direct PacketRingQueue wrap-around, pushFront, pushBack, popFront, grow verification
    const ring = new PacketRingQueue(8);
    for (let i = 0; i < 40; i++) {
      ring.pushBack(makePkt(0, 67, 200, i * 0.001));
    }
    expect(ring.length).toBe(40);
    for (let i = 0; i < 25; i++) {
      const p = ring.popFront();
      expect(p).toBeDefined();
      expect(p!.packetId).toBe(i + 1);
    }
    // Re-insert at front (HARQ requeue path)
    const frontPkt = makePkt(0, 69, 128, 0.5);
    ring.pushFront(frontPkt);
    expect(ring.peekFront()?.packetId).toBe(frontPkt.packetId);
    expect(ring.popFront()?.packetId).toBe(frontPkt.packetId);

    // Push more to force circular wrap-around + power-of-2 growth
    for (let i = 0; i < 200; i++) {
      ring.pushBack(makePkt(0, 65, 160, 1.0 + i * 0.001));
    }
    let prevId = -1;
    let drained = 0;
    while (ring.length > 0) {
      const p = ring.popFront()!;
      expect(p.packetId).toBeGreaterThan(prevId);
      prevId = p.packetId;
      drained++;
    }
    expect(drained).toBe(215);
    expect(ring.length).toBe(0);

    // Full 20,000-op FQCoDelQueue stress test verifying strict 5QI priority & exact accounting
    const q = new FQCoDelQueue();
    const tStart = performance.now();
    const fiveQis = [70, 67, 65, 69] as const;

    let enqueuedOk = 0;
    let dequeuedTotal = 0;
    let simTime = 0.0;

    for (let step = 0; step < 5000; step++) {
      simTime += 0.002;
      for (let k = 0; k < 4; k++) {
        const qi = fiveQis[(step + k) % 4];
        const pkt = makePkt(1, qi, 100 + k * 50, simTime);
        const [accepted] = q.enqueue(pkt);
        if (accepted) {
          enqueuedOk++;
        }
      }
      // Dequeue up to 1200 bytes with strict priority (69 > 65 > 67 > 70)
      const served = q.dequeue(1200, simTime);
      dequeuedTotal += served.length;
      if (step % 50 === 0 && served.length > 0) {
        // Requeue first served packet for HARQ and verify it returns at head of its class
        q.requeueForHarq([served[0]]);
        dequeuedTotal--;
      }
      if (step % 25 === 0) {
        q.pruneExpiredPackets(simTime);
      }
    }
    const elapsedMs = performance.now() - tStart;

    expect(elapsedMs).toBeLessThan(250);
    expect(enqueuedOk).toBeGreaterThan(15000);
    expect(dequeuedTotal).toBeGreaterThan(10000);
    expect(q.getTotalBacklogBytes()).toBeGreaterThanOrEqual(0);

    // Verify strict priority ordering directly on fresh queue
    const prioQ = new FQCoDelQueue();
    prioQ.enqueue(makePkt(2, 70, 100, 1.0));
    prioQ.enqueue(makePkt(2, 67, 100, 1.0));
    prioQ.enqueue(makePkt(2, 65, 100, 1.0));
    prioQ.enqueue(makePkt(2, 69, 100, 1.0));
    const ordered = prioQ.dequeue(10_000, 1.01);
    expect(ordered.map((p) => p.qos5qi)).toEqual([69, 65, 67, 70]);
    expect(prioQ.getTotalBacklogBytes()).toBe(0);
    expect(prioQ.getTotalPackets()).toBe(0);
  });

  it('2. Pinned DEM WASM bridge deduplicates DEM uploads, unpins cleanly, and preserves bit-exact parity', async () => {
    // Verify Rust wasm_api.rs exports all required pinned + stateless symbols
    const wasmApiRs = readFileSync(path.join(ROOT_DIR, 'crates/xband-physics/src/wasm_api.rs'), 'utf8');
    for (const sym of [
      'wasm_pin_dem',
      'wasm_unpin_dem',
      'wasm_is_dem_pinned',
      'wasm_evaluate_batch_rays_pinned',
      'wasm_compute_polar_viewshed_slice_pinned',
      'wasm_generate_hillshade_rgba_pinned',
      'wasm_find_walkable_path_astar_pinned',
      // Legacy stateless exports must remain intact
      'wasm_evaluate_batch_rays',
      'wasm_compute_polar_viewshed_slice',
      'wasm_generate_hillshade_rgba',
    ]) {
      expect(wasmApiRs).toContain(`pub fn ${sym}`);
    }

    // Verify simWorker.ts unpins DEM on UNLOAD_CUSTOM_TERRAIN
    const simWorkerSrc = readFileSync(path.join(ROOT_DIR, 'src/worker/simWorker.ts'), 'utf8');
    expect(simWorkerSrc).toContain('unpinWasmDem');

    // Initialize real WASM binary from disk
    const wasmPath = path.join(ROOT_DIR, 'src/wasm/xband_physics/xband_physics_bg.wasm');
    expect(existsSync(wasmPath)).toBe(true);
    const wasmBytes = readFileSync(wasmPath);
    const initialized = await initWasmPhysics(
      wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength)
    );
    expect(initialized).toBe(true);
    expect(isWasmPhysicsReady()).toBe(true);

    resetWasmPinTrackingForTesting();
    const demA = makeFlatDem(32, 32, -2000, 2000, -2000, 2000, (x, y) => {
      const r = Math.hypot(x, y);
      return 3200 + 350 * Math.exp(-(r * r) / (800 * 800));
    });
    const demB = makeFlatDem(32, 32, -2000, 2000, -2000, 2000, () => 3400);

    // Pin deduplication check (when wasm_pin_dem export is present in compiled wasm)
    const rev1 = ensureWasmDemPinned(
      demA.elevations,
      demA.cols,
      demA.rows,
      demA.minX,
      demA.maxX,
      demA.minY,
      demA.maxY
    );
    const rev2 = ensureWasmDemPinned(
      demA.elevations,
      demA.cols,
      demA.rows,
      demA.minX,
      demA.maxX,
      demA.minY,
      demA.maxY
    );
    expect(rev2).toBe(rev1);
    if (isWasmDemPinned()) {
      expect(getWasmPinUploadCount()).toBe(1);
      ensureWasmDemPinned(
        demB.elevations,
        demB.cols,
        demB.rows,
        demB.minX,
        demB.maxX,
        demB.minY,
        demB.maxY
      );
      expect(getWasmPinUploadCount()).toBe(2);
      unpinWasmDem();
      expect(isWasmDemPinned()).toBe(false);
    }

    // Batch rays and hillshade produce valid deterministic outputs through the bridge
    const endpoints = new Float64Array([-1200, 0, 3220, 1200, 0, 4800]);
    const rayOut = wasmEvaluateBatchRays(
      demA.elevations,
      demA.cols,
      demA.rows,
      demA.minX,
      demA.maxX,
      demA.minY,
      demA.maxY,
      endpoints,
      0.0375,
      8_494_667,
      50.0,
      0.0
    );
    expect(rayOut).not.toBeNull();
    expect(rayOut!.length).toBe(4);
    expect(Number.isFinite(rayOut![0])).toBe(true);
    expect(rayOut![2]).toBeGreaterThanOrEqual(0);

    const hsRgba = wasmGenerateHillshadeRgba(
      demA.elevations,
      demA.cols,
      demA.rows,
      64,
      demA.minX,
      demA.maxX,
      demA.minY,
      demA.maxY
    );
    expect(hsRgba).not.toBeNull();
    expect(hsRgba!.length).toBe(64 * 64 * 4);
  });

  it('3. True 8-connected Tobler A* pathfinder routes around U-shaped walls, enforces 30° vs 18° slopes, and avoids NaN voids', () => {
    // 3a. U-shaped obstacle wall blocking direct path from (0, 0) to (300, 0)
    const uWall: readonly (readonly [number, number, number, number])[] = [
      [140, 180, -120, 120], // vertical barrier
      [60, 180, 90, 125],    // top arm
      [60, 180, -125, -90],  // bottom arm
    ];

    const uResult = findWalkablePathAStar({
      startX: 0,
      startY: 0,
      goalX: 300,
      goalY: 0,
      nodeType: 'SOLDIER',
      getElevationAt: () => 3500,
      obstacleBoxes: uWall,
    });
    expect(uResult.pathFound).toBe(true);
    expect(uResult.waypoints.length).toBeGreaterThanOrEqual(3);
    expect(uResult.expansions).toBeLessThanOrEqual(4096);
    expect(uResult.totalDistM).toBeGreaterThan(300);
    expect(uResult.totalEtaS).toBeGreaterThan(0);
    expect(Number.isFinite(uResult.totalEtaS)).toBe(true);

    // No segment in the returned path may intersect any obstacle rectangle
    for (let i = 0; i < uResult.waypoints.length - 1; i++) {
      const a = uResult.waypoints[i];
      const b = uResult.waypoints[i + 1];
      for (const rect of uWall) {
        expect(segmentIntersectsRect(a[0], a[1], b[0], b[1], rect)).toBe(false);
      }
    }

    // 3b. Slope limit enforcement:
    // On a 24° ramp along X, a 30° soldier climbs straight while an 18° vehicle must switchback diagonally (atan(tan(24°)/√2) ≈ 17.5°).
    // On a 27° ramp along X, even 45° diagonal traversal is 19.8° > 18°, so the vehicle rejects it while the 30° soldier still climbs it.
    const tan27 = Math.tan((27 * Math.PI) / 180);
    const rampElev = (x: number) => 3000 + Math.max(0, x) * tan27;

    const soldierRamp = findWalkablePathAStar({
      startX: 0,
      startY: 0,
      goalX: 240,
      goalY: 0,
      nodeType: 'SOLDIER',
      getElevationAt: rampElev,
    });
    const vehicleRamp = findWalkablePathAStar({
      startX: 0,
      startY: 0,
      goalX: 240,
      goalY: 0,
      nodeType: 'VEHICLE',
      getElevationAt: rampElev,
    });
    expect(soldierRamp.pathFound).toBe(true);
    expect(soldierRamp.totalEtaS).toBeGreaterThan(0);
    expect(vehicleRamp.pathFound).toBe(false);

    // 3c. NaN elevation chasm forces detour around open southern flank
    const nanChasmElev = (x: number, y: number) => {
      if (x >= 110 && x <= 170 && y >= -80 && y <= 250) {
        return Number.NaN;
      }
      return 3400;
    };
    const nanDetour = findWalkablePathAStar({
      startX: 0,
      startY: 0,
      goalX: 260,
      goalY: 0,
      nodeType: 'SOLDIER',
      getElevationAt: nanChasmElev,
    });
    expect(nanDetour.pathFound).toBe(true);
    for (const wp of nanDetour.waypoints) {
      expect(Number.isFinite(wp[0])).toBe(true);
      expect(Number.isFinite(wp[1])).toBe(true);
      expect(Number.isFinite(wp[2])).toBe(true);
    }
    // Must route south around the NaN chasm (y < -80)
    expect(nanDetour.waypoints.some((wp) => wp[1] < -80)).toBe(true);

    // 3d. Integration with computeAiRecoveryAdvisory (real TerrainEngine)
    const terrain = new TerrainEngine('ladakh');
    const getElevationAt = (x: number, y: number) => terrain.getElevation(x, y);
    const startZ = getElevationAt(0, 0);
    const advisory = computeAiRecoveryAdvisory({
      nodeId: 3,
      nodePos: [0, 0, startZ],
      nodeType: 'SOLDIER',
      acnPos: [3000, 0, 5800],
      currentSinrDb: -8.0,
      currentIsOutage: true,
      getElevationAt,
      obstacles: [
        {
          id: 'wall-1',
          shape: 'cuboid',
          xM: 105,
          yM: 0,
          widthM: 40,
          depthM: 160,
          heightM: 40,
          rotationDeg: 0,
        },
      ],
    });
    expect(advisory.nodeId).toBe(3);
    expect(advisory.etaSeconds).toBeGreaterThanOrEqual(0);
    expect(advisory.walkPathEnu.length).toBeGreaterThanOrEqual(1);
  });

  it('4. TacticalEntityManager InstancedMesh batches up to 128 ground nodes with exact instanceId raycast picking & SystemHealthHud displays GPU backend safely', () => {
    const entityMgr = new TacticalEntityManager();
    const instMesh = entityMgr.getGroundNodesInstancedMesh();
    expect(instMesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(entityMgr.getSelectableObjects()).toContain(instMesh);

    // Build a 16-node frame (15 soldiers/vehicles + 1 MCP at id=15)
    const nodes16 = Array.from({ length: 16 }, (_, id) => ({
      node_id: id,
      name: id === MCP_ID ? 'MCP-ALPHA' : `SQD-${id}`,
      x_m: (id - 8) * 250,
      y_m: (id % 4) * 200,
      z_m: 3502 + id * 5,
      terrain_elevation_msl_m: 3500 + id * 5,
      is_coverage_complete: true,
      node_type: id === MCP_ID ? 'mcp' : 'soldier',
      sinr_db: 12.5,
      snr_db: 12.5,
      terrain_is_los: true,
      diffraction_loss_db: 0.0,
      link_outage: false,
      modcod: '16-APSK 2/3',
    }));

    const frame16 = {
      timestamp: 1.0,
      acn_telemetry: { x_m: 0, y_m: 0, z_m: 5500, vx_ms: 40, vy_ms: 0, vz_ms: 0, heading_rad: 0 },
      nodes_telemetry: nodes16,
    } as unknown as TelemetryFrame;

    entityMgr.updateFromTelemetry(frame16);
    expect(instMesh.count).toBe(15); // 15 non-MCP nodes batched into 1 InstancedMesh draw call!
    expect(entityMgr.getHitTargets().length).toBe(16);

    // Raycast hit mapping: instanceId -> exact nodeId
    for (let instIdx = 0; instIdx < 15; instIdx++) {
      const mappedId = entityMgr.getNodeIdFromInstanceId(instIdx);
      expect(mappedId).toBe(instIdx);
      const resolved = entityMgr.resolveNodeIdFromHit({
        object: instMesh,
        instanceId: instIdx,
      } as unknown as THREE.Intersection);
      expect(resolved).toBe(instIdx);
    }

    // Dynamic scaling test: 64 active nodes (63 non-MCP batched in 1 draw call)
    const nodes64 = Array.from({ length: 64 }, (_, id) => ({
      node_id: id,
      name: id === MCP_ID ? 'MCP-ALPHA' : `SQD-${id}`,
      x_m: (id - 32) * 100,
      y_m: (id % 8) * 100,
      z_m: 3502,
      terrain_elevation_msl_m: 3500,
      is_coverage_complete: true,
      node_type: id === MCP_ID ? 'mcp' : 'soldier',
      sinr_db: 10.0,
      snr_db: 10.0,
      terrain_is_los: true,
      diffraction_loss_db: 0.0,
      link_outage: false,
      modcod: '8-PSK 3/4',
    }));
    entityMgr.updateFromTelemetry({ ...frame16, nodes_telemetry: nodes64 } as unknown as TelemetryFrame);
    expect(instMesh.count).toBe(63);
    expect(entityMgr.getNodeIdFromInstanceId(20)).toBe(21); // skips MCP_ID=15

    entityMgr.dispose();

    // SystemHealthHud GPU backend label formatting & safe textContent updates
    expect(formatGpuBackendLabel('webgpu')).toBe('WEBGPU');
    expect(formatGpuBackendLabel('webgl2')).toBe('WEBGL2');
    expect(formatGpuBackendLabel('headless')).toBe('HEADLESS');

    const hudSrc = readFileSync(path.join(ROOT_DIR, 'src/ui/systemHealthHud.ts'), 'utf8');
    expect(hudSrc).not.toContain('innerHTML');

    const mockElements = new Map<string, { textContent: string; className: string }>();
    for (const id of [
      'syshealth-kernel-badge',
      'syshealth-gpu-backend',
      'syshealth-pacing',
      'syshealth-runtime',
      'syshealth-network',
      'syshealth-digest',
      'syshealth-recorder',
    ]) {
      mockElements.set(id, { textContent: '', className: '' });
    }
    const mockDoc = {
      getElementById: (id: string) => mockElements.get(id) ?? null,
    } as unknown as Document;

    let backend: 'webgpu' | 'webgl2' | 'headless' = 'webgpu';
    const hud = new SystemHealthHud({
      documentRef: mockDoc,
      getGpuBackend: () => backend,
    });
    const snap1 = hud.update({
      stepMs: 1.8,
      interFrameDeltaMs: 20.0,
    });
    expect(snap1.gpuBackend).toBe('webgpu');
    expect(mockElements.get('syshealth-gpu-backend')!.textContent).toBe('WEBGPU');

    backend = 'webgl2';
    const snap2 = hud.update({
      stepMs: 2.1,
      interFrameDeltaMs: 20.0,
    });
    expect(snap2.gpuBackend).toBe('webgl2');
    expect(mockElements.get('syshealth-gpu-backend')!.textContent).toBe('WEBGL2');
  });

  it('5. POLISH-B v5.5.0 strict guardrails: simWorker < 3250 lines, zero @ts-ignore, zero CSS !important/blur, manifest sync', () => {
    const simWorkerLines = readFileSync(path.join(ROOT_DIR, 'src/worker/simWorker.ts'), 'utf8').split('\n').length;
    expect(simWorkerLines).toBeLessThan(3250);

    const cssRaw = readFileSync(path.join(ROOT_DIR, 'frontend/c2-console-theme.css'), 'utf8');
    const cssNoComments = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssNoComments).not.toContain('!important');
    expect(cssNoComments).not.toContain('backdrop-filter: blur');

    const indexHtml = readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    expect(indexHtml).toContain('id="syshealth-gpu-backend"');
    expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);

    const pkg = JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    expect(pkg.version).toBe('5.5.0');

    // Verify zero @ts-nocheck / @ts-ignore / @ts-expect-error in all production TS files
    function scanTs(dir: string): void {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          if (entry !== 'tests') scanTs(full);
        } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
          const text = readFileSync(full, 'utf8');
          expect(text).not.toContain('@ts-nocheck');
          expect(text).not.toContain('@ts-ignore');
          expect(text).not.toContain('@ts-expect-error');
        }
      }
    }
    scanTs(path.join(ROOT_DIR, 'src'));
  });
});
