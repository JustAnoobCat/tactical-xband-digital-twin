/* tslint:disable */
/* eslint-disable */

export function wasm_compute_polar_viewshed(dem: Float32Array | number[], cols: number, rows: number, min_x: number, max_x: number, min_y: number, max_y: number, num_bearings: number, num_ranges: number, params: Float64Array | number[]): Float32Array;

export function wasm_compute_polar_viewshed_slice(dem: Float32Array | number[], cols: number, rows: number, min_x: number, max_x: number, min_y: number, max_y: number, num_bearings: number, num_ranges: number, start_bearing: number, bearing_count: number, params: Float64Array | number[]): Float32Array;

/**
 * Computes a polar viewshed slice against the pinned DEM.
 *
 * `params`: `[num_bearings, num_ranges, ...31 standard viewshed scalars]` (length >= 33)
 * or `[num_bearings, num_ranges, ...27 scalars]` when `sector_jammers` supplies the 4 sector powers.
 * Writes `bearing_count * num_ranges` floats into `out_sinr_db` and `bearing_count` floats
 * into `out_horizon_elev_deg`. Returns `bearing_count` written (`0` if unpinned/invalid).
 */
export function wasm_compute_polar_viewshed_slice_pinned(params: Float64Array | number[], sector_jammers: Float64Array | number[], start_bearing: number, bearing_count: number, out_sinr_db: Float32Array, out_horizon_elev_deg: Float32Array): number;

export function wasm_evaluate_batch_rays(dem: Float32Array | number[], cols: number, rows: number, min_x: number, max_x: number, min_y: number, max_y: number, rays: Float64Array | number[], wavelength_m: number, r_eff_m: number, step_interval_m: number, pert_std_m: number): Float64Array;

/**
 * Evaluates a batch of RF terrain rays against the pinned DEM.
 *
 * `params`: `[wavelength_m, r_eff_m, step_interval_m, pert_std_m]` (length >= 3).
 * Writes 4 `f64` values per ray into `out_results` and returns the number of evaluated rays.
 */
export function wasm_evaluate_batch_rays_pinned(ray_endpoints: Float64Array | number[], params: Float64Array | number[], out_results: Float64Array): number;

/**
 * Runs the 8-connected Tobler A* walkable terrain pathfinder against the pinned DEM.
 *
 * `obstacles_flat`: stride-4 `[min_x, max_x, min_y, max_y, ...]`.
 * `out_waypoints_xyz`: pre-allocated output slice (stride-3 `[x, y, elev_m, ...]`).
 * `out_meta`: `[path_found (1.0/0.0), total_eta_s, total_dist_m, expansions]` (length >= 4).
 * Returns the number of waypoints written (`0` if unpinned or no walkable path exists).
 */
export function wasm_find_walkable_path_astar_pinned(start_x: number, start_y: number, goal_x: number, goal_y: number, max_slope_deg: number, is_vehicle: boolean, obstacles_flat: Float64Array | number[], out_waypoints_xyz: Float64Array, out_meta: Float64Array): number;

export function wasm_generate_hillshade_rgba(dem: Float32Array | number[], dem_cols: number, dem_rows: number, out_size: number, min_x: number, max_x: number, min_y: number, max_y: number, fallback_min_elev_m: number): Uint8Array;

/**
 * Rasterizes a square `out_size x out_size` RGBA hillshade directly from the pinned DEM.
 * Returns the number of RGBA bytes written (`out_size * out_size * 4`, or `0` if unpinned).
 */
export function wasm_generate_hillshade_rgba_pinned(out_size: number, sun_azimuth_deg: number, sun_altitude_deg: number, z_factor: number, out_rgba: Uint8Array): number;

/**
 * Returns `true` if a DEM raster is currently pinned in WASM linear memory.
 */
export function wasm_is_dem_pinned(): boolean;

export function wasm_knife_edge_loss_db(v: number): number;

/**
 * Pins a DEM elevation raster into Rust/WASM linear memory and returns a monotonic revision ID.
 */
export function wasm_pin_dem(dem: Float32Array | number[], cols: number, rows: number, min_x: number, max_x: number, min_y: number, max_y: number): number;

/**
 * Unpins and frees the DEM raster stored in WASM linear memory.
 */
export function wasm_unpin_dem(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly wasm_compute_polar_viewshed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number];
    readonly wasm_compute_polar_viewshed_slice: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number];
    readonly wasm_compute_polar_viewshed_slice_pinned: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: any, j: number, k: number, l: any) => number;
    readonly wasm_evaluate_batch_rays: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number];
    readonly wasm_evaluate_batch_rays_pinned: (a: number, b: number, c: number, d: number, e: number, f: number, g: any) => number;
    readonly wasm_find_walkable_path_astar_pinned: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: any, l: number, m: number, n: any) => number;
    readonly wasm_generate_hillshade_rgba: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly wasm_generate_hillshade_rgba_pinned: (a: number, b: number, c: number, d: number, e: number, f: number, g: any) => number;
    readonly wasm_is_dem_pinned: () => number;
    readonly wasm_knife_edge_loss_db: (a: number) => number;
    readonly wasm_pin_dem: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly wasm_unpin_dem: () => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
