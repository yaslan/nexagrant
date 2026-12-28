/**
 * What a tenant's platform plan (`Subscription`: Stripe, contract, pilot or an internal
 * assignment) opens behind the NexaGrant plan gate (NG-639).
 *
 * Every tenant gets an `NgSubscription` trial row at registration, so the gate used to answer
 * from that row alone: once the trial ran out, a tenant paying for Pro, or put on Ultra by a
 * platform admin, was refused as a free one. The gate now also asks `getEntitlements`, the one
 * reader of the platform plan, so every source of a plan goes through the same path.
 *
 * What the pricing page sells decides the rule, stated on entitlements and not on plan names:
 *   - call search, and the API's call list (`call_api`, NG-657): every live plan above Discover
 *     ("Açık çağrı arama (SEDIA Live)", Basic and up);
 *   - partner search and similar projects: M1 granted in full (Pro and up, or the M1 add-on).
 *     The limited M1 of Discover, Basic and TTO Edition (FO-41) does not open them here;
 *   - AI writing: every live plan above Discover sells it by monthly credits, so the NexaGrant
 *     count of writings does not apply on top (usage.ts);
 *   - call-fit checks (M0, NG-629): three a month on the free plan, no limit on a paid one (owner
 *     decision), so a live plan above Discover opens them and lifts the NexaGrant count (usage.ts).
 *
 * Pure: no database.
 */
import { FALLBACK_PLAN_ID, type ModuleLimits } from '@/lib/billing/catalog';
import type { NgFeatureKey } from './features';

export interface PlatformEntitlement {
  planId: string;
  allowedModules: readonly string[];
  moduleLimits?: Readonly<Record<string, ModuleLimits>>;
}

/** The gated features a platform plan can open; any other feature is the NexaGrant plan's alone. */
export const PLATFORM_PLAN_FEATURES = [
  'call_search',
  // NG-657: the API's call list keeps the platform plan it had as `call_search` (above Discover).
  'call_api',
  'partner_search',
  'similar_projects',
  'eligibility_check',
] as const satisfies readonly NgFeatureKey[];

export function canPlatformPlanGrant(feature: NgFeatureKey): boolean {
  return (PLATFORM_PLAN_FEATURES as readonly NgFeatureKey[]).includes(feature);
}

/** A live platform plan above Discover meters AI by its credits (`CreditLedger`), not by a count. */
export function platformPlanMetersAi(entitlement: Pick<PlatformEntitlement, 'planId'>): boolean {
  return entitlement.planId !== FALLBACK_PLAN_ID;
}

export function platformPlanGrants(entitlement: PlatformEntitlement, feature: NgFeatureKey): boolean {
  switch (feature) {
    case 'call_search':
    case 'call_api':
    case 'eligibility_check':
      return entitlement.planId !== FALLBACK_PLAN_ID;
    case 'partner_search':
    case 'similar_projects':
      return entitlement.allowedModules.includes('M1') && !entitlement.moduleLimits?.M1;
    default:
      return false;
  }
}
