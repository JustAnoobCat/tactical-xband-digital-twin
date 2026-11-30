// Terrain DEM upload (HGT/GeoTIFF/Heightmap), folder catalog mosaic & offline mission pack store
import type { AppContext } from './appContext.ts';
import type { TerrainBoundsLike } from './windowBindings.d.ts';
import { parseHgtBuffer, decodeHgtBuffer, HGT_METERS_PER_DEG_LAT } from '../core/hgtParser.ts';
import {
  buildTileCatalog,
  clusterNeighbouringTiles,
  selectActivePatch,
  decodeAndStitchPatchAsync,
  computeMetersPerDegLon,
} from '../core/hgtMosaic.ts';
import type {
  DecodedTile,
  PatchSelection,
  SrtmCatalogTile,
  StitchedMosaicResult,
  TileCluster,
} from '../core/hgtMosaic.ts';
import { inferPackKind } from '../core/offlineMissionPackStore.ts';
import type { OfflineMissionPackKind } from '../core/offlineMissionPackStore.ts';
import { escapeHtml } from '../ui/domSafety.ts';
import { BIOME_DEM_METADATA, REAL_LADAKH_DEM_METADATA } from '../core/terrain.ts';
import type { DemGeographicMetadata } from '../core/terrain.ts';
import { parseGeoTiffDem } from '../core/militaryGisEngine.ts';
import {
  loadPmtilesFromFile,
  loadPmtilesFromUrl,
  type OfflinePmtilesSourceInfo,
} from '../core/offlineWorldBasemap.ts';
import {
  enumerateTilesForBbox,
  getOfflineCachedTileStats,
  clearOfflineCachedTiles,
  downloadOfflineRegionTiles,
  type BoundingBox,
} from '../core/offlineTileDownloader.ts';

export function initTerrainUploadController(ctx: AppContext): void {
  const { state, engines, canvases, dom, actions } = ctx;
  const { $, setText } = dom;
  const { mainTerrainEngine, terrainTopViewport, tileCache, offlinePackStore } = engines;
  const { radarCanvas, terrainCanvas } = canvases;

  let currentCatalog: SrtmCatalogTile[] = [];
  let currentClusters: TileCluster[] = [];
  let activePatchSelection: PatchSelection | null = null;
  let activeHgtAbortController: AbortController | null = null;

  function setCustomDemControlsState({ loading = false, loaded = false }: { loading?: boolean; loaded?: boolean } = {}): void {
    const btnCancel = $('btn-cancel-hgt-load');
    const btnUnload = $('btn-unload-custom-dem');
    if (btnCancel) btnCancel.hidden = !loading;
    if (btnUnload) btnUnload.hidden = !loaded;
    actions.syncTheaterScenarioCard?.();
  }

  function sendCustomDemZeroCopy(elevations: Float32Array, metadata: DemGeographicMetadata): void {
    const transferable = new Float32Array(elevations);
    actions.sendCommand(
      {
        type: 'LOAD_CUSTOM_DEM',
        elevations: transferable,
        metadata,
      },
      [transferable.buffer]
    );
    setCustomDemControlsState({ loading: false, loaded: true });
  }

  function resetTerrainFileInputs(): void {
    const fileEl = $<HTMLInputElement>('terrainFileInput');
    const folderEl = $<HTMLInputElement>('terrainFolderInput');
    if (fileEl) fileEl.value = '';
    if (folderEl) folderEl.value = '';
  }

  function invokeTauriOfflineIpc(cmd: string, args: Record<string, unknown>): Promise<unknown> | null {
    const tauriInvoke = window?.__TAURI_INTERNALS__?.invoke;
    if (typeof tauriInvoke === 'function') {
      return tauriInvoke(cmd, args);
    }
    return null;
  }

  async function persistOfflinePack(
    name: string,
    kind: OfflineMissionPackKind,
    bufferOrBytes: ArrayBuffer | Uint8Array
  ): Promise<void> {
    try {
      const bytes = bufferOrBytes instanceof Uint8Array ? bufferOrBytes : new Uint8Array(bufferOrBytes);
      if (bytes.byteLength <= 64 * 1024 * 1024) {
        await offlinePackStore.savePack(name, kind, bytes);
        const tauriPromise = invokeTauriOfflineIpc('save_offline_tile', { name, bytes: Array.from(bytes) });
        if (tauriPromise) {
          await tauriPromise.catch(() => {});
        }
        await refreshOfflinePackList();
      }
    } catch {
      // Non-fatal if storage quota or filename is unsupported
    }
  }

  async function refreshOfflinePackList(): Promise<void> {
    const summaryEl = $('offline-pack-summary');
    const listEl = $('offline-pack-list');
    if (!summaryEl && !listEl) return;

    try {
      const packs = await offlinePackStore.listPacks();
      if (summaryEl) {
        const totalKb = packs.reduce((acc, p) => acc + p.sizeBytes, 0) / 1024;
        summaryEl.textContent =
          packs.length === 0
            ? '0 cached'
            : `${packs.length} cached (${totalKb >= 1024 ? `${(totalKb / 1024).toFixed(1)} MB` : `${totalKb.toFixed(0)} KB`})`;
      }
      if (listEl) {
        listEl.replaceChildren();
        if (packs.length === 0) {
          const emptyMsg = document.createElement('div');
          emptyMsg.textContent = 'No cached offline terrain or scenario packs.';
          listEl.appendChild(emptyMsg);
          return;
        }
        for (const pack of packs) {
          const row = document.createElement('div');
          row.style.cssText =
            'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-top:1px solid rgba(255,255,255,0.06)';
          const label = document.createElement('span');
          const kb = pack.sizeBytes / 1024;
          const sizeStr = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(0)} KB`;
          label.textContent = `${pack.name} [${pack.kind}] (${sizeStr})`;
          label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

          const actionsWrap = document.createElement('div');
          actionsWrap.style.cssText = 'display:flex;gap:6px;flex-shrink:0';

          const btnLoad = document.createElement('button');
          btnLoad.type = 'button';
          btnLoad.className = 'btn-sm';
          btnLoad.textContent = 'Load';
          btnLoad.addEventListener('click', async () => {
            const loaded = await offlinePackStore.loadPack(pack.name);
            if (!loaded) return;
            if (inferPackKind(loaded.name) === 'scenario') {
              actions.getMissionIoController().applyScenarioJson(new TextDecoder().decode(loaded.bytes));
            } else {
              const copyBytes = new Uint8Array(loaded.bytes.byteLength);
              copyBytes.set(loaded.bytes);
              const fileBlob = new File([copyBytes], loaded.name);
              window.onFileSelected?.(fileBlob);
            }
          });

          const btnDel = document.createElement('button');
          btnDel.type = 'button';
          btnDel.className = 'btn-sm';
          btnDel.textContent = 'Delete';
          btnDel.addEventListener('click', async () => {
            await offlinePackStore.deletePack(pack.name);
            const tauriPromise = invokeTauriOfflineIpc('delete_offline_tile', { name: pack.name });
            if (tauriPromise) {
              await tauriPromise.catch(() => {});
            }
            await refreshOfflinePackList();
          });

          actionsWrap.appendChild(btnLoad);
          actionsWrap.appendChild(btnDel);
          row.appendChild(label);
          row.appendChild(actionsWrap);
          listEl.appendChild(row);
        }
      }
    } catch {
      if (summaryEl) summaryEl.textContent = 'Unavailable';
    }
  }

  function getTerrainLayout(): { width: number; height: number; padL: number; padR: number; padT: number; padB: number } {
    const cvs = terrainCanvas ? terrainCanvas : $<HTMLCanvasElement>('terrain-canvas');
    const w = cvs && cvs.parentElement ? cvs.parentElement.clientWidth : cvs ? cvs.width : 800;
    const h = cvs && cvs.parentElement ? cvs.parentElement.clientHeight : cvs ? cvs.height : 320;
    return { width: Math.max(10, w), height: Math.max(10, h), padL: 60, padR: 24, padT: 28, padB: 34 };
  }
  window.getTerrainLayout = getTerrainLayout;

  window.centerMapOnTerrain = function(bounds: TerrainBoundsLike | null | undefined): void {
    if (!bounds) return;
    const minX = bounds.minX !== undefined ? bounds.minX : -(bounds.halfWidthM ?? NaN);
    const maxX = bounds.maxX !== undefined ? bounds.maxX : (bounds.halfWidthM ?? NaN);
    const minY = bounds.minY !== undefined ? bounds.minY : -(bounds.halfHeightM ?? NaN);
    const maxY = bounds.maxY !== undefined ? bounds.maxY : (bounds.halfHeightM ?? NaN);

    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) return;

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const spanX = Math.max(1000, maxX - minX);
    const spanY = Math.max(1000, maxY - minY);

    // 1. Center 2D Radar Canvas with container dimension & aspect ratio awareness
    const rCvs = radarCanvas ? radarCanvas : $<HTMLCanvasElement>('radar-canvas');
    const rw = rCvs && rCvs.parentElement ? rCvs.parentElement.clientWidth : rCvs ? rCvs.width : 800;
    const rh = rCvs && rCvs.parentElement ? rCvs.parentElement.clientHeight : rCvs ? rCvs.height : 600;
    const rcx = rw / 2;
    const rcy = rh / 2;
    const minHalfDim = Math.min(rcx, rcy);
    const halfSpanX = spanX / 2;
    const halfSpanY = spanY / 2;
    // Ensure both width and height fit inside visible radar area with comfortable padding (~20% margin)
    const fitRangeX = (halfSpanX * (minHalfDim / Math.max(1, rcx))) / 0.80;
    const fitRangeY = (halfSpanY * (minHalfDim / Math.max(1, rcy))) / 0.80;
    state.currentRadarRangeM = Math.max(15000, Math.min(300000, Math.max(fitRangeX, fitRangeY)));

    state.panOffsetX_m = cx;
    state.panOffsetY_m = cy;
    actions.setRadarRange(state.currentRadarRangeM, { duration: 0, resetOrientation: true });
    if (state.terrainMapMode !== 'maplibre') actions.drawRadar();

    // 2. Center 3D Three.js View
    if (state.threeController && typeof state.threeController.centerOnBounds === 'function') {
      state.threeController.centerOnBounds({
        minX,
        maxX,
        minY,
        maxY,
        minElevationM: bounds.minElevationM,
        maxElevationM: bounds.maxElevationM,
      });
    }

    // 3. Center Top View with actual layout aspect ratio and padding
    if (terrainTopViewport && typeof terrainTopViewport.fitToBounds === 'function') {
      terrainTopViewport.fitToBounds({ minX, maxX, minY, maxY }, getTerrainLayout(), 0.08);
      if (typeof actions.drawFresnel === 'function') {
        actions.drawFresnel();
      }
    }
  };

  window.setTerrainMode = function(mode: 'real' | 'synthetic'): void {
    if (state.spatialLocked) {
      setText('worker-label', 'Spatial lock is enabled; terrain mode cannot be changed.');
      return;
    }
    state.activeTerrainMode = mode;
    if (mode === 'synthetic') {
      state.activeTerrainBounds = null;
      state.pendingTerrainCenteringBounds = null;
      if (terrainTopViewport && typeof terrainTopViewport.clearPinnedBounds === 'function') {
        terrainTopViewport.clearPinnedBounds();
      }
    }
    mainTerrainEngine.setTerrainMode(mode);
    state.cachedTerrainMeshData = null;
    actions.invalidateToolboxCache();
    actions.updateTerrainHudBadge();
    $('btnRealTerrain')?.classList.toggle('active', mode === 'real');
    $('btnSynthTerrain')?.classList.toggle('active', mode === 'synthetic');
    if (mode === 'synthetic' && state.currentRadarRangeM > 300000) {
      state.currentRadarRangeM = 300000;
    }
    actions.sendCommand({ type: 'SET_TERRAIN_MODE', mode });
    actions.sendCommand({ type: 'CONFIG_UPDATE', params: { terrain_mode: mode } });
    actions.requestTerrainMeshData(true);
    actions.markRadarDirty();
    if (state.terrainMapMode !== 'maplibre') actions.drawRadar();
    if (state.isMouseInsideRadar) {
      actions.updateRadarCursorReadout(state.mouseWorldX, state.mouseWorldY, true);
    }
  };

  function openUploadModal(): void {
    const modal = $('upload-modal');
    if (modal) modal.removeAttribute('hidden');
    const statusBox = $('upload-status');
    if (statusBox) statusBox.style.display = 'none';
    void refreshOfflinePackList();
  }
  window.openUploadModal = openUploadModal;

  function closeUploadModal(): void {
    const modal = $('upload-modal');
    if (modal) modal.setAttribute('hidden', '');
  }
  window.closeUploadModal = closeUploadModal;

  function onDragOver(e: DragEvent): void {
    e.preventDefault();
    const dz = $('dropzone');
    if (dz) dz.classList.add('dragover');
  }
  window.onDragOver = onDragOver;

  function onDragLeave(e: DragEvent): void {
    e.preventDefault();
    const dz = $('dropzone');
    if (dz) dz.classList.remove('dragover');
  }
  window.onDragLeave = onDragLeave;

  function onDropFile(e: DragEvent): void {
    e.preventDefault();
    const dz = $('dropzone');
    if (dz) dz.classList.remove('dragover');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      if (e.dataTransfer.files.length > 1) {
        void window.onFolderSelected?.(e.dataTransfer.files);
      } else {
        window.onFileSelected?.(e.dataTransfer.files[0]);
      }
    }
  }
  window.onDropFile = onDropFile;

  window.onFileSelected = function(file: File): void {
    if (!file) return;
    const statusBox = $('upload-status');
    const patchCtrl = $('folder-patch-controls');
    if (patchCtrl) patchCtrl.style.display = 'none';
    if (!statusBox) return;
    statusBox.style.display = 'block';
    statusBox.className = 'upload-status-box status-loading';
    statusBox.textContent = `Parsing ${file.name} directly in browser...`;

    const lowerName = file.name.toLowerCase();

    if (lowerName.endsWith('.hgt')) {
      const reader = new FileReader();
      reader.onload = (evt: ProgressEvent<FileReader>) => {
        try {
          const buffer = evt.target?.result;
          if (!(buffer instanceof ArrayBuffer)) {
            throw new Error('Failed to read HGT ArrayBuffer.');
          }
          const parseResult = parseHgtBuffer(file.name, buffer);
          if (!parseResult.success || !parseResult.elevations || !parseResult.metadata) {
            statusBox.className = 'upload-status-box status-error';
            statusBox.textContent = `[ERR] Error: ${parseResult.error || 'Failed to parse HGT file.'}`;
            return;
          }

          // Update local active terrain bounds & native main-thread DEM grid (M1)
          mainTerrainEngine.loadCustomDem(parseResult.elevations, parseResult.metadata);
          state.activeTerrainBounds = parseResult.metadata;
          state.pendingTerrainCenteringBounds = parseResult.metadata;
          actions.setMapLibreTerrainRaster(parseResult.elevations, parseResult.metadata);
          actions.invalidateToolboxCache();

          // Send custom DEM to worker zero-copy
          sendCustomDemZeroCopy(parseResult.elevations, parseResult.metadata);
          actions.sendCommand({ type: 'SET_TERRAIN_MODE', mode: 'real' });
          actions.sendCommand({ type: 'CONFIG_UPDATE', params: { terrain_mode: 'real' } });
          actions.sendCommand({ type: 'GET_HILLSHADE' });
          actions.requestTerrainMeshData(true);
          void persistOfflinePack(file.name, 'hgt', buffer);

          // Center cameras without altering authentic coordinates
          window.centerMapOnTerrain?.(parseResult.metadata);

          const meta = parseResult.metadata;
          statusBox.className = 'upload-status-box status-success';
          statusBox.textContent = `[OK] Loaded ${meta.tileName} (${parseResult.resolution} ${parseResult.sampleCount}×${parseResult.sampleCount}, Elev: ${parseResult.minElevationM?.toFixed(0)}m–${parseResult.maxElevationM?.toFixed(0)}m MSL, Voids: ${parseResult.voidCount}) · View Centered`;
          setTimeout(() => window.closeUploadModal?.(), 1500);
        } catch (err) {
          statusBox.className = 'upload-status-box status-error';
          statusBox.textContent = `[ERR] Failed to process HGT: ${err instanceof Error ? err.message : String(err)}`;
        }
      };
      reader.onerror = () => {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Failed to read file: ${file.name}`;
      };
      reader.readAsArrayBuffer(file);
    } else if (lowerName.endsWith('.tif') || lowerName.endsWith('.tiff')) {
      const reader = new FileReader();
      reader.onload = (evt: ProgressEvent<FileReader>) => {
        try {
          const buffer = evt.target?.result;
          if (!(buffer instanceof ArrayBuffer)) {
            throw new Error('Failed to read GeoTIFF ArrayBuffer.');
          }
          const parseResult = parseGeoTiffDem(buffer);
          if (!parseResult.ok || !parseResult.elevationsM || !parseResult.width || !parseResult.height) {
            statusBox.className = 'upload-status-box status-error';
            statusBox.textContent = `[ERR] Error: ${parseResult.error || 'Failed to parse GeoTIFF DEM'}`;
            return;
          }

          const biomeMeta = BIOME_DEM_METADATA[state.activeBiomeId] ?? REAL_LADAKH_DEM_METADATA;
          const minLat = parseResult.geoBounds?.minLatDeg ?? biomeMeta.minLatDeg;
          const maxLat = parseResult.geoBounds?.maxLatDeg ?? biomeMeta.maxLatDeg;
          const minLon = parseResult.geoBounds?.minLonDeg ?? biomeMeta.minLonDeg;
          const maxLon = parseResult.geoBounds?.maxLonDeg ?? biomeMeta.maxLonDeg;
          const centerLat = (minLat + maxLat) / 2.0;
          const halfWidthM = parseResult.geoBounds
            ? ((maxLon - minLon) * 0.5) * computeMetersPerDegLon(centerLat)
            : biomeMeta.halfWidthM;
          const halfHeightM = parseResult.geoBounds
            ? ((maxLat - minLat) * 0.5) * HGT_METERS_PER_DEG_LAT
            : biomeMeta.halfHeightM;
          const meta: DemGeographicMetadata = {
            tileName: file.name,
            rasterWidth: parseResult.width,
            rasterHeight: parseResult.height,
            minLatDeg: minLat,
            maxLatDeg: maxLat,
            minLonDeg: minLon,
            maxLonDeg: maxLon,
            centerLatDeg: centerLat,
            centerLonDeg: (minLon + maxLon) / 2.0,
            halfWidthM,
            halfHeightM,
            groundResolutionXM: (halfWidthM * 2) / Math.max(1, parseResult.width - 1),
            groundResolutionYM: (halfHeightM * 2) / Math.max(1, parseResult.height - 1),
          };

          mainTerrainEngine.loadCustomDem(parseResult.elevationsM, meta);
          state.activeTerrainBounds = meta;
          state.pendingTerrainCenteringBounds = meta;
          actions.setMapLibreTerrainRaster(parseResult.elevationsM, meta);
          actions.invalidateToolboxCache();

          sendCustomDemZeroCopy(parseResult.elevationsM, meta);
          actions.sendCommand({ type: 'SET_TERRAIN_MODE', mode: 'real' });
          actions.sendCommand({ type: 'CONFIG_UPDATE', params: { terrain_mode: 'real' } });
          actions.sendCommand({ type: 'GET_HILLSHADE' });
          actions.requestTerrainMeshData(true);
          void persistOfflinePack(file.name, 'geotiff', buffer);

          window.centerMapOnTerrain?.(meta);

          statusBox.className = 'upload-status-box status-success';
          statusBox.textContent = `[OK] Loaded GeoTIFF ${file.name} (${parseResult.width}×${parseResult.height}, Elev: ${parseResult.minElevationM?.toFixed(0)}m–${parseResult.maxElevationM?.toFixed(0)}m MSL) · View Centered`;
          setTimeout(() => window.closeUploadModal?.(), 1500);
        } catch (err) {
          statusBox.className = 'upload-status-box status-error';
          statusBox.textContent = `[ERR] Failed to process GeoTIFF: ${err instanceof Error ? err.message : String(err)}`;
        }
      };
      reader.onerror = () => {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Failed to read file: ${file.name}`;
      };
      reader.readAsArrayBuffer(file);
    } else if (lowerName.endsWith('.png') || lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
      const reader = new FileReader();
      reader.onload = (evt: ProgressEvent<FileReader>) => {
        const resultUrl = evt.target?.result;
        if (typeof resultUrl !== 'string') {
          statusBox.className = 'upload-status-box status-error';
          statusBox.textContent = `[ERR] Failed to decode heightmap data URL: ${file.name}`;
          return;
        }
        const img = new Image();
        img.onload = () => {
          const offCanvas = document.createElement('canvas');
          offCanvas.width = 512;
          offCanvas.height = 512;
          const offCtx = offCanvas.getContext('2d');
          if (!offCtx) {
            statusBox.className = 'upload-status-box status-error';
            statusBox.textContent = '[ERR] 2D canvas context unavailable for heightmap decode.';
            return;
          }
          offCtx.drawImage(img, 0, 0, 512, 512);
          const pData = offCtx.getImageData(0, 0, 512, 512).data;
          const packedGrid: number[][] = [];
          const floatElevations = new Float32Array(512 * 512);
          const minMsl = 2500;
          const maxMsl = 6000;
          for (let r = 0; r < 512; r++) {
            const row: number[] = [];
            for (let c = 0; c < 512; c++) {
              const idx = (r * 512 + c) * 4;
              const gray = pData[idx];
              const packed = (gray << 16) | (gray << 8) | gray;
              row.push(packed);
              floatElevations[r * 512 + c] = minMsl + (gray / 255.0) * (maxMsl - minMsl);
            }
            packedGrid.push(row);
          }
          actions.renderHillshadeFromWorker(packedGrid, 512, 300, 'real');

          // Forward elevations to worker using active biome georeferencing metadata
          const activeBiomeMeta = BIOME_DEM_METADATA[state.activeBiomeId] ?? REAL_LADAKH_DEM_METADATA;
          const meta: DemGeographicMetadata = {
            ...activeBiomeMeta,
            tileName: file.name.replace(/\.[^/.]+$/, '').toUpperCase(),
            minElevationM: minMsl,
            maxElevationM: maxMsl,
          };
          mainTerrainEngine.loadCustomDem(floatElevations, meta);
          state.activeTerrainBounds = meta;
          state.pendingTerrainCenteringBounds = meta;
          actions.setMapLibreTerrainRaster(floatElevations, meta);
          actions.invalidateToolboxCache();
          sendCustomDemZeroCopy(floatElevations, meta);
          actions.sendCommand({ type: 'SET_TERRAIN_MODE', mode: 'real' });
          actions.sendCommand({ type: 'CONFIG_UPDATE', params: { terrain_mode: 'real' } });
          actions.sendCommand({ type: 'GET_HILLSHADE' });
          actions.requestTerrainMeshData(true);

          window.centerMapOnTerrain?.(meta);

          statusBox.className = 'upload-status-box status-success';
          statusBox.textContent = `[OK] Custom Heightmap Processed (${file.name})`;
          setTimeout(() => window.closeUploadModal?.(), 1200);
        };
        img.onerror = () => {
          statusBox.className = 'upload-status-box status-error';
          statusBox.textContent = `[ERR] Failed to decode heightmap image: ${file.name}`;
        };
        img.src = resultUrl;
      };
      reader.onerror = () => {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Failed to read heightmap file: ${file.name}`;
      };
      reader.readAsDataURL(file);
    } else {
      statusBox.className = 'upload-status-box status-error';
      statusBox.textContent = 'Please provide an SRTM elevation file (.hgt) or image heightmap (.png, .jpg).';
    }
  };

  async function decodeTileFile(catalogTile: SrtmCatalogTile): Promise<DecodedTile> {
    const cached = tileCache.get(catalogTile.tileName);
    if (cached) return cached;

    const buffer = await catalogTile.file.arrayBuffer();
    const decode = decodeHgtBuffer(buffer, catalogTile.sampleCount);
    const decoded: DecodedTile = {
      tileName: catalogTile.tileName,
      minLatDeg: catalogTile.minLatDeg,
      maxLatDeg: catalogTile.maxLatDeg,
      minLonDeg: catalogTile.minLonDeg,
      maxLonDeg: catalogTile.maxLonDeg,
      sampleCount: catalogTile.sampleCount,
      elevations: decode.elevations,
      minElevationM: decode.minElevationM,
      maxElevationM: decode.maxElevationM,
      voidCount: decode.voidCount,
    };
    tileCache.set(catalogTile.tileName, decoded);
    return decoded;
  }

  window.cancelHgtLoad = function(): void {
    if (activeHgtAbortController) {
      activeHgtAbortController.abort();
      activeHgtAbortController = null;
    }
    tileCache.clear();
    currentCatalog = [];
    currentClusters = [];
    activePatchSelection = null;
    resetTerrainFileInputs();
    setCustomDemControlsState({ loading: false, loaded: Boolean(state.activeTerrainBounds) });
    const statusBox = $('upload-status');
    if (statusBox) {
      statusBox.style.display = 'block';
      statusBox.className = 'upload-status-box status-error';
      statusBox.textContent = '[CANCELLED] HGT load cancelled; buffers released.';
    }
  };

  window.unloadCustomTerrain = function(): void {
    if (activeHgtAbortController) {
      activeHgtAbortController.abort();
      activeHgtAbortController = null;
    }
    tileCache.clear();
    currentCatalog = [];
    currentClusters = [];
    activePatchSelection = null;
    resetTerrainFileInputs();

    mainTerrainEngine.hasRealDem = false;
    mainTerrainEngine.realDemGrid = null;
    if (typeof state.activeBiomeId === 'string' && state.activeBiomeId !== 'alpine_mountain') {
      mainTerrainEngine.setBiome(state.activeBiomeId);
    }
    state.activeTerrainBounds = null;
    state.pendingTerrainCenteringBounds = null;
    if (terrainTopViewport && typeof terrainTopViewport.clearPinnedBounds === 'function') {
      terrainTopViewport.clearPinnedBounds();
    }
    state.mapLibreTerrainRaster = null;

    actions.sendCommand({ type: 'UNLOAD_CUSTOM_TERRAIN' });
    actions.invalidateToolboxCache();
    actions.markRadarDirty();
    setCustomDemControlsState({ loading: false, loaded: false });

    const patchCtrl = $('folder-patch-controls');
    if (patchCtrl) patchCtrl.style.display = 'none';
    const statusBox = $('upload-status');
    if (statusBox) {
      statusBox.style.display = 'block';
      statusBox.className = 'upload-status-box status-success';
      statusBox.textContent = '[OK] Custom DEM unloaded; built-in biome DEM restored and RAM freed.';
    }
  };

  window.loadActivePatch = async function(options): Promise<void> {
    const statusBox = $('upload-status');
    const patchCtrl = $('folder-patch-controls');
    if (!statusBox) return;
    statusBox.style.display = 'block';
    statusBox.className = 'upload-status-box status-loading';
    statusBox.textContent = `Selecting and stitching terrain patch...`;

    if (activeHgtAbortController) {
      activeHgtAbortController.abort();
    }
    const abortController = new AbortController();
    activeHgtAbortController = abortController;
    setCustomDemControlsState({ loading: true, loaded: Boolean(state.activeTerrainBounds) });

    try {
      const patch = selectActivePatch(options);
      if (!patch || patch.tiles.length === 0) {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Could not select a valid terrain patch from catalog.`;
        setCustomDemControlsState({ loading: false, loaded: Boolean(state.activeTerrainBounds) });
        return;
      }
      activePatchSelection = patch;

      statusBox.textContent = `Decoding ${patch.tiles.length} active patch tile(s) [${patch.tiles.map(t => t.tileName).join(', ')}]...`;
      const mosaic = await decodeAndStitchPatchAsync(patch, {
        signal: abortController.signal,
        cache: tileCache,
        onProgress: (loaded: number, total: number, phase: string) => {
          if (abortController.signal.aborted) return;
          statusBox.textContent = `HGT ${phase}: ${loaded}/${total} tile(s) [${patch.tiles.map(t => t.tileName).join(', ')}]...`;
        },
      });
      if (abortController.signal.aborted) return;

      mainTerrainEngine.loadCustomDem(mosaic.elevations, mosaic.metadata);
      state.activeTerrainBounds = mosaic.metadata;
      state.pendingTerrainCenteringBounds = mosaic.metadata;
      actions.setMapLibreTerrainRaster(mosaic.elevations, mosaic.metadata);
      actions.invalidateToolboxCache();

      // Send LOAD_CUSTOM_DEM zero-copy to worker
      sendCustomDemZeroCopy(mosaic.elevations, mosaic.metadata);
      actions.sendCommand({ type: 'SET_TERRAIN_MODE', mode: 'real' });
      actions.sendCommand({ type: 'CONFIG_UPDATE', params: { terrain_mode: 'real' } });
      actions.sendCommand({ type: 'GET_HILLSHADE' });
      actions.requestTerrainMeshData(true);

      // Center views on the stitched mosaic bounds
      window.centerMapOnTerrain?.(mosaic.metadata);

      statusBox.className = 'upload-status-box status-success';
      const tileCountStr = `${patch.tiles.length} tile${patch.tiles.length > 1 ? 's' : ''}`;
      statusBox.textContent = `[OK] Stitched & Loaded ${tileCountStr}: ${mosaic.metadata.tileName} (${mosaic.rasterWidth}×${mosaic.rasterHeight}, Elev: ${mosaic.minElevationM.toFixed(0)}m–${mosaic.maxElevationM.toFixed(0)}m MSL, Voids: ${mosaic.voidCount}) · View Centered`;

      if (patchCtrl) {
        renderFolderPatchControls(patchCtrl, patch, currentCatalog, currentClusters, mosaic);
      }
    } catch (err) {
      if ((err instanceof Error && err.name === 'AbortError') || abortController.signal.aborted) {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = '[CANCELLED] HGT load cancelled; buffers released.';
      } else {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Failed to stitch patch: ${err instanceof Error ? err.message : String(err)}`;
      }
      setCustomDemControlsState({ loading: false, loaded: Boolean(state.activeTerrainBounds) });
    } finally {
      if (activeHgtAbortController === abortController) {
        activeHgtAbortController = null;
      }
    }
  };

  window.shiftTerrainPatch = async function(dLat: number, dLon: number): Promise<void> {
    if (!activePatchSelection || currentCatalog.length === 0) return;
    const currentAnchor = currentCatalog.find(t => t.tileName === activePatchSelection?.anchorTileName);
    if (!currentAnchor) return;

    const targetLat = currentAnchor.minLatDeg + dLat + 0.5;
    const targetLon = currentAnchor.minLonDeg + dLon + 0.5;

    await window.loadActivePatch?.({
      catalog: currentCatalog,
      targetLatDeg: targetLat,
      targetLonDeg: targetLon,
      maxTiles: 4,
    });
  };

  function renderFolderPatchControls(
    container: HTMLElement,
    patch: PatchSelection,
    catalog: readonly SrtmCatalogTile[],
    clusters: readonly TileCluster[],
    mosaic: StitchedMosaicResult
  ): void {
    container.style.display = 'block';
    const totalTiles = catalog.length;
    const activeCount = patch.tiles.length;
    const missingCount = patch.missingNeighbourNames.length;

    let clusterSummary = '';
    if (clusters.length > 1) {
      clusterSummary = `<div style="color:#b3afa7;margin-bottom:6px">Discovered <b>${totalTiles}</b> valid HGT tiles across <b>${clusters.length}</b> separate geographic clusters.</div>`;
    } else {
      clusterSummary = `<div style="color:#b3afa7;margin-bottom:6px">Discovered <b>${totalTiles}</b> valid contiguous HGT tiles in folder.</div>`;
    }

    let patchInfo = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <span style="font-weight:600;color:#e09f3e">Active Patch (${patch.rows}×${patch.cols} deg, ${activeCount} tiles loaded):</span>
        <span style="color:#96928a;font-family:monospace">${mosaic.rasterWidth}×${mosaic.rasterHeight} px</span>
      </div>
      <div style="font-family:monospace;font-size:11px;background:#111316;padding:6px 8px;border-radius:4px;border:1px solid #2e3440;margin-bottom:8px;word-break:break-all">
        ${patch.tiles.map(t => `<span style="color:#52b788;display:inline-block;margin-right:6px">[OK] ${escapeHtml(t.tileName)}</span>`).join('')}
      </div>
    `;

    if (missingCount > 0) {
      patchInfo += `
        <div style="color:#e9c46a;font-size:11px;margin-bottom:8px">
          [WARN] Missing in bounding patch: ${patch.missingNeighbourNames.map(n => escapeHtml(n)).join(', ')} (unmapped void filled with NaN)
        </div>
      `;
    }

    let navButtons = '';
    if (totalTiles > 4) {
      navButtons = `
        <div style="margin-top:8px;padding-top:8px;border-top:1px solid #2e3440">
          <div style="font-size:11px;color:#b3afa7;margin-bottom:6px">Shift Active Patch across folder:</div>
          <div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn-sm" data-shift-lat="1" data-shift-lon="0" title="Shift patch North by 1°">▲ North (+1°)</button>
            <button type="button" class="btn-sm" data-shift-lat="-1" data-shift-lon="0" title="Shift patch South by 1°">▼ South (-1°)</button>
            <button type="button" class="btn-sm" data-shift-lat="0" data-shift-lon="-1" title="Shift patch West by 1°">◄ West (-1°)</button>
            <button type="button" class="btn-sm" data-shift-lat="0" data-shift-lon="1" title="Shift patch East by 1°">► East (+1°)</button>
          </div>
        </div>
      `;
    }

    const closeBtn = `<button type="button" class="btn-sm" data-action="close-upload-modal" style="margin-top:10px;width:100%;background:#252a33;color:#f2efe9;border:1px solid #3d4554;padding:6px;border-radius:4px;cursor:pointer">Done / Close Modal</button>`;

    container.innerHTML = clusterSummary + patchInfo + navButtons + closeBtn;
    container.querySelectorAll('[data-shift-lat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dLat = Number(btn.getAttribute('data-shift-lat'));
        const dLon = Number(btn.getAttribute('data-shift-lon'));
        void window.shiftTerrainPatch?.(dLat, dLon);
      });
    });
    container.querySelector('[data-action="close-upload-modal"]')?.addEventListener('click', () => {
      window.closeUploadModal?.();
    });
  }

  window.onFolderSelected = async function(fileList: FileList): Promise<void> {
    if (!fileList || fileList.length === 0) return;
    const statusBox = $('upload-status');
    const patchCtrl = $('folder-patch-controls');
    if (!statusBox) return;
    statusBox.style.display = 'block';
    statusBox.className = 'upload-status-box status-loading';
    statusBox.textContent = `Scanning folder for SRTM .hgt elevation files...`;

    try {
      currentCatalog = buildTileCatalog(Array.from(fileList));
      if (currentCatalog.length === 0) {
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] No valid SRTM .hgt files found in selected folder. Expected naming [NS]XX[EW]YYY.hgt.`;
        if (patchCtrl) patchCtrl.style.display = 'none';
        return;
      }

      currentClusters = clusterNeighbouringTiles(currentCatalog);

      // If only 1 file in catalog, load as single tile
      if (currentCatalog.length === 1) {
        const firstFile = currentCatalog[0].file;
        if (firstFile instanceof File) {
          window.onFileSelected?.(firstFile);
        } else {
          window.onFileSelected?.(new File([firstFile], `${currentCatalog[0].tileName}.hgt`));
        }
        return;
      }

      // Select initial active patch around theater center (34.5°N, 76.5°E) or first tile
      await window.loadActivePatch?.({ catalog: currentCatalog, maxTiles: 4 });
    } catch (err) {
      statusBox.className = 'upload-status-box status-error';
      statusBox.textContent = `[ERR] Folder processing error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  function syncPmtilesControlsUi(info: OfflinePmtilesSourceInfo | null): void {
    const labelEl = $('pmtiles-status-label');
    const unloadBtn = $('btn-unload-pmtiles');
    if (labelEl) {
      labelEl.textContent = info
        ? `${info.label} (${info.kind.toUpperCase()} Z0–Z${info.maxZoom})`
        : 'Built-in offline world';
    }
    if (unloadBtn) {
      unloadBtn.hidden = !info;
    }
  }

  function applyPmtilesSource(info: OfflinePmtilesSourceInfo | null): void {
    state.activePmtilesSource = info;
    syncPmtilesControlsUi(info);
    const tileLayer = actions.getRadarWorldTileLayer?.();
    if (tileLayer) {
      if (info && info.kind === 'raster') {
        tileLayer.setOfflinePmtilesArchive(info.archive, info.maxZoom);
      } else {
        tileLayer.setOfflinePmtilesArchive(null);
      }
    }
    actions.markRadarDirty?.();
    actions.syncZoomHudReadout?.();
    void actions.applyActivePmtilesToMapLibre?.();
  }

  async function loadPmtilesArchiveFile(file: File): Promise<void> {
    const statusBox = $('upload-status');
    try {
      const info = await loadPmtilesFromFile(file);
      applyPmtilesSource(info);
      if (statusBox) {
        statusBox.style.display = 'block';
        statusBox.className = 'upload-status-box status-ok';
        statusBox.textContent = `[OK] Loaded offline PMTiles: ${info.label} (${info.kind.toUpperCase()} Z${info.minZoom}–Z${info.maxZoom})`;
      }
    } catch (err) {
      if (statusBox) {
        statusBox.style.display = 'block';
        statusBox.className = 'upload-status-box status-error';
        statusBox.textContent = `[ERR] Failed to load .pmtiles: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  function unloadPmtilesArchive(): void {
    applyPmtilesSource(null);
  }

  async function discoverTauriOfflinePmtiles(): Promise<void> {
    const promise = invokeTauriOfflineIpc('list_offline_tiles', {});
    if (!promise) return;
    try {
      const items = await promise;
      if (!Array.isArray(items)) return;
      const pmtilesItem = items.find(
        (it: any) => typeof it?.name === 'string' && it.name.toLowerCase().endsWith('.pmtiles')
      );
      if (!pmtilesItem?.name) return;
      const url = `xband-tile://localhost/${encodeURIComponent(pmtilesItem.name)}`;
      const info = await loadPmtilesFromUrl(url, pmtilesItem.name);
      applyPmtilesSource(info);
    } catch {
      // Safe ignore when offline tile directory has no valid .pmtiles or outside Tauri
    }
  }

  let activeSatDownloadAbortController: AbortController | null = null;

  function resolveDepthZoomRange(depth: string): { minZ: number; maxZ: number } {
    if (depth === 'regional') return { minZ: 6, maxZ: 12 };
    if (depth === 'highres') return { minZ: 8, maxZ: 15 };
    return { minZ: 6, maxZ: 14 };
  }

  function getVisibleGeographicBounds(): { west: number; south: number; east: number; north: number } {
    if (state.terrainMapMode === 'maplibre' && state.mapLibreInstance && state.mapLibreInitialized) {
      try {
        const b = state.mapLibreInstance.getBounds();
        if (b) {
          const south = Math.max(-85, Math.min(85, b.getSouth()));
          const north = Math.max(-85, Math.min(85, b.getNorth()));
          const west = Math.max(-180, Math.min(180, b.getWest()));
          const east = Math.max(-180, Math.min(180, b.getEast()));
          if (
            Number.isFinite(south) &&
            Number.isFinite(north) &&
            Number.isFinite(west) &&
            Number.isFinite(east) &&
            north > south &&
            east > west
          ) {
            return { west, south, east, north };
          }
        }
      } catch {
        // Fall through to radar/DEM bounds
      }
    }

    const rCvs = radarCanvas || $<HTMLCanvasElement>('radar-canvas');
    const w = rCvs?.parentElement?.clientWidth || rCvs?.clientWidth || 800;
    const h = rCvs?.parentElement?.clientHeight || rCvs?.clientHeight || 600;
    if (typeof actions.screenToWorld === 'function' && w >= 40 && h >= 40) {
      const corners = [
        actions.screenToWorld(0, 0, w, h),
        actions.screenToWorld(w, 0, w, h),
        actions.screenToWorld(0, h, w, h),
        actions.screenToWorld(w, h, w, h),
      ];
      let minLat = Number.POSITIVE_INFINITY;
      let maxLat = Number.NEGATIVE_INFINITY;
      let minLon = Number.POSITIVE_INFINITY;
      let maxLon = Number.NEGATIVE_INFINITY;
      for (const pt of corners) {
        const geo = mainTerrainEngine.worldToLatLon(pt.x, pt.y);
        if (Number.isFinite(geo.latDeg) && Number.isFinite(geo.lonDeg)) {
          if (geo.latDeg < minLat) minLat = geo.latDeg;
          if (geo.latDeg > maxLat) maxLat = geo.latDeg;
          if (geo.lonDeg < minLon) minLon = geo.lonDeg;
          if (geo.lonDeg > maxLon) maxLon = geo.lonDeg;
        }
      }
      if (
        Number.isFinite(minLat) &&
        Number.isFinite(maxLat) &&
        Number.isFinite(minLon) &&
        Number.isFinite(maxLon) &&
        maxLat > minLat &&
        maxLon > minLon
      ) {
        return {
          west: Math.max(-180, Math.min(180, minLon)),
          south: Math.max(-85, Math.min(85, minLat)),
          east: Math.max(-180, Math.min(180, maxLon)),
          north: Math.max(-85, Math.min(85, maxLat)),
        };
      }
    }

    const meta =
      mainTerrainEngine?.demMetadata ??
      (mainTerrainEngine?.activeBiomeId ? BIOME_DEM_METADATA[mainTerrainEngine.activeBiomeId] : undefined);
    const boundsLike = state.activeTerrainBounds;
    const cLat =
      (meta && Number.isFinite(meta.centerLatDeg) ? meta.centerLatDeg : undefined) ??
      (boundsLike && Number.isFinite(boundsLike.centerLatDeg) ? boundsLike.centerLatDeg : undefined) ??
      34.5;
    const cLon =
      (meta && Number.isFinite(meta.centerLonDeg) ? meta.centerLonDeg : undefined) ??
      (boundsLike && Number.isFinite(boundsLike.centerLonDeg) ? boundsLike.centerLonDeg : undefined) ??
      76.5;
    const halfH = (meta && Number.isFinite(meta.halfHeightM) ? meta.halfHeightM : boundsLike?.halfHeightM) ?? 15000;
    const halfW = (meta && Number.isFinite(meta.halfWidthM) ? meta.halfWidthM : boundsLike?.halfWidthM) ?? 15000;
    const cosLat = Math.max(0.1, Math.cos((cLat * Math.PI) / 180));
    const dLat = Math.min(1.5, Math.max(0.05, halfH / 111000));
    const dLon = Math.min(1.5, Math.max(0.05, halfW / (111000 * cosLat)));
    return {
      west: Math.max(-180, cLon - dLon),
      south: Math.max(-85, cLat - dLat),
      east: Math.min(180, cLon + dLon),
      north: Math.min(85, cLat + dLat),
    };
  }

  function refreshOfflineTilesPopoverEstimate(): void {
    const boundsEl = $('offline-tiles-bounds-readout');
    const estEl = $('offline-tiles-estimate');
    const depthEl = $<HTMLSelectElement>('offline-tiles-depth');
    if (!boundsEl && !estEl) return;

    const vb = getVisibleGeographicBounds();
    if (boundsEl) {
      boundsEl.textContent = `${vb.south.toFixed(2)}°–${vb.north.toFixed(2)}°N · ${vb.west.toFixed(2)}°–${vb.east.toFixed(2)}°E`;
    }
    if (estEl) {
      const { minZ, maxZ } = resolveDepthZoomRange(depthEl?.value || 'tactical');
      const bbox: BoundingBox = {
        minLat: vb.south,
        maxLat: vb.north,
        minLon: vb.west,
        maxLon: vb.east,
      };
      const enumRes = enumerateTilesForBbox(bbox, minZ, maxZ, 500);
      const estMb = Math.max(0.1, (enumRes.tiles.length * 24) / 1024).toFixed(1);
      estEl.textContent = `${enumRes.tiles.length}${enumRes.truncated ? '+' : ''} tiles (Z${minZ}–Z${maxZ} · ~${estMb} MB)`;
    }
  }

  async function syncOfflineSatStatsUi(): Promise<void> {
    try {
      const stats = await getOfflineCachedTileStats();
      const mb = (stats.totalBytes / (1024 * 1024)).toFixed(1);
      const counterEl = $('offline-sat-tile-counter');
      if (counterEl) {
        counterEl.textContent = `${stats.tileCount} tile${stats.tileCount === 1 ? '' : 's'} cached (${mb} MB)`;
      }
      const clearPopBtn = $('btn-popover-clear-tiles');
      if (clearPopBtn) {
        clearPopBtn.textContent = `Clear Offline Cache (${stats.tileCount} tiles · ${mb} MB)`;
      }
      actions.getRadarWorldTileLayer?.()?.setOfflineXyzTileCount?.(stats.tileCount);
    } catch {
      // Ignore
    }
  }

  function setOfflineDownloadProgressUi(text: string, pct: number | null, running: boolean): void {
    const modalBtn = $<HTMLButtonElement>('btn-download-offline-sat');
    const modalCancel = $<HTMLButtonElement>('btn-cancel-offline-sat');
    const modalText = $('offline-sat-progress-text');

    const popBtn = $<HTMLButtonElement>('btn-popover-download-tiles');
    const popCancel = $<HTMLButtonElement>('btn-popover-cancel-tiles');
    const popText = $('offline-tiles-progress-text');
    const popBarWrap = $('offline-tiles-progress-wrap');
    const popBarFill = $('offline-tiles-progress-fill');

    if (modalBtn) modalBtn.disabled = running;
    if (modalCancel) modalCancel.hidden = !running;
    if (modalText) modalText.textContent = text;

    if (popBtn) popBtn.disabled = running;
    if (popCancel) popCancel.hidden = !running;
    if (popText) popText.textContent = text;
    if (popBarWrap) popBarWrap.hidden = pct === null;
    if (popBarFill && pct !== null) {
      popBarFill.style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
    }
  }

  async function downloadCurrentOfflineSatArea(depthSourceId = 'offline-sat-zoom-depth'): Promise<void> {
    const depthEl = $<HTMLSelectElement>(depthSourceId) || $<HTMLSelectElement>('offline-sat-zoom-depth');
    const { minZ, maxZ } = resolveDepthZoomRange(depthEl?.value || 'tactical');
    const vb = getVisibleGeographicBounds();
    const bounds: BoundingBox = {
      minLat: vb.south,
      maxLat: vb.north,
      minLon: vb.west,
      maxLon: vb.east,
    };

    setOfflineDownloadProgressUi('Enumerating visible area tiles…', 0, true);
    activeSatDownloadAbortController = new AbortController();

    try {
      const res = await downloadOfflineRegionTiles({
        bounds,
        minZoom: minZ,
        maxZoom: maxZ,
        maxTiles: 500,
        signal: activeSatDownloadAbortController.signal,
        onProgress: (prog) => {
          const mb = (prog.bytesSaved / (1024 * 1024)).toFixed(1);
          const pct = prog.total > 0 ? ((prog.completed + prog.failed) / prog.total) * 100 : 100;
          setOfflineDownloadProgressUi(`${prog.completed} / ${prog.total} tiles · ${mb} MB`, pct, true);
        },
      });

      if (activeSatDownloadAbortController?.signal.aborted) {
        setOfflineDownloadProgressUi(`Cancelled · ${res.completed} tiles saved`, null, false);
      } else {
        const mb = (res.bytesSaved / (1024 * 1024)).toFixed(1);
        setOfflineDownloadProgressUi(`Complete · ${res.completed} tiles cached (${mb} MB)`, 100, false);
      }
    } catch (err: any) {
      setOfflineDownloadProgressUi(
        `Download stopped: ${err instanceof Error ? err.message : String(err)}`,
        null,
        false
      );
    } finally {
      activeSatDownloadAbortController = null;
      await syncOfflineSatStatsUi();
      actions.getRadarWorldTileLayer?.()?.clear?.();
      actions.markRadarDirty?.();
    }
  }

  function cancelOfflineSatDownload(): void {
    if (activeSatDownloadAbortController) {
      activeSatDownloadAbortController.abort();
      activeSatDownloadAbortController = null;
    }
  }

  async function clearOfflineSatTiles(): Promise<void> {
    try {
      const cleared = await clearOfflineCachedTiles();
      setOfflineDownloadProgressUi(`Cleared ${cleared} cached tiles`, null, false);
    } catch (err: any) {
      setOfflineDownloadProgressUi(`Clear error: ${err?.message || String(err)}`, null, false);
    } finally {
      await syncOfflineSatStatsUi();
      actions.getRadarWorldTileLayer?.()?.clear?.();
      actions.markRadarDirty?.();
    }
  }

  function initOfflineTilesToolbarPopover(): void {
    const toggleBtn = $('btn-offline-tiles-popover');
    const popover = $('offline-tiles-popover');
    if (!toggleBtn || !popover) return;

    const setOpen = (open: boolean) => {
      popover.hidden = !open;
      toggleBtn.classList.toggle('active', open);
      toggleBtn.setAttribute('aria-expanded', String(open));
      if (open) {
        refreshOfflineTilesPopoverEstimate();
        void syncOfflineSatStatsUi();
      }
    };

    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(popover.hidden);
    });

    $('btn-offline-tiles-close')?.addEventListener('click', () => setOpen(false));
    $('offline-tiles-depth')?.addEventListener('change', () => refreshOfflineTilesPopoverEstimate());
    $('btn-popover-download-tiles')?.addEventListener('click', () => {
      void downloadCurrentOfflineSatArea('offline-tiles-depth');
    });
    $('btn-popover-cancel-tiles')?.addEventListener('click', () => cancelOfflineSatDownload());
    $('btn-popover-clear-tiles')?.addEventListener('click', () => {
      void clearOfflineSatTiles();
    });
    $('btn-popover-load-pmtiles')?.addEventListener('click', () => {
      setOpen(false);
      $('pmtilesFileInput')?.click();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !popover.hidden) {
        setOpen(false);
      }
    });

    document.addEventListener('pointerdown', (e) => {
      if (popover.hidden) return;
      const target = e.target as Node | null;
      if (target && !popover.contains(target) && !toggleBtn.contains(target)) {
        setOpen(false);
      }
    });
  }

  initOfflineTilesToolbarPopover();
  void discoverTauriOfflinePmtiles();
  void syncOfflineSatStatsUi();

  Object.assign(actions, {
    setCustomDemControlsState,
    sendCustomDemZeroCopy,
    resetTerrainFileInputs,
    invokeTauriOfflineIpc,
    persistOfflinePack,
    refreshOfflinePackList,
    getTerrainLayout,
    openUploadModal,
    closeUploadModal,
    onDragOver,
    onDragLeave,
    onDropFile,
    decodeTileFile,
    loadPmtilesArchiveFile,
    unloadPmtilesArchive,
    getVisibleGeographicBounds,
    syncOfflineSatStatsUi,
    downloadCurrentOfflineSatArea,
    cancelOfflineSatDownload,
    clearOfflineSatTiles,
  });
}
