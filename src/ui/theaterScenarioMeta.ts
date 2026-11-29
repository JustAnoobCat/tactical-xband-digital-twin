/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Theater-Adaptive Mission Scenario Metadata (UX-MAP-PARITY-01)
 *
 * Pure helper mapping the active biome or custom user DEM state to accurate
 * scenario card titles, subtitles, and action button labels without hardcoding
 * Kargil across non-alpine theaters.
 */

import type { BiomeId } from '../core/biomePhysics';

export interface TheaterScenarioCardMeta {
  readonly title: string;
  readonly subtitle: string;
  readonly buttonLabel: string;
}

const BIOME_SCENARIO_CARDS: Readonly<Record<BiomeId, TheaterScenarioCardMeta>> = Object.freeze({
  alpine_mountain: {
    title: 'Alpine Ridge Transit',
    subtitle: 'High-Relief Mountain Occlusion',
    buttonLabel: 'Run Theater Transit Scenario',
  },
  arid_desert: {
    title: 'Arid Desert Corridor',
    subtitle: 'Dust Storm & Specular Multipath',
    buttonLabel: 'Run Desert Transit Scenario',
  },
  open_plains: {
    title: 'Open Plains Corridor',
    subtitle: 'Long-Range Line-of-Sight Relay',
    buttonLabel: 'Run Plains Transit Scenario',
  },
  tropical_jungle: {
    title: 'Tropical Canopy Corridor',
    subtitle: 'ITU-R P.833 Foliage Clutter',
    buttonLabel: 'Run Jungle Transit Scenario',
  },
  maritime_littoral: {
    title: 'Maritime Littoral Patrol',
    subtitle: 'Sea-Surface Multipath & Ducting',
    buttonLabel: 'Run Littoral Patrol Scenario',
  },
});

const CUSTOM_DEM_SCENARIO_CARD: TheaterScenarioCardMeta = Object.freeze({
  title: 'Custom Terrain Corridor',
  subtitle: 'User-Loaded DEM Operations',
  buttonLabel: 'Run Custom Terrain Scenario',
});

/**
 * Resolves theater-adaptive scenario card copy for the active biome or custom DEM.
 */
export function getTheaterScenarioCardMeta(
  biomeId: BiomeId | string | null | undefined,
  hasCustomDem = false
): TheaterScenarioCardMeta {
  if (hasCustomDem) {
    return CUSTOM_DEM_SCENARIO_CARD;
  }
  if (typeof biomeId === 'string' && biomeId in BIOME_SCENARIO_CARDS) {
    return BIOME_SCENARIO_CARDS[biomeId as BiomeId];
  }
  return BIOME_SCENARIO_CARDS.alpine_mountain;
}
