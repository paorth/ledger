/** Shown when the app hasn't been pointed at a Supabase project yet. */
export default function Setup() {
  return (
    <div className="center-screen">
      <div className="card auth-card">
        <span className="eyebrow">Setup needed</span>
        <h1 style={{ marginTop: '0.3rem' }}>Connect a database</h1>
        <p style={{ color: 'var(--muted)', fontSize: '0.88rem' }}>
          The app is built but isn't pointed at a Supabase project yet.
        </p>
        <ol style={{ color: 'var(--muted)', fontSize: '0.85rem', paddingLeft: '1.1rem', lineHeight: 1.7 }}>
          <li>Create a free project at <span className="mono">supabase.com</span></li>
          <li>Run <span className="mono">supabase/migrations/0001_init.sql</span> in its SQL editor</li>
          <li>Copy <span className="mono">.env.example</span> to <span className="mono">.env</span></li>
          <li>Fill in the project URL and anon key from Settings → API</li>
          <li>Restart the dev server</li>
        </ol>
      </div>
    </div>
  );
}
