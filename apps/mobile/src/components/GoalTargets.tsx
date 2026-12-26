/**
 * The athlete's targets: a finish time, a run-leg pace, and what they imply.
 *
 * Used on Your goal and on the onboarding goal step, so the question reads the
 * same in both places. Everything is optional. A blank field is "no target",
 * which the training treats as "keep building from where you are".
 *
 * The fields hold what was typed and the caller parses it (`draftGoals`). A
 * time is typed in pieces ("1:1", "1:15", "1:15:0"), so rewriting the field
 * on every keystroke would fight the athlete mid-entry.
 *
 * The split preview is the point of asking for both numbers. A finish time and
 * a run pace together say how long the stations get, and that is where an
 * impossible goal shows up before it is saved rather than weeks later as a
 * target nobody can hit.
 */
import React, { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { Label } from './primitives';
import { color, space, type as t } from '../theme/tokens';
import {
  draftGoals, formatDuration, repeatPace, splitOf, suggestedPace,
  RUN_LEGS, TIRED_LEGS_ALLOWANCE, type Goals, type TargetsText,
} from '../data/goals';

export {
  draftGoals, EMPTY_TARGETS_TEXT, targetsText, type TargetsText,
} from '../data/goals';
import { paceLabel, speedFromPace, speedLabel, type SpeedUnit } from '../lib/speed';

function Field({
  label, value, placeholder, hint, onChange, accessibilityLabel, width,
}: {
  label: string;
  value: string;
  placeholder: string;
  hint?: React.ReactNode;
  onChange: (v: string) => void;
  accessibilityLabel: string;
  width?: number;
}) {
  return (
    <View style={{ paddingHorizontal: space.gutter, paddingBottom: 16 }}>
      <Label tone="ink" style={{ marginBottom: 7 }}>{label}</Label>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <TextInput
          value={value}
          onChangeText={v => onChange(v.replace(/[^0-9:]/g, ''))}
          placeholder={placeholder}
          placeholderTextColor={color.muted3}
          accessibilityLabel={accessibilityLabel}
          // The colon is on this pad and not on the plain number pad.
          keyboardType="numbers-and-punctuation"
          returnKeyType="done"
          autoCorrect={false}
          style={{
            width, flex: width ? undefined : 1,
            borderWidth: 1, borderColor: color.chipBorder,
            paddingHorizontal: 13, paddingVertical: 14,
            fontFamily: t.rowTitle.fontFamily, fontSize: 14, color: color.ink,
          }}
        />
        {hint ? <View style={{ flex: width ? 1 : undefined }}>{hint}</View> : null}
      </View>
    </View>
  );
}

function SplitRow({ k, detail, v, last }: { k: string; detail: string; v: string; last?: boolean }) {
  return (
    <View style={{
      flexDirection: 'row', alignItems: 'baseline', paddingVertical: 9,
      borderBottomWidth: last ? 0 : 1, borderBottomColor: color.ruleFaint,
    }}>
      <Text style={[t.rowTitle, { fontSize: 13, color: color.ink, width: 76 }]}>{k}</Text>
      <Text style={[t.meta, { flex: 1, color: color.muted }]}>{detail}</Text>
      <Text style={[t.rowTitle, { fontSize: 14, color: color.ink }]}>{v}</Text>
    </View>
  );
}

export function GoalTargets({
  text, onChange, withFinish, unit, kept,
}: {
  text: TargetsText;
  onChange: (patch: Partial<TargetsText>) => void;
  /** False for a block: there is no race, so only the run pace is asked. */
  withFinish: boolean;
  unit: SpeedUnit;
  /** The stored targets, for what a block does not show. */
  kept: Goals;
}) {
  const [adjusting, setAdjusting] = useState(text.roxzone !== '');
  const { goals, problem } = draftGoals(text, withFinish, kept);
  const pace = goals.run_pace_seconds_per_km;
  const finish = withFinish ? goals.finish_seconds : null;
  const suggestion = finish != null && pace == null ? suggestedPace(finish) : null;
  // With only a finish time, the split is shown at the suggested pace, so the
  // athlete sees what the suggestion means before deciding to accept it.
  const split = withFinish
    ? splitOf({ ...goals, run_pace_seconds_per_km: pace ?? suggestion })
    : null;
  // The note's example follows the athlete's own goal when there is one.
  const example = pace ?? suggestion ?? 300;

  return (
    <View style={{ marginTop: 6 }}>
      <View style={{ height: 1, backgroundColor: color.rule, marginHorizontal: space.gutter }} />
      <View style={{
        flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between',
        paddingHorizontal: space.gutter, paddingTop: 18, paddingBottom: 4,
      }}>
        <Text style={[t.h2, { fontSize: 20, color: color.ink }]}>Targets</Text>
        <Text style={[t.meta, { color: color.muted }]}>optional</Text>
      </View>
      <Text style={[t.bodySm, {
        fontSize: 13, color: color.muted2, paddingHorizontal: space.gutter, paddingBottom: 16,
      }]}>
        {withFinish
          ? 'What you want to run, and what it means for your training.'
          : 'The pace you want every 1 km run leg under.'}
      </Text>

      {withFinish ? (
        <Field
          label="Finish time"
          value={text.finish}
          placeholder="1:15:00"
          accessibilityLabel="Target finish time, hours, minutes and seconds"
          onChange={finish => onChange({ finish })}
          hint={<Text style={[t.meta, { color: color.muted }]}>h:mm:ss</Text>}
        />
      ) : null}

      <Field
        label="Run leg pace"
        value={text.pace}
        placeholder={suggestion != null ? paceLabel(suggestion) : '5:00'}
        accessibilityLabel="Target pace for each 1 kilometre run leg, minutes and seconds"
        onChange={p => onChange({ pace: p })}
        width={110}
        hint={(
          <Text style={[t.meta, { color: color.muted }]}>
            /km
            {pace != null || suggestion != null
              ? `  ·  ${speedLabel(speedFromPace((pace ?? suggestion)!, unit), unit)}`
              : ''}
            {suggestion != null ? '  ·  suggested' : ''}
          </Text>
        )}
      />

      <Text style={[t.meta, {
        fontSize: 12, lineHeight: 17, color: color.muted2,
        marginHorizontal: space.gutter, marginTop: -4,
      }]}>
        Race runs come straight after a station, so they're slower than fresh runs. Your
        training targets aim {TIRED_LEGS_ALLOWANCE} s/km faster than your race pace to allow for
        that. For a {paceLabel(example)} /km race goal, that's {paceLabel(repeatPace(example))} /km
        ({speedLabel(speedFromPace(repeatPace(example), unit), unit)}) fresh.
      </Text>

      {split ? (
        <View style={{ marginHorizontal: space.gutter, marginTop: 18 }}>
          <Label tone="ink" style={{ marginBottom: 4 }}>How that splits</Label>
          <View style={{ borderTopWidth: 2, borderTopColor: color.ink }}>
            <SplitRow k="Runs" detail={`${RUN_LEGS} × ${paceLabel(split.runs / RUN_LEGS)}`}
              v={formatDuration(split.runs)} />
            <SplitRow k="Stations"
              detail={split.stations > 0 ? `about ${formatDuration(split.per_station)} each` : 'no time left'}
              v={split.stations > 0 ? formatDuration(split.stations) : '—'} />
            <SplitRow k="Roxzone" detail={split.roxzone_estimated ? 'estimate' : 'your figure'}
              v={formatDuration(split.roxzone)} last />
          </View>
        </View>
      ) : null}

      {withFinish && finish != null ? (
        adjusting ? (
          <View style={{ marginTop: 14 }}>
            <Field
              label="Roxzone time"
              value={text.roxzone}
              placeholder={split ? formatDuration(split.roxzone) : '6:00'}
              accessibilityLabel="Total Roxzone transition time, minutes and seconds"
              onChange={roxzone => onChange({ roxzone })}
              width={110}
              hint={<Text style={[t.meta, { color: color.muted }]}>
                all eight transitions. Blank uses the estimate.
              </Text>}
            />
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => setAdjusting(true)}
            style={{ paddingHorizontal: space.gutter, paddingVertical: 12, minHeight: 36 }}
          >
            <Text style={[t.bodySm, {
              fontFamily: t.rowTitle.fontFamily, fontSize: 13, color: color.ink,
              textDecorationLine: 'underline',
            }]}>
              Adjust Roxzone time
            </Text>
          </Pressable>
        )
      ) : null}

      {problem ? (
        <Text style={[t.bodySm, {
          fontSize: 13, color: color.redDeep, marginHorizontal: space.gutter, marginTop: 12,
        }]}>
          {problem}
        </Text>
      ) : null}
    </View>
  );
}
