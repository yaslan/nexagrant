import type { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_USERS_PAGE_SIZE,
  parseUserDirectoryParams,
  userDirectoryFindArgs,
  userDirectoryPageCount,
  type UserDirectoryParams,
} from './user-directory';

type Row = { id: string; email: string; name: string | null; createdAt: Date };

/** 120 users, one day apart. users[0] is the OLDEST account, the one the bug hid. */
function makeUsers(count: number): Row[] {
  const base = Date.UTC(2024, 0, 1);
  return Array.from({ length: count }, (_, i) => ({
    id: `u${String(i).padStart(3, '0')}`,
    email: i === 0 ? 'platform-admin@fabrika.test' : `user${i}@fabrika.test`,
    name: i === 0 ? 'Platform Admin' : null,
    createdAt: new Date(base + i * 86_400_000),
  }));
}

function matchesSearch(row: Row, where: Prisma.UserWhereInput): boolean {
  if (!where.OR) return true;
  const needleOf = (f: Prisma.StringFilter | Prisma.StringNullableFilter | undefined) =>
    f?.contains?.toLowerCase();
  return where.OR.some((clause) => {
    const emailNeedle = needleOf(clause.email as Prisma.StringFilter | undefined);
    const nameNeedle = needleOf(clause.name as Prisma.StringNullableFilter | undefined);
    return (
      (emailNeedle !== undefined && row.email.toLowerCase().includes(emailNeedle)) ||
      (nameNeedle !== undefined && (row.name ?? '').toLowerCase().includes(nameNeedle))
    );
  });
}

/** Applies the find arguments the way Prisma does: filter, sort, then skip and take. */
function runFind(all: Row[], params: UserDirectoryParams) {
  const args = userDirectoryFindArgs(params);
  const filtered = all.filter((row) => matchesSearch(row, args.where));
  const sorted = [...filtered].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
  );
  return { total: filtered.length, rows: sorted.slice(args.skip, args.skip + args.take) };
}

describe('parseUserDirectoryParams', () => {
  it('trims the search text and reads a page number', () => {
    expect(parseUserDirectoryParams({ q: '  ali  ', page: '3' })).toEqual({ q: 'ali', page: 3 });
  });

  it('falls back to page 1 for missing, zero, negative or non-numeric pages', () => {
    for (const page of [undefined, '', '0', '-4', 'abc']) {
      expect(parseUserDirectoryParams({ page })).toEqual({ q: '', page: 1 });
    }
  });

  it('uses the first value when a key repeats (?q=a&q=b, ?page=2&page=5)', () => {
    expect(parseUserDirectoryParams({ q: ['alice', 'bob'], page: ['2', '5'] })).toEqual({
      q: 'alice',
      page: 2,
    });
  });

  it('treats an empty repeated array as no value', () => {
    expect(parseUserDirectoryParams({ q: [], page: [] })).toEqual({ q: '', page: 1 });
  });

  it('caps an absurd page number so the skip stays inside Int', () => {
    expect(parseUserDirectoryParams({ page: '99999999999' }).page).toBe(1_000_000);
  });
});

describe('userDirectoryFindArgs', () => {
  it('skips the pages before the requested one', () => {
    const args = userDirectoryFindArgs({ q: '', page: 3 });
    expect(args.skip).toBe(2 * ADMIN_USERS_PAGE_SIZE);
    expect(args.take).toBe(ADMIN_USERS_PAGE_SIZE);
    expect(args.where).toEqual({});
  });

  it('sorts newest first with a stable id tie-breaker', () => {
    const args = userDirectoryFindArgs({ q: '', page: 1 });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });
});

describe('user list with more than 100 users', () => {
  const users = makeUsers(120);

  it('reaches the oldest user only through the last page', () => {
    const pages = userDirectoryPageCount(users.length);
    expect(pages).toBe(3);

    const oldest = users[0]!.id;
    for (let page = 1; page < pages; page++) {
      const { rows } = runFind(users, { q: '', page });
      expect(rows.some((r) => r.id === oldest)).toBe(false);
    }
    const last = runFind(users, { q: '', page: pages });
    expect(last.rows.map((r) => r.id)).toContain(oldest);
    expect(last.rows.length).toBe(120 - 2 * ADMIN_USERS_PAGE_SIZE);
  });

  it('shows every user exactly once across all pages', () => {
    const seen = new Set<string>();
    for (let page = 1; page <= userDirectoryPageCount(users.length); page++) {
      for (const row of runFind(users, { q: '', page }).rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
    }
    expect(seen.size).toBe(users.length);
  });

  it('finds the oldest user by e-mail search, case-insensitively', () => {
    const found = runFind(users, { q: 'PLATFORM-ADMIN@', page: 1 });
    expect(found.total).toBe(1);
    expect(found.rows[0]?.id).toBe(users[0]!.id);
  });

  it('finds the oldest user by name search too', () => {
    const found = runFind(users, { q: 'platform admin', page: 1 });
    expect(found.rows.map((r) => r.id)).toEqual([users[0]!.id]);
  });

  it('counts the whole search result, not only the page', () => {
    const found = runFind(users, { q: '@fabrika.test', page: 1 });
    expect(found.total).toBe(120);
    expect(found.rows.length).toBe(ADMIN_USERS_PAGE_SIZE);
  });
});
