/**
 * Treadmill speed and running pace, converted one way everywhere.
 *
 * An athlete reads a speed off the belt ("6.5") and thinks about a race in pace
 * per kilometre ("5:00"). The record keeps pace, because that is what every
 * trend already reads (`pace_seconds_per_km`). The screens show both. If two
 * places did the conversion separately, a rep could read 5:44 on one screen and
 * 5:45 on the next, so it lives here.
 *
 * The server repeats the same formula when it writes the row (migration 0028).
 * The client's copy is for display only.
 */

export type SpeedUnit = 'mph' | 'kmh';
export type RunSurface = 'treadmill' | 'outdoor';

const KM_PER_MILE = 1.609344;

/** The fastest a belt runs, per unit. Anything above is a typo, not a run. */
const MAX_SPEED: Record<SpeedUnit, number> = { mph: 20, kmh: 32 };

export const SPEED_UNIT_LABEL: Record<SpeedUnit, string> = { mph: 'mph', kmh: 'km/h' };

export function readSpeedUnit(v: unknown): SpeedUnit {
  return v === 'kmh' ? 'kmh' : 'mph';
}

export function readSurface(v: unknown): RunSurface | null {
  return v === 'treadmill' || v === 'outdoor' ? v : null;
}

/** A speed a treadmill could have been set to, or null. */
export function plausibleSpeed(v: number | null | undefined, unit: SpeedUnit): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  return v <= MAX_SPEED[unit] ? v : null;
}

/** Belt speed → seconds per km. 6.5 mph → 344. */
export function paceFromSpeed(speed: number, unit: SpeedUnit): number {
  const kmh = unit === 'mph' ? speed * KM_PER_MILE : speed;
  return 3600 / kmh;
}

/** Seconds per km → belt speed, rounded to the 0.1 a treadmill steps in. */
export function speedFromPace(secondsPerKm: number, unit: SpeedUnit): number {
  const kmh = 3600 / secondsPerKm;
  const v = unit === 'mph' ? kmh / KM_PER_MILE : kmh;
  return Math.round(v * 10) / 10;
}

/** Seconds per km → "5:44". */
export function paceLabel(secondsPerKm: number): string {
  const s = Math.round(secondsPerKm);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "6.5 mph", with the trailing ".0" kept so speeds line up in a list. */
export function speedLabel(speed: number, unit: SpeedUnit): string {
  return `${speed.toFixed(1)} ${SPEED_UNIT_LABEL[unit]}`;
}
