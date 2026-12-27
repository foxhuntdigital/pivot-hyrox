/**
 * Running is paused for pain (docs/running-coach.md, "Pain and substitutions").
 *
 * The week's runs are easy low-impact work until the athlete says they are
 * pain-free. Pivot does not diagnose: the card asks, and points to a
 * professional if the pain continues.
 */
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { color, space, type as t } from '@/theme/tokens';
import { useApp } from '@/state/store';
import { resumeRunTracks } from '@/data/weekRepo';

export function RunPausedCard() {
  const { refreshToday } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resume = async () => {
    setBusy(true);
    setError(null);
    try {
      await resumeRunTracks();
      refreshToday();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not resume your runs just now.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{
      marginHorizontal: space.gutter, marginTop: 14,
      paddingHorizontal: 13, paddingVertical: 12, gap: 10,
      backgroundColor: color.mist, borderWidth: 1, borderColor: color.mistEdge,
    }}>
      <View style={{ gap: 2 }}>
        <Text style={[t.rowTitle, { color: color.ink }]}>Hard running is paused</Text>
        <Text style={[t.bodySm, { color: color.muted2 }]}>
          You reported pain after a run, so this week's runs are easy low-impact work. When you are pain-free, your runs pick up one step lower, starting with an easy run. If the pain continues or affects how you walk, see a professional.
        </Text>
      </View>
      <Pressable
        onPress={busy ? undefined : resume}
        accessibilityRole="button"
        style={({ pressed }) => ({
          alignSelf: 'flex-start', paddingHorizontal: 14, paddingVertical: 10,
          backgroundColor: pressed ? color.hover : color.ink, opacity: busy ? 0.6 : 1,
        })}
      >
        <Text style={[t.rowTitle, { color: color.paper }]}>I'm pain-free</Text>
      </Pressable>
      {error ? <Text style={[t.bodySm, { color: color.redDeep }]}>{error}</Text> : null}
    </View>
  );
}
