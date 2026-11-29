/* @ts-self-types="./xband_physics.d.ts" */

/**
 * @param {Float32Array | number[]} dem
 * @param {number} cols
 * @param {number} rows
 * @param {number} min_x
 * @param {number} max_x
 * @param {number} min_y
 * @param {number} max_y
 * @param {number} num_bearings
 * @param {number} num_ranges
 * @param {Float64Array | number[]} params
 * @returns {Float32Array}
 */
export function wasm_compute_polar_viewshed(dem, cols, rows, min_x, max_x, min_y, max_y, num_bearings, num_ranges, params) {
    const val3 = +cols;
    const val4 = +rows;
    const val5 = +min_x;
    const val6 = +max_x;
    const val7 = +min_y;
    const val8 = +max_y;
    const val9 = +num_bearings;
    const val10 = +num_ranges;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayF32ToWasm0(dem, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(params, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.wasm_compute_polar_viewshed(ptr0, len0, val3, val4, val5, val6, val7, val8, val9, val10, ptr1, len1);
    var v11 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v11;
}

/**
 * @param {Float32Array | number[]} dem
 * @param {number} cols
 * @param {number} rows
 * @param {number} min_x
 * @param {number} max_x
 * @param {number} min_y
 * @param {number} max_y
 * @param {number} num_bearings
 * @param {number} num_ranges
 * @param {number} start_bearing
 * @param {number} bearing_count
 * @param {Float64Array | number[]} params
 * @returns {Float32Array}
 */
export function wasm_compute_polar_viewshed_slice(dem, cols, rows, min_x, max_x, min_y, max_y, num_bearings, num_ranges, start_bearing, bearing_count, params) {
    const val3 = +cols;
    const val4 = +rows;
    const val5 = +min_x;
    const val6 = +max_x;
    const val7 = +min_y;
    const val8 = +max_y;
    const val9 = +num_bearings;
    const val10 = +num_ranges;
    const val11 = +start_bearing;
    const val12 = +bearing_count;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayF32ToWasm0(dem, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(params, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.wasm_compute_polar_viewshed_slice(ptr0, len0, val3, val4, val5, val6, val7, val8, val9, val10, val11, val12, ptr1, len1);
    var v13 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v13;
}

/**
 * Computes a polar viewshed slice against the pinned DEM.
 *
 * `params`: `[num_bearings, num_ranges, ...31 standard viewshed scalars]` (length >= 33)
 * or `[num_bearings, num_ranges, ...27 scalars]` when `sector_jammers` supplies the 4 sector powers.
 * Writes `bearing_count * num_ranges` floats into `out_sinr_db` and `bearing_count` floats
 * into `out_horizon_elev_deg`. Returns `bearing_count` written (`0` if unpinned/invalid).
 * @param {Float64Array | number[]} params
 * @param {Float64Array | number[]} sector_jammers
 * @param {number} start_bearing
 * @param {number} bearing_count
 * @param {Float32Array} out_sinr_db
 * @param {Float32Array} out_horizon_elev_deg
 * @returns {number}
 */
export function wasm_compute_polar_viewshed_slice_pinned(params, sector_jammers, start_bearing, bearing_count, out_sinr_db, out_horizon_elev_deg) {
    const val5 = +start_bearing;
    const val6 = +bearing_count;
    let ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3;
    try {
        ptr0 = passArrayF64ToWasm0(params, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(sector_jammers, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF32ToWasm0(out_sinr_db, wasm.__wbindgen_malloc);
        len2 = WASM_VECTOR_LEN;
        ptr3 = passArrayF32ToWasm0(out_horizon_elev_deg, wasm.__wbindgen_malloc);
        len3 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr3) { wasm.__wbindgen_free(ptr3, len3 * 4, 4); }
        if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 4, 4); }
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
        throw e;
    }
    const ret = wasm.wasm_compute_polar_viewshed_slice_pinned(ptr0, len0, ptr1, len1, val5, val6, ptr2, len2, out_sinr_db, ptr3, len3, out_horizon_elev_deg);
    return ret >>> 0;
}

/**
 * @param {Float32Array | number[]} dem
 * @param {number} cols
 * @param {number} rows
 * @param {number} min_x
 * @param {number} max_x
 * @param {number} min_y
 * @param {number} max_y
 * @param {Float64Array | number[]} rays
 * @param {number} wavelength_m
 * @param {number} r_eff_m
 * @param {number} step_interval_m
 * @param {number} pert_std_m
 * @returns {Float64Array}
 */
export function wasm_evaluate_batch_rays(dem, cols, rows, min_x, max_x, min_y, max_y, rays, wavelength_m, r_eff_m, step_interval_m, pert_std_m) {
    const val3 = +cols;
    const val4 = +rows;
    const val5 = +min_x;
    const val6 = +max_x;
    const val7 = +min_y;
    const val8 = +max_y;
    const val9 = +wavelength_m;
    const val10 = +r_eff_m;
    const val11 = +step_interval_m;
    const val12 = +pert_std_m;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArrayF32ToWasm0(dem, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(rays, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 4, 4); }
        throw e;
    }
    const ret = wasm.wasm_evaluate_batch_rays(ptr0, len0, val3, val4, val5, val6, val7, val8, ptr1, len1, val9, val10, val11, val12);
    var v13 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
    return v13;
}

/**
 * Evaluates a batch of RF terrain rays against the pinned DEM.
 *
 * `params`: `[wavelength_m, r_eff_m, step_interval_m, pert_std_m]` (length >= 3).
 * Writes 4 `f64` values per ray into `out_results` and returns the number of evaluated rays.
 * @param {Float64Array | number[]} ray_endpoints
 * @param {Float64Array | number[]} params
 * @param {Float64Array} out_results
 * @returns {number}
 */
export function wasm_evaluate_batch_rays_pinned(ray_endpoints, params, out_results) {
    let ptr0, len0, ptr1, len1, ptr2, len2;
    try {
        ptr0 = passArrayF64ToWasm0(ray_endpoints, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(params, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(out_results, wasm.__wbindgen_malloc);
        len2 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 8, 8); }
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
        throw e;
    }
    const ret = wasm.wasm_evaluate_batch_rays_pinned(ptr0, len0, ptr1, len1, ptr2, len2, out_results);
    return ret >>> 0;
}

/**
 * Runs the 8-connected Tobler A* walkable terrain pathfinder against the pinned DEM.
 *
 * `obstacles_flat`: stride-4 `[min_x, max_x, min_y, max_y, ...]`.
 * `out_waypoints_xyz`: pre-allocated output slice (stride-3 `[x, y, elev_m, ...]`).
 * `out_meta`: `[path_found (1.0/0.0), total_eta_s, total_dist_m, expansions]` (length >= 4).
 * Returns the number of waypoints written (`0` if unpinned or no walkable path exists).
 * @param {number} start_x
 * @param {number} start_y
 * @param {number} goal_x
 * @param {number} goal_y
 * @param {number} max_slope_deg
 * @param {boolean} is_vehicle
 * @param {Float64Array | number[]} obstacles_flat
 * @param {Float64Array} out_waypoints_xyz
 * @param {Float64Array} out_meta
 * @returns {number}
 */
export function wasm_find_walkable_path_astar_pinned(start_x, start_y, goal_x, goal_y, max_slope_deg, is_vehicle, obstacles_flat, out_waypoints_xyz, out_meta) {
    const val4 = +start_x;
    const val5 = +start_y;
    const val6 = +goal_x;
    const val7 = +goal_y;
    const val8 = +max_slope_deg;
    const val9 = +is_vehicle;
    let ptr0, len0, ptr1, len1, ptr2, len2;
    try {
        ptr0 = passArrayF64ToWasm0(obstacles_flat, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArrayF64ToWasm0(out_waypoints_xyz, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
        ptr2 = passArrayF64ToWasm0(out_meta, wasm.__wbindgen_malloc);
        len2 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr2) { wasm.__wbindgen_free(ptr2, len2 * 8, 8); }
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
        throw e;
    }
    const ret = wasm.wasm_find_walkable_path_astar_pinned(val4, val5, val6, val7, val8, val9, ptr0, len0, ptr1, len1, out_waypoints_xyz, ptr2, len2, out_meta);
    return ret >>> 0;
}

/**
 * @param {Float32Array | number[]} dem
 * @param {number} dem_cols
 * @param {number} dem_rows
 * @param {number} out_size
 * @param {number} min_x
 * @param {number} max_x
 * @param {number} min_y
 * @param {number} max_y
 * @param {number} fallback_min_elev_m
 * @returns {Uint8Array}
 */
export function wasm_generate_hillshade_rgba(dem, dem_cols, dem_rows, out_size, min_x, max_x, min_y, max_y, fallback_min_elev_m) {
    const val2 = +dem_cols;
    const val3 = +dem_rows;
    const val4 = +out_size;
    const val5 = +min_x;
    const val6 = +max_x;
    const val7 = +min_y;
    const val8 = +max_y;
    const val9 = +fallback_min_elev_m;
    const ptr0 = passArrayF32ToWasm0(dem, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.wasm_generate_hillshade_rgba(ptr0, len0, val2, val3, val4, val5, val6, val7, val8, val9);
    var v10 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v10;
}

/**
 * Rasterizes a square `out_size x out_size` RGBA hillshade directly from the pinned DEM.
 * Returns the number of RGBA bytes written (`out_size * out_size * 4`, or `0` if unpinned).
 * @param {number} out_size
 * @param {number} sun_azimuth_deg
 * @param {number} sun_altitude_deg
 * @param {number} z_factor
 * @param {Uint8Array} out_rgba
 * @returns {number}
 */
export function wasm_generate_hillshade_rgba_pinned(out_size, sun_azimuth_deg, sun_altitude_deg, z_factor, out_rgba) {
    const val2 = +out_size;
    const val3 = +sun_azimuth_deg;
    const val4 = +sun_altitude_deg;
    const val5 = +z_factor;
    var ptr0 = passArray8ToWasm0(out_rgba, wasm.__wbindgen_malloc);
    var len0 = WASM_VECTOR_LEN;
    const ret = wasm.wasm_generate_hillshade_rgba_pinned(val2, val3, val4, val5, ptr0, len0, out_rgba);
    return ret >>> 0;
}

/**
 * Returns `true` if a DEM raster is currently pinned in WASM linear memory.
 * @returns {boolean}
 */
export function wasm_is_dem_pinned() {
    const ret = wasm.wasm_is_dem_pinned();
    return ret !== 0;
}

/**
 * @param {number} v
 * @returns {number}
 */
export function wasm_knife_edge_loss_db(v) {
    const ret = wasm.wasm_knife_edge_loss_db(v);
    return ret;
}

/**
 * Pins a DEM elevation raster into Rust/WASM linear memory and returns a monotonic revision ID.
 * @param {Float32Array | number[]} dem
 * @param {number} cols
 * @param {number} rows
 * @param {number} min_x
 * @param {number} max_x
 * @param {number} min_y
 * @param {number} max_y
 * @returns {number}
 */
export function wasm_pin_dem(dem, cols, rows, min_x, max_x, min_y, max_y) {
    const val2 = +cols;
    const val3 = +rows;
    const val4 = +min_x;
    const val5 = +max_x;
    const val6 = +min_y;
    const val7 = +max_y;
    const ptr0 = passArrayF32ToWasm0(dem, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.wasm_pin_dem(ptr0, len0, val2, val3, val4, val5, val6, val7);
    return ret >>> 0;
}

/**
 * Unpins and frees the DEM raster stored in WASM linear memory.
 */
export function wasm_unpin_dem() {
    wasm.wasm_unpin_dem();
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_copy_to_typed_array_680b191e71920dc1: function(arg0, arg1, arg2) {
            new Uint8Array(arg2.buffer, arg2.byteOffset, arg2.byteLength).set(getArrayU8FromWasm0(arg0, arg1));
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./xband_physics_bg.js": import0,
    };
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('xband_physics_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
