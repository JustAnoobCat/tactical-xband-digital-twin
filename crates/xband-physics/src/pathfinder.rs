//! 8-connected A* walkable terrain pathfinder with Tobler 1993 Hiking Function edge weights,
//! hard slope limits, NaN/out-of-coverage void guards, and rectangular CAD obstacle avoidance.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

use crate::dem_raymarch::{sample_dem_bilinear, DemGridSpec};

/// Maximum number of A* node expansions per search (guarantees bounded latency in real-time loop).
pub const ASTAR_MAX_EXPANSIONS: usize = 4_096;

/// Minimum and maximum adaptive grid spacing in metres.
pub const ASTAR_MIN_STEP_M: f64 = 25.0;
pub const ASTAR_MAX_STEP_M: f64 = 60.0;

/// Tobler maximum walking / driving velocities (m/s).
pub const TOBLER_VMAX_SOLDIER_MS: f64 = 2.2;
pub const TOBLER_VMAX_VEHICLE_MS: f64 = 8.5;

#[derive(Debug, Clone)]
pub struct AStarPathResult {
    pub waypoints: Vec<[f64; 3]>,
    pub total_eta_s: f64,
    pub total_dist_m: f64,
    pub path_found: bool,
    pub expansions: usize,
}

#[derive(Debug, Clone, Copy)]
struct OpenEntry {
    f_score: f64,
    g_score: f64,
    gx: i32,
    gy: i32,
}

impl PartialEq for OpenEntry {
    fn eq(&self, other: &Self) -> bool {
        self.gx == other.gx
            && self.gy == other.gy
            && self.f_score.to_bits() == other.f_score.to_bits()
            && self.g_score.to_bits() == other.g_score.to_bits()
    }
}

impl Eq for OpenEntry {}

impl PartialOrd for OpenEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OpenEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse ordering so BinaryHeap pops the smallest f_score first
        other
            .f_score
            .total_cmp(&self.f_score)
            .then_with(|| other.g_score.total_cmp(&self.g_score))
            .then_with(|| other.gx.cmp(&self.gx))
            .then_with(|| other.gy.cmp(&self.gy))
    }
}

/// Computes Tobler 1993 walking/driving velocity (m/s) along a slope ratio `dz / ds`.
#[inline]
pub fn tobler_speed_ms(slope_ratio: f64, is_vehicle: bool) -> f64 {
    let v_max = if is_vehicle {
        TOBLER_VMAX_VEHICLE_MS
    } else {
        TOBLER_VMAX_SOLDIER_MS
    };
    (v_max * (-3.5 * (slope_ratio + 0.05).abs()).exp()).max(0.1)
}

/// Tests whether a 2D point `(x, y)` lies inside an axis-aligned obstacle box `[min_x, max_x, min_y, max_y]`.
#[inline]
fn point_in_obstacle(x: f64, y: f64, min_x: f64, max_x: f64, min_y: f64, max_y: f64) -> bool {
    x >= min_x && x <= max_x && y >= min_y && y <= max_y
}

/// Exact 2D Liang-Barsky / Slab intersection test between segment `(x0, y0) -> (x1, y1)`
/// and axis-aligned rectangle `[min_x, max_x, min_y, max_y]`.
#[inline]
fn segment_intersects_aabb(
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
) -> bool {
    if point_in_obstacle(x0, y0, min_x, max_x, min_y, max_y)
        || point_in_obstacle(x1, y1, min_x, max_x, min_y, max_y)
    {
        return true;
    }

    let dx = x1 - x0;
    let dy = y1 - y0;
    let mut t_min = 0.0_f64;
    let mut t_max = 1.0_f64;

    if dx.abs() < 1e-12 {
        if x0 < min_x || x0 > max_x {
            return false;
        }
    } else {
        let inv_dx = 1.0 / dx;
        let mut t1 = (min_x - x0) * inv_dx;
        let mut t2 = (max_x - x0) * inv_dx;
        if t1 > t2 {
            std::mem::swap(&mut t1, &mut t2);
        }
        t_min = t_min.max(t1);
        t_max = t_max.min(t2);
        if t_min > t_max {
            return false;
        }
    }

    if dy.abs() < 1e-12 {
        if y0 < min_y || y0 > max_y {
            return false;
        }
    } else {
        let inv_dy = 1.0 / dy;
        let mut t1 = (min_y - y0) * inv_dy;
        let mut t2 = (max_y - y0) * inv_dy;
        if t1 > t2 {
            std::mem::swap(&mut t1, &mut t2);
        }
        t_min = t_min.max(t1);
        t_max = t_max.min(t2);
        if t_min > t_max {
            return false;
        }
    }

    t_max >= 0.0 && t_min <= 1.0
}

fn segment_hits_any_obstacle(x0: f64, y0: f64, x1: f64, y1: f64, obstacles_flat: &[f64]) -> bool {
    let obs_count = obstacles_flat.len() / 4;
    for i in 0..obs_count {
        let b = i * 4;
        let min_x = obstacles_flat[b];
        let max_x = obstacles_flat[b + 1];
        let min_y = obstacles_flat[b + 2];
        let max_y = obstacles_flat[b + 3];
        if !min_x.is_finite() || !max_x.is_finite() || !min_y.is_finite() || !max_y.is_finite() {
            continue;
        }
        if segment_intersects_aabb(x0, y0, x1, y1, min_x, max_x, min_y, max_y) {
            return true;
        }
    }
    false
}

/// Evaluates whether a straight segment `(x0, y0) -> (x1, y1)` is 100% passable (no NaN voids,
/// no intermediate slope exceeding `max_slope_deg`, and no CAD obstacle intersection), returning
/// `Some((eta_s, horiz_dist_m, z_end))` if passable.
#[allow(clippy::too_many_arguments)]
fn evaluate_segment_cost<F: Fn(f64, f64) -> f64>(
    sample_elev: &F,
    x0: f64,
    y0: f64,
    z0: f64,
    x1: f64,
    y1: f64,
    max_slope_deg: f64,
    is_vehicle: bool,
    obstacles_flat: &[f64],
) -> Option<(f64, f64, f64)> {
    if !z0.is_finite() {
        return None;
    }
    if segment_hits_any_obstacle(x0, y0, x1, y1, obstacles_flat) {
        return None;
    }

    let dx = x1 - x0;
    let dy = y1 - y0;
    let dist = dx.hypot(dy);
    if dist < 1e-6 {
        return Some((0.0, 0.0, z0));
    }

    // Sub-step at <= 25 m so thin cliff ridges cannot be vaulted over
    let num_substeps = ((dist / 25.0).ceil() as usize).max(1);
    let step_dist = dist / (num_substeps as f64);
    let nx = -dy / dist;
    let ny = dx / dist;

    let mut prev_z = z0;
    let mut total_eta = 0.0_f64;

    for s in 1..=num_substeps {
        let u = (s as f64) / (num_substeps as f64);
        let sx = x0 + u * dx;
        let sy = y0 + u * dy;
        let sz = sample_elev(sx, sy);
        if !sz.is_finite() {
            return None;
        }
        let dz = sz - prev_z;
        let along_grade = dz.abs() / step_dist;
        let slope_deg = along_grade.atan().to_degrees();
        if slope_deg > max_slope_deg {
            return None;
        }
        if is_vehicle {
            let zp = sample_elev(sx + nx, sy + ny);
            let zm = sample_elev(sx - nx, sy - ny);
            if zp.is_finite() && zm.is_finite() {
                let cross_grade = (zp - zm).abs() * 0.5;
                let total_tilt_deg = along_grade.hypot(cross_grade).atan().to_degrees();
                if total_tilt_deg > max_slope_deg {
                    return None;
                }
            }
        }
        let speed = tobler_speed_ms(dz / step_dist, is_vehicle);
        total_eta += step_dist / speed;
        prev_z = sz;
    }

    Some((total_eta, dist, prev_z))
}

/// Removes collinear intermediate waypoints while verifying the merged segment remains valid.
fn simplify_collinear_waypoints<F: Fn(f64, f64) -> f64>(
    raw: &[[f64; 3]],
    sample_elev: &F,
    max_slope_deg: f64,
    is_vehicle: bool,
    obstacles_flat: &[f64],
) -> Vec<[f64; 3]> {
    if raw.len() <= 2 {
        return raw.to_vec();
    }
    let mut out: Vec<[f64; 3]> = Vec::with_capacity(raw.len());
    out.push(raw[0]);

    for i in 1..raw.len() - 1 {
        let prev = *out.last().unwrap();
        let curr = raw[i];
        let next = raw[i + 1];

        let ax = curr[0] - prev[0];
        let ay = curr[1] - prev[1];
        let bx = next[0] - curr[0];
        let by = next[1] - curr[1];
        let len_a = ax.hypot(ay);
        let len_b = bx.hypot(by);

        let is_collinear = if len_a > 1e-6 && len_b > 1e-6 {
            let cross = (ax * by - ay * bx).abs() / (len_a * len_b);
            let dot = (ax * bx + ay * by) / (len_a * len_b);
            cross < 1e-4 && dot > 0.0
        } else {
            true
        };

        if is_collinear
            && evaluate_segment_cost(
                sample_elev,
                prev[0],
                prev[1],
                prev[2],
                next[0],
                next[1],
                max_slope_deg,
                is_vehicle,
                obstacles_flat,
            )
            .is_some()
        {
            continue;
        }
        out.push(curr);
    }

    out.push(*raw.last().unwrap());
    out
}

/// Core generic 8-connected A* pathfinder over any elevation sampling closure.
#[allow(clippy::too_many_arguments)]
pub fn find_walkable_path_astar_with_sampler<F: Fn(f64, f64) -> f64>(
    sample_elev: F,
    start_x: f64,
    start_y: f64,
    goal_x: f64,
    goal_y: f64,
    max_slope_deg: f64,
    is_vehicle: bool,
    obstacles_flat: &[f64],
) -> AStarPathResult {
    let empty = AStarPathResult {
        waypoints: Vec::new(),
        total_eta_s: 0.0,
        total_dist_m: 0.0,
        path_found: false,
        expansions: 0,
    };

    if !start_x.is_finite()
        || !start_y.is_finite()
        || !goal_x.is_finite()
        || !goal_y.is_finite()
        || !max_slope_deg.is_finite()
        || max_slope_deg <= 0.0
    {
        return empty;
    }

    let start_z = sample_elev(start_x, start_y);
    let goal_z = sample_elev(goal_x, goal_y);
    if !start_z.is_finite() || !goal_z.is_finite() {
        return empty;
    }

    if segment_hits_any_obstacle(start_x, start_y, start_x, start_y, obstacles_flat)
        || segment_hits_any_obstacle(goal_x, goal_y, goal_x, goal_y, obstacles_flat)
    {
        return empty;
    }

    let direct_dist = (goal_x - start_x).hypot(goal_y - start_y);
    if direct_dist < 1.0 {
        return AStarPathResult {
            waypoints: vec![[start_x, start_y, start_z], [goal_x, goal_y, goal_z]],
            total_eta_s: 0.0,
            total_dist_m: direct_dist,
            path_found: true,
            expansions: 0,
        };
    }

    // Fast path: if straight direct path is completely walkable, return immediately
    if let Some((eta_s, dist_m, _)) = evaluate_segment_cost(
        &sample_elev,
        start_x,
        start_y,
        start_z,
        goal_x,
        goal_y,
        max_slope_deg,
        is_vehicle,
        obstacles_flat,
    ) {
        return AStarPathResult {
            waypoints: vec![[start_x, start_y, start_z], [goal_x, goal_y, goal_z]],
            total_eta_s: eta_s,
            total_dist_m: dist_m,
            path_found: true,
            expansions: 1,
        };
    }

    // Adaptive cell step in [25 m, 60 m]
    let cell_step_m = (direct_dist / 24.0).clamp(ASTAR_MIN_STEP_M, ASTAR_MAX_STEP_M);
    let v_max = if is_vehicle {
        TOBLER_VMAX_VEHICLE_MS
    } else {
        TOBLER_VMAX_SOLDIER_MS
    };

    let heuristic = |x: f64, y: f64| -> f64 { (goal_x - x).hypot(goal_y - y) / v_max };

    let mut open_heap: BinaryHeap<OpenEntry> = BinaryHeap::new();
    let mut g_scores: HashMap<(i32, i32), f64> = HashMap::with_capacity(512);
    let mut elev_cache: HashMap<(i32, i32), f64> = HashMap::with_capacity(512);
    let mut came_from: HashMap<(i32, i32), (i32, i32)> = HashMap::with_capacity(512);

    g_scores.insert((0, 0), 0.0);
    elev_cache.insert((0, 0), start_z);
    open_heap.push(OpenEntry {
        f_score: heuristic(start_x, start_y),
        g_score: 0.0,
        gx: 0,
        gy: 0,
    });

    const DIRS: [(i32, i32); 8] = [
        (1, 0),
        (-1, 0),
        (0, 1),
        (0, -1),
        (1, 1),
        (1, -1),
        (-1, 1),
        (-1, -1),
    ];

    let snap_radius_m = cell_step_m * 1.5;
    let mut expansions: usize = 0;
    let mut best_goal_parent: Option<(i32, i32)> = None;
    let mut best_goal_g = f64::INFINITY;

    while let Some(curr) = open_heap.pop() {
        let curr_key = (curr.gx, curr.gy);
        if let Some(&known_g) = g_scores.get(&curr_key) {
            if curr.g_score > known_g + 1e-9 {
                continue;
            }
        }
        if curr.f_score >= best_goal_g {
            break;
        }
        if expansions >= ASTAR_MAX_EXPANSIONS {
            break;
        }
        expansions += 1;

        let cx = start_x + (curr.gx as f64) * cell_step_m;
        let cy = start_y + (curr.gy as f64) * cell_step_m;
        let cz = *elev_cache.get(&curr_key).unwrap_or(&start_z);

        // Try snapping directly into exact goal coordinates when within snap radius
        let dist_to_goal = (goal_x - cx).hypot(goal_y - cy);
        if dist_to_goal <= snap_radius_m {
            if let Some((edge_eta, _, _)) = evaluate_segment_cost(
                &sample_elev,
                cx,
                cy,
                cz,
                goal_x,
                goal_y,
                max_slope_deg,
                is_vehicle,
                obstacles_flat,
            ) {
                let candidate_g = curr.g_score + edge_eta;
                if candidate_g < best_goal_g {
                    best_goal_g = candidate_g;
                    best_goal_parent = Some(curr_key);
                }
            }
        }

        for &(dx_g, dy_g) in &DIRS {
            let nx_g = curr.gx + dx_g;
            let ny_g = curr.gy + dy_g;
            let nkey = (nx_g, ny_g);

            let nx = start_x + (nx_g as f64) * cell_step_m;
            let ny = start_y + (ny_g as f64) * cell_step_m;

            let nz = if let Some(&cached_z) = elev_cache.get(&nkey) {
                cached_z
            } else {
                let sampled = sample_elev(nx, ny);
                elev_cache.insert(nkey, sampled);
                sampled
            };
            if !nz.is_finite() {
                continue;
            }

            let Some((edge_eta, _, _)) = evaluate_segment_cost(
                &sample_elev,
                cx,
                cy,
                cz,
                nx,
                ny,
                max_slope_deg,
                is_vehicle,
                obstacles_flat,
            ) else {
                continue;
            };

            let tentative_g = curr.g_score + edge_eta;
            if tentative_g >= best_goal_g {
                continue;
            }
            let prev_g = g_scores.get(&nkey).copied().unwrap_or(f64::INFINITY);
            if tentative_g + 1e-9 < prev_g {
                g_scores.insert(nkey, tentative_g);
                came_from.insert(nkey, curr_key);
                let f = tentative_g + heuristic(nx, ny);
                open_heap.push(OpenEntry {
                    f_score: f,
                    g_score: tentative_g,
                    gx: nx_g,
                    gy: ny_g,
                });
            }
        }
    }

    let Some(mut cur_key) = best_goal_parent else {
        return AStarPathResult {
            waypoints: Vec::new(),
            total_eta_s: 0.0,
            total_dist_m: 0.0,
            path_found: false,
            expansions,
        };
    };

    // Reconstruct raw polyline from start -> ... -> cur_key -> goal
    let mut rev_keys: Vec<(i32, i32)> = Vec::new();
    rev_keys.push(cur_key);
    while let Some(&parent) = came_from.get(&cur_key) {
        rev_keys.push(parent);
        cur_key = parent;
    }
    rev_keys.reverse();

    let mut raw_waypoints: Vec<[f64; 3]> = Vec::with_capacity(rev_keys.len() + 1);
    for (gx, gy) in rev_keys {
        let wx = start_x + (gx as f64) * cell_step_m;
        let wy = start_y + (gy as f64) * cell_step_m;
        let wz = *elev_cache.get(&(gx, gy)).unwrap_or(&start_z);
        raw_waypoints.push([wx, wy, wz]);
    }
    if let Some(last) = raw_waypoints.last() {
        if (last[0] - goal_x).hypot(last[1] - goal_y) > 0.5 {
            raw_waypoints.push([goal_x, goal_y, goal_z]);
        }
    }

    let simplified = simplify_collinear_waypoints(
        &raw_waypoints,
        &sample_elev,
        max_slope_deg,
        is_vehicle,
        obstacles_flat,
    );

    // Compute exact integrated Tobler ETA and distance over the final simplified polyline
    let mut total_eta_s = 0.0_f64;
    let mut total_dist_m = 0.0_f64;
    for w in simplified.windows(2) {
        if let Some((seg_eta, seg_dist, _)) = evaluate_segment_cost(
            &sample_elev,
            w[0][0],
            w[0][1],
            w[0][2],
            w[1][0],
            w[1][1],
            max_slope_deg,
            is_vehicle,
            obstacles_flat,
        ) {
            total_eta_s += seg_eta;
            total_dist_m += seg_dist;
        }
    }

    AStarPathResult {
        waypoints: simplified,
        total_eta_s,
        total_dist_m,
        path_found: true,
        expansions,
    }
}

/// Runs 8-connected Tobler A* pathfinding directly over a `DemGridSpec`.
#[allow(clippy::too_many_arguments)]
pub fn find_walkable_path_astar(
    spec: &DemGridSpec<'_>,
    start_x: f64,
    start_y: f64,
    goal_x: f64,
    goal_y: f64,
    max_slope_deg: f64,
    is_vehicle: bool,
    obstacles_flat: &[f64],
) -> AStarPathResult {
    find_walkable_path_astar_with_sampler(
        |x, y| {
            sample_dem_bilinear(
                spec.data,
                spec.cols,
                spec.rows,
                spec.min_x,
                spec.max_x,
                spec.min_y,
                spec.max_y,
                x,
                y,
            )
        },
        start_x,
        start_y,
        goal_x,
        goal_y,
        max_slope_deg,
        is_vehicle,
        obstacles_flat,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_astar_detours_around_u_shaped_obstacle_and_cliff() {
        // Flat 3500 m plateau with a U-shaped obstacle wall trapping direct East travel
        // Back wall at x in [120, 160], y in [-120, 120]
        // Top wing at x in [40, 160], y in [80, 120]
        // Bottom wing at x in [40, 160], y in [-120, -80]
        // Path from (0, 0) to (260, 0) MUST exit West/North-or-South around the U-trap!
        let obstacles: [f64; 12] = [
            120.0, 160.0, -120.0, 120.0, // vertical back wall
            40.0, 160.0, 80.0, 120.0, // upper arm
            40.0, 160.0, -120.0, -80.0, // lower arm
        ];
        let res = find_walkable_path_astar_with_sampler(
            |_x, _y| 3500.0,
            0.0,
            0.0,
            260.0,
            0.0,
            30.0,
            false,
            &obstacles,
        );
        assert!(res.path_found, "A* must escape U-shaped obstacle wall");
        assert!(res.waypoints.len() >= 3, "Detour must contain >= 3 waypoints");
        assert!(res.total_dist_m > 260.0, "Detour must be longer than blocked straight line");
        assert!(res.total_eta_s > 0.0);
        // Verify zero segment intersects any obstacle
        for w in res.waypoints.windows(2) {
            assert!(
                !segment_hits_any_obstacle(w[0][0], w[0][1], w[1][0], w[1][1], &obstacles),
                "A* output segment must never penetrate an obstacle"
            );
        }
    }

    #[test]
    fn test_astar_enforces_max_slope_soldier_vs_vehicle() {
        // Uniform 24° ramp along +X: passable for soldier (30°), impassable for vehicle (18°)
        let slope_rad = 24.0_f64.to_radians();
        let tan_s = slope_rad.tan();
        let ramp = move |x: f64, _y: f64| 3000.0 + x * tan_s;

        let soldier_res = find_walkable_path_astar_with_sampler(
            ramp, 0.0, 0.0, 200.0, 0.0, 30.0, false, &[],
        );
        assert!(soldier_res.path_found, "Soldier (30° limit) must climb 24° ramp");

        let vehicle_res = find_walkable_path_astar_with_sampler(
            ramp, 0.0, 0.0, 200.0, 0.0, 18.0, true, &[],
        );
        assert!(!vehicle_res.path_found, "Vehicle (18° limit) must reject 24° ramp");
    }

    #[test]
    fn test_astar_rejects_and_detours_around_nan_voids() {
        // NaN elevation chasm across x in [80, 140], y in [-80, 80]
        let chasm = |x: f64, y: f64| -> f64 {
            if (80.0..=140.0).contains(&x) && (-80.0..=80.0).contains(&y) {
                f64::NAN
            } else {
                3200.0
            }
        };

        let res = find_walkable_path_astar_with_sampler(
            chasm, 0.0, 0.0, 240.0, 0.0, 30.0, false, &[],
        );
        assert!(res.path_found, "A* must route around finite NaN chasm");
        assert!(res.waypoints.len() >= 3);
        for wp in &res.waypoints {
            assert!(wp[2].is_finite(), "Every waypoint elevation must be finite");
        }

        // Completely unmapped destination returns path_found = false
        let blocked = find_walkable_path_astar_with_sampler(
            chasm, 0.0, 0.0, 110.0, 0.0, 30.0, false, &[],
        );
        assert!(!blocked.path_found, "Goal inside NaN void must fail cleanly");
    }
}
