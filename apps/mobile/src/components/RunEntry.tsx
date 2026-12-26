/**
 * What the belt said, asked once per run.
 *
 * A treadmill rep reached the record as the prescribed distance and the
 * phone's timer, which includes stepping on, stepping off and the belt
 * spinning up. The speed the athlete set is the better number, and they can
 * read it straight off the console. This is where it goes.
 *
 * Built like `SetEntryRow`, its strength-side sibling, and under the same rules:
 *
 *   * **Nothing here blocks Next.** A run with no speed is still a timed run,
 *     recorded the way every run was before this existed.
 *   * **Each run has its own field.** A session of 1 km repeats is rarely one
 *     speed, so nothing carries over unless the athlete asks: "Same as last
 *     run" is one tap, and leaving the field blank never borrows a number.
 *   * **Outdoors there is no belt.** One switch, flipped on any run, holds for
 *     the rest of the session and hides the field. Pace then comes from the
 *     clock, as it always has.
 */
import React, { useEffect, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { Label } from './primitives';
import { color, type as t } from '../theme/tokens';
import type { SetEntry as Entry } from '../state/actuals';
import {
  paceFromSpeed, paceLabel, plausibleSpeed, speedFromPace, speedLabel,
  SPEED_UNIT_LABEL, type RunSurface, type SpeedUnit,
} from '../lib/speed';

const SURFACES: { value: RunSurface; label: string }[] = [
  { value: 'treadmill', label: 'Treadmill' },
  { value: 'outdoor', label: 'Outdoor' },
];

/**
 * The speed as typed, kept as text until it is a number.
 *
 * A numeric field that round-trips through `Number` loses a trailing point:
 * "6." becomes 6, and the next keystroke makes it 65. Weights rarely need a
 * decimal, which is why `SetEntryRow` gets away with it, but nearly every
 * treadmill speed has one.
 */
function SpeedField({
  value, unit, placeholder, onChange,
}: {
  value: number | null | undefined;
  unit: SpeedUnit;
  placeholder: string;
  onChange: (v: number | null) => void;
}) {
  const [text, setText] = useState(value == null ? '' : String(value));
  // Follow changes made elsewhere ("Same as last run"), but never rewrite
  // what is being typed into a different spelling of the same number.
  useEffect(() => {
    if (value == null) { if (text !== '' && Number.isFinite(Number(text))) setText(''); return; }
    if (Number(text) !== value) setText(String(value));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <View style={{ flex: 1 }}>
      <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Speed</Label>
      <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
        <TextInput
          accessibilityLabel={`Treadmill speed, in ${SPEED_UNIT_LABEL[unit]}`}
          value={text}
          placeholder={placeholder}
          placeholderTextColor={color.muted3}
          keyboardType="decimal-pad"
          returnKeyType="done"
          selectTextOnFocus
          onChangeText={raw => {
            // One decimal point, one decimal place: a belt steps in 0.1.
            const cleaned = raw.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
            const [whole, frac] = cleaned.split('.');
            const next = frac === undefined ? whole : `${whole}.${frac.slice(0, 1)}`;
            setText(next);
            if (next === '' || next === '.') return onChange(null);
            const n = Number(next);
            onChange(Number.isFinite(n) ? n : null);
          }}
          style={[
            t.h2,
            {
              color: color.onDark,
              marginTop: 2,
              paddingVertical: 6,
              paddingRight: 4,
              minWidth: 64,
              borderBottomWidth: 1,
              borderBottomColor: color.ruleDark,
            },
          ]}
        />
        <Text style={[t.meta, { color: color.muted3, marginLeft: 6 }]}>
          {SPEED_UNIT_LABEL[unit]}
        </Text>
      </View>
    </View>
  );
}

export function RunEntryRow({
  entry, surface, unit, carrySpeed, targetPace, onChange, onSurface,
}: {
  entry: Entry;
  /** The surface this run is on: the last choice made at or before it. */
  surface: RunSurface;
  unit: SpeedUnit;
  /** The speed of the previous run this session, when one was entered. */
  carrySpeed: number | null;
  /** The pace suggested for this run, seconds per km. Null shows no target. */
  targetPace: number | null;
  onChange: (patch: Entry) => void;
  onSurface: (surface: RunSurface) => void;
}) {
  const onBelt = surface === 'treadmill';
  // A speed typed in another unit (the setting changed mid-session) is shown
  // in the unit it was typed in, never silently relabelled.
  const entryUnit = entry.speed_unit ?? unit;
  const speed = onBelt ? plausibleSpeed(entry.speed, entryUnit) : null;
  const targetSpeed = targetPace ? speedFromPace(targetPace, unit) : null;
  const showCarry = onBelt && carrySpeed != null && entry.speed == null;

  return (
    <View style={{ marginTop: 18 }}>
      <View style={{ height: 1, backgroundColor: color.ruleDark }} />

      {/* The switch first: it decides whether there is anything else to ask. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingTop: 12, gap: 8 }}>
        <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Running on</Label>
        <View style={{ flexDirection: 'row', gap: 6, marginLeft: 'auto' }}>
          {SURFACES.map(s => {
            const on = surface === s.value;
            return (
              <Pressable
                key={s.value}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`${s.label}, for this run and the rest of the session`}
                onPress={() => { if (!on) onSurface(s.value); }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 5,
                  borderWidth: 1,
                  borderColor: on ? color.salmon : color.ruleDark,
                  backgroundColor: on ? color.salmon : 'transparent',
                }}
              >
                <Text style={[t.meta, { color: on ? color.ink : color.muted3 }]}>{s.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {targetPace ? (
        <Text style={[t.bodySm, { color: color.onDark, marginTop: 12 }]}>
          <Text style={{ color: color.muted3 }}>Target  </Text>
          {onBelt && targetSpeed ? `${speedLabel(targetSpeed, unit)} · ` : ''}
          {paceLabel(targetPace)} /km
        </Text>
      ) : null}

      {onBelt ? (
        <>
          <View style={{ flexDirection: 'row', paddingTop: 12, gap: 16 }}>
            <SpeedField
              value={entry.speed}
              unit={entryUnit}
              placeholder={targetSpeed ? targetSpeed.toFixed(1) : '—'}
              onChange={v => onChange({ speed: v, speed_unit: entryUnit })}
            />
            {/* The pace the speed works out to, so the athlete thinking in
                race pace never has to do the arithmetic mid-rep. */}
            <View style={{ flex: 1 }}>
              <Label tone="onDarkMuted" size="sm" style={{ letterSpacing: 1.26 }}>Pace</Label>
              <Text style={[t.h2, {
                color: speed ? color.onDarkSoft : color.muted3, marginTop: 2, paddingVertical: 6,
              }]}>
                {speed ? paceLabel(paceFromSpeed(speed, entryUnit)) : '—'}
                <Text style={[t.meta, { color: color.muted3 }]}>  /km</Text>
              </Text>
            </View>
          </View>

          {showCarry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Use ${speedLabel(carrySpeed!, unit)}, the same as your last run`}
              onPress={() => onChange({ speed: carrySpeed, speed_unit: unit })}
              style={({ pressed }) => ({ paddingVertical: 8, opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={[t.meta, {
                fontFamily: t.rowTitle.fontFamily, fontSize: 13, color: color.salmon,
              }]}>
                → Same as last run · {speedLabel(carrySpeed!, unit)}
              </Text>
            </Pressable>
          ) : null}
        </>
      ) : (
        <Text style={[t.meta, { color: color.muted3, marginTop: 10 }]}>
          Pace comes from the clock. No speed needed.
        </Text>
      )}
    </View>
  );
}
