import type { TenantTx } from '@/lib/db';

import { isAssigned } from './access';

/**
 * NG-441 (K-590184): the call catalogue is open to every EXPERT, assigned or not.
 *
 * A Call is shared reference data (no tenantId, the same row for every tenant), so reading it tells
 * an expert nothing about the tenant. What stays behind the assignment door is the tenant's own
 * data about that call: the eligibility setting and the expert's decision on its ExpertAssignment
 * row. Opportunities and panels are untouched: they still go through `isAssigned` /
 * `passesExpertOpportunityGate` (src/lib/expert-assignment/server/access.ts).
 *
 * Only the catalogue columns are selected (`CATALOG_CALL_SELECT`); no relation is read, so the
 * call's leads, deals and topics (M18 and pipeline data) never reach the expert through here.
 */

export const EXPERT_CATALOG_PAGE_SIZE = 50;

const CATALOG_CALL_SELECT = { id: true, title: true, callIdentifier: true } as const;

export interface CatalogCall {
  id: string;
  title: string;
  callIdentifier: string;
}

export interface ExpertCatalogPage {
  calls: CatalogCall[];
  /** 1-based page that was read (clamped to 1). */
  page: number;
  hasNext: boolean;
}

/** Turns a `?sayfa=` value into a 1-based page. Anything that is not a positive integer is page 1. Pure. */
export function catalogPageNumber(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d{1,6}$/.test(value)) return 1;
  const n = Number(value);
  return n >= 1 ? n : 1;
}

/**
 * NG-443 (SEC-NG F-1): a page past the last one reads the last page, so `?sayfa=` can never ask the
 * database for an offset beyond the catalogue. With no calls the only page is 1. Pure.
 */
export function clampCatalogPage(page: number, total: number): number {
  const lastPage = Math.max(1, Math.ceil(total / EXPERT_CATALOG_PAGE_SIZE));
  const requested = Number.isInteger(page) && page >= 1 ? page : 1;
  return Math.min(requested, lastPage);
}

/** One page of the whole call catalogue, ordered by identifier. Not filtered by assignment. */
export async function expertCallCatalog(tx: TenantTx, page: number): Promise<ExpertCatalogPage> {
  const total = await tx.call.count();
  const safePage = clampCatalogPage(page, total);
  const rows = await tx.call.findMany({
    select: CATALOG_CALL_SELECT,
    orderBy: [{ callIdentifier: 'asc' }, { id: 'asc' }],
    skip: (safePage - 1) * EXPERT_CATALOG_PAGE_SIZE,
    take: EXPERT_CATALOG_PAGE_SIZE + 1,
  });
  return {
    calls: rows.slice(0, EXPERT_CATALOG_PAGE_SIZE),
    page: safePage,
    hasNext: rows.length > EXPERT_CATALOG_PAGE_SIZE,
  };
}

export interface ExpertCallView {
  call: CatalogCall;
  /** A live ExpertAssignment of this user on this call, with the user an EXPERT member now. */
  assigned: boolean;
  /** Tenant data: false (not read) when the call is not assigned. */
  eligibilityEnabled: boolean;
  /** Tenant data: the expert's own decision on its live row; null (not read) when not assigned. */
  decision: string | null;
}

/**
 * The expert's view of one call. Null only when the call does not exist. An unassigned call is
 * returned with its catalogue columns and nothing of the tenant: the setting and the decision are
 * read only after `isAssigned` says yes.
 */
export async function expertCallView(
  tx: TenantTx,
  input: { tenantId: string; userId: string; callId: string }
): Promise<ExpertCallView | null> {
  const call = await tx.call.findUnique({ where: { id: input.callId }, select: CATALOG_CALL_SELECT });
  if (!call) return null;
  const assigned = await isAssigned(tx, input.tenantId, input.userId, { callId: input.callId });
  if (!assigned) return { call, assigned: false, eligibilityEnabled: false, decision: null };
  const profile = await tx.tenantProfile.findUnique({
    where: { tenantId: input.tenantId },
    select: { expertEligibilityApprovalEnabled: true },
  });
  const row = await tx.expertAssignment.findFirst({
    where: { tenantId: input.tenantId, userId: input.userId, callId: input.callId, revokedAt: null },
    select: { eligibilityDecision: true },
  });
  return {
    call,
    assigned: true,
    eligibilityEnabled: profile?.expertEligibilityApprovalEnabled === true,
    decision: row?.eligibilityDecision ?? null,
  };
}
