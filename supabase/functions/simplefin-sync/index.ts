/**
 * SimpleFIN sync — Supabase Edge Function (Deno).
 *
 * Two actions:
 *   { action: 'claim', setup_token } — one-time exchange of a setup token for a
 *      long-lived access URL, stored where the browser can never read it.
 *   { action: 'sync' }               — pull accounts and transactions.
 *
 * This runs with the service-role key, which bypasses row-level security. That
 * is the whole reason it exists: `sync_credentials` is deliberately unreadable
 * by any client. Everything here therefore scopes every query by an explicit
 * user_id derived from the caller's JWT — never trust an id from the body.
 *
 * Deploy:  supabase functions deploy simplefin-sync
 */
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  decodeSetupToken, mapTransaction, matchRule,
  type SimpleFinResponse,
} from '../_shared/simplefin.ts';
import {
  planTransfer, PAIR_WINDOW_DAYS,
  type TransferRuleLike, type TxLike,
} from '../_shared/transfers.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });

/**
 * Constant-time string compare. A plain `===` returns as soon as it hits a
 * differing byte, so response time leaks how much of the secret was correct —
 * enough to recover it character by character over many requests.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  // Always compare the same number of bytes, whatever the lengths.
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * How far back to ask SimpleFIN for transactions — on EVERY run, not just the
 * first.
 *
 * The previous design walked a small window forward from the last sync, which
 * lost transactions in two ways:
 *
 *   * The window started at a *timestamp*. Syncing at 8pm meant the window
 *     opened at 8pm three days earlier, silently missing anything posted
 *     earlier that day. (Observed: Citi purchases posted on the 2nd were
 *     invisible to a sync on the 5th.)
 *   * Accounts mapped after the first sync had already been passed by. Nothing
 *     ever went back for them.
 *
 * A fixed 30-day window costs nothing to re-request — the unique index on
 * (sync_account_id, external_id) recognises anything already imported and
 * skips it — and it means a missed day, a broken connection, or a late mapping
 * self-heals on the next run instead of losing data permanently.
 */
const LOOKBACK_DAYS = 30;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST required' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) return json({ error: 'Function is misconfigured.' }, 500);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: { action?: string; setup_token?: string; user_id?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Expected a JSON body.' }, 400);
  }

  // Two ways in.
  //
  // 1. A signed-in user, identified from their JWT — the body never says who
  //    they are, so a caller can only ever act as themselves.
  // 2. The scheduler, proving itself with a shared secret. Only then is a
  //    user_id in the body honoured, because only the database sends it.
  //
  // The secret is compared in constant time so a timing side channel can't be
  // used to discover it one character at a time.
  const cronSecret = Deno.env.get('CRON_SECRET');
  const presented = req.headers.get('x-cron-secret');
  const isCron = Boolean(
    cronSecret && presented && timingSafeEqual(cronSecret, presented),
  );

  let userId: string;
  if (isCron) {
    if (!body.user_id) return json({ error: 'Scheduled call needs a user_id.' }, 400);
    userId = body.user_id;
  } else {
    const authHeader = req.headers.get('Authorization') ?? '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) return json({ error: 'Not authenticated.' }, 401);

    const { data: userData, error: userError } = await admin.auth.getUser(jwt);
    if (userError || !userData?.user) return json({ error: 'Not authenticated.' }, 401);
    userId = userData.user.id;

    // A user JWT can never claim to be someone else, even by asking nicely.
    if (body.user_id && body.user_id !== userId) {
      return json({ error: 'Not authorized for that user.' }, 403);
    }
  }

  try {
    if (body.action === 'claim') {
      return json(await claim(admin, userId, body.setup_token ?? ''));
    }
    if (body.action === 'sync') {
      return json(await sync(admin, userId));
    }
    if (body.action === 'diagnose') {
      return json(await diagnose(admin, userId));
    }
    return json({ error: "action must be 'claim', 'sync' or 'diagnose'." }, 400);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected error.';
    return json({ error: message }, 400);
  }
});

/**
 * Exchange a setup token for an access URL. SimpleFIN accepts the claim exactly
 * once, so a failure after a successful POST would strand the user — the token
 * is therefore stored immediately, before anything else can throw.
 */
async function claim(admin: SupabaseClient, userId: string, setupToken: string) {
  const claimUrl = decodeSetupToken(setupToken);

  const res = await fetch(claimUrl, { method: 'POST' });
  if (!res.ok) {
    throw new Error(
      res.status === 403
        ? 'That setup token was already used. Generate a new one in SimpleFIN.'
        : `SimpleFIN rejected the setup token (HTTP ${res.status}).`,
    );
  }

  const accessUrl = (await res.text()).trim();
  if (!/^https:\/\//i.test(accessUrl)) {
    throw new Error('SimpleFIN returned an unexpected response to the claim.');
  }

  const { data, error } = await admin.rpc('save_sync_credentials_admin', {
    p_user_id: userId,
    p_access_url: accessUrl,
  });
  if (error) throw new Error(`Could not save the connection: ${error.message}`);

  return { connection_id: data, connected: true };
}

async function sync(admin: SupabaseClient, userId: string) {
  const { data: connection } = await admin
    .from('sync_connections')
    .select('id')
    .eq('user_id', userId)
    .eq('provider', 'simplefin')
    .maybeSingle();

  if (!connection) throw new Error('No bank connection yet. Connect SimpleFIN first.');

  const { data: cred } = await admin
    .from('sync_credentials')
    .select('access_url')
    .eq('connection_id', connection.id)
    .maybeSingle();

  if (!cred?.access_url) throw new Error('Connection has no stored token. Reconnect SimpleFIN.');

  const { data: run } = await admin
    .from('sync_runs')
    .insert({ user_id: userId, connection_id: connection.id, status: 'running' })
    .select('id')
    .single();

  try {
    const result = await pull(admin, userId, connection.id, cred.access_url);

    await admin.from('sync_runs').update({
      status: 'success',
      finished_at: new Date().toISOString(),
      imported_count: result.imported,
      skipped_count: result.skipped,
    }).eq('id', run!.id);

    await admin.from('sync_connections').update({
      last_synced_at: new Date().toISOString(),
      status: 'active',
      last_error: null,
    }).eq('id', connection.id);

    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sync failed.';
    await admin.from('sync_runs').update({
      status: 'error', finished_at: new Date().toISOString(), error_message: message,
    }).eq('id', run!.id);
    await admin.from('sync_connections').update({
      status: 'error', last_error: message,
    }).eq('id', connection.id);
    throw err;
  }
}

async function pull(
  admin: SupabaseClient,
  userId: string,
  connectionId: string,
  accessUrl: string,
) {
  // Always the same generous window, measured from the START of the day so a
  // sync at 8pm still covers everything posted that morning.
  const midnightToday = new Date();
  midnightToday.setUTCHours(0, 0, 0, 0);
  const since = Math.floor(midnightToday.getTime() / 1000) - LOOKBACK_DAYS * 86400;

  const url = `${accessUrl.replace(/\/$/, '')}/accounts?start-date=${since}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      res.status === 403
        ? 'SimpleFIN rejected the stored token. Reconnect the bank.'
        : `SimpleFIN returned HTTP ${res.status}.`,
    );
  }

  const payload = (await res.json()) as SimpleFinResponse;
  const providerErrors = payload.errors ?? [];
  const accounts = payload.accounts ?? [];

  // Reference data, fetched once rather than per transaction.
  const [
    { data: categories }, { data: rules }, { data: accountRows },
    { data: transferRules }, { data: syncedAccountRows },
  ] = await Promise.all([
    admin.from('categories').select('id, name, kind').eq('user_id', userId),
    admin.from('merchant_rules')
      .select('match_text, category_id, account_id, direction, transaction_type')
      .eq('user_id', userId),
    admin.from('accounts').select('id, kind').eq('user_id', userId),
    admin.from('transfer_rules')
      .select('id, trigger_account_id, trigger_direction, counterpart_account_id, match_text, min_amount_cents')
      .eq('user_id', userId).eq('active', true),
    // Which accounts a bank already reports on. An account with its own feed
    // will describe its side of a transfer itself; one without never will.
    admin.from('sync_accounts')
      .select('account_id').eq('user_id', userId).eq('ignored', false)
      .not('account_id', 'is', null),
  ]);

  const syncedAccountIds = new Set(
    (syncedAccountRows ?? []).map((r) => r.account_id as string),
  );

  const liabilityKinds = new Set(['credit_card', 'loan']);
  const accountKind = new Map((accountRows ?? []).map((a) => [a.id, a.kind as string]));

  const fallbackExpense = categories?.find((c) => c.name === 'Uncategorized')?.id;
  const fallbackIncome =
    categories?.find((c) => c.name === 'Other Income')?.id ?? fallbackExpense;
  if (!fallbackExpense) throw new Error('Missing the Uncategorized category — run migration 0002.');

  const incomeCategoryIds = new Set(
    (categories ?? []).filter((c) => c.kind === 'income').map((c) => c.id),
  );

  let imported = 0;
  let skipped = 0;
  let unlinked = 0;
  // Collected across all accounts, because pairing the two halves of a transfer
  // needs to see rows imported for a different account in this same run.
  const freshlyImported: TxLike[] = [];

  for (const account of accounts) {
    if (!account?.id) continue;

    const balanceCents = account.balance
      ? Math.round(Number(account.balance) * 100)
      : null;

    // Record the provider account. account_id stays whatever it already was —
    // this must never clobber a mapping the user set.
    const { data: syncAccount } = await admin
      .from('sync_accounts')
      .upsert({
        user_id: userId,
        connection_id: connectionId,
        external_id: account.id,
        external_name: account.name ?? null,
        external_org: account.org?.name ?? null,
        reported_balance_cents: Number.isFinite(balanceCents) ? balanceCents : null,
        reported_at: account['balance-date']
          ? new Date(account['balance-date'] * 1000).toISOString()
          : null,
      }, { onConflict: 'connection_id,external_id' })
      .select('id, account_id, ignored')
      .single();

    // Unmapped or muted: we know it exists, but importing would guess which of
    // the user's accounts it belongs to. Wait for them to say.
    if (!syncAccount || syncAccount.ignored || !syncAccount.account_id) {
      if (syncAccount && !syncAccount.ignored && !syncAccount.account_id) unlinked++;
      continue;
    }

    const mapped = (account.transactions ?? [])
      .map(mapTransaction)
      .filter((t): t is NonNullable<typeof t> => t !== null);
    if (mapped.length === 0) continue;

    // Dedupe against what's already imported. The unique index is the backstop;
    // this keeps the skipped count honest and avoids failed inserts.
    const { data: existing } = await admin
      .from('transactions')
      .select('external_id')
      .eq('sync_account_id', syncAccount.id)
      .in('external_id', mapped.map((t) => t.external_id));

    const seen = new Set((existing ?? []).map((e) => e.external_id));
    const fresh = mapped.filter((t) => !seen.has(t.external_id));
    skipped += mapped.length - fresh.length;
    if (fresh.length === 0) continue;

    const rows = fresh.map((t) => {
      // Scoped to the account being imported, so a rule Parker set for SoFi
      // cannot reclassify a lookalike description in BMO.
      const matched = matchRule(
        rules ?? [], t.description, syncAccount.account_id, t.amount_cents);
      const learned = matched?.category_id ?? null;

      /**
       * Money arriving is NOT assumed to be income.
       *
       * Parker: "dont count it as income unless its a paycheck." A payment to a
       * credit card, a refund, or a transfer between his own accounts all
       * arrive as positive amounts, and calling them income inflates what the
       * budget thinks he earned — nearly $1,000 of card payments in his data
       * alone.
       *
       * So an incoming amount is only income when a merchant rule he taught the
       * app maps it to an income category. Everything else imports as an
       * ADJUSTMENT: it moves the account balance (which is real) without
       * claiming to be earnings or spending. He can promote a genuine paycheck
       * while confirming, and the rule learned from that decision classifies
       * the next one automatically.
       */
      // A rule the user set outright decides the type; otherwise money in is
      // an adjustment until they say otherwise. This reads the type off the
      // rule that actually matched — looking it up by category picked the wrong
      // rule whenever two rules shared one.
      const ruledType = matched?.transaction_type ?? undefined;

      const learnedIsIncome = Boolean(learned && incomeCategoryIds.has(learned));
      const effectiveType: 'expense' | 'income' | 'adjustment' =
        t.type === 'expense'
          ? 'expense'
          : ruledType === 'income' || (ruledType === undefined && learnedIsIncome)
            ? 'income'
            : 'adjustment';

      const usable = learned && (effectiveType === 'income') === learnedIsIncome;

      return {
        user_id: userId,
        account_id: syncAccount.account_id,
        // Adjustments carry no category — the database enforces it, and a
        // balance correction genuinely belongs to no budget line.
        category_id: effectiveType === 'adjustment'
          ? null
          : (usable ? learned : (effectiveType === 'income' ? fallbackIncome : fallbackExpense)),
        type: effectiveType,
        amount_cents: t.amount_cents,
        occurred_on: t.occurred_on,
        description: t.description,
        is_pending: t.is_pending,
        source: 'imported',
        sync_account_id: syncAccount.id,
        external_id: t.external_id,
        // confirmed_at is left null on purpose: nothing the app produced counts
        // toward balances or budgets until the user approves it
        // (docs/SPEC.md — "nothing counts until confirmed").
      };
    });

    const { data: inserted, error } = await admin
      .from('transactions')
      .insert(rows)
      .select('id, account_id, amount_cents, occurred_on, description, transfer_group_id');
    if (error) throw new Error(`Import failed: ${error.message}`);
    imported += inserted?.length ?? rows.length;
    freshlyImported.push(...(inserted ?? []) as TxLike[]);
  }

  const transfersLinked = await applyTransferRules(
    admin, userId, freshlyImported,
    (transferRules ?? []) as TransferRuleLike[], syncedAccountIds,
  );

  return {
    imported,
    skipped,
    transfers_linked: transfersLinked,
    unlinked_accounts: unlinked,
    provider_errors: providerErrors,
    accounts_seen: accounts.length,
  };
}

/**
 * Turns card payments into transfers, per the user's transfer rules.
 *
 * Runs after the import rather than inline, because pairing needs to see the
 * counterpart account's transactions — which may have arrived in this same
 * sync, on an account processed earlier or later.
 *
 * Returns how many transfers were formed.
 */
async function applyTransferRules(
  admin: SupabaseClient,
  userId: string,
  imported: TxLike[],
  transferRules: TransferRuleLike[],
  syncedAccountIds: Set<string>,
): Promise<number> {
  if (transferRules.length === 0 || imported.length === 0) return 0;

  // Only the accounts a rule could actually point at, and only recently —
  // pairing never reaches back further than the window allows.
  const counterpartIds = [...new Set(transferRules.map((r) => r.counterpart_account_id))];
  const oldest = imported.reduce((min, t) => (t.occurred_on < min ? t.occurred_on : min),
                                 imported[0].occurred_on);
  const from = new Date(new Date(oldest + 'T00:00:00Z').getTime()
                        - PAIR_WINDOW_DAYS * 86_400_000)
    .toISOString().slice(0, 10);

  const { data: candidateRows } = await admin
    .from('transactions')
    .select('id, account_id, amount_cents, occurred_on, description, transfer_group_id')
    .eq('user_id', userId)
    .in('account_id', counterpartIds)
    .gte('occurred_on', from);

  // Mutated as we go, so two imports can't both claim the same counterpart.
  const candidates = (candidateRows ?? []) as TxLike[];
  let linked = 0;

  for (const tx of imported) {
    const plan = planTransfer(transferRules, tx, candidates,
                              (id) => syncedAccountIds.has(id));
    if (plan.action === 'none') continue;

    const groupId = crypto.randomUUID();

    // The imported side becomes a transfer: no category, never spending.
    const { error: triggerErr } = await admin.from('transactions')
      .update({ type: 'transfer', category_id: null, transfer_group_id: groupId })
      .eq('id', tx.id);
    if (triggerErr) continue;

    if (plan.action === 'pair') {
      const { error } = await admin.from('transactions')
        .update({ type: 'transfer', category_id: null, transfer_group_id: groupId })
        .eq('id', plan.counterpartId);
      if (!error) {
        // Claimed — nothing else may pair with it.
        const claimed = candidates.find((c) => c.id === plan.counterpartId);
        if (claimed) claimed.transfer_group_id = groupId;
        linked++;
      }
      continue;
    }

    // Nothing will ever report the other side, so write it. 'derived' and
    // unconfirmed, like everything the app invents.
    const { data: created } = await admin.from('transactions').insert({
      user_id: userId,
      account_id: plan.rule.counterpart_account_id,
      category_id: null,
      type: 'transfer',
      amount_cents: -tx.amount_cents,
      occurred_on: tx.occurred_on,
      description: tx.description,
      transfer_group_id: groupId,
      source: 'derived',
    }).select('id, account_id, amount_cents, occurred_on, description, transfer_group_id');

    if (created?.[0]) candidates.push(created[0] as TxLike);
    linked++;
  }

  return linked;
}

/**
 * Read-only: shows exactly what SimpleFIN reports, grouped by THEIR account,
 * without importing anything.
 *
 * Written to answer one question with evidence rather than inference — when a
 * transaction shows up against the wrong account, is the provider attributing
 * it that way, or is our import misfiling it? Those have different fixes and
 * guessing wastes everyone's time.
 */
async function diagnose(admin: SupabaseClient, userId: string) {
  const { data: connection } = await admin
    .from('sync_connections').select('id')
    .eq('user_id', userId).eq('provider', 'simplefin').maybeSingle();
  if (!connection) throw new Error('No bank connection.');

  const { data: cred } = await admin
    .from('sync_credentials').select('access_url')
    .eq('connection_id', connection.id).maybeSingle();
  if (!cred?.access_url) throw new Error('No stored token.');

  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const since = Math.floor(midnight.getTime() / 1000) - LOOKBACK_DAYS * 86400;

  const res = await fetch(`${cred.access_url.replace(/\/$/, '')}/accounts?start-date=${since}`);
  if (!res.ok) throw new Error(`SimpleFIN returned HTTP ${res.status}.`);
  const payload = (await res.json()) as SimpleFinResponse;

  return {
    errors: payload.errors ?? [],
    accounts: (payload.accounts ?? []).map((a) => ({
      provider_account_id: a.id,
      name: a.name,
      org: a.org?.name,
      balance: a.balance,
      balance_date: a['balance-date']
        ? new Date(a['balance-date'] * 1000).toISOString()
        : null,
      transaction_count: (a.transactions ?? []).length,
      transactions: (a.transactions ?? []).map((t) => ({
        posted: t.posted ? new Date(t.posted * 1000).toISOString().slice(0, 10) : null,
        amount: t.amount,
        description: (t.payee || t.description || t.memo || '').slice(0, 48),
      })),
    })),
  };
}
