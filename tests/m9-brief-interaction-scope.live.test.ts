import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createDbClient, prisma } from '@/lib/db';
import { envValue } from './helpers/dotenv';
import { assertAppOwnerRole, skipOrFailInCi } from './helpers/live-db-role';

/**
 * NG-678 — the briefs screen sends `int-${Date.now()}` as `interactionId`, and
 * `MeetingBrief.interactionId` is globally unique. Two tenants that send the
 * same key (same millisecond, or one tenant writing a key the other is about to
 * use) used to collide: the second insert failed and the screen said the brief
 * was not saved. The key is now stored per tenant; the same tenant sending the
 * same key still updates its own row, and rows written before the change are
 * still found and updated.
 *
 * Runs over the real `@/lib/db` singleton (the BYPASSRLS app role) against the
 * isolated worktree database. The LLM and calendar sync are mocked; the table is
 * not.
 */

const ADMIN_URL = envValue('DATABASE_URL');
const admin: PrismaClient | undefined = ADMIN_URL ? createDbClient(ADMIN_URL) : undefined;
const dbReachable =
  admin !== undefined && (await admin.$queryRaw`SELECT 1`.then(() => true).catch(() => false));

const SUITE = 'm9 brief interaction key scope test';
if (dbReachable) await assertAppOwnerRole(prisma, SUITE);
else skipOrFailInCi(SUITE, 'Postgres is unreachable (`pnpm db:setup` on the worktree database)');

const h = vi.hoisted(() => ({ tenantId: '', generateText: vi.fn(async () => '### brief') }));

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: h.tenantId, userId: 'user-ng678' }),
}));
vi.mock('@/lib/modules/access', () => ({ assertModuleAccess: async () => undefined }));
vi.mock('@/lib/llm', () => ({ generateCompletion: async () => ({ text: await h.generateText() }) }));
vi.mock('@/lib/calendar/sync', () => ({ syncMeetingBriefToCalendar: async () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { generateMeetingBrief } = await import('@/modules/m9/server/actions');

const RUN = `ng678-${Date.now()}`;
const db = (): PrismaClient => admin!;
const PARTNER = `${RUN}-partner`;

async function makeTenant(label: string) {
  const tenant = await db().tenant.create({
    data: { name: `Tenant ${label} ${RUN}`, slug: `${RUN}-${label}`, country: 'TR', orgType: 'SME' },
  });
  return tenant.id;
}

/** Rows this run wrote for one tenant, identified by the run's partner name. */
const rowsOf = (tenantId: string) =>
  db().meetingBrief.findMany({
    where: { tenantId, partnerName: PARTNER },
    select: { id: true, interactionId: true, content: true },
    orderBy: { createdAt: 'asc' },
  });

const input = (interactionId: unknown) => ({
  interactionId: interactionId as string,
  partnerName: PARTNER,
  callTopic: 'NG-678 topic',
  meetingScheduledAt: new Date('2026-10-24T12:00:00.000Z'),
});

describe.skipIf(!dbReachable)('MeetingBrief: the interaction key is scoped per tenant', () => {
  let tenantA = '';
  let tenantB = '';

  beforeAll(async () => {
    tenantA = await makeTenant('a');
    tenantB = await makeTenant('b');
  });

  afterAll(async () => {
    if (!dbReachable) return;
    const tenants = { in: [tenantA, tenantB] };
    await db().meetingBrief.deleteMany({ where: { tenantId: tenants } });
    await db().tenant.deleteMany({ where: { slug: { startsWith: RUN } } });
    await admin?.$disconnect();
  });

  it('two tenants sending the same key both keep their brief', async () => {
    const SAME = `int-${RUN}-same`;

    h.tenantId = tenantA;
    const a = await generateMeetingBrief(input(SAME));
    h.tenantId = tenantB;
    const b = await generateMeetingBrief(input(SAME));

    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(a.brief?.id).toBeTruthy();
    expect(b.brief?.id).toBeTruthy();
    expect(a.brief?.id).not.toBe(b.brief?.id);
    // The screen and the .ics file name keep showing the key the client sent.
    expect(a.brief?.interactionId).toBe(SAME);
    expect(b.brief?.interactionId).toBe(SAME);

    expect(await rowsOf(tenantA)).toHaveLength(1);
    expect(await rowsOf(tenantB)).toHaveLength(1);
  });

  it('a second request with the same key from the same tenant updates its row, no new row', async () => {
    const KEY = `int-${RUN}-again`;
    h.tenantId = tenantA;

    const first = await generateMeetingBrief(input(KEY));
    h.generateText.mockResolvedValueOnce('### second version');
    const second = await generateMeetingBrief(input(KEY));

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(second.brief?.id).toBe(first.brief?.id);
    expect(second.brief?.content).toContain('second version');

    const rows = (await rowsOf(tenantA)).filter((r) => r.id === first.brief?.id);
    expect(rows).toHaveLength(1);
  });

  it('a row written before the change (raw key) is found and updated, not duplicated', async () => {
    const LEGACY = `${RUN}-legacy-key`;
    h.tenantId = tenantA;
    const legacy = await db().meetingBrief.create({
      data: { tenantId: tenantA, interactionId: LEGACY, content: 'OLD BODY', partnerName: PARTNER },
    });

    h.generateText.mockResolvedValueOnce('### refreshed');
    const res = await generateMeetingBrief(input(LEGACY));

    expect(res.success).toBe(true);
    expect(res.brief?.id).toBe(legacy.id);
    expect(res.brief?.interactionId).toBe(LEGACY);
    const after = await db().meetingBrief.findUnique({ where: { id: legacy.id } });
    expect(after?.content).toContain('refreshed');
    expect(await db().meetingBrief.count({ where: { tenantId: tenantA, partnerName: PARTNER, interactionId: LEGACY } })).toBe(1);
  });

  it('a legacy raw key of another tenant is not adopted', async () => {
    const LEGACY_B = `${RUN}-b-legacy`;
    await db().meetingBrief.create({
      data: { tenantId: tenantB, interactionId: LEGACY_B, content: 'B BODY', partnerName: 'other-run' },
    });

    h.tenantId = tenantA;
    const res = await generateMeetingBrief(input(LEGACY_B));

    expect(res.success).toBe(true);
    const bRow = await db().meetingBrief.findFirst({ where: { tenantId: tenantB, partnerName: 'other-run' } });
    expect(bRow?.content).toBe('B BODY');
    expect(res.brief?.id).not.toBe(bRow?.id);
  });

  it.each([
    ['empty string', ''],
    ['whitespace', '   '],
    ['undefined', undefined],
    ['number', 12345],
    ['null', null],
  ])('refuses a %s key before the model is called or a row is written', async (_label, key) => {
    h.tenantId = tenantA;
    h.generateText.mockClear();
    const before = await db().meetingBrief.count({ where: { tenantId: tenantA, partnerName: PARTNER } });

    const res = await generateMeetingBrief(input(key));

    expect(res.success).toBe(false);
    expect(res.brief).toBeNull();
    expect(h.generateText).not.toHaveBeenCalled();
    expect(await db().meetingBrief.count({ where: { tenantId: tenantA, partnerName: PARTNER } })).toBe(before);
  });
});
