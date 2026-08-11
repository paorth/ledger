import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * True when the app has been pointed at a Supabase project. When false the UI
 * shows setup instructions instead of a broken login screen — this is the
 * state a fresh clone starts in.
 */
export const isConfigured = Boolean(url && anonKey && !url.includes('your-project-ref'));

/**
 * True when this page load came from a password-recovery link.
 *
 * Read at module load, BEFORE createClient() below — because
 * `detectSessionInUrl` consumes and clears the URL fragment while the client
 * is being constructed, and it can emit PASSWORD_RECOVERY before any component
 * has subscribed to onAuthStateChange. Relying on that event alone is a race:
 * the link would silently just log you in, which is exactly the bug reported
 * on 2026-08-04. Capturing the flag here removes the timing dependency.
 */
export const isRecoveryLink = (() => {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash ?? '';
  const search = window.location.search ?? '';
  return /(^|[#&?])type=recovery(&|$)/.test(hash) || /(^|[&?])type=recovery(&|$)/.test(search);
})();

export const supabase = createClient(
  url ?? 'https://placeholder.supabase.co',
  anonKey ?? 'placeholder',
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  },
);
