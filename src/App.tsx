import { useCallback, useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase, isConfigured, isRecoveryLink } from './lib/supabase';
import { forget, refreshStoredToken } from './lib/biometric';
import { ROUTES, navigate, useRoute, type Route } from './lib/router';
import Auth from './screens/Auth';
import Setup from './screens/Setup';
import SetPassword from './screens/SetPassword';
import Dashboard from './screens/Dashboard';
import QuickAdd from './screens/QuickAdd';
import Ledger from './screens/Ledger';
import Budget from './screens/Budget';
import Accounts from './screens/Accounts';
import Settings from './screens/Settings';
import Sync from './screens/Sync';
import Categories from './screens/Categories';
import Rules from './screens/Rules';
import Icon, { type IconName } from './components/Icon';

const NAV: { route: Route; label: string; icon: IconName }[] = [
  { route: 'dashboard', label: 'Overview', icon: 'home' },
  { route: 'add',       label: 'Add',      icon: 'plus' },
  { route: 'ledger',    label: 'Ledger',   icon: 'ledger' },
  { route: 'budget',    label: 'Budget',   icon: 'budget' },
  { route: 'accounts',  label: 'Accounts', icon: 'accounts' },
];

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  // Seeded from the URL so it survives the event race described in supabase.ts.
  const [recovering, setRecovering] = useState(isRecoveryLink);
  const route = useRoute();

  // Bumping this makes every screen refetch — used after a write so the
  // dashboard and budget reflect a transaction the moment it's saved.
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!isConfigured) { setLoading(false); return; }

    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setLoading(false);
    });

    const { data: sub } = supabase.auth.onAuthStateChange((event, next) => {
      setSession(next);
      // A recovery link SIGNS THE USER IN and fires this event — it does not
      // open a reset form by itself. Without handling it here, the link just
      // drops you on the dashboard and the password is never changed.
      if (event === 'PASSWORD_RECOVERY') setRecovering(true);

      // Supabase rotates the refresh token; the copy behind Face ID has to
      // follow it or unlocking works once and then fails days later.
      if (next?.refresh_token && (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN')) {
        void refreshStoredToken(next.refresh_token);
      }
      // Signing out on a device should not leave a usable session behind it.
      if (event === 'SIGNED_OUT') forget();
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  if (!isConfigured) return <Setup />;
  if (loading) return <div className="center-screen"><div className="spinner" /></div>;
  if (!session) return <Auth />;

  // Unskippable: the whole point of following the link was to set a password.
  if (recovering) {
    return <SetPassword mode="recovery" onDone={() => setRecovering(false)} />;
  }

  const userId = session.user.id;

  return (
    <div className="app">
      {route === 'dashboard' && <Dashboard userId={userId} version={version} />}
      {route === 'add'       && <QuickAdd userId={userId} onSaved={refresh} />}
      {route === 'ledger'    && <Ledger userId={userId} version={version} onChanged={refresh} />}
      {route === 'budget'    && <Budget userId={userId} version={version} onChanged={refresh} />}
      {route === 'accounts'  && <Accounts userId={userId} version={version} onChanged={refresh} />}
      {route === 'settings'  && <Settings session={session} />}
      {route === 'sync'      && <Sync userId={userId} version={version} onChanged={refresh} />}
      {route === 'categories' && <Categories userId={userId} version={version} onChanged={refresh} />}
      {route === 'rules'      && <Rules userId={userId} version={version} onChanged={refresh} />}

      <nav className="nav">
        {NAV.map((item) => (
          <button
            key={item.route}
            className={route === item.route ? 'active' : ''}
            onClick={() => navigate(item.route)}
            aria-current={route === item.route ? 'page' : undefined}
          >
            <Icon name={item.icon} className="glyph" />
            {item.label}
          </button>
        ))}
      </nav>
    </div>
  );
}

// Keep the route list honest: every route must be reachable or intentionally
// hidden (settings is reached from the dashboard header, not the tab bar).
const HIDDEN: Route[] = ['settings', 'sync', 'categories', 'rules'];
if (import.meta.env.DEV) {
  const covered = new Set([...NAV.map((n) => n.route), ...HIDDEN]);
  const missing = ROUTES.filter((r) => !covered.has(r));
  if (missing.length) console.warn('Unreachable routes:', missing);
}
