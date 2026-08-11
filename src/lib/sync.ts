import { supabase } from './supabase';
import type { PendingSummary } from './types';

export interface SyncConnection {
  id: string;
  status: 'active' | 'error' | 'disabled';
  last_synced_at: string | null;
  last_error: string | null;
}

export interface SyncAccount {
  id: string;
  external_id: string;
  external_name: string | null;
  external_org: string | null;
  account_id: string | null;
  reported_balance_cents: number | null;
  ignored: boolean;
}

export interface SyncRun {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'success' | 'error';
  imported_count: number;
  skipped_count: number;
  error_message: string | null;
}

export interface SyncResult {
  imported: number;
  skipped: number;
  unlinked_accounts: number;
  provider_errors: string[];
  accounts_seen: number;
}

/**
 * Calls the Edge Function. The setup token goes straight to the server and is
 * exchanged there — it never lands in a database row the browser can read.
 */
async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('simplefin-sync', { body });

  if (error) {
    // The function returns a useful message in the body on 4xx; surface that
    // rather than the generic "Edge Function returned a non-2xx status code".
    const detail = (data as { error?: string } | null)?.error;
    throw new Error(detail || error.message);
  }
  if ((data as { error?: string })?.error) throw new Error((data as { error: string }).error);
  return data as T;
}

export async function connectBank(setupToken: string): Promise<{ connection_id: string }> {
  return invoke({ action: 'claim', setup_token: setupToken.trim() });
}

export async function runSync(): Promise<SyncResult> {
  return invoke({ action: 'sync' });
}

export async function getConnection(): Promise<SyncConnection | null> {
  const { data, error } = await supabase
    .from('sync_connections')
    .select('id, status, last_synced_at, last_error')
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

export async function getSyncAccounts(): Promise<SyncAccount[]> {
  const { data, error } = await supabase
    .from('sync_accounts')
    .select('id, external_id, external_name, external_org, account_id, reported_balance_cents, ignored')
    .order('external_name');
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function getRecentRuns(limit = 5): Promise<SyncRun[]> {
  const { data, error } = await supabase
    .from('sync_runs')
    .select('id, started_at, finished_at, status, imported_count, skipped_count, error_message')
    .order('started_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return data ?? [];
}

/**
 * Point a provider account at one of the user's accounts, or mute it.
 *
 * Also re-points transactions ALREADY imported under this provider account.
 * Without that, anything imported before the mapping was set (or under a
 * previous mapping) stays filed against the wrong account forever — which is
 * how two Citi purchases ended up counted against Discover, throwing that
 * account's monthly total out by exactly their sum.
 *
 * Returns how many transactions were moved, so the UI can say so.
 */
export async function mapSyncAccount(
  syncAccountId: string, accountId: string | null, ignored = false,
): Promise<number> {
  const { error } = await supabase
    .from('sync_accounts')
    .update({ account_id: accountId, ignored })
    .eq('id', syncAccountId);
  if (error) throw new Error(error.message);

  if (!accountId) return 0;

  const { data, error: moveError } = await supabase
    .from('transactions')
    .update({ account_id: accountId })
    .eq('sync_account_id', syncAccountId)
    .neq('account_id', accountId)
    .select('id');

  if (moveError) throw new Error(moveError.message);
  return data?.length ?? 0;
}

/** Count of transactions still awaiting confirmation. */
export async function getReviewCount(): Promise<number> {
  const { count, error } = await supabase
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .is('confirmed_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** The "$412.30 unconfirmed · 6 items" figures. Null when nothing is pending. */
export async function getPendingSummary(): Promise<PendingSummary | null> {
  const { data, error } = await supabase.from('pending_summary').select('*').maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Confirms a transaction, optionally correcting the category first.
 * Until this runs the row counts for nothing — not balances, not budgets.
 */
export async function approveTransaction(id: string, categoryId?: string): Promise<void> {
  if (categoryId) {
    const { error } = await supabase
      .from('transactions').update({ category_id: categoryId }).eq('id', id);
    if (error) throw new Error(error.message);
  }
  const { error } = await supabase.rpc('confirm_transactions', { p_ids: [id] });
  if (error) throw new Error(error.message);
}

/** Approve everything waiting, in one round trip. Returns how many. */
export async function approveAll(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { data, error } = await supabase.rpc('confirm_transactions', { p_ids: ids });
  if (error) throw new Error(error.message);
  return (data as number) ?? 0;
}
