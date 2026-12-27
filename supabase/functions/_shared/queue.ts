/**
 * The rules for changing this week's queue.
 *
 * Both the functions that touch `session_queue_items` reason the same way about
 * it: `start-workout` claims the item being performed, `reshape-week` reorders
 * and drops. Keeping the rules here rather than in each handler means there is
 * one definition of what may be moved and one of what may not.
 */
import {
  applyDose, checkEligibility, matchesStimulus,
  type EngineInput, type Exercise, type RunDose, type WorkoutTemplate,
} from '../../../packages/engine/src/index.ts';
import { HttpError } from './context.ts';
import type { PlannedTrackSession } from './running.ts';
import { captureProblem } from './monitoring.ts';

/**
 * What a running track puts on a queue row (migration 0032). Absent on every
 * other session.
 */
export interface TrackFields {
  /** long, quality, compromised or easy. */
  track?: string | null;
  /** The ladder rung, e.g. `quality.build.2` or `long.58`. */
  rung_id?: string | null;
  /** The dose override applied to the template (`applyDose`), with its label. */
  dose_json?: RunDose | null;
  /** key, supporting or optional. */
  label?: 'key' | 'supporting' | 'optional' | null;
  /** One line of spacing advice. Never a day. */
  advice?: string | null;
}

/** A queue row as the functions read it. */
export interface QueueItem extends TrackFields {
  id: string;
  workout_template_id: string;
  stimulus_type: string;
  rank: number;
  state: string;
}

/**
 * The stimulus an Optional run is queued under. It matches no requirement, so
 * doing it credits nothing owed and skipping it leaves the week complete.
 */
export { OPTIONAL_STIMULUS } from './running.ts';

/** The template a queue row stands for, with its track dose applied. */
export function dosedTemplate(template: WorkoutTemplate, item: TrackFields): WorkoutTemplate {
  return item.dose_json ? applyDose(template, item.dose_json) : template;
}

/**
 * The library as a week holds it: each template a running track queued is
 * replaced by its dosed copy, so every decision made over the week — today's,
 * an adaptation, Coach's — runs the rung (the 58-minute Long run), not the
 * template's own length. Where a template is queued twice, the
 * lowest-ranked open item's dose wins.
 */
export function weekLibrary(templates: WorkoutTemplate[], items: QueueItem[]): WorkoutTemplate[] {
  const open = items
    .filter(q => q.dose_json && [...CLAIMABLE_STATES, 'in_progress'].includes(q.state))
    .sort((a, b) => b.rank - a.rank);
  const byTemplate = new Map(open.map(q => [q.workout_template_id, q] as const));
  return templates.map(t => {
    const q = byTemplate.get(t.id);
    return q ? dosedTemplate(t, q) : t;
  });
}

/** The columns a planned row is written with. */
export function queueRow(cycleId: string, i: PlannedQueueItem) {
  return {
    weekly_cycle_id: cycleId,
    workout_template_id: i.workout_template_id,
    stimulus_type: i.stimulus_type,
    rank: i.rank,
    state: 'queued',
    ...(i.track ? {
      track: i.track, rung_id: i.rung_id ?? null, dose_json: i.dose_json ?? null,
      label: i.label ?? null, advice: i.advice ?? null,
    } : {}),
  };
}

/**
 * States a change may move.
 *
 * `skipped` is included so a change can be taken back: Coach's commitments
 * carry an undo, and a session dropped from the week has to be returnable to
 * it. Anything else is already history — a session in progress or completed is
 * not the plan any more, it is what happened, and reopening one would corrupt
 * the stimulus credit `complete-workout` already applied.
 */
export const MUTABLE_STATES = ['queued', 'recommended', 'skipped'];

/** Items a Start may claim: queued work that has not been begun. */
export const CLAIMABLE_STATES = ['queued', 'recommended'];

/**
 * Checks a reshape before any of it is written.
 *
 * Throws rather than returning a verdict: every failure here is a bad request
 * or a conflict, and the handler's job is to say which. A partially applied
 * reshape would leave the week in a shape nobody chose.
 */
export function validateReshape(
  items: Map<string, QueueItem>,
  keep: string[],
  drop: string[],
): void {
  if (!keep.length && !drop.length) {
    throw new HttpError(400, 'Nothing to change: send keep, drop, or both');
  }
  if (keep.filter(id => drop.includes(id)).length) {
    throw new HttpError(400, 'A session cannot be both kept and dropped');
  }
  const all = [...keep, ...drop];
  if (new Set(all).size !== all.length) {
    throw new HttpError(400, 'A session was named twice');
  }
  if (all.some(id => !items.has(id))) {
    throw new HttpError(400, 'Some sessions are not in this week');
  }
  if (all.some(id => !MUTABLE_STATES.includes(items.get(id)!.state))) {
    throw new HttpError(409, 'A session already started or finished cannot be moved');
  }
}

/**
 * The queued item a Start claims, in rank order, or null when none is open.
 *
 * By item id when the client names one: two rungs can share a template, and
 * the item is what carries the dose. Otherwise the lowest-ranked open item for
 * the template.
 */
export function claimableFor(
  items: QueueItem[],
  templateId: string,
  itemId?: string | null,
): QueueItem | null {
  const open = items.filter(q => q.workout_template_id === templateId && CLAIMABLE_STATES.includes(q.state));
  if (itemId) {
    const named = open.find(q => q.id === itemId);
    if (named) return named;
  }
  return open.sort((a, b) => a.rank - b.rank)[0] ?? null;
}

/** Session statuses that are still someone's to perform. */
const OPEN_SESSION_STATUSES = ['ready', 'active', 'paused', 'completed_pending_review'];

/**
 * Whether an `in_progress` item may be claimed again, given the sessions that
 * hold it.
 *
 * Not while any of them finished — the item is then the week's record of that
 * work — and not while one is open and recent enough to be resumed, which is a
 * session genuinely under way, perhaps on another device. Everything else is a
 * session that was abandoned or simply left, and the item is the week's again.
 */
export function isReclaimable(
  holders: { status: string; created_at: string }[],
  resumableSince: string,
): boolean {
  return !holders.some(h => h.status === 'completed'
    || (OPEN_SESSION_STATUSES.includes(h.status) && h.created_at >= resumableSince));
}

/* ------------------------------------------------------- planning a week --- */

/**
 * A session the week intends, before it exists as a row.
 */
export interface PlannedQueueItem extends TrackFields {
  workout_template_id: string;
  stimulus_type: string;
  /** Position in the week. Lower is protected first when the week compresses. */
  rank: number;
}

/** Stimuli filled by a running track's rung, never from a pool. */
export const isTrackStimulus = (s: string) => s.startsWith('track_');

export interface WeekRequirement {
  stimulus_type: string;
  target_exposures: number;
  completed_exposures?: number;
  /** 1 = protected, 3 = first to go when the week compresses (PRD §2). */
  priority: number;
}

/**
 * Turns a week's stimulus requirements into the sessions that would satisfy
 * them.
 *
 * The week has always been defined by required stimuli; what was missing was
 * anything that named the sessions delivering them. Without that, Plan's queue
 * is empty, a finished session credits nothing because it matches no queue
 * item, and every proposal that reshapes the week has nothing to reshape.
 *
 * Three rules decide the order, and the order is the whole point — `rank` is
 * what a compressed week is cut from the bottom of:
 *
 *   * Priority first. A protected stimulus outranks an optional one, so what
 *     drops when the week shortens is what the periodisation says is least
 *     costly to lose.
 *   * Round-robin inside a priority tier, so three aerobic sessions do not sit
 *     in a row ahead of the threshold work they share a tier with.
 *   * Within a stimulus, the most race-specific template the athlete is
 *     eligible for, and a different one each time. When the pool runs out the
 *     slot borrows from a neighbouring stimulus, or the week is a session
 *     shorter; a week never lists the same session twice.
 *
 * Eligibility is the engine's own — equipment, impact, considerations, phase —
 * so a queue can never hold a session the athlete would be refused. Spacing is
 * deliberately not applied: it reasons about what was performed recently, and a
 * week being planned has not been performed at all.
 */
export function planWeekQueue(args: {
  requirements: WeekRequirement[];
  templates: WorkoutTemplate[];
  exercises: Exercise[];
  /** Planning context: the athlete's equipment, considerations and phase. */
  input: EngineInput;
  /**
   * Templates the week already holds. Counted as used, so a replan reaches for
   * something different before it repeats a session the athlete still has.
   */
  alreadyPlanned?: string[];
  /**
   * Which week of the block this is. Turns the order families are tried in, so
   * consecutive weeks do not open on the same sessions; the same week always
   * plans the same way.
   */
  rotation?: number;
}): PlannedQueueItem[] {
  const { requirements, templates, exercises, input } = args;
  const rotation = Math.max(0, Math.floor(args.rotation ?? 0));

  const exerciseIndex = new Map(
    exercises.map(e => [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));

  // A week is planned against a neutral day. Recovery is what today's decision
  // reads; planning ahead on a bad night would write a soft week the athlete is
  // then stuck with.
  const planningInput: EngineInput = { ...input, recent_sessions: [] };
  const eligible = templates.filter(
    t => checkEligibility(t, planningInput, exerciseIndex, 'okay').eligible);

  /**
   * Candidates for one stimulus.
   *
   * Uses the engine's own matcher rather than comparing `primary_goal` itself.
   * The two had drifted into being separate implementations of the same
   * question: after ENGINE 2.0.0 moved `matchesStimulus` onto `training_domain`,
   * this would have gone on queueing the week from what sessions were CALLED
   * while today's decision scored them by what they ARE. The week and the day
   * would have disagreed about what counts as a strength session.
   *
   * ── Why this no longer sorts by specificity ─────────────────────────────
   *
   * It used to order every pool by `hyrox_specificity` descending and take the
   * top, which made one scalar the primary authority over what an athlete is
   * given. Three things were wrong with that.
   *
   * It always reached for the hardest thing available. With nothing else
   * distinguishing 239 templates, "most race-specific" was the only ordering
   * on offer, and a beginner got the same peak-specificity session as a
   * competitive athlete — the substance of the "beginners get advanced
   * workouts" reports from beta.
   *
   * It silently disqualified honest metadata. General strength carries a
   * truthful 0.0: a foundational barbell session has no race specificity, and
   * saying so is correct. Under a descending sort that value is not "less
   * specific", it is "last, always" — so 48 authored strength sessions would
   * have been unreachable in every phase the moment they were imported. The
   * fix belongs here rather than in the content: inventing a 0.4 to make the
   * planner behave would have corrupted the metadata to work around the sort.
   *
   * And it does not survive the app having more than one sport. A field named
   * for HYROX cannot decide what a 5K athlete is given, and PIVOT is adding
   * 5K, 10K and half-marathon programming.
   *
   * Specificity keeps its real job in `raceSpecificity`, where it is scored
   * rather than sorted and ramps with race proximity — so it speaks loudest
   * exactly when the plan needs specificity, and says nothing in a foundation
   * block where it should not.
   *
   * What replaces it here is deliberately weak: a stable alphabetical order,
   * so the pool is deterministic and nothing pretends to rank it. Real
   * ordering arrives with archetype rotation, which orders by what the week
   * needs next rather than by one number on the template.
   */
  const poolFor = (stimulus: string) => rotateFamilies(eligible
    .filter(t => matchesStimulus(t, stimulus))
    .sort((a, b) => a.id.localeCompare(b.id)), rotation);

  // Track stimuli are filled from the athlete's rung (`planTrackWeek`), never
  // from a pool: no rotation, no borrowing, and never a run without its dose.
  const needs = requirements
    .filter(r => !isTrackStimulus(r.stimulus_type))
    .map(r => ({
      stimulus: r.stimulus_type,
      priority: r.priority,
      remaining: Math.max(0, r.target_exposures - (r.completed_exposures ?? 0)),
      pool: poolFor(r.stimulus_type),
      taken: 0,
    }))
    // A stimulus with nothing of its own still gets its slots if it has
    // neighbours to borrow from (`BORROW_FROM`); otherwise it is unmet.
    .filter(n => n.remaining > 0 && (n.pool.length > 0 || n.stimulus in BORROW_FROM));

  const items: PlannedQueueItem[] = [];
  const used = new Set<string>(args.alreadyPlanned ?? []);
  /**
   * Families the week already holds.
   *
   * Without this the alphabetical pool decided the week: every station session
   * is `mx_…`, burpee broad jump sorts first among them, and a week asking for
   * three aerobic exposures and a threshold one got four burpee sessions. A
   * family is now used once before any family is used twice.
   */
  const byId = new Map(templates.map(t => [t.id, t]));
  const familiesUsed = new Set<string>((args.alreadyPlanned ?? [])
    .map(id => byId.get(id)?.workout_family)
    .filter((f): f is string => !!f));
  /**
   * How many of each kind of session the week holds: run, conditioning,
   * strength endurance, strength, hybrid (`session_type`).
   *
   * Family alone still let a week be all stations, because station ids sort
   * ahead of runs and there are enough station families to fill one: an
   * aerobic need would take a carry, a row and a lunge before it ever reached
   * a run. Taking the kind of session the week has least of first means three
   * aerobic exposures are a run, an erg and a station, not three stations.
   */
  const typesUsed = new Map<string, number>();
  const countType = (t: WorkoutTemplate) =>
    typesUsed.set(sessionKind(t), (typesUsed.get(sessionKind(t)) ?? 0) + 1);
  for (const id of args.alreadyPlanned ?? []) {
    const t = byId.get(id);
    if (t) countType(t);
  }
  const tiers = [...new Set(needs.map(n => n.priority))].sort((a, b) => a - b);
  /**
   * The strength slots already filled, so the next one knows which archetype
   * the phase wants of it. A replan counts what the week still holds.
   */
  let strengthSlot = (args.alreadyPlanned ?? [])
    .filter(id => byId.get(id)?.training_domain === 'strength').length;

  /**
   * Lower is preferred. Ties keep pool order, which `reduce` preserves.
   *
   * A reduced dose comes before everything: a maintenance or micro session
   * fills a planned slot only when nothing full can, whatever the goal. It
   * used to apply to strength alone, which was enough while strength was the
   * only goal with micro sessions in its pool; since the muscular endurance
   * domain serves threshold, the station micro sessions are threshold
   * candidates too, and a Farmer Carry Micro is not a week's threshold work.
   *
   * For a strength exposure, the archetype the phase wants for this slot comes
   * next, so rotation cannot trade a foundation block's overload for whichever
   * strength family came round that week.
   */
  const preference = (t: WorkoutTemplate, stimulus: string) => {
    const variety = (typesUsed.get(sessionKind(t)) ?? 0) * 2 + (familiesUsed.has(t.workout_family) ? 1 : 0);
    const reduced = isReducedDose(t) ? 1 : 0;
    if (stimulus !== 'strength') return reduced * 1000 + variety;
    const want = slotArchetype(input.phase_type, strengthSlot, rotation);
    const archetypeMiss = t.workout_archetype === want ? 0 : t.workout_archetype ? 1 : 2;
    return reduced * 1000 + archetypeMiss * 100 + variety;
  };

  const best = (pool: WorkoutTemplate[], stimulus: string) =>
    pool.reduce((b, t) => (preference(t, stimulus) < preference(b, stimulus) ? t : b));
  const take = (pick: WorkoutTemplate, stimulus: string) => {
    used.add(pick.id);
    familiesUsed.add(pick.workout_family);
    countType(pick);
    if (stimulus === 'strength') strengthSlot += 1;
  };

  /**
   * Slots in week order. A slot its own stimulus could not fill without a
   * repeat is held open (`null`) until every stimulus has had its own pick,
   * so borrowing never takes a session a later stimulus needed for itself.
   */
  const slots: { stimulus: string; pick: WorkoutTemplate | null }[] = [];

  for (const tier of tiers) {
    const inTier = needs.filter(n => n.priority === tier);
    // Round-robin: one exposure from each stimulus in turn until the tier's
    // requirements are met.
    while (inTier.some(n => n.taken < n.remaining)) {
      for (const need of inTier) {
        if (need.taken >= need.remaining) continue;
        need.taken += 1;
        // The kind of session the week has least of, then a family it does
        // not hold, then pool order.
        const fresh = need.pool.filter(t => !used.has(t.id));
        if (!fresh.length) { slots.push({ stimulus: need.stimulus, pick: null }); continue; }
        const pick = best(fresh, need.stimulus);
        take(pick, need.stimulus);
        slots.push({ stimulus: need.stimulus, pick });
      }
    }
  }

  /**
   * A week never lists the same session twice.
   *
   * It used to: once a stimulus ran out of templates it repeated one, on the
   * reasoning that three exposures asked for should be three rows. On a thin
   * pool that is most weeks — a bodyweight athlete's aerobic work is two burpee
   * broad jump sessions, so one of them appeared twice, and about one planned
   * week in six held a duplicate. To the athlete that reads as a bug, not as
   * programming.
   *
   * So an open slot first borrows an unused session from a neighbouring
   * stimulus (`BORROW_FROM`): conditioning that trains the same system from a
   * different angle. It keeps the slot's stimulus, so the week's accounting —
   * what a replan counts as still owed — is unchanged. If nothing neighbouring
   * is left either, the week is a session shorter. A repeat is never the
   * answer, and neither is reaching across into strength.
   */
  const poolCache = new Map<string, WorkoutTemplate[]>();
  const neighbours = (stimulus: string) => {
    const from = BORROW_FROM[stimulus] ?? [];
    return [...new Set(from.flatMap(s => {
      if (!poolCache.has(s)) poolCache.set(s, poolFor(s));
      return poolCache.get(s)!;
    }))];
  };
  for (const slot of slots) {
    if (slot.pick) continue;
    const fresh = neighbours(slot.stimulus).filter(t => !used.has(t.id));
    if (!fresh.length) continue;
    slot.pick = best(fresh, slot.stimulus);
    take(slot.pick, slot.stimulus);
  }

  for (const slot of slots) {
    if (!slot.pick) continue;
    items.push({
      workout_template_id: slot.pick.id,
      stimulus_type: slot.stimulus,
      rank: items.length,
    });
  }

  return items;
}

/**
 * A week the running coach plans: its track sessions first, then strength and
 * erg work from the ordinary planner.
 *
 * Track sessions are placed as decided — the athlete's rung, never a pick from
 * a pool, so they skip `rotateFamilies` and `BORROW_FROM` — and the planner
 * fills what is left, counting them as already planned so it reaches for
 * different sessions.
 *
 * The order is the week's `rank`, and what a compressed week cuts from the
 * bottom of: Key runs, strength, Supporting runs, then erg work, then anything
 * Optional. A run never outranks strength unless it is Key.
 */
export function planTrackWeek(args: {
  sessions: PlannedTrackSession[];
  requirements: WeekRequirement[];
  templates: WorkoutTemplate[];
  exercises: Exercise[];
  input: EngineInput;
  rotation?: number;
}): PlannedQueueItem[] {
  const toItem = (s: PlannedTrackSession): PlannedQueueItem => ({
    workout_template_id: s.template_id,
    stimulus_type: s.stimulus_type,
    rank: 0,
    track: s.track,
    rung_id: s.rung_id,
    dose_json: s.dose,
    label: s.role,
    advice: s.advice,
  });
  const key = args.sessions.filter(s => s.role === 'key').map(toItem);
  const supporting = args.sessions.filter(s => s.role === 'supporting').map(toItem);
  const optional = args.sessions.filter(s => s.role === 'optional').map(toItem);

  const rest = planWeekQueue({
    requirements: args.requirements.filter(r => !isTrackStimulus(r.stimulus_type)),
    templates: args.templates,
    exercises: args.exercises,
    input: args.input,
    alreadyPlanned: args.sessions.map(s => s.template_id),
    rotation: args.rotation,
  });
  const strength = rest.filter(i => i.stimulus_type === 'strength');
  const other = rest.filter(i => i.stimulus_type !== 'strength');

  return [...key, ...strength, ...supporting, ...other, ...optional]
    .map((item, rank) => ({ ...item, rank }));
}

/**
 * Where a stimulus may borrow a session when its own pool is used up, in
 * order of preference. The three conditioning stimuli lend to each other;
 * strength and recovery neither borrow nor lend, because a strength slot
 * filled with conditioning, or a recovery slot filled with hard work, is not
 * the week the periodisation asked for. A programming call, kept in one place.
 */
const BORROW_FROM: Record<string, string[]> = {
  aerobic_durability: ['race_specific', 'threshold'],
  threshold: ['race_specific', 'aerobic_durability'],
  race_specific: ['threshold', 'aerobic_durability'],
};

/**
 * Which kind of strength session each of a week's strength exposures should
 * be, by phase (`workout_archetype`, migration 0024). The last entry repeats
 * for any further slots.
 *
 * The first slot is always foundational: it is the repeatable overload the
 * rest of the block progresses, and a week that rotates it away has skipped
 * the work the athlete most needed. Later slots move toward athletic work as
 * the race nears, and back to foundational for the taper.
 *
 * Athletic, complex and mixed are session designs, not difficulty levels:
 * difficulty is technical_demand and load_demand, checked elsewhere. A slot
 * that lists several designs takes them in turn, one per week of the block,
 * so a build block alternates mixed and complex rather than never reaching
 * the complex sessions at all.
 *
 * A programming call, written down here so it can be changed in one place.
 */
const STRENGTH_SLOTS: Record<string, (string | string[])[]> = {
  foundation: ['foundational', 'foundational'],
  build: ['foundational', ['mixed', 'complex']],
  specific: ['foundational', ['mixed', 'complex'], 'athletic'],
  peak: ['foundational', 'athletic'],
  taper: ['foundational'],
  race: ['foundational'],
};

/** The design a slot asks for this week. */
export function slotArchetype(phase: string, slot: number, week: number): string {
  const slots = STRENGTH_SLOTS[phase] ?? STRENGTH_SLOTS.build;
  const entry = slots[Math.min(slot, slots.length - 1)];
  return Array.isArray(entry) ? entry[week % entry.length] : entry;
}

/**
 * Reduced doses: maintenance strength for depleted days, and the short micro
 * sessions for days with no time. Both are real answers on the day; neither
 * is the planned exposure while a full session can be.
 */
const REDUCED_FAMILY = /^(strength_maintenance|micro$)/;

/**
 * A reduced dose by family, or by what the session says it is: the station
 * micro sessions live in their station's family and name themselves
 * `minimum_effective_dose`, the dose rather than a goal.
 */
const isReducedDose = (t: WorkoutTemplate): boolean =>
  REDUCED_FAMILY.test(t.workout_family) || t.stimulus === 'minimum_effective_dose';

/** The kind of session a template is, for variety. Unlabelled ones share a kind. */
const sessionKind = (t: WorkoutTemplate): string => t.session_type ?? 'other';

/**
 * The pool in the order a given week tries it.
 *
 * Turned three times: the kinds of session (run, conditioning, strength...)
 * start `rotation` places on, inside each kind its families do too, and inside
 * each family its sessions, so every kind's first choice moves each week and a
 * family with one obvious first session does not serve it every week. Turning the whole list of families
 * once was not enough: with dozens of station families ahead of the runs, a
 * one-place turn changed which station came first and never which run did.
 *
 * Rotation 0 is the pool as given.
 */
export function rotateFamilies<T extends { workout_family: string; session_type?: string | null }>(
  pool: T[], rotation: number,
): T[] {
  if (rotation <= 0) return pool;
  const turn = <X>(xs: X[]) => {
    const k = rotation % xs.length;
    return k ? [...xs.slice(k), ...xs.slice(0, k)] : xs;
  };
  const kindOf = (t: T) => t.session_type ?? 'other';
  const kinds = turn([...new Set(pool.map(kindOf))]);
  return kinds.flatMap(kind => {
    const ofKind = pool.filter(t => kindOf(t) === kind);
    return turn([...new Set(ofKind.map(t => t.workout_family))])
      .flatMap(f => turn(ofKind.filter(t => t.workout_family === f)));
  });
}

/* ------------------------------------------------ replanning a week ----- */

/** What a replan does to the week, before any of it is written. */
export interface WeekReplan {
  /** Open sessions the athlete can no longer be offered. */
  expire: string[];
  /** Sessions that take their place, and any need that can now be met. */
  add: PlannedQueueItem[];
}

/**
 * Replans the open part of a week after the athlete's circumstances change,
 * such as a mid-week change to their equipment.
 *
 * Replaces only what is no longer possible rather than planning the week
 * afresh, because the rest of the week is something the athlete may already
 * have arranged around, or reordered with Coach:
 *
 *   * Started, completed and skipped sessions are never touched. The first two
 *     are what happened; the third is a choice the athlete made, and a replan
 *     that brought a dropped session back would undo it.
 *   * An open session that is still eligible stays, at its rank.
 *   * An open session that is not is expired, never deleted, so the record of
 *     what the week was survives (as `reshape-week` treats a drop).
 *   * The gap is refilled from what the week still needs: its targets, less
 *     what was completed and what is still in it. A replacement takes the rank
 *     of the session it replaces, so the order of the week, and what a
 *     compressed week cuts first, is unchanged. A need nothing could fill
 *     before (no barbell for the strength work, say) is filled now if it can
 *     be, at the end of the week.
 *
 * Eligibility is judged as `planWeekQueue` judges it: a neutral day, with no
 * recent sessions, so the same session is either plannable in both or neither.
 */
export function replanWeekQueue(args: {
  items: QueueItem[];
  requirements: WeekRequirement[];
  templates: WorkoutTemplate[];
  exercises: Exercise[];
  input: EngineInput;
  /** The week's `rotation`, as `planWeekQueue` takes it. */
  rotation?: number;
  /**
   * The replacement for a track session that can no longer be done, keeping
   * its rung and dose: another template on the rung, or (where running is no
   * longer possible) the same minutes and effort on an erg. Null expires it
   * with nothing in its place. Without this, a track session that becomes
   * ineligible is expired and not replaced, because nothing else may stand in
   * for a rung.
   */
  swapTrackItem?: (item: QueueItem) => PlannedQueueItem | null;
}): WeekReplan {
  const { items, requirements, templates, exercises, input } = args;

  const templateIndex = new Map(templates.map(t => [t.id, t]));
  const exerciseIndex = new Map(
    exercises.map(e => [e.id, { equipment: e.equipment, impact_level: e.impact_level }]));
  const planningInput: EngineInput = { ...input, recent_sessions: [] };

  const stillPossible = (q: QueueItem): boolean => {
    const t = templateIndex.get(q.workout_template_id);
    return t != null && checkEligibility(t, planningInput, exerciseIndex, 'okay').eligible;
  };

  const expired = items
    .filter(q => CLAIMABLE_STATES.includes(q.state) && !stillPossible(q))
    .sort((a, b) => a.rank - b.rank);
  const expiredIds = new Set(expired.map(q => q.id));

  // Everything the week still accounts for, by stimulus. Completed sessions
  // are already in `completed_exposures`, so only what is yet to happen is
  // counted here, plus what the athlete chose to drop.
  const remaining = items.filter(q => !expiredIds.has(q.id)
    && ['queued', 'recommended', 'in_progress', 'skipped'].includes(q.state));
  const accounted = new Map<string, number>();
  for (const q of remaining) {
    accounted.set(q.stimulus_type, (accounted.get(q.stimulus_type) ?? 0) + 1);
  }

  const planned = planWeekQueue({
    requirements: requirements.map(r => ({
      ...r,
      completed_exposures: (r.completed_exposures ?? 0) + (accounted.get(r.stimulus_type) ?? 0),
    })),
    templates,
    exercises,
    input,
    alreadyPlanned: remaining.map(q => q.workout_template_id),
    rotation: args.rotation,
  });

  // Replacements step into the ranks they replace, matched by stimulus;
  // anything new goes after the last session the week holds.
  // A track session is replaced with its rung and dose intact, at its own
  // rank, or not at all; the pool never fills a run slot.
  const trackSwaps: PlannedQueueItem[] = [];
  for (const q of expired.filter(q => q.track)) {
    const swap = args.swapTrackItem?.(q) ?? null;
    if (swap) trackSwaps.push({ ...swap, rank: q.rank });
  }
  const freed = expired.filter(q => !q.track);
  let next = Math.max(-1, ...items.filter(q => !expiredIds.has(q.id)).map(q => q.rank),
    ...expired.map(q => q.rank)) + 1;
  const add = [...trackSwaps, ...planned.map(p => {
    const i = freed.findIndex(q => q.stimulus_type === p.stimulus_type);
    const rank = i >= 0 ? freed.splice(i, 1)[0].rank : next++;
    return { ...p, rank };
  })];

  return { expire: expired.map(q => q.id), add };
}

/**
 * Writes a `replanWeekQueue` result: replacements first, then retirements.
 *
 * Shared by `replan-week`, which runs it on request after a profile change, and
 * `today`, which runs it whenever it finds the open week holding a session the
 * athlete can no longer be given. Additions go first: if the second write fails
 * the week briefly holds both the old session and its replacement, which the
 * next replan settles; the other order could leave it with neither.
 */
export async function writeWeekReplan(args: {
  db: { from: (table: string) => any };
  cycleId: string;
  replan: WeekReplan;
}): Promise<void> {
  const { db, cycleId, replan: { expire, add } } = args;
  if (add.length) {
    const { error } = await db.from('session_queue_items').insert(
      add.map(i => queueRow(cycleId, i)),
    );
    if (error) throw new HttpError(500, `Could not add the replacement sessions: ${error.message}`);
  }
  if (expire.length) {
    // Only while still open: a session started since the week was read is the
    // athlete's now, whatever it needs.
    const { error } = await db.from('session_queue_items')
      .update({ state: 'expired' })
      .in('id', expire)
      .in('state', CLAIMABLE_STATES);
    if (error) throw new HttpError(500, `Could not retire the old sessions: ${error.message}`);
  }
}

/**
 * Writes the week's queue, if it does not have one.
 *
 * Called when a plan is created and again whenever `today` finds the active
 * week empty — which is what gives a queue to athletes whose program was
 * generated before there was anything to generate one with, and to each new
 * week as it becomes active.
 *
 * The emptiness check and the insert are two statements, so two clients opening
 * the app at the same moment could both find the week empty and both fill it.
 * The window is small and the cost is a duplicated queue rather than lost work;
 * closing it properly wants a unique index on (weekly_cycle_id, rank), which is
 * a migration rather than a change here.
 */
export async function ensureWeekQueue(args: {
  db: { from: (table: string) => any };
  cycleId: string;
  requirements: WeekRequirement[];
  templates: WorkoutTemplate[];
  exercises: Exercise[];
  input: EngineInput;
  /** Which week of the block this is (`planWeekQueue`). */
  rotation?: number;
  /**
   * Plans the week instead of `planWeekQueue`: the running coach's
   * `planTrackWeek`, when tracks are on. Called only once the week is known
   * to be empty.
   */
  planner?: () => PlannedQueueItem[] | Promise<PlannedQueueItem[]>;
}): Promise<PlannedQueueItem[]> {
  const { db, cycleId, planner, ...plan } = args;

  const { data: existing } = await db
    .from('session_queue_items')
    .select('id')
    .eq('weekly_cycle_id', cycleId)
    .limit(1);
  if (existing?.length) return [];

  const items = planner ? await planner() : planWeekQueue(plan);
  if (!items.length) return [];

  const { error } = await db.from('session_queue_items').insert(
    items.map(i => queueRow(cycleId, i)),
  );
  // A week without a queue still works — the engine picks a session daily
  // regardless. Failing the caller over it would cost the athlete their plan
  // for the sake of a list.
  if (error) {
    console.error('session_queue_items insert failed', error.message);
    await captureProblem('session_queue_items insert failed', error);
    return [];
  }
  return items;
}
