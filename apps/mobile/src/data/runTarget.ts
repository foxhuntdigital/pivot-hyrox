/**
 * Today's run target, as one line (docs/running-coach.md, "Pace targets").
 *
 * Effort always leads. A range appears only once the server has earned one,
 * and on a treadmill it is also a speed; an easy run's pace is information,
 * never a target.
 */
export interface RunTarget {
  stage: 'effort' | 'range' | 'info';
  rpe: string | null;
  cue: string;
  range?: { fast: number; slow: number };
  speed?: { slow: number; fast: number; unit: 'mph' | 'kmh' };
  source?: 'comparable' | 'benchmark';
  label?: string;
  recent_pace?: number;
  sessions?: number;
  note?: string;
}

const clock = (secs: number) => `${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, '0')}`;

/** "RPE 6-7 · You could speak in short sentences." */
export function effortLine(t: RunTarget): string {
  return [t.rpe ? `RPE ${t.rpe}` : null, t.cue].filter(Boolean).join(' · ');
}

/** "4:55–5:05 /km · 7.3–7.6 mph · Estimated from your 5K", or null. */
export function paceLine(t: RunTarget): string | null {
  if (t.stage === 'info' && t.recent_pace) return `Recent easy pace ${clock(t.recent_pace)} /km, for information`;
  if (t.stage !== 'range' || !t.range) return null;
  return [
    `${clock(t.range.fast)}–${clock(t.range.slow)} /km`,
    t.speed ? `${t.speed.slow.toFixed(1)}–${t.speed.fast.toFixed(1)} ${t.speed.unit === 'kmh' ? 'km/h' : 'mph'}` : null,
    t.label ?? null,
  ].filter(Boolean).join(' · ');
}

/** The pace the player shows as its target: the middle of the range. */
export function targetPace(t: RunTarget | null | undefined): number | null {
  if (!t || t.stage !== 'range' || !t.range) return null;
  return Math.round((t.range.fast + t.range.slow) / 2);
}
