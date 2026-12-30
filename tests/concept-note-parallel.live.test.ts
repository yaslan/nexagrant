import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-474 — concept-note sections are drafted in parallel (at most 3 in flight), on a real
 * database, through the real `generateConceptNoteDraft` and the real `generateCompletion`.
 *
 * Only `fetch` (the Anthropic endpoint) is replaced, with a delay so the calls overlap and
 * a counter of how many are in flight at once.
 *
 *  - fully funded (4 credits, 4 sections): 4 AiUsageLog rows, 4 usage debits, the balance
 *    ends at exactly 0 (no double debit), the in-flight peak is 3, the note keeps template order;
 *  - underfunded (2 credits, 4 sections): 2 sections drafted and saved, 2 named as missing,
 *    the refused calls never reach the provider and write no usage row, the balance ends at 0.
 *
 * `.live`: needs the Postgres of `pnpm db:setup` and `pnpm db:rls-role` (DATABASE_URL and
 * DATABASE_URL_RLS_TEST). Run on a throwaway database (fabrika_test_ng<N>), never `fabrika`.
 */

const SUITE = 'concept-note-parallel.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng474-${Date.now().toString(36)}`;
const SECTION_KEYS = ['s1', 's2', 's3', 's4'];

const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  session: { tenantId: '', userId: '' },
  provider: { delayMs: 250, inFlight: 0, peak: 0, requests: 0 },
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, prop) => (prop === 'ANTHROPIC_API_KEY' ? 'test-key' : Reflect.get(target, prop)),
    }),
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: vi.fn(async () => ({ tenantId: state.session.tenantId, userId: state.session.userId })),
}));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: vi.fn(async () => undefined), assertModuleWrite: vi.fn(async () => undefined) }));
vi.mock('@/lib/ai/prompts/locale', () => ({ promptLocale: vi.fn(async () => 'en') }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { createDbClient } = await import('@/lib/db');
const { generateConceptNoteDraft } = await import('@/modules/m2/server/actions');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];

async function makeTenant(key: string, grant: number) {
  const t = await admin!.tenant.create({
    data: { name: `${RUN} ${key}`, slug: `${RUN}-${key}`, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  await admin!.creditLedger.create({ data: { tenantId: t.id, delta: grant, reason: 'purchase' } });
  const u = await admin!.user.create({ data: { email: `${RUN}-${key}@example.com`, name: key } });
  users.push(u.id);
  await admin!.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'MEMBER' } });
  const ws = await admin!.workspace.create({ data: { tenantId: t.id, name: key, slug: `${RUN}-${key}-ws` } });
  const opp = await admin!.opportunity.create({
    data: { tenantId: t.id, workspaceId: ws.id, title: `${RUN} opportunity ${key}` },
  });
  return { tenantId: t.id, userId: u.id, opportunityId: opp.id };
}

async function makeTemplate(): Promise<string> {
  const tpl = await admin!.conceptTemplate.create({
    data: {
      tenantId: null,
      key: `${RUN}-tpl`,
      name: `${RUN} template`,
      version: '1',
      schema: SECTION_KEYS.map((key) => ({ key, labelKey: key, promptKey: key, maxWords: 200 })),
    },
    select: { id: true },
  });
  return tpl.id;
}

async function balance(tenantId: string): Promise<number> {
  const r = await admin!.creditLedger.aggregate({ where: { tenantId }, _sum: { delta: true } });
  return r._sum.delta ?? 0;
}

function anthropicReply() {
  return new Response(
    JSON.stringify({
      content: [{ type: 'text', text: 'drafted section text' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 50 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/** Fake Anthropic endpoint: counts requests and how many are in flight at the same time. */
function stubProvider() {
  state.provider.requests = 0;
  state.provider.inFlight = 0;
  state.provider.peak = 0;
  vi.stubGlobal('fetch', async () => {
    state.provider.requests += 1;
    state.provider.inFlight += 1;
    state.provider.peak = Math.max(state.provider.peak, state.provider.inFlight);
    await new Promise((resolve) => setTimeout(resolve, state.provider.delayMs));
    state.provider.inFlight -= 1;
    return anthropicReply();
  });
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  ready = true;
});

afterAll(async () => {
  if (admin) {
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    await admin.user.deleteMany({ where: { id: { in: presentIds(users) } } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('concept-note parallel drafting on a real database (NG-474)', () => {
  beforeAll(() => {
    if (!ready) skipOrFailInCi(SUITE, skipReason || 'live database not ready');
  });

  test('fully funded: 4 sections, 4 usage rows, 4 debits, balance 0, at most 3 in flight', async () => {
    if (!ready) return;
    const templateId = await makeTemplate();
    const owner = await makeTenant('funded', SECTION_KEYS.length);
    state.session = { tenantId: owner.tenantId, userId: owner.userId };
    stubProvider();

    const result = await generateConceptNoteDraft(owner.opportunityId, templateId, {});

    expect(result).toMatchObject({ ok: true, missingSections: [] });
    expect(state.provider.requests).toBe(4);
    expect(state.provider.peak).toBe(3);

    const logs = await admin!.aiUsageLog.findMany({ where: { tenantId: owner.tenantId }, select: { credits: true, section: true } });
    expect(logs).toHaveLength(SECTION_KEYS.length);
    expect(logs.reduce((sum, l) => sum + l.credits, 0)).toBe(SECTION_KEYS.length);

    const debits = await admin!.creditLedger.findMany({
      where: { tenantId: owner.tenantId, reason: 'usage:M2', delta: { lt: 0 } },
      select: { delta: true },
    });
    expect(debits).toHaveLength(SECTION_KEYS.length);
    expect(debits.reduce((sum, d) => sum + d.delta, 0)).toBe(-SECTION_KEYS.length);
    expect(await balance(owner.tenantId)).toBe(0);

    const note = await admin!.conceptNote.findFirst({ where: { tenantId: owner.tenantId }, select: { content: true } });
    expect(Object.keys(note?.content as Record<string, string>)).toEqual(SECTION_KEYS);
  }, 30_000);

  test('underfunded: 2 of 4 sections drafted and saved, 2 named missing, refused calls write no usage row', async () => {
    if (!ready) return;
    const templateId = await makeTemplate();
    const owner = await makeTenant('underfunded', 2);
    state.session = { tenantId: owner.tenantId, userId: owner.userId };
    stubProvider();

    const result = await generateConceptNoteDraft(owner.opportunityId, templateId, {});

    expect(result).toMatchObject({ ok: true, partialReason: 'INSUFFICIENT_CREDITS' });
    expect(result.ok && result.missingSections).toHaveLength(2);
    // The refused calls are refused before the provider: only the funded ones reach it.
    expect(state.provider.requests).toBe(2);

    const logs = await admin!.aiUsageLog.findMany({ where: { tenantId: owner.tenantId }, select: { credits: true } });
    expect(logs).toHaveLength(2);
    expect(await balance(owner.tenantId)).toBe(0);
  }, 30_000);
});
