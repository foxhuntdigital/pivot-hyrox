/**
 * D15 Completion.
 *
 * The tone here is deliberate: a shortened session is a completed session
 * (PRD §8.1 — Express and Micro are never communicated as failure states), so
 * the summary reports what was done without framing it as a shortfall.
 */
import React from 'react';
import { View, Text, ScrollView, TextInput, Pressable } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { VARIANT_LABEL, supplementalOffer } from '@pivot/engine';
import { color, type as t, space } from '@/theme/tokens';
import { Rule, Label, ActionButton, InkPanel, Chip } from '@/components/primitives';
import { FinishWeek } from '@/components/FinishWeek';
import { lookOf } from '@/components/plan/weekData';
import { useApp } from '@/state/store';
import { TEMPLATES, EXERCISES } from '@/data/content';
import { mmss } from '@/lib/format';
import { buildSplits, splitTotals, fastestAndSlowest } from '@/state/splits';
import { recordsIn } from '@/state/records';
import { LOW_SLEEP_HOURS } from '@/lib/format';
import { SPEED_UNIT_LABEL } from '@/lib/speed';
import { surfaceAt, type SetEntry } from '@/state/actuals';

const PAIN_CHOICES = [
  { value: 'none' as const, label: 'No' },
  { value: 'little' as const, label: 'A little' },
  { value: 'yes' as const, label: 'Yes' },
];
const RPE_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/** The word for an effort, shown under the scale so a number means something. */
function rpeWord(rpe: number): string {
  return rpe <= 3 ? 'Easy' : rpe <= 6 ? 'Moderate' : rpe <= 8 ? 'Hard' : 'Max';
}

/**
 * One correction. Empty means "the clock was right", never zero — a blank
 * field must leave the measured value standing rather than overwrite it with
 * nothing, which is why the value is null rather than 0 when cleared.
 */
function CorrectionField({
  label, value, suffix, placeholder, accessibilityLabel, onChange, decimal,
}: {
  label: string;
  /** Offers a decimal point on the keypad. */
  decimal?: boolean;
  value: number | null | undefined;
  suffix: string;
  placeholder?: string;
  accessibilityLabel: string;
  onChange: (v: number | null) => void;
}) {
  // Kept as text while typing: round-tripping through Number turns "6." into
  // 6, and the next keystroke into 65. Speeds nearly always have a decimal.
  const [text, setText] = React.useState(value == null ? '' : String(value));
  React.useEffect(() => {
    if (value == null) { if (Number.isFinite(Number(text)) && text !== '') setText(''); return; }
    if (Number(text) !== value) setText(String(value));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View style={{ flex: 1 }}>
      <Label size="sm">{label}</Label>
      <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
        <TextInput
          accessibilityLabel={accessibilityLabel}
          value={text}
          placeholder={placeholder ?? '—'}
          placeholderTextColor={color.muted2}
          keyboardType={decimal ? 'decimal-pad' : 'numeric'}
          returnKeyType="done"
          selectTextOnFocus
          onChangeText={raw => {
            const cleaned = raw.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
            setText(cleaned);
            if (cleaned === '' || cleaned === '.') return onChange(null);
            const n = Number(cleaned);
            onChange(Number.isFinite(n) ? n : null);
          }}
          style={[t.rowTitle, {
            fontSize: 15, color: color.ink, paddingVertical: 5, minWidth: 56,
            borderBottomWidth: 1, borderBottomColor: color.rule,
          }]}
        />
        <Text style={[t.meta, { color: color.muted, marginLeft: 5 }]}>{suffix}</Text>
      </View>
    </View>
  );
}

/**
 * Disclosure caret — the same typographic arrow Profile's sections use, since
 * the design carries no icon set. Rotated a quarter turn when open.
 */
function Caret({ open }: { open: boolean }) {
  return (
    <Text style={{
      fontFamily: t.rowTitle.fontFamily, fontSize: 15, color: color.muted,
      transform: [{ rotate: open ? '90deg' : '0deg' }],
    }}>
      ›
    </Text>
  );
}

export default function DoneScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const {
    state, dispatch, session, steps, plan, sleep, finishSession,
    engineInput, startSupplemental, guidance,
  } = useApp();

  /**
   * Corrections start closed.
   *
   * The clock is right almost every time, so the fields are an exception path
   * — and open by default they were the largest thing on a screen whose job is
   * to report what happened. Closing hides nothing the athlete needs: the
   * header counts what is inside, and every value in there is already the
   * measured one until somebody changes it.
   */
  const [correctionsOpen, setCorrectionsOpen] = React.useState(false);

  /**
   * Set when Done is tapped with no RPE. The first tap brings the scale into
   * view and says why it matters; the next one finishes without it. A rating
   * is asked for, never required: an athlete who cannot say still finished.
   */
  const [nudged, setNudged] = React.useState(false);
  const scroller = React.useRef<ScrollView>(null);
  const rpeY = React.useRef(0);

  if (session.kind !== 'session') {
    router.replace('/today');
    return null;
  }

  /**
   * Sections the athlete completed — the same count the logs and the splits
   * use. Ending early stops at the step they were on rather than counting it:
   * a station abandoned halfway is not a section done, and the number here has
   * to agree with the number of laps listed below it.
   */
  const sectionsDone = state.ended_early ? state.step_index : steps.length;
  const splits = buildSplits(steps, state.step_seconds, sectionsDone);
  const totals = splitTotals(splits);
  const { fastest, slowest } = fastestAndSlowest(splits);
  /**
   * The efforts worth offering a correction on.
   *
   * A distance step is timed by the player and its distance is asserted by the
   * Complete tap, which is right most of the time and wrong in the cases that
   * matter: a treadmill the phone never saw, a timer left running through a
   * water stop, a rep cut short. The split timer is one source of a run, not
   * the only one (PRD §11 — "manual entry works without timer"), and this is
   * the other one.
   *
   * Only completed, non-rest, measurable steps: there is nothing to correct
   * about work that was never performed, and rest belongs to no movement.
   */
  const correctable = steps
    .map((step, i) => ({ step, i }))
    .filter(({ step, i }) =>
      i < sectionsDone
      && !step.rest
      && step.exercise_id
      && (step.prescription_type === 'distance' || step.prescription_type === 'duration'));

  // `plan.week` already counts the session just finished — the store adds it
  // the moment the workout completes rather than waiting for a refetch.

  /**
   * The coach note reflects what actually happened. It reads from logged
   * outcomes only — it never claims a physiological result the app did not
   * measure.
   */
  const hardSession = (state.session_rpe ?? 0) >= 8;
  const shortSleep = sleep.hours !== null && sleep.hours < LOW_SLEEP_HOURS;

  const coachNote = state.ended_early
    ? 'Cut short and logged. You got the first sections in, which is enough to hold '
      + "the stimulus — the remainder rolls into the week's queue rather than being "
      + 'marked missed.'
    : hardSession
      // Short sleep is named only when it was actually reported, and the note
      // no longer promises a change to tomorrow that nothing schedules. What it
      // says is what the engine will do: read this session as an input.
      ? `Logged at RPE ${state.session_rpe}, harder than this session intended`
        + `${shortSleep ? ' on the sleep you reported' : ''}. `
        + "Tomorrow's recommendation reads that back as recovery load."
      : `${session.template.name} completed as ${VARIANT_LABEL[session.variant.variant_code]}. `
        + 'The week stays intact and your next exposure builds from here.';

  /**
   * Records set today, recognised here for the same reason the supplemental
   * offer is: the finish is queued through the outbox, so the server does not
   * yet know the session ended.
   *
   * What makes it safe to decide locally is that the target came from the
   * server — `guidance.best` is the heaviest COMPARABLE exposure, already
   * filtered to an overlapping rep range, with the count of exposures behind
   * it. The client compares; it never decides what counts as comparable, and a
   * movement with no prior comparable exposure sets no record.
   */
  const records = React.useMemo(() => recordsIn(
    steps
      .map((step, i) => ({ step, entry: state.entries[i] }))
      .filter(({ step }) => step.set_number != null && !step.rest)
      .map(({ step, entry }) => ({
        exercise_id: step.exercise_id,
        load: entry?.weight ?? null,
        reps: entry?.reps ?? null,
      })),
    guidance,
  ), [steps, state.entries, guidance]);

  /**
   * The optional extra, decided here rather than asked of the server.
   *
   * The finish is queued through the outbox rather than awaited, so at the
   * moment this screen renders the server does not yet know the session is
   * over — asking it would reliably answer NO_PRIMARY_COMPLETED. The decision
   * is the identical `supplementalOffer` the Edge Function runs, which is why
   * it lives in the engine, and `start-workout` re-runs the gate server-side
   * before opening anything. An offer is a suggestion; the gate is the
   * enforcement.
   *
   * It recomputes as the athlete taps an RPE, which is the honest behaviour:
   * rating the session a 9 spends the day and withdraws the offer, and the
   * screen says so rather than leaving a button that would be refused.
   *
   * `supplementalTakenToday` is false because this client does not track it.
   * The server does, in the one-per-day index and in the gate — so the worst
   * case is an offer that is declined on tap, not a second one performed.
   */
  const offer = React.useMemo(() => supplementalOffer({
    input: engineInput,
    templates: TEMPLATES,
    exercises: EXERCISES,
    primary: {
      template: session.template,
      session_rpe: state.session_rpe,
      ended_early: state.ended_early,
    },
    supplementalTakenToday: false,
  }), [engineInput, session, state.session_rpe, state.ended_early]);

  /**
   * Refusals worth saying out loud.
   *
   * These four are coaching statements about the athlete's day and belong on a
   * screen that has just told them they finished. The rest — no content fits
   * their equipment, one already taken, nothing completed — are facts about the
   * library or about state they can see, and printing them under a completed
   * session is noise dressed as feedback.
   */
  const SPOKEN_REFUSALS = ['RECOVERY_TOO_LOW', 'PRIMARY_ALREADY_DEMANDING',
    'TAPER_WEEK', 'SYMPTOMS_REPORTED'];
  const showRefusal = !offer.offered && SPOKEN_REFUSALS.includes(offer.reason_code);

  const finish = () => {
    // RPE is captured on this screen, so the finish is written here rather
    // than when the last block ended — the record carries what the athlete
    // actually reported.
    if (state.session_rpe == null && !nudged) {
      setNudged(true);
      scroller.current?.scrollTo({ y: Math.max(0, rpeY.current - 16), animated: true });
      return;
    }
    finishSession();
    router.replace('/today');
  };

  /**
   * Take one. The primary is written first and unconditionally: the session
   * they completed is recorded whether or not the extra opens.
   */
  const takeSupplemental = (templateId: string) => {
    finishSession();
    if (startSupplemental(templateId)) router.replace('/active');
    else router.replace('/today');
  };

  return (
    <ScrollView
      ref={scroller}
      style={{ backgroundColor: color.paper }}
      contentContainerStyle={{ paddingTop: insets.top + 22, paddingBottom: 40 }}
      // The split corrections open a numeric pad, which has no return key.
      // Dragging puts it away, and a tap on an RPE chip or on Done fires first
      // time instead of being swallowed closing it.
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
    >
      <View style={{ paddingHorizontal: space.gutter }}>
        <View style={{
          width: 44, height: 44, backgroundColor: color.red,
          alignItems: 'center', justifyContent: 'center',
        }}>
          <Text style={{ fontSize: 22, color: color.onDark, fontFamily: t.h1.fontFamily }}>✓</Text>
        </View>
        <Text style={[t.h1, { marginTop: 16, color: color.ink }]}>
          {state.ended_early ? 'Session logged.' : 'Strong session.'}
        </Text>
        <Text style={[t.body, { color: color.muted2, marginTop: 6 }]}>
          {session.template.name} · {VARIANT_LABEL[session.variant.variant_code]}
        </Text>
      </View>

      {/* A record, when there is one. Placed here because it is the most
          significant thing that happened, and kept to one line per movement
          because a celebration that fills the screen stops reading as one. It
          always states what was beaten: a record that cannot show its working
          is a claim. */}
      {records.length ? (
        <View style={{
          marginHorizontal: space.gutter, marginTop: 18,
          backgroundColor: color.tint,
          borderWidth: 1, borderColor: color.tintBorder,
          paddingHorizontal: 14, paddingVertical: 12,
        }}>
          <Label tone="ink" size="sm" style={{ color: color.redDark }}>
            {records.length > 1 ? `${records.length} personal bests` : 'Personal best'}
          </Label>
          {records.map(r => (
            <Text
              key={r.exercise_id}
              style={[t.body, { color: color.redDeep, marginTop: 5 }]}
            >
              {r.exercise} — {r.kind === 'load'
                ? `${r.value}${r.unit ? ` ${r.unit}` : ''}, up from ${r.previous}`
                : `${r.value} reps, up from ${r.previous}`}
            </Text>
          ))}
        </View>
      ) : null}

      {/* The week, with today's tile filling in: finishing a session shown as
          progress on the week the athlete has been looking at all along. */}
      <View style={{ paddingHorizontal: space.gutter, paddingTop: 18 }}>
        <FinishWeek
          kind={lookOf(session.template.id, session.blocks)?.kind ?? 'hybrid'}
          extra={(session.template.workout_role ?? 'primary') === 'supplemental'}
        />
      </View>

      {/* How hard it was, straight after the result rather than under the
          splits. It sets tomorrow's load and decides which sessions compare,
          so it is the one thing on this screen worth asking for every time. */}
      <View
        onLayout={e => { rpeY.current = e.nativeEvent.layout.y; }}
        style={{
          marginHorizontal: space.gutter, marginTop: 14, padding: 14, gap: 10,
          borderWidth: 2, borderColor: nudged && state.session_rpe == null ? color.red : color.ink,
        }}
      >
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <Label tone="ink">How hard was that?</Label>
          <Text style={[t.rowTitle, { fontSize: 13, color: state.session_rpe == null ? color.muted : color.ink }]}>
            {state.session_rpe == null ? 'RPE 1 to 10' : `RPE ${state.session_rpe} · ${rpeWord(state.session_rpe)}`}
          </Text>
        </View>
        {[RPE_CHOICES.slice(0, 5), RPE_CHOICES.slice(5)].map((row, r) => (
          <View key={r} style={{ flexDirection: 'row', gap: 6 }}>
            {row.map(v => (
              <Chip
                key={v} flex size="lg" label={String(v)}
                active={state.session_rpe === v}
                accessibilityLabel={`RPE ${v}, ${rpeWord(v)}`}
                onPress={() => dispatch({ type: 'set_rpe', rpe: v })}
              />
            ))}
          </View>
        ))}
        <Text style={[t.meta, { color: color.muted }]}>1 to 3 easy · 4 to 6 moderate · 7 to 8 hard · 9 to 10 max</Text>
        <Text style={[t.bodySm, { color: nudged && state.session_rpe == null ? color.redDark : color.muted2 }]}>
          {nudged && state.session_rpe == null
            ? "Tap how hard it felt. It sets tomorrow's load and which sessions this one is compared with."
            : "Sets tomorrow's load and which sessions this one is compared with."}
        </Text>
      </View>

      {/* After any run (docs/running-coach.md): the running track repeats,
          or pauses hard running, on this answer. Pivot does not diagnose. */}
      {steps.some(st => st.runs) ? (
        <View style={{ marginHorizontal: space.gutter, marginTop: 14, padding: 14, gap: 10, borderWidth: 1, borderColor: color.rule }}>
          <Label tone="ink">Any pain during or after this run?</Label>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {PAIN_CHOICES.map(c => (
              <Chip
                key={c.value} flex size="lg" label={c.label}
                active={state.run_pain === c.value}
                onPress={() => dispatch({ type: 'set_run_pain', pain: c.value })}
              />
            ))}
          </View>
          {state.run_pain === 'yes' ? (
            <Text style={[t.bodySm, { color: color.muted2 }]}>
              Hard running pauses, and your runs become easy low-impact work until you tell us you are pain-free. If it continues or affects how you walk, see a professional.
            </Text>
          ) : state.run_pain === 'little' ? (
            <Text style={[t.bodySm, { color: color.muted2 }]}>
              Your next run on this track stays the same, and we will ask again.
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={{ paddingHorizontal: space.gutter, paddingTop: 18 }}>
        <Rule heavy />
      </View>

      {/* Duration and sections are measured. HR and training load would need a
          connected source and a validated model, so they are not shown. */}
      {/* Everything in this row was measured — the clock ran, the sections were
          counted — so the row carries the accent that means exactly that. */}
      <View style={{
        flexDirection: 'row', backgroundColor: color.mist,
        borderBottomWidth: 1, borderBottomColor: color.mistEdge,
      }}>
        {[
          { k: 'Duration', v: mmss(state.elapsed_seconds) },
          { k: 'Sections', v: `${sectionsDone}/${steps.length}` },
          { k: 'Variant', v: VARIANT_LABEL[session.variant.variant_code] },
        ].map((s, i) => (
          <View key={s.k} style={{
            flex: 1, paddingVertical: 14, paddingHorizontal: 14,
            borderRightWidth: i === 2 ? 0 : 1, borderRightColor: color.mistEdge,
          }}>
            <Label size="sm">{s.k}</Label>
            {/* One line, always. "EXPRESS" is seven characters in a cell sized
                for "1:15" and broke across two lines as "EXPRE / SS". Shrinking
                to fit keeps the three cells on a common baseline and leaves the
                two short numerals at their full weight, which a fixed smaller
                size for the whole row would not. */}
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.6}
              style={[t.statValue, { marginTop: 3, color: color.ink }]}
            >
              {s.v}
            </Text>
          </View>
        ))}
      </View>

      {/* Splits.
          
          The session as the stopwatch saw it, in the order it happened. Rest is
          listed rather than folded into the work around it — it is time the
          athlete spent and time they chose, and a round that took 4:10 with 90
          seconds of rest after it is a different round from one with 30.
          
          Fastest and slowest are marked only where laps are comparable (same
          movement, same prescription), so a warm-up is never "slowest". */}
      {splits.length ? (
        <>
          <View style={{
            flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between',
            paddingHorizontal: space.gutter, paddingTop: 18, paddingBottom: 6,
          }}>
            <Label>Splits</Label>
            <Text style={[t.meta, { color: color.muted }]}>
              {mmss(totals.work)} work{totals.rest ? ` · ${mmss(totals.rest)} rest` : ''}
            </Text>
          </View>

          <View style={{ paddingHorizontal: space.gutter }}>
            {splits.map(sp => {
              const isFastest = sp.index === fastest;
              const isSlowest = sp.index === slowest;
              return (
                <View
                  key={sp.index}
                  accessibilityLabel={`${sp.rest ? 'Rest' : sp.label}, ${mmss(sp.seconds)}`
                    + `${isFastest ? ', fastest' : isSlowest ? ', slowest' : ''}`
                    + `, ${mmss(sp.cumulative_seconds)} elapsed`}
                  style={{
                    flexDirection: 'row', alignItems: 'baseline', gap: 10,
                    paddingVertical: 9,
                    borderBottomWidth: 1, borderBottomColor: color.ruleFaint,
                  }}
                >
                  <Text style={[t.meta, { width: 18, color: color.muted }]}>{sp.index + 1}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={[t.rowTitle, {
                      fontSize: 13, color: sp.rest ? color.muted2 : color.ink,
                    }]}>
                      {sp.rest ? 'Rest' : sp.label}
                    </Text>
                    <Text style={[t.meta, { color: color.muted, marginTop: 1 }]}>
                      {sp.prescribed}
                      {isFastest ? ' · fastest' : isSlowest ? ' · slowest' : ''}
                    </Text>
                  </View>
                  <Text style={[t.rowTitle, {
                    fontSize: 15, color: sp.rest ? color.muted2 : color.ink,
                  }]}>
                    {mmss(sp.seconds)}
                  </Text>
                  <Text style={[t.meta, { width: 46, textAlign: 'right', color: color.muted }]}>
                    {mmss(sp.cumulative_seconds)}
                  </Text>
                </View>
              );
            })}
          </View>
        </>
      ) : null}

      {correctable.length ? (
        <>
          {/* Its own block, ruled top and bottom. Every section on this screen
              used to run straight into the next, and this one is the only one
              that asks for input rather than reporting — the edges are what
              say so before the athlete reads a word of it. */}
          <View style={{ paddingHorizontal: space.gutter, paddingTop: 18 }}>
            <Rule />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: correctionsOpen }}
            accessibilityLabel="Correct what was measured"
            accessibilityHint={correctionsOpen
              ? 'Collapse the corrections'
              : `Expand to correct ${correctable.length} timed section(s)`}
            onPress={() => setCorrectionsOpen(o => !o)}
            style={({ pressed }) => ({
              flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
              paddingHorizontal: space.gutter, paddingVertical: 12,
              backgroundColor: pressed ? color.hover : 'transparent',
            })}
          >
            <View style={{ flex: 1 }}>
              <Label>Correct what was measured</Label>
              {/* Closed, the subtitle says what is in there rather than how to
                  use it — the instruction is only useful once it is open. */}
              <Text style={[t.meta, { color: color.muted, marginTop: 3 }]}>
                {correctionsOpen
                  ? 'Leave these alone if the clock had it right.'
                  : `${correctable.length} timed section${correctable.length === 1 ? '' : 's'} · the clock's numbers stand`}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <Text style={[t.meta, { color: color.muted }]}>optional</Text>
              <Caret open={correctionsOpen} />
            </View>
          </Pressable>

          <View style={{
            paddingHorizontal: space.gutter,
            display: correctionsOpen ? 'flex' : 'none',
          }}>
            {correctable.map(({ step, i }) => {
              const entry = state.entries[i] ?? {};
              const measured = state.step_seconds[i] ?? 0;
              const patch = (p: SetEntry) =>
                dispatch({ type: 'set_entry', step: i, entry: p });
              // A speed is asked only where there was a belt to read it from.
              const onBelt = !!step.runs
                && surfaceAt(steps, state.entries, i, state.profile.run_surface) !== 'outdoor';
              const unit = entry.speed_unit ?? state.profile.speed_unit;
              return (
                <View
                  key={i}
                  style={{
                    paddingVertical: 10,
                    borderBottomWidth: 1, borderBottomColor: color.ruleFaint,
                  }}
                >
                  <Text style={[t.rowTitle, { fontSize: 13, color: color.ink }]}>
                    {step.label}
                  </Text>
                  <Text style={[t.meta, { color: color.muted, marginTop: 1 }]}>
                    {step.qty} prescribed · {mmss(measured)} on the clock
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 18, marginTop: 6 }}>
                    <CorrectionField
                      label="Distance"
                      suffix="m"
                      accessibilityLabel={`Actual distance for ${step.label}, in metres`}
                      value={entry.distance_meters}
                      onChange={v => patch({ distance_meters: v })}
                    />
                    <CorrectionField
                      label="Time"
                      suffix="sec"
                      accessibilityLabel={`Actual time for ${step.label}, in seconds`}
                      value={entry.seconds}
                      placeholder={String(measured || '')}
                      onChange={v => patch({ seconds: v })}
                    />
                    {onBelt ? (
                      <CorrectionField
                        label="Speed"
                        suffix={SPEED_UNIT_LABEL[unit]}
                        decimal
                        accessibilityLabel={`Treadmill speed for ${step.label}, in ${SPEED_UNIT_LABEL[unit]}`}
                        value={entry.speed}
                        onChange={v => patch({ speed: v, speed_unit: unit })}
                      />
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>
          <View style={{ paddingHorizontal: space.gutter, paddingTop: correctionsOpen ? 8 : 0 }}>
            <Rule />
          </View>
        </>
      ) : null}

      <InkPanel
        label="Coach"
        style={{ margin: 18, marginHorizontal: space.gutter, marginBottom: 0 }}
      >
        <Text style={[t.body, { color: color.onDarkSoft }]}>{coachNote}</Text>
      </InkPanel>

      <View style={{ paddingHorizontal: space.gutter, paddingTop: 18 }}>
        <Rule />
      </View>
      <View style={{ paddingHorizontal: space.gutter, paddingTop: 6 }}>
        {[
          { k: 'Stimulus logged', v: session.primary_stimulus.replace(/_/g, ' ') },
          // The race row states the countdown. It used to assert "On track"
          // alongside it, which nothing measured.
          ...(plan.race ? [{
            k: plan.race.name,
            v: plan.race.days_remaining === null
              ? 'No date set' : `${plan.race.days_remaining} days`,
          }] : []),
        ].map(row => (
          <View key={row.k} style={{
            flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline',
            paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: color.ruleFaint,
          }}>
            <Text style={[t.rowTitle, { fontSize: 13, color: color.ink }]}>{row.k}</Text>
            <Text style={[t.bodySm, { color: color.muted2 }]}>{row.v}</Text>
          </View>
        ))}
      </View>

      {offer.offered || showRefusal ? (
        /* The offer sits on its own wash rather than continuing the report
           above it. Everything before this is what happened; this is the one
           thing on the screen still being asked, and running it into the row
           of stat lines is what made the whole page read as one column. */
        <View style={{
          marginTop: 22,
          backgroundColor: color.mist,
          borderTopWidth: 1, borderBottomWidth: 1, borderColor: color.mistEdge,
          paddingBottom: 4,
        }}>
          <Label style={{ paddingHorizontal: space.gutter, paddingTop: 16, paddingBottom: 6 }}>
            Something extra?
          </Label>
          {showRefusal ? (
            <Text style={[t.body, {
              paddingHorizontal: space.gutter, color: color.muted2, paddingBottom: 14,
            }]}>
              {offer.rationale}
            </Text>
          ) : (
            <>
              <Text style={[t.meta, {
                paddingHorizontal: space.gutter, color: color.muted, paddingBottom: 8,
              }]}>
                Optional · skipping records nothing
              </Text>
              <View style={{ paddingHorizontal: space.gutter }}>
                {offer.options.map((option, i) => (
                  <Pressable
                    key={option.template_id}
                    accessibilityRole="button"
                    accessibilityLabel={
                      `${option.name}, ${option.minutes} minutes, ${option.supplemental_load} load`}
                    onPress={() => takeSupplemental(option.template_id)}
                    style={({ pressed }) => ({
                      flexDirection: 'row', justifyContent: 'space-between',
                      alignItems: 'baseline', paddingVertical: 12,
                      // The faint paper rule is invisible on mist; the wash has
                      // its own edge colour and the rows between them need it.
                      borderBottomWidth: i === offer.options.length - 1 ? 0 : 1,
                      borderBottomColor: color.mistEdge,
                      opacity: pressed ? 0.6 : 1,
                    })}
                  >
                    <Text style={[t.rowTitle, { fontSize: 13, color: color.ink, flex: 1 }]}>
                      {option.name}
                    </Text>
                    <Text style={[t.bodySm, { color: color.muted2, marginLeft: 12 }]}>
                      {option.minutes} min · {option.supplemental_type.replace(/_/g, ' ')}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
        </View>
      ) : null}

      <ActionButton
        label={nudged && state.session_rpe == null ? 'Finish without rating' : 'Done'}
        onPress={finish}
        style={{ margin: 20, marginHorizontal: space.gutter, marginTop: 20 }}
      />
    </ScrollView>
  );
}
