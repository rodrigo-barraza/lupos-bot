// ============================================================
// queryNumbers — whole numbers out of a query string
// ============================================================
// A look-back or a limit reaches the archive's queries as it is: "abc"
// would become an invalid date and match nothing, "-1" would slice off
// one word instead of limiting them.
// ============================================================

import type { Request } from "express";
import type { Lookback } from "#root/commands/utility/commandUtils.ts";

/** `value` as a positive whole number no larger than `max`, else `fallback`. */
export function positiveWholeNumber(
  value: unknown,
  { fallback, max }: { fallback: number; max: number },
): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed > 0 ? Math.min(parsed, max) : fallback;
}

/** The years/months/days of a stats request; 0 for each one not given. */
export function readLookback(query: Request["query"]): Lookback {
  return {
    years: positiveWholeNumber(query.years, { fallback: 0, max: 100 }),
    months: positiveWholeNumber(query.months, { fallback: 0, max: 1_200 }),
    days: positiveWholeNumber(query.days, { fallback: 0, max: 36_500 }),
  };
}
