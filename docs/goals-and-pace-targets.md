# Goals, pace targets and treadmill speed

Status: steps 1 (treadmill speed logging) and 2 (goal inputs) built. Steps 3 to 5 not yet built.

An athlete sets a race goal (e.g. finish under 1:15:00, every 1 km run leg under
5:00). Each running rep in a workout shows a target speed that moves from the
athlete's current fitness towards that goal. The athlete can log the speed they
actually ran, and the Progress tab shows whether they are on track.

## 1. Goal inputs

### Where goals are set

| Place | Role |
|---|---|
| Profile → Settings → **Your goal** | The main editor. A **Targets** section goes below race name, date and division. |
| Onboarding → Goal step (`app/(onboarding)/goal.tsx`) | Picking **Performance** shows the same fields inline. They are optional, with a "Set later" option. No new screen. |
| Progress tab → **Goals** card | Display only. "Set a goal" or "Edit" opens Your goal. |
| Profile → Settings → **Running** | Treadmill speed unit: **mph** (default) or km/h. This is a preference, not a goal. |

### Fields

- **Finish time**, entered as h:mm:ss.
- **Run leg pace**, shown as min:ss /km with the mph equivalent beside it. When
  left blank, it is suggested from the finish time.
- **Note** under run leg pace, in plain text: "Race runs come straight after a
  station, so they're slower than fresh runs. Your training targets aim
  15 s/km faster than your race pace to allow for that. For a 5:00 /km race
  goal, that's 4:45 /km (7.8 mph) fresh."
  The numbers update from the athlete's own goal and speed unit. 4:45 /km is
  7.849 mph, shown as 7.8 because a treadmill steps in 0.1.
- **Split preview** (read-only): runs + stations + Roxzone. Example: 1:15:00 is
  40:00 runs + about 29:00 stations + about 6:00 Roxzone.
- **Adjust split**, collapsed by default: station and Roxzone estimates the
  athlete can override.

Saving targets **never rebuilds the plan**. Like name and division, they change
nothing about the timeline.

### Storage

Goals are stored in `public.athlete_goals` (migration 0029), one row per
athlete, not on `public.races`. A race row is archived when the athlete
switches to "No race yet" and a new one is inserted when they enter a race
again, so a goal stored there would be lost on every switch. `race_id` records
which race the goal was last set for.

- `finish_seconds int`
- `run_pace_seconds_per_km int`
- `roxzone_seconds int`: optional override. Null uses the estimate (8% of the
  finish time). Station time is never stored: it is what is left of the
  finish time once the runs and the Roxzone are taken out.

Training blocks with no race can still hold a **run-pace goal** (no finish time,
since there is no race). It is stored in the same row, and its deadline `W`
is the end of the block.

## 2. Logging treadmill speed in the workout

- Every running step is one rep or round, and each gets its own optional
  **Speed** field on the active screen, placed where weight and reps sit on
  strength sets.
- The field starts empty. The target appears as placeholder text, and a
  **Same as last** button fills in the previous rep's speed with one tap. A blank
  field never blocks Next.
- The first running step has a **Treadmill / Outdoor** switch. Choosing Outdoor
  hides the speed field for the rest of the session, and the target is shown as
  pace per km instead. The last choice is remembered.
- After each rep, the banked split line shows the speed and how it compared with
  the target, e.g. `1 km · 4:46 · 6.5 mph (−0.5 vs target)`.
- The finish screen's corrections panel gets the same speed field for each run,
  so speeds can be entered after the session.

### Stored per run (`cardio_logs`)

- `treadmill_speed numeric` and `speed_unit text` ('mph' or 'kmh')
- `surface text` ('treadmill' or 'outdoor'), nullable when unknown
- `target_pace_seconds_per_km int`: the target shown for that rep
- `pace_seconds_per_km`: worked out from the speed when one was entered,
  otherwise from timer distance over time as now. The treadmill is the more
  accurate source, because the phone timer includes stepping on and off.
- A run with a typed speed is `source = 'manual'`, which counts as evidence.

Conversion: `mph = 3600 / (pace_s_per_km × 1.609344)`. For example, 6.5 mph is
5:44 /km, 7.46 mph is 5:00 /km and 7.85 mph is 4:45 /km.

## 3. Target pace for each rep

> **Replaced (27 Dec 2026).** Per-rep targets are now the running coach's pace
> stages in `docs/running-coach.md` ("Pace targets"), built in
> `supabase/functions/_shared/running-pace.ts`: effort first, a range only from
> 3 comparable sessions or a 5K benchmark, and no target ever moved by a goal.
> The worked example below asked for a 17% faster 1K repeat pace in 12 weeks,
> which is the goal-driven target the running coach rules out. It is kept for
> the record and should not be built.
>
> §4's projected finish stays a separate feature. Its run time should come from
> `raceLegEstimate` in that module, so the Progress card and the running
> coach's goal check never disagree about the athlete's race legs.

Workouts prescribe effort (RPE) only, so the target is worked out for each
athlete. **It starts from current fitness, moves towards the goal, and never goes
past the goal.**

**Inputs**

- `C`: the athlete's current pace. This is the median pace of comparable runs
  (same distance band and an RPE within 1, over 28 days) from
  `_shared/comparable.ts`. It needs at least 3 sessions.
- `G_race`: the goal run leg pace, e.g. 300 s/km.
- `G_rep`: the fresh repeat pace the goal requires, `G_race − 15 s/km`. The
  15 s/km allows for race legs being run tired, straight after a station. It is
  the same for every athlete and cannot be changed. For a 5:00 goal that gives
  4:45 /km, about 7.85 mph.
- `W`: the weeks left before the race.

**Weekly step**

1. Work out the step needed: `required = (C − G_rep) / W`.
2. Work out the step allowed: `max = 1.5% of C per week`, which is about
   5 s/km at a 5:44 pace.
3. Set the target to `max(G_rep, C − min(required, max))`.

**Rules**

- **Ceiling.** The target is never faster than `G_rep`. However fast the athlete
  is improving, they are never asked for much more than the goal needs.
- **At or ahead of the goal.** If `C` is already at or faster than `G_rep`, the
  target holds at `G_rep` and the app offers "You're ahead — raise your goal?"
  It does not push further on its own.
- **Hold.** If the last comparable session missed the target on more than half
  its reps, or came in more than 1 RPE above what was prescribed, the target
  holds for a week rather than stepping forward.
- **Consistency.** Every rep of a set shares the same target. A treadmill target
  is rounded to 0.1 mph, and an outdoor target to 5 s/km.

**Fallbacks** (the app never makes up a number)

- No goal set: the target is `C` held steady.
- Fewer than 3 comparable sessions: only the RPE is shown, with a prompt to log
  speed.

**Other run types**

- Longer intervals and tempo runs use their own comparable distance band. Their
  ceiling is `G_race` itself.
- Easy runs (RPE 4 or below) show their recent pace as a guide, are never pushed
  forward, and have no ceiling.

### Worked example

The athlete's goal is 5:00 race legs, so `G_rep` is 4:45. Their 1 km repeats
are currently 5:44 (6.5 mph), with 12 weeks to go.

- Required step: (344 − 285) / 12 ≈ 4.9 s/km per week.
- Allowed step: 1.5% of 344 ≈ 5.2 s/km per week.
- Next target: 5:39 /km, about 6.6 mph. That step is about 5 s/km, or roughly
  0.1 mph a week.
- If the athlete keeps hitting their targets, they reach the goal pace in week 12.
- If the required step had been larger than the allowed one, the Progress card
  would show **Behind** and say by how much.

## 4. Progress tab: Goals card

The Goals card sits above Race readiness.

- **Run legs.** Shows:
  - current pace against `G_rep`
  - a weekly trend line with the target line and race day marked
  - status: Ahead / On track / Behind / Not enough data
  - how often targets were hit, e.g. "hit 4 of 6 reps"
  - fade, i.e. how much slower the last rep is than the first, against a
    5 s/km aim
- **Race goal.** Shows the projected finish as a range, next to the target and
  its split.

### When the projected finish appears

- **Run time** needs at least 3 comparable 1 km repeat sessions in 28 days.
  Projected race leg pace = repeat trend at race day + the compromise offset.
- **Station time** needs a simulation or timed station session. Without one, the
  card shows a run-only projection and asks for a simulation. No station time is
  guessed.
- The projection is **shown as a range**, with how recent its data is.
- Results outside plausible HYROX finish times are **not shown**.

The coach rule against predicting race times stays in place for now. The
projection is shown only on the Progress card.

## 5. Build order

1. Treadmill speed logging: the setting, the field on each step, the corrections
   panel and the `cardio_logs` columns.
2. Goal fields on races and the Targets section in Your goal and onboarding.
3. Target calculation, served with today's session and shown on each running
   step.
4. The run-leg Goals card on the Progress tab.
5. The projected finish, once simulation data exists.

A separate bug to fix along the way: in `src/state/actuals.ts`, `meters()`
checks for `m` before `mi`, so a distance in miles is stored as metres.

## Decided

- Run-pace goals can exist without a race.
- The 15 s/km tired-legs allowance is fixed for every athlete and explained in a note in Your goal.
