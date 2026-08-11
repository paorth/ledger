/**
 * Money is integer cents, everywhere. See docs/SPEC.md §2 decision 5.
 *
 * Floats cannot represent 0.1 exactly, so `0.1 + 0.2 === 0.30000000000000004`.
 * In a ledger those errors accumulate until the books disagree with reality,
 * which is precisely the manual reconciliation this app exists to remove.
 */

/** Parse user input ("24.63", "$1,234", "-5") into cents. Null if unparseable. */
export function parseCents(input: string): number | null {
  const cleaned = input.replace(/[$,\s]/g, '').trim();
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  if (!/^-?\d*\.?\d*$/.test(cleaned)) return null;

  const negative = cleaned.startsWith('-');
  const [whole = '0', frac = ''] = cleaned.replace('-', '').split('.');

  // Pad/truncate to exactly 2 decimal places without going through a float.
  const cents = frac.length > 2 ? frac.slice(0, 2) : frac.padEnd(2, '0');

  const value = Number(whole) * 100 + Number(cents || '0');
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
});

/** 127993 → "$1,279.93". Negatives render as "-$1,279.93". */
export function formatCents(cents: number): string {
  return USD.format(cents / 100);
}

/** Same, but drops the cents when they're zero: 120000 → "$1,200". */
export function formatCentsCompact(cents: number): string {
  return cents % 100 === 0
    ? USD.format(cents / 100).replace('.00', '')
    : USD.format(cents / 100);
}

/** For editable inputs: 127993 → "1279.93" (no symbol, no grouping). */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
