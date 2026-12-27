/**
 * The five running coach questions (migration 0031), as one form.
 *
 * Used by the onboarding step, the Running inputs page in Profile and the
 * one-time confirm screen, so all three ask the same questions with the same
 * chips. The form holds no state: the caller owns the draft and decides when
 * it is saved.
 */
import React from 'react';
import { Text } from 'react-native';

import { ChipRow } from '@/components/onboarding';
import { color, space, type as t } from '@/theme/tokens';
import {
  asksDoubles, CURRENT_RUNS_CHOICES, DOUBLES_CHOICES, DOUBLES_HINT, DOUBLES_LABEL,
  LONGEST_RUN_CHOICES, RACES_CHOICES, TRAINING_DAY_CHOICES, type RunningInputs,
} from '@/data/runningInputs';

export function RunningInputsForm({ value, onChange, loadCapacity }: {
  value: RunningInputs;
  onChange(patch: Partial<RunningInputs>): void;
  /** Doubles are not asked when this is 1. */
  loadCapacity: number | null;
}) {
  return (
    <>
      <ChipRow
        label="How many days a week can you train?"
        options={TRAINING_DAY_CHOICES}
        value={value.training_days_per_week}
        onChange={training_days_per_week => onChange({ training_days_per_week })}
      />

      {asksDoubles(loadCapacity) && (
        <>
          <ChipRow
            label={DOUBLES_LABEL}
            options={DOUBLES_CHOICES}
            value={value.doubles_per_week}
            onChange={doubles_per_week => onChange({ doubles_per_week })}
          />
          <Text style={[t.bodySm, {
            paddingHorizontal: space.gutter, color: color.muted, paddingBottom: 24, marginTop: -12,
          }]}>
            {DOUBLES_HINT}
          </Text>
        </>
      )}

      <ChipRow
        label="How many times a week do you run now?"
        options={CURRENT_RUNS_CHOICES}
        value={value.current_runs_per_week}
        onChange={current_runs_per_week => onChange({ current_runs_per_week })}
        columns={4}
      />

      <ChipRow
        label="How long is your longest run in the last 30 days?"
        options={LONGEST_RUN_CHOICES}
        value={value.longest_recent_run_minutes}
        onChange={longest_recent_run_minutes => onChange({ longest_recent_run_minutes })}
        columns={3}
      />

      <ChipRow
        label="How many hybrid races have you finished?"
        options={RACES_CHOICES}
        value={value.hybrid_races_completed}
        onChange={hybrid_races_completed => onChange({ hybrid_races_completed })}
      />
    </>
  );
}
