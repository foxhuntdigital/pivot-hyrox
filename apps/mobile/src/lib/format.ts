/**
 * Formatters shared across screens.
 *
 * Sleep is shown in three places — Today's stat row, Coach's context chips, and
 * Coach's evidence drawer — and they have to agree. Two of them formatting 4.17
 * hours differently is the kind of thing an athlete reads as the app not knowing
 * its own numbers.
 */

/**
 * Seconds → "4:12". The workout clock, everywhere it appears.
 *
 * Here rather than in `steps.ts` because the split lists on the summary and in
 * history need it, and `steps.ts` reaches for the content library to name
 * exercises. History in particular must not depend on the engine or the plan —
 * it is the surface that survives a lapsed subscription — and a time formatter
 * is no reason to give it one.
 */
export function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 4.17 → "4:10". Null hours mean unknown, which is not the same as zero. */
export function hoursToClock(hours: number | null | undefined): string | null {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return null;
  const whole = Math.floor(hours);
  const minutes = Math.round((hours - whole) * 60);
  // 4.999 h would otherwise render "4:60".
  if (minutes === 60) return `${whole + 1}:00`;
  return `${whole}:${minutes.toString().padStart(2, '0')}`;
}

/**
 * The engine caps recovery below five hours (`guardrails.ts`), so that is the
 * threshold the accent is tied to. The colour then means "this changed today's
 * session", rather than being decorative.
 */
export const LOW_SLEEP_HOURS = 5;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The app header's date — "Wed Aug 19".
 *
 * Month before day: this is a US-first app, and an athlete reading "19 Aug"
 * has to stop and re-parse it. Every date the app shows is this shape.
 *
 * Formatted here rather than with `toLocaleDateString`: Hermes ships without
 * full ICU on some builds and silently falls back to a different shape, which
 * is how a release build ends up disagreeing with the simulator about what
 * today looks like. This is also the device's own day, not the plan's — the
 * header answers "what is the date", and an athlete travelling should not see
 * yesterday because their stored timezone says so.
 */
export function headerDateLabel(now: Date = new Date()): string {
  return `${WEEKDAYS[now.getDay()]} ${MONTHS_SHORT[now.getMonth()]} ${now.getDate()}`;
}

/**
 * A plan date — `2026-03-14` — as "Sat Mar 14", for the Today hero's race day.
 *
 * Read in UTC, because a plan date is a calendar day the server named and not
 * an instant: parsed in the device's zone, an athlete west of UTC sees the day
 * before their own race. Hand-rolled for the same ICU reason as
 * `headerDateLabel`, and US-shaped to match it.
 */
export function isoDayLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * A finish instant as the phone's own clock reads it — "11:05 AM".
 *
 * Hand-rolled rather than `toLocaleTimeString` for the ICU reason above: with
 * no full ICU, Hermes can fall back to a 24-hour clock, so a US athlete who
 * finished at 5pm reads "17:05" in a release build and "5:05 PM" in the
 * simulator. The accessors are always the device's own zone.
 */
export function clockTime(d: Date): string {
  const h = d.getHours();
  const suffix = h < 12 ? 'AM' : 'PM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(d.getMinutes()).padStart(2, '0')} ${suffix}`;
}

/**
 * Today, as the device's own calendar reads it — `2026-09-03`.
 *
 * `new Date().toISOString().slice(0, 10)` is UTC, and it was standing in for a
 * local date in three places that all mattered: the engine's `local_date`, the
 * day a queued finish is filed under, and the day Plan matches that finish
 * against. Every one of those fallbacks fires precisely when the server has not
 * answered — offline — so an athlete west of UTC finishing an evening session
 * had it filed under tomorrow, where "completed today" could never find it.
 *
 * Built from the `Date` accessors rather than `Intl.DateTimeFormat` for the
 * same reason `headerDateLabel` is: Hermes ships without full ICU on some
 * builds, and a release that silently formats differently from the simulator is
 * the harder bug of the two. These accessors are always the device's own zone.
 *
 * This is the device's day, not the athlete's stored timezone. The server still
 * owns that answer and still wins whenever it has given one — this is only what
 * to believe until it does.
 */
export function localToday(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * A change over time, said with an arrow rather than a sign: "↑ 15 from 47,
 * 4 weeks ago". A plus sign read as arithmetic in testing; an arrow reads as
 * direction. `bad` says whether to show it as a warning, from which way is
 * good — a faster pace is a smaller number.
 */
export function deltaWords(args: {
  now: number;
  from: number;
  since: string;
  goodWhen?: 'up' | 'down';
  unit?: string;
}): { text: string; bad: boolean } {
  const { now, from, since, goodWhen = 'up', unit = '' } = args;
  const diff = Math.round((now - from) * 10) / 10;
  if (diff === 0) return { text: `Level with ${since}`, bad: false };
  const arrow = diff > 0 ? '↑' : '↓';
  return {
    text: `${arrow} ${Math.abs(diff)}${unit} from ${from}${unit}, ${since}`,
    bad: (diff > 0) !== (goodWhen === 'up'),
  };
}

const METRES_PER_MILE = 1609.344;

/**
 * A run distance in miles, for the athlete whose treadmill or watch counts
 * them: 1000 m → "0.62 mi", 800 m → "0.5 mi".
 *
 * Runs only, and display only. The prescription stays metric — HYROX is run
 * in kilometres, and the ergs only show metres — so this is a second line
 * under the authored number, never a replacement for it. Two decimals because
 * that is what a treadmill shows. Null for anything that is not metres or
 * kilometres, rather than a guess.
 */
export function runMiles(quantity: number, unit: string): string | null {
  const u = unit.trim().toLowerCase();
  const metres = u === 'm' ? quantity : u === 'km' ? quantity * 1000 : null;
  if (metres == null || !Number.isFinite(metres) || metres <= 0) return null;
  const miles = Math.round((metres / METRES_PER_MILE) * 100) / 100;
  return `${miles} mi`;
}
