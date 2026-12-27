# Pivot running coach

Spec dated 25 Dec 2026, with the decisions taken before the build (27 Dec 2026)
written into it. Where a decision changed or added to the original text, it is
marked **Decided**.

Pivot gives each athlete up to four running tracks that progress from week to
week based on completed work. This replaces picking running sessions from
shared stimulus pools with no thread between them.

## Scope

**In scope**

- Weekly run count, based on training days, doubles and running background
- Long, Quality, Compromised and Easy tracks, each with its own progression
- Rules to advance, repeat, step back or swap a run
- Effort-first targets that unlock paces from logged results
- Splitting running from ski, row and bike work in the weekly plan

**Not in scope**

- Assigning workouts to days. Pivot lists the week's workouts and the athlete
  chooses when to do them.
- Strength programming, beyond how many strength sessions fit in the week
- 5K, 10K and half-marathon plans
- Predicted finish times from the coach. The Progress card's projected finish
  (`docs/goals-and-pace-targets.md` §4) stays a separate feature and sits beside
  the goal check (see Pace targets).

**Decisions that must hold**

1. The week stays an unscheduled list.
2. Three runs is the default target. Marking running as a weakness adds a
   fourth, which is optional whenever the week can't hold it beside the planned
   strength work. A run never replaces a strength session.
3. Doubles are a weekly allowance, never a quota.
4. A race goal never moves a pace target.
5. The language model may explain a decision. It never chooses a rung, dose or
   pace.

## Athlete inputs

Five questions feed the plan (migration 0031). They appear in onboarding and
stay editable in Profile.

| Question | Field | Values |
| --- | --- | --- |
| How many days a week can you train? | `training_days_per_week` | 3 to 6 |
| How many days a week can you double up? | `doubles_per_week` | 0 to 3 |
| How many times a week do you run now? | `current_runs_per_week` | 0 to 7 |
| How long is your longest run in the last 30 days? | `longest_recent_run_minutes` | 0 to 180 |
| How many hybrid races have you finished? | `hybrid_races_completed` | 0, 1, 2 or more |

- The doubles question is labelled "2 a day", with the hint "We'll use these
  only if your week needs them."
- Doubles are hidden, and stored as 0, when `load_capacity` is 1.
- Running is a weakness when `running_threshold` ("Running speed") is in
  `athlete_perceived_weaknesses`.
- `aerobic_durability` ("Aerobic endurance") does not add a run. It makes the
  first optional session easy aerobic work, on a run or erg.
- Existing athletes with no answers get 5 training days, 0 doubles and 2
  current runs, and see a one-time prompt on Today to confirm.

## Weekly run count

**Sessions available** = training days + doubles, capped at 7.

| Sessions available | Runs | Strength | Easy erg |
| --- | --- | --- | --- |
| 3 | 2 | 1 | 0 |
| 4 | 3 | 1 | 0 |
| 5 | 3 | 2 | 0 |
| 5, running weakness | 3 + 1 optional | 2 | 0 |
| 6 | 3 | 2 | 1 |
| 6, running weakness | 4 | 2 | 0 |
| 7 | 3 | 2 | 2 |
| 7, running weakness | 4 | 2 | 1 |

- These are ceilings. Peak and Taper drop to one strength session, and Race
  week to none. The freed slot is not filled.
- With 4 or 5 sessions and a running weakness, a fourth run is listed as
  Optional, on top of the planned sessions: Easy track, 25 to 40 minutes. With
  3 sessions, keep 2 runs and offer no extra.
- The optional run is offered only after two clean weeks at 3 runs, and never
  in a lighter week, Peak, Taper or Race week. It ranks last and is left out of
  the week's planned total. Skipping it is never a miss and does not hold back
  progress. Doing it logs normally and counts toward running minutes. At 5
  sessions without a running weakness, offer a 15 to 20 minute easy erg add-on
  after strength instead.
- The compromised run counts once, as a run. It also covers the week's
  race-station practice.

**Ramp to the target.** The table sets the target, not week 1.

1. Start at `min(target, max(2, current_runs_per_week + 1))`.
2. Add one run after two clean weeks in a row (see the counter below).
3. Wait at least two weeks between increases.
4. Never add a run in a lighter week, Peak, Taper or Race week.
5. While below target, fill the open slot with easy erg work.

**Decided: the clean-week counter.** One counter is shared by the ramp and the
optional fourth run.

| Week | Counter |
| --- | --- |
| Every planned run done in full, no pain | +1 |
| Lighter week, no pain | Paused |
| All runs done, but one was an Express version or erg swap | Paused |
| A planned run missed or skipped | Back to 0 |
| Any pain, including "A little" or in a lighter week | Back to 0 |

**Which tracks run, by count**

| Runs | Foundation | Build | Specific and Peak | Taper |
| --- | --- | --- | --- | --- |
| 2 | Long, Easy with strides | Long, then Quality and Compromised on alternate weeks | Long, Compromised | Quality, Compromised |
| 3 | Long, Quality, Easy with strides\* | Long, Quality, Compromised | Long, Quality, Compromised | Long, Quality, Compromised |
| 4 | Row above + Easy | Row above + Easy | Row above + Easy | Row above, no fourth run |

\*Experienced racers get light Compromised here instead of Easy with strides.

**Decided: alternate weeks with 2 runs in Build.**

- The first week of Build is Quality, then Compromised, then Quality, and so on.
  Program week parity is not used, because then the first hard run would
  depend on how long Foundation happened to be.
- Lighter weeks still take a turn. In the 12-week plan, week 4 is both the
  first Build week and a lighter week, so it is an easier Quality run and does
  not advance the rung.
- A track's off week records no miss, no step back and no reason code. The
  14-day layoff rule counts days without any completed run, so the Long run
  keeps an off track from triggering it.
- "Two misses in a row" means the last two attempts on that track, even if
  they are two weeks apart.

**Experienced racer** means all three: `hybrid_races_completed` is at least 1,
`current_runs_per_week` is at least 3, and there is no current pain or
rebuilding flag. The fitness label alone never qualifies someone.

## Running tracks

Each track is an ordered ladder of rungs. A week's run is the athlete's current
rung, not a pick from a pool.

| Track | Purpose | Effort | Progresses by |
| --- | --- | --- | --- |
| Long | Durability | RPE 3 to 4 | Minutes |
| Quality | Pace the athlete can hold | RPE 6 to 7 | Tempo, then threshold, then 1K repeats |
| Compromised | Running on tired legs | RPE 5 to 7 | Rounds, then run distance |
| Easy | Extra volume and mechanics | RPE 3 to 4 | Minutes, 25 to 40 |

**Decided: ladders are per phase.** Each track has one ladder per phase.
`advanceTrack` moves within the current phase's ladder. At a phase change the
athlete enters the new phase's first rung.

- An athlete is **behind schedule** when they did not reach the last rung of
  the previous phase. They enter the new phase's first rung reduced by the 25%
  rule.
- An athlete who **reaches the top of a phase's ladder early** follows the
  longer-plan rule: repeat the last rung once, then add one repetition a week,
  up to the caps.

### Reference plan: 12 weeks, 3 runs

`planPhases` splits 12 weeks as 3, 4, 2, 1, 1, 1. This is the expected output
for a regular runner whose longest recent run is 45 minutes and who completes
every session.

**Decided: the rules win.** The original table could not come out of the
spec's own rules (a lighter week does not advance a track, yet week 9 was 5x1K
after a lighter 4x1K). This table is what the rules produce, and the
acceptance test pins it. Cells marked \* differ from the original.

| Week | Phase | Long | Quality | Compromised |
| --- | --- | --- | --- | --- |
| 1 | Foundation | 45 min | Tempo 3x6 min | Easy 30 min + strides |
| 2 | Foundation | 49 min | Tempo 3x8 min | Easy 30 min + strides |
| 3 | Foundation | 53 min | Tempo 2x12 min | Easy 35 min + strides |
| 4 | Build, lighter | 42 min | Threshold 3x6 min\* | 2 x (station + 400 m)\* |
| 5 | Build | 58 min | Threshold 4x6 min | 3 x (station + 400 m)\* |
| 6 | Build | 63 min | Threshold 5x5 min | 3 x (station + 600 m)\* |
| 7 | Build | 65 min | Threshold 3x1 mile | 4 x (station + 600 m)\* |
| 8 | Specific, lighter | 52 min | 3x1K\* | 2 x (station + 1K)\* |
| 9 | Specific | 70 min | 4x1K\* | 3 x (station + 1K)\* |
| 10 | Peak | 60 min | 4x1K at race effort | Half simulation: 4 x (1K + station) |
| 11 | Taper | 40 min | 3x1K, crisp | 2 x (station + 1K), RPE 6 |
| 12 | Race | None | Pre-Race Primer 20 | Race |

Weeks 8 and 9 Compromised use the 25% rule: Build ended on 4 x 600 m, short of
its last rung (4 x 800 m), so Specific opens reduced.

**Experienced racers, Compromised track**

| Week | Session | Effort |
| --- | --- | --- |
| 1 | 3 x (station + 400 m) | RPE 5 |
| 2 | 3 x (station + 600 m) | RPE 5 to 6 |
| 3 | 4 x (station + 600 m) | RPE 6 |
| 4, lighter | 3 x (station + 600 m) | RPE 5 to 6 |
| 5 | 4 x (station + 600 m) | RPE 6 to 7 |
| 6 | 4 x (station + 800 m) | RPE 6 to 7 |
| 7 | 5 x (station + 800 m) | RPE 6 to 7 |
| 8, lighter | 4 x (station + 800 m) | RPE 6 |
| 9 | 5 x (station + 1K) | RPE 6 to 7 |

Weeks 10 to 12 match the reference plan. Their strides move to the end of the
Long run in weeks 1 to 3. Under the decided lighter-week rule, week 4 is
3 x (station + 600 m) (Build's first rung, 4 x 600 m, minus one round) and
week 8 is 4 x (station + 1K) (Specific's first rung, 5 x 1K, minus one round).

### Long run

- **Week 1:** the athlete's longest recent run, held between 20 minutes and the
  level ceiling.
- **Step:** the smaller of 5 minutes or 10% over the longest completed run in
  the last 30 days, rounded down to a whole minute.
- **Ceilings:** new runner (0 to 1 runs a week) 45 minutes, regular (2 to 3)
  70, high-volume (4 or more) 85. In Build, stop 5 minutes below the ceiling.
- **Peak, Taper and lighter weeks:** 85%, 57% and 80% of the longest completed
  run in the block.
- **Decided: rounding.** Steps round down. Percentages round to the nearest
  minute (85% of 70 is 60, 57% of 70 is 40).
- **Run-walk:** new runners who can't run 20 minutes continuously start with
  10 x (2 min run, 1 min walk).
- **Time limit:** **Decided:** the long run keeps its length even when it is
  longer than `typical_session_minutes`. The session shows its real length.

### Quality

- Every session has a 10 to 12 minute warm-up and a 5 minute cool-down.
- New runners replace Foundation tempo with easy running and strides, then join
  the ladder at Tempo 3x6 in Build.

### Compromised

- **Early stations (Foundation and lighter weeks):** SkiErg, row, light carry
  or light wall ball.
- **Build onward:** add sleds and lunges. No heavy sleds or lunges in Taper.
- **No equipment:** use 15 air squats or 10 burpees as the station.
- Rotate stations each week. Keep rounds and run distance on the ladder so
  weeks stay comparable.

### Lighter weeks

- Every fourth program week is lighter, except Peak, Taper and Race week.
- A lighter week does not advance a track. The following week resumes from the
  last full rung.
- If a scheduled lighter week falls directly before Taper, skip it.
- **Decided:** Quality and Compromised take one repetition or round off the
  current rung in a lighter week. Long takes 80%.

### Longer, shorter and no-race plans

- **Longer plans:** repeat the last rung of the phase once, then add one
  repetition per week, up to 30 minutes of threshold work, 6x1K or 6
  compromised rounds.
- **Shorter plans:** start in the current phase, but reduce the first rung so
  its hard running is no more than 25% above the athlete's last completed
  quality run. With no history, start at 60% of the rung.
- **No race:** follow the block's phases and end with the half simulation.
  There is no Taper or Race week.

## Weekly list labels

In each phase, the first two tracks are **Key** and the rest are
**Supporting**. This order also sets `rank`, so a compressed week drops
Supporting runs first.

| Phase | Protect in this order |
| --- | --- |
| Foundation | Long, Quality, Easy or light Compromised |
| Build | Quality, Long, Compromised, Easy |
| Specific and Peak | Compromised, Quality, Long, Easy |
| Taper | Quality, Compromised, Long |

Each run carries one line of spacing advice, never a day:

- **Quality and Compromised:** "Leave a day between this and your other hard
  run or heavy legs."
- **Long:** "Best on fresh legs. Keep the next day easy."
- **Easy:** "Fits anywhere, including after strength."
- **With doubles:** "Pairs well with upper body or an easy erg. Aim for 6
  hours apart."

Never suggest pairing two hard cardio sessions, or a hard run with heavy legs.

## Progression rules

Each track is evaluated separately when a run is completed, and every decision
returns a reason code. The rows are checked from top to bottom, stopping at the
first match.

| Result | Decision | Reason code |
| --- | --- | --- |
| Pain reported | Pause the track, swap to low-impact work | `RUN_PAUSED_PAIN` |
| "A little" pain (**Decided**) | Repeat the rung, ask again next time | `RUN_REPEAT_PAIN_LITTLE` |
| Done as ski, row or bike | Repeat the rung, no miss recorded | `RUN_REPEAT_SUBSTITUTED` |
| Lighter week | Keep the rung | `RUN_HOLD_LIGHTER_WEEK` |
| Express or Micro version done | Repeat, no miss recorded | `RUN_REPEAT_REDUCED` |
| Second miss in a row | Step back one rung | `RUN_STEP_BACK` |
| Ended early, reps missed, or session RPE above target | Repeat and record a miss | `RUN_REPEAT_MISSED` |
| Completed, but no RPE logged | Repeat once, then advance if completed again | `RUN_REPEAT_NO_EFFORT` |
| Completed at or under target RPE | Advance one rung | `RUN_ADVANCE` |

- **Decided:** "above target" means above the top of the rung's RPE range
  (above 7 on RPE 6 to 7).
- **Skipped runs:** the rung waits. Missing Threshold 4x6 this week means
  Threshold 4x6 next week.
- **Time off:** after 14 days with no completed run, step back one rung in
  every track. After 28 days, step back two and return to the ramp's starting
  run count.
- **One change at a time:** a rung may raise duration, repetitions, distance or
  intensity type, not two at once. Phase changes are the only exception.
- **Phase changes:** an athlete who enters a phase behind schedule uses the 25%
  rule from shorter plans rather than jumping to the phase's first rung.
- **Peak, Taper and Race week** follow the calendar, scaled to the athlete's
  last completed work. They never step up to catch up.

## Pain and substitutions

- The finish screen asks after any run: "Any pain during or after this run?"
  with No, A little and Yes.
- **A little:** repeat the rung and ask again next time. **Decided:** five in a
  row counts as Yes (`LITTLE_PAIN_PAUSE_AFTER` in the coaching config; the
  original spec said two).
- **Yes:** pause all hard running and replace it with low-impact work at easy
  effort. Suggest seeing a professional if it continues or affects walking.
  Pivot does not diagnose.
- Resume one rung lower after the athlete confirms they are pain-free. Start
  with an easy run.
- The existing severe-symptom stop in `guardrails.ts` runs first and is
  unchanged.
- With low impact required, or nowhere to run, replace the run with the same
  minutes and RPE on an erg. Credit the week, but hold the run rung.
- Outside those cases, an erg, sled, carry or station session can never fill a
  run slot.

## Pace targets

Paces unlock in three stages and follow results. This replaces section 3 of
`docs/goals-and-pace-targets.md`.

1. **Effort only.** Show RPE and a cue. Easy: "You can hold a conversation."
   Threshold: "You could speak in short sentences." 1K repeats: "Hard but
   repeatable. The last rep matches the first."
2. **Pace range.** Unlock after 3 comparable sessions in 28 days. Show the
   median plus or minus 5 seconds per km, rounded to 5 seconds. Show treadmill
   speed in the athlete's unit.
3. **Earned updates.** Move the range when the median of the latest 3
   comparable sessions changes by at least 1% at the same or lower RPE. Change
   it at most once a week.

**Decided: what counts as comparable.** `comparable.ts` cannot be used as it
is: it accepts only reps near 400 m, 800 m, 1K, 2K or 5K, so most threshold
reps never count (a 6-minute rep at 5:00 per km is 1,200 m); a 5-minute
threshold rep can land with the 1K repeats; and it returns one series, not one
per type. Sessions are comparable when all of these match:

- Same type, taken from the rung: tempo, threshold or 1K repeats. Rep count
  and rung don't matter, so 4x1K and 5x1K count together.
- Both fresh or both compromised. Compromised runs must also match on distance,
  and only 1K runs unlock a pace.
- Same surface. A session whose surface wasn't logged doesn't count.
- RPE logged, within 1 point of the group's median.
- At least 2 full reps done. Each session counts once, using its median rep
  pace.

Lighter weeks count as pace evidence, even though they don't advance the rung.

**Benchmark shortcut.** A 5K benchmark unlocks a provisional range right away,
labelled "Estimated from your 5K". Three comparable sessions replace it.

| Session | Provisional range, from 5K pace |
| --- | --- |
| 1K repeats | 5 to 15 seconds per km slower |
| Threshold | 15 to 25 seconds per km slower |

**Limits**

- Easy and Long runs show recent pace as information only, never as a target.
- Compromised runs show effort only until the athlete has 3 comparable
  compromised sessions.
- Fresh and compromised runs never share a comparison set. Neither do treadmill
  and outdoor runs.
- If pace and RPE disagree, RPE wins. Tell the athlete to slow down.

**Goal check.** Show the goal beside current fitness, for example: "Your
fitness points to about 5:25 race legs. Your goal is 5:00." Estimate race legs
from compromised 1K runs when 3 exist. Otherwise add 15 seconds per km to the
1K repeat median and label it an estimate. The goal never changes a target.
**Decided:** the Progress card's projected finish stays a separate feature,
and uses the same race-leg estimate so the two never disagree.

## Rollout

**Decided:** steps 4 to 6 sit behind one switch, `RUN_TRACKS_ENABLED` (an Edge
Function secret), and turn on together. It is the least disruptive option: no
migration, no client release, and the cutover per program falls out of how
weeks are already planned. A week's queue is written once, the first time the
week is opened, so a program's current week keeps its sessions and the next
week it opens is planned with tracks. Starting rungs come from the last 30 days
of completed runs.

## Settings that need coaching sign-off

These are starting values based on coaching judgement, kept in
`supabase/functions/_shared/running-config.ts` so they can change without
touching planner logic.

- Long-run ceilings of 45, 70 and 85 minutes
- 20% reduction in lighter weeks, every fourth week
- 25% limit on hard running at a phase change
- Provisional paces from a 5K benchmark
- 15 seconds per km allowance between fresh and race-leg pace
- Optional fourth run of 25 to 40 easy minutes, offered after two clean weeks
  at 3 runs
- Five "A little" pain reports in a row before a track pauses

## Evidence

- **Long-run cap:** in a study of 5,205 runners, injury rates rose when one run
  went more than 10% past the longest run of the previous 30 days
  ([BJSM, 2025](https://pmc.ncbi.nlm.nih.gov/articles/PMC12421110)). The study
  measured distance. Pivot uses distance when it is logged and minutes when it
  is not.
- **Running emphasis:** in a study of 11 recreational HYROX athletes, higher
  endurance training volume tracked with faster finishes
  ([Frontiers in Physiology, 2025](https://www.frontiersin.org/journals/physiology/articles/10.3389/fphys.2025.1519240/full)).
  The sample is small and the result is a correlation.
- **Runs per week:** 2 to 4 reflects common coaching guidance. No study was
  found that compares run counts for hybrid racing.
