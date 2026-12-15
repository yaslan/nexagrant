import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-465 B2 — live: the kurum tipi filter runs in the database, and the 500-record read limit
 * applies AFTER it. With more than 500 newer records of another organisation type, the selected
 * type's record must still be returned, and the "all" read must report that it was cut.
 *
 * Real Postgres through `withTenant` (`loadTopicStatRows`). Rows carry a per-run id prefix and only
 * those rows are deleted, so the suite is safe on a shared database.
 */
const { rlsUrl: RLS_URL, ownerUrl: OWNER_URL } = await vi.hoisted(async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const path = resolve(process.cwd(), '.env');
  const read = (key: string): string | undefined => {
    if (!existsSync(path)) return undefined;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const t = line.trim();
      const i = t.indexOf('=');
      if (i > 0 && t.slice(0, i) === key) {
        const v = t.slice(i + 1).replace(/^["']|["']$/g, '');
        return v || undefined;
      }
    }
    return undefined;
  };
  const ownerUrl = process.env.DATABASE_URL ?? read('DATABASE_URL');
  const rlsUrl = process.env.DATABASE_URL_RLS_TEST ?? read('DATABASE_URL_RLS_TEST');
  if (rlsUrl) process.env.DATABASE_URL = rlsUrl;
  return { rlsUrl, ownerUrl };
});

import { createDbClient, prisma } from '@/lib/db';
import { loadTopicStatRows, TOPIC_STAT_READ_LIMIT } from '@/modules/m3/server/topic-stat-data';
import { requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

const SUITE = 'topic-stat-org-limit.live';
const OWNER = OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika';
const admin = createDbClient(OWNER);
const RUN = `ng465lim${Date.now().toString(36)}`;
const OVER = TOPIC_STAT_READ_LIMIT + 1;

let tenantId: string | undefined;
let oldHesId: string | undefined;
const newerPrcIds: string[] = [];
let skipReason = '';

const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
if (!rlsUrl) skipReason = 'DATABASE_URL_RLS_TEST not set (run `pnpm db:rls-role`).';

beforeAll(async () => {
  if (!rlsUrl) {
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await admin.$queryRaw`SELECT 1`.catch((e: unknown) => {
    skipOrFailInCi(SUITE, `database unavailable: ${e instanceof Error ? e.message : String(e)}`);
  });

  const tenant = await admin.tenant.create({
    data: { name: `${RUN} Kurum`, slug: RUN, country: 'TR', orgType: 'UNIVERSITY' },
    select: { id: true },
  });
  tenantId = tenant.id;

  // Oldest record: the only HES row. With the old in-memory filter, the 500 newer PRC rows
  // pushed it out of the read and the HES view came back empty.
  oldHesId = `${RUN}-hes-old`;
  await admin.topicStat.create({
    data: {
      id: oldHesId,
      topicPrefix: RUN,
      orgType: 'HES',
      proposals: 10,
      funded: 2,
      successRate: 20,
      source: 'live-ng465',
      importedAt: new Date('2001-01-01T00:00:00Z'),
    },
  });

  const now = new Date();
  const newer = Array.from({ length: OVER }, (_, i) => {
    const id = `${RUN}-prc-${i}`;
    newerPrcIds.push(id);
    return {
      id,
      topicPrefix: RUN,
      orgType: 'PRC',
      proposals: 10,
      funded: 1,
      successRate: 10,
      source: 'live-ng465',
      importedAt: now,
    };
  });
  await admin.topicStat.createMany({ data: newer });
});

afterAll(async () => {
  // Only this run's rows: the prefix is unique to the run and the ids are listed above.
  await admin.topicStat.deleteMany({
    where: { id: { in: presentIds([oldHesId, ...newerPrcIds]) } },
  });
  if (tenantId !== undefined) {
    await admin.tenant.deleteMany({ where: { id: requireId(tenantId, 'tenantId') } });
  }
  await admin.$disconnect();
  await prisma.$disconnect();
});

describe.skipIf(!rlsUrl)('NG-465 B2: the organisation-type filter is applied before the read limit', () => {
  test('the selected type keeps its record even when other types exceed the limit', async () => {
    const read = await loadTopicStatRows(requireId(tenantId, 'tenantId'), 'HES');
    expect(read.truncated).toBe(false);
    expect(read.rows.map((r) => r.id)).toContain(requireId(oldHesId, 'oldHesId'));
    expect(read.rows.every((r) => r.orgType === 'HES')).toBe(true);
  });

  test('the "all" read is cut at the limit and says so', async () => {
    const read = await loadTopicStatRows(requireId(tenantId, 'tenantId'), 'ALL');
    expect(read.truncated).toBe(true);
    expect(read.rows.length).toBe(TOPIC_STAT_READ_LIMIT);
  });
});
