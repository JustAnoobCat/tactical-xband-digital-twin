import { PLAYBACK_SPEED } from '../shared/constants.ts';

export const PLAYBACK_SPEED_MIN = PLAYBACK_SPEED.min;
export const PLAYBACK_SPEED_MAX = PLAYBACK_SPEED.max;
export const PLAYBACK_SPEED_DEFAULT = PLAYBACK_SPEED.defaultValue;
export const PLAYBACK_SPEED_STEP = PLAYBACK_SPEED.step;

/**
 * Clamps a numeric playback speed to the valid simulation multiplier range [0.1, 10]
 * rounded to two decimal places.
 */
export function clampPlaybackSpeed(value: number): number {
  if (!Number.isFinite(value)) return PLAYBACK_SPEED_DEFAULT;
  const clamped = Math.max(PLAYBACK_SPEED_MIN, Math.min(PLAYBACK_SPEED_MAX, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * Strips whitespace and an optional trailing multiplication suffix (`x` or `×`).
 */
function normalizeSpeedRawInput(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s*[x×]\s*$/i, '')
    .trim();
}

/**
 * Parses a committed user-typed playback speed string (Enter / blur / change).
 * Returns a clamped speed in [0.1, 10], or null if the text is not a valid number.
 */
export function parseTypedPlaybackSpeed(raw: string): number | null {
  const cleaned = normalizeSpeedRawInput(raw);
  if (!cleaned) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return clampPlaybackSpeed(parsed);
}

/**
 * Parses a live in-progress typed string (on `input` events).
 * Returns null while the user is mid-keystroke (e.g., `"0."`, `""`, or temporarily out of range
 * like `"0"` on the way to `"0.25"`), and returns a rounded speed when complete and in-range.
 */
export function parseLiveTypedPlaybackSpeed(raw: string): number | null {
  const cleaned = normalizeSpeedRawInput(raw);
  if (!cleaned || cleaned.endsWith('.')) return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;
  if (parsed < PLAYBACK_SPEED_MIN || parsed > PLAYBACK_SPEED_MAX) return null;
  return Math.round(parsed * 100) / 100;
}

/**
 * Formats a playback speed for display inside the direct-entry numeric input (without `×` suffix).
 */
export function formatSpeedInputValue(value: number): string {
  const clamped = clampPlaybackSpeed(value);
  return clamped % 1 === 0 ? clamped.toFixed(1) : String(Number(clamped.toFixed(2)));
}

/**
 * Formats a playback speed with trailing multiplication sign (e.g., `1.0×`, `2.5×`).
 */
export function formatSpeedDisplayText(value: number): string {
  return `${formatSpeedInputValue(value)}×`;
}

/**
 * Steps playback speed smoothly for mouse-wheel scroll or keyboard ArrowUp/ArrowDown.
 */
export function stepPlaybackSpeed(current: number, direction: 1 | -1, fine = false): number {
  const base = clampPlaybackSpeed(current);
  let delta: number;
  if (fine) {
    delta = PLAYBACK_SPEED_STEP;
  } else if (direction > 0) {
    delta = base < 1 ? 0.1 : base < 2 ? 0.25 : 0.5;
  } else {
    delta = base <= 1 ? 0.1 : base <= 2 ? 0.25 : 0.5;
  }
  return clampPlaybackSpeed(base + direction * delta);
}
