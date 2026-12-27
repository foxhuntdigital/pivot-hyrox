/**
 * The one-time running inputs prompt, for an athlete who onboarded before the
 * questions existed (migration 0031).
 *
 * Their plan already uses the defaults (5 training days, no doubles, 2 runs a
 * week), so this is a confirmation rather than a gate: "Looks right" saves the
 * defaults as their answers, and "Change" opens the Profile page. Either one
 * stamps `running_inputs_confirmed_at`, and the card does not come back.
 */
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';

import { color, space, type as t } from '@/theme/tokens';
import { useApp } from '@/state/store';
import { saveProfile } from '@/data/profileRepo';
import { confirmPatch, pickRunningInputs, runningInputsSummary } from '@/data/runningInputs';

export function RunningConfirmCard() {
  const router = useRouter();
  const { state, dispatch, refreshToday } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputs = pickRunningInputs(state.profile);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const patch = confirmPatch(inputs, state.profile.load_capacity, new Date());
      await saveProfile(patch);
      dispatch({ type: 'hydrate_profile', profile: { ...state.profile, ...patch } });
      refreshToday();
    } catch {
      setError('Could not save just now. Your plan is unchanged.');
    } finally {
      setBusy(false);
    }
  };

  const button = (label: string, onPress: () => void, primary: boolean) => (
    <Pressable
      onPress={busy ? undefined : onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        paddingHorizontal: 14, paddingVertical: 10,
        backgroundColor: primary ? color.ink : pressed ? color.hover : 'transparent',
        borderWidth: 1, borderColor: color.ink, opacity: busy ? 0.6 : 1,
      })}
    >
      <Text style={[t.rowTitle, { color: primary ? color.paper : color.ink }]}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={{
      marginHorizontal: space.gutter, marginTop: 14,
      paddingHorizontal: 13, paddingVertical: 12, gap: 10,
      backgroundColor: color.mist, borderWidth: 1, borderColor: color.mistEdge,
    }}>
      <View style={{ gap: 2 }}>
        <Text style={[t.rowTitle, { color: color.ink }]}>Is this your week?</Text>
        <Text style={[t.bodySm, { color: color.muted2 }]}>
          {`Your runs are planned for ${runningInputsSummary(inputs)}.`}
        </Text>
      </View>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {button('Looks right', confirm, true)}
        {button('Change', () => router.push('/settings/runs' as never), false)}
      </View>
      {error ? <Text style={[t.bodySm, { color: color.redDeep }]}>{error}</Text> : null}
    </View>
  );
}
