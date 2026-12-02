import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { prisma } from '@/lib/db';
import {
  upsertOrganizationRows,
  upsertParticipationRows,
  upsertProjectRows,
  upsertSciVocRows,
  upsertTopicRows,
} from '@/lib/k2-cordis/write-batches';
import type {
  ParsedCordisOrganization,
  ParsedCordisParticipation,
  ParsedCordisProject,
  ParsedCordisSciVoc,
  ParsedCordisTopic,
} from '@/lib/k2-cordis/cordisSchema';
import { isGithubActions, skipOrFailInCi, usedDatabaseName } from './helpers/live-db-role';

/** The owner connection builds the fixtures and runs the code under test: one connection, so one name. */
const admin = prisma;

/**
 * NG-408 (review NG-406 K2-2). `write-batches.ts` writes every CORDIS table with
 * one raw `INSERT ... SELECT FROM jsonb_to_recordset ... ON CONFLICT DO UPDATE`
 * per batch. The unit tests mock `$executeRaw`, so none of that SQL ever ran:
 * a wrong `COALESCE`, a lost `::bigint` or `::timestamp(3)`, or a missing
 * `updatedAt` stamp would corrupt rows with every test green.
 *
 * Here the same functions run twice against Postgres, as two monthly imports
 * would. The second import changes some fields, leaves others out (the mapper
 * leaves them `undefined`, which goes to the SQL as NULL) and repeats a key in
 * one batch. The rows are then read back through Prisma, so the column types
 * the casts produce are checked too.
 *
 * `.live`: needs a database; skips locally without one and fails in CI. Every
 * fixture id starts with `TESTWB-`; removed before and after. The CORDIS tables
 * have no tenant column (global reference data).
 */

const SUITE = 'cordis write-batches live test';
const P = 'TESTWB-';
const PROJECT = `${P}PRJ-1`;
const ORG_A = `${P}ORG-A`;
const ORG_B = `${P}ORG-B`;
const TOPIC = `${P}TOPIC-1`;
const SCIVOC = `${P}SV-1`;

/** Above 2^53: a value sent or read as a JS number would lose its last digit. */
const BIG_COST = 9_007_199_254_740_993n;

let ready = false;

async function cleanup(): Promise<void> {
  const like = `${P}%`;
  await prisma.$executeRaw`DELETE FROM "CordisProjectSciVoc" WHERE "projectId" LIKE ${like}`;
  await prisma.$executeRaw`DELETE FROM "CordisProjectTopic" WHERE "projectId" LIKE ${like}`;
  await prisma.$executeRaw`DELETE FROM "CordisParticipation" WHERE "projectId" LIKE ${like}`;
  await prisma.$executeRaw`DELETE FROM "CordisProject" WHERE "id" LIKE ${like}`;
  await prisma.$executeRaw`DELETE FROM "CordisOrganization" WHERE "organisationId" LIKE ${like}`;
}

const firstProject: ParsedCordisProject = {
  id: PROJECT,
  rcn: '111',
  acronym: 'WB1',
  title: 'First title',
  objective: 'First objective',
  status: 'SIGNED',
  framework: 'HORIZON',
  masterCall: 'HORIZON-CL5-2021-D2-01',
  subCall: 'HORIZON-CL5-2021-D2-01',
  fundingScheme: 'HORIZON-RIA',
  legalBasis: 'HORIZON.2.5',
  // Milliseconds on purpose: timestamp(3) keeps them, a bare ::timestamp(0) would not.
  startDate: new Date('2022-10-01T00:00:00.123Z'),
  endDate: new Date('2026-09-30T23:59:59.456Z'),
  ecSignatureDate: new Date('2022-06-03T00:00:00.000Z'),
  totalCost: BIG_COST,
  ecMaxContribution: 2_996_941n,
  grantDoi: '10.3030/TESTWB',
  contentUpdateDate: new Date('2026-04-20T12:21:04.000Z'),
  rawJson: { round: 1 },
};

const firstOrg: ParsedCordisOrganization = {
  organisationId: ORG_A,
  name: 'ORG A FIRST',
  nameNormalized: 'ORG A FIRST',
  shortName: 'OA',
  vatNumber: 'TR123',
  activityType: 'PRC',
  sme: true,
  country: 'TR',
  city: 'ANKARA',
  postCode: '06800',
  nutsCode: 'TR510',
  geolocation: '39.9,32.8',
  url: 'https://a.example',
  isTurkish: true,
  rawJson: { round: 1 },
};

const firstParticipation: ParsedCordisParticipation = {
  projectId: PROJECT,
  organisationId: ORG_A,
  role: 'participant',
  order: 2,
  ecContribution: 1_000_000n,
  netEcContribution: 900_000n,
  totalCost: 1_200_000n,
  endOfParticipation: true,
  active: true,
};

/** The first monthly import: every field present. */
async function importOne(): Promise<void> {
  await upsertProjectRows([firstProject]);
  await upsertOrganizationRows([firstOrg]);
  await upsertParticipationRows([firstParticipation]);
  await upsertTopicRows([{ projectId: PROJECT, topicCode: TOPIC, topicTitle: 'Topic title 1' }]);
  await upsertSciVocRows([
    { projectId: PROJECT, scivocCode: SCIVOC, scivocPath: '/a/b', scivocTitle: 'SciVoc title 1' },
  ]);
}

/**
 * The second monthly import. Only required fields and the ones that changed are
 * set; the rest are absent, as the mappers leave a blank CSV cell.
 */
async function importTwo(): Promise<void> {
  const changedProject: ParsedCordisProject = {
    id: PROJECT,
    // Insert-only columns (not in the UPDATE list, as in the Prisma upserts this
    // replaced): a new value here must not overwrite the stored one.
    rcn: '222',
    framework: 'H2020',
    grantDoi: '10.3030/CHANGED',
    title: 'Second title',
    status: 'CLOSED',
    endDate: new Date('2027-01-31T00:00:00.789Z'),
    ecMaxContribution: 3_000_000n,
    rawJson: { round: 2 },
  };
  // The same key twice in one batch: the last row wins and ON CONFLICT does not
  // hit "cannot affect row a second time".
  await upsertProjectRows([{ ...changedProject, title: 'Overwritten in batch' }, changedProject]);

  const changedOrg: ParsedCordisOrganization = {
    organisationId: ORG_A,
    name: 'ORG A SECOND',
    nameNormalized: 'ORG A SECOND',
    // An explicit false must replace the stored true, not be COALESCEd away.
    sme: false,
    isTurkish: false,
    country: 'DE',
  };
  const newOrg: ParsedCordisOrganization = {
    organisationId: ORG_B,
    name: 'ORG B',
    nameNormalized: 'ORG B',
    sme: false,
    isTurkish: false,
  };
  await upsertOrganizationRows([changedOrg, newOrg]);

  await upsertParticipationRows([
    {
      projectId: PROJECT,
      organisationId: ORG_A,
      role: 'coordinator',
      ecContribution: 1_500_000n,
      // The mapper always sends both booleans (parseBoolean never returns undefined).
      endOfParticipation: true,
      // An explicit false over a stored true.
      active: false,
    },
    // New row with the optional booleans absent: the column defaults apply.
    { projectId: PROJECT, organisationId: ORG_B, role: 'participant' },
  ]);

  const topic: ParsedCordisTopic = { projectId: PROJECT, topicCode: TOPIC };
  await upsertTopicRows([topic]);
  const scivoc: ParsedCordisSciVoc = { projectId: PROJECT, scivocCode: SCIVOC, scivocPath: '/a/c' };
  await upsertSciVocRows([scivoc]);
}

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    // Prisma's message can open with blank lines; the reason is the first non-empty line.
    const reason = (err as Error).message.split('\n').map((l) => l.trim()).find(Boolean) ?? 'unknown error';
    skipOrFailInCi(SUITE, `database unreachable: ${reason}`);
    return;
  }
  // The fixtures are global CORDIS rows; on the shared local "fabrika" database another
  // developer's data would sit next to them. Outside GitHub Actions, refuse it (as
  // tests/expert-prereg-retention.live.test.ts does). GitHub Actions' own DB is "fabrika" too, so CI runs.
  const dbName = await usedDatabaseName(prisma, admin, SUITE);
  if (dbName === undefined) return;
  if (dbName === 'fabrika' && !isGithubActions()) {
    skipOrFailInCi(SUITE, 'refusing to write fixtures into the shared "fabrika" database; use an isolated database');
    return;
  }
  await cleanup();
  ready = true;
}, 60_000);

afterAll(async () => {
  if (ready) await cleanup();
});

describe('write-batches on Postgres: two imports, the second one partial', () => {
  test('first import inserts every field with its real type', async (ctx) => {
    if (!ready) ctx.skip();

    await importOne();

    const project = await prisma.cordisProject.findUniqueOrThrow({ where: { id: PROJECT } });
    expect(project).toMatchObject({
      rcn: '111',
      acronym: 'WB1',
      title: 'First title',
      status: 'SIGNED',
      framework: 'HORIZON',
      startDate: firstProject.startDate,
      endDate: firstProject.endDate,
      ecSignatureDate: firstProject.ecSignatureDate,
      totalCost: BIG_COST,
      ecMaxContribution: 2_996_941n,
      contentUpdateDate: firstProject.contentUpdateDate,
      rawJson: { round: 1 },
    });

    const org = await prisma.cordisOrganization.findUniqueOrThrow({ where: { organisationId: ORG_A } });
    expect(org).toMatchObject({ name: 'ORG A FIRST', sme: true, isTurkish: true, city: 'ANKARA', url: 'https://a.example' });
    // `updatedAt` is stamped by the SQL in UTC wall time, like Prisma's @updatedAt.
    expect(Math.abs(org.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);

    const part = await prisma.cordisParticipation.findUniqueOrThrow({
      where: { projectId_organisationId: { projectId: PROJECT, organisationId: ORG_A } },
    });
    expect(part).toMatchObject({
      role: 'participant',
      order: 2,
      ecContribution: 1_000_000n,
      netEcContribution: 900_000n,
      totalCost: 1_200_000n,
      endOfParticipation: true,
      active: true,
    });
  });

  test('second import updates what changed, keeps what was absent, and stamps updatedAt', async (ctx) => {
    if (!ready) ctx.skip();

    // Push the stamp into the past so a refresh is visible whatever the clock does.
    const old = new Date('2020-01-01T00:00:00.000Z');
    await prisma.$executeRaw`UPDATE "CordisOrganization" SET "updatedAt" = ${old} WHERE "organisationId" = ${ORG_A}`;
    const projectBefore = await prisma.cordisProject.findUniqueOrThrow({ where: { id: PROJECT } });

    await importTwo();

    const project = await prisma.cordisProject.findUniqueOrThrow({ where: { id: PROJECT } });
    // Changed fields: the second import's values (last row of the batch).
    expect(project.title).toBe('Second title');
    expect(project.status).toBe('CLOSED');
    expect(project.endDate).toEqual(new Date('2027-01-31T00:00:00.789Z'));
    expect(project.ecMaxContribution).toBe(3_000_000n);
    expect(project.rawJson).toEqual({ round: 2 });
    // Absent in the second import: COALESCE keeps the stored values.
    expect(project.acronym).toBe('WB1');
    expect(project.objective).toBe('First objective');
    expect(project.startDate).toEqual(firstProject.startDate);
    expect(project.totalCost).toBe(BIG_COST);
    expect(project.contentUpdateDate).toEqual(firstProject.contentUpdateDate);
    // Not in the UPDATE list: the first import's values stay.
    expect(project.rcn).toBe('111');
    expect(project.framework).toBe('HORIZON');
    expect(project.grantDoi).toBe('10.3030/TESTWB');
    expect(project.ecSignatureDate).toEqual(firstProject.ecSignatureDate);
    expect(project.importedAt).toEqual(projectBefore.importedAt);

    const org = await prisma.cordisOrganization.findUniqueOrThrow({ where: { organisationId: ORG_A } });
    expect(org).toMatchObject({
      name: 'ORG A SECOND',
      nameNormalized: 'ORG A SECOND',
      sme: false,
      isTurkish: false,
      country: 'DE',
      // Absent: kept.
      shortName: 'OA',
      vatNumber: 'TR123',
      activityType: 'PRC',
      city: 'ANKARA',
      // Not in the UPDATE list: kept.
      postCode: '06800',
      url: 'https://a.example',
    });
    expect(org.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(Math.abs(org.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);

    const orgB = await prisma.cordisOrganization.findUniqueOrThrow({ where: { organisationId: ORG_B } });
    expect(orgB).toMatchObject({ name: 'ORG B', sme: false, isTurkish: false, city: null });

    const partA = await prisma.cordisParticipation.findUniqueOrThrow({
      where: { projectId_organisationId: { projectId: PROJECT, organisationId: ORG_A } },
    });
    expect(partA).toMatchObject({
      role: 'coordinator',
      ecContribution: 1_500_000n,
      active: false,
      // Absent: kept.
      order: 2,
      netEcContribution: 900_000n,
      endOfParticipation: true,
      // Not in the UPDATE list: kept.
      totalCost: 1_200_000n,
    });

    const partB = await prisma.cordisParticipation.findUniqueOrThrow({
      where: { projectId_organisationId: { projectId: PROJECT, organisationId: ORG_B } },
    });
    expect(partB).toMatchObject({ order: null, ecContribution: null, endOfParticipation: false, active: true });

    const topic = await prisma.cordisProjectTopic.findUniqueOrThrow({
      where: { projectId_topicCode: { projectId: PROJECT, topicCode: TOPIC } },
    });
    expect(topic.topicTitle).toBe('Topic title 1');

    const scivoc = await prisma.cordisProjectSciVoc.findUniqueOrThrow({
      where: { projectId_scivocCode: { projectId: PROJECT, scivocCode: SCIVOC } },
    });
    expect(scivoc).toMatchObject({ scivocPath: '/a/c', scivocTitle: 'SciVoc title 1' });

    // Each key is one row: the conflicts updated, they did not insert.
    const counts = await prisma.$queryRaw<Array<{ projects: bigint; orgs: bigint; parts: bigint }>>`
      SELECT (SELECT count(*) FROM "CordisProject" WHERE "id" LIKE ${`${P}%`}) AS projects,
             (SELECT count(*) FROM "CordisOrganization" WHERE "organisationId" LIKE ${`${P}%`}) AS orgs,
             (SELECT count(*) FROM "CordisParticipation" WHERE "projectId" LIKE ${`${P}%`}) AS parts`;
    expect(counts[0]).toEqual({ projects: 1n, orgs: 2n, parts: 2n });
  });

  test('running the second import again changes nothing but the stamp', async (ctx) => {
    if (!ready) ctx.skip();

    const before = await prisma.cordisProject.findUniqueOrThrow({ where: { id: PROJECT } });
    await importTwo();
    const after = await prisma.cordisProject.findUniqueOrThrow({ where: { id: PROJECT } });
    expect(after).toEqual(before);
  });

  test('participation booleans: an absent value takes the column default, also on update', async (ctx) => {
    if (!ready) ctx.skip();

    // The one place the "absent keeps the stored value" rule does not hold: the
    // SELECT applies the defaults, so EXCLUDED is never NULL (write-batches.ts header).
    // Unreachable from the importer, whose mapper always sends both; pinned here so a
    // change to either side is a decision, not an accident.
    await upsertParticipationRows([{ projectId: PROJECT, organisationId: ORG_A, role: 'coordinator' }]);

    const partA = await prisma.cordisParticipation.findUniqueOrThrow({
      where: { projectId_organisationId: { projectId: PROJECT, organisationId: ORG_A } },
    });
    expect(partA).toMatchObject({
      endOfParticipation: false,
      active: true,
      // The COALESCEd fields still keep their stored values.
      order: 2,
      ecContribution: 1_500_000n,
      netEcContribution: 900_000n,
    });
  });
});
