/**
 * Onboarding draft and gate (PRD §6.1, D02–D08).
 *
 * Answers are held here rather than passed through route params: the flow is
 * seven screens that submit once at the end, and a back-navigation must not
 * lose what was already answered.
 *
 * The draft is deliberately not persisted. An abandoned onboarding resumes from
 * the start on the next launch, which is honest — nothing was created server
 * side, so there is no half-made plan to resume into.
 */
import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useState,
} from 'react';

import {
  createPlan, fetchActiveProgram, type PlanSummary, type PlanTarget,
} from '@/data/planRepo';
import { track } from '@/lib/analytics';
import { useSession } from './session';
import { draftGoals, EMPTY_TARGETS_TEXT, NO_GOALS, type TargetsText } from '../data/goals';
import { saveGoals } from '../data/goalsRepo';
import { NO_RUNNING_INPUTS, runningInputsToSave, type RunningInputs } from '../data/runningInputs';

export type Goal = 'finish_healthy' | 'performance' | 'custom';

/**
 * What the athlete says they train for.
 *
 * Both options build the same plan: the content library is HYROX, and nothing
 * downstream of onboarding reads this field. 'hybrid' exists so an athlete with
 * no entry and no intention of getting one is not turned away at step one by a
 * sport they do not compete in.
 */
export type Sport = 'hyrox' | 'hybrid';

/**
 * Every sport on offer resolves to the one the plans are actually built from.
 * Stated explicitly so that when a second library does exist, the mapping is a
 * place to change rather than an assumption to rediscover.
 */
export const PLAN_SPORT: Record<Sport, 'hyrox'> = { hyrox: 'hyrox', hybrid: 'hyrox' };

/**
 * What the plan is built from. An athlete with an entry counts back from it; an
 * athlete without one picks how many weeks to train for. There is no third
 * option — an open-ended plan has no phases, because every phase length here is
 * a proportion of the runway.
 */
export type PlanMode = 'race' | 'block';

export interface OnboardingDraft {
  sport: Sport;
  goal_type: Goal;
  plan_mode: PlanMode;
  event_name: string;
  event_date: string | null;
  division: string | null;
  /** Length of the program when `plan_mode` is 'block'. */
  block_weeks: number;
  /**
   * Finish time and run pace, as typed on the goal step. Optional, and only
   * asked of a Performance goal. Saved after the plan, because the race they
   * belong to does not exist until then.
   */
  targets: TargetsText;
  /**
   * What the athlete can absorb, and how technical a session they can perform
   * well (1-4 each, migration 0023).
   *
   * These replace `experience_level` and `training_age_years` as the
   * programming signal. Race history is kept elsewhere as context and must
   * never determine eligibility or workout demand again — it measured the wrong
   * thing, and it measured it about a different athlete than the one asking.
   */
  load_capacity: number | null;
  technical_capacity: number | null;
  /**
   * The running coach inputs (migration 0031), null until answered. Doubles is
   * not asked of a load capacity 1 athlete and is sent as 0 for them.
   */
  running: RunningInputs;
  equipment: string[];
  typical_session_minutes: number;
  schedule_predictability: number;
  impact_tolerance: 'low' | 'normal' | 'high';
  considerations: string[];
  health_connected: boolean;
}

/**
 * `checking` is distinct from `needed`: routing an athlete into onboarding
 * before the lookup returns would flash the flow at someone who already has a
 * plan.
 */
export type OnboardingStatus = 'checking' | 'needed' | 'complete' | 'not_applicable';

interface OnboardingStore {
  status: OnboardingStatus;
  draft: OnboardingDraft;
  update(patch: Partial<OnboardingDraft>): void;
  submit(): Promise<PlanSummary>;
  summary: PlanSummary | null;
  recheck(): void;
}

const EMPTY_DRAFT: OnboardingDraft = {
  sport: 'hyrox',
  goal_type: 'performance',
  plan_mode: 'race',
  event_name: '',
  event_date: null,
  division: null,
  block_weeks: 12,
  targets: EMPTY_TARGETS_TEXT,
  // Null rather than a middle default: an unanswered capacity must be
  // distinguishable from a claimed one, or every athlete who skips the screen
  // is silently recorded as intermediate and the plan cites an answer they
  // never gave.
  load_capacity: null,
  technical_capacity: null,
  running: NO_RUNNING_INPUTS,
  equipment: [],
  typical_session_minutes: 45,
  schedule_predictability: 0.5,
  impact_tolerance: 'normal',
  considerations: [],
  health_connected: false,
};

const Ctx = createContext<OnboardingStore | null>(null);

export function OnboardingProvider({ children }: { children: React.ReactNode }) {
  const { status: authStatus } = useSession();
  const [status, setStatus] = useState<OnboardingStatus>('checking');
  const [draft, setDraft] = useState<OnboardingDraft>(EMPTY_DRAFT);
  const [summary, setSummary] = useState<PlanSummary | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    // Without credentials the app runs on the seeded athlete, who already has a
    // plan to look at. Onboarding would write nowhere.
    if (authStatus === 'unconfigured') { setStatus('not_applicable'); return; }
    if (authStatus !== 'signed_in') { setStatus('checking'); return; }

    let cancelled = false;
    setStatus('checking');

    /**
     * A floor under the lookup, independent of the request.
     *
     * `fetchActiveProgram` carries its own timeout, but the splash is held open
     * by this status and nothing else — so if the call ever fails to settle for
     * a reason its own timeout does not cover, the app must still open. Falling
     * through to `complete` is the same policy the catch below uses, and for the
     * same reason: an athlete stuck behind a splash can do nothing at all.
     */
    const escape = setTimeout(() => {
      if (!cancelled) setStatus(s => (s === 'checking' ? 'complete' : s));
    }, 12_000);

    fetchActiveProgram()
      .then(program => {
        if (cancelled) return;
        setStatus(program ? 'complete' : 'needed');
        // Fired where the flow is decided rather than on the first screen's
        // mount, so a back-navigation through `/goal` cannot count as a second
        // start. `source` is the route gate because that is what sent them.
        if (!program) track({ name: 'onboarding_started', source: 'auth_gate' });
      })
      .catch(() => {
        // A failed lookup is not evidence of a missing plan. Falling through to
        // the app shows an error state there rather than trapping the athlete
        // in an onboarding flow they may not need.
        if (!cancelled) setStatus('complete');
      });
    return () => { cancelled = true; clearTimeout(escape); };
  }, [authStatus, nonce]);

  const update = useCallback((patch: Partial<OnboardingDraft>) => {
    setDraft(d => ({ ...d, ...patch }));
  }, []);

  const recheck = useCallback(() => setNonce(n => n + 1), []);

  const submit = useCallback(async () => {
    let target: PlanTarget;
    if (draft.plan_mode === 'race') {
      if (!draft.event_date) throw new Error('A race date is required.');
      target = {
        race: {
          event_name: draft.event_name.trim() || 'My race',
          event_date: draft.event_date,
          division: draft.division,
          goal_type: draft.goal_type,
        },
      };
    } else {
      target = { block: { weeks: draft.block_weeks } };
    }

    const plan = await createPlan({
      ...target,
      equipment: draft.equipment,
      profile: {
        typical_session_minutes: draft.typical_session_minutes,
        schedule_predictability: draft.schedule_predictability,
        impact_tolerance: draft.impact_tolerance,
        considerations: draft.considerations,
        // Sent, unlike the two answers these replace. `load_capacity` sizes the
        // very first week; `technical_capacity` gates what may be selected once
        // templates carry a `technical_demand` to compare it against.
        load_capacity: draft.load_capacity,
        technical_capacity: draft.technical_capacity,
        ...runningInputsToSave(draft.running, draft.load_capacity),
      },
    });
    /**
     * Best-effort, after the plan. A target that did not save costs the
     * athlete nothing they cannot re-enter on Your goal, and must never fail
     * an onboarding whose plan has already been built.
     */
    if (draft.goal_type === 'performance') {
      const { goals, problem } = draftGoals(draft.targets, draft.plan_mode === 'race', NO_GOALS);
      const any = goals.finish_seconds != null || goals.run_pace_seconds_per_km != null;
      if (any && !problem) {
        await saveGoals(goals, plan.race?.id ?? null).catch(() => undefined);
      }
    }
    setSummary(plan);
    track({
      name: 'onboarding_completed',
      sport: draft.sport,
      race_added: draft.plan_mode === 'race',
      health_connected: draft.health_connected,
    });
    // Status flips only after the server confirms, so a failed submit leaves
    // the athlete in onboarding with their answers intact.
    setStatus('complete');
    return plan;
  }, [draft]);

  const value = useMemo<OnboardingStore>(
    () => ({ status, draft, update, submit, summary, recheck }),
    [status, draft, update, submit, summary, recheck],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useOnboarding(): OnboardingStore {
  const v = useContext(Ctx);
  if (!v) throw new Error('useOnboarding must be used inside OnboardingProvider');
  return v;
}
