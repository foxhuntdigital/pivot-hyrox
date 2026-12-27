/**
 * The running coach, wired to the database: what `today` and `onboarding-plan`
 * call to plan a week with tracks (docs/running-coach.md).
 *
 * The rules are in `running.ts`, which is pure. This file only reads what they
 * need — the profile, the program's earlier weeks, the runs actually logged —
 * and writes what they decide: the week's requirements and its queue.
 *
 * Behind `RUN_TRACKS_ENABLED`. A week's queue is written once, the first time
 * the week is opened, so switching the flag on changes no week already
 * planned: an existing program keeps its current week and plans the next one
 * with tracks, starting from the last 30 days of completed runs.
 */
import {
  applyDose, checkEligibility, matchesStimulus,
  type EngineInput, type Exercise, type RunDose, type WorkoutTemplate,
} from '../../../packages/engine/src/index.ts';
import { HttpError } from './context.ts';
import { loadPerformanceLogs } from './exercise-history.ts';
import { addDays, type PhaseType } from './periodization.ts';
import { type PlannedQueueItem, planTrackWeek, type QueueItem } from './queue.ts';
import {
  AEROBIC_WEAKNESS, hardRunning, isLighterWeek, planRunningWeek, RUNNING_WEAKNESS,
  rungTemplates,
  type CanUse, type RunningProfile, type RunningWeekPlan, type RunWeek, type Track, type TrackHistory,
  type TrackState, type WeekContext,
} from './running.ts';

/** Whether this deployment plans weeks with running tracks. */
export function runTracksEnabled(): boolean {
  const env = (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno?.env;
  return env?.get('RUN_TRACKS_ENABLED') === 'true';
}

/** The running coach's view of the athlete. */
export function runningProfileOf(
  profile: Record<string, any> | null,
  perceivedWeaknesses: string[],
  opts: { pain?: boolean } = {},
): RunningProfile {
  return {
    training_days_per_week: profile?.training_days_per_week ?? null,
    doubles_per_week: profile?.doubles_per_week ?? null,
    current_runs_per_week: profile?.current_runs_per_week ?? null,
    longest_recent_run_minutes: profile?.longest_recent_run_minutes ?? null,
    hybrid_races_completed: profile?.hybrid_races_completed ?? null,
    load_capacity: profile?.load_capacity ?? null,
    running_weakness: perceivedWeaknesses.includes(RUNNING_WEAKNESS),
    aerobic_weakness: perceivedWeaknesses.includes(AEROBIC_WEAKNESS),
    rebuilding: profile?.rebuilding_load_ceiling != null,
    pain: !!opts.pain,
  };
}

/** The slice of `loadAthleteState` the running coach reads. */
export interface RunningStateInput {
  programStartDate: string | null;
  allCycles: any[];
  currentCycle: any;
  phaseSequence: { type: string; weeks: number }[];
  programWeek: number;
  weekInPhase: number;
  currentPhase: { phase_type: string } | null;
}

/** The phase of any program week, 1-based, or null past the end. */
export function phaseOfWeek(sequence: { type: string; weeks: number }[]) {
  const byWeek: PhaseType[] = sequence.flatMap(p => Array(p.weeks).fill(p.type as PhaseType));
  return (week: number): PhaseType | null => byWeek[week - 1] ?? null;
}

/** Track rows a session counts toward: not optional, and on a track. */
const isTrackRun = (q: QueueItem) => !!q.track && q.label !== 'optional';

/**
 * What the program's earlier weeks say: each finished tracks week for the
 * ramp, the runs logged for the Long run's caps, and the last full session on
 * each hard track for the 25% rule.
 */
export async function loadRunHistory(db: any, userId: string, state: RunningStateInput, today: string): Promise<{
  runWeeks: RunWeek[];
  history: TrackHistory;
  cutover: boolean;
}> {
  const phaseOf = phaseOfWeek(state.phaseSequence);
  const currentAt = state.allCycles.indexOf(state.currentCycle);
  const before = currentAt > 0 ? state.allCycles.slice(0, currentAt) : [];
  const trackItems: (QueueItem & { programWeek: number })[] = before.flatMap((c, i) =>
    ((c.session_queue_items ?? []) as QueueItem[]).filter(q => q.track)
      .map(q => ({ ...q, programWeek: i + 1 })));

  // Sessions behind the track rows, for how each was done.
  const ids = trackItems.map(q => q.id);
  const sessions = ids.length
    ? ((await db.from('workout_sessions')
      .select('id, queue_item_id, variant_code, ended_early, status, ended_at')
      .in('queue_item_id', ids).eq('status', 'completed')).data ?? []) as any[]
    : [];
  const sessionFor = new Map(sessions.map(s => [s.queue_item_id, s]));

  const runWeeks: RunWeek[] = [];
  before.forEach((c, i) => {
    const runs = ((c.session_queue_items ?? []) as QueueItem[]).filter(isTrackRun);
    if (!runs.length) return;  // a week planned before the tracks
    const programWeek = i + 1;
    let full = 0; let reduced = 0;
    for (const q of runs) {
      const s = sessionFor.get(q.id);
      if (!s) continue;
      if (s.variant_code === 'green' && !s.ended_early) full += 1;
      else if (s.variant_code !== 'green') reduced += 1;
    }
    runWeeks.push({
      phase: c.phase_type as PhaseType,
      lighter: isLighterWeek(programWeek, phaseOf),
      planned_runs: runs.length,
      full, reduced,
      pain: false,
    });
  });

  // The last full session on each hard track, by its prescribed dose.
  const last_full: TrackHistory['last_full'] = {};
  for (const q of [...trackItems].reverse()) {
    if (!isTrackRun(q) || !q.dose_json || (q.track !== 'quality' && q.track !== 'compromised')) continue;
    if (last_full[q.track as Track]) continue;
    const s = sessionFor.get(q.id);
    if (!s || s.variant_code !== 'green' || s.ended_early) continue;
    if (isLighterWeek(q.programWeek, phaseOf)) continue;
    last_full[q.track as Track] = hardRunning(q.dose_json);
  }

  // The runs actually logged, in minutes, for the Long run's caps.
  const windowStart = state.programStartDate && state.programStartDate < addDays(today, -30)
    ? state.programStartDate : addDays(today, -30);
  const recent = ((await db.from('workout_sessions')
    .select('id, ended_at').eq('user_id', userId).eq('status', 'completed')
    .gte('ended_at', `${windowStart}T00:00:00Z`)).data ?? []) as { id: string; ended_at: string }[];
  const { cardioLogs } = await loadPerformanceLogs(db, recent.map(s => s.id));
  const minutesBySession = new Map<string, number>();
  for (const c of cardioLogs as any[]) {
    if (c.exercise_id !== 'ex_run' || !c.duration_seconds) continue;
    minutesBySession.set(c.session_id, (minutesBySession.get(c.session_id) ?? 0) + c.duration_seconds / 60);
  }
  const since30 = addDays(today, -30);
  let longest30: number | null = null;
  let longestBlock: number | null = null;
  for (const s of recent) {
    const m = Math.round(minutesBySession.get(s.id) ?? 0);
    if (!m) continue;
    const day = s.ended_at.slice(0, 10);
    if (day >= since30) longest30 = Math.max(longest30 ?? 0, m);
    if (!state.programStartDate || day >= state.programStartDate) longestBlock = Math.max(longestBlock ?? 0, m);
  }

  return {
    runWeeks,
    history: { longest_30d_minutes: longest30, longest_block_minutes: longestBlock, last_full },
    cutover: !trackItems.length && state.programWeek > 1,
  };
}

/** The week's context for the rules. */
export function weekContextOf(
  state: RunningStateInput, profile: RunningProfile, equipment: string[], cutover: boolean,
): WeekContext {
  const phaseOf = phaseOfWeek(state.phaseSequence);
  const phase = (state.currentPhase?.phase_type ?? 'build') as PhaseType;
  return {
    phase,
    phaseWeek: state.weekInPhase,
    programWeek: state.programWeek,
    lighter: isLighterWeek(state.programWeek, phaseOf),
    firstPhase: (state.phaseSequence[0]?.type ?? phase) as PhaseType,
    profile, equipment, cutover,
  };
}

/** The engine's eligibility, as the week is planned: a neutral day, nothing recent. */
export function eligibilityFor(templates: WorkoutTemplate[], exercises: Exercise[], input: EngineInput) {
  const byId = new Map(templates.map(t => [t.id, t]));
  const exerciseIndex = new Map(exercises.map(e =>
    [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));
  const planning: EngineInput = { ...input, recent_sessions: [] };
  return (id: string, dose?: Omit<RunDose, 'label'>) => {
    const t = byId.get(id);
    if (!t) return false;
    const candidate = dose ? applyDose(t, { ...dose, label: '' }) : t;
    return checkEligibility(candidate, planning, exerciseIndex, 'okay').eligible;
  };
}

/** Easy erg sessions the athlete can do, shortest first, for the add-on. */
export function ergTemplatesFor(templates: WorkoutTemplate[], canUse: CanUse): string[] {
  return templates
    .filter(t => matchesStimulus(t, 'low_impact_aerobic') && canUse(t.id))
    .sort((a, b) => a.estimated_minutes - b.estimated_minutes || a.id.localeCompare(b.id))
    .map(t => t.id);
}

/**
 * Replaces a week's requirements with the running coach's.
 *
 * Rows already credited are kept whatever they are, so nothing the athlete did
 * stops counting; rows still at zero that the new week does not ask for are
 * removed; the rest are written, keeping any credit already on them.
 */
export async function writeWeekRequirements(
  db: any, cycleId: string,
  existing: { stimulus_type: string; completed_exposures?: number }[],
  next: { stimulus_type: string; target_exposures: number; priority: number }[],
): Promise<void> {
  const wanted = new Set(next.map(r => r.stimulus_type));
  const stale = existing
    .filter(r => !wanted.has(r.stimulus_type) && !(r.completed_exposures ?? 0))
    .map(r => r.stimulus_type);
  if (stale.length) {
    const { error } = await db.from('stimulus_requirements').delete()
      .eq('weekly_cycle_id', cycleId).in('stimulus_type', stale).eq('completed_exposures', 0);
    if (error) throw new HttpError(500, `Could not clear the week's requirements: ${error.message}`);
  }
  if (!next.length) return;
  const done = new Map(existing.map(r => [r.stimulus_type, r.completed_exposures ?? 0]));
  const { error } = await db.from('stimulus_requirements').upsert(
    next.map(r => ({
      weekly_cycle_id: cycleId,
      stimulus_type: r.stimulus_type,
      target_exposures: r.target_exposures,
      priority: r.priority,
      completed_exposures: Math.min(r.target_exposures, done.get(r.stimulus_type) ?? 0),
    })),
    { onConflict: 'weekly_cycle_id,stimulus_type' },
  );
  if (error) throw new HttpError(500, `Could not write the week's requirements: ${error.message}`);
}

/**
 * Plans one week with tracks: decides it, writes its requirements, and returns
 * the queue items for `ensureWeekQueue` to insert.
 */
export async function planTracksWeek(args: {
  db: any;
  userId: string;
  today: string;
  state: RunningStateInput & {
    profile: Record<string, any> | null;
    perceived_weaknesses: string[];
    available_equipment: string[];
    stimulus_requirements: { stimulus_type: string; completed_exposures?: number }[];
  };
  templates: WorkoutTemplate[];
  exercises: Exercise[];
  input: EngineInput;
  rotation: number;
  /** Track states (`run_track_state`). Empty until a track has a session. */
  states?: Partial<Record<Track, TrackState>>;
}): Promise<{ items: PlannedQueueItem[]; plan: RunningWeekPlan }> {
  const { db, state } = args;
  const profile = runningProfileOf(state.profile, state.perceived_weaknesses);
  const { runWeeks, history, cutover } = await loadRunHistory(db, args.userId, state, args.today);
  const canUse = eligibilityFor(args.templates, args.exercises, args.input);
  const plan = planRunningWeek({
    profile,
    week: weekContextOf(state, profile, state.available_equipment, cutover),
    history, runWeeks,
    states: args.states ?? {},
    canUse,
    ergTemplates: ergTemplatesFor(args.templates, canUse),
  });

  await writeWeekRequirements(db, state.currentCycle.id, state.stimulus_requirements, plan.requirements);

  const items = planTrackWeek({
    sessions: plan.sessions,
    requirements: plan.requirements,
    templates: args.templates,
    exercises: args.exercises,
    input: args.input,
    rotation: args.rotation,
  });
  return { items, plan };
}

/**
 * A track session's replacement when its template can no longer be done:
 * another template on the same rung, at the same dose. Null when none is
 * possible; the progression rules decide what stands in then.
 */
export function swapTrackItemWith(canUse: CanUse, week: QueueItem[]) {
  const used = new Set(week.filter(q => q.state !== 'expired').map(q => q.workout_template_id));
  return (item: QueueItem): PlannedQueueItem | null => {
    if (!item.track || !item.rung_id) return null;
    const id = rungTemplates(item.track as Track, item.rung_id, item.label === 'optional')
      .find(t => t !== item.workout_template_id && canUse(t, item.dose_json ?? undefined) && !used.has(t));
    if (!id) return null;
    used.add(id);
    return {
      workout_template_id: id, stimulus_type: item.stimulus_type, rank: item.rank,
      track: item.track, rung_id: item.rung_id, dose_json: item.dose_json ?? null,
      label: item.label ?? null, advice: item.advice ?? null,
    };
  };
}
