import { z } from 'zod';

/**
 * `YYYY-MM` with a real month (01–12). The one rule every monthly job uses to
 * accept a month from a payload or a CLI flag; `credits-monthly-grant.ts` keeps
 * its own inline copy of the same pattern.
 */
export const YearMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, {
  message: 'must look like YYYY-MM',
});

export function isYearMonth(value: unknown): value is string {
  return YearMonthSchema.safeParse(value).success;
}
