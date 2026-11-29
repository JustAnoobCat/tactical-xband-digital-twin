# Tactical X-Band Air-to-Ground Network Digital Twin (`v5.5.0`)

[![CI Quality Gate](https://github.com/JustAnoobCat/tactical-xband-digital-twin/actions/workflows/ci.yml/badge.svg)](https://github.com/JustAnoobCat/tactical-xband-digital-twin/actions/workflows/ci.yml)
[![Live Interactive Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-blue?logo=github)](https://justanoobcat.github.io/tactical-xband-digital-twin/)

> **Live Interactive Digital Twin:** [https://justanoobcat.github.io/tactical-xband-digital-twin/](https://justanoobcat.github.io/tactical-xband-digital-twin/)

An authoritative, physics-grounded discrete-event digital twin simulating an airborne tactical relay network operating in high-relief alpine and multi-theater topography (Ladakh / Kargil sector, $34.5^\circ\text{N}, 76.5^\circ\text{E}$).

The platform models an Airborne Communication Node (ACN) serving 16 dismounted tactical ground terminals and command posts over an $8.0\text{ GHz}$ X-Band carrier. It incorporates first-principles ITU-R propagation physics, body-fixed quad-sector antenna arrays, 4-channel parallel TDMA MAC scheduling, empirical flight-test trace calibration (`CERTIFIED_TWIN`), 3D volumetric RF visualization, and a 3-way ablation baseline (`Legacy_Static_TDMA` vs. `Reactive_M_LWDF` vs. `Predictive_Tac_TAD`).

---

## 1. System Overview & Mission Context

In mountainous battlefields, severe terrain relief creates knife-edge and multi-ridge diffraction, deep non-line-of-sight (NLOS) shadow zones, and rapid link severing as airborne relay aircraft traverse mountain valleys. 

This Digital Twin provides a real-time, browser-hosted laboratory to evaluate:
- **Terrain-Induced Outages:** Dynamic shadow entry and re-emergence across steep Himalayan topography sampled from a $512 \times 512$ AWS Terrarium Ladakh DEM ($\sim 360\text{ m} \times 434\text{ m/px}$), alongside native SRTM1/SRTM3 `.hgt` import support and multiple biomes.
- **First-Principles RF Link Budgets:** Continuous path loss, diffraction, atmospheric absorption, rain attenuation, antenna roll-off, and airframe attitude dynamics.
- **Quality-of-Service (QoS) Queue Dynamics:** 3GPP 5QI strict-priority bounded queues (`StrictPriority5qiQueue`: 5QI 69 Emergency C2, 65 Mission-Critical PTT Voice, 67 Tactical Video, 70 Tactical Imagery) with per-class CoDel sojourn tracking and selective packet expiry pruning.
- **Predictive vs. Reactive MAC Scheduling:** Lookahead terrain pre-evacuation algorithms (`Tac-TAD`) vs. reactive baselines (`Reactive M-LWDF` and `Static TDMA`).
- **Closed-Loop Calibration & Certification:** Multi-scale coordinate descent parameter auto-tuning against empirical flight test traces.

---

## 2. Key Scientific & Architectural Capabilities

### 2.1 Authoritative 50 Hz Web Worker Discrete-Event Engine
- **Strict Worker State Authority:** All mutable live simulation state (kinematics, propagation matrices, packet queues, TDMA slots) lives exclusively inside a background Web Worker (`src/worker/simWorker.ts`).
- **50 Hz Discrete-Event Loop ($\Delta t = 20\text{ ms}$):** The worker advances on a strict 20 ms cadence, computing the complete 16-node RF state, multi-channel TDMA schedule, and queue updates within an average step time of $\sim 2.32\text{ ms}$ ($p95 < 8.0\text{ ms} \ll 20.0\text{ ms}$).
- **Zero-Allocation Hot Loops & O(1) Ring Queues (`v5.5.0`):** Terrain ray-marching, geodetic transformations, and metric calculations utilize scalar iterations and pinned Rust/WASM DEM linear memory (`wasm_pin_dem`, eliminating redundant 1 MB per-call DEM copies), while `StrictPriority5qiQueue` uses a power-of-2 circular `PacketRingQueue` with O(1) dequeue/requeue and zero `Array.shift()` allocations.
- **True 8-Connected Tobler A\* Walkable Terrain Pathfinder (`v5.5.0`):** NLOS recovery routes navigate U-shaped cliffs, CAD obstacles, slope limits ($30^\circ$ dismounted / $18^\circ$ vehicle), and `NaN` voids using Tobler's 1993 hiking function in both Rust/WASM and TypeScript.

### 2.2 Multi-Theater Biomes & Adaptive EM Physics (`V3-01`)
- **6 Regional Theaters:** Ladakh Alpine Mountain, Kargil Valley Corridor, Thar Arid Desert, Indo-Gangetic Open Plains, Northeast Tropical Jungle, and Arabian Sea Maritime Littoral.
- **Biome-Specific RF Models:** Soil dielectric permittivity, surface roughness, foliage clutter attenuation (ITU-R P.833), maritime ducting/sea-state multipath, and rain rate distributions.

### 2.3 Body-Fixed Quad-Sector Quadrant Antenna Array
- **4-Sector Architecture:** Body-fixed quadrant horn antennas oriented at $\psi \in \{0^\circ\text{ FWD}, 90^\circ\text{ STBD}, 180^\circ\text{ AFT}, 270^\circ\text{ PORT}\}$.
- **ITU-R F.1336 Radiation Patterns:** Parabolic azimuthal/elevation roll-off ($G_0 = 16.0\text{ dBi}$, $90^\circ$ azimuth HPBW $\times$ $65^\circ$ elevation HPBW, $G_{\text{sidelobe}} = 25\text{ dB}$).
- **Dynamic Bank-Angle Coupling:** Aircraft centripetal turns calculate roll angle $\phi = \arctan(v^2 / (g R))$, projecting antennas into the 3D line-of-sight geometry.
- **Sector Handover Hysteresis:** A $1.5\text{ dB}$ handover margin eliminates ping-pong chattering between adjacent sectors at $\pm 45^\circ$ crossover boundaries.

### 2.4 First-Principles ITU-R Propagation Stack
- **ITU-R P.834:** Effective Earth curvature radius with $k = 4/3$ parabolic bulge geometry.
- **ITU-R P.526-15 §4.5.1 Multi-Ridge Diffraction:** Bullington double-horizon equivalent knife-edge method evaluating Tx and Rx horizon angles across sampled terrain.
- **ITU-R P.526-15 §4.2 Physical DEM Crest Curvature:** Computes local obstacle radius of curvature $R_{\text{crest}} = \Delta s^2 / |h_{i-1} - 2h_i + h_{i+1}|$ to evaluate the genuine cylinder curvature loss $T(m, n)$, replacing legacy empirical constants.
- **ITU-R P.676-13 Altitude-Integrated Gaseous Absorption:** Altitude-resolved barometric scale-height absorption ($H_{\text{scale}} = 2.0\text{ km}$ for $\text{H}_2\text{O}$, $6.0\text{ km}$ for dry $\text{O}_2$).
- **ITU-R P.838-3 / P.839-4 Rain Loss with Freezing Ceiling:** Horizontal-polarization rain loss integrating path length strictly below the regional $0^\circ\text{C}$ isotherm ($4,800\text{ m}$ MSL in Ladakh).
- **ITU-R P.618-14 Atmospheric Sky-Noise Coupling:** Thermal brightness coupling adds antenna sky temperature $T_{\text{sky}}$ directly into the receiver noise figure floor ($\Delta N_{\text{sky}}$).
- **Adaptive Modulation and Coding (ACM):** 8-tier DVB-S2X constellation mapping from $\pi/2\text{-BPSK 1/3}$ ($0.33\text{ bit/s/Hz}$ at $-1.5\text{ dB}$) to $64\text{-APSK 5/6}$ ($4.95\text{ bit/s/Hz}$ at $22.0\text{ dB}$).

### 2.5 4-Channel Parallel TDMA & 3-Way MAC Ablation Baseline
The simulation executes three parallel, lockstep MAC policies across each sector:
1. **`Legacy_Static_TDMA`:** Fixed static slot duration ($\tau = T_{\text{UL}} / N$). Allocations continue into link outages, causing massive packet loss and wasted airtime.
2. **`Reactive_M_LWDF` (Modified Largest Weighted Delay First):** Proportional-fair throughput balancing with QoS queue urgency, but strictly reactive ($\Phi_{\text{evac}} \equiv 1.0$, lookahead disabled).
3. **`Predictive_Tac_TAD` (Terrain-Aware Dynamic TDMA):** First-principles deadline-optimal lookahead control:
   - **Dimensionless Queue-Drain Evacuation Pressure:** $\zeta_i = \tau_{\text{drain}, i} / \max(\tau_{\text{occ}, i}, 0.020\text{ s})$ where $\tau_{\text{drain}, i} = Q_i / R_i$.
   - **Effective Physical Deadline Compression:** $\tau_{\text{eff-TTL}, i} = \min(\tau_{\text{TTL}, i}, \tau_{\text{occ}, i})$.
   - **Imminent-Expiry Protection Gate:** Pre-occlusion flushes yield ($\Phi_{\text{evac}} = 1.0$) whenever a peer node in the sector has $\ge 82\%$ PDB consumed and $\tau_{\text{TTL}} \le 30\text{ ms}$, ensuring time-critical packets never drop due to lookahead preemption.

### 2.6 Offline Maps & Downloading Regional Satellite Tiles (`v5.3.0`)
The digital twin supports two explicit desktop/browser network profiles — **`PROVISIONING_ONLINE`** (default allowlisted Esri/Terrarium hosts for pre-mission regional tile caching) and **`AIRGAP_MISSION`** (zero external requests, serving strictly bundled Natural Earth vectors, `.pmtiles` archives, and cached `xband-tile://` tiles):
- **Built-in Natural Earth World Map:** Bundled zero-network vector coastline, border, and land polygons rendered cleanly across 2D Radar and Geo views.
- **In-App 1-Click Satellite Downloader:** Operators can download regional Esri satellite tile sets directly from within the Terrain panel during `PROVISIONING_ONLINE` staging. Choose from Regional (Z6–Z12, ~2 MB), Tactical (Z6–Z14, ~12 MB), or High-Res (Z8–Z15, ~25 MB) depth. Downloads use bounded concurrency (4 workers), respect cancellation (`AbortSignal`), enforce a strict origin allowlist, and persist atomically into OS application storage via Tauri IPC (`save_offline_xyz_tile`) or browser PWA `CacheStorage` (`xband-offline-sat-tiles-v1`).
- **Contrast-Adaptive Sharpening (CAS) & Overzoom:** Overzoom tile planning and sub-quadrant CAS sharpening project cached tiles smoothly from $Z1$ up to $Z22$ without dropped tiles or blur.
- **Custom PMTiles Ingestion:** In addition to XYZ tile caching, operators can load custom vector/raster `.pmtiles` archives or generate them via standard CLI tools (`pmtiles extract https://... ladakh.pmtiles --bbox=76.0,34.0,77.5,35.0`).

### 2.7 Tactical Teams & ACN Performance Dashboard (`v5.3.0`)
- **ACN Aggregate Time-Series (`value="acn"`):** Ingests and visualizes total airborne relay uplink received rate, downlink broadcast throughput, cumulative relayed megabits, mean active SINR, and 4-sector terminal distribution side-by-side with individual terminals.
- **Tactical Teams Management:** Group terminals into cohesive combat echelons with team-level SLA tracking, unified handover metrics, and 5QI bearer queue backlog telemetry.

### 2.8 Digital-Twin Flight-Test Validation & Auto-Calibration (`V3-05`)
- **Empirical Trace Replay:** Ingests flight-test telemetry time-series traces (CSV / JSON) and evaluates real-time prediction residuals (RMSE, MAE, Mean Bias, Pearson $r$).
- **Multi-Scale Coordinate Descent:** Closed-loop parameter auto-tuning adjusts RF trim offsets, atmospheric scaling, and diffraction exponents to certify digital-twin fidelity (`CERTIFIED_TWIN` grade: $\text{RMSE} < 1.5\text{ dB}$).

### 2.9 3D Volumetric RF Visualization, WebGPU & InstancedMesh (`V3-07` / `v5.5.0`)
- **WebGPU-First Three.js Renderer with Automatic WebGL2 Fallback:** Dynamically initializes `WebGPURenderer` when `navigator.gpu` and compatible materials are available, falling back transparently to `WebGLRenderer` (WebGL2) on SwiftShader/WebKitGTK/headless environments while reporting the active backend in the System Health HUD.
- **Single-Draw-Call Ground Node Batching:** Up to 128 active tactical ground nodes are batched into a single `THREE.InstancedMesh` draw call with zero per-frame allocations and exact `instanceId` raycast picking.
- **3D Volumetric Overlays & Raycasting:** Interactive rendering of 3D Fresnel ellipsoids, quadrant antenna beam lobes, and electronic warfare threat volumes with click-to-inspect HUD synchronization.

### 2.10 Military Tactical GIS & Mission Persistence (`V3-06`)
- **NATO MGRS / UTM Cartographic Grid:** Real-time 1 km and 100 m grid lines with military coordinate projection.
- **Mission Import/Export Formats:** Full mission profile interchange via GeoJSON, KML, Cursor on Target (CoT XML), and native scenario JSON.

### 2.11 Frontier Command Palette (`Ctrl+K`) & Tactical AAR Briefings (`V3-08`)
- **Instant Keyboard Command Palette:** Fuzzy search across all 9 workspaces, theater biomes, simulation controls, and tools.
- **After-Action Review (AAR):** 1-click generation of executive military mission briefings in Markdown and standalone printable HTML.

### 2.12 Headless Parity Server & Offline Tile Protocol (`V3-11`)
- **Canonical Node/TS Headless Parity Server (`server/ts_parity_server.ts`):** High-performance loopback HTTP server with isolated simulation instances and constant-time token verification (`npm run server:ts`).
- **Desktop Offline Tile Protocol (Tauri v2 `src-tauri/src/tile_protocol.rs` & `src/core/offlineTileProtocol.ts`):** Native Rust `xband-tile://` protocol handler and PMTiles v3 binary header parser for offline Tauri v2 deployments (legacy Electron wrapper superseded by Tauri v2).

---

## 3. Architecture & Repository Seams

```
tactical-xband-digital-twin/
├── crates/
│   └── xband-physics/              # Shared Rust/WASM terrain ray-march, viewshed, hillshade & Rayon bench CLI
├── src/
│   ├── core/                       # Authoritative Domain Models & Physics Engines
│   │   ├── antennaArray.ts         # QuadSectorAntennaEngine (ITU-R F.1336, 4 quadrants)
│   │   ├── biomePhysics.ts         # Multi-biome EM & meteorological models
│   │   ├── config.ts               # RFConfig, EnvironmentConfig, ACNFlightConfig
│   │   ├── digitalTwinCalibrationEngine.ts # Coordinate descent calibration & flight trace replay
│   │   ├── geodesy.ts              # Canonical WGS-84 / ECEF / ENU geodetic transforms
│   │   ├── linkBudget.ts           # LinkBudgetEngine (FSPL, P.676, P.838, P.618, DVB-S2X)
│   │   ├── macPhyFeedback.ts       # AMC with OLLA, HARQ Chase Combining, dynamic guard
│   │   ├── militaryGisEngine.ts    # MGRS coordinate grid & KML/CoT/GeoJSON exporter
│   │   ├── offlineTileProtocol.ts  # Air-gap xband-tile:// protocol & PMTiles v3 parser
│   │   ├── rfPropagationMath.ts    # Unified ITU-R propagation & diffraction math
│   │   ├── scheduler.ts            # Static, Reactive M-LWDF, and Tac-TAD Schedulers
│   │   ├── terrain.ts              # TerrainEngine (P.834, P.526-15 Bullington / Deygout, SRTM DEM)
│   │   └── viewshedEngine.ts       # Polar X-band SINR viewshed & relay advisor
│   ├── worker/                     # Authoritative Discrete-Event Web Worker
│   │   ├── simWorker.ts            # SimulationWorkerManager (50 Hz authoritative loop, ~3,220 lines)
│   │   └── telemetrySerializer.ts  # Binary/typed telemetry serialization & caching
│   ├── app/                        # 100% Strict TypeScript Modular Controllers (zero @ts-nocheck across src/main.ts + src/app/*)
│   │   ├── appContext.ts           # Typed AppContext, shared engines, canvas handles & state
│   │   ├── windowBindings.d.ts     # Global Window API declarations for controllers & Playwright hooks
│   │   ├── workerBridgeController.ts # Web Worker lifecycle, telemetry profile sync & IPC routing
│   │   ├── terrainUploadController.ts # SRTM .hgt mosaic, GeoTIFF/PNG upload & OfflineMissionPackStore
│   │   ├── viewModeAnd3dController.ts # Lazy Three.js/MapLibre loaders & dirty-flag idle rAF loop
│   │   ├── mapLibreController.ts   # MapLibre GL sources, terrain raster, camera sync & pointer handlers
│   │   ├── radar2dAndInteractionController.ts # 2D radar renderer, kinetic overlay, hillshade & mouse/pan
│   │   ├── terrainToolboxCoordinator.ts # Transect/Probe/AO/CAD/Bridge precision toolbox coordinator
│   │   ├── dashboardRenderOrchestrator.ts # 10 Hz DOM projection, VSA/QoS/NTN/Traffic/EUD/AAR/Palette
│   │   ├── scientificScopesAndTimelineController.ts # Scopes, charts, path profiles & simulation timeline
│   │   └── domEventBindings.ts     # Strict-CSP programmatic event bindings & destructive confirm guards
│   ├── ui/                         # UI Presentation & Visualization Coordinators
│   │   ├── controllers/            # Typed UI Controller Modules (delegating alongside primary HTML workbench)
│   │   │   ├── commandPaletteController.ts       # Command Palette dialog controller
│   │   │   ├── dashboardAndAuthoringController.ts# Authoring studio & secondary scopes
│   │   │   ├── missionIoController.ts            # Mission I/O, GIS & calibration UI
│   │   │   ├── radar2dRenderer.ts                # 2D tactical radar canvas renderer
│   │   │   └── terrainToolboxController.ts       # Direct-manipulation terrain toolbox
│   │   ├── three/                  # Modular Three.js 3D Subsystem (threeSceneController.ts, threeVolumetricRfLayer.ts, threeVolumetricRfMath.ts, threeTypes.ts)
│   │   ├── canvasLabelPlacer.ts    # 2D tactical radar label collision-avoidance layout
│   │   ├── canvasTheme.ts          # Lattice Obsidian & CVD theme tokens for 2D/3D canvases
│   │   ├── domSafety.ts            # Reusable XSS neutralization & trusted HTML helpers
│   │   ├── radarNodeMarkerLayer.ts # 2D radar node markers & WAAPI transitions
│   │   ├── terrainToolboxCharts.ts # Terrain toolbox charts, profiles & RGBA heatmaps
│   │   ├── toolboxPrecisionSuite.ts# Precision CAD / GIS / RF instruments & DEM quick presets
│   │   └── worldTileLayer.ts       # World tile layer & MapLibre geographic alignment
│   ├── shared/                     # Shared IPC Contracts & Protocols
│   │   ├── constants.ts            # Physical constants (c, FRAME_DT = 0.020s, 8 GHz)
│   │   └── workerProtocol.ts       # Typed WorkerInboundCommand & WorkerOutboundMessage
│   └── main.ts                     # Thin strict-CSP external ES module composition root (< 100 lines)
├── server/
│   └── ts_parity_server.ts         # Canonical Node/TS headless parity server (node:http)
├── scripts/
│   ├── run_all_verifications.mjs   # Bounded parallel 135-suite runner (--concurrency=N, --serial, serial-lane)
│   ├── run_v8_coverage.mjs         # Native Node V8 code coverage reporter
│   ├── verify-browser-ux.mjs       # Multi-viewport (4 viewports + 9 tabs) Playwright Chromium UX gate
│   ├── stratos_cli.ts              # Multi-core Node worker_threads Monte Carlo batch CLI
│   └── generate_scientific_dossier.ts# N=30 Monte Carlo research dossier generator
├── src/wasm/xband_physics/         # Prebuilt compact WebAssembly kernel (pure-TS fallback when absent)
├── src-tauri/                      # Cross-Platform Offline Tauri v2 Desktop Shell & xband-tile:// Rust Host
├── public/terrain/                 # 512x512 AWS Terrarium Ladakh DEM (~360 m x 434 m/px; native SRTM1/SRTM3 .hgt import supported)
└── index.html                      # C2 Operator Workbench & Scientific Instruments (9 Rail Tabs, ~4.5k lines, zero inline scripts/handlers)
```

> **Legacy Reference Note:** Python modules under `core/*.py` and `server/app.py` represent a historical v1 Python reference prototype retained solely for regression comparison; they are superseded by the authoritative TypeScript simulation runtime (`src/`) and canonical Node/TS parity server (`server/ts_parity_server.ts`).

---

## 4. Quick Start & Execution Protocol

### Prerequisites
- Node.js $\ge 20$ (v24.x recommended)
- Linux / macOS / Windows with modern browser

### Installation
```bash
git clone https://github.com/JustAnoobCat/tactical-xband-digital-twin.git
cd tactical-xband-digital-twin
npm install
```

### Launch Interactive Development Workbench
```bash
npm run dev
```
Open `http://localhost:3000` in any modern Chromium/Firefox/WebKit browser.

### Launch Canonical Node/TS Headless Parity Server
```bash
npm run server:ts
```
Starts the authoritative headless simulation server on `http://127.0.0.1:8001` with RESTful `/api/capabilities`, `/api/health`, `/api/telemetry`, and `/api/control` endpoints.

### Generate Native Node V8 Code Coverage
```bash
npm run verify:coverage
```
Runs representative core engine suites under `NODE_V8_COVERAGE`, prints a formatted summary table across `src/core/*.ts`, and outputs `benchmark_results/generated/v8-coverage-summary.json`.

### Headless CLI Benchmark & Multi-Core Batch Runner
```bash
# Standard 5-seed benchmark at 3.5x congested traffic load
npm run benchmark:ts -- --duration 5 --traffic-scale 3.5

# Multi-core Node worker_threads Monte Carlo batch sweep (deterministic seed-sorted CSV / JSON)
npm run cli:batch -- --seeds 8 --duration 1.0 --workers 4 --biome alpine_mountain --out benchmark_results/batch.csv

# Scientific N=30 Monte Carlo research dossier generator
npm run benchmark:scientific
```

### Fast Parallel Vitest Runner & V8 Coverage
```bash
# Run pooled worker-thread core Vitest suites (*.vitest.ts) in ~4 seconds
npm run test:fast

# Interactive watch mode for rapid iteration
npm run test:watch

# Run Vitest suites with @vitest/coverage-v8 (text + json-summary under coverage/)
npm run test:coverage
```

### Automated Verification Pipeline & Quality Gates
The repository enforces a comprehensive automated verification matrix ensuring 100% adherence to physics and architectural invariants:
- **`135` TypeScript verification suites** (`114` core V3.0 registered suites + `21` post-release hardening, UI/RF, REMED-01–06, PERF-01, TAURI-01, RUST-CORE-01, and UPG-01–05 suites in `scripts/run_all_verifications.mjs`; `npm run verify:all` — bounded parallel runner with `--concurrency=N`, `--serial` fallback, and a post-pool `serial: true` phase)
- **`13` Fast Vitest parallel suites** (`npm run test:fast` pooled worker-thread suites covering physical models, bit-exact tables, protocol parsing, offline tile downloader, and POLISH-A audit closures)
- **`21+` Rust desktop & kernel unit tests** (`cargo test --manifest-path crates/xband-physics/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml`)
- **`27` Python `pytest` suites (`pytest -v`)**
- **`4`-viewport Playwright Chromium UX gate (`node scripts/verify-browser-ux.mjs` across 4 viewports + 9 rail tabs enforced in CI)**
- **CI / GitHub Pages Quality Gates (`.github/workflows/ci.yml` & `.github/workflows/deploy-pages.yml`)**

```bash
# Run all 135 TypeScript verification suites (114 core V3.0 + 21 post-release suites)
npm run verify:all

# Run with custom concurrency or serial fallback
npm run verify:all -- --concurrency=4
npm run verify:all -- --serial

# Run 27 Python pytest suites
pytest -v

# Run 4-viewport Playwright browser UX verification (1440x900, 1366x768, 1024x768, 780x840)
node scripts/verify-browser-ux.mjs

# Production build check
npm run build
```

### Shared Rust/WASM Physics Kernel & Multi-Core Bench (`crates/xband-physics`)
The [`crates/xband-physics`](crates/xband-physics/Cargo.toml) crate accelerates DEM bilinear ray-marching, ITU-R P.526 Bullington/Deygout diffraction, 512×512 hypsometric hillshade generation, and 360° polar SINR viewshed sweeps via a compact WebAssembly target (`src/wasm/xband_physics/`, with automatic pure-TS fallback in [`wasmPhysicsBridge.ts`](src/core/wasmPhysicsBridge.ts)) alongside a Rayon-parallel native benchmark CLI (`xband_bench`):

```bash
# Run native Rust unit tests, rebuild the compact WASM package, and run the 100-seed x 128-node multi-core benchmark
npm run rust:test
npm run wasm:build
npm run rust:bench
```

### Offline Desktop Build (Tauri v2)
The `src-tauri/` crate packages the digital twin as a lightweight cross-platform desktop workstation (Linux, Windows, macOS) with least-privilege capabilities (`core:default`), a native Rust `xband-tile://` protocol handler supporting RFC 9110 byte-range streaming and symlink containment, and an opt-in private-LAN UDP bridge (`src-tauri/src/lan_bridge.rs`: `send_atak_cot_udp` for ATAK CoT XML and `send_mavlink_telemetry_udp` for MAVLink v2 `GLOBAL_POSITION_INT`, hard-blocking public IPs and enforcing `TTL = 1` on local multicast). Two deployment CSP profiles are distinguished explicitly: the shipped `PROVISIONING_ONLINE` configuration (`csp_mode: "provisioning_allowlist"`, `airgap_enforced: false`) permits allowlisted ArcGIS/Terrarium origins so operators can stage regional offline tile caches before deployment, while an `AIRGAP_MISSION` build removes external tile origins from `tauri.conf.json` CSP for zero-egress field operation:

```bash
# Build frontend assets, check Rust desktop crate, and run Rust protocol unit tests
npm run build
npm run tauri:check
npm run tauri:test

# Launch live desktop shell or produce native installers (.AppImage/.deb, .msi/.exe, .dmg)
npm run tauri:dev
npm run tauri:build
```

---

## 5. Benchmark Results & Scientific Ablation

### 5.1 Controlled 4-Point Synthetic Link-Layer Physics Micro-Benchmark ($N = 30$ Paired Seeds, 95% Student-$t$ CI)

Evaluated across $N = 30$ paired synthetic link-layer seeds (base seed = `20261122`, 60 frames per seed @ 50 Hz) over a controlled 36–41 km synthetic double-ridge MCP backhaul benchmark segment (distinct from full-DEM digital twin flight runs), matching [`benchmark_results/scientific_ablation_n30.csv`](benchmark_results/scientific_ablation_n30.csv) and [`benchmark_results/BENCHMARK_DOSSIER.md`](benchmark_results/BENCHMARK_DOSSIER.md):

| Configuration | Goodput Factor (95% CI) | Residual BLER (95% CI) | Outage Ratio (95% CI) | Mean SNR [dB] (95% CI) |
|:---|:---:|:---:|:---:|:---:|
| **1. Baseline Idealized** | $1.762 \pm 0.020$ | $0.391 \pm 0.015$ | $0.349 \pm 0.017$ | $+9.15 \pm 0.23$ |
| **2. Multi-Edge & Attitude** | $1.309 \pm 0.017$ | $0.585 \pm 0.008$ | $0.555 \pm 0.010$ | $+1.80 \pm 0.23$ |
| **3. Delayed-CQI Unprotected** | $0.996 \pm 0.031$ | $0.698 \pm 0.010$ | $0.523 \pm 0.011$ | $+1.80 \pm 0.23$ |
| **4. Full Realistic Stack (OLLA + HARQ)** | **$1.053 \pm 0.024$** | **$0.661 \pm 0.009$** | **$0.543 \pm 0.007$** | **$+1.80 \pm 0.23$** |

#### Welch Two-Sample $t$-Test Hypothesis Verification
- **Hypothesis 1 (Optimistic Bias of Idealized Models):** Baseline idealized propagation significantly overestimates effective goodput compared to the realistic physical stack ($\Delta = +0.7090$, $t = 46.340$, $\text{df} = 55.94$, $p = 2.558 \times 10^{-46}$, Cohen's $d = 11.965$, **Confirmed $p < 0.01$**).
- **Hypothesis 2 (Closed-Loop Error Recovery via OLLA + HARQ):** Closed-loop OLLA adaptation combined with HARQ Chase Combining significantly suppresses residual BLER against uncompensated delayed CQI ($\Delta = +0.0371$ BLER reduction, $t = 5.710$, $\text{df} = 56.62$, $p = 4.343 \times 10^{-7}$, Cohen's $d = 1.474$, **Confirmed $p < 0.01$**).
- **Hypothesis 3 (Multi-Edge & Airframe Obstacle Defilade Loss):** Cascaded Deygout multi-edge diffraction and airframe bank shadowing reduce received channel SNR by $7.35\text{ dB}$ ($t = 46.217$, $\text{df} = 58.00$, $p = 1.851 \times 10^{-47}$, Cohen's $d = 11.933$, **Confirmed $p < 0.01$**).

---

### 5.2 Representative 3-Way MAC Scheduler Ablation Results

*Run conditions: 5-second simulation (250 frames @ 50 Hz), $3.5\times$ traffic load multiplier, $\sigma_{\text{DEM}} = 5.0\text{ m}$ elevation uncertainty, 16 ground nodes.*

| Seed | Metric | `Legacy_Static_TDMA` | `Reactive_M_LWDF` | `Predictive_Tac_TAD` | Improvement / Advantage |
|:---:|:---|:---:|:---:|:---:|:---|
| **Seed 1** | Goodput Delivered<br>Delay Drops<br>Outage Waste | 12.31 Mb<br>1,478 drops<br>2.84 Mb | 20.38 Mb<br>196 drops<br>0.00 Mb | **20.38 Mb**<br>**196 drops**<br>**0.00 Mb** | **+65.6% goodput** vs Static<br>**-86.7% drops** vs Static<br>Ties reactive (zero premature flushes) |
| **Seed 2** | Goodput Delivered<br>Delay Drops<br>Outage Waste | 12.71 Mb<br>1,406 drops<br>2.71 Mb | 20.67 Mb<br>150 drops<br>0.00 Mb | **20.67 Mb**<br>**150 drops**<br>**0.00 Mb** | **+62.6% goodput** vs Static<br>**-89.3% drops** vs Static<br>Deadline control cures congestion deficit |
| **Seed 3** | Goodput Delivered<br>Delay Drops<br>Outage Waste | 12.48 Mb<br>1,419 drops<br>2.79 Mb | 20.47 Mb<br>166 drops<br>0.00 Mb | **20.47 Mb**<br>**166 drops**<br>**0.00 Mb** | **+64.0% goodput** vs Static<br>**-88.3% drops** vs Static<br>Equal delay drops |
| **Seed 4** | Goodput Delivered<br>Delay Drops<br>Outage Waste | 12.58 Mb<br>1,387 drops<br>2.75 Mb | 20.65 Mb<br>139 drops<br>0.00 Mb | **20.65 Mb**<br>**139 drops**<br>**0.00 Mb** | **+64.1% goodput** vs Static<br>**-90.0% drops** vs Static<br>Equal delay drops |
| **Seed 5** | Goodput Delivered<br>Delay Drops<br>Outage Waste | 12.43 Mb<br>1,449 drops<br>2.80 Mb | 20.51 Mb<br>144 drops<br>0.00 Mb | **20.51 Mb**<br>**144 drops**<br>**0.00 Mb** | **+65.0% goodput** vs Static<br>**-90.1% drops** vs Static<br>Equal delay drops |
| **Total (1–5)** | **Cumulative Delay Drops**<br>**Total Outage Waste**<br>**Step Latency (p95)** | **7,139 drops**<br>13.89 Mb<br>1.20 ms | **795 drops**<br>0.00 Mb<br>7.38 ms | **795 drops**<br>**0.00 Mb**<br>**7.49 ms** | **-88.9% cumulative drops** vs Static<br>**$\le$ drops on every seed** vs Reactive<br>**p95 $< 8.0\text{ ms} \ll 20.0\text{ ms}$ budget** |

---

## 6. Citation & Engineering Attribution

If you utilize this Digital Twin platform, its mathematical formulations, or its ITU-R diffraction implementation in your research, please cite:

```bibtex
@software{tactical_xband_digital_twin_2026,
  title = {Tactical X-Band Air-to-Ground Network Digital Twin},
  year = {2026},
  version = {5.5.0},
  url = {https://github.com/JustAnoobCat/tactical-xband-digital-twin}
}
```

---

## 7. Architecture Specifications (`docs/specs/`)

Detailed engineering design specifications, mathematical models, and architectural blueprints are archived in [`docs/specs/`](docs/specs/):

### Release V3.0 Engineering Specifications (`V3-01`–`V3-12`)
- [`v3-01-multi-biome-rf-physics.md`](docs/specs/v3-01-multi-biome-rf-physics.md) (`V3-01`): Multi-Biome Theater & Biome-Adaptive RF Physics Engine across 6 distinct operational theaters.
- [`v3-02-closed-loop-mac-transport.md`](docs/specs/v3-02-closed-loop-mac-transport.md) (`V3-02`): Closed-Loop MAC/PHY Feedback, HARQ Chase Combining, Adaptive Guard Bands, and Transport ABR.
- [`v3-03-ew-eccm-esm-lpi.md`](docs/specs/v3-03-ew-eccm-esm-lpi.md) (`V3-03`): Dynamic Contested Electronic Warfare (EW), ESM Direction-Finding, Adaptive ECCM Frequency Hopping, and LPI/LPD Power Control.
- [`v3-04-constellation-manet-aerodynamics.md`](docs/specs/v3-04-constellation-manet-aerodynamics.md) (`V3-04`): Multi-UAV Constellation, Dynamic MANET Mesh Routing, and 3D Coordinated-Turn Aerodynamics.
- [`v3-05-digital-twin-calibration.md`](docs/specs/v3-05-digital-twin-calibration.md) (`V3-05`): Digital-Twin Flight-Test Validation, Residual Analytics, and Parameter Auto-Calibration Engine (`CERTIFIED_TWIN`).
- [`v3-06-military-gis-and-persistence.md`](docs/specs/v3-06-military-gis-and-persistence.md) (`V3-06`): Military Tactical GIS, Cartographic Overlays, GeoTIFF DEM & Scenario Persistence (KML, CoT XML, GeoJSON).
- [`v3-07-3d-volumetric-rf.md`](docs/specs/v3-07-3d-volumetric-rf.md) (`V3-07`): 3D Volumetric RF Visualization (Fresnel ellipsoids, beam lobes, EW threat volumes) and Interactive Raycast Picking.
- [`v3-08-command-palette-and-aar.md`](docs/specs/v3-08-command-palette-and-aar.md) (`V3-08`): Frontier Command Palette (`Ctrl+K`) and After-Action Review (AAR) Briefing Exporter.
- [`v3-09-typed-ui-controllers-part1.md`](docs/specs/v3-09-typed-ui-controllers-part1.md) (`V3-09`): De-Monolithizing `index.html` Part 1 — Strictly Typed Mission I/O, Command Palette, and Scopes.
- [`v3-10-typed-radar-and-toolbox-controllers.md`](docs/specs/v3-10-typed-radar-and-toolbox-controllers.md) (`V3-10`): De-Monolithizing `index.html` Part 2 — Strictly Typed 2D Tactical Radar and Direct-Manipulation Terrain Toolbox.
- [`v3-11-parity-server-offline-tiles-and-extraction.md`](docs/specs/v3-11-parity-server-offline-tiles-and-extraction.md) (`V3-11`): Canonical Node/TS Headless Parity Server, Electron Air-Gap Offline Tile Protocol (`xband-tile://`), and PMTiles v3 Binary Header Parser.
- [`v3-12-e2e-coverage-and-v3-release.md`](docs/specs/v3-12-e2e-coverage-and-v3-release.md) (`V3-12`): V3-11 Finding Closure, Expanded 9-Tab + 5-Biome Playwright E2E Matrix, Native Node V8 Coverage Reporter & V3.0 Grand Sync.

### Fundamental Propagation & RF Physics Specifications
- [`SPEC-ITU-FIRST-PRINCIPLES-RF-AND-TERRAIN.md`](docs/specs/SPEC-ITU-FIRST-PRINCIPLES-RF-AND-TERRAIN.md): First-principles ITU-R P.526-15 multi-ridge diffraction, P.676-13 barometric gaseous absorption, P.838-3/P.839-4 rain loss with freezing isotherm partitioning, and P.618-14 sky-noise temperature coupling.
- [`SPEC-QUAD-SECTOR-ANTENNA-UPGRADE.md`](docs/specs/SPEC-QUAD-SECTOR-ANTENNA-UPGRADE.md): 4-channel parallel per-sector TDMA architecture with body-fixed quadrant array ($0^\circ, 90^\circ, 180^\circ, 270^\circ$), ITU-R F.1336 parabolic roll-off, aircraft bank-angle roll coupling, and 1.5 dB handover hysteresis.
- [`SPEC-PERFORMANCE-OPTIMIZATION-REV1.md`](docs/specs/SPEC-PERFORMANCE-OPTIMIZATION-REV1.md): Web Worker discrete-event loop optimization, zero-allocation spatial buffers, and SIMD/typed-array memory architectures achieving $\le 8\text{ ms}$ p95 step latency.
- [`SPEC-TERRAIN-WORKSPACE-UX-REVAMP.md`](docs/specs/SPEC-TERRAIN-WORKSPACE-UX-REVAMP.md): High-fidelity 3D alpine terrain workspace, TopoJSON/GeoTIFF ingestion, interactive transect tooling, and C2 tactical console UX.
- [`SPEC-TERRAIN-WORKSPACE-UX-REVAMP-REV3.md`](docs/specs/SPEC-TERRAIN-WORKSPACE-UX-REVAMP-REV3.md): Scientific terrain toolbox revision 3, curvature cylinder loss inspection, and DEM height profiling.
- [`SPEC-DOPPLER-KINEMATICS-AND-EW-JAMMER-SINR.md`](docs/specs/SPEC-DOPPLER-KINEMATICS-AND-EW-JAMMER-SINR.md): 8.0 GHz Doppler kinematics, high-Mach radial velocity frequency shifts, contested EW jammer ERP modeling, and terrain-shielded SINR degradation.
- [`SPEC-REALTIME-RF-VIEWSHED-AND-RELAY-ADVISOR.md`](docs/specs/SPEC-REALTIME-RF-VIEWSHED-AND-RELAY-ADVISOR.md): Real-time polar X-band SINR viewshed engine, 36-azimuth $\times$ 16-range bin amortized sweep, body-fixed 4-sector coupling, and 360° orbit-integrated optimal ridgeline relay placement advisor.
- [`SPEC-PUBLICATION-ECDF-AND-LATEX-BENCHMARK-EXPORT.md`](docs/specs/SPEC-PUBLICATION-ECDF-AND-LATEX-BENCHMARK-EXPORT.md): Empirical CDF (ECDF) packet delay distribution scope with 3GPP 5QI packet delay budget markers, and publication-ready IEEE Transactions LaTeX table generator for multi-seed ablation benchmarks.
- [`SPEC-KARGIL-RIDGE-TRANSIT-AND-TACTAD-ADVANTAGE.md`](docs/specs/SPEC-KARGIL-RIDGE-TRANSIT-AND-TACTAD-ADVANTAGE.md): Strict 3-way scheduling hierarchy, terrain-aware pre-occlusion cliff lookahead, reactive M-LWDF fair-share bounding, and Tac-TAD superframe deficit drainage advantage.
- [`SPEC-ACTIVE-TWO-HOP-RIDGE-RELAY-MESH.md`](docs/specs/SPEC-ACTIVE-TWO-HOP-RIDGE-RELAY-MESH.md): Active Two-Hop Decode-and-Forward (DF) Tactical Mesh Relay engine, harmonic capacity formula $R_{\text{DF}} = (R_1 R_2) / (R_1 + R_2)$, terrain-occluded valley terminal rescue, and live 2-hop mesh topology radar visualization.
- [`SPEC-3GPP-NTN-RICIAN-FADING-AND-CQI-AGING.md`](docs/specs/SPEC-3GPP-NTN-RICIAN-FADING-AND-CQI-AGING.md): 3GPP TR 38.811 elevation-dependent Rician small-scale multipath fading, deterministic Clarke/Jakes Doppler-coherent sum-of-sinusoids synthesis, and CQI feedback aging ($\tau_{\text{CQI}}$) with predictive Outer-Loop Link Adaptation (OLLA) margin protection.
- [`SPEC-3D-VOLUMETRIC-BEAMS-AND-SENSITIVITY-SWEEP.md`](docs/specs/SPEC-3D-VOLUMETRIC-BEAMS-AND-SENSITIVITY-SWEEP.md): 3D WebGL volumetric body-fixed sector cones with $-15^\circ$ downtilt, 3D `[MCP-OPT]` Decode-and-Forward relay mast and backhaul links, 3D EW jammer emitter and interference vector, and multi-point continuous parametric sensitivity sweep analyzer (`#sensitivity-sweep-canvas`).
- [`SPEC-UI-UX-MAKEOVER-MAPLIBRE-ANIM-AND-3D-PERF.md`](docs/specs/SPEC-UI-UX-MAKEOVER-MAPLIBRE-ANIM-AND-3D-PERF.md): Obsidian Aerospace UI/UX makeover (Anduril Lattice × Ansys STK), MapLibre 60 FPS projected kinetic overlay (`projectEnuToContainerPoint`), 3D WebGPU hardware pipeline, 3.5 km sector cone overdraw elimination, dynamic orbit pixelRatio scaling, and zero-lag 3D terrain rendering.
- [`SPEC-3D-MAPLIBRE-FIX-AND-TOOLBOX-DEEP-UPGRADE.md`](docs/specs/SPEC-3D-MAPLIBRE-FIX-AND-TOOLBOX-DEEP-UPGRADE.md): 3D mode zero-lag fix (`fast128` 32k-triangle mesh, unlit `MeshBasicMaterial`, zero `.computeLineDistances()`, 8 Hz timeline throttling), scheduler-synchronized MapLibre kinetic animations (Gantt-driven 5QI pulses, TX slot badges, `[WASTED TX]` outage flashes), and best-in-class deep upgrade of `#terrain-toolbox` (CloudRF/Google Earth Pro Transect Fresnel & bulge, Ansys STK Probe link & terminal spawn, QGIS Region Zonal Summit & LoS %, and Excalidraw Obstacle Authoring with undo/redo).
- [`SPEC-FLIGHT-PLANNER-QGROUNDCONTROL-UPGRADE.md`](docs/specs/SPEC-FLIGHT-PLANNER-QGROUNDCONTROL-UPGRADE.md): QGroundControl / ArduPilot / ForeFlight mission planner upgrade, interactive vertical terrain clearance profile canvas (`#fp-vertical-profile-canvas`), 4 aerospace pattern generators (elliptical orbit, racetrack holding, figure-8 cross-valley, Kargil canyon corridor transit), coordinated-turn aerodynamic envelope analysis ($R_{\min} = V^2 / (g \tan\phi)$), and route LoS coverage profiling.
- [`SPEC-TDMA-LOGIC-ANALYZER-PDU-DISSECTOR.md`](docs/specs/SPEC-TDMA-LOGIC-ANALYZER-PDU-DISSECTOR.md): Saleae Logic 2 microsecond timing cursor & hit-testing, speed-of-light Timing Advance guard strips, and Wireshark Layer-1/Layer-2 X-Band MAC PDU frame dissector with 5QI multiplexing and deterministic hex header dump.
- [`SPEC-PATH-PROFILE-BULLINGTON-REFRACTIVITY-UPGRADE.md`](docs/specs/SPEC-PATH-PROFILE-BULLINGTON-REFRACTIVITY-UPGRADE.md): ITU-R P.834-9 vertical atmospheric refractivity gradient ($\frac{dN}{dh}$) and $K$-factor effective Earth radius scaling, ITU-R P.526-15 Bullington double-horizon tangent ray intersection and virtual apex construction, multi-order Fresnel zones ($F_1, F_2, F_3$), and interactive SPLAT! / Radio Mobile crosshair inspector.
- [`SPEC-DVBS2X-IQ-CONSTELLATION-VSA-UPGRADE.md`](docs/specs/SPEC-DVBS2X-IQ-CONSTELLATION-VSA-UPGRADE.md): Keysight 89600 & Rohde & Schwarz VSE DVB-S2X Baseband I/Q Constellation, EVM & LDPC BLER Analyzer, canonical unit-energy constellations (QPSK, 8-PSK, 16-QAM/APSK, 32-APSK, 64-QAM/APSK), and interactive HiDPI scope inside `#tab-terminal`.
- [`SPEC-5QI-SLA-COMPLIANCE-AND-JAINS-FAIRNESS-UPGRADE.md`](docs/specs/SPEC-5QI-SLA-COMPLIANCE-AND-JAINS-FAIRNESS-UPGRADE.md): 3GPP TS 23.501 5QI Bearer SLA Compliance & Jain's Fairness Analyzer, Cisco ThousandEyes / iPerf3 telemetry dashboard, Head-of-Line sojourn tracking, and interactive 4-bearer scope inside `#tab-network`.
- [`SPEC-3GPP-NTN-RACH-AND-HANDOVER-LADDER-UPGRADE.md`](docs/specs/SPEC-3GPP-NTN-RACH-AND-HANDOVER-LADDER-UPGRADE.md): 3GPP Rel-17 NTN 4-Step RACH, Timing Advance Acquisition ($T_A$ index), C-RNTI allocation, and Event A3 Inter-Sector Handover Call-Flow Sequence Ladder Analyzer inside `#tab-registration`.
- [`SPEC-REALTIME-WORKER-JITTER-AND-DOSSIER-EXPORTER-UPGRADE.md`](docs/specs/SPEC-REALTIME-WORKER-JITTER-AND-DOSSIER-EXPORTER-UPGRADE.md): MATLAB / Simulink Real-Time 50 Hz Web Worker step latency profiler, 8-bin execution histogram, RFC 3550 pacing jitter, deadline headroom %, and publication-ready IEEE LaTeX / Markdown reproducible research dossier exporter inside `#tab-diagnostics`.
- [`SPEC-PRECISION-GEODETIC-LOS-RULER-TOOL1.md`](docs/specs/SPEC-PRECISION-GEODETIC-LOS-RULER-TOOL1.md): CAD/GIS-Grade Precision Geodetic & RF Line-of-Sight Ruler upgrade for Tool #1 (DEM Transect), 15px magnetic snapping to nodes/relays/jammers/ACN, live protractor angle arc with True North reference line, Shift-key 15° snapping, real-time split-color LoS/shadow ray-marching with blocking peak marker, and interactive draggable handles with ridge relay spawning.
- [`SPEC-PRECISION-CURSOR-RF-PROBE-AND-UNIT-SPAWNER-TOOL2.md`](docs/specs/SPEC-PRECISION-CURSOR-RF-PROBE-AND-UNIT-SPAWNER-TOOL2.md): CAD/STK-Grade Precision Cursor RF Link Probe, 360° Horizon Mask Analyzer & Unit Spawner upgrade for Tool #2 (Probe), real-time split-color LoS/shadow ray to ACN, 16-azimuth 360° polar horizon mask skyline ring, click-to-pin [P1] differential comparison, and 2 km polar-grid SINR peak finder.
- [`SPEC-PRECISION-AO-SWATH-AND-DEADZONE-SCANNER-TOOL3.md`](docs/specs/SPEC-PRECISION-AO-SWATH-AND-DEADZONE-SCANNER-TOOL3.md): CAD/QGIS-Grade Precision Area-of-Operations (AO) Swath, Dead-Zone Matrix Scanner & Tactical Squad Auto-Deployer upgrade for Tool #3 (Region), CAD dimensions with Shift-lock square constraint, 64-cell RF SINR and outage matrix overlay, summit peak / valley floor / worst dead-zone pins, draggable corner handles, and 4-node squad auto-deployment.
- [`SPEC-PRECISION-CAD-OBSTACLE-LINK-SLICER-TOOL4.md`](docs/specs/SPEC-PRECISION-CAD-OBSTACLE-LINK-SLICER-TOOL4.md): Excalidraw / CAD-Grade Interactive Barrier Extruder & Real-Time 3D Link-Slice Previewer upgrade for Tool #4 (3D Obstacles), live 2D/3D link-ray intersection scanning, on-canvas intersection reticles (⊗) with slicing vs overflying badges, Excalidraw draggable handles ([V1], [V2], [✥]), one-click perpendicular link slicer, and auto-height matcher.
- [`SPEC-INTUITIVE-TOOLBOX-RIGHT-PANEL-AND-UX-FINISH.md`](docs/specs/SPEC-INTUITIVE-TOOLBOX-RIGHT-PANEL-AND-UX-FINISH.md): Intuitive human-friendly naming for the 4 Terrain Toolbox tools, spacious right-hand panel inspector docking inside `.detail-viewport` with unobstructed map canvas, toggleable scale division ticks on demand (`#btn-toggle-ruler-ticks`), dynamic step-by-step guidance banner (`#tb-step-guide-banner`), universal Escape key tool exit, and streamlined 2-line HUD callouts.
- [`SPEC-COMPREHENSIVE-51-POINT-UX-POLISH.md`](docs/specs/SPEC-COMPREHENSIVE-51-POINT-UX-POLISH.md): Comprehensive 51-point tactical digital twin UX polish, cross-tab node selection synchronization (`syncNodeDropdowns` + `ntn-node-select`), radar canvas pointer mutual exclusion, 12px toolbox typography, dynamic play/pause and live-return button states, interactive health tallies, and human-first 5QI labels.
- [`SPEC-TACTICAL-AI-NLOS-PATHFINDER-AND-AUTO-REPOSITION.md`](docs/specs/SPEC-TACTICAL-AI-NLOS-PATHFINDER-AND-AUTO-REPOSITION.md): 100% Local, Ultra-Lightweight (<16 KB RAM, <0.25 ms execution) Edge-AI NLoS Link-Recovery Pathfinder & Autonomous Self-Healing Engine featuring DEM Topographic Gradient Pre-Pruning ($\nabla z$), a per-node directional contextual bandit (`EdgeAiQTable`, `Float32Array(256)`), Tobler's Hiking Function biomechanics, on-canvas AI Guidance Vectors with glowing `[★ AI-SAFE]` beacons, and worker-authoritative autonomous squad self-healing.
- [`SPEC-WALKABLE-TERRAIN-PATHFINDER-AND-OBSTACLE-AVOIDANCE.md`](docs/specs/SPEC-WALKABLE-TERRAIN-PATHFINDER-AND-OBSTACLE-AVOIDANCE.md): Edge-AI 100% Step-by-Step Intermediate Terrain Walkability ($\Delta s \le 30\text{ m}$), Unit-Specific Incline Limits ($30^\circ$ Soldier, $18^\circ$ Wheeled MCP), 3D Barrier Footprint Collision Detection, and Multi-Waypoint 2-Segment Lateral Dogleg Detour Routing.
- [`SPEC-TACTICAL-EDGE-AI-COPILOT-AND-SOLDIER-PHONE-UI.md`](docs/specs/SPEC-TACTICAL-EDGE-AI-COPILOT-AND-SOLDIER-PHONE-UI.md): 5 Local Edge-AI Capabilities (Buddy-Relay Mesh, EW Defilade Terrain-Shield, Sky-Shepherd UAV Loiter Shift, LPI/LPD Stealth Power Control, 15s Blackout Countdown) and ATAK Soldier Handheld Phone UI with Turn-by-Turn Compass.
- [`SPEC-AI-PHYSICS-TRUTH-AND-CLOSED-LOOP-EXECUTION.md`](docs/specs/SPEC-AI-PHYSICS-TRUTH-AND-CLOSED-LOOP-EXECUTION.md): Ground Truth Coupling & Authoritative Closed-Loop Edge-AI (Exact Link Budget Parity, 3D Barrier Sky-Ray Blocking, Future-Orbit Arrival Scoring, Worker Closed-Loop Buddy-Relay Packet Delivery, Sky-Shepherd Physical UAV Repositioning, and LPI/LPD Stealth TX Power Control).
- [`SPEC-MASTER-MATHEMATICAL-RIGOR-AUDIT.md`](docs/specs/SPEC-MASTER-MATHEMATICAL-RIGOR-AUDIT.md): Master mathematical, physical, and geodetic rigor audit across all 16 core engines, curved-Earth bulge coordinate invariance, 3D body-frame Euler orientation alignment, ITU-R P.526-15 $T(m,n)$ boundary continuity, and 10-domain verification suite.
- [`SPEC-SOFTWARE-ENGINEERING-MODULARITY-AND-DRY-REFACTOR.md`](docs/specs/SPEC-SOFTWARE-ENGINEERING-MODULARITY-AND-DRY-REFACTOR.md): Software Engineering Modularity, DRY Physics Unification (`rfPropagationMath.ts`), Web Worker Separation of Concerns (`aiCopilotCoordinator.ts`), and TypeScript Static Type-Checked UI Scope Renderers (`scientificScopesRenderer.ts` & `soldierEudRenderer.ts`).
- [`METRICS_PATCH_NOTES.md`](docs/specs/METRICS_PATCH_NOTES.md): Symmetric airtime, throughput accounting, drop classifications, and benchmark provenance logging.

### Work Packages & Lattice Obsidian Foundation (`docs/specs/`)
- [`wp01-ci-quality-gate.md`](docs/specs/wp01-ci-quality-gate.md): WP-01 Continuous Integration & Deployment Quality Gate (`ci.yml` & `deploy-pages.yml`).
- [`wp02-backend-electron-hardening.md`](docs/specs/wp02-backend-electron-hardening.md): WP-02 Backend Security, Concurrency Hardening & Electron Desktop Containment.
- [`wp03-wgs84-ecef-enu-geodesy.md`](docs/specs/wp03-wgs84-ecef-enu-geodesy.md): WP-03 Canonical WGS-84 ECEF / ENU / Vincenty Geodetic Coordinate Engine.
- [`wp04-itur526-multiedge-diffraction.md`](docs/specs/wp04-itur526-multiedge-diffraction.md): WP-04 ITU-R P.526-15 Multi-Edge Diffraction Engine (Bullington & Cascaded Deygout).
- [`wp05-airframe-attitude-and-channel-dynamics.md`](docs/specs/wp05-airframe-attitude-and-channel-dynamics.md): WP-05 Airframe Attitude Dynamics, 3D Coordinate Transforms, Fuselage Shadowing & Time-Correlated Rician-Jakes Fading.
- [`wp06-mac-phy-feedback-dynamics.md`](docs/specs/wp06-mac-phy-feedback-dynamics.md): WP-06 MAC/PHY Feedback Dynamics — Delayed-CQI AMC with OLLA, RTT-Delayed HARQ Chase Combining & Incremental Redundancy, Dynamic TDMA Guard Overhead.
- [`wp07-kinematic-dubins-pathfinder.md`](docs/specs/wp07-kinematic-dubins-pathfinder.md): WP-07 Kinematic Dubins Path Smoothing & 3D Flight Feasibility Engine.
- [`wp08-worker-transferables-and-bounded-replay.md`](docs/specs/wp08-worker-transferables-and-bounded-replay.md): WP-08 Web Worker Zero-Copy Transferables & Bounded Adaptive Replay Buffer Engine.
- [`wp09-dom-xss-safety-and-modular-extraction.md`](docs/specs/wp09-dom-xss-safety-and-modular-extraction.md): WP-09 Reusable DOM/XSS Safety Layer and Pure Worker Modular Decomposition.
- [`wp10-viewshed-parity-and-accessibility-encoding.md`](docs/specs/wp10-viewshed-parity-and-accessibility-encoding.md): WP-10 Viewshed-vs-Live Link Parity Engine & WCAG 2.1 Accessible Status Encoding.
- [`wp11-scientific-benchmarking-rigor.md`](docs/specs/wp11-scientific-benchmarking-rigor.md): WP-11 Scientific Benchmarking Rigor — Deterministic Multi-Seed Monte Carlo, Student-t Confidence Intervals, Welch's t-Test & ITU-R Reference Cross-Validation.
- [`ui01-tactical-workbench-architecture.md`](docs/specs/ui01-tactical-workbench-architecture.md): UI-01 Forensic DOM Contract Audit & Tactical Obsidian Design System Foundation across all 9 workspaces.
- [`ui02-lattice-obsidian-cutover.md`](docs/specs/ui02-lattice-obsidian-cutover.md): UI-02 Atomic Lattice Obsidian C2 Console UI Cutover, Stitch Removal, Zero-Emoji Purge, and MIL-STD Soldier EUD Rebuild.
- [`ui03-canvas-theme-and-stitch-cleanup.md`](docs/specs/ui03-canvas-theme-and-stitch-cleanup.md): UI-03 Unified Canvas Obsidian/CVD Theme, Live Playwright CVD/Air-Gap Checks & Dead Stitch Artifact Cleanup.
- [`ui05-direct-manipulation-toolbox.md`](docs/specs/ui05-direct-manipulation-toolbox.md): UI-05 Frontier 1-Click Direct-Manipulation Terrain Toolbox (Ruler, Probe, Area, Obstacles).

### Frontier Milestones V2-01–V2-04 & Maintenance Fix Specifications (`docs/specs/`)
- [`v2-01-live-hifi-physics-wiring.md`](docs/specs/v2-01-live-hifi-physics-wiring.md) (`V2-01`): Live High-Fidelity Physics switches, curved-Earth geometry ($k = 4/3$), atmospheric gas absorption, and ITU-R P.526 multi-ridge diffraction controls.
- [`v2-02-publication-scientific-dossier.md`](docs/specs/v2-02-publication-scientific-dossier.md) (`V2-02`): Publication-Grade $N=30$ Monte Carlo benchmark dossier, Welch's t-test hypothesis rejection, and IEEE LaTeX table export (`npm run benchmark:ts`).
- [`v2-03-canvas-declutter-and-security.md`](docs/specs/v2-03-canvas-declutter-and-security.md) (`V2-03`): 2D Canvas label de-confliction collision-avoidance layout (`src/ui/canvasLabelPlacer.ts`), sub-microsecond DOM/XSS safety layer, and URL security protocol filtering.
- [`v2-04-parallel-ci-and-release-polish.md`](docs/specs/v2-04-parallel-ci-and-release-polish.md) (`V2-04`): 4× faster bounded parallel verification runner (`run_all_verifications.mjs`), bulletproof CI with explicit `httpx` in `python-verify`, and dedicated 4-viewport Playwright Chromium UX gate.
- [`fix-01-ci-server-electron-hardening.md`](docs/specs/fix-01-ci-server-electron-hardening.md) (`FIX-01`): Green Playwright CI hardening, `server:ts` security parity and dependency fix, and asynchronous PMTiles v3 byte-range serving in Electron.
- [`fix-02-scientific-algorithmic-hardening.md`](docs/specs/fix-02-scientific-algorithmic-hardening.md) (`FIX-02`): Closed-form 2-parameter OLS propagation calibration, exact 2D MANET routing with A2A terrain clearance, and MGRS meridional arc band-boundary recovery with actionable GeoTIFF diagnostics.
