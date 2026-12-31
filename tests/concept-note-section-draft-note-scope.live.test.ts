import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, prisma } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-672 S-1 — `generateSectionDraft` took `noteId` from the client and, when it
 * was missing, `findFirst({ where: { id: undefined, tenantId } })` matched the
 * tenant's first note, so the AI draft overwrote it. A note of another tenant (or
 * no note) still reached the model and was billed before the write was refused.
 *
 * The fix refuses before the RAG lookup and the model call: no credits, no write.
 * The write-time tenant filter stays.
 *
 * `.live`: needs the Postgres from docker. Skips itself when the database is
 * unreachable (`skipOrFailInCi` fails it in CI instead of skipping silently).
 * Runs as the app owner role (see assertAppOwnerRole), so the code's own tenant
 * filter is the only thing that refuses.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;

const dbReachable =
  admin !== undefined &&
  (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'concept-note section draft note-scope test';

if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`docker compose up -d`)');

/** Mutable so each arm can act as a different tenant. */
const scope = vi.hoisted(() => ({ tenantId: '', userId: 'user-ng672-s1' }));
/** Counts model calls: a refused draft must not reach the model. */
const llm = vi.hoisted(() => ({ calls: 0 }));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: scope.tenantId, userId: scope.userId }),
}));

vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: async () => undefined,
  assertModuleWrite: async () => undefined,
}));

vi.mock('@/lib/llm', () => ({
  generateText: async () => 'AI-DRAFT',
  generateCompletion: async () => {
    llm.calls += 1;
    return { text: 'AI-DRAFT', inputTokens: 1, outputTokens: 1, credits: 1 };
  },
  embeddingConfigured: () => true,
}));

vi.mock('@/lib/rag', () => ({
  retrieveChunks: async () => [],
  buildRagContext: async () => '',
}));

vi.mock('@/lib/ai/prompts/locale', () => ({ promptLocale: async () => 'en' }));

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { generateSectionDraft } = await import('@/app/[locale]/(app)/[workspace]/concept-notes/actions');
const { isConceptNoteNotFound } = await import('@/modules/m2/concept-note-not-found');

/** Every row this file creates carries the run tag, so cleanup cannot over-reach. */
const RUN = `ng672s1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const db = (): PrismaClient => admin!;

interface Fixture {
  tenantId: string;
  opportunityId: string;
  templateId: string;
  noteId: string;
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
  const note = await db().conceptNote.create({
    data: {
      tenantId: tenant.id,
      opportunityId: opportunity.id,
      templateId: template.id,
      content: { summary: `ORIGINAL-${label}` },
      status: 'draft',
      version: 1,
      createdBy: scope.userId,
    },
  });
  return { tenantId: tenant.id, opportunityId: opportunity.id, templateId: template.id, noteId: note.id };
}

describe.skipIf(!dbReachable)('generateSectionDraft writes only to a note of the session tenant', () => {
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

  beforeEach(() => {
    llm.calls = 0;
  });

  /** The `content` of a note, read as the admin role (no tenant filter). */
  async function contentOf(noteId: string): Promise<string> {
    const row = await db().conceptNote.findUnique({ where: { id: noteId } });
    return JSON.stringify(row?.content ?? null);
  }

  // Each refused id: the action must refuse with the not-found digest, call no
  // model, and leave both tenants' notes exactly as they were.
  it.each([
    ['undefined', () => undefined],
    ['the empty text', () => ''],
    ['the whitespace text', () => '   '],
    ['a nonexistent note id', () => `${RUN}-no-such-note`],
    ['another tenant\'s note id', () => b.noteId],
  ])('refuses %s with no model call and no write', async (_name, pickId) => {
    scope.tenantId = a.tenantId;
    const aBefore = await contentOf(a.noteId);
    const bBefore = await contentOf(b.noteId);

    const outcome = await generateSectionDraft(
      pickId() as unknown as string,
      'summary',
      'Summary',
      50,
      'Opportunity'
    ).then(
      (value) => ({ resolved: true as const, value }),
      (error: unknown) => ({ resolved: false as const, error })
    );

    expect(outcome.resolved).toBe(false);
    if (!outcome.resolved) expect(isConceptNoteNotFound(outcome.error)).toBe(true);
    expect(llm.calls).toBe(0);
    expect(await contentOf(a.noteId)).toBe(aBefore);
    expect(await contentOf(b.noteId)).toBe(bBefore);
  });

  // Counterfactual: the tenant's own note still gets its draft, once, and the
  // draft is saved into that note.
  it('drafts into the tenant\'s own note', async () => {
    scope.tenantId = a.tenantId;

    const result = await generateSectionDraft(a.noteId, 'summary', 'Summary', 50, 'Opportunity');

    expect(result.text).toBe('AI-DRAFT');
    expect(llm.calls).toBe(1);
    const row = await db().conceptNote.findUnique({ where: { id: a.noteId } });
    expect((row!.content as Record<string, string>).summary).toBe('AI-DRAFT');
    expect(await contentOf(b.noteId)).toContain('ORIGINAL-b');
  });
});
