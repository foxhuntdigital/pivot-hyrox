/**
 * Your week and your running — the running coach inputs (migration 0031).
 *
 * Training days and doubles budget the week; current runs, the longest recent
 * run and races finished decide where the running tracks start. Every answer is
 * optional: one left blank is read as the planner's conservative default.
 */
import React from 'react';
import { useRouter } from 'expo-router';

import { OnboardingStep } from '@/components/onboarding';
import { RunningInputsForm } from '@/components/RunningInputsForm';
import { useOnboarding } from '@/state/onboarding';

export default function RunningScreen() {
  const router = useRouter();
  const { draft, update } = useOnboarding();

  return (
    <OnboardingStep
      step={6}
      title="Your week and your running"
      description="These set how many runs your week holds and where each one starts. Pivot lists the week's sessions; you choose the days."
      onBack={() => router.back()}
      onContinue={() => router.push('/preferences' as never)}
    >
      <RunningInputsForm
        value={draft.running}
        onChange={patch => update({ running: { ...draft.running, ...patch } })}
        loadCapacity={draft.load_capacity}
      />
    </OnboardingStep>
  );
}
