import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Prisma, PrismaClient } from '@prisma/client';
import { createDbClient, prisma } from '@/lib/db';
import { OPEN_ELIGIBILITY, countryEligibility, inferEligibilityFromText } from '@/lib/adapters/schemas/common';
import { parseCallFilters, topicAdmitsCountry, topicFilterWhere } from '@/lib/calls-filters';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-46 K2-1 — the calls API country filter against the real database.
 *
 * `topicFilterWhere(country)` is a JSON-path condition on `Topic.eligibility`.
 * Prisma renders a negated or missing JSON path as SQL NULL, which silently
 * drops rows, so the unit test of the fragment's shape is not enough: here
 * every eligibility shape the adapters write (and the seed's `{}`) is stored,
 * and the rows the database returns must be exactly the rows the in-memory
 * meaning `topicAdmitsCountry` keeps.
 *
 * `.live`: skips locally when Postgres is unreachable, fails in CI.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const dbReachable =
  admin !== undefined && (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'calls country filter live test';
if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');

const db = () => admin as PrismaClient;
const RUN = `NG46C${Date.now().toString(36).toUpperCase()}`;
const CALL = `HORIZON-${RUN}-2026-01`;

const euOnly = inferEligibilityFromText('Participation is open to EU/EEA/CH only entities.');

/** identifier suffix → stored `Topic.eligibility`. */
const SHAPES: Record<string, Prisma.InputJsonValue> = {
  SEED_EMPTY_OBJECT: {},
  OPEN: OPEN_ELIGIBILITY,
  TR_ONLY: countryEligibility('TR', 'national call'),
  DE_ONLY: countryEligibility('DE', 'national call'),
  EU_EEA_CH: euOnly ?? { eligibleCountries: ['never'] },
  EU_TOKEN_ONLY: { restricted: null, eligibleCountries: ['EU'], countriesExcluded: [] },
  NULL_LIST: { restricted: null, eligibleCountries: null },
};

const identifierOf = (shape: string) => `${CALL}-${shape}`;

async function keptBySql(country: string): Promise<string[]> {
  const parsed = parseCallFilters(new URLSearchParams({ country }));
  if (!parsed.ok) throw new Error(`country=${country}: ${parsed.message}`);
  const rows = await db().topic.findMany({
    where: { identifier: { startsWith: `${CALL}-` }, AND: topicFilterWhere(parsed.filters) },
    select: { identifier: true },
    orderBy: { identifier: 'asc' },
  });
  return rows.map((r) => r.identifier);
}

function keptByMeaning(country: string): string[] {
  return Object.entries(SHAPES)
    .filter(([, eligibility]) => topicAdmitsCountry(eligibility, country))
    .map(([shape]) => identifierOf(shape))
    .sort();
}

describe.skipIf(!dbReachable)('GET /api/v1/calls?country= on Topic.eligibility', () => {
  let callId = '';

  beforeAll(async () => {
    expect(euOnly?.eligibleCountries).toEqual(['EU', 'EEA', 'CH']);
    await db().programme.upsert({ where: { id: 'HE' }, update: {}, create: { id: 'HE', name: 'Horizon Europe', sourceKey: 'sedia' } });
    const call = await db().call.create({ data: { programmeId: 'HE', callIdentifier: CALL, title: `NG-46 country ${RUN}` } });
    callId = call.id;
    for (const [shape, eligibility] of Object.entries(SHAPES)) {
      await db().topic.create({
        data: { callId, identifier: identifierOf(shape), title: `NG-46 ${shape}`, status: 'OPEN', deadlines: [], eligibility },
      });
    }
  });

  afterAll(async () => {
    if (!dbReachable) return;
    if (callId) {
      await db().topic.deleteMany({ where: { callId: requireId(callId, 'callId') } });
      await db().call.deleteMany({ where: { id: requireId(callId, 'callId') } });
    }
    await db().$disconnect();
  });

  it.each(['TR', 'DE', 'NO', 'CH', 'FR', 'US'])('country=%s: the database keeps what topicAdmitsCountry keeps', async (country) => {
    expect(await keptBySql(country)).toEqual(keptByMeaning(country));
  });

  it('the cases the lead named: empty list kept, listed kept, unlisted left out', async () => {
    const tr = await keptBySql('TR');
    expect(tr).toEqual(
      [identifierOf('NULL_LIST'), identifierOf('OPEN'), identifierOf('SEED_EMPTY_OBJECT'), identifierOf('TR_ONLY')].sort(),
    );
    const de = await keptBySql('DE');
    expect(de).toContain(identifierOf('DE_ONLY'));
    expect(de).toContain(identifierOf('EU_EEA_CH'));
    expect(de).not.toContain(identifierOf('TR_ONLY'));
    // NO is EEA, not EU: kept on the EU/EEA/CH list, not on a bare "EU" list.
    const no = await keptBySql('NO');
    expect(no).toContain(identifierOf('EU_EEA_CH'));
    expect(no).not.toContain(identifierOf('EU_TOKEN_ONLY'));
  });
});
