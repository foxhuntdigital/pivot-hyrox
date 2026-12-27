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
  advanceTrack, AEROBIC_WEAKNESS, baseStateForFinish, isLighterWeek, layoffStepBack,
  goalCheck, measuredHardRunning, newTrackState, paceTargetFor, RUN_REASON_TEXT, RUNNING_RULES_VERSION,
  sessionTypeOf, type PaceSession,
  type ProgressionReason, type RunPain, planRunningWeek, RUNNING_WEAKNESS,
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
  programId?: string | null;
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
  daysWithoutRun: number | null;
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
      .select('id, queue_item_id, variant_code, ended_early, status, ended_at, run_pain')
      .in('queue_item_id', ids).eq('status', 'completed')).data ?? []) as any[]
    : [];
  const sessionFor = new Map(sessions.map(s => [s.queue_item_id, s]));

  const runWeeks: RunWeek[] = [];
  before.forEach((c, i) => {
    const runs = ((c.session_queue_items ?? []) as QueueItem[]).filter(isTrackRun);
    if (!runs.length) return;  // a week planned before the tracks
    const programWeek = i + 1;
    let full = 0; let reduced = 0; let pain = false;
    for (const q of runs) {
      const s = sessionFor.get(q.id);
      if (!s) continue;
      if (s.run_pain === 'little' || s.run_pain === 'yes') pain = true;
      // An erg in a run's place, Express or Micro: done, but not in full.
      if (q.dose_json?.substitute || s.variant_code !== 'green') reduced += 1;
      else if (!s.ended_early) full += 1;
    }
    runWeeks.push({
      phase: c.phase_type as PhaseType,
      lighter: isLighterWeek(programWeek, phaseOf),
      planned_runs: runs.length,
      full, reduced, pain,
    });
  });

  // The last full session on each hard track, by its prescribed dose.
  const last_full: TrackHistory['last_full'] = {};
  for (const q of [...trackItems].reverse()) {
    if (!isTrackRun(q) || !q.dose_json || (q.track !== 'quality' && q.track !== 'compromised')) continue;
    if (last_full[q.track as Track]) continue;
    const s = sessionFor.get(q.id);
    if (!s || s.variant_code !== 'green' || s.ended_early) continue;
    if (isLighterWeek(q.programWeek, phaseOf) || q.dose_json.substitute) continue;
    const measured = measuredHardRunning(q.dose_json);
    if (measured) last_full[q.track as Track] = measured;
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

  // Days since the last completed run, for the layoff rules.
  const lastRunDay = recent
    .filter(s => (minutesBySession.get(s.id) ?? 0) > 0)
    .map(s => s.ended_at.slice(0, 10)).sort().at(-1) ?? null;
  const daysWithoutRun = lastRunDay
    ? Math.round((Date.parse(today) - Date.parse(lastRunDay)) / 86_400_000) : null;
  // 28 days without a run returns the ramp to its starting run count.
  if (daysWithoutRun != null && daysWithoutRun >= 28 && runWeeks.length) {
    runWeeks.push({ ...runWeeks[runWeeks.length - 1], outcome: 'layoff' } as RunWeek);
  }

  return {
    runWeeks,
    history: { longest_30d_minutes: longest30, longest_block_minutes: longestBlock, last_full },
    cutover: !trackItems.length && state.programWeek > 1,
    daysWithoutRun,
  };
}

/* --------------------------------------------------------- track state --- */

/** A `run_track_state` row as the rules read it. */
export function trackStateOf(row: any): TrackState {
  return {
    track: row.track, phase: row.phase ?? null, position: row.position ?? 0,
    long_minutes: row.long_minutes ?? null, consecutive_misses: row.consecutive_misses ?? 0,
    status: row.status ?? 'active', little_pain: row.little_pain ?? 0,
    awaiting_effort: !!row.awaiting_effort,
  };
}

/** The program's track rows, by track. */
export async function loadTrackRows(db: any, programId: string): Promise<Partial<Record<Track, any>>> {
  const { data } = await db.from('run_track_state').select('*').eq('program_id', programId);
  return Object.fromEntries(((data ?? []) as any[]).map(r => [r.track, r]));
}

/**
 * Time off, applied where it is noticed: when a week is planned after 14 days
 * without a run, every track steps back a rung (two after 28), and the rows are
 * written so the next session progresses from there. A row is stepped back
 * once per layoff: one already moved since the last run is left alone.
 */
async function applyLayoff(
  db: any, rows: Partial<Record<Track, any>>, daysWithoutRun: number | null, lastRunDay: string,
): Promise<Partial<Record<Track, TrackState>>> {
  const states = Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, trackStateOf(r)])) as
    Partial<Record<Track, TrackState>>;
  const stale = Object.fromEntries(Object.entries(states)
    .filter(([t]) => (rows[t as Track]?.updated_at ?? '').slice(0, 10) <= lastRunDay)) as
    Partial<Record<Track, TrackState>>;
  const { states: stepped, rungs } = layoffStepBack(stale, daysWithoutRun);
  if (!rungs) return states;
  const reason: ProgressionReason = 'RUN_STEP_BACK_LAYOFF';
  for (const [track, next] of Object.entries(stepped) as [Track, TrackState][]) {
    await db.from('run_track_state').update({
      position: next.position, long_minutes: next.long_minutes, consecutive_misses: 0,
      // A step back for time off is not a session's decision: nothing may
      // correct it, so the session link and the kept state are cleared.
      prev_state: null, last_session_id: null,
      last_reason_code: reason, rules_version: RUNNING_RULES_VERSION, updated_at: new Date().toISOString(),
    }).eq('id', rows[track].id);
    states[track] = next;
  }
  return states;
}

/**
 * The track move a finished session makes, for `complete_workout_tx` to write
 * in the same transaction: the `p_track` payload, or null when the session is
 * not a rung (no track, or Optional).
 */
export async function trackMoveForFinish(args: {
  db: any;
  userId: string;
  today: string;
  sessionId: string;
  item: { weekly_cycle_id: string; track: string | null; label: string | null; dose_json: any };
  variant: 'green' | 'yellow' | 'red';
  endedEarly: boolean;
  repsMissed: boolean;
  sessionRpe: number | null;
  pain: RunPain | null;
  /** Minutes of running this session logged. */
  runMinutes: number;
}): Promise<Record<string, unknown> | null> {
  const { db, item } = args;
  if (!item.track || item.label === 'optional' || !item.dose_json?.rung) return null;
  const { data: cycle } = await db.from('weekly_cycles')
    .select('program_phases(program_id)').eq('id', item.weekly_cycle_id).maybeSingle();
  const programId = (cycle as any)?.program_phases?.program_id ?? null;
  if (!programId) return null;

  const track = item.track as Track;
  const { data: row } = await db.from('run_track_state').select('*')
    .eq('program_id', programId).eq('track', track).maybeSingle();
  const prior = row
    ? baseStateForFinish({ state: trackStateOf(row), prev_state: row.prev_state ?? null,
      last_session_id: row.last_session_id ?? null }, args.sessionId)
    : newTrackState(track);

  let longest30: number | null = null;
  if (track === 'long') {
    const since = addDays(args.today, -30);
    const recent = ((await db.from('workout_sessions').select('id')
      .eq('user_id', args.userId).eq('status', 'completed')
      .gte('ended_at', `${since}T00:00:00Z`)).data ?? []) as { id: string }[];
    const { cardioLogs } = await loadPerformanceLogs(db, recent.map(s => s.id));
    const by = new Map<string, number>();
    for (const c of cardioLogs as any[]) {
      if (c.exercise_id === 'ex_run' && c.duration_seconds) {
        by.set(c.session_id, (by.get(c.session_id) ?? 0) + c.duration_seconds / 60);
      }
    }
    longest30 = Math.round(Math.max(args.runMinutes, ...by.values(), 0));
  }

  const rung = item.dose_json.rung;
  const { state, reason_code } = advanceTrack(prior, {
    phase: rung.phase, position: rung.position, dose: item.dose_json, lighter: !!rung.lighter,
    variant: args.variant, ended_early: args.endedEarly, reps_missed: args.repsMissed,
    session_rpe: args.sessionRpe, pain: args.pain, longest_30d_minutes: longest30,
  });
  return {
    program_id: programId, track, state, prev_state: prior,
    reason_code, rules_version: RUNNING_RULES_VERSION,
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

/**
 * Easy erg sessions the athlete can do, shortest first: the add-on, and what a
 * run becomes when it cannot be run. Only sessions a `minutes` dose can set —
 * one continuous erg effort — so the substitute is the run's own length.
 */
export function ergTemplatesFor(templates: WorkoutTemplate[], canUse: CanUse): string[] {
  const ERGS = new Set(['ex_skierg', 'ex_rowerg', 'ex_spin_bike']);
  const continuous = (t: WorkoutTemplate) => t.blocks.some(b => (b.rounds ?? 1) <= 1
    && b.exercises.some(e => ERGS.has(e.exercise_id) && e.prescription_type === 'duration'));
  return templates
    .filter(t => matchesStimulus(t, 'low_impact_aerobic') && continuous(t) && canUse(t.id))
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
  const { runWeeks, history, cutover, daysWithoutRun } = await loadRunHistory(db, args.userId, state, args.today);
  const rows = state.programId ? await loadTrackRows(db, state.programId) : {};
  const states = args.states ?? await applyLayoff(db, rows,
    daysWithoutRun, addDays(args.today, -(daysWithoutRun ?? 0)));
  const profile = runningProfileOf(state.profile, state.perceived_weaknesses, {
    pain: Object.values(states).some(s => s?.status === 'paused'),
  });
  const canUse = eligibilityFor(args.templates, args.exercises, args.input);
  const plan = planRunningWeek({
    profile,
    week: weekContextOf(state, profile, state.available_equipment, cutover),
    history, runWeeks,
    states,
    canUse,
    ergTemplates: ergTemplatesFor(args.templates, canUse),
    canRun: !args.input.low_impact_required
      && state.available_equipment.some(e => e === 'treadmill' || e === 'outdoor'),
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

/* -------------------------------------------------------------- paces --- */

/**
 * The athlete's completed running for the pace rules: each session as its
 * type (from the rung it was), fresh or compromised, the surface it was run
 * on, its RPE and its logged reps. Sessions from before the tracks have no
 * rung and are left out; a 5K benchmark is returned on its own.
 */
export async function loadPaceInputs(db: any, userId: string, today: string): Promise<{
  sessions: PaceSession[];
  benchmark: { pace_seconds_per_km: number; date: string } | null;
  goalPace: number | null;
}> {
  const since = addDays(today, -120);
  const [{ data: rows }, { data: goal }] = await Promise.all([
    db.from('workout_sessions')
      .select('id, template_id, ended_at, session_rpe, snapshot_json')
      .eq('user_id', userId).eq('status', 'completed')
      .gte('ended_at', `${since}T00:00:00Z`),
    db.from('athlete_goals').select('run_pace_seconds_per_km').eq('user_id', userId).maybeSingle(),
  ]);
  const sessions = (rows ?? []) as any[];
  const ids = sessions.map(s => s.id);
  const logs: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const { data: blocks } = await db.from('session_blocks').select('id, session_id').in('session_id', batch);
    const bySession = new Map(((blocks ?? []) as any[]).map(b => [b.id, b.session_id]));
    if (!bySession.size) continue;
    const { data } = await db.from('cardio_logs')
      .select('session_block_id, exercise_id, distance_meters, duration_seconds, surface, run_context')
      .in('session_block_id', [...bySession.keys()]).eq('exercise_id', 'ex_run');
    for (const l of (data ?? []) as any[]) logs.push({ ...l, session_id: bySession.get(l.session_block_id) });
  }

  const out: PaceSession[] = [];
  let benchmark: { pace_seconds_per_km: number; date: string } | null = null;
  for (const s of sessions) {
    const runs = logs.filter(l => l.session_id === s.id && l.distance_meters > 0 && l.duration_seconds > 0);
    const date = (s.ended_at ?? '').slice(0, 10);
    // The 5K benchmark: its one 5,000 m effort.
    if (s.template_id === 'run_benchmark_02') {
      const five = runs.find(l => Math.abs(l.distance_meters - 5000) <= 500);
      if (five && (!benchmark || date > benchmark.date)) {
        benchmark = { pace_seconds_per_km: Math.round(five.duration_seconds / (five.distance_meters / 1000)), date };
      }
      continue;
    }
    const dose = s.snapshot_json?.dose;
    const type = dose ? sessionTypeOf(dose.rung?.kind, dose) : null;
    if (!type || dose.substitute) continue;
    const surfaces = runs.map(l => l.surface).filter(Boolean);
    const surface = surfaces.length
      ? (surfaces.filter(x => x === 'treadmill').length > surfaces.length / 2 ? 'treadmill' : 'outdoor')
      : null;
    out.push({
      session_id: s.id, date, type,
      context: s.snapshot_json?.track === 'compromised' ? 'compromised' : 'fresh',
      surface, rpe: s.session_rpe ?? null,
      rep_meters: dose.rep_meters ?? null, rep_minutes: dose.rep_minutes ?? null,
      reps: runs.map(l => ({ meters: l.distance_meters, seconds: l.duration_seconds })),
    });
  }
  return { sessions: out, benchmark, goalPace: (goal as any)?.run_pace_seconds_per_km ?? null };
}

/* -------------------------------------------------------------- coach --- */

/**
 * What Coach is given about running: today's rung and why, each track's last
 * move, the pace status and the goal check, with the plain meaning of every
 * code it contains. Read-only: Coach explains these and changes none of them.
 */
export async function coachRunningView(args: {
  db: any; userId: string; today: string;
  state: { programId: string | null; currentCycle: any; profile: any };
  templateId: string | null;
}) {
  const { db, state } = args;
  const items = (state.currentCycle?.session_queue_items ?? []) as QueueItem[];
  const item = args.templateId
    ? items.filter(q => q.workout_template_id === args.templateId && q.track && q.dose_json
      && ['queued', 'recommended', 'in_progress'].includes(q.state)).sort((a, b) => a.rank - b.rank)[0]
    : undefined;
  const rows = state.programId ? await loadTrackRows(db, state.programId) : {};
  const tracks = Object.values(rows).map(r => ({
    track: r.track, status: r.status, last_reason_code: r.last_reason_code ?? null,
  }));
  if (!item && !tracks.length) return null;

  const pace = await loadPaceInputs(db, args.userId, args.today);
  const target = item?.dose_json
    ? paceTargetFor({ kind: item.dose_json.rung?.kind, dose: item.dose_json }, pace.sessions, pace.benchmark,
      { today: args.today, surface: state.profile?.run_surface ?? null, speedUnit: state.profile?.speed_unit ?? 'mph' })
    : null;
  const reason = item?.dose_json?.rung?.reason ?? null;
  const codes = [reason, ...tracks.map(t => t.last_reason_code)].filter((c): c is string => !!c);
  return {
    session: item ? {
      track: item.track!, role: item.label ?? null, label: item.dose_json?.label ?? '',
      rung_id: item.rung_id ?? null, reason_code: reason, advice: item.advice ?? null,
    } : null,
    tracks,
    target,
    goal_check: goalCheck(pace.goalPace, pace.sessions, args.today),
    reasons: Object.fromEntries(codes
      .filter(c => c in RUN_REASON_TEXT)
      .map(c => [c, RUN_REASON_TEXT[c as keyof typeof RUN_REASON_TEXT]])),
  };
}
