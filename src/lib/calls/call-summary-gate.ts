import { aiCreditEntry } from '@/lib/billing/catalog';

/**
 * NG-628 Faz B: the draft AI summary of a call is generated only when its price is published.
 *
 * `M0:call-summary` is `pending-owner-approval` in the one credit table (src/lib/billing/catalog.ts),
 * so this is false until the owner approves the price. While false, the generate route refuses before
 * the topic read, the LLM call (src/lib/llm.ts) and any credit debit. Stored summaries stay readable.
 */
export function callSummaryEnabled(): boolean {
  return aiCreditEntry('M0', 'call-summary')?.approval === 'published';
}
