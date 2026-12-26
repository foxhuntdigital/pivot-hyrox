/**
 * D12 Active workout — the execution state machine (PRD §8.4).
 *
 * Design constraints from §6.4 and §18: large one-handed controls, minimum
 * 16sp body text, the screen stays awake, and every haptic is duplicated
 * visually so nothing is conveyed by feel alone.
 */
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Pressable, Modal, ScrollView, Keyboard, Animated, Easing } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { useKeepAwake } from 'expo-keep-awake';
import * as Haptics from 'expo-haptics';

import { VARIANT_LABEL } from '@pivot/engine';
import { color, numeralTrim, type as t, space } from '@/theme/tokens';
import { ActionButton, Label } from '@/components/primitives';
import { SetEntryRow } from '@/components/SetEntry';
import { RunEntryRow } from '@/components/RunEntry';
import { surfaceAt } from '@/state/actuals';
import { speedLabel, type RunSurface } from '@/lib/speed';
import { useApp } from '@/state/store';
import type { ExerciseGuidance } from '@/data/todayRepo';
import { mmss, runMiles } from '@/lib/format';
import { buildSplits } from '@/state/splits';
import { track, elapsedMinutes } from '@/lib/analytics';

/**
 * "135 lb x 6 @ 7 - 8 days ago", with every part optional.
 *
 * A set logged without a weight is still a rep count worth showing, and one
 * logged without an RPE is still a load. Nothing is invented to fill a gap.
 */
function lastLine(last: NonNullable<ExerciseGuidance['last']>): string {
  const parts: string[] = [];
  if (last.load != null) parts.push(`${last.load}${last.load_unit ? ` ${last.load_unit}` : ''}`);
  if (last.reps != null) parts.push(`${parts.length ? '\u00d7 ' : ''}${last.reps}`);
  if (last.rpe != null) parts.push(`@ ${last.rpe}`);
  const when = last.days_ago === 0 ? 'today'
    : last.days_ago === 1 ? 'yesterday'
    : `${last.days_ago} days ago`;
  return `${parts.join(' ')}  \u00b7  ${when}`;
}

/** The suggestion, or nothing at all when the engine is holding. */
function suggestionLine(s: ExerciseGuidance['suggestion']): string | null {
  if (s.dimension === 'load' && s.load != null) {
    return `${s.load}${s.load_unit ? ` ${s.load_unit}` : ''} suggested`;
  }
  if (s.dimension === 'reps' && s.reps != null) return `${s.reps} reps suggested`;
  // A hold, a density track, or no rule: the reason line below says why, and a
  // repeated number here would read as a change when nothing changed.
  return null;
}

/**
 * Seconds between tapping Start and the clock running.
 *
 * Enough to put the phone down and get onto the first station; not so long
 * that it reads as the app being slow to start.
 */
const COUNT_IN_SECONDS = 5;
/** How long "Go" holds before the player underneath takes over. */
const GO_HOLD_MS = 700;

/**
 * The count-in that sits over the player between Start and the first split.
 *
 * Driven by wall-clock time rather than by counting interval callbacks, so a
 * late or dropped callback shortens nothing and lengthens nothing. Every number
 * gets a haptic and Go gets a heavier one — and, per §18, the number on screen
 * is always the same thing the haptic is saying.
 *
 * Tapping anywhere starts at once, for the athlete who is already in position.
 */
function CountIn({ firstUp, onDone }: { firstUp: string; onDone: () => void }) {
  const startedAt = useRef(Date.now());
  const [remaining, setRemaining] = useState(COUNT_IN_SECONDS);
  const finished = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const finish = () => {
    if (finished.current) return;
    finished.current = true;
    onDoneRef.current();
  };

  useEffect(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const id = setInterval(() => {
      const elapsedMs = Date.now() - startedAt.current;
      if (elapsedMs >= COUNT_IN_SECONDS * 1000 + GO_HOLD_MS) {
        clearInterval(id);
        finish();
        return;
      }
      const next = Math.max(0, COUNT_IN_SECONDS - Math.floor(elapsedMs / 1000));
      setRemaining(prev => {
        if (prev !== next) {
          if (next === 0) Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          else Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }
        return next;
      });
    }, 100);
    return () => clearInterval(id);
    // Runs once: the count-in is started by mounting and ended by unmounting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isGo = remaining === 0;

  return (
    <Pressable
      onPress={finish}
      accessibilityRole="button"
      accessibilityLabel={isGo ? 'Go' : `Starting in ${remaining}. Tap to start now.`}
      accessibilityLiveRegion="assertive"
      style={{
        position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
        backgroundColor: isGo ? color.red : color.ink,
        alignItems: 'center', justifyContent: 'center',
        paddingHorizontal: space.gutter,
      }}
    >
      <Text style={[t.eyebrow, { color: isGo ? color.onDark : color.salmon }]}>
        {isGo ? 'Clock running' : 'Get ready'}
      </Text>
      <Text
        style={[t.stepQty, {
          fontSize: 168, lineHeight: 180, letterSpacing: -6,
          color: color.onDark, marginVertical: 8,
        }]}
      >
        {isGo ? 'Go' : remaining}
      </Text>
      <Text
        numberOfLines={2}
        style={[t.h2, { fontSize: 22, textAlign: 'center', color: color.onDarkSoft }]}
      >
        {firstUp}
      </Text>
      {!isGo ? (
        <Text style={[t.meta, { fontSize: 14, color: color.muted3, marginTop: 40 }]}>
          Tap anywhere to start now
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * Ends a timed step when its time is up — a rest, or a timed effort — with a
 * tick on each of the last three seconds so the athlete can be looking at the
 * floor, or at a treadmill console, and still know.
 *
 * A component rather than a hook in the screen because the screen returns
 * early before its steps exist, and an effect after that return would change
 * the hook order. Keyed by step index, so each step fires at most once.
 */
function TimerCue({ remaining, running, onUp }: {
  remaining: number; running: boolean; onUp: () => void;
}) {
  const fired = useRef(false);
  const onUpRef = useRef(onUp);
  onUpRef.current = onUp;
  useEffect(() => {
    if (!running || fired.current) return;
    if (remaining <= 0) {
      fired.current = true;
      onUpRef.current();
    } else if (remaining <= 3) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
  }, [remaining, running]);
  return null;
}

/**
 * The player, stopped.
 *
 * A pause used to be a small tag at the top of a screen that otherwise looked
 * exactly like one that was running — easy to miss from arm's length, and
 * easy to leave on, so an athlete could run a whole repeat against a clock
 * that was not counting it. This takes the screen over: the player dims back
 * behind it, the frozen clocks are the only numbers left, and Resume is the
 * largest thing on it, under the thumb.
 *
 * Tapping the dimmed area does nothing on purpose. A phone in a pocket or
 * against a bottle gets brushed, and an accidental resume restarts the clock
 * on someone who is still tying a shoe.
 */
function PausedOverlay({
  elapsed, split, where, bottomInset, onResume, onEnd,
}: {
  elapsed: number; split: number; where: string; bottomInset: number;
  onResume: () => void; onEnd: () => void;
}) {
  const fade = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.timing(fade, {
      toValue: 1, duration: 220, easing: Easing.out(Easing.quad), useNativeDriver: true,
    }).start();
    // Slow enough to read as breathing, not as an alert.
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 0.35, duration: 900, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 1, duration: 900, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [fade, pulse]);

  const bar = { width: 22, height: 76, backgroundColor: color.red };

  return (
    <Animated.View
      accessibilityViewIsModal
      style={{
        position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
        opacity: fade,
        // Heavy enough that the player behind reads as "behind", not as live.
        backgroundColor: 'rgba(16,15,14,0.92)',
      }}
    >
      {/* Swallows taps so nothing underneath can be pressed through it. */}
      <Pressable accessible={false} style={{ flex: 1 }} onPress={() => {}}>
        <View style={{
          flex: 1, alignItems: 'center', justifyContent: 'center',
          paddingHorizontal: space.gutter,
        }}>
          <Animated.View style={{ flexDirection: 'row', gap: 18, opacity: pulse }}>
            <View style={bar} />
            <View style={bar} />
          </Animated.View>

          <Text
            accessibilityRole="header"
            style={[t.stepQty, {
              fontSize: 64, lineHeight: 72, color: color.onDark, marginTop: 28,
            }]}
          >
            Paused
          </Text>
          <Text style={[t.meta, { fontSize: 14, color: color.muted3, marginTop: 4 }]}>
            The clock is stopped
          </Text>

          <View style={{
            flexDirection: 'row', marginTop: 36, alignSelf: 'stretch',
            borderTopWidth: 1, borderBottomWidth: 1, borderColor: color.ruleDark,
          }}>
            <View style={{
              flex: 1, alignItems: 'center', paddingVertical: 16,
              borderRightWidth: 1, borderRightColor: color.ruleDark,
            }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Split</Label>
              <Text style={[t.h2, { fontSize: 28, color: color.onDark, marginTop: 4 }]}>
                {mmss(split)}
              </Text>
            </View>
            <View style={{ flex: 1, alignItems: 'center', paddingVertical: 16 }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Elapsed</Label>
              <Text style={[t.h2, { fontSize: 28, color: color.onDark, marginTop: 4 }]}>
                {mmss(elapsed)}
              </Text>
            </View>
          </View>

          <Text
            numberOfLines={2}
            style={[t.bodySm, { fontSize: 15, textAlign: 'center', color: color.onDarkSoft, marginTop: 16 }]}
          >
            {where}
          </Text>
        </View>

        <View style={{ paddingHorizontal: space.gutter, paddingBottom: Math.max(bottomInset, 24) }}>
          <ActionButton size="lg" label="Resume" onPress={onResume} />
          <ActionButton
            variant="outlineDark" arrow={null} label="End workout"
            onPress={onEnd}
            style={{ marginTop: 10, paddingVertical: 19 }}
          />
        </View>
      </Pressable>
    </Animated.View>
  );
}

export default function ActiveScreen() {
  // A workout screen that sleeps mid-interval is useless.
  useKeepAwake();

  const router = useRouter();
  const insets = useSafeAreaInsets();
  const {
    state, dispatch, session, steps, guidance, discardSession, localDate, commitProfile,
  } = useApp();
  const [endPrompt, setEndPrompt] = useState(false);
  const [showList, setShowList] = useState(false);

  if (session.kind !== 'session' || !steps.length) {
    router.replace('/today');
    return null;
  }

  const index = Math.min(state.step_index, steps.length - 1);
  const step = steps[index];
  const isPaused = state.status === 'paused';
  const isLast = index >= steps.length - 1;

  /**
   * Every Next is a lap. The laps already banked, and the one still running.
   *
   * The current step is deliberately not in `splits` — it has no final time yet
   * — so it is shown on its own clock beside the session's. That is the pair a
   * stopwatch shows and the pair an athlete mid-station actually wants: how
   * long this station has taken, and how long they have been going.
   */
  const splits = buildSplits(steps, state.step_seconds, index);
  const splitSeconds = state.step_seconds[index] ?? 0;
  const lastSplit = splits.length ? splits[splits.length - 1] : null;

  /** Cross-session history for this movement, when the server had any. */
  const guide = step.exercise_id ? guidance[step.exercise_id] : undefined;

  /**
   * The weight from the previous set of this same movement, THIS session.
   *
   * Distinct from the cross-session prior shown above it, and both are there
   * because they answer different questions: this prefills the field from the
   * set just done, and `guidance` says what was lifted on a different day and
   * what the engine makes of it. This used to be the only prior the screen
   * could honestly offer, because the server did not serve the other one. It
   * does now (`_shared/guidance.ts`).
   */
  const carryWeight = (() => {
    if (step.set_number == null) return null;
    for (let i = index - 1; i >= 0; i--) {
      const prev = steps[i];
      if (prev.exercise_id !== step.exercise_id) continue;
      const w = state.entries[i]?.weight;
      if (typeof w === 'number') return w;
    }
    return null;
  })();

  const entry = state.entries[index] ?? {};

  /**
   * A timed step counts DOWN and ends itself: a rest, and a timed effort — a
   * 6:00 tempo, a 2:00 incline rep, a 30 s plank side. Either used to show its
   * length as a fixed number above a clock counting up, and wait for a tap, so
   * the effort was over whenever the athlete happened to look at the phone,
   * which mid-interval is exactly when they are not. Moving time, so a pause
   * holds it too.
   *
   * The last step is the exception: it counts down and holds at 0:00 rather
   * than finishing itself. Finishing opens the summary and asks how it felt,
   * which is the athlete's to start — not something to land on mid-cooldown.
   */
  const timedSeconds = step.duration_seconds && step.duration_seconds > 0 ? step.duration_seconds : null;
  const remaining = timedSeconds != null ? Math.max(0, timedSeconds - splitSeconds) : null;
  const upNext = !isLast ? steps[index + 1] : null;
  /** "0.62 mi" under a run's metres, for a treadmill or watch counting miles. */
  const miles = step.runs && step.prescription_type === 'distance' && !step.rest
    ? runMiles(step.quantity, step.quantity_unit)
    : null;

  const togglePause = () => {
    // Heavier going in than the old selection tick: stopping the clock is a
    // state change the athlete should feel, not a toggle they brushed.
    if (isPaused) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    else Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    dispatch({ type: 'toggle_pause' });
  };

  /**
   * Runs only, and only work that is timed or measured: a run prescribed by
   * distance or by time. Rest belongs to no movement.
   */
  const isRun = !!step.runs && !step.rest
    && (step.prescription_type === 'distance' || step.prescription_type === 'duration');
  const speedUnit = state.profile.speed_unit;
  /** Treadmill until the athlete has ever said otherwise. */
  const surface: RunSurface = surfaceAt(
    steps, state.entries, index, state.profile.run_surface) ?? 'treadmill';

  /** The speed of the last run this session that had one. */
  const carrySpeed = (() => {
    if (!isRun) return null;
    for (let i = index - 1; i >= 0; i--) {
      if (!steps[i].runs) continue;
      const v = state.entries[i]?.speed;
      if (typeof v === 'number') return v;
    }
    return null;
  })();

  const chooseSurface = (next: RunSurface) => {
    dispatch({ type: 'set_entry', step: index, entry: { surface: next } });
    // Remembered as the default, so the next session opens on it.
    if (state.profile.run_surface !== next) {
      dispatch({ type: 'hydrate_profile', profile: { ...state.profile, run_surface: next } });
      commitProfile({ run_surface: next });
    }
  };

  /** The belt speed of the lap just banked, for the line under the clocks. */
  const lastSpeed = (() => {
    if (!lastSplit || lastSplit.rest) return null;
    const e = state.entries[lastSplit.index];
    if (typeof e?.speed !== 'number') return null;
    if (surfaceAt(steps, state.entries, lastSplit.index, state.profile.run_surface) === 'outdoor') {
      return null;
    }
    return speedLabel(e.speed, e.speed_unit ?? speedUnit);
  })();

  const complete = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    // Per step rather than per tap (PRD §16): a HYROX session is single digits
    // to low tens of these, and the index pair is what makes drop-off within a
    // session readable without a second event.
    track({
      name: 'workout_step_completed',
      block_type: step.kind,
      exercise_id: step.exercise_id || null,
      step_index: index,
      total_steps: steps.length,
    });
    if (isLast) {
      dispatch({ type: 'next_step', total: steps.length, local_date: localDate });
      router.replace('/done');
    } else {
      dispatch({ type: 'next_step', total: steps.length, local_date: localDate });
    }
  };

  const saveAndExit = () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    dispatch({ type: 'end_and_save', local_date: localDate });
    setEndPrompt(false);
    router.replace('/done');
  };

  const discard = () => {
    track({
      name: 'workout_abandoned',
      elapsed_minutes: elapsedMinutes(state.elapsed_seconds),
      block_index: index,
    });
    discardSession();
    setEndPrompt(false);
    router.replace('/today');
  };

  const percent = Math.round((100 * (index + 1)) / steps.length);

  return (
    <View style={{ flex: 1, backgroundColor: color.ink, paddingTop: insets.top }}>
      <StatusBar style="light" />

      {/* Tapping anywhere that is not a control puts the keypad away.

          The weight and reps fields open a numeric pad, and a numeric pad has
          no return key — so before this there was no way to dismiss it at all.
          The athlete could finish the set with the button still showing above
          it, but the pad stayed for the rest of the session.

          A parent Pressable does not steal from its children: a tap on Done,
          on an RPE chip or in a field is handled there and never reaches this.
          `accessible={false}` keeps it from becoming one enormous button in
          VoiceOver. */}
      <Pressable
        onPress={Keyboard.dismiss}
        accessible={false}
        style={{ flex: 1 }}
      >
        {/* Read at arm's length, mid-effort, on a phone propped against a water
            bottle — so this row is sized for glancing rather than for reading.
            The session name yields first: which round you are on survives
            truncation, the name is the part you already know. */}
        <View style={{
          flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline',
          gap: 12, paddingHorizontal: space.gutter, paddingVertical: 12,
        }}>
          <Text
            numberOfLines={1}
            style={[t.labelSm, {
              flexShrink: 1, fontSize: 13, letterSpacing: 1.2, color: color.muted3,
            }]}
          >
            {session.template.name} · {VARIANT_LABEL[session.variant.variant_code]}
          </Text>
          <Text
            numberOfLines={1}
            style={[t.labelSm, { fontSize: 13, letterSpacing: 1.2, color: color.onDarkSoft }]}
          >
            {step.phase}
          </Text>
        </View>

        {/* Segment bars: done, current, upcoming.
          
            Also the way into the whole session. The bars already say how far
            through the athlete is but not what is coming, and mid-workout is
            exactly when "how many rounds left, and what is after this" is worth
            knowing — the player otherwise reveals the session one step at a time
            with no way to look ahead. Tapping them is the affordance because they
            are already the progress object and already a large target. */}
        <Pressable
          onPress={() => setShowList(true)}
          accessibilityRole="button"
          accessibilityLabel={`Step ${index + 1} of ${steps.length}. See the whole session.`}
          style={({ pressed }) => ({
            paddingHorizontal: space.gutter, paddingTop: 2, paddingBottom: 14,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <View style={{ flexDirection: 'row', gap: 2 }}>
            {steps.map((_, i) => (
              <View key={i} style={{
                // Taller alongside the larger type — a 4pt bar under 14pt text
                // reads as a hairline rather than as the progress it is.
                flex: 1, height: 6,
                backgroundColor: i < index ? color.red : i === index ? color.onDark : color.ruleDark,
              }} />
            ))}
          </View>
          <View style={{
            flexDirection: 'row', alignItems: 'baseline',
            justifyContent: 'space-between', paddingTop: 9,
          }}>
            <Text style={[t.meta, { fontSize: 14, color: color.muted3 }]}>
              Step {index + 1} of {steps.length}
            </Text>
            {/* The only way into the session list, so it is sized as the control
                it is rather than as a caption next to it. */}
            <Text style={[t.meta, {
              fontFamily: t.rowTitle.fontFamily, fontSize: 15, color: color.salmon,
            }]}>
              See all ›
            </Text>
          </View>
        </Pressable>

        <View style={{ flex: 1, justifyContent: 'center', paddingHorizontal: space.gutter }}>
          <Text style={[t.eyebrow, { color: color.salmon }]}>{step.kind}</Text>
          <Text
            accessibilityLabel={remaining != null
              ? `${step.rest ? 'Rest, ' : ''}${mmss(remaining)} left` : undefined}
            style={[t.stepQty, numeralTrim.stepQty, {
              color: remaining != null && remaining <= 3 ? color.salmon : color.onDark,
              marginTop: 1,
            }]}
          >
            {remaining != null ? mmss(remaining) : step.qty}
          </Text>
          {/* What was asked, once the headline is the time left: "of 6:00". */}
          {remaining != null && !step.rest ? (
            <Text style={[t.h2, { fontSize: 20, color: color.muted3, marginTop: 2 }]}>
              of {mmss(timedSeconds!)}
            </Text>
          ) : null}
          {/* Second to the metres, not instead of them: the session is written,
              and raced, in metric. */}
          {miles ? (
            <Text style={[t.h2, { fontSize: 20, color: color.muted3, marginTop: 2 }]}>
              {miles}
            </Text>
          ) : null}
          <Text style={[t.h2, { fontSize: 26, color: color.onDarkSoft }]}>{step.label}</Text>

          {/* The transition: what the rest is resting FOR. Without it the
              athlete spends the end of every rest opening the session list to
              find out whether they are running or skiing next. */}
          {step.rest && upNext ? (
            <View style={{
              marginTop: 14, paddingTop: 12,
              borderTopWidth: 1, borderTopColor: color.ruleDark,
            }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Up next</Label>
              <Text style={[t.h2, { fontSize: 22, color: color.onDark, marginTop: 2 }]}>
                {upNext.qty} · {upNext.label}
              </Text>
              <Text style={[t.meta, { fontSize: 13, color: color.muted3, marginTop: 2 }]}>
                {upNext.phase}
              </Text>
            </View>
          ) : null}

          {/* Only on a working set, and never on rest. Placed directly under the
              movement because during a set it is the thing the athlete came here
              to do; the clocks below matter more between sets than during one. */}
          {/* What they lifted last time, and what the engine makes of it. Absent
              when the server has nothing comparable — an answer, and better than
              a number borrowed from a different day. */}
          {step.set_number != null && !step.rest && guide ? (
            <View style={{
              marginTop: 14, paddingTop: 12,
              borderTopWidth: 1, borderTopColor: color.ruleDark,
            }}>
              {guide.last ? (
                <Text style={[t.bodySm, { color: color.onDarkSoft }]}>
                  <Text style={{ color: color.muted3 }}>Last  </Text>
                  {lastLine(guide.last)}
                </Text>
              ) : null}
              {suggestionLine(guide.suggestion) ? (
                <Text style={[t.bodySm, { color: color.onDark, marginTop: 2 }]}>
                  <Text style={{ color: color.muted3 }}>Today  </Text>
                  {suggestionLine(guide.suggestion)}
                </Text>
              ) : null}
              <Text style={[t.meta, { color: color.muted3, marginTop: 4 }]}>
                {guide.suggestion.reason}
              </Text>
            </View>
          ) : null}

          {step.set_number != null && !step.rest ? (
            <SetEntryRow
              entry={entry}
              prescribedReps={step.prescribed_reps_min ?? null}
              targetRpe={step.target_rpe ?? null}
              carryWeight={carryWeight}
              unit="lb"
              logsLoad={step.logs_load !== false}
              onChange={patch => dispatch({ type: 'set_entry', step: index, entry: patch })}
            />
          ) : null}

          {isRun ? (
            <RunEntryRow
              // Each run is its own field: a fresh one per step, so nothing
              // half-typed on one rep is still showing on the next.
              key={index}
              entry={entry}
              surface={surface}
              unit={speedUnit}
              carrySpeed={carrySpeed}
              targetPace={step.target_pace_seconds_per_km ?? null}
              onChange={patch => dispatch({ type: 'set_entry', step: index, entry: patch })}
              onSurface={chooseSurface}
            />
          ) : null}

          <View style={{ height: 2, backgroundColor: color.ruleDark2, marginTop: 22 }} />
          <View style={{ flexDirection: 'row' }}>
            <View style={{
              flex: 1, paddingVertical: 14,
              borderRightWidth: 1, borderRightColor: color.ruleDark,
            }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>
                {step.targetKey}
              </Label>
              <Text style={[t.h2, { color: color.onDark, marginTop: 2 }]}>{step.target}</Text>
            </View>
            <View style={{ flex: 1, paddingVertical: 14, paddingLeft: 16 }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>
                Heart rate
              </Label>
              {/* No HR source connected yet; showing a number would be inventing
                  data. PRD §8.3 requires a neutral state over false precision. */}
              <Text style={[t.h2, { color: color.muted3, marginTop: 2, fontSize: 20 }]}>
                —<Text style={[t.meta, { color: color.muted3 }]}>  not connected</Text>
              </Text>
            </View>
          </View>
          <View style={{ height: 1, backgroundColor: color.ruleDark }} />

          {/* Split beside elapsed, the split first: it is the number that
              changes what the athlete does next, and the one they are pacing
              against. Both are moving time — a pause stops them together. */}
          <View style={{ flexDirection: 'row', paddingTop: 14 }}>
            <View style={{
              flex: 1, borderRightWidth: 1, borderRightColor: color.ruleDark, paddingRight: 12,
            }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>
                {step.rest ? 'Rest split' : 'Split'}
              </Label>
              <Text
                accessibilityLabel={`This section: ${mmss(splitSeconds)}`}
                style={[t.h2, { fontSize: 22, color: color.onDark, marginTop: 2 }]}
              >
                {mmss(splitSeconds)}
              </Text>
            </View>
            <View style={{ flex: 1, paddingLeft: 16 }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Elapsed</Label>
              <Text style={[t.h2, { fontSize: 22, color: color.muted3, marginTop: 2 }]}>
                {mmss(state.elapsed_seconds)}
              </Text>
            </View>
          </View>

          {/* The lap just banked. One line, because the whole list is a tap away
              and mid-workout is not the moment to read a table. */}
          {lastSplit ? (
            <View style={{
              flexDirection: 'row', justifyContent: 'space-between',
              alignItems: 'baseline', paddingTop: 10,
            }}>
              {/* Sized under the live pair above rather than level with it: the
                  running split is what the athlete paces against, and the lap
                  just banked is the reference beside it. At 11pt it sat below
                  the rest of the panel and read as a footnote to it. */}
              <Text style={[t.meta, { fontSize: 13, color: color.muted3 }]} numberOfLines={1}>
                Last · {lastSplit.rest ? 'rest' : lastSplit.label}
              </Text>
              <Text style={[t.meta, {
                fontFamily: t.rowTitle.fontFamily, fontSize: 16, color: color.salmon,
              }]}>
                {mmss(lastSplit.seconds)}
                {lastSpeed ? (
                  <Text style={{ color: color.muted3, fontFamily: t.meta.fontFamily, fontSize: 13 }}>
                    {`  ·  ${lastSpeed}`}
                  </Text>
                ) : null}
              </Text>
            </View>
          ) : null}

          <Text style={[t.bodySm, { fontSize: 12.5, color: color.muted3, marginTop: 18 }]}>
            {step.note}
          </Text>
        </View>

        <View style={{ paddingHorizontal: space.gutter, paddingBottom: Math.max(insets.bottom, 24) }}>
          <ActionButton
            size="lg"
            label={isLast ? 'Finish' : step.rest ? 'Skip rest' : 'Next'}
            onPress={complete}
          />
          {remaining != null ? (
            <TimerCue
              key={index}
              remaining={remaining}
              running={state.status === 'active_block' && !state.counting_in}
              onUp={isLast
                ? () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
                : () => {
                    // A speed half-typed on the run that just ended is already
                    // saved (it dispatches per keystroke); the pad is not
                    // wanted on the next step.
                    Keyboard.dismiss();
                    complete();
                  }}
            />
          ) : null}
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
            <ActionButton
              variant="outlineDark" arrow={null} label="Pause"
              onPress={togglePause}
              style={{ flex: 1, paddingVertical: 19 }}
            />
            <ActionButton
              variant="outlineDark" arrow={null} label="End early"
              onPress={() => setEndPrompt(true)}
              style={{ flex: 1, paddingVertical: 19 }}
            />
          </View>
        </View>
      </Pressable>

      {isPaused ? (
        <PausedOverlay
          elapsed={state.elapsed_seconds}
          split={splitSeconds}
          where={`${step.phase} · ${step.qty} ${step.label}`}
          bottomInset={insets.bottom}
          onResume={togglePause}
          onEnd={() => setEndPrompt(true)}
        />
      ) : null}

      {/* Over the player rather than instead of it, so Go reveals a screen
          that is already laid out. The clock underneath is held at 0:00 by the
          store until this ends (`counting_in`). */}
      {state.counting_in ? (
        <CountIn
          firstUp={`First up · ${steps[0].qty} ${steps[0].label}`}
          onDone={() => dispatch({ type: 'count_in_done' })}
        />
      ) : null}

      {/* The whole session, with the athlete's place in it.
          
          Read-only: tapping a row does not jump to it. Skipping ahead would
          write a log claiming work that was never performed, and the steps in
          between would be recorded as done rather than as missed. This answers
          "what is left" without becoming a way to change it. */}
      <Modal
        visible={showList}
        transparent
        animationType="slide"
        onRequestClose={() => setShowList(false)}
      >
        <Pressable
          onPress={() => setShowList(false)}
          accessibilityLabel="Dismiss"
          style={{ flex: 1, backgroundColor: 'rgba(16,15,14,0.7)' }}
        />
        <View style={{
          maxHeight: '82%', backgroundColor: color.ink,
          borderTopWidth: 2, borderTopColor: color.red,
        }}>
          <View style={{
            flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
            paddingHorizontal: space.gutter, paddingTop: 16, paddingBottom: 12,
          }}>
            <View style={{ flex: 1 }}>
              <Text style={[t.h4, { color: color.onDark }]}>{session.template.name}</Text>
              <Text style={[t.meta, { color: color.muted3, marginTop: 2 }]}>
                {steps.length} steps · {session.estimated_minutes} min planned
                {splits.length ? ' · split / elapsed' : ''}
              </Text>
            </View>
            <Pressable
              onPress={() => setShowList(false)}
              accessibilityRole="button"
              accessibilityLabel="Close"
              hitSlop={12}
              style={{
                width: 32, height: 32, borderWidth: 1, borderColor: color.ruleDark2,
                alignItems: 'center', justifyContent: 'center',
              }}
            >
              <Text style={{ fontSize: 14, fontFamily: t.rowTitle.fontFamily, color: color.onDark }}>
                ✕
              </Text>
            </Pressable>
          </View>
          <View style={{ height: 1, backgroundColor: color.ruleDark }} />

          <ScrollView contentContainerStyle={{
            paddingHorizontal: space.gutter,
            paddingBottom: Math.max(insets.bottom, 24),
          }}>
            {steps.map((s, i) => {
              const isDone = i < index;
              const isCurrent = i === index;
              return (
                <View
                  key={`${s.exercise_id}-${i}`}
                  accessibilityLabel={`${isDone ? 'Done' : isCurrent ? 'Current' : 'Upcoming'}: `
                    + `${s.qty} ${s.label}`}
                  style={{
                    flexDirection: 'row', alignItems: 'center', gap: 12,
                    paddingVertical: 12,
                    borderBottomWidth: 1, borderBottomColor: color.ruleDark,
                  }}
                >
                  {/* Where the athlete is, marked by a bar rather than by
                      colour alone (PRD §18). */}
                  <View style={{
                    width: 3, alignSelf: 'stretch',
                    backgroundColor: isCurrent ? color.red : 'transparent',
                  }} />
                  <Text style={[t.meta, {
                    width: 20, color: isDone ? color.red : color.muted3,
                  }]}>
                    {isDone ? '✓' : i + 1}
                  </Text>
                  <Text style={[t.rowTitle, {
                    width: 62, fontSize: 13,
                    color: isCurrent ? color.onDark : isDone ? color.muted3 : color.onDarkSoft,
                  }]}>
                    {s.qty}
                  </Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{
                      fontFamily: t.greeting.fontFamily, fontSize: 13,
                      color: isCurrent ? color.onDark : isDone ? color.muted3 : color.onDarkSoft,
                    }}>
                      {s.label}
                    </Text>
                    <Text style={[t.meta, { color: color.muted3, marginTop: 1 }]}>
                      {s.rest ? 'Rest' : s.phase.toLowerCase()}
                    </Text>
                  </View>
                  {/* The list doubles as the lap table: a completed step
                      carries the time it took, the current one carries the
                      clock still running on it. */}
                  {isCurrent ? (
                    <View style={{ alignItems: 'flex-end' }}>
                      <Text style={[t.rowTitle, { fontSize: 13, color: color.onDark }]}>
                        {mmss(splitSeconds)}
                      </Text>
                      <Text style={[t.labelXs, { color: color.salmon, letterSpacing: 1.2 }]}>
                        Now
                      </Text>
                    </View>
                  ) : isDone ? (
                    <View style={{ alignItems: 'flex-end' }}>
                      <Text style={[t.rowTitle, { fontSize: 13, color: color.onDarkSoft }]}>
                        {mmss(splits[i]?.seconds ?? 0)}
                      </Text>
                      <Text style={[t.meta, { color: color.muted3 }]}>
                        {mmss(splits[i]?.cumulative_seconds ?? 0)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        </View>
      </Modal>

      {/* Ending early is a first-class outcome, not a failure. */}
      <Modal visible={endPrompt} transparent animationType="slide" onRequestClose={() => setEndPrompt(false)}>
        <Pressable
          onPress={() => setEndPrompt(false)}
          style={{ flex: 1, backgroundColor: 'rgba(16,15,14,0.7)' }}
        />
        <View style={{ backgroundColor: color.paper, borderTopWidth: 2, borderTopColor: color.ink }}>
          <Text style={[t.h4, {
            paddingHorizontal: space.gutter, paddingTop: 18, paddingBottom: 4, color: color.ink,
          }]}>
            End early?
          </Text>
          <Text style={[t.bodySm, {
            paddingHorizontal: space.gutter, paddingBottom: 14, fontSize: 12.5, color: color.muted2,
          }]}>
            You're {percent}% through — {mmss(state.elapsed_seconds)} logged. Saving still
            counts today's stimulus toward the week.
          </Text>
          <View style={{ height: 1, backgroundColor: color.rule }} />
          <View style={{
            paddingHorizontal: space.gutter, paddingTop: 14, gap: 8,
            paddingBottom: Math.max(insets.bottom, 20),
          }}>
            <ActionButton label="Save what I did" onPress={saveAndExit} style={{ paddingVertical: 18 }} />
            <ActionButton
              label="Discard session" variant="outline" arrow={null}
              onPress={discard} style={{ paddingVertical: 18 }}
            />
            <Pressable onPress={() => setEndPrompt(false)} style={{ padding: 16 }}>
              <Text style={[t.button, { textAlign: 'center', color: color.muted, fontSize: 12 }]}>
                Keep going
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}
