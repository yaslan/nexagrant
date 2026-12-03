import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/**
 * NG-417 K1-1 / NG-418 review — Turkish dotted capital İ in a topic identifier (real Postgres,
 * `fabrika_app`, NOBYPASSRLS).
 *
 * JS `'İ'.toLowerCase()` yields two code points (`i` + U+0307), while PostgreSQL `lower('İ')` yields
 * `i` (en_US.utf8). The fan-out used to query the opportunities with JS-lowercased keys under
 * `mode: 'insensitive'`, so an opportunity whose topicId holds `İ` was never found — neither in the
 * exact spelling nor in the lowercase one. This suite links one opportunity per spelling to a
 * change event whose identifier is `…-İSTANBUL` and expects both to be flagged.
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
import {
  TOPIC_FOLD_FROM,
  TOPIC_FOLD_TO,
  propagateCallChanges,
  type TopicChangeEvent,
} from '@/lib/calls/call-changes';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds, requireId } from './helpers/teardown-guard';

const admin = createDbClient(OWNER_URL ?? 'postgresql://fabrika:fabrika@localhost:5432/fabrika');
const SUITE = 'call-changes turkish-I live test';

const HAS_DB =
  requireRlsTestUrl(RLS_URL, SUITE) !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));
if (RLS_URL && !HAS_DB) skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');
if (HAS_DB) await assertRlsSubjectRole(prisma, SUITE);

const RUN = `ng417i-${Math.random().toString(36).slice(2, 10)}`;
const IDENT_UPPER = `${RUN.toUpperCase()}-İSTANBUL`; // dotted capital I, as in the portal
const IDENT_LOWER = `${RUN}-istanbul`; // the same identifier typed in lowercase
const NOW = new Date('2026-11-30T10:00:00.000Z');

const fx: {
  tenant?: string;
  programme?: string;
  call?: string;
  topic?: string;
  workspace?: string;
  opps: Record<string, string>;
} = { opps: {} };

const tenants = () => presentIds([fx.tenant]);

describe.skipIf(!HAS_DB)('call change → opportunity with a dotted İ topic id (live, fabrika_app)', () => {
  beforeAll(async () => {
    const t = await admin.tenant.create({ data: { name: `${RUN} t`, slug: `${RUN}-t`, country: 'TR' } });
    fx.tenant = t.id;
    const ws = await admin.workspace.create({ data: { tenantId: t.id, name: `${RUN} w`, slug: `${RUN}-w` } });
    fx.workspace = ws.id;
    const programme = await admin.programme.create({ data: { id: `${RUN}-P`, name: RUN, sourceKey: RUN } });
    fx.programme = programme.id;
    const call = await admin.call.create({ data: { programmeId: programme.id, callIdentifier: `${RUN}-CALL`, title: RUN } });
    fx.call = call.id;
    const topic = await admin.topic.create({
      data: { callId: call.id, identifier: IDENT_UPPER, title: 'Before', status: 'OPEN', deadlines: [] },
    });
    fx.topic = topic.id;

    const opp = (topicId: string) =>
      admin.opportunity.create({
        data: { tenantId: t.id, workspaceId: ws.id, topicId, title: RUN, status: 'ACTIVE', stage: 'G2' },
      });
    fx.opps.exact = (await opp(IDENT_UPPER)).id; // birebir İ yazımı
    fx.opps.lower = (await opp(IDENT_LOWER)).id; // küçük harf yazımı
  });

  afterAll(async () => {
    // Guarded with presentIds: an empty id list must not turn into a filterless deleteMany (tests/teardown-where-guard.test.ts).
    await admin.opportunity.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    await admin.workspace.deleteMany({ where: { tenantId: { in: presentIds([fx.tenant]) } } });
    if (fx.topic) await admin.topic.delete({ where: { id: fx.topic } });
    if (fx.call) await admin.call.delete({ where: { id: fx.call } });
    if (fx.programme) await admin.programme.delete({ where: { id: fx.programme } });
    for (const id of tenants()) await admin.tenant.delete({ where: { id } });
    await admin.$disconnect();
  });

  test('both the exact İ spelling and the lowercase spelling are flagged', async () => {
    const changeId = `crwp-i-${RUN}`;
    const event: TopicChangeEvent = { topicId: IDENT_UPPER, identifier: IDENT_UPPER, changeId, fields: ['deadlines'] };
    const r = await propagateCallChanges([event], { now: NOW, tenantIds: tenants() });
    expect(r).toMatchObject({ tenantsFailed: 0, errors: [] });

    const rows = await admin.opportunity.findMany({
      where: { id: { in: [requireId(fx.opps.exact, 'exact'), requireId(fx.opps.lower, 'lower')] } },
      select: { id: true, g0ReapprovalChangeId: true },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.g0ReapprovalChangeId).toBe(changeId);
  });

  // NG-419 K3-3: the case the fold exists for. The opportunity holds the dotted İ spelling, the change
  // arrives with the ASCII identifier: only lower(replace(...)) under "C" makes them meet (the exact
  // match cannot, the spellings differ). Without the replace() this opportunity is not flagged.
  test('an opportunity stored with the dotted İ is matched by an ASCII change identifier', async () => {
    const changeId = `crwp-i-ascii-${RUN}`;
    const event: TopicChangeEvent = { topicId: IDENT_LOWER, identifier: IDENT_LOWER, changeId, fields: ['deadlines'] };
    const r = await propagateCallChanges([event], { now: NOW, tenantIds: tenants() });
    expect(r).toMatchObject({ tenantsFailed: 0, errors: [] });

    const row = await admin.opportunity.findUniqueOrThrow({
      where: { id: requireId(fx.opps.exact, 'exact') },
      select: { g0ReapprovalChangeId: true },
    });
    expect(row.g0ReapprovalChangeId).toBe(changeId);
  });

  // NG-419 K3-3: the reason for the translate() in the fold. Under "C" lower() folds ASCII only, so
  // the Turkish capitals survive it; the match therefore relies on the translate() map, not on the collation.
  test('under COLLATE "C" lower() keeps İ, and lower(translate(...)) folds it to the lowercase key', async () => {
    const [row] = await admin.$queryRaw<Array<{ plain: string; folded: string }>>`
      SELECT lower(${IDENT_UPPER}::text COLLATE "C") AS "plain",
             lower(translate(${IDENT_UPPER}::text COLLATE "C", ${TOPIC_FOLD_FROM}, ${TOPIC_FOLD_TO})) AS "folded"`;
    // ASCII letters fold, the İ does not: "ISTANBUL" becomes "istanbul" but "İ" stays as it is.
    expect(row?.plain).toBe(`${RUN}-İstanbul`);
    expect(row?.folded).toBe(IDENT_LOWER);
  });

  // NG-419 K1: Ş Ğ Ç Ö Ü — the capitals that lower() under "C" does not fold and that the old
  // `mode: 'insensitive'` folded only under a UTF-8 locale. Each opportunity holds the capital
  // spelling; the change arrives with the lowercase one.
  test('Ş Ğ Ç Ö Ü in a stored topicId are matched by the lowercase change identifier under COLLATE "C"', async () => {
    const cases: Array<{ stored: string; incoming: string }> = [
      { stored: 'ŞANLIURFA', incoming: 'şanliurfa' },
      { stored: 'ĞÜMÜŞHANE', incoming: 'ğümüşhane' },
      { stored: 'ÇANAKKALE', incoming: 'çanakkale' },
      { stored: 'ÖZEL', incoming: 'özel' },
      { stored: 'ÜSKÜDAR', incoming: 'üsküdar' },
    ];
    const oppIds: Record<string, string> = {};
    for (const c of cases) {
      const opp = await admin.opportunity.create({
        data: {
          tenantId: requireId(fx.tenant, 'tenant'),
          workspaceId: requireId(fx.workspace, 'workspace'),
          topicId: `${RUN.toUpperCase()}-${c.stored}-01`,
          title: `${RUN} ${c.stored}`,
          status: 'ACTIVE',
          stage: 'G2',
        },
      });
      oppIds[c.stored] = opp.id;
    }
    const events: TopicChangeEvent[] = cases.map((c) => ({
      topicId: `${RUN}-${c.incoming}-01`,
      identifier: `${RUN}-${c.incoming}-01`,
      changeId: `crwp-tr-${c.stored}-${RUN}`,
      fields: ['deadlines'],
    }));
    const r = await propagateCallChanges(events, { now: NOW, tenantIds: tenants() });
    expect(r).toMatchObject({ tenantsFailed: 0, errors: [] });

    for (const c of cases) {
      const row = await admin.opportunity.findUniqueOrThrow({
        where: { id: oppIds[c.stored] },
        select: { g0ReapprovalChangeId: true },
      });
      expect(row.g0ReapprovalChangeId, c.stored).toBe(`crwp-tr-${c.stored}-${RUN}`);
    }
  });
});
