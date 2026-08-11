import { useEffect, useState } from 'react';
import { supabase } from './supabase';

interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
}

/**
 * Loads async data, re-running whenever `deps` change. Ignores results from
 * superseded runs so a slow request can't overwrite a newer one.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): AsyncState<T> {
  const [state, setState] = useState<AsyncState<T>>({ data: null, error: null, loading: true });

  useEffect(() => {
    let active = true;
    setState((s) => ({ ...s, loading: true, error: null }));

    /**
     * A token whose issued-at is a moment ahead of the server is rejected as
     * "JWT issued at future" and stays broken until refreshed — the user just
     * sees a screen fail for no visible reason. Refresh once and retry rather
     * than showing them a cryptic error they can do nothing about.
     */
    const isStaleToken = (message: string) =>
      /jwt|token is expired|issued at future/i.test(message);

    const attempt = (retry: boolean): void => {
      fn().then(
        (data) => { if (active) setState({ data, error: null, loading: false }); },
        async (err: unknown) => {
          if (!active) return;
          const message = err instanceof Error ? err.message : 'Could not load data.';

          if (retry && isStaleToken(message)) {
            const { error } = await supabase.auth.refreshSession();
            if (!error && active) { attempt(false); return; }
          }

          setState({ data: null, error: message, loading: false });
        },
      );
    };

    attempt(true);

    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return state;
}
