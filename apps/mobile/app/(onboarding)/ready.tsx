/**
 * D08 Plan ready — initial phase and first-week summary (PRD §6.1 step 9).
 *
 * The plan is generated here rather than earlier: this is the first point where
 * every answer exists, and generating on entry would write a program the
 * athlete might still back out of. The summary rendered is whatever the server
 * returned, so what is shown is what was actually stored.
 */
import React, { useState } from 'react';
import { View, Text } from 'react-native';
import { useRouter } from 'expo-router';

import { OnboardingStep } from '@/components/onboarding';
import { Label, Rule } from '@/components/primitives';
import { color, space, type as t } from '@/theme/tokens';
import { useOnboarding } from '@/state/onboarding';
// Shared with Today's ribbon: a phase is named and explained the same way
// wherever it appears, so the first screen that says "Foundation" is the same
// screen that says what Foundation is for.
import { PHASE_LABEL, PHASE_MEANING } from '@/data/plan';
import type { PlanSummary } from '@/data/planRepo';
import { runningInputsSummary, runningInputsToSave } from '@/data/runningInputs';

/** `aerobic_durability` reads as a column heading, not as something to do. */
function stimulusLabel(key: string): string {
  return key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

/** The chosen answer, as the athlete read it on the capacity step. */
const CAPACITY_LABEL: Record<number, string> = {
  1: 'Beginner', 2: 'Intermediate', 3: 'Advanced', 4: 'Competitive',
};
const TECHNICAL_LABEL: Record<number, string> = {
  1: 'New to it', 2: 'Some experience', 3: 'Experienced', 4: 'Highly experienced',
};

export default function ReadyScreen() {
  const router = useRouter();
  const { draft, submit } = useOnboarding();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlanSummary | null>(null);

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      setPlan(await submit());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not build your plan.');
    } finally {
      setBusy(false);
    }
  }

  if (!plan) {
    return (
      <OnboardingStep
        step={8}
        title="Ready to build your plan"
        description="Everything below can be changed later on Profile. Changing the race date, or adding one, rebuilds the weeks ahead and leaves completed training untouched."
        onBack={() => router.back()}
        onContinue={generate}
        continueLabel="Build my plan"
        busy={busy}
        error={error}
      >
        <Summary
          rows={[
            // A block has no name, date or division to show, and printing three
            // dashes for them would read as unanswered questions rather than
            // questions that were never asked.
            ...(draft.plan_mode === 'race'
              ? [
                  ['Race', draft.event_name.trim() || 'My race'],
                  ['Date', draft.event_date ?? 'Not set'],
                  ['Division', draft.division ?? 'Not set'],
                ] as [string, string][]
              : [
                  ['Training for', 'No race yet'],
                  ['Program length', `${draft.block_weeks} weeks`],
                ] as [string, string][]),
            ['Goal', draft.goal_type.replace(/_/g, ' ')],
            ['Fitness', CAPACITY_LABEL[draft.load_capacity ?? 0] ?? 'Not set'],
            ['Training experience', TECHNICAL_LABEL[draft.technical_capacity ?? 0] ?? 'Not set'],
            ['Session length', `${draft.typical_session_minutes} min`],
            ['Your week', runningInputsSummary(runningInputsToSave(draft.running, draft.load_capacity))],
            ['Equipment', `${draft.equipment.length} selected`],
            ['Training around', draft.considerations.length
              ? draft.considerations.join(', ') : 'Nothing noted'],
          ]}
        />
      </OnboardingStep>
    );
  }

  return (
    <OnboardingStep
      step={8}
      title="Your plan is ready"
      analyticsStep="plan_ready"
      description={plan.race
        ? `${plan.total_weeks} week${plan.total_weeks === 1 ? '' : 's'} to ${plan.race.event_name}.`
        : `A ${plan.total_weeks}-week block, starting today.`}
      // To the trial offer, not Today: the plan is built and shown first, then
      // starting it is what the subscription is for.
      onContinue={() => router.replace('/trial' as never)}
      continueLabel="Start training"
    >
      {plan.current_phase ? (
        <View style={{
          marginHorizontal: space.gutter, marginBottom: 22,
          backgroundColor: color.tint, borderWidth: 1, borderColor: color.tintBorder,
          paddingHorizontal: 13, paddingVertical: 14,
        }}>
          <Label tone="redDark" size="sm" style={{ paddingBottom: 6 }}>Starting phase</Label>
          <Text style={[t.h3, { color: color.ink, paddingBottom: 4 }]}>
            {PHASE_LABEL[plan.current_phase.phase_type] ?? plan.current_phase.phase_type}
          </Text>
          <Text style={[t.bodySm, { color: color.redDeep }]}>
            {PHASE_MEANING[plan.current_phase.phase_type]
              ?? `Week ${plan.current_phase.week} of ${plan.current_phase.total_weeks} in this phase.`}
          </Text>
          <Text style={[t.meta, { color: color.redDeep, paddingTop: 4 }]}>
            {`Week ${plan.current_phase.week} of ${plan.current_phase.total_weeks} in this phase.`}
          </Text>
        </View>
      ) : null}

      <Label tone="ink" style={{ paddingHorizontal: space.gutter, paddingBottom: 10 }}>
        This week asks for
      </Label>
      <Summary
        rows={plan.first_week_stimuli.map(s => [
          stimulusLabel(s.stimulus_type),
          `${s.target_exposures}×`,
        ])}
      />

      <Label tone="ink" style={{
        paddingHorizontal: space.gutter, paddingTop: 18, paddingBottom: 10,
      }}>
        The shape of it
      </Label>
      <Summary
        rows={plan.phases.map(p => [
          PHASE_LABEL[p.phase_type] ?? p.phase_type,
          `${p.weeks} week${p.weeks === 1 ? '' : 's'}`,
        ])}
      />
    </OnboardingStep>
  );
}

/** Key/value rows on hairline separators — the app's standard list idiom. */
function Summary({ rows }: { rows: [string, string][] }) {
  return (
    <View>
      <Rule faint />
      {rows.map(([k, v]) => (
        <View key={k}>
          <View style={{
            flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
            paddingHorizontal: space.gutter, paddingVertical: 13,
          }}>
            <Text style={[t.bodySm, { color: color.muted2 }]}>{k}</Text>
            <Text style={[t.rowTitle, { color: color.ink, textTransform: 'capitalize' }]}>{v}</Text>
          </View>
          <Rule faint />
        </View>
      ))}
    </View>
  );
}
