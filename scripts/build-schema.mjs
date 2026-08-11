/**
 * Concatenates every migration into supabase/schema.sql — a single file a new
 * installer can paste into the Supabase SQL editor once, instead of opening
 * thirteen files in the right order and hoping they didn't skip one.
 *
 * Migrations remain the source of truth: this is generated, never edited, and
 * CI fails if it's stale.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'supabase', 'migrations');

/**
 * Scheduled sync is opt-in: it needs the pg_cron and pg_net extensions enabled
 * and a project-specific URL and secret filled in by hand. Bundling it here
 * would install a cron job pointing at a placeholder on every fresh setup, so
 * it stays a separate step — see docs/SELF_HOSTING.md §7.
 */
const OPTIONAL = new Set(['0007_scheduled_sync.sql']);

const files = readdirSync(dir)
  .filter((f) => /^\d{4}_.*\.sql$/.test(f) && !OPTIONAL.has(f))
  .sort();

if (files.length === 0) {
  console.error('No migrations found — refusing to write an empty schema.');
  process.exit(1);
}

const parts = [
  `-- ============================================================================
-- schema.sql — the complete database, for a fresh install.
--
-- GENERATED FILE. Do not edit; edit the migrations and run:
--     npm run build:schema
--
-- Paste the whole thing into the Supabase SQL editor and press Run. It creates
-- every table, view, function, policy, and trigger the app needs.
--
-- Upgrading an existing instance instead? Do NOT run this. Apply the files in
-- supabase/migrations/ in order, from wherever you left off.
--
-- Built from ${files.length} migrations: ${files[0]} … ${files[files.length - 1]}
-- ============================================================================

`,
];

for (const f of files) {
  const sql = readFileSync(join(dir, f), 'utf8').trimEnd();
  parts.push(
    `\n-- ${'='.repeat(74)}\n-- ${f}\n-- ${'='.repeat(74)}\n\n${sql}\n`,
  );
}

const out = join(root, 'supabase', 'schema.sql');
writeFileSync(out, parts.join('\n'));
console.log(`schema.sql ← ${files.length} migrations (${files.join(', ')})`);
