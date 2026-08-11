import { useEffect, useState } from 'react';

/**
 * A deliberately tiny router.
 *
 * This app has six fixed screens and never navigates to a user-supplied URL,
 * so a routing library would add dependency surface (and a stream of
 * open-redirect advisories) for no benefit. Routes are a closed set — anything
 * unrecognized falls back to the dashboard, so a hand-typed URL can never
 * navigate somewhere unexpected.
 */
export const ROUTES = ['dashboard', 'add', 'ledger', 'budget', 'accounts', 'settings', 'sync', 'categories', 'rules'] as const;

export type Route = (typeof ROUTES)[number];

function currentRoute(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0] ?? '';
  return (ROUTES as readonly string[]).includes(raw) ? (raw as Route) : 'dashboard';
}

/**
 * Navigate, optionally carrying filters — e.g. navigate('ledger', { account: id })
 * to open the ledger showing one account's transactions.
 */
export function navigate(route: Route, params?: Record<string, string>): void {
  const query = params && Object.keys(params).length
    ? '?' + new URLSearchParams(params).toString()
    : '';
  window.location.hash = `#/${route}${query}`;
}

/** Reads a filter from the current hash, e.g. `#/ledger?account=abc`. */
export function useRouteParam(key: string): string | null {
  const read = () => {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const q = raw.indexOf('?');
    if (q === -1) return null;
    return new URLSearchParams(raw.slice(q + 1)).get(key);
  };

  const [value, setValue] = useState<string | null>(read);

  useEffect(() => {
    const onChange = () => setValue(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, [key]);

  return value;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(currentRoute);

  useEffect(() => {
    const onChange = () => setRoute(currentRoute());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  return route;
}
