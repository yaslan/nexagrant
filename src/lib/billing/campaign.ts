import { NO_DISCOUNT_TIER } from './catalog';

/**
 * NG-662: true only when a campaign discount applies. With no campaign the server answers the "NONE"
 * tier at 0%; that is list price, so no campaign code or "discount applied" line may be shown.
 * Display only: prices, discounts and totals come from the server and are not touched by this check.
 */
export function hasCampaign<T extends { code: string; percentOff: number }>(tier: T | undefined | null): tier is T {
  return tier !== undefined && tier !== null && tier.percentOff > 0 && tier.code !== NO_DISCOUNT_TIER.code;
}
