/**
 * Reads and writes public.athlete_goals (migration 0029).
 *
 * One row per athlete. RLS scopes every read to the caller, so the select needs
 * no filter. The write is an upsert keyed on the app user id, which is
 * `public.users.id`, not the auth uid: the policy compares against
 * `current_app_user_id()`, and the auth uid would fail its check
 * (`preferencesRepo` explains the same trap).
 */
import { supabase } from '@/lib/supabase';
import { postgrestError } from './postgrest';
import { NO_GOALS, type Goals } from './goals';

/** Null when there is no server to ask; `NO_GOALS` when nothing is set. */
export async function fetchGoals(): Promise<Goals | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('athlete_goals')
    .select('finish_seconds, run_pace_seconds_per_km, roxzone_seconds')
    .maybeSingle();
  if (error) throw postgrestError(error);
  if (!data) return NO_GOALS;
  return {
    finish_seconds: data.finish_seconds ?? null,
    run_pace_seconds_per_km: data.run_pace_seconds_per_km ?? null,
    roxzone_seconds: data.roxzone_seconds ?? null,
  };
}

/**
 * Saves the athlete's targets. Throws, unlike the best-effort profile writes:
 * the screen says "Saved" and closes, so a write that did not land has to say
 * so.
 */
export async function saveGoals(goals: Goals, raceId: string | null): Promise<void> {
  if (!supabase) throw new Error('Not signed in on this device.');
  const { data: user, error: userError } = await supabase.from('users').select('id').single();
  if (userError || !user) throw postgrestError(userError ?? { message: 'No account found.' });
  const { error } = await supabase.from('athlete_goals').upsert({
    user_id: user.id,
    race_id: raceId,
    finish_seconds: goals.finish_seconds,
    run_pace_seconds_per_km: goals.run_pace_seconds_per_km,
    roxzone_seconds: goals.roxzone_seconds,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' });
  if (error) throw postgrestError(error);
}
