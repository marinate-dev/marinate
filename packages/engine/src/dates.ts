/**
 * Calendar-day helpers for YYYY-MM-DD strings.
 *
 * Pure: every function takes its dates as arguments and never reads the clock. The
 * CLI decides what "today" is and passes it in, which keeps reports reproducible.
 * Arithmetic runs in UTC so a date never shifts with the machine's time zone.
 */

const DAY_MS = 86_400_000;

function toUtcMs(date: string): number {
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
}

/** True for a real calendar date written YYYY-MM-DD (rejects 2026-02-30). */
export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = toUtcMs(value);
  return new Date(ms).toISOString().slice(0, 10) === value;
}

/** `date` plus `days` (negative to go back). */
export function addDays(date: string, days: number): string {
  return new Date(toUtcMs(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtcMs(to) - toUtcMs(from)) / DAY_MS);
}
