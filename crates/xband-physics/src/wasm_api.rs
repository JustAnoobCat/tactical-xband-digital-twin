//! WebAssembly bindings (`wasm-bindgen`) for `xband-physics`.
//!
//! Preserves 100% backward compatibility with all existing stateless `wasm_*` exports
//! while adding stateful pinned DEM linear-memory storage (`PINNED_DEM`) to eliminate
//! per-call 1 MB JS->WASM DEM copies across ray-marching, viewshed, hillshade, and A*.

use std::cell::{Cell, RefCell};

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

use crate::dem_raymarch::{evaluate_batch_rays, itu_knife_edge_loss_db, DemGridSpec};
use crate::hillshade::{generate_hillshade_rgba, generate_hillshade_rgba_with_sun_into};
use crate::pathfinder::find_walkable_path_astar;
use crate::viewshed::{
    compute_polar_viewshed_into, compute_polar_viewshed_slice_into, ViewshedParams,
};

struct PinnedDem {
    elevations: Vec<f32>,
    cols: usize,
    rows: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    revision: u32,
}

impl PinnedDem {
    #[inline]
    fn as_grid_spec(&self) -> DemGridSpec<'_> {
        DemGridSpec {
            data: &self.elevations,
            cols: self.cols,
            rows: self.rows,
            min_x: self.min_x,
            max_x: self.max_x,
            min_y: self.min_y,
            max_y: self.max_y,
        }
    }
}

thread_local! {
    static PINNED_DEM: RefCell<Option<PinnedDem>> = const { RefCell::new(None) };
    static PIN_REVISION_COUNTER: Cell<u32> = const { Cell::new(0) };
}

// ============================================================================
// Stateless Backward-Compatible Exports (Unchanged API)
// ============================================================================

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn wasm_knife_edge_loss_db(v: f64) -> f64 {
    itu_knife_edge_loss_db(v)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_evaluate_batch_rays(
    dem: &[f32],
    cols: usize,
    rows: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    rays: &[f64],
    wavelength_m: f64,
    r_eff_m: f64,
    step_interval_m: f64,
    pert_std_m: f64,
) -> Vec<f64> {
    let ray_count = rays.len() / 6;
    let mut out = vec![0.0f64; ray_count * 4];
    let spec = DemGridSpec {
        data: dem,
        cols,
        rows,
        min_x,
        max_x,
        min_y,
        max_y,
    };
    evaluate_batch_rays(
        &spec,
        rays,
        wavelength_m,
        r_eff_m,
        step_interval_m,
        pert_std_m,
        &mut out,
    );
    out
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_generate_hillshade_rgba(
    dem: &[f32],
    dem_cols: usize,
    dem_rows: usize,
    out_size: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    fallback_min_elev_m: f64,
) -> Vec<u8> {
    generate_hillshade_rgba(
        dem,
        dem_cols,
        dem_rows,
        out_size,
        min_x,
        max_x,
        min_y,
        max_y,
        fallback_min_elev_m,
    )
}

fn unpack_viewshed_params(
    num_bearings: usize,
    num_ranges: usize,
    params: &[f64],
) -> Option<ViewshedParams> {
    if params.len() < 31 || num_bearings == 0 || num_ranges == 0 {
        return None;
    }
    Some(ViewshedParams {
        num_bearings,
        num_ranges,
        r_min_m: params[0],
        r_step_m: params[1],
        acn_pos: [params[2], params[3], params[4]],
        heading_deg: params[5],
        pitch_deg: params[6],
        bank_deg: params[7],
        carrier_freq_hz: params[8],
        speed_of_light: params[9],
        channel_bandwidth_hz: params[10],
        acn_antenna_gain_dbi: params[11],
        acn_noise_figure_db: params[12],
        soldier_tx_power_dbm: params[13],
        soldier_antenna_gain_dbi: params[14],
        cable_loss_db: params[15],
        implementation_margin_db: params[16],
        boltzmann_constant: params[17],
        hpbw_az_deg: params[18],
        hpbw_el_deg: params[19],
        downtilt_deg: params[20],
        r_eff_m: params[21],
        atmospheric_temp_k: params[22],
        rain_rate_mmh: params[23],
        rain_cell_length_km: params[24],
        freezing_isotherm_m: params[25],
        jammer_enabled: params[26] > 0.5,
        jammer_by_sector: [params[27], params[28], params[29], params[30]],
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_compute_polar_viewshed(
    dem: &[f32],
    cols: usize,
    rows: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    num_bearings: usize,
    num_ranges: usize,
    params: &[f64],
) -> Vec<f32> {
    let Some(vp) = unpack_viewshed_params(num_bearings, num_ranges, params) else {
        return Vec::new();
    };
    let grid_len = num_bearings * num_ranges;
    let mut out = vec![0.0f32; grid_len + num_bearings];
    let (sinr_slice, horizon_slice) = out.split_at_mut(grid_len);
    let spec = DemGridSpec {
        data: dem,
        cols,
        rows,
        min_x,
        max_x,
        min_y,
        max_y,
    };
    compute_polar_viewshed_into(&spec, &vp, sinr_slice, horizon_slice);
    out
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_compute_polar_viewshed_slice(
    dem: &[f32],
    cols: usize,
    rows: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    num_bearings: usize,
    num_ranges: usize,
    start_bearing: usize,
    bearing_count: usize,
    params: &[f64],
) -> Vec<f32> {
    if bearing_count == 0 {
        return Vec::new();
    }
    let Some(vp) = unpack_viewshed_params(num_bearings, num_ranges, params) else {
        return Vec::new();
    };
    let slice_len = bearing_count * num_ranges;
    let mut out = vec![0.0f32; slice_len + bearing_count];
    let (sinr_slice, horizon_slice) = out.split_at_mut(slice_len);
    let spec = DemGridSpec {
        data: dem,
        cols,
        rows,
        min_x,
        max_x,
        min_y,
        max_y,
    };
    compute_polar_viewshed_slice_into(
        &spec,
        &vp,
        start_bearing,
        bearing_count,
        sinr_slice,
        horizon_slice,
    );
    out
}

// ============================================================================
// POLISH-B (v5.5.0) Stateful Pinned DEM Exports (Zero Per-Call DEM Copies)
// ============================================================================

/// Pins a DEM elevation raster into Rust/WASM linear memory and returns a monotonic revision ID.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_pin_dem(
    dem: &[f32],
    cols: usize,
    rows: usize,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
) -> u32 {
    if cols == 0 || rows == 0 || dem.len() < cols * rows {
        return 0;
    }
    let rev = PIN_REVISION_COUNTER.with(|c| {
        let next = c.get().wrapping_add(1).max(1);
        c.set(next);
        next
    });
    let pinned = PinnedDem {
        elevations: dem[..cols * rows].to_vec(),
        cols,
        rows,
        min_x,
        max_x,
        min_y,
        max_y,
        revision: rev,
    };
    PINNED_DEM.with(|slot| {
        *slot.borrow_mut() = Some(pinned);
    });
    rev
}

/// Unpins and frees the DEM raster stored in WASM linear memory.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn wasm_unpin_dem() {
    PINNED_DEM.with(|slot| {
        *slot.borrow_mut() = None;
    });
}

/// Returns `true` if a DEM raster is currently pinned in WASM linear memory.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn wasm_is_dem_pinned() -> bool {
    PINNED_DEM.with(|slot| slot.borrow().is_some())
}

/// Evaluates a batch of RF terrain rays against the pinned DEM.
///
/// `params`: `[wavelength_m, r_eff_m, step_interval_m, pert_std_m]` (length >= 3).
/// Writes 4 `f64` values per ray into `out_results` and returns the number of evaluated rays.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn wasm_evaluate_batch_rays_pinned(
    ray_endpoints: &[f64],
    params: &[f64],
    out_results: &mut [f64],
) -> usize {
    if params.len() < 3 {
        return 0;
    }
    let ray_count = ray_endpoints.len() / 6;
    if ray_count == 0 || out_results.len() < ray_count * 4 {
        return 0;
    }
    let wavelength_m = params[0];
    let r_eff_m = params[1];
    let step_interval_m = params[2];
    let pert_std_m = if params.len() >= 4 { params[3] } else { 0.0 };

    PINNED_DEM.with(|slot| {
        let borrow = slot.borrow();
        let Some(ref pinned) = *borrow else {
            return 0;
        };
        let spec = pinned.as_grid_spec();
        evaluate_batch_rays(
            &spec,
            ray_endpoints,
            wavelength_m,
            r_eff_m,
            step_interval_m,
            pert_std_m,
            out_results,
        );
        let _ = pinned.revision;
        ray_count
    })
}

/// Computes a polar viewshed slice against the pinned DEM.
///
/// `params`: `[num_bearings, num_ranges, ...31 standard viewshed scalars]` (length >= 33)
/// or `[num_bearings, num_ranges, ...27 scalars]` when `sector_jammers` supplies the 4 sector powers.
/// Writes `bearing_count * num_ranges` floats into `out_sinr_db` and `bearing_count` floats
/// into `out_horizon_elev_deg`. Returns `bearing_count` written (`0` if unpinned/invalid).
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_compute_polar_viewshed_slice_pinned(
    params: &[f64],
    sector_jammers: &[f64],
    start_bearing: usize,
    bearing_count: usize,
    out_sinr_db: &mut [f32],
    out_horizon_elev_deg: &mut [f32],
) -> usize {
    if bearing_count == 0 || params.len() < 29 {
        return 0;
    }
    let num_bearings = params[0].max(0.0) as usize;
    let num_ranges = params[1].max(0.0) as usize;
    if num_bearings == 0 || num_ranges == 0 {
        return 0;
    }
    let needed_sinr = bearing_count * num_ranges;
    if out_sinr_db.len() < needed_sinr || out_horizon_elev_deg.len() < bearing_count {
        return 0;
    }

    let mut packed31 = [0.0f64; 31];
    let copy_len = (params.len() - 2).min(31);
    packed31[..copy_len].copy_from_slice(&params[2..2 + copy_len]);
    if sector_jammers.len() >= 4 {
        packed31[27] = sector_jammers[0];
        packed31[28] = sector_jammers[1];
        packed31[29] = sector_jammers[2];
        packed31[30] = sector_jammers[3];
    }

    let Some(vp) = unpack_viewshed_params(num_bearings, num_ranges, &packed31) else {
        return 0;
    };

    PINNED_DEM.with(|slot| {
        let borrow = slot.borrow();
        let Some(ref pinned) = *borrow else {
            return 0;
        };
        let spec = pinned.as_grid_spec();
        compute_polar_viewshed_slice_into(
            &spec,
            &vp,
            start_bearing,
            bearing_count,
            &mut out_sinr_db[..needed_sinr],
            &mut out_horizon_elev_deg[..bearing_count],
        );
        bearing_count
    })
}

/// Rasterizes a square `out_size x out_size` RGBA hillshade directly from the pinned DEM.
/// Returns the number of RGBA bytes written (`out_size * out_size * 4`, or `0` if unpinned).
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub fn wasm_generate_hillshade_rgba_pinned(
    out_size: usize,
    sun_azimuth_deg: f64,
    sun_altitude_deg: f64,
    z_factor: f64,
    out_rgba: &mut [u8],
) -> usize {
    PINNED_DEM.with(|slot| {
        let borrow = slot.borrow();
        let Some(ref pinned) = *borrow else {
            return 0;
        };
        let mut scratch = Vec::new();
        generate_hillshade_rgba_with_sun_into(
            &pinned.elevations,
            pinned.cols,
            pinned.rows,
            out_size,
            pinned.min_x,
            pinned.max_x,
            pinned.min_y,
            pinned.max_y,
            0.0,
            sun_azimuth_deg,
            sun_altitude_deg,
            z_factor,
            &mut scratch,
            out_rgba,
        )
    })
}

/// Runs the 8-connected Tobler A* walkable terrain pathfinder against the pinned DEM.
///
/// `obstacles_flat`: stride-4 `[min_x, max_x, min_y, max_y, ...]`.
/// `out_waypoints_xyz`: pre-allocated output slice (stride-3 `[x, y, elev_m, ...]`).
/// `out_meta`: `[path_found (1.0/0.0), total_eta_s, total_dist_m, expansions]` (length >= 4).
/// Returns the number of waypoints written (`0` if unpinned or no walkable path exists).
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[allow(clippy::too_many_arguments)]
pub fn wasm_find_walkable_path_astar_pinned(
    start_x: f64,
    start_y: f64,
    goal_x: f64,
    goal_y: f64,
    max_slope_deg: f64,
    is_vehicle: bool,
    obstacles_flat: &[f64],
    out_waypoints_xyz: &mut [f64],
    out_meta: &mut [f64],
) -> usize {
    if out_meta.len() >= 4 {
        out_meta[0] = 0.0;
        out_meta[1] = 0.0;
        out_meta[2] = 0.0;
        out_meta[3] = 0.0;
    }

    PINNED_DEM.with(|slot| {
        let borrow = slot.borrow();
        let Some(ref pinned) = *borrow else {
            return 0;
        };
        let spec = pinned.as_grid_spec();
        let res = find_walkable_path_astar(
            &spec,
            start_x,
            start_y,
            goal_x,
            goal_y,
            max_slope_deg,
            is_vehicle,
            obstacles_flat,
        );
        if out_meta.len() >= 4 {
            out_meta[0] = if res.path_found { 1.0 } else { 0.0 };
            out_meta[1] = res.total_eta_s;
            out_meta[2] = res.total_dist_m;
            out_meta[3] = res.expansions as f64;
        }
        if !res.path_found {
            return 0;
        }
        let max_wp = out_waypoints_xyz.len() / 3;
        let write_count = res.waypoints.len().min(max_wp);
        for (i, wp) in res.waypoints.iter().take(write_count).enumerate() {
            let b = i * 3;
            out_waypoints_xyz[b] = wp[0];
            out_waypoints_xyz[b + 1] = wp[1];
            out_waypoints_xyz[b + 2] = wp[2];
        }
        write_count
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_dem(size: usize) -> Vec<f32> {
        let mut dem = vec![0.0f32; size * size];
        for r in 0..size {
            for c in 0..size {
                let x = (c as f64 / (size - 1) as f64) * 2.0 - 1.0;
                let y = 1.0 - (r as f64 / (size - 1) as f64) * 2.0;
                let ridge = 1400.0 * (-(x * 3.0).powi(2)).exp() * (-(y * 2.0).powi(2)).exp();
                dem[r * size + c] = (3200.0 + ridge + 200.0 * x.sin()) as f32;
            }
        }
        dem
    }

    #[test]
    fn test_pinned_dem_lifecycle_and_bit_exact_parity() {
        let size = 64usize;
        let dem = build_synthetic_dem(size);
        let min_x = -20_000.0;
        let max_x = 20_000.0;
        let min_y = -20_000.0;
        let max_y = 20_000.0;

        wasm_unpin_dem();
        assert!(!wasm_is_dem_pinned());

        let rev1 = wasm_pin_dem(&dem, size, size, min_x, max_x, min_y, max_y);
        assert!(rev1 >= 1);
        assert!(wasm_is_dem_pinned());

        // 1. Batch rays bit-exact parity
        let rays: [f64; 12] = [
            -8000.0, -5000.0, 3400.0, 8000.0, 5000.0, 5500.0, // ray 0
            -4000.0, 4000.0, 3500.0, 4000.0, -4000.0, 5200.0, // ray 1
        ];
        let wavelength_m = 299_792_458.0 / 8.0e9;
        let r_eff_m = 8_494_666.6667;
        let stateless_rays = wasm_evaluate_batch_rays(
            &dem,
            size,
            size,
            min_x,
            max_x,
            min_y,
            max_y,
            &rays,
            wavelength_m,
            r_eff_m,
            100.0,
            0.0,
        );
        let mut pinned_rays = vec![0.0f64; 8];
        let evaluated = wasm_evaluate_batch_rays_pinned(
            &rays,
            &[wavelength_m, r_eff_m, 100.0, 0.0],
            &mut pinned_rays,
        );
        assert_eq!(evaluated, 2);
        for (a, b) in stateless_rays.iter().zip(pinned_rays.iter()) {
            assert_eq!(a.to_bits(), b.to_bits(), "Pinned batch ray must be bit-identical");
        }

        // 2. Polar viewshed slice bit-exact parity
        let num_bearings = 36usize;
        let num_ranges = 20usize;
        let base_params: [f64; 31] = [
            500.0, 500.0, 0.0, 0.0, 6200.0, 90.0, 0.0, 0.0, 8.0e9, 299_792_458.0, 20.0e6, 12.0,
            5.0, 30.0, 3.0, 2.0, 2.0, 1.380649e-23, 90.0, 40.0, 25.0, r_eff_m, 270.0, 0.0, 4.0,
            4000.0, 1.0, -110.0, -120.0, -130.0, -140.0,
        ];
        let stateless_vs = wasm_compute_polar_viewshed_slice(
            &dem,
            size,
            size,
            min_x,
            max_x,
            min_y,
            max_y,
            num_bearings,
            num_ranges,
            4,
            8,
            &base_params,
        );
        let mut pinned_params = Vec::with_capacity(33);
        pinned_params.push(num_bearings as f64);
        pinned_params.push(num_ranges as f64);
        pinned_params.extend_from_slice(&base_params);
        let mut out_sinr = vec![0.0f32; 8 * num_ranges];
        let mut out_horizon = vec![0.0f32; 8];
        let written_b = wasm_compute_polar_viewshed_slice_pinned(
            &pinned_params,
            &[-110.0, -120.0, -130.0, -140.0],
            4,
            8,
            &mut out_sinr,
            &mut out_horizon,
        );
        assert_eq!(written_b, 8);
        let (stateless_sinr, stateless_hor) = stateless_vs.split_at(8 * num_ranges);
        for (a, b) in stateless_sinr.iter().zip(out_sinr.iter()) {
            assert_eq!(a.to_bits(), b.to_bits(), "Pinned viewshed SINR must be bit-identical");
        }
        for (a, b) in stateless_hor.iter().zip(out_horizon.iter()) {
            assert_eq!(
                a.to_bits(),
                b.to_bits(),
                "Pinned viewshed horizon must be bit-identical"
            );
        }

        // 3. Hillshade bit-exact parity
        let stateless_hs = wasm_generate_hillshade_rgba(
            &dem, size, size, size, min_x, max_x, min_y, max_y, 0.0,
        );
        let mut pinned_hs = vec![0u8; size * size * 4];
        let hs_bytes = wasm_generate_hillshade_rgba_pinned(size, 315.0, 45.0, 2.4, &mut pinned_hs);
        assert_eq!(hs_bytes, size * size * 4);
        assert_eq!(stateless_hs, pinned_hs, "Pinned hillshade must be bit-identical");

        // 4. Pinned A* pathfinder smoke check
        let mut wp_buf = vec![0.0f64; 128 * 3];
        let mut meta = [0.0f64; 4];
        let wp_count = wasm_find_walkable_path_astar_pinned(
            -5000.0,
            -5000.0,
            -4600.0,
            -5000.0,
            30.0,
            false,
            &[],
            &mut wp_buf,
            &mut meta,
        );
        assert!(wp_count >= 2 && meta[0] == 1.0);

        // 5. Unpinning frees DEM cleanly
        wasm_unpin_dem();
        assert!(!wasm_is_dem_pinned());
        assert_eq!(
            wasm_evaluate_batch_rays_pinned(&rays, &[wavelength_m, r_eff_m, 100.0, 0.0], &mut pinned_rays),
            0
        );
    }
}
