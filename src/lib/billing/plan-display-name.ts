import { grantsFor } from '@/lib/billing/catalog';

/**
 * The name a tenant reads for its current plan (NG-702).
 *
 * The published `Plan` row's name comes first: it is the studio's word. A plan
 * that is no longer on the shopfront (TTO Edition) has no published price, so
 * the catalogue's grant name is the fallback. Null when neither knows the id;
 * the caller then says the name is unavailable rather than printing the raw id.
 */
export function planDisplayName(publishedName: string | null, planId: string): string | null {
  const fromPlanRow = publishedName?.trim();
  if (fromPlanRow) return fromPlanRow;
  const fromCatalogue = grantsFor(planId)?.name.trim();
  return fromCatalogue ? fromCatalogue : null;
}
