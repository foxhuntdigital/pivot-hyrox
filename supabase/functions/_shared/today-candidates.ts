/**
 * What today's session may be chosen from, in the order to try.
 *
 * Today used to be picked from the whole library, independently of the week's
 * queue. Two things followed, and an athlete saw both on one screen:
 *
 *   - A session Today recommended was often not in the week at all, so Start
 *     claimed no queue item and the finish was filed as a bonus: "Done · extra",
 *     with the week's counter at "0 of 6 done" after a hard session.
 *   - Nothing stopped Today recommending the same template again. The only
 *     thing against a repeat was the variation term, which is worth about 1%
 *     of a score (0.3 of `preference`, itself weighted 0.04), so the template
 *     that won yesterday usually won again — "1K Repeat Builder" done, and
 *     "1K Repeat Builder" offered as today's session beside it.
 *
 * So the week comes first, and what was already done this week is left out:
 *
 *   1. the week's open queue, minus templates completed this week;
 *   2. the library, minus templates completed this week;
 *   3. the library.
 *
 * The later tiers exist so a queue that cannot be built today (equipment, a
 * low-impact day, not enough time) still leaves Today a session rather than a
 * rest day the plan did not ask for. An empty or duplicate tier is dropped,
 * so the common case is one engine run, and the worst is three.
 */
import type { WorkoutTemplate } from '../../../packages/engine/src/index.ts';

/** Queue states that still describe work the week intends to do. */
const OPEN_STATES = ['queued', 'recommended', 'in_progress'];

export function todayCandidateTiers(args: {
  library: WorkoutTemplate[];
  queue: { workout_template_id: string; state: string }[];
  completedTemplateIds: Set<string>;
}): WorkoutTemplate[][] {
  const { library, queue, completedTemplateIds } = args;
  const notDone = (t: WorkoutTemplate) => !completedTemplateIds.has(t.id);
  const open = new Set(queue
    .filter(q => OPEN_STATES.includes(q.state))
    .map(q => q.workout_template_id));

  const tiers = [
    library.filter(t => open.has(t.id) && notDone(t)),
    library.filter(notDone),
    library,
  ];

  const out: WorkoutTemplate[][] = [];
  for (const tier of tiers) {
    if (!tier.length) continue;
    const prev = out[out.length - 1];
    if (prev && prev.length === tier.length) continue;   // each tier is a superset of the last
    out.push(tier);
  }
  return out;
}
