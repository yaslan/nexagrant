/**
 * NG-655 — the open-calls loader is one SQL statement. Against the isolated database, its rows must equal
 * the rows the former Prisma read returned (topics, then their calls, inside a REPEATABLE READ transaction)
 * for the same data: all open calls, one call by identifier, and an identifier that is not a call.
 *
 * `.live`: needs DATABASE_URL (`pnpm db:setup`). Topics are seeded with the edge cases the rule reads:
 * a null and a past next deadline, a FORTHCOMING topic, a missing deadline timezone, an eligibility
 * list, and an empty applicant-type list.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@prisma/client';
import { createDbClient, prisma } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

type Tx = Prisma.TransactionClient;

const SUITE = 'm0-open-calls-read.live';
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng655r-${Date.now().toString(36)}`;
const PROGRAMME = `${RUN}-PROG`;
const FUTURE = new Date('2027-09-01T15:00:00.000Z');
const PAST = new Date('2020-01-01T00:00:00.000Z');

vi.mock('@/lib/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/db')>();
  const { envValue: readEnv } = await import('./helpers/dotenv');
  const url = readEnv('DATABASE_URL');
  if (!url) return real;
  const client = real.createDbClient(url);
  return {
    ...real,
    prisma: client,
    withTenant: <T,>(tenantId: string, cb: Parameters<typeof real.withTenant<T>>[1]) =>
      real.withTenantOn(client, tenantId, cb),
  };
});

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';

const SELECT = {
  identifier: true,
  title: true,
  keywords: true,
  description: true,
  eligibility: true,
  trl: true,
  deadlines: true,
  call: { select: { title: true, eligibleApplicantTypes: true } },
} as const;

/**
 * The former read, kept here as the reference: Prisma, topics then calls, on the given transaction.
 * NG-663: the caller opens one REPEATABLE READ transaction and runs the reference and the loader in it,
 * so both see the same snapshot of the catalogue (see the all-open-calls test).
 */
async function referenceRead(tx: Tx, now: Date, identifier?: string) {
  const { eligibleCountriesOf, eligibilityOf, deadlineAtsOf } = await import('@/modules/m0/server/call-fit-data');
  const topics = await tx.topic.findMany({
    where: {
      status: 'OPEN',
      ...(identifier === undefined ? {} : { identifier }),
      OR: [{ nextDeadlineAt: null }, { nextDeadlineAt: { gt: now } }],
    },
    orderBy: { identifier: 'asc' },
    select: SELECT,
  });
  return topics.map((t) => {
    const deadlines = deadlineAtsOf(t.deadlines);
    return {
      identifier: t.identifier,
      title: t.title,
      callTitle: t.call.title,
      keywords: t.keywords,
      description: t.description,
      eligibleCountries: eligibleCountriesOf(t.eligibility),
      eligibility: eligibilityOf(t.eligibility),
      eligibleApplicantTypes: t.call.eligibleApplicantTypes,
      trl: t.trl,
      deadlineAts: deadlines.map((d) => d.at),
      deadlines,
    };
  });
}

/** referenceRead in its own REPEATABLE READ transaction, for the tests that compare one identifier. */
function referenceReadOwnTx(now: Date, identifier?: string) {
  return admin!.$transaction((tx) => referenceRead(tx, now, identifier), { isolationLevel: 'RepeatableRead' });
}

beforeAll(async () => {
  if (!ADMIN_URL) {
    skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
    skipReason = 'DATABASE_URL not set. Run `pnpm db:setup`.';
    return;
  }
  admin = createDbClient(ADMIN_URL);
  try {
    await admin.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await admin.programme.create({ data: { id: PROGRAMME, name: `${RUN} programme`, sourceKey: `${RUN}-src` } });
  const cases = [
    // [key, status, nextDeadlineAt, deadlines, eligibility, keywords, trl, applicantTypes, callTitle]
    ['A', 'OPEN', FUTURE, [{ stage: 1, at: '2027-09-01T15:00:00Z', tz: 'Europe/Brussels' }],
      { restricted: 'EU_EEA_CH_ONLY', countriesExcluded: ['TR'] }, ['alpha', 'beta'], 4, ['SME', 'UNIVERSITY'], 'Call A'],
    ['B', 'OPEN', null, [], {}, [], null, [], 'Call B'],
    ['C', 'OPEN', PAST, [{ stage: 1, at: '2020-01-01T15:00:00Z', tz: 'Europe/Brussels' }], {}, ['gamma'], null, ['SME'], 'Call C'],
    ['D', 'FORTHCOMING', FUTURE, [{ stage: 1, at: '2027-09-01T15:00:00Z' }], {}, ['delta'], null, ['SME'], 'Call D'],
    ['E', 'OPEN', FUTURE, [{ stage: 1, at: '2027-09-01T15:00:00Z' }, { stage: 2, at: 'not-a-date' }],
      { eligibleCountries: ['DE', 'FR'] }, ['x y'], 9, ['SME'], 'Call E'],
  ] as const;
  for (const [key, status, nextDeadlineAt, deadlines, eligibility, keywords, trl, types, callTitle] of cases) {
    const callId = `${RUN}-c${key}`;
    await admin.call.create({
      data: {
        id: callId,
        programmeId: PROGRAMME,
        callIdentifier: `${RUN}-C${key}`,
        title: callTitle,
        eligibleApplicantTypes: [...types],
      },
    });
    await admin.topic.create({
      data: {
        id: `${RUN}-t${key}`,
        callId,
        identifier: `${RUN}-T${key}`,
        title: `${RUN} topic ${key}`,
        status: status as never,
        keywords: [...keywords],
        description: key === 'A' ? 'scope' : null,
        eligibility: eligibility as object,
        trl,
        deadlines: deadlines as unknown as object[],
        nextDeadlineAt,
      },
    });
  }
  ready = true;
});

afterAll(async () => {
  if (admin) {
    await admin.topic.deleteMany({ where: { identifier: { startsWith: RUN } } });
    await admin.call.deleteMany({ where: { callIdentifier: { startsWith: RUN } } });
    await admin.programme.deleteMany({ where: { id: { in: presentIds([PROGRAMME]) } } });
  }
  await admin?.$disconnect();
});

describe('loadOpenCalls: one SQL statement returns what the former Prisma read returned (NG-655)', () => {
  test('all open calls: same rows, same order, same mapping; the seeded open topics are A, B, E only', async () => {
    if (!ready) {
      expect(skipReason).not.toBe('');
      return;
    }
    const { loadOpenCalls } = await import('@/modules/m0/server/call-fit-data');
    const now = new Date();

    // NG-663: the loader's one statement (readOpenRows) and the reference run inside ONE REPEATABLE READ
    // transaction, so both read the same snapshot of a catalogue other live suites change while this runs.
    // The loader reaches the database only through prisma.$queryRaw; for this test that call is routed onto
    // the transaction, and the routing is counted so a loader that bypasses the transaction fails here.
    const queryRawOnClient = prisma.$queryRaw;
    let activeTx: Tx | undefined;
    let routedReads = 0;
    const spy = vi.spyOn(prisma, '$queryRaw').mockImplementation(((...args: unknown[]) => {
      if (!activeTx) return queryRawOnClient.apply(prisma, args as never);
      routedReads++;
      return activeTx.$queryRaw(...(args as [never]));
    }) as never);
    let reference: Awaited<ReturnType<typeof referenceRead>> = [];
    let loaded: Awaited<ReturnType<typeof loadOpenCalls>> = [];
    try {
      await admin!.$transaction(
        async (tx) => {
          activeTx = tx;
          try {
            reference = await referenceRead(tx, now);
            loaded = await loadOpenCalls(now);
          } finally {
            activeTx = undefined;
          }
        },
        { isolationLevel: 'RepeatableRead' },
      );
    } finally {
      spy.mockRestore();
    }
    expect(routedReads).toBe(1);
    expect(loaded).toEqual(reference);
    const ours = loaded.map((c) => c.identifier).filter((id) => id.startsWith(RUN));
    expect(ours).toEqual([`${RUN}-TA`, `${RUN}-TB`, `${RUN}-TE`]);
  });

  test('one call by identifier: same row as the reference; a FORTHCOMING or expired topic gives nothing', async () => {
    if (!ready) {
      expect(skipReason).not.toBe('');
      return;
    }
    const { loadOpenCalls } = await import('@/modules/m0/server/call-fit-data');
    const now = new Date();

    for (const key of ['A', 'E', 'C', 'D']) {
      const id = `${RUN}-T${key}`;
      expect(await loadOpenCalls(now, id)).toEqual(await referenceReadOwnTx(now, id));
    }
    expect((await loadOpenCalls(now, `${RUN}-TC`))).toEqual([]);
    expect((await loadOpenCalls(now, `${RUN}-TA`))[0]?.eligibleApplicantTypes).toEqual(['SME', 'UNIVERSITY']);
  });

  test('an identifier with SQL text is compared as text: no row, no error', async () => {
    if (!ready) {
      expect(skipReason).not.toBe('');
      return;
    }
    const { loadOpenCalls } = await import('@/modules/m0/server/call-fit-data');
    const hostile = `${RUN}-TA' OR '1'='1`;
    expect(await loadOpenCalls(new Date(), hostile)).toEqual([]);
    expect(await loadOpenCalls(new Date(), hostile)).toEqual(await referenceReadOwnTx(new Date(), hostile));
  });
});
