/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Strictly Typed Telemetry DOM Updaters Controller (SPEC-V3-09)
 *
 * Extracted from monolithic index.html into a modular, headless-testable,
 * strictly typed controller.
 * Operates at 50 Hz discrete-event updates with signature diffing,
 * zero per-frame DOM thrashing, and strict XSS sanitization via escapeHtml.
 */

import { escapeHtml } from '../domSafety';
import {
  HiFiPhysicsTelemetry,
  TransportAbrTelemetry,
  EwEccmTelemetry,
  ConstellationMobilityTelemetry,
} from '../../shared/workerProtocol';
import { QosNetworkSlaReport } from '../../core/qosSlaEngine';
import { classifyLinkCommunicationStatus, LinkStatusTelemetryInput } from '../../core/linkStatusClassifier';

// ============================================================================
// Types & Contracts
// ============================================================================

export interface BiomeTelemetryState {
  readonly biome_id?: string;
  readonly terrain_mode?: string;
  readonly frame?: { readonly terrain_mode?: string; readonly biome_id?: string };
  readonly biome_em_enabled?: boolean;
  readonly polarization_mode?: string;
  readonly mean_two_ray_gain_db?: number;
  readonly mean_foliage_loss_db?: number;
  readonly mean_dust_loss_db?: number;
  readonly mean_pol_loss_db?: number;
}

export interface FleetTerminalTelemetry extends LinkStatusTelemetryInput {
  readonly node_id: number;
  readonly name?: string;
  readonly team_id?: string;
  readonly team_name?: string;
  readonly active_sector_id?: number;
  readonly sector_id?: number;
  readonly modcod_name?: string;
  readonly modcod?: string;
  readonly two_hop_active?: boolean;
  readonly peer_relay_active?: boolean;
  readonly is_relay?: boolean;
  readonly node_type?: string;
  readonly link_outage?: boolean;
}

export interface TelemetryDomUpdatersDeps {
  readonly onSelectNode?: (nodeId: number | string) => void;
  readonly onEditNode?: (nodeId: number) => void;
  readonly getSelectedTeamFilter?: () => string | null;
  readonly getCheckedFleetNodeIds?: () => ReadonlySet<number>;
  readonly onToggleFleetNodeCheck?: (nodeId: number, checked: boolean) => void;
  readonly documentRef?: Document;
}

export interface TelemetryDomUpdaters {
  readonly updateHiFiPhysicsUI: (
    hifi?: HiFiPhysicsTelemetry | null,
    transportAbr?: TransportAbrTelemetry | null,
    ewEccm?: EwEccmTelemetry | null,
    constellationMobility?: ConstellationMobilityTelemetry | null
  ) => void;
  readonly updateBiomePhysicsUI: (msg?: BiomeTelemetryState | null) => void;
  readonly updateConstellationMobilityUI: (
    constellationMobility?: ConstellationMobilityTelemetry | null
  ) => void;
  readonly updateOpsQosSlaUI: (
    report?: Partial<QosNetworkSlaReport> | null,
    nodes?: readonly unknown[] | null
  ) => void;
  readonly renderOpsFleetRegistry: (
    nodes: readonly FleetTerminalTelemetry[],
    selectedNodeId?: number | string | null
  ) => void;
  readonly updateTopbarAggregateThroughput: (rxGoodputMbps: number | string) => void;
  readonly resetTelemetryDomState: () => void;
  readonly getOpsFleetSignature: () => string;
}

// ============================================================================
// Select Focus / Interaction Guard
// ============================================================================

/**
 * Returns true when a <select> is focused or actively interacting (menu open),
 * so telemetry-driven option rebuilds or value overwrites defer cleanly.
 */
export function shouldDeferSelectMutation(selectEl: HTMLSelectElement | null): boolean {
  if (!selectEl) return false;
  if (selectEl.dataset?.selectInteracting === 'true') return true;
  const doc = selectEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (doc && doc.activeElement === selectEl) return true;
  return false;
}

// ============================================================================
// Controller Factory
// ============================================================================

export function createTelemetryDomUpdaters(deps?: TelemetryDomUpdatersDeps): TelemetryDomUpdaters {
  const getDoc = (): Document | undefined => {
    if (deps?.documentRef) return deps.documentRef;
    if (typeof document !== 'undefined') return document;
    return undefined;
  };

  const $ = (id: string): HTMLElement | null => {
    const doc = getDoc();
    return doc ? doc.getElementById(id) : null;
  };

  const setTextIfChanged = (el: HTMLElement | null, text: string): void => {
    if (el && el.textContent !== text) el.textContent = text;
  };
  const setClassIfChanged = (el: HTMLElement | null, cls: string): void => {
    if (el && el.className !== cls) el.className = cls;
  };
  const setStyleColorIfChanged = (el: HTMLElement | null, color: string): void => {
    if (el && el.style.color !== color) el.style.color = color;
  };
  const setStyleWidthIfChanged = (el: HTMLElement | null, width: string): void => {
    if (el && el.style.width !== width) el.style.width = width;
  };
  const setStyleBgIfChanged = (el: HTMLElement | null, bg: string): void => {
    if (el && el.style.backgroundColor !== bg) el.style.backgroundColor = bg;
  };

  let lastOpsFleetSignature = '';

  function resetTelemetryDomState(): void {
    lastOpsFleetSignature = '';
    setTextIfChanged($('topbar-agg-thruput'), '-- Mbps');
  }

  function getOpsFleetSignature(): string {
    return lastOpsFleetSignature;
  }

  function updateTopbarAggregateThroughput(rxGoodputMbps: number | string): void {
    const topThru = $('topbar-agg-thruput');
    if (!topThru) return;

    if (typeof rxGoodputMbps === 'number') {
      setTextIfChanged(
        topThru,
        Number.isFinite(rxGoodputMbps) ? `${rxGoodputMbps.toFixed(2)} Mbps` : '-- Mbps'
      );
    } else if (typeof rxGoodputMbps === 'string' && rxGoodputMbps.trim().length > 0) {
      setTextIfChanged(topThru, rxGoodputMbps);
    } else {
      setTextIfChanged(topThru, '-- Mbps');
    }
  }

  function updateHiFiPhysicsUI(
    hifi?: HiFiPhysicsTelemetry | null,
    transportAbr?: TransportAbrTelemetry | null,
    ewEccm?: EwEccmTelemetry | null,
    constellationMobility?: ConstellationMobilityTelemetry | null
  ): void {
    const doc = getDoc();
    if (!doc) return;
    if (!hifi && !transportAbr && !ewEccm && !constellationMobility) return;
    const flags = hifi?.enabled_flags;

    const attBox = $('toggle-hifi-attitude') as HTMLInputElement | null;
    if (attBox && doc.activeElement !== attBox) {
      attBox.checked = Boolean(flags?.enableAirframeShadowing);
    }

    const ricBox = $('toggle-hifi-rician') as HTMLInputElement | null;
    if (ricBox && doc.activeElement !== ricBox) {
      ricBox.checked = Boolean(flags?.enableCorrelatedRicianFading);
    }

    const harqBox = $('toggle-hifi-harq') as HTMLInputElement | null;
    if (harqBox && doc.activeElement !== harqBox) {
      harqBox.checked = Boolean(flags?.enableMacPhyFeedback);
    }

    const dubBox = $('toggle-hifi-dubins') as HTMLInputElement | null;
    if (dubBox && doc.activeElement !== dubBox) {
      dubBox.checked = Boolean(flags?.enableDubinsKinematics);
    }

    const viewBox = $('toggle-hifi-viewshed-parity') as HTMLInputElement | null;
    if (viewBox && doc.activeElement !== viewBox) {
      viewBox.checked = flags?.viewshedFidelityMode === 'link-budget-parity';
    }

    const abrBox = $('toggle-hifi-abr') as HTMLInputElement | null;
    const abrActive = transportAbr?.enabled ?? false;
    if (abrBox && doc.activeElement !== abrBox) {
      abrBox.checked = Boolean(abrActive);
    }

    const allOn = Boolean(
      flags?.enableAirframeShadowing &&
        flags?.enableCorrelatedRicianFading &&
        flags?.enableMacPhyFeedback &&
        flags?.enableDubinsKinematics &&
        flags?.viewshedFidelityMode === 'link-budget-parity' &&
        abrActive
    );
    const btn = $('btn-hifi-all-toggle');
    setTextIfChanged(btn, allOn ? 'Baseline Mode' : 'Enable All Models');

    const attReadout = $('hifi-attitude-readout');
    if (attReadout) {
      if (flags?.enableAirframeShadowing) {
        const roll = (hifi?.uav_roll_deg ?? 0).toFixed(1);
        const pitch = (hifi?.uav_pitch_deg ?? 0).toFixed(1);
        const meanLoss = (hifi?.mean_airframe_shadow_loss_db ?? 0).toFixed(1);
        const maxLoss = (hifi?.max_airframe_shadow_loss_db ?? 0).toFixed(1);
        setTextIfChanged(attReadout, `R:${roll} deg P:${pitch} deg | Loss:${meanLoss} dB (max ${maxLoss} dB)`);
        setStyleColorIfChanged(attReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(attReadout, 'Off (0.0 dB)');
        setStyleColorIfChanged(attReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const ricReadout = $('hifi-rician-readout');
    if (ricReadout) {
      if (flags?.enableCorrelatedRicianFading) {
        const fading = (hifi?.mean_correlated_fading_db ?? 0).toFixed(1);
        const coh = (hifi?.coherence_time_ms ?? 0).toFixed(1);
        setTextIfChanged(ricReadout, `Fading: ${fading} dB | Tc: ${coh} ms`);
        setStyleColorIfChanged(ricReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(ricReadout, 'Off (AWGN)');
        setStyleColorIfChanged(ricReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const harqReadout = $('hifi-harq-readout');
    if (harqReadout) {
      if (flags?.enableMacPhyFeedback) {
        const lag = hifi?.cqi_lag_frames ?? 0;
        const olla = (hifi?.mean_olla_offset_db ?? 0).toFixed(1);
        const retx = hifi?.harq_retransmissions_total ?? 0;
        const guardEff = ((hifi?.dynamic_guard_efficiency ?? 1) * 100).toFixed(1);
        setTextIfChanged(harqReadout, `Lag:${lag}f | OLLA:${olla} dB | Retx:${retx} | Guard:${guardEff}%`);
        setStyleColorIfChanged(harqReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(harqReadout, 'Off (Static Guard)');
        setStyleColorIfChanged(harqReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const dubReadout = $('hifi-dubins-readout');
    if (dubReadout) {
      if (flags?.enableDubinsKinematics) {
        const rMin = (hifi?.dubins_min_turn_radius_m ?? 0).toFixed(0);
        setTextIfChanged(dubReadout, `R_min: ${rMin} m | Kinematics Active`);
        setStyleColorIfChanged(dubReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(dubReadout, 'Off (Unconstrained)');
        setStyleColorIfChanged(dubReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const viewReadout = $('hifi-viewshed-readout');
    if (viewReadout) {
      if (flags?.viewshedFidelityMode === 'link-budget-parity') {
        setTextIfChanged(viewReadout, 'Mode: LINK-BUDGET-PARITY (Ray Marching)');
        setStyleColorIfChanged(viewReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(viewReadout, 'Mode: FAST (Amortized)');
        setStyleColorIfChanged(viewReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const abrReadout = $('hifi-abr-readout');
    if (abrReadout) {
      if (abrActive) {
        const cwnd = (transportAbr?.mean_cwnd_packets ?? 0).toFixed(1);
        const rate = (transportAbr?.mean_video_bitrate_mbps ?? 0).toFixed(2);
        const tier = transportAbr?.active_video_tier_label ?? '1080P_HD';
        const scale = (transportAbr?.mean_closed_loop_capacity_scale ?? 1.0).toFixed(2);
        setTextIfChanged(abrReadout, `${tier} (${rate} Mbps) | Cwnd:${cwnd} | Scale:${scale}`);
        setStyleColorIfChanged(abrReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(abrReadout, 'Off (Fixed Bitrate)');
        setStyleColorIfChanged(abrReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    // EW / ECCM & GNSS Spoofing Controls (V3-03)
    const eccmSelect = $('ew-eccm-mode-select') as HTMLSelectElement | null;
    if (eccmSelect && ewEccm?.eccm_mode && !shouldDeferSelectMutation(eccmSelect)) {
      if (eccmSelect.value !== ewEccm.eccm_mode) eccmSelect.value = ewEccm.eccm_mode;
    }
    const mvdrBox = $('toggle-ew-mvdr') as HTMLInputElement | null;
    if (mvdrBox && ewEccm && doc.activeElement !== mvdrBox) {
      mvdrBox.checked = Boolean(ewEccm.mvdr_null_steering_enabled);
    }
    const esmBox = $('toggle-ew-esm') as HTMLInputElement | null;
    if (esmBox && ewEccm && doc.activeElement !== esmBox) {
      esmBox.checked = Boolean(ewEccm.adversary_esm_enabled);
    }
    const spoofInput = $('ew-gnss-spoof-input') as HTMLInputElement | null;
    if (spoofInput && ewEccm && doc.activeElement !== spoofInput) {
      const nextVal = String(ewEccm.gnss_spoofing_rate_us_per_sec ?? 0);
      if (spoofInput.value !== nextVal) spoofInput.value = nextVal;
    }

    const mvdrReadout = $('hifi-mvdr-readout');
    if (mvdrReadout) {
      if (ewEccm?.mvdr_null_steering_enabled) {
        const nullRej = (ewEccm.mean_spatial_null_rejection_db ?? 0).toFixed(1);
        setTextIfChanged(mvdrReadout, `Active (${nullRej} dB null)`);
        setStyleColorIfChanged(mvdrReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(mvdrReadout, 'Off (Omni)');
        setStyleColorIfChanged(mvdrReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const esmReadout = $('hifi-esm-readout');
    if (esmReadout) {
      if (ewEccm?.adversary_esm_enabled) {
        const rdet = (ewEccm.esm_detection_radius_km ?? 0).toFixed(1);
        const pInt = ((ewEccm.max_intercept_probability ?? 0) * 100).toFixed(0);
        setTextIfChanged(esmReadout, `R_det: ${rdet} km | P_int: ${pInt}%`);
        setStyleColorIfChanged(esmReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(esmReadout, 'Off (No Intercept)');
        setStyleColorIfChanged(esmReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }

    const ewReadout = $('ew-eccm-readout');
    if (ewReadout) {
      if (ewEccm) {
        const mode = ewEccm.eccm_mode || 'NONE';
        const gp = (ewEccm.mean_processing_gain_db ?? 0).toFixed(1);
        const nullRej = (ewEccm.mean_spatial_null_rejection_db ?? 0).toFixed(1);
        const jeff = (ewEccm.mean_effective_jammer_power_dbm ?? -150).toFixed(1);
        const rdet = (ewEccm.esm_detection_radius_km ?? 0).toFixed(1);
        const taDrift = (ewEccm.gnss_ta_drift_us ?? 0).toFixed(1);
        const suppressed = ewEccm.jammer_suppressed ? ' [SUPPRESSED]' : '';
        const collision = ewEccm.gnss_spoof_slot_collision ? ' [SLOT COLLISION]' : '';
        setTextIfChanged(
          ewReadout,
          `ECCM: ${mode} (+${gp} dB) | MVDR: ${nullRej} dB${suppressed} | J_eff: ${jeff} dBm | ESM R_det: ${rdet} km | TA Drift: ${taDrift} \u03bcs${collision}`
        );
      } else {
        setTextIfChanged(
          ewReadout,
          'ECCM: NONE (0.0 dB) | MVDR Null: 0.0 dB | J_eff: -- dBm | ESM R_det: -- km | TA Drift: 0.0 \u03bcs'
        );
      }
    }

    updateConstellationMobilityUI(constellationMobility);
  }

  function updateConstellationMobilityUI(
    constellationMobility?: ConstellationMobilityTelemetry | null
  ): void {
    const cmReadout = $('constellation-mobility-readout');
    if (!cmReadout) return;

    if (constellationMobility) {
      const acnCount = constellationMobility.acn_count ?? 1;
      const manetActive = (constellationMobility.manet_active_routes?.length ?? 0) > 0;
      const convoyCount = constellationMobility.ground_convoys?.length ?? 0;
      const aero = constellationMobility.aerodynamics;
      const windSpeed =
        aero?.crosswind_mps !== undefined ? Math.abs(aero.crosswind_mps).toFixed(1) : '0.0';
      const crab =
        aero?.crab_angle_deg !== undefined ? aero.crab_angle_deg.toFixed(1) : '0.0';
      const endurance =
        aero?.endurance_remaining_min !== undefined
          ? Math.round(aero.endurance_remaining_min)
          : 480;
      const cfitStatus = aero?.cfit_pull_up_active ? 'PULL-UP ACTIVE' : 'SAFE';
      setTextIfChanged(
        cmReadout,
        `Constellation: ${acnCount} ACN${
          acnCount > 1 ? 's' : ''
        } | MANET: ${
          manetActive
            ? `${constellationMobility.manet_active_routes.length} routes (${constellationMobility.manet_mean_e2e_mbps} Mbps)`
            : 'OFF'
        } | Convoy: ${convoyCount > 0 ? `${convoyCount} units` : 'OFF'} | Wind: ${windSpeed} m/s (Crab ${crab}°) | Endurance: ${endurance} min | CFIT: ${cfitStatus}`
      );
    } else {
      setTextIfChanged(
        cmReadout,
        'Constellation: 1 ACN | MANET: OFF | Convoy: OFF | Wind: 0 m/s (Crab 0.0°) | Endurance: 480 min | CFIT: SAFE'
      );
    }
  }

  function updateBiomePhysicsUI(msg?: BiomeTelemetryState | null): void {
    const doc = getDoc();
    if (!doc || !msg) return;

    const sectorSelect = $('dem-sector-select') as HTMLSelectElement | null;
    if (sectorSelect && !shouldDeferSelectMutation(sectorSelect)) {
      const curBiome = msg.biome_id || msg.frame?.biome_id || 'alpine_mountain';
      const curTerrainMode = msg.terrain_mode || msg.frame?.terrain_mode;
      if (curBiome === 'alpine_mountain') {
        if (curTerrainMode === 'synthetic') {
          if (sectorSelect.value !== 'kargil' && sectorSelect.value !== 'synthetic') {
            sectorSelect.value = 'kargil';
          }
        } else if (curTerrainMode === 'real' || !curTerrainMode) {
          if (sectorSelect.value !== 'ladakh' && sectorSelect.value !== 'alpine_mountain') {
            sectorSelect.value = 'ladakh';
          }
        }
      } else {
        if (sectorSelect.value !== curBiome) {
          sectorSelect.value = curBiome;
        }
      }
      const normPreset = sectorSelect.value === 'alpine_mountain' ? 'ladakh' : sectorSelect.value;
      doc.querySelectorAll?.('#tb-dem-quick-switch .tb-dem-preset-btn[data-dem-preset]')?.forEach((btn) => {
        const active = btn.getAttribute('data-dem-preset') === normPreset;
        if (btn.classList.contains('is-active') !== active) {
          btn.classList.toggle('is-active', active);
        }
        const activeStr = String(active);
        if (btn.getAttribute('aria-pressed') !== activeStr) {
          btn.setAttribute('aria-pressed', activeStr);
        }
      });
    }

    const toggleEm = $('toggle-biome-em') as HTMLInputElement | null;
    if (toggleEm && doc.activeElement !== toggleEm) {
      toggleEm.checked = Boolean(msg.biome_em_enabled);
    }

    const polSel = $('biome-pol-select') as HTMLSelectElement | null;
    if (polSel && !shouldDeferSelectMutation(polSel) && msg.polarization_mode) {
      if (polSel.value !== msg.polarization_mode) polSel.value = msg.polarization_mode;
    }

    const emReadout = $('biome-em-readout');
    if (emReadout) {
      if (msg.biome_em_enabled) {
        const twoRayVal = msg.mean_two_ray_gain_db ?? 0;
        const twoRay = (twoRayVal >= 0 ? '+' : '') + twoRayVal.toFixed(1);
        const veg = (msg.mean_foliage_loss_db ?? 0).toFixed(1);
        const dust = (msg.mean_dust_loss_db ?? 0).toFixed(1);
        const pol = (msg.mean_pol_loss_db ?? 0).toFixed(1);
        setTextIfChanged(emReadout, `2-Ray: ${twoRay} dB | Veg: ${veg} dB | Dust: ${dust} dB | Pol: ${pol} dB`);
        setStyleColorIfChanged(emReadout, 'var(--lo-accent, #38bdf8)');
      } else {
        setTextIfChanged(emReadout, 'Off (Baseline FSPL)');
        setStyleColorIfChanged(emReadout, 'var(--lo-text-muted, #8b949e)');
      }
    }
  }

  function updateOpsQosSlaUI(
    report?: Partial<QosNetworkSlaReport> | null,
    nodes?: readonly unknown[] | null
  ): void {
    const opsOverallBadge = $('ops-qos-overall-badge');
    const nodeList = Array.isArray(nodes) ? nodes : [];

    if (nodeList.length === 0 || !report) {
      if (opsOverallBadge) {
        setTextIfChanged(opsOverallBadge, 'STANDBY');
        setClassIfChanged(opsOverallBadge, 'kpi-badge badge-neutral');
      }
      for (const qosId of [69, 65, 67, 70]) {
        const vEl = $(`ops-qos-${qosId}-val`);
        const bEl = $(`ops-qos-${qosId}-bar`);
        if (vEl) {
          setTextIfChanged(vEl, '-- ms · --');
          setClassIfChanged(vEl, 'c2-qos-val');
          setStyleColorIfChanged(vEl, '');
        }
        if (bEl) {
          setStyleWidthIfChanged(bEl, '0%');
          setClassIfChanged(bEl, 'c2-bar-fill is-accent');
          setStyleBgIfChanged(bEl, '');
        }
      }
      return;
    }

    if (opsOverallBadge && typeof report.overallSlaCompliancePct === 'number') {
      const overallPct = report.overallSlaCompliancePct;
      if (overallPct >= 95.0) {
        setTextIfChanged(opsOverallBadge, `${overallPct.toFixed(0)}% PASS`);
        setClassIfChanged(opsOverallBadge, 'kpi-badge badge-emerald');
      } else if (overallPct >= 75.0) {
        setTextIfChanged(opsOverallBadge, `${overallPct.toFixed(0)}% WARN`);
        setClassIfChanged(opsOverallBadge, 'kpi-badge badge-amber');
      } else {
        setTextIfChanged(opsOverallBadge, `${overallPct.toFixed(0)}% BREACH`);
        setClassIfChanged(opsOverallBadge, 'kpi-badge badge-danger');
      }
    }

    for (const b of report.bearers || []) {
      const vEl = $(`ops-qos-${b.qos5qi}-val`);
      const bEl = $(`ops-qos-${b.qos5qi}-bar`);
      if (!vEl && !bEl) continue;

      const sojournMs = Number.isFinite(b.estimatedMaxSojournMs) ? b.estimatedMaxSojournMs : 0;
      const pdbMs = b.pdbMs || 1;
      const pct = Math.max(0, (sojournMs / pdbMs) * 100);
      const headroomVal = Math.round(b.pdbHeadroomPct);
      const headroomText = headroomVal > 0 ? `+${headroomVal}%` : `${headroomVal}%`;

      if (vEl) {
        setTextIfChanged(vEl, `${sojournMs.toFixed(1)} ms · ${headroomText}`);
        if (pct > 100) {
          setClassIfChanged(vEl, 'c2-qos-val c-bad');
          setStyleColorIfChanged(vEl, 'var(--lo-err, #ef4444)');
        } else if (pct > 75) {
          setClassIfChanged(vEl, 'c2-qos-val is-warn');
          setStyleColorIfChanged(vEl, '');
        } else {
          setClassIfChanged(vEl, 'c2-qos-val');
          setStyleColorIfChanged(vEl, '');
        }
      }

      if (bEl) {
        setStyleWidthIfChanged(bEl, `${Math.min(100, Math.round(pct))}%`);
        if (pct > 100) {
          setClassIfChanged(bEl, 'c2-bar-fill');
          setStyleBgIfChanged(bEl, 'var(--lo-err, #ef4444)');
        } else if (pct > 75) {
          setClassIfChanged(bEl, 'c2-bar-fill is-warn');
          setStyleBgIfChanged(bEl, '');
        } else {
          setClassIfChanged(bEl, 'c2-bar-fill is-accent');
          setStyleBgIfChanged(bEl, '');
        }
      }
    }
  }

  function renderOpsFleetRegistry(
    nodes: readonly FleetTerminalTelemetry[],
    selectedNodeId?: number | string | null
  ): void {
    const doc = getDoc();
    const tbody = $('ops-fleet-tbody');
    const countBadge = $('ops-fleet-count');
    if (!tbody || !doc) return;

    const allNodes = Array.isArray(nodes) ? nodes : [];
    const teamFilter = deps?.getSelectedTeamFilter?.() ?? null;
    const nodeList = teamFilter
      ? allNodes.filter((n) => (n.team_id || '').toLowerCase() === teamFilter.toLowerCase())
      : allNodes;
    const checkedIds = deps?.getCheckedFleetNodeIds?.();

    if (countBadge) {
      setTextIfChanged(
        countBadge,
        teamFilter ? `${nodeList.length}/${allNodes.length} TEAM` : `${allNodes.length} ACTIVE`
      );
    }

    if (nodeList.length === 0) {
      const emptySig = teamFilter ? `__EMPTY_${teamFilter}__` : '__EMPTY__';
      if (lastOpsFleetSignature !== emptySig) {
        lastOpsFleetSignature = emptySig;
        tbody.innerHTML = teamFilter
          ? '<tr><td colspan="5" class="muted" style="text-align:center;padding:12px 6px;">No terminals in selected team</td></tr>'
          : '<tr><td colspan="5" class="muted" style="text-align:center;padding:12px 6px;">No active ground terminals</td></tr>';
      }
      return;
    }

    const rowsData: Array<{
      nodeId: number;
      isSelected: boolean;
      isChecked: boolean;
      nidStr: string;
      callsign: string;
      teamName: string;
      secStr: string;
      modcodStr: string;
      statusText: string;
      statusClass: string;
    }> = [];
    const sigParts = [String(selectedNodeId ?? ''), String(teamFilter ?? '')];

    for (let i = 0; i < nodeList.length; i++) {
      const n = nodeList[i];
      const isSelected = n.node_id === selectedNodeId;
      const isChecked = Boolean(checkedIds?.has(n.node_id));
      const nidStr = 'N-' + String(n.node_id).padStart(2, '0');
      const callsign = n.name || 'Terminal ' + n.node_id;
      const teamName = typeof n.team_name === 'string' ? n.team_name.trim() : '';
      const secStr =
        typeof n.active_sector_id === 'number'
          ? 'S' + n.active_sector_id
          : typeof n.sector_id === 'number'
          ? 'S' + n.sector_id
          : '--';
      const modcodRaw = n.modcod_name || n.modcod || '--';
      const modcodStr = modcodRaw && modcodRaw !== 'LINK_OUTAGE' ? modcodRaw : '--';

      let statusText = 'LOS CLEAR';
      let statusClass = 'c-ok';
      const isRelay = Boolean(
        n.is_relayed ||
        (n.ai_buddy_node_id !== null && n.ai_buddy_node_id !== undefined) ||
        n.two_hop_active ||
        n.peer_relay_active ||
        n.is_relay ||
        n.node_type === 'relay'
      );

      if (isRelay) {
        statusText = 'RELAY';
        statusClass = 'c-acc';
      } else {
        const classification = classifyLinkCommunicationStatus(n);
        switch (classification.status) {
          case 'CONNECTED':
            statusText = 'LOS CLEAR';
            statusClass = 'c-ok';
            break;
          case 'DEGRADED':
            statusText = 'DEGRADED';
            statusClass = 'c-warn';
            break;
          case 'BLOCKED_TERRAIN':
          case 'BLOCKED_OBSTACLE':
            statusText = 'BLOCKED';
            statusClass = 'c-bad';
            break;
          case 'OUTAGE_DISCONNECTED':
            statusText = 'OUTAGE';
            statusClass = 'c-bad';
            break;
          default:
            if (n.link_outage) {
              statusText = 'OUTAGE';
              statusClass = 'c-bad';
            } else {
              statusText = 'LOS CLEAR';
              statusClass = 'c-ok';
            }
            break;
        }
      }

      sigParts.push(
        `${n.node_id}:${callsign}:${teamName}:${secStr}:${modcodStr}:${statusText}:${isSelected}:${isChecked}`
      );
      rowsData.push({
        nodeId: n.node_id,
        isSelected,
        isChecked,
        nidStr,
        callsign,
        teamName,
        secStr,
        modcodStr,
        statusText,
        statusClass,
      });
    }

    const currentSig = sigParts.join('|');
    if (currentSig === lastOpsFleetSignature) {
      return;
    }
    lastOpsFleetSignature = currentSig;

    const trElements = rowsData.map((r) => {
      const tr = doc.createElement('tr');
      tr.style.cursor = 'pointer';
      if (r.isSelected) tr.classList.add('is-selected');
      tr.dataset.nodeId = String(r.nodeId);
      const onRowClick = (ev?: any) => {
        const target = ev?.target as HTMLElement | undefined;
        if (target && typeof target.closest === 'function') {
          if (target.closest('[data-fleet-action="edit"]')) {
            ev?.stopPropagation?.();
            if (deps?.onEditNode) {
              deps.onEditNode(r.nodeId);
            } else if (
              typeof window !== 'undefined' &&
              typeof (window as unknown as { openNodeEditModal?: (id: number) => void }).openNodeEditModal === 'function'
            ) {
              (window as unknown as { openNodeEditModal: (id: number) => void }).openNodeEditModal(r.nodeId);
            }
            return;
          }
          const checkEl = target.closest('[data-fleet-check]') as HTMLInputElement | null;
          if (checkEl) {
            ev?.stopPropagation?.();
            deps?.onToggleFleetNodeCheck?.(r.nodeId, Boolean(checkEl.checked));
            return;
          }
        }
        if (deps?.onSelectNode) {
          deps.onSelectNode(r.nodeId);
        } else if (
          typeof window !== 'undefined' &&
          typeof (window as unknown as { onTargetNodeChange?: (id: number) => void })
            .onTargetNodeChange === 'function'
        ) {
          (window as unknown as { onTargetNodeChange: (id: number) => void }).onTargetNodeChange(
            r.nodeId
          );
        }
      };
      tr.addEventListener('click', onRowClick);
      const teamBadgeHtml = r.teamName
        ? ` <span class="c2-team-badge">[${escapeHtml(r.teamName)}]</span>`
        : '';
      const editBtnHtml = `<button type="button" class="c2-fleet-edit-btn" data-fleet-action="edit" data-node-id="${r.nodeId}" title="Rename / Edit terminal" aria-label="Edit ${escapeHtml(r.callsign)}">&#9998;</button>`;
      const checkHtml = `<input type="checkbox" class="c2-fleet-check" data-fleet-check="${r.nodeId}" aria-label="Select ${escapeHtml(r.callsign)} for team" ${r.isChecked ? 'checked' : ''} />`;
      tr.innerHTML = `
        <td class="c-acc">${checkHtml} ${escapeHtml(r.nidStr)}</td>
        <td><span class="c2-fleet-callsign-wrap"><span>${escapeHtml(r.callsign)}${teamBadgeHtml}</span>${editBtnHtml}</span></td>
        <td>${escapeHtml(r.secStr)}</td>
        <td>${escapeHtml(r.modcodStr)}</td>
        <td class="${escapeHtml(r.statusClass)}">${escapeHtml(r.statusText)}</td>
      `;
      return tr;
    });

    tbody.replaceChildren(...trElements);
  }

  return {
    updateHiFiPhysicsUI,
    updateBiomePhysicsUI,
    updateConstellationMobilityUI,
    updateOpsQosSlaUI,
    renderOpsFleetRegistry,
    updateTopbarAggregateThroughput,
    resetTelemetryDomState,
    getOpsFleetSignature,
  };
}
