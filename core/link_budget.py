"""
Tactical X-Band Air-to-Ground Network Digital Twin - Link Budget Engine.

Computes atmospheric attenuation (ITU-R P.676), hydrometeor rain loss (ITU-R P.838),
thermal noise floors, and performs adaptive modulation and coding (MODCOD) selection
compliant with DVB-S2X / 3GPP Rel 17 NTN standards.
"""

from dataclasses import dataclass
import math
from typing import List, Optional, Tuple

try:
    from core.config import RFConfig, EnvironmentConfig, BOLTZMANN_CONSTANT, SPEED_OF_LIGHT
except ImportError:
    from .config import RFConfig, EnvironmentConfig, BOLTZMANN_CONSTANT, SPEED_OF_LIGHT


# ITU-R P.838-3 Horizontal Polarization Anchors (f_GHz, k_H, alpha_H)
_P838_ANCHORS: Tuple[Tuple[float, float, float], ...] = (
    (1.0, 0.0000259, 0.9691),
    (2.0, 0.0000847, 1.0664),
    (4.0, 0.0001071, 1.6000),
    (6.0, 0.0007056, 1.5900),
    (8.0, 0.0041100, 1.3900),
    (10.0, 0.0121700, 1.2571),
    (12.0, 0.0238600, 1.1825),
    (14.0, 0.0293000, 1.1550),
    (15.0, 0.0448100, 1.1233),
    (20.0, 0.0916400, 1.0568),
    (30.0, 0.2403000, 0.9485),
)


@dataclass(frozen=True)
class ModCodEntry:
    """Modulation and Coding scheme threshold entry."""
    name: str
    min_snr_db: float
    spectral_efficiency_bps_hz: float


# DVB-S2X / 3GPP Rel 17 Non-Terrestrial Network (NTN) MODCOD Table
# Ordered descending by SNR requirement for optimal rate matching
MODCOD_TABLE: List[ModCodEntry] = [
    ModCodEntry("64-APSK 5/6", 22.0, 4.95),
    ModCodEntry("32-APSK 3/4", 17.5, 3.70),
    ModCodEntry("16-APSK 4/5", 14.0, 3.16),
    ModCodEntry("16-APSK 2/3", 11.5, 2.64),
    ModCodEntry("8-PSK 3/5", 8.0, 1.78),
    ModCodEntry("QPSK 3/4", 5.5, 1.49),
    ModCodEntry("QPSK 1/2", 2.5, 0.99),
    ModCodEntry("pi/2-BPSK 1/3", -1.5, 0.33),
]


@dataclass
class LinkStatus:
    """
    Comprehensive physical layer telemetry and telemetry report for an RF link.
    """
    node_type: str
    slant_range_m: float
    fspl_db: float
    diffraction_loss_db: float
    gas_loss_db: float
    rain_loss_db: float
    cable_loss_db: float
    implementation_margin_db: float
    total_path_loss_db: float
    p_tx_dbm: float
    tx_gain_dbi: float
    rx_gain_dbi: float
    p_rx_dbm: float
    p_noise_dbm: float
    snr_db: float
    modcod: str
    spectral_efficiency_bps_hz: float
    bitrate_bps: float
    is_outage: bool

    @property
    def bitrate_mbps(self) -> float:
        """Achievable throughput in Megabits per second."""
        return self.bitrate_bps / 1.0e6

    @property
    def modulation(self) -> str:
        """MODCOD scheme designation alias."""
        return self.modcod

    @property
    def snr(self) -> float:
        """Signal-to-Noise Ratio alias in dB."""
        return self.snr_db


class LinkBudgetEngine:
    """
    Deterministic Link Budget & Adaptive Modulation Engine.
    """

    @staticmethod
    def compute_doppler_kinematics(
        acn_pos: Tuple[float, float, float],
        acn_vel: Tuple[float, float, float],
        node_pos: Tuple[float, float, float],
        carrier_freq_hz: float = 8.0e9,
        acn_accel: Tuple[float, float, float] = (0.0, 0.0, 0.0),
    ) -> Tuple[float, float, float]:
        dx = node_pos[0] - acn_pos[0]
        dy = node_pos[1] - acn_pos[1]
        dz = node_pos[2] - acn_pos[2]
        d3d = max(math.sqrt(dx * dx + dy * dy + dz * dz), 1.0)
        ux, uy, uz = dx / d3d, dy / d3d, dz / d3d
        vx, vy, vz = acn_vel
        v_rad = vx * ux + vy * uy + vz * uz
        v_sq = vx * vx + vy * vy + vz * vz
        ax, ay, az = acn_accel
        a_rad = ax * ux + ay * uy + az * uz
        inv_lambda = carrier_freq_hz / SPEED_OF_LIGHT
        doppler_hz = inv_lambda * v_rad
        doppler_rate_hz_s = inv_lambda * (a_rad - (v_sq - v_rad * v_rad) / d3d)
        return (v_rad, doppler_hz, doppler_rate_hz_s)

    @staticmethod
    def compute_gaseous_attenuation(
        d_3d_m: float,
        node_alt_m: Optional[float] = None,
        acn_alt_m: Optional[float] = None,
        carrier_freq_hz: float = 8.0e9,
    ) -> float:
        """
        ITU-R P.676-13 Altitude-Integrated Gaseous Absorption (dB).
        Falls back to sea-level specific attenuation when endpoint altitudes are omitted.
        """
        range_m = max(d_3d_m, 1.0)
        f_ghz = max(carrier_freq_hz / 1.0e9, 0.5) if math.isfinite(carrier_freq_hz) else 8.0
        if node_alt_m is None or acn_alt_m is None:
            return 0.012 * ((f_ghz / 8.0) ** 0.7) * (range_m / 1000.0)

        z1 = min(node_alt_m, acn_alt_m)
        z2 = max(node_alt_m, acn_alt_m)
        gamma_o0 = 0.0072 * ((f_ghz / 8.0) ** 0.25)
        gamma_w0 = 0.0028 * ((f_ghz / 8.0) ** 2.0)

        def eta(alt1: float, alt2: float, h: float) -> float:
            dz = abs(alt2 - alt1)
            if dz > 10.0:
                return (h / dz) * (math.exp(-alt1 / h) - math.exp(-alt2 / h))
            return math.exp(-(alt1 + alt2) / (2.0 * h))

        eta_o = eta(z1, z2, 6000.0)
        eta_w = eta(z1, z2, 2000.0)
        return max(0.0, (gamma_o0 * eta_o + gamma_w0 * eta_w) * (range_m / 1000.0))

    @staticmethod
    def _get_p838_coeffs(freq_ghz: float) -> Tuple[float, float]:
        f = max(1.0, min(30.0, freq_ghz))
        if abs(f - 8.0) <= 1e-6:
            return (0.00411, 1.390)
        lo = _P838_ANCHORS[0]
        hi = _P838_ANCHORS[-1]
        for i in range(len(_P838_ANCHORS) - 1):
            a, b = _P838_ANCHORS[i], _P838_ANCHORS[i + 1]
            if a[0] <= f <= b[0]:
                lo, hi = a, b
                break
        t = (math.log(f) - math.log(lo[0])) / (math.log(hi[0]) - math.log(lo[0])) if hi[0] > lo[0] else 0.0
        k_h = math.exp(math.log(lo[1]) + t * (math.log(hi[1]) - math.log(lo[1])))
        alpha_h = lo[2] + t * (hi[2] - lo[2])
        return (k_h, alpha_h)

    @staticmethod
    def compute_rain_attenuation(
        d_3d_m: float,
        env_config: EnvironmentConfig,
        node_alt_m: Optional[float] = None,
        acn_alt_m: Optional[float] = None,
        freezing_isotherm_m: float = 4800.0,
        carrier_freq_hz: float = 8.0e9,
    ) -> float:
        """
        ITU-R P.838-3 Hydrometeor Rain Attenuation with ITU-R P.839 Freezing Isotherm Partitioning.
        """
        if env_config.rain_rate_mm_h <= 0.0 or d_3d_m <= 0.0:
            return 0.0

        f_ghz = max(1.0, min(30.0, carrier_freq_hz / 1.0e9)) if math.isfinite(carrier_freq_hz) else 8.0
        k_h, alpha_h = LinkBudgetEngine._get_p838_coeffs(f_ghz)
        gamma_r = k_h * (env_config.rain_rate_mm_h ** alpha_h)
        rain_path_km = min(d_3d_m / 1000.0, env_config.rain_cell_length_km)

        if node_alt_m is None or acn_alt_m is None:
            return gamma_r * rain_path_km

        z1 = min(node_alt_m, acn_alt_m)
        z2 = max(node_alt_m, acn_alt_m)
        hr = freezing_isotherm_m if math.isfinite(freezing_isotherm_m) else 4800.0
        if z1 >= hr:
            f_liquid = 0.0
        elif z2 <= hr:
            f_liquid = 1.0
        else:
            dz = abs(z2 - z1)
            f_liquid = max(0.0, min(1.0, (hr - z1) / dz)) if dz > 0.0 else 1.0
        return max(0.0, gamma_r * rain_path_km * (f_liquid + 0.08 * (1.0 - f_liquid)))

    @staticmethod
    def compute_rician_multipath_fading(
        node_id: int,
        sim_time_s: float,
        elevation_deg: float,
        diffraction_loss_db: float,
        doppler_shift_hz: float = 0.0,
    ) -> Tuple[float, float]:
        """Deterministic 3GPP TR 38.811 Rician multipath fading helper matching TS."""
        elev_clamped = max(0.0, min(90.0, elevation_deg))
        k_los_db = 4.0 + (elev_clamped / 90.0) * 10.0
        if diffraction_loss_db > 0.5:
            k_db = max(-20.0, k_los_db - min(18.0, diffraction_loss_db * 0.7))
        else:
            k_db = k_los_db
        k_lin = 10.0 ** (k_db / 10.0)
        f_fade = max(0.35, min(6.0, 0.6 + abs(doppler_shift_hz) / 800.0))
        phase = 2.0 * math.pi * f_fade * sim_time_s + node_id * 1.6180339887
        i_scat = (math.cos(phase) + 0.55 * math.cos(1.73 * phase + 0.7) + 0.3 * math.cos(2.89 * phase + 1.9)) / 1.35
        q_scat = (math.sin(phase) + 0.55 * math.sin(1.73 * phase + 0.7) + 0.3 * math.sin(2.89 * phase + 1.9)) / 1.35
        amp_los = math.sqrt(k_lin / (k_lin + 1.0))
        amp_scat = math.sqrt(1.0 / (2.0 * (k_lin + 1.0)))
        env_sq = (amp_los + amp_scat * i_scat) ** 2 + (amp_scat * q_scat) ** 2
        fading_db = max(-8.0, min(3.5, 10.0 * math.log10(max(env_sq, 1e-4))))
        return (fading_db, k_db)

    @staticmethod
    def compute_thermal_noise_floor_dbm(
        bandwidth_hz: float,
        noise_figure_db: float,
        temperature_k: float = 290.0,
    ) -> Tuple[float, float]:
        """
        Compute thermal receiver noise floor power.

        P_noise_w = k_B * T * B * 10^(NF / 10)
        P_noise_dbm = 10 * log10(P_noise_w * 1000)
        """
        noise_factor = 10.0 ** (noise_figure_db / 10.0)
        p_noise_w = BOLTZMANN_CONSTANT * temperature_k * bandwidth_hz * noise_factor
        p_noise_dbm = 10.0 * math.log10(p_noise_w * 1000.0)
        return (p_noise_w, p_noise_dbm)

    @classmethod
    def select_modcod(cls, snr_db: float) -> Tuple[str, float]:
        """Select highest order operational DVB-S2X / 3GPP Rel 17 MODCOD."""
        for entry in MODCOD_TABLE:
            if snr_db >= entry.min_snr_db:
                return entry.name, entry.spectral_efficiency_bps_hz
        return "LINK_OUTAGE", 0.0

    def evaluate_link(
        self,
        node_type: str,
        slant_range_m: float,
        diffraction_loss_db: float,
        rf_config: RFConfig,
        env_config: EnvironmentConfig,
        node_alt_m: Optional[float] = None,
        acn_alt_m: Optional[float] = None,
        freezing_isotherm_m: float = 4800.0,
    ) -> LinkStatus:
        """Predict full RF link performance, received power, and achievable throughput."""
        if slant_range_m <= 0.0:
            raise ValueError(f"Slant range must be positive, got {slant_range_m} m.")

        fc = rf_config.carrier_frequency_hz
        c = rf_config.speed_of_light
        fspl_db = (
            20.0 * math.log10(slant_range_m)
            + 20.0 * math.log10(fc)
            + 20.0 * math.log10(4.0 * math.pi / c)
        )

        gas_loss_db = self.compute_gaseous_attenuation(slant_range_m, node_alt_m, acn_alt_m, fc)
        rain_loss_db = self.compute_rain_attenuation(
            slant_range_m, env_config, node_alt_m, acn_alt_m, freezing_isotherm_m, fc
        )

        cable_loss_db = rf_config.cable_loss_db
        impl_margin_db = rf_config.implementation_margin_db
        total_path_loss_db = (
            fspl_db
            + diffraction_loss_db
            + gas_loss_db
            + rain_loss_db
            + cable_loss_db
            + impl_margin_db
        )

        p_tx_dbm, tx_gain_dbi = rf_config.get_transmitter_params(node_type)
        rx_gain_dbi = rf_config.acn_antenna_gain_dbi
        p_rx_dbm = p_tx_dbm + tx_gain_dbi + rx_gain_dbi - total_path_loss_db

        _, p_noise_dbm = self.compute_thermal_noise_floor_dbm(
            bandwidth_hz=rf_config.channel_bandwidth_hz,
            noise_figure_db=rf_config.acn_noise_figure_db,
            temperature_k=env_config.atmospheric_temperature_k,
        )

        # ITU-R P.618-14 Sky-Noise Coupling when endpoint altitudes are supplied
        if node_alt_m is not None and acn_alt_m is not None:
            a_atm = gas_loss_db + rain_loss_db
            tau = 10.0 ** (-a_atm / 10.0)
            t_sky_k = 275.0 * (1.0 - tau) + 2.73 * tau
            t0 = env_config.atmospheric_temperature_k if env_config.atmospheric_temperature_k > 0.0 else 290.0
            noise_factor = 10.0 ** (rf_config.acn_noise_figure_db / 10.0)
            t_sys_k = t_sky_k + t0 * (noise_factor - 1.0)
            p_noise_w = BOLTZMANN_CONSTANT * t_sys_k * rf_config.channel_bandwidth_hz
            p_noise_dbm = 10.0 * math.log10(max(p_noise_w, 1e-24) * 1000.0)

        snr_db = p_rx_dbm - p_noise_dbm
        modcod_name, spectral_eff = self.select_modcod(snr_db)
        bitrate_bps = spectral_eff * rf_config.channel_bandwidth_hz
        is_outage = modcod_name == "LINK_OUTAGE"

        return LinkStatus(
            node_type=node_type,
            slant_range_m=slant_range_m,
            fspl_db=fspl_db,
            diffraction_loss_db=diffraction_loss_db,
            gas_loss_db=gas_loss_db,
            rain_loss_db=rain_loss_db,
            cable_loss_db=cable_loss_db,
            implementation_margin_db=impl_margin_db,
            total_path_loss_db=total_path_loss_db,
            p_tx_dbm=p_tx_dbm,
            tx_gain_dbi=tx_gain_dbi,
            rx_gain_dbi=rx_gain_dbi,
            p_rx_dbm=p_rx_dbm,
            p_noise_dbm=p_noise_dbm,
            snr_db=snr_db,
            modcod=modcod_name,
            spectral_efficiency_bps_hz=spectral_eff,
            bitrate_bps=bitrate_bps,
            is_outage=is_outage,
        )