/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Three.js 3D Subsystem — Scene Manager & Viewport Controller (M6.2.1)
 *
 * Implements authoritative Three.js scene graph, WebGLRenderer lifecycle,
 * resize observation, WebGL context loss/restoration handling, and strict
 * single-RAF animation loop management.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  CAMERA_PRESETS,
  CameraPresetConfig,
  GpuBackendType,
  StageViewMode,
  TerrainMeshDataPayload,
  TerrainMeshResolution,
  ThreeRendererConfig,
  ThreeSceneMetrics,
} from './threeTypes';
import {
  APPROVED_SKIRT_BASE_MSL_M,
  buildTacticalDatumGrid,
  buildTerrainGeometrySet,
  computeDynamicSkirtBaseMslM,
} from './terrainBuilder';
import {
  createFastSkirtMaterial,
  createFastTerrainMaterial,
} from './terrainRenderer';
import { isObjectVisibleInHierarchy, TacticalEntityManager } from './tacticalEntityManager';
import { MAX_ACTIVE_GROUND_NODES } from '../../shared/constants';

interface WebGpuRendererLike {
  readonly domElement: HTMLCanvasElement;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  setClearColor?(color: number, alpha?: number): void;
  outputColorSpace?: THREE.ColorSpace;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
  init(): Promise<unknown>;
  readonly info?: { readonly render?: { readonly calls?: number } };
}

interface NavigatorWithGpu {
  readonly gpu?: {
    requestAdapter(options?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<unknown | null>;
  };
}

export class ThreeSceneManager {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly worldGroup: THREE.Group;
  public readonly container: HTMLElement;
  public readonly canvas: HTMLCanvasElement;
  public readonly tacticalEntityManager: TacticalEntityManager;
  public controls: OrbitControls | null = null;
  public isWebGpuAvailable: boolean = false;

  private activeGpuBackend: GpuBackendType = 'webgl2';
  private webgpuRenderer: WebGpuRendererLike | null = null;
  private activeCanvas: HTMLCanvasElement;
  private isDisposed: boolean = false;
  private readonly antialiasEnabled: boolean;
  private readonly maxPixelRatioCap: number;
  private readonly clearColorHex: number;
  private readonly clearAlphaVal: number;
  private readonly onGpuBackendChange?: (backend: GpuBackendType) => void;

  private static readonly DRAG_THRESHOLD_PX: number = 5.0;
  private isPointerDragging: boolean = false;
  private pointerDownPos: { x: number; y: number } | null = null;
  private canvasPointerDownListener: ((e: MouseEvent | PointerEvent) => void) | null = null;
  private canvasPointerMoveListener: ((e: MouseEvent | PointerEvent) => void) | null = null;
  private canvasPointerUpListener: ((e: MouseEvent | PointerEvent) => void) | null = null;
  private canvasWheelListener: ((e: WheelEvent) => void) | null = null;

  private isRunning: boolean = false;
  private isContextLost: boolean = false;
  private viewMode: StageViewMode = '2d';
  private rafId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private windowResizeListener: (() => void) | null = null;
  private raycaster: THREE.Raycaster;
  private canvasClickListener: ((e: MouseEvent) => void) | null = null;
  private webglContextLostListener: ((event: Event) => void) | null = null;
  private webglContextRestoredListener: (() => void) | null = null;

  private lastFrameTimestampMs: number = 0;
  private frameCount: number = 0;
  private currentFps: number = 0;
  private lastFpsCalcTimestampMs: number = 0;
  private currentFrameTimeMs: number = 0;
  private totalRenderCount: number = 0;
  private isSceneDirty: boolean = true;

  // Placeholder root objects
  private placeholderGroup: THREE.Group;

  // Authentic Terrain Geometry & Visualization State (M6.2.2 / M1.6)
  private cachedTerrainData: TerrainMeshDataPayload | null = null;
  private terrainResolution: TerrainMeshResolution = 'fast128';
  private terrainMesh: THREE.Mesh | null = null;
  private skirtMesh: THREE.Mesh | null = null;
  private datumGrid: THREE.Group | null = null;
  private hillshadeTexture: THREE.CanvasTexture | null = null;
  private terrainVisible: boolean = true;
  private datumGridVisible: boolean = true;

  constructor(config: ThreeRendererConfig) {
    this.container = config.container;

    // 1. Initialize Canvas and WebGLRenderer
    if (config.canvas) {
      this.canvas = config.canvas;
    } else {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'three-viewport-canvas';
      this.canvas.style.position = 'absolute';
      this.canvas.style.inset = '0';
      this.canvas.style.width = '100%';
      this.canvas.style.height = '100%';
      this.canvas.style.display = 'block';
      this.container.appendChild(this.canvas);
    }

    this.activeCanvas = this.canvas;
    this.antialiasEnabled = config.antialias ?? false;
    this.maxPixelRatioCap = Math.min(config.maxPixelRatio ?? 1.25, 1.25);
    this.clearColorHex = config.clearColor ?? 0x080c10;
    this.clearAlphaVal = config.clearAlpha ?? 1.0;
    this.onGpuBackendChange = config.onGpuBackendChange;

    const pixelRatio = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, this.maxPixelRatioCap);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: this.antialiasEnabled,
      alpha: false,
      powerPreference: config.powerPreference ?? 'high-performance',
      stencil: false,
    });
    this.renderer.shadowMap.enabled = false;

    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setClearColor(this.clearColorHex, this.clearAlphaVal);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.activeGpuBackend = this.detectInitialGpuBackend();

    // 2. Initialize Scene & Root Camera (Camera is in Three.js root space)
    this.scene = new THREE.Scene();

    const initialWidth = Math.max(10, this.container.clientWidth || 800);
    const initialHeight = Math.max(10, this.container.clientHeight || 600);
    this.camera = new THREE.PerspectiveCamera(45, initialWidth / initialHeight, 100, 2500000);

    // Apply default tactical camera preset
    this.applyCameraPreset(CAMERA_PRESETS.TACTICAL);

    // Initialize interactive OrbitControls for tactical 3D map navigation (M6.2.3-A)
    this.controls = this.createOrbitControls(this.activeCanvas, CAMERA_PRESETS.TACTICAL.target);

    // 3. Initialize worldGroup with approved coordinate rotation: -PI/2 around X
    // Inside worldGroup:
    //   +X = East (m)
    //   +Y = North (m)
    //   +Z = Altitude MSL (m)
    this.worldGroup = new THREE.Group();
    this.worldGroup.name = 'worldGroup';
    this.worldGroup.rotation.x = -Math.PI / 2;
    this.scene.add(this.worldGroup);

    // 4. Lighting setup (Three.js root space)
    const ambientLight = new THREE.AmbientLight(0xdbeafe, 0.65);
    ambientLight.name = 'ambientLight';
    this.scene.add(ambientLight);

    const sunLight = new THREE.DirectionalLight(0xffffff, 1.25);
    sunLight.name = 'sunLight';
    // Sun shining from South-East at high elevation
    sunLight.position.set(50000, 120000, 80000);
    this.scene.add(sunLight);

    // 5. M6.2.3 Tactical 3D Entities Subsystem (ACN, Terminals, Trajectory, Links)
    this.tacticalEntityManager = new TacticalEntityManager();
    this.worldGroup.add(this.tacticalEntityManager.rootGroup);
    this.raycaster = new THREE.Raycaster();

    // 6. M6.2.1 Placeholder visual indicators (NO fake terrain)
    this.placeholderGroup = new THREE.Group();
    this.placeholderGroup.name = 'm621PlaceholderGroup';
    this.setupPlaceholderVisuals();
    this.worldGroup.add(this.placeholderGroup);

    // 7. Setup listeners & observers
    this.setupContextListeners();
    this.setupResizeObservation();
    this.setupPointerListeners();

    // Initial sizing
    this.handleResize(initialWidth, initialHeight);

    // Probe WebGPU asynchronously and upgrade transparently when compatible;
    // falls back automatically to WebGL2 on headless/SwiftShader/WebKitGTK.
    this.checkWebGpuSupport();
  }

  private createOrbitControls(targetCanvas: HTMLCanvasElement, targetVec: THREE.Vector3): OrbitControls | null {
    try {
      const controls = new OrbitControls(this.camera, targetCanvas);
      controls.addEventListener('change', () => {
        this.isSceneDirty = true;
      });
      controls.addEventListener('start', () => {
        this.renderer.setPixelRatio(1.0);
        if (this.webgpuRenderer) {
          this.webgpuRenderer.setPixelRatio(1.0);
        }
        this.isSceneDirty = true;
      });
      controls.addEventListener('end', () => {
        const pr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, this.maxPixelRatioCap);
        this.renderer.setPixelRatio(pr);
        if (this.webgpuRenderer) {
          this.webgpuRenderer.setPixelRatio(pr);
        }
        this.isSceneDirty = true;
      });
      controls.target.copy(targetVec);
      controls.enableDamping = true;
      controls.dampingFactor = 0.05;
      controls.screenSpacePanning = true;
      controls.minDistance = 3000.0;
      controls.maxDistance = 300000.0;
      controls.maxPolarAngle = Math.PI / 2 - 0.05;
      controls.minPolarAngle = 0.05;
      controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN,
      };
      controls.enabled = this.viewMode === '3d';
      controls.update();
      return controls;
    } catch (err) {
      console.warn('[ThreeSceneManager] Failed to initialize OrbitControls:', err);
      return null;
    }
  }

  private setActivePixelRatio(pr: number): void {
    if (this.webgpuRenderer) {
      this.webgpuRenderer.setPixelRatio(pr);
    } else {
      this.renderer.setPixelRatio(pr);
    }
  }

  private detectInitialGpuBackend(): GpuBackendType {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return 'headless';
    }
    try {
      const gl = this.renderer.getContext();
      if (!gl) return 'headless';
      if (typeof gl.getParameter === 'function') {
        const versionStr = String(gl.getParameter(0x1f02) ?? '');
        if (versionStr.includes('Mock')) {
          return 'headless';
        }
      }
      return 'webgl2';
    } catch {
      return 'headless';
    }
  }

  public getActiveGpuBackend(): GpuBackendType {
    return this.activeGpuBackend;
  }

  public hasIncompatibleCustomGlslShaders(): boolean {
    let hasRawGlsl = false;
    this.scene.traverse((obj) => {
      if (hasRawGlsl) return;
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
        const mat = obj.material;
        if (Array.isArray(mat)) {
          for (const m of mat) {
            if (m instanceof THREE.ShaderMaterial || m instanceof THREE.RawShaderMaterial) {
              hasRawGlsl = true;
              break;
            }
          }
        } else if (mat instanceof THREE.ShaderMaterial || mat instanceof THREE.RawShaderMaterial) {
          hasRawGlsl = true;
        }
      }
    });
    return hasRawGlsl;
  }

  /**
   * Constructs explicit non-physical visual orientation aids for M6.2.1.
   * Clearly shows coordinate axes and DEM geographic footprint without generating fake elevation.
   */
  private setupPlaceholderVisuals(): void {
    // Coordinate axes inside worldGroup (+X East in red, +Y North in green, +Z Up in cyan)
    // Length: 25 km axes
    const axisLen = 25000;
    const axesHelper = new THREE.AxesHelper(axisLen);
    axesHelper.name = 'tacticalAxesHelper';
    this.placeholderGroup.add(axesHelper);

    // Demarcation bounding rectangle of authentic Ladakh DEM:
    // X: +/- 91,839.98 m, Y: +/- 110,931.45 m, rendered at base datum Z = 1,700 m MSL
    const halfW = 91839.98;
    const halfH = 110931.45;
    const datumZ = 1700.0;

    const points = [
      new THREE.Vector3(-halfW, -halfH, datumZ),
      new THREE.Vector3(halfW, -halfH, datumZ),
      new THREE.Vector3(halfW, halfH, datumZ),
      new THREE.Vector3(-halfW, halfH, datumZ),
      new THREE.Vector3(-halfW, -halfH, datumZ),
    ];
    const boundaryGeo = new THREE.BufferGeometry().setFromPoints(points);
    const boundaryMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      linewidth: 1.5,
      transparent: true,
      opacity: 0.75,
    });
    const boundaryLine = new THREE.Line(boundaryGeo, boundaryMat);
    boundaryLine.name = 'demFootprintOutline';
    this.placeholderGroup.add(boundaryLine);

    // Origin reticle crosshair at (0, 0, datumZ)
    const crossSize = 10000;
    const crossPoints = [
      new THREE.Vector3(-crossSize, 0, datumZ),
      new THREE.Vector3(crossSize, 0, datumZ),
      new THREE.Vector3(0, -crossSize, datumZ),
      new THREE.Vector3(0, crossSize, datumZ),
    ];
    const crossGeo = new THREE.BufferGeometry().setFromPoints(crossPoints);
    const crossMat = new THREE.LineBasicMaterial({
      color: 0x0ea5e9,
      transparent: true,
      opacity: 0.5,
    });
    const crossSegments = new THREE.LineSegments(crossGeo, crossMat);
    crossSegments.name = 'originCrosshairs';
    this.placeholderGroup.add(crossSegments);
  }

  /**
   * Applies a standard camera preset (position, target, up vector, fov)
   */
  public applyCameraPreset(preset: CameraPresetConfig): void {
    this.camera.position.copy(preset.position);
    this.camera.up.copy(preset.up);
    if (preset.fovDeg !== undefined && preset.fovDeg !== this.camera.fov) {
      this.camera.fov = preset.fovDeg;
    }
    this.camera.lookAt(preset.target);
    this.camera.updateProjectionMatrix();
    this.isSceneDirty = true;
  }

  protected markSceneDirty(): void {
    this.isSceneDirty = true;
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  /**
   * WebGL Context loss and restoration safety
   */
  private setupContextListeners(): void {
    this.webglContextLostListener = (event: Event) => {
      event.preventDefault();
      console.warn('[ThreeSceneManager] WebGL context lost. Halting render loop.');
      this.isContextLost = true;
      this.stopAnimationLoop();
    };

    this.webglContextRestoredListener = () => {
      console.log('[ThreeSceneManager] WebGL context restored. Re-syncing state.');
      this.isContextLost = false;
      this.isSceneDirty = true;
      this.handleResize();
      if (this.viewMode === '3d') {
        this.startAnimationLoop();
      }
    };

    this.canvas.addEventListener('webglcontextlost', this.webglContextLostListener, false);
    this.canvas.addEventListener('webglcontextrestored', this.webglContextRestoredListener, false);
  }

  /**
   * Resize observation setup
   */
  private setupResizeObservation(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === this.container) {
            const { width, height } = entry.contentRect;
            if (width > 0 && height > 0) {
              this.handleResize(width, height);
            }
          }
        }
      });
      this.resizeObserver.observe(this.container);
    }

    if (typeof window !== 'undefined') {
      this.windowResizeListener = () => {
        if (this.container.clientWidth > 0 && this.container.clientHeight > 0) {
          this.handleResize(this.container.clientWidth, this.container.clientHeight);
        }
      };
      window.addEventListener('resize', this.windowResizeListener, { passive: true });
    }
  }

  /**
   * Pointer interaction setup for 3D camera controls and node selection.
   * Differentiates drags (orbit/pan) from genuine clicks (terminal selection)
   * using an explicit 5 px movement threshold.
   */
  private detachPointerListenersFrom(targetCanvas: HTMLCanvasElement): void {
    const doc = targetCanvas?.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc && typeof doc.removeEventListener === 'function') {
      if (this.canvasPointerMoveListener) {
        doc.removeEventListener('pointermove', this.canvasPointerMoveListener);
        doc.removeEventListener('mousemove', this.canvasPointerMoveListener);
      }
      if (this.canvasPointerUpListener) {
        doc.removeEventListener('pointerup', this.canvasPointerUpListener);
        doc.removeEventListener('mouseup', this.canvasPointerUpListener);
      }
    }
    if (targetCanvas && typeof targetCanvas.removeEventListener === 'function') {
      if (this.canvasClickListener) {
        targetCanvas.removeEventListener('click', this.canvasClickListener);
      }
      if (this.canvasPointerDownListener) {
        targetCanvas.removeEventListener('pointerdown', this.canvasPointerDownListener);
        targetCanvas.removeEventListener('mousedown', this.canvasPointerDownListener);
      }
      if (this.canvasPointerMoveListener) {
        targetCanvas.removeEventListener('pointermove', this.canvasPointerMoveListener);
        targetCanvas.removeEventListener('mousemove', this.canvasPointerMoveListener);
      }
      if (this.canvasPointerUpListener) {
        targetCanvas.removeEventListener('pointerup', this.canvasPointerUpListener);
        targetCanvas.removeEventListener('mouseup', this.canvasPointerUpListener);
      }
      if (this.canvasWheelListener) {
        targetCanvas.removeEventListener('wheel', this.canvasWheelListener);
      }
    }
  }

  private setupPointerListeners(targetCanvas: HTMLCanvasElement = this.activeCanvas): void {
    if (targetCanvas && typeof targetCanvas.addEventListener === 'function') {
      this.canvasPointerDownListener = (e: MouseEvent | PointerEvent) => {
        this.pointerDownPos = { x: e.clientX, y: e.clientY };
        this.isPointerDragging = false;
      };

      this.canvasPointerMoveListener = (e: MouseEvent | PointerEvent) => {
        if (this.pointerDownPos) {
          const dx = e.clientX - this.pointerDownPos.x;
          const dy = e.clientY - this.pointerDownPos.y;
          if (Math.hypot(dx, dy) >= ThreeSceneManager.DRAG_THRESHOLD_PX) {
            this.isPointerDragging = true;
            this.renderer.setPixelRatio(1.0);
            if (this.webgpuRenderer) {
              this.webgpuRenderer.setPixelRatio(1.0);
            }
          }
        }
      };

      this.canvasPointerUpListener = (_e: MouseEvent | PointerEvent) => {
        if (this.isPointerDragging) {
          const pr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, this.maxPixelRatioCap);
          this.renderer.setPixelRatio(pr);
          if (this.webgpuRenderer) {
            this.webgpuRenderer.setPixelRatio(pr);
          }
        }
        this.pointerDownPos = null;
      };

      this.canvasWheelListener = (_e: WheelEvent) => {
        this.isPointerDragging = true;
      };

      this.canvasClickListener = (e: MouseEvent) => {
        if (this.viewMode !== '3d') return;
        if (this.isPointerDragging) {
          // Camera orbit/pan drag or wheel zoom occurred; suppress terminal picking
          this.isPointerDragging = false;
          return;
        }
        const rect = this.activeCanvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        this.handlePointerClick(ndcX, ndcY);
      };

      targetCanvas.addEventListener('pointerdown', this.canvasPointerDownListener);
      targetCanvas.addEventListener('pointermove', this.canvasPointerMoveListener);
      targetCanvas.addEventListener('pointerup', this.canvasPointerUpListener);
      targetCanvas.addEventListener('mousedown', this.canvasPointerDownListener);
      targetCanvas.addEventListener('mousemove', this.canvasPointerMoveListener);
      targetCanvas.addEventListener('mouseup', this.canvasPointerUpListener);
      targetCanvas.addEventListener('wheel', this.canvasWheelListener, { passive: true });
      targetCanvas.addEventListener('click', this.canvasClickListener);

      const doc = targetCanvas.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('pointermove', this.canvasPointerMoveListener);
        doc.addEventListener('pointerup', this.canvasPointerUpListener);
        doc.addEventListener('mousemove', this.canvasPointerMoveListener);
        doc.addEventListener('mouseup', this.canvasPointerUpListener);
      }
    }
  }

  public isDragging(): boolean {
    return this.isPointerDragging;
  }

  public getControls(): OrbitControls | null {
    return this.controls;
  }

  /**
   * Resets the 3D camera to the tactical overview or specified preset,
   * synchronizing OrbitControls target and camera matrix.
   */
  public resetCamera(preset: CameraPresetConfig = CAMERA_PRESETS.TACTICAL): void {
    this.applyCameraPreset(preset);
    if (this.controls) {
      this.controls.target.copy(preset.target);
      this.controls.update();
    }
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  /**
   * Centers the 3D camera and OrbitControls target on specific terrain bounds.
   */
  public centerOnBounds(bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minElevationM?: number;
    maxElevationM?: number;
  }): void {
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    const spanX = Math.max(1000, bounds.maxX - bounds.minX);
    const spanY = Math.max(1000, bounds.maxY - bounds.minY);
    const midElev = ((bounds.minElevationM ?? 0) + (bounds.maxElevationM ?? 5000)) / 2;

    const aspect = Math.max(0.1, this.camera.aspect || 1.0);
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const tanHalfFov = Math.tan(fovRad / 2);

    // Calculate view distance to comfortably fit both X and Y with 20% margin
    const distForY = (spanY * 0.6) / tanHalfFov;
    const distForX = (spanX * 0.6) / (tanHalfFov * aspect);
    const viewDist = Math.max(distForX, distForY, 25000);

    // Position camera south of center at ~30 deg pitch
    const pitchRad = (30 * Math.PI) / 180;
    const distY = Math.max(20000, viewDist * Math.sin(pitchRad));
    const distZ = Math.max(30000, viewDist * Math.cos(pitchRad));

    const target = new THREE.Vector3(cx, midElev, -cy);
    const position = new THREE.Vector3(cx, midElev + distY, -cy + distZ);

    this.camera.position.copy(position);
    this.camera.lookAt(target);
    if (this.controls) {
      this.controls.target.copy(target);
      this.controls.update();
    }
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  public handlePointerClick(ndcX: number, ndcY: number): number | null {
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const targets = this.tacticalEntityManager.getSelectableObjects();
    const candidateObjects: THREE.Object3D[] = targets.filter(isObjectVisibleInHierarchy);
    for (let i = 0; i < candidateObjects.length; i++) {
      if ((candidateObjects[i] as THREE.InstancedMesh).isInstancedMesh) {
        candidateObjects[i].updateWorldMatrix(true, false);
      }
    }
    if (this.terrainMesh && this.terrainMesh.visible && isObjectVisibleInHierarchy(this.terrainMesh)) {
      candidateObjects.push(this.terrainMesh);
    }

    const hits = this.raycaster.intersectObjects(candidateObjects, false);
    if (hits.length === 0) return null;

    // Find nearest target hit that is visible in hierarchy and represents ACN or terminal (including InstancedMesh)
    const nearestTargetHit = hits.find(
      (h) =>
        isObjectVisibleInHierarchy(h.object) &&
        this.tacticalEntityManager.resolveNodeIdFromHit(h) !== null
    );
    if (!nearestTargetHit) {
      // Ray intersected terrain or non-terminal objects; never select terrain
      return null;
    }

    const nearestTerrainHit = hits.find((h) => h.object === this.terrainMesh);
    if (nearestTerrainHit && nearestTerrainHit.distance < nearestTargetHit.distance) {
      // Intervening mountain ridge is closer to camera along ray -> terminal is occluded
      return null;
    }

    const resolvedId = this.tacticalEntityManager.resolveNodeIdFromHit(nearestTargetHit);
    if (resolvedId === -1) {
      this.tacticalEntityManager.triggerNodeSelected(-1);
      return -1;
    }

    if (typeof resolvedId === 'number' && resolvedId >= 0 && resolvedId < MAX_ACTIVE_GROUND_NODES) {
      if (this.tacticalEntityManager.isNodeContactOccluded(resolvedId)) {
        return null;
      }
      this.tacticalEntityManager.triggerNodeSelected(resolvedId);
      return resolvedId;
    }
    return null;
  }

  /**
   * Ingests 50 Hz frame telemetry from worker and updates all 3D tactical entities
   */
  public updateTelemetry(frame: any): void {
    this.tacticalEntityManager.updateFromTelemetry(frame);
    this.isSceneDirty = true;
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  public setSelectedNode(nodeId: number): void {
    this.tacticalEntityManager.setSelectedNode(nodeId);
    this.isSceneDirty = true;
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  public onNodeSelected(callback: (nodeId: number) => void): void {
    this.tacticalEntityManager.onNodeSelected(callback);
  }

  public get acnSectorGroup(): THREE.Group {
    return this.tacticalEntityManager.acnSectorGroup;
  }

  public get relayMastMesh(): THREE.Mesh {
    return this.tacticalEntityManager.relayMastMesh;
  }

  public get relayBackhaulLine(): THREE.Line {
    return this.tacticalEntityManager.relayBackhaulLine;
  }

  public get jammerMesh(): THREE.Mesh {
    return this.tacticalEntityManager.jammerMesh;
  }

  public get jammerRayLine(): THREE.Line {
    return this.tacticalEntityManager.jammerRayLine;
  }

  /**
   * Synchronizes 3D scene group and terrain/grid visibility with the MapLayerRegistry.
   */
  public applyLayerVisibility(visibility: {
    readonly baseTerrain?: boolean;
    readonly datumGrid?: boolean;
    readonly acn?: boolean;
    readonly groundNodes?: boolean;
    readonly labels?: boolean;
    readonly trajectory?: boolean;
    readonly links?: boolean;
    readonly transmissions?: boolean;
    readonly sectors?: boolean;
    readonly relay?: boolean;
    readonly jammer?: boolean;
  }): void {
    if (visibility.baseTerrain !== undefined) {
      this.terrainVisible = visibility.baseTerrain;
      if (this.terrainMesh) this.terrainMesh.visible = this.terrainVisible;
      if (this.skirtMesh) this.skirtMesh.visible = this.terrainVisible;
    }
    if (visibility.datumGrid !== undefined) {
      this.datumGridVisible = visibility.datumGrid;
      if (this.datumGrid) this.datumGrid.visible = this.datumGridVisible;
    }
    this.tacticalEntityManager.applyLayerVisibility({
      acn: visibility.acn,
      groundNodes: visibility.groundNodes,
      labels: visibility.labels,
      trajectory: visibility.trajectory,
      links: visibility.links,
      transmissions: visibility.transmissions,
    });
    this.isSceneDirty = true;
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  /**
   * Handles container resize and adjusts camera aspect and WebGL viewport
   */
  public handleResize(width?: number, height?: number): void {
    const w = width ?? this.container.clientWidth;
    const h = height ?? this.container.clientHeight;

    if (w <= 0 || h <= 0) return;

    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.webgpuRenderer) {
      this.webgpuRenderer.setSize(w, h, false);
    } else {
      this.renderer.setSize(w, h, false);
    }
    this.isSceneDirty = true;

    // If active in 3D, trigger a render frame immediately
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  /**
   * Switches view between '2d' and '3d'.
   * When switching to '2d', Three.js render loop is stopped completely (0% CPU/GPU overhead).
   * When switching to '3d', container is unhidden, resized, and render loop starts cleanly without duplicates.
   */
  public setViewMode(mode: StageViewMode): void {
    if (this.viewMode === mode) return;

    this.viewMode = mode;

    if (mode === '3d') {
      this.container.style.display = 'block';
      this.container.setAttribute('aria-hidden', 'false');
      if (this.controls) {
        this.controls.enabled = true;
      }
      this.handleResize();
      this.startAnimationLoop();
    } else {
      if (this.controls) {
        this.controls.enabled = false;
      }
      this.stopAnimationLoop();
      this.container.style.display = 'none';
      this.container.setAttribute('aria-hidden', 'true');
    }
  }

  public getViewMode(): StageViewMode {
    return this.viewMode;
  }

  /**
   * Starts the single authoritative animation loop.
   * Guarantees no duplicate RAF loops can run simultaneously.
   */
  public startAnimationLoop(): void {
    if (this.isRunning || this.isContextLost) return;

    this.isRunning = true;
    this.lastFrameTimestampMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastFpsCalcTimestampMs = this.lastFrameTimestampMs;
    this.frameCount = 0;

    const tick = (timestampMs: number) => {
      if (!this.isRunning) {
        this.rafId = null;
        return;
      }

      this.currentFrameTimeMs = timestampMs - this.lastFrameTimestampMs;
      this.lastFrameTimestampMs = timestampMs;

      // Track FPS rolling calculation
      this.frameCount++;
      const timeSinceLastFps = timestampMs - this.lastFpsCalcTimestampMs;
      if (timeSinceLastFps >= 1000) {
        this.currentFps = Math.round((this.frameCount * 1000.0) / timeSinceLastFps);
        this.frameCount = 0;
        this.lastFpsCalcTimestampMs = timestampMs;
      }

      // Update interactive camera controls with damping
      const controlsMoved = Boolean(this.controls && this.controls.enabled && this.controls.update());
      if (controlsMoved) {
        this.isSceneDirty = true;
      }

      // Execute render on demand
      if (this.isSceneDirty) {
        this.render();
        this.isSceneDirty = false;
      }

      // Schedule next frame
      if (typeof requestAnimationFrame !== 'undefined') {
        this.rafId = requestAnimationFrame(tick);
      }
    };

    if (typeof requestAnimationFrame !== 'undefined') {
      this.rafId = requestAnimationFrame(tick);
    }
  }

  /**
   * Stops the animation loop completely, eliminating idle CPU and GPU load.
   */
  public stopAnimationLoop(): void {
    this.isRunning = false;
    if (this.rafId !== null) {
      if (typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(this.rafId);
      }
      this.rafId = null;
    }
  }

  /**
   * Executes a single render pass
   */
  public render(): void {
    if (this.isContextLost) return;
    const w = Math.max(10, this.container.clientWidth || 800);
    const h = Math.max(10, this.container.clientHeight || 600);
    if (this.tacticalEntityManager) {
      this.tacticalEntityManager.updateLOD(this.camera, w, h, this.terrainMesh ?? undefined);
    }
    if (this.webgpuRenderer) {
      this.webgpuRenderer.render(this.scene, this.camera);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
    this.totalRenderCount++;
  }

  /**
   * Telemetry and performance metrics
   */
  public getMetrics(): ThreeSceneMetrics {
    const groundChildren = this.tacticalEntityManager?.groundNodesGroup?.children;
    let entityCount = 17; // Fallback before first frame (1 ACN + 16 Ground Terminals)
    if (groundChildren && groundChildren.length > 0) {
      let activeGroundCount = 0;
      for (let i = 0; i < groundChildren.length; i++) {
        if (groundChildren[i].visible) activeGroundCount++;
      }
      entityCount = activeGroundCount + 1;
    }

    const activeDrawCalls = this.webgpuRenderer
      ? (this.webgpuRenderer.info?.render?.calls ?? 0)
      : (this.renderer?.info?.render?.calls ?? 0);

    return {
      fps: this.currentFps,
      frameTimeMs: this.currentFrameTimeMs,
      renderCount: this.totalRenderCount,
      isRunning: this.isRunning,
      isContextLost: this.isContextLost,
      viewMode: this.viewMode,
      gpuBackend: this.activeGpuBackend,
      terrainResolution: this.terrainResolution,
      terrainVertexCount: this.terrainMesh?.geometry.getAttribute('position')?.count ?? 0,
      terrainTriangleCount: this.terrainMesh?.geometry.getIndex()
        ? this.terrainMesh.geometry.getIndex()!.count / 3
        : 0,
      drawCalls: activeDrawCalls,
      entityCount,
    };
  }

  /**
   * Ingests DEM mesh data from the worker, caches it, and constructs 3D terrain geometry.
   * Cached statically; does NOT re-allocate on per-frame telemetry.
   */
  public loadTerrainMeshData(data: TerrainMeshDataPayload): void {
    this.cachedTerrainData = data;
    this.rebuildTerrain();
  }

  public setTerrainResolution(resolution: TerrainMeshResolution): void {
    if (this.terrainResolution === resolution) return;
    this.terrainResolution = resolution;
    if (this.cachedTerrainData) {
      this.rebuildTerrain();
    }
  }

  public getTerrainResolution(): TerrainMeshResolution {
    return this.terrainResolution;
  }

  public getCachedTerrainData(): TerrainMeshDataPayload | null {
    return this.cachedTerrainData;
  }

  public getTerrainMesh(): THREE.Mesh | null {
    return this.terrainMesh;
  }

  /**
   * Applies the authentic hillshade raster from the worker onto the 3D terrain surface.
   */
  public setHillshadeCanvas(canvas: HTMLCanvasElement): void {
    if (!canvas) return;
    if (this.hillshadeTexture) {
      this.hillshadeTexture.dispose();
      this.hillshadeTexture = null;
    }

    try {
      this.hillshadeTexture = new THREE.CanvasTexture(canvas);
      this.hillshadeTexture.colorSpace = THREE.SRGBColorSpace;
      this.hillshadeTexture.magFilter = THREE.LinearFilter;
      this.hillshadeTexture.minFilter = THREE.LinearMipmapLinearFilter;
      this.hillshadeTexture.generateMipmaps = true;

      if (this.terrainMesh && (
        this.terrainMesh.material instanceof THREE.MeshLambertMaterial ||
        this.terrainMesh.material instanceof THREE.MeshBasicMaterial ||
        this.terrainMesh.material instanceof THREE.MeshStandardMaterial
      )) {
        (this.terrainMesh.material as any).map = this.hillshadeTexture;
        (this.terrainMesh.material as any).color.setHex(0xffffff);
        this.terrainMesh.material.needsUpdate = true;
      }
      this.isSceneDirty = true;
    } catch (err) {
      console.warn('[ThreeSceneManager] Failed to bind hillshade texture to 3D terrain:', err);
    }
  }

  /**
   * Probes for WebGPU hardware adapter availability asynchronously and upgrades
   * from WebGL2 to WebGPURenderer when supported and scene materials are compatible.
   * Transparently retains WebGL2 fallback on SwiftShader, WebKitGTK, or headless runtimes.
   */
  private checkWebGpuSupport(): void {
    const nav = typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorWithGpu) : null;
    if (
      !nav ||
      !('gpu' in nav) ||
      !nav.gpu ||
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      this.activeGpuBackend === 'headless'
    ) {
      this.isWebGpuAvailable = false;
      this.updateEngineHudBadge();
      return;
    }

    void this.tryUpgradeToWebGpu(nav);
  }

  private async tryUpgradeToWebGpu(nav: NavigatorWithGpu): Promise<void> {
    let candidateRenderer: WebGpuRendererLike | null = null;
    try {
      const adapter = await nav.gpu?.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter || this.isDisposed || this.hasIncompatibleCustomGlslShaders()) {
        this.isWebGpuAvailable = false;
        this.updateEngineHudBadge();
        return;
      }

      const webgpuMod = await import('three/webgpu');
      if (this.isDisposed || !webgpuMod?.WebGPURenderer) {
        return;
      }

      const gpuRenderer = new webgpuMod.WebGPURenderer({
        antialias: this.antialiasEnabled,
        powerPreference: 'high-performance',
      }) as unknown as WebGpuRendererLike;
      candidateRenderer = gpuRenderer;

      const pixelRatio = Math.min(window.devicePixelRatio || 1, this.maxPixelRatioCap);
      const w = Math.max(10, this.container.clientWidth || 800);
      const h = Math.max(10, this.container.clientHeight || 600);
      gpuRenderer.setPixelRatio(pixelRatio);
      gpuRenderer.setSize(w, h, false);
      gpuRenderer.setClearColor?.(this.clearColorHex, this.clearAlphaVal);
      if ('outputColorSpace' in gpuRenderer) {
        gpuRenderer.outputColorSpace = THREE.SRGBColorSpace;
      }

      await gpuRenderer.init();

      if (this.isDisposed || this.hasIncompatibleCustomGlslShaders()) {
        gpuRenderer.dispose();
        return;
      }

      const gpuCanvas = gpuRenderer.domElement;
      if (!gpuCanvas || !this.container) {
        gpuRenderer.dispose();
        return;
      }

      // Preserve canvas styling and DOM placement while keeping original canvas restorable on dispose
      gpuCanvas.className = this.canvas.className || 'three-viewport-canvas';
      gpuCanvas.style.position = 'absolute';
      gpuCanvas.style.inset = '0';
      gpuCanvas.style.width = '100%';
      gpuCanvas.style.height = '100%';
      gpuCanvas.style.display = 'block';

      const prevTarget = this.controls ? this.controls.target.clone() : CAMERA_PRESETS.TACTICAL.target.clone();
      this.detachPointerListenersFrom(this.activeCanvas);
      if (this.controls) {
        this.controls.dispose();
        this.controls = null;
      }

      this.canvas.style.display = 'none';
      this.container.appendChild(gpuCanvas);
      this.activeCanvas = gpuCanvas;
      this.webgpuRenderer = gpuRenderer;
      this.activeGpuBackend = 'webgpu';
      this.isWebGpuAvailable = true;

      this.controls = this.createOrbitControls(this.activeCanvas, prevTarget);
      this.setupPointerListeners(this.activeCanvas);
      this.isSceneDirty = true;
      this.updateEngineHudBadge();
      this.onGpuBackendChange?.('webgpu');

      if (this.viewMode === '3d' && !this.isContextLost) {
        this.render();
      }
    } catch {
      if (candidateRenderer && candidateRenderer !== this.webgpuRenderer) {
        try {
          candidateRenderer.dispose();
        } catch {
          // Ignore teardown error from failed WebGPU init
        }
      }
      this.isWebGpuAvailable = false;
      this.updateEngineHudBadge();
    }
  }

  /**
   * Updates HUD status badge with active GPU backend and zero-overdraw indicator.
   */
  public updateEngineHudBadge(): void {
    if (typeof document === 'undefined') return;
    const statusText = document.getElementById('three-terrain-status-text');
    if (statusText) {
      const modeText = this.cachedTerrainData?.terrainMode === 'real' ? 'REAL DEM' : 'SYNTHETIC';
      const accel = this.activeGpuBackend === 'webgpu'
        ? 'WebGPU Renderer / InstancedMesh (60 FPS)'
        : this.activeGpuBackend === 'headless'
          ? 'Headless / Zero-Overdraw'
          : 'WebGL2 Fallback / InstancedMesh (60 FPS)';
      statusText.textContent = `3D ENGINE: ${accel} · ${modeText}`;
    }
  }

  /**
   * Safely disposes active terrain geometry, skirts, and datum grids without touching other scene objects.
   */
  public disposeTerrain(): void {
    if (this.terrainMesh) {
      this.worldGroup.remove(this.terrainMesh);
      this.terrainMesh.geometry.dispose();
      if (this.terrainMesh.material instanceof THREE.Material) {
        this.terrainMesh.material.dispose();
      }
      this.terrainMesh = null;
    }

    if (this.skirtMesh) {
      this.worldGroup.remove(this.skirtMesh);
      this.skirtMesh.geometry.dispose();
      if (this.skirtMesh.material instanceof THREE.Material) {
        this.skirtMesh.material.dispose();
      }
      this.skirtMesh = null;
    }

    if (this.datumGrid) {
      this.worldGroup.remove(this.datumGrid);
      this.datumGrid.traverse((obj) => {
        if (obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
          obj.geometry.dispose();
          if (obj.material instanceof THREE.Material) {
            obj.material.dispose();
          }
        } else if (obj instanceof THREE.Sprite) {
          if (obj.material.map) {
            obj.material.map.dispose();
          }
          obj.material.dispose();
        }
      });
      this.datumGrid = null;
    }

    if (this.tacticalEntityManager) {
      this.tacticalEntityManager.invalidateOcclusionCache();
    }
  }

  /**
   * Reconstructs 3D terrain mesh, perimeter skirts, and datum grid from cached data.
   * Zero per-frame lighting shader cost: Uses pre-baked vertex-color/hillshade shading
   * via lightweight Lambert material, eliminating expensive PBR passes.
   */
  private rebuildTerrain(): void {
    if (!this.cachedTerrainData) return;

    this.disposeTerrain();

    // Hide M6.2.1 placeholder group now that authentic terrain is loaded
    this.placeholderGroup.visible = false;

    // 1. Build terrain geometry set (native 512 or balanced 256)
    const set = buildTerrainGeometrySet(this.cachedTerrainData, this.terrainResolution);

    // 2. Terrain mesh material with pre-baked hillshade shading (zero-overhead unlit/Lambert)
    const terrainMaterial = createFastTerrainMaterial(this.hillshadeTexture);

    this.terrainMesh = new THREE.Mesh(set.meshGeometry, terrainMaterial);
    this.terrainMesh.name = `terrainMesh_${this.terrainResolution}`;
    this.terrainMesh.visible = this.terrainVisible;
    this.worldGroup.add(this.terrainMesh);

    // 3. Perimeter skirts (real DEM only down to 1,700m MSL)
    if (set.skirtGeometry) {
      const skirtMaterial = createFastSkirtMaterial();

      this.skirtMesh = new THREE.Mesh(set.skirtGeometry, skirtMaterial);
      this.skirtMesh.name = `terrainSkirt_${this.terrainResolution}`;
      this.skirtMesh.visible = this.terrainVisible;
      this.worldGroup.add(this.skirtMesh);
    }

    // 4. Abstract tactical datum grid covering 1,200 km theater at adaptive terrain base MSL
    const dynamicDatumZ = computeDynamicSkirtBaseMslM(this.cachedTerrainData.minElevationM);
    const footprintOutline = this.placeholderGroup.getObjectByName('demFootprintOutline');
    if (footprintOutline instanceof THREE.Line && this.cachedTerrainData.bounds) {
      const b = this.cachedTerrainData.bounds;
      const posAttr = footprintOutline.geometry.getAttribute('position');
      if (posAttr instanceof THREE.BufferAttribute && posAttr.count >= 5) {
        posAttr.setXYZ(0, b.minX, b.minY, dynamicDatumZ);
        posAttr.setXYZ(1, b.maxX, b.minY, dynamicDatumZ);
        posAttr.setXYZ(2, b.maxX, b.maxY, dynamicDatumZ);
        posAttr.setXYZ(3, b.minX, b.maxY, dynamicDatumZ);
        posAttr.setXYZ(4, b.minX, b.minY, dynamicDatumZ);
        posAttr.needsUpdate = true;
      }
    }
    this.datumGrid = buildTacticalDatumGrid(
      dynamicDatumZ,
      600000.0,
      this.cachedTerrainData.bounds
    );
    this.datumGrid.visible = this.datumGridVisible;
    this.worldGroup.add(this.datumGrid);
    this.isSceneDirty = true;

    // If 3D is active, trigger an immediate render
    if (this.viewMode === '3d' && !this.isRunning && !this.isContextLost) {
      this.render();
    }
  }

  /**
   * Disposes all Three.js GPU resources, event listeners, and observers cleanly.
   */
  public dispose(): void {
    this.isDisposed = true;
    this.stopAnimationLoop();
    this.disposeTerrain();

    if (this.controls) {
      this.controls.dispose();
      this.controls = null;
    }

    this.detachPointerListenersFrom(this.activeCanvas);
    if (this.activeCanvas !== this.canvas) {
      this.detachPointerListenersFrom(this.canvas);
    }
    this.canvasClickListener = null;
    this.canvasPointerDownListener = null;
    this.canvasPointerMoveListener = null;
    this.canvasPointerUpListener = null;
    this.canvasWheelListener = null;

    if (this.canvas && typeof this.canvas.removeEventListener === 'function') {
      if (this.webglContextLostListener) {
        this.canvas.removeEventListener('webglcontextlost', this.webglContextLostListener, false);
        this.webglContextLostListener = null;
      }
      if (this.webglContextRestoredListener) {
        this.canvas.removeEventListener('webglcontextrestored', this.webglContextRestoredListener, false);
        this.webglContextRestoredListener = null;
      }
    }

    if (this.tacticalEntityManager) {
      this.tacticalEntityManager.dispose();
    }

    if (this.hillshadeTexture) {
      this.hillshadeTexture.dispose();
      this.hillshadeTexture = null;
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    if (this.windowResizeListener && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.windowResizeListener);
      this.windowResizeListener = null;
    }

    // Traverse and dispose geometries, materials, and textures
    const disposeMaterialAndMap = (mat: THREE.Material): void => {
      const tex = (mat as THREE.Material & { map?: THREE.Texture | null }).map;
      if (tex) {
        tex.dispose();
      }
      mat.dispose();
    };

    this.scene.traverse((object) => {
      if (object instanceof THREE.Sprite) {
        if (object.material) {
          disposeMaterialAndMap(object.material);
        }
        return;
      }
      if (!(object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.LineSegments || object instanceof THREE.Points)) {
        return;
      }

      if (object.geometry) {
        object.geometry.dispose();
      }

      if (object.material) {
        if (Array.isArray(object.material)) {
          object.material.forEach((mat) => disposeMaterialAndMap(mat));
        } else {
          disposeMaterialAndMap(object.material);
        }
      }
    });

    if (this.webgpuRenderer) {
      const gpuDom = this.webgpuRenderer.domElement;
      try {
        this.webgpuRenderer.dispose();
      } catch {
        // Ignore disposal error
      }
      if (gpuDom && gpuDom !== this.canvas && gpuDom.parentElement) {
        gpuDom.remove();
      }
      this.webgpuRenderer = null;
      this.canvas.style.display = 'block';
    }

    this.renderer.dispose();
    if (this.canvas.parentElement && !this.container.contains(this.canvas)) {
      this.canvas.remove();
    }
  }
}

