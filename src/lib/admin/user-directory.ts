import type { Prisma } from '@prisma/client';

/**
 * Query shaping for the platform user list (/admin/users, NG-583).
 *
 * Pure on purpose: the page hands the result to `withSystemScope`, and the unit test
 * checks the same arguments against an in-memory list. Page numbers are 1-based.
 */

export const ADMIN_USERS_PAGE_SIZE = 50;
const MAX_QUERY_LENGTH = 200;
const MAX_PAGE = 1_000_000;

export interface UserDirectoryParams {
  /** Trimmed search text, matched against e-mail and name (case-insensitive). Empty = no filter. */
  q: string;
  /** 1-based page number. */
  page: number;
}

/** A repeated key (`?q=a&q=b`) arrives as an array; the first value is the one we use. */
export type SearchParamValue = string | string[] | undefined;

function first(value: SearchParamValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function parseUserDirectoryParams(raw: {
  q?: SearchParamValue;
  page?: SearchParamValue;
}): UserDirectoryParams {
  const q = (first(raw.q) ?? '').trim().slice(0, MAX_QUERY_LENGTH);
  const parsed = Number.parseInt(first(raw.page) ?? '1', 10);
  const page = Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, MAX_PAGE) : 1;
  return { q, page };
}

export function userDirectoryFindArgs(params: UserDirectoryParams): {
  where: Prisma.UserWhereInput;
  orderBy: Prisma.UserOrderByWithRelationInput[];
  skip: number;
  take: number;
} {
  const where: Prisma.UserWhereInput = params.q
    ? {
        OR: [
          { email: { contains: params.q, mode: 'insensitive' } },
          { name: { contains: params.q, mode: 'insensitive' } },
        ],
      }
    : {};
  return {
    where,
    // id is the tie-breaker, so two users created in the same instant keep one order across pages.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: (params.page - 1) * ADMIN_USERS_PAGE_SIZE,
    take: ADMIN_USERS_PAGE_SIZE,
  };
}

/** At least one page, so the pager always has a current page to show. */
export function userDirectoryPageCount(total: number): number {
  return Math.max(1, Math.ceil(total / ADMIN_USERS_PAGE_SIZE));
}
