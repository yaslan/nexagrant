/**
 * Batched CORDIS writes (NG-45).
 *
 * The importer used to write each batch as `$transaction([...upsert])`. Every
 * upsert carries its own values, so each 1,000-row batch added entries to
 * Prisma's query-plan cache. Measured on the real HORIZON dump in a fresh process:
 * the heap was 4,041 MB right after the import and still 3,987 MB after a forced GC,
 * i.e. the import ran at its 4 GB limit and kept it.
 *
 * Here each batch is ONE statement with fixed SQL text. Its rows travel as one JSON
 * parameter read by `jsonb_to_recordset`, the pattern partnerProfileJob.ts uses, so
 * the statement text no longer grows with the dump.
 *
 * Semantics are those of the Prisma upserts these replace:
 *   - a key repeated inside one batch keeps its LAST row (sequential upserts did);
 *   - an optional field the mapper left `undefined` (absent in the CSV) keeps its
 *     stored value on update and takes the column default on insert. The mappers
 *     never emit an explicit null for these, so NULL in the JSON means "absent".
 *     Exception: `CordisParticipation.endOfParticipation` and `.active` take their
 *     default (false / true) in the SELECT, so an absent value also resets a stored
 *     one on update. The mapper always sends both (cordisSchema.ts
 *     mapOrganizationAndParticipationRow), so the import never hits this;
 *     tests/cordis-write-batches.live.test.ts pins it (NG-408);
 *   - `CordisOrganization.updatedAt` (Prisma `@updatedAt`) is stamped here.
 *
 * Dates are sent as ISO strings and cast with `::timestamp(3)`, which drops the
 * trailing `Z` and stores the UTC wall time, as Prisma does. BigInts are sent as
 * decimal strings.
 */
import { prisma } from '@/lib/db';
import type {
  ParsedCordisOrganization,
  ParsedCordisParticipation,
  ParsedCordisProject,
  ParsedCordisSciVoc,
  ParsedCordisTopic,
} from './cordisSchema';

const iso = (d: Date | undefined): string | null => (d ? d.toISOString() : null);
const big = (v: bigint | undefined): string | null => (v === undefined ? null : v.toString());

/** Last row wins for a repeated key, as sequential upserts did. */
function lastByKey<T>(rows: T[], keyOf: (row: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) byKey.set(keyOf(row), row);
  return [...byKey.values()];
}

export async function upsertProjectRows(rows: ParsedCordisProject[]): Promise<void> {
  const payload = lastByKey(rows, (p) => p.id).map((p) => ({
    id: p.id,
    rcn: p.rcn ?? null,
    acronym: p.acronym ?? null,
    title: p.title,
    objective: p.objective ?? null,
    status: p.status ?? null,
    framework: p.framework,
    masterCall: p.masterCall ?? null,
    subCall: p.subCall ?? null,
    fundingScheme: p.fundingScheme ?? null,
    legalBasis: p.legalBasis ?? null,
    startDate: iso(p.startDate),
    endDate: iso(p.endDate),
    ecSignatureDate: iso(p.ecSignatureDate),
    totalCost: big(p.totalCost),
    ecMaxContribution: big(p.ecMaxContribution),
    grantDoi: p.grantDoi ?? null,
    contentUpdateDate: iso(p.contentUpdateDate),
    rawJson: p.rawJson || {},
  }));
  if (payload.length === 0) return;

  await prisma.$executeRaw`
    INSERT INTO "CordisProject" (
      "id", "rcn", "acronym", "title", "objective", "status", "framework", "masterCall", "subCall",
      "fundingScheme", "legalBasis", "startDate", "endDate", "ecSignatureDate", "totalCost",
      "ecMaxContribution", "grantDoi", "contentUpdateDate", "rawJson"
    )
    SELECT x."id", x."rcn", x."acronym", x."title", x."objective", x."status", x."framework",
           x."masterCall", x."subCall", x."fundingScheme", x."legalBasis",
           x."startDate"::timestamp(3), x."endDate"::timestamp(3), x."ecSignatureDate"::timestamp(3),
           x."totalCost"::bigint, x."ecMaxContribution"::bigint, x."grantDoi",
           x."contentUpdateDate"::timestamp(3), x."rawJson"
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        "id" text, "rcn" text, "acronym" text, "title" text, "objective" text, "status" text,
        "framework" text, "masterCall" text, "subCall" text, "fundingScheme" text, "legalBasis" text,
        "startDate" text, "endDate" text, "ecSignatureDate" text, "totalCost" text,
        "ecMaxContribution" text, "grantDoi" text, "contentUpdateDate" text, "rawJson" jsonb
      )
    ON CONFLICT ("id") DO UPDATE SET
      "acronym" = COALESCE(EXCLUDED."acronym", "CordisProject"."acronym"),
      "title" = EXCLUDED."title",
      "objective" = COALESCE(EXCLUDED."objective", "CordisProject"."objective"),
      "status" = COALESCE(EXCLUDED."status", "CordisProject"."status"),
      "startDate" = COALESCE(EXCLUDED."startDate", "CordisProject"."startDate"),
      "endDate" = COALESCE(EXCLUDED."endDate", "CordisProject"."endDate"),
      "totalCost" = COALESCE(EXCLUDED."totalCost", "CordisProject"."totalCost"),
      "ecMaxContribution" = COALESCE(EXCLUDED."ecMaxContribution", "CordisProject"."ecMaxContribution"),
      "contentUpdateDate" = COALESCE(EXCLUDED."contentUpdateDate", "CordisProject"."contentUpdateDate"),
      "rawJson" = EXCLUDED."rawJson"
  `;
}

export async function upsertOrganizationRows(rows: ParsedCordisOrganization[]): Promise<void> {
  const payload = lastByKey(rows, (o) => o.organisationId).map((o) => ({
    organisationId: o.organisationId,
    name: o.name,
    nameNormalized: o.nameNormalized ?? null,
    shortName: o.shortName ?? null,
    vatNumber: o.vatNumber ?? null,
    activityType: o.activityType ?? null,
    sme: o.sme,
    country: o.country ?? null,
    city: o.city ?? null,
    postCode: o.postCode ?? null,
    nutsCode: o.nutsCode ?? null,
    geolocation: o.geolocation ?? null,
    url: o.url ?? null,
    isTurkish: o.isTurkish,
    rawJson: o.rawJson || {},
  }));
  if (payload.length === 0) return;

  await prisma.$executeRaw`
    INSERT INTO "CordisOrganization" (
      "organisationId", "name", "nameNormalized", "shortName", "vatNumber", "activityType", "sme",
      "country", "city", "postCode", "nutsCode", "geolocation", "url", "isTurkish", "rawJson", "updatedAt"
    )
    SELECT x."organisationId", x."name", x."nameNormalized", x."shortName", x."vatNumber", x."activityType",
           COALESCE(x."sme", false), x."country", x."city", x."postCode", x."nutsCode", x."geolocation",
           x."url", COALESCE(x."isTurkish", false), x."rawJson", (now() AT TIME ZONE 'UTC')
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        "organisationId" text, "name" text, "nameNormalized" text, "shortName" text, "vatNumber" text,
        "activityType" text, "sme" boolean, "country" text, "city" text, "postCode" text, "nutsCode" text,
        "geolocation" text, "url" text, "isTurkish" boolean, "rawJson" jsonb
      )
    ON CONFLICT ("organisationId") DO UPDATE SET
      "name" = EXCLUDED."name",
      "nameNormalized" = COALESCE(EXCLUDED."nameNormalized", "CordisOrganization"."nameNormalized"),
      "shortName" = COALESCE(EXCLUDED."shortName", "CordisOrganization"."shortName"),
      "vatNumber" = COALESCE(EXCLUDED."vatNumber", "CordisOrganization"."vatNumber"),
      "activityType" = COALESCE(EXCLUDED."activityType", "CordisOrganization"."activityType"),
      "sme" = COALESCE(EXCLUDED."sme", "CordisOrganization"."sme"),
      "country" = COALESCE(EXCLUDED."country", "CordisOrganization"."country"),
      "city" = COALESCE(EXCLUDED."city", "CordisOrganization"."city"),
      "isTurkish" = COALESCE(EXCLUDED."isTurkish", "CordisOrganization"."isTurkish"),
      "rawJson" = EXCLUDED."rawJson",
      "updatedAt" = (now() AT TIME ZONE 'UTC')
  `;
}

export async function upsertParticipationRows(rows: ParsedCordisParticipation[]): Promise<void> {
  const payload = lastByKey(rows, (pt) => `${pt.projectId}\u0001${pt.organisationId}`).map((pt) => ({
    projectId: pt.projectId,
    organisationId: pt.organisationId,
    role: pt.role,
    order: pt.order ?? null,
    ecContribution: big(pt.ecContribution),
    netEcContribution: big(pt.netEcContribution),
    totalCost: big(pt.totalCost),
    endOfParticipation: pt.endOfParticipation ?? null,
    active: pt.active ?? null,
  }));
  if (payload.length === 0) return;

  await prisma.$executeRaw`
    INSERT INTO "CordisParticipation" (
      "projectId", "organisationId", "role", "order", "ecContribution", "netEcContribution",
      "totalCost", "endOfParticipation", "active"
    )
    SELECT x."projectId", x."organisationId", x."role", x."order",
           x."ecContribution"::bigint, x."netEcContribution"::bigint, x."totalCost"::bigint,
           COALESCE(x."endOfParticipation", false), COALESCE(x."active", true)
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        "projectId" text, "organisationId" text, "role" text, "order" int, "ecContribution" text,
        "netEcContribution" text, "totalCost" text, "endOfParticipation" boolean, "active" boolean
      )
    ON CONFLICT ("projectId", "organisationId") DO UPDATE SET
      "role" = EXCLUDED."role",
      "order" = COALESCE(EXCLUDED."order", "CordisParticipation"."order"),
      "ecContribution" = COALESCE(EXCLUDED."ecContribution", "CordisParticipation"."ecContribution"),
      "netEcContribution" = COALESCE(EXCLUDED."netEcContribution", "CordisParticipation"."netEcContribution"),
      "endOfParticipation" = COALESCE(EXCLUDED."endOfParticipation", "CordisParticipation"."endOfParticipation"),
      "active" = COALESCE(EXCLUDED."active", "CordisParticipation"."active")
  `;
}

export async function upsertTopicRows(rows: ParsedCordisTopic[]): Promise<void> {
  const payload = lastByKey(rows, (t) => `${t.projectId}\u0001${t.topicCode}`).map((t) => ({
    projectId: t.projectId,
    topicCode: t.topicCode,
    topicTitle: t.topicTitle ?? null,
  }));
  if (payload.length === 0) return;

  await prisma.$executeRaw`
    INSERT INTO "CordisProjectTopic" ("projectId", "topicCode", "topicTitle")
    SELECT x."projectId", x."topicCode", x."topicTitle"
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        "projectId" text, "topicCode" text, "topicTitle" text
      )
    ON CONFLICT ("projectId", "topicCode") DO UPDATE SET
      "topicTitle" = COALESCE(EXCLUDED."topicTitle", "CordisProjectTopic"."topicTitle")
  `;
}

export async function upsertSciVocRows(rows: ParsedCordisSciVoc[]): Promise<void> {
  const payload = lastByKey(rows, (s) => `${s.projectId}\u0001${s.scivocCode}`).map((s) => ({
    projectId: s.projectId,
    scivocCode: s.scivocCode,
    scivocPath: s.scivocPath ?? null,
    scivocTitle: s.scivocTitle ?? null,
  }));
  if (payload.length === 0) return;

  await prisma.$executeRaw`
    INSERT INTO "CordisProjectSciVoc" ("projectId", "scivocCode", "scivocPath", "scivocTitle")
    SELECT x."projectId", x."scivocCode", x."scivocPath", x."scivocTitle"
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        "projectId" text, "scivocCode" text, "scivocPath" text, "scivocTitle" text
      )
    ON CONFLICT ("projectId", "scivocCode") DO UPDATE SET
      "scivocPath" = COALESCE(EXCLUDED."scivocPath", "CordisProjectSciVoc"."scivocPath"),
      "scivocTitle" = COALESCE(EXCLUDED."scivocTitle", "CordisProjectSciVoc"."scivocTitle")
  `;
}
