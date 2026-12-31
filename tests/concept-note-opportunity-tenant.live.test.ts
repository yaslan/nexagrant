import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, prisma } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-672 — `createConceptNote` wrote a concept note with the client-supplied
 * `opportunityId` without checking that the opportunity belongs to the session
 * tenant. Tenant A could therefore create `tenantId=A, opportunityId=B`
 * (CRW-NG probe, NG-666 Ö-A). `saveSectionContent` also took `noteId` without
 * `isPresentId`, so a missing id reached `findFirst({ where: { id: undefined,
 * tenantId } })`, which Prisma reads as "no id filter".
 *
 * `.live`: needs the Postgres from docker. Skips itself when the database is
 * unreachable (`skipOrFailInCi` fails it in CI instead of skipping silently).
 * The file runs as the BYPASSRLS app role for the same reason as
 * concept-template-tenant-scope.live.test.ts: the code's own tenant arm must be
 * the only thing that refuses.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;

const dbReachable =
  admin !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'concept-note opportunity tenant-scope test';

if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');

/** Mutable so each arm can act as a different tenant. */
const scope = vi.hoisted(() => ({ tenantId: '', userId: 'user-ng672' }));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: scope.tenantId, userId: scope.userId }),
}));

vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: async () => undefined,
  assertModuleWrite: async () => undefined,
}));

vi.mock('@/lib/llm', () => ({
  generateText: async () => 'drafted text',
  generateCompletion: async () => ({ text: 'drafted text', inputTokens: 1, outputTokens: 1, credits: 1 }),
  embeddingConfigured: () => true,
}));

vi.mock('@/lib/rag', () => ({
  retrieveChunks: async () => [],
  buildRagContext: async () => '',
}));

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { createConceptNote, saveSectionContent } = await import(
  '@/app/[locale]/(app)/[workspace]/concept-notes/actions'
);
const { generateConceptNoteDraft, saveConceptNote } = await import('@/modules/m2/server/actions');

/** Every row this file creates carries the run tag, so cleanup cannot over-reach. */
const RUN = `ng672-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const db = (): PrismaClient => admin!;

interface Fixture {
  tenantId: string;
  opportunityId: string;
  templateId: string;
}

async function makeTenant(label: string): Promise<Fixture> {
  const tenant = await db().tenant.create({
    data: { name: `Tenant ${label} ${RUN}`, slug: `${RUN}-${label}`, country: 'TR', orgType: 'SME' },
  });
  const workspace = await db().workspace.create({
    data: { tenantId: tenant.id, name: `WS ${label}`, slug: `${RUN}-${label}-ws` },
  });
  const opportunity = await db().opportunity.create({
    data: {
      tenantId: tenant.id,
      workspaceId: workspace.id,
      title: `Opp ${label} ${RUN}`,
      stage: 'G2',
      status: 'ACTIVE',
    },
  });
  const template = await db().conceptTemplate.create({
    data: {
      tenantId: tenant.id,
      key: `${RUN}-${label}-tpl`,
      name: `Template ${label}`,
      version: '1',
      schema: [{ key: 'summary', labelKey: 'Summary', maxWords: 50, promptKey: 'p' }],
    },
  });
  return { tenantId: tenant.id, opportunityId: opportunity.id, templateId: template.id };
}

describe.skipIf(!dbReachable)('concept note binds only to an opportunity of the session tenant', () => {
  let a: Fixture;
  let b: Fixture;

  beforeAll(async () => {
    a = await makeTenant('a');
    b = await makeTenant('b');
  });

  afterAll(async () => {
    if (!dbReachable) return;
    await db().conceptNote.deleteMany({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } });
    await db().conceptTemplate.deleteMany({ where: { key: { startsWith: RUN } } });
    await db().opportunity.deleteMany({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } });
    await db().workspace.deleteMany({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } });
    await db().tenant.deleteMany({ where: { id: { in: [a.tenantId, b.tenantId] } } });
    await db().$disconnect();
  });

  /** Concept notes of `tenantId` bound to `opportunityId`. */
  async function notesFor(tenantId: string, opportunityId: string): Promise<number> {
    return db().conceptNote.count({ where: { tenantId, opportunityId } });
  }

  /** Concept notes that name `opportunityId` under any tenant. */
  async function notesAnyTenant(opportunityId: string): Promise<number> {
    return db().conceptNote.count({ where: { opportunityId } });
  }

  it('refuses another tenant\'s opportunity and writes no row', async () => {
    scope.tenantId = a.tenantId;
    const before = await notesAnyTenant(b.opportunityId);

    await expect(createConceptNote(b.opportunityId, a.templateId)).rejects.toThrow();

    expect(await notesAnyTenant(b.opportunityId)).toBe(before);
    expect(await notesFor(a.tenantId, b.opportunityId)).toBe(0);
  });

  it('refuses a nonexistent opportunity id and writes no row', async () => {
    scope.tenantId = a.tenantId;
    const missing = `${RUN}-no-such-opp`;

    await expect(createConceptNote(missing, a.templateId)).rejects.toThrow();

    expect(await notesFor(a.tenantId, missing)).toBe(0);
  });

  it('refuses an empty opportunity id and writes no row', async () => {
    scope.tenantId = a.tenantId;
    const before = await db().conceptNote.count({ where: { tenantId: a.tenantId } });

    await expect(createConceptNote('', a.templateId)).rejects.toThrow();

    expect(await db().conceptNote.count({ where: { tenantId: a.tenantId } })).toBe(before);
  });

  it('counterfactual: its own opportunity still gets a note', async () => {
    scope.tenantId = a.tenantId;

    const note = await createConceptNote(a.opportunityId, a.templateId);

    expect(note.tenantId).toBe(a.tenantId);
    expect(note.opportunityId).toBe(a.opportunityId);
    expect(await notesFor(a.tenantId, a.opportunityId)).toBe(1);
  });

  // The same pattern on the M2 action paths (NG-672 scan). Each one must refuse
  // another tenant's opportunity before it writes.
  it('M2 generateConceptNoteDraft refuses another tenant\'s opportunity and writes no row', async () => {
    scope.tenantId = a.tenantId;
    const before = await notesAnyTenant(b.opportunityId);

    const result = await generateConceptNoteDraft(b.opportunityId, a.templateId, { summary: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await notesAnyTenant(b.opportunityId)).toBe(before);
  });

  it('M2 saveConceptNote refuses another tenant\'s opportunity and writes no row', async () => {
    scope.tenantId = a.tenantId;
    const before = await notesAnyTenant(b.opportunityId);

    const result = await saveConceptNote({
      opportunityId: b.opportunityId,
      templateId: a.templateId,
      content: { summary: 'x' },
    });

    expect(result).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await notesAnyTenant(b.opportunityId)).toBe(before);
  });

  it('saveSectionContent refuses a missing note id and leaves other notes untouched', async () => {
    scope.tenantId = a.tenantId;
    // A note of tenant A whose content must not change.
    const victim = await db().conceptNote.findFirst({
      where: { tenantId: a.tenantId, opportunityId: a.opportunityId },
    });
    expect(victim).not.toBeNull();
    const before = JSON.stringify(victim!.content);

    // Client sends no note id: the action must refuse, not pick the first row.
    const result = await saveSectionContent(undefined as unknown as string, 'summary', 'INJECTED');

    expect(result).toEqual({ success: false });
    const after = await db().conceptNote.findUnique({ where: { id: victim!.id } });
    expect(JSON.stringify(after!.content)).toBe(before);
  });
});
