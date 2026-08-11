import { supabase } from './supabase';
import { humanizeDbError } from './db';
import type { Category } from './types';

/** One month's resolved plan — the four stages from docs/SPEC.md §3. */
export interface BudgetPlan {
  period_id: string;
  year: number;
  month: number;
  status: 'draft' | 'confirmed';
  income_basis: 'predicted' | 'actual' | 'greatest';
  predicted_income_cents: number;
  actual_income_cents: number;
  effective_income_cents: number;
  fixed_cents: number;
  goals_fixed_cents: number;
  pool_cents: number;
  tier1_cents: number;
  surplus_cents: number;
}

export interface ResolvedAllocation {
  allocation_id: string;
  period_id: string;
  category_id: string;
  category_name: string;
  color: string;
  mode: 'fixed' | 'percent_of_pool' | 'percent_of_surplus';
  percent_bps: number | null;
  resolved_cents: number;
}

export interface IncomeSource {
  id: string;
  name: string;
  weekly_estimate_cents: number;
  active: boolean;
}

export interface IncomeForecast {
  id: string;
  period_id: string;
  income_source_id: string;
  predicted_cents: number;
}

export interface SavingsGoal {
  id: string;
  name: string;
  target_cents: number;
  target_date: string | null;
  monthly_contribution_cents: number;
  funding_mode: 'fixed' | 'percent_of_surplus';
  surplus_percent_bps: number | null;
  status: string;
  color: string;
}

export interface GoalProgress {
  goal_id: string;
  name: string;
  target_cents: number;
  saved_cents: number;
  remaining_cents: number;
  progress_ratio: number;
  months_remaining: number | null;
}

export interface ResolvedGoalContribution {
  contribution_id: string;
  goal_id: string;
  goal_name: string;
  funding_mode: 'fixed' | 'percent_of_surplus';
  actual_cents: number;
  resolved_planned_cents: number;
}

function fail(error: { message: string } | null): void {
  if (error) throw new Error(humanizeDbError(error.message));
}

/**
 * Opens a month, creating it if needed and pre-filling from the last confirmed
 * one. Idempotent — safe to call on every visit, and it never touches a month
 * already confirmed.
 */
export async function openMonth(year: number, month: number): Promise<string> {
  const { data, error } = await supabase.rpc('start_month', { p_year: year, p_month: month });
  fail(error);
  return data as string;
}

export interface MonthData {
  plan: BudgetPlan;
  allocations: ResolvedAllocation[];
  categories: Category[];
  sources: IncomeSource[];
  forecasts: IncomeForecast[];
  goals: SavingsGoal[];
  progress: GoalProgress[];
  contributions: ResolvedGoalContribution[];
  spentByCategory: Record<string, number>;
  expectedSpare: number;
}

export async function getMonth(year: number, month: number): Promise<MonthData> {
  const periodId = await openMonth(year, month);

  const [plan, allocations, categories, sources, forecasts, goals, progress, contributions, profile, status] =
    await Promise.all([
      supabase.from('budget_plan').select('*').eq('period_id', periodId).single(),
      supabase.from('allocation_resolved').select('*').eq('period_id', periodId).order('category_name'),
      supabase.from('categories').select('*').eq('archived', false).order('sort_order'),
      supabase.from('income_sources').select('*').eq('active', true).order('name'),
      supabase.from('income_forecasts').select('*').eq('period_id', periodId),
      supabase.from('savings_goals').select('*').eq('status', 'active').order('sort_order'),
      supabase.from('goal_progress').select('*'),
      supabase.from('goal_contribution_resolved').select('*').eq('period_id', periodId),
      supabase.from('profiles').select('expected_spare_cents').single(),
      supabase.from('budget_status').select('category_id, spent_cents')
        .eq('year', year).eq('month', month),
    ]);

  for (const r of [plan, allocations, categories, sources, forecasts, goals, progress, contributions, profile, status]) {
    fail(r.error);
  }

  const spentByCategory: Record<string, number> = {};
  for (const row of (status.data ?? []) as { category_id: string; spent_cents: number }[]) {
    spentByCategory[row.category_id] = row.spent_cents;
  }

  return {
    plan: plan.data as BudgetPlan,
    allocations: (allocations.data ?? []) as ResolvedAllocation[],
    categories: (categories.data ?? []) as Category[],
    sources: (sources.data ?? []) as IncomeSource[],
    forecasts: (forecasts.data ?? []) as IncomeForecast[],
    goals: (goals.data ?? []) as SavingsGoal[],
    progress: (progress.data ?? []) as GoalProgress[],
    contributions: (contributions.data ?? []) as ResolvedGoalContribution[],
    spentByCategory,
    expectedSpare: (profile.data as { expected_spare_cents: number } | null)?.expected_spare_cents ?? 0,
  };
}

/** A fixed-dollar allocation: rent, utilities — taken off the top. */
export async function setFixed(
  userId: string, periodId: string, categoryId: string, amountCents: number,
): Promise<void> {
  const { error } = await supabase.from('budget_allocations').upsert(
    {
      user_id: userId, period_id: periodId, category_id: categoryId,
      amount_cents: amountCents, mode: 'fixed', percent_bps: null,
    },
    { onConflict: 'period_id,category_id' },
  );
  fail(error);
}

/** A percentage allocation, of either the pool or the surplus. */
export async function setPercent(
  userId: string, periodId: string, categoryId: string,
  mode: 'percent_of_pool' | 'percent_of_surplus', percentBps: number,
): Promise<void> {
  const { error } = await supabase.from('budget_allocations').upsert(
    {
      user_id: userId, period_id: periodId, category_id: categoryId,
      amount_cents: 0, mode, percent_bps: percentBps,
    },
    { onConflict: 'period_id,category_id' },
  );
  fail(error);
}

export async function clearAllocation(periodId: string, categoryId: string): Promise<void> {
  const { error } = await supabase.from('budget_allocations').delete()
    .eq('period_id', periodId).eq('category_id', categoryId);
  fail(error);
}

export async function setForecast(
  userId: string, periodId: string, sourceId: string, cents: number,
): Promise<void> {
  const { error } = await supabase.from('income_forecasts').upsert(
    { user_id: userId, period_id: periodId, income_source_id: sourceId, predicted_cents: cents },
    { onConflict: 'period_id,income_source_id' },
  );
  fail(error);
}

export async function setIncomeBasis(
  periodId: string, basis: 'predicted' | 'actual' | 'greatest',
): Promise<void> {
  const { error } = await supabase.from('budget_periods')
    .update({ income_basis: basis }).eq('id', periodId);
  fail(error);
}

/** Locks the month as the plan of record. */
export async function confirmMonth(periodId: string): Promise<void> {
  const { error } = await supabase.rpc('confirm_month', { p_period_id: periodId });
  fail(error);
}

export async function addIncomeSource(
  userId: string, name: string, weeklyEstimateCents: number,
): Promise<void> {
  const { error } = await supabase.from('income_sources')
    .insert({ user_id: userId, name: name.trim(), weekly_estimate_cents: weeklyEstimateCents });
  fail(error);
}

export async function setGoalContribution(contributionId: string, plannedCents: number): Promise<void> {
  const { error } = await supabase.from('goal_contributions')
    .update({ planned_cents: plannedCents }).eq('id', contributionId);
  fail(error);
}

/** Month-end: what actually went in, which may differ from the plan. */
export async function setGoalActual(contributionId: string, actualCents: number): Promise<void> {
  const { error } = await supabase.from('goal_contributions')
    .update({ actual_cents: actualCents }).eq('id', contributionId);
  fail(error);
}

export interface GoalInput {
  name: string;
  targetCents: number;
  targetDate: string | null;
  fundingMode: 'fixed' | 'percent_of_surplus';
  monthlyContributionCents: number;
  surplusPercentBps: number | null;
}

export async function createGoal(userId: string, g: GoalInput): Promise<void> {
  const { error } = await supabase.from('savings_goals').insert({
    user_id: userId,
    name: g.name.trim(),
    target_cents: g.targetCents,
    target_date: g.targetDate,
    funding_mode: g.fundingMode,
    monthly_contribution_cents: g.fundingMode === 'fixed' ? g.monthlyContributionCents : 0,
    surplus_percent_bps: g.fundingMode === 'percent_of_surplus' ? g.surplusPercentBps : null,
  });
  fail(error);
}

export async function updateGoal(id: string, g: GoalInput): Promise<void> {
  const { error } = await supabase.from('savings_goals').update({
    name: g.name.trim(),
    target_cents: g.targetCents,
    target_date: g.targetDate,
    funding_mode: g.fundingMode,
    monthly_contribution_cents: g.fundingMode === 'fixed' ? g.monthlyContributionCents : 0,
    surplus_percent_bps: g.fundingMode === 'percent_of_surplus' ? g.surplusPercentBps : null,
  }).eq('id', id);
  fail(error);
}

export async function archiveGoal(id: string): Promise<void> {
  const { error } = await supabase.from('savings_goals')
    .update({ status: 'abandoned' }).eq('id', id);
  fail(error);
}
