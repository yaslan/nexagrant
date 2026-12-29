import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-464 — the opportunity task actions, against a fake transaction.
 *
 *  - the tenant and the creator come from the session; a caller-sent `tenantId` or
 *    `createdByUserId` is refused (`.strict()`), not written;
 *  - an assignee who is not a live member of this tenant reaching the card's workspace is refused
 *    before anything is written (IDOR);
 *  - bad input (blank title, unknown zone, non-ISO due) never reaches the database;
 *  - the pure helpers: workspace coverage, doneAt, the browser's due instant.
 *
 * The real database, RLS and the composite foreign key: tests/opportunity-task.live.test.ts.
 */

const m = vi.hoisted(() => ({
  session: { user: { id: 'user-a' }, tenantId: 'tenant-a', role: 'TENANT_OWNER' } as Record<string, unknown> | null,
  opportunity: { id: 'opp-1', workspaceId: 'ws-1' } as { id: string; workspaceId: string } | null,
  membership: { workspaceIds: [] as string[] } as { workspaceIds: string[] } | null,
  task: { id: 'task-1', doneAt: null as Date | null, opportunity: { workspaceId: 'ws-1' } } as
    | { id: string; doneAt: Date | null; opportunity: { workspaceId: string } }
    | null,
  created: [] as Record<string, unknown>[],
  updated: [] as Record<string, unknown>[],
  tenantSeen: [] as string[],
}));

const row = (data: Record<string, unknown>) => ({
  id: 'task-1',
  title: (data.title as string) ?? 'T',
  status: (data.status as string) ?? 'TODO',
  assigneeUserId: (data.assigneeUserId as string | null) ?? null,
  dueAt: (data.dueAt as Date | null) ?? null,
  dueTz: (data.dueTz as string | null) ?? null,
  doneAt: (data.doneAt as Date | null) ?? null,
  createdAt: new Date('2026-12-07T10:00:00.000Z'),
  assignee: null,
});

const tx = {
  opportunity: { findFirst: vi.fn(async () => m.opportunity) },
  membership: { findFirst: vi.fn(async () => m.membership) },
  opportunityTask: {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      m.created.push(data);
      return row(data);
    }),
    findFirst: vi.fn(async ({ select }: { select: Record<string, unknown> }) =>
      'assignee' in select ? row(m.updated.at(-1) ?? {}) : m.task,
    ),
    updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      m.updated.push(data);
      return { count: 1 };
    }),
  },
};

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => m.session) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// NG-658: the M5 gate is covered by tests/pipeline-m5-gate.live.test.ts; these tests are about other rules.
vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: vi.fn(async () => undefined),
  checkModuleAccess: vi.fn(async () => ({ allowed: true, status: 'ON', reason: 'OK' })),
}));
vi.mock('@/lib/billing/pilot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/pilot')>();
  return { ...actual, assertTenantWritable: vi.fn(async () => undefined) };
});
vi.mock('@/lib/db', () => ({
  prisma: {},
  withTenant: vi.fn(async (tenantId: string, cb: (t: typeof tx) => unknown) => {
    m.tenantSeen.push(tenantId);
    return cb(tx);
  }),
}));

const { createOpportunityTaskAction, updateOpportunityTaskAction } = await import(
  '@/app/[locale]/(app)/[workspace]/pipeline/[id]/task-actions'
);
const { memberCoversWorkspace, nextDoneAt, toDueInstant } = await import('@/lib/k5-pipeline/opportunity-tasks');

const VALID = {
  opportunityId: 'opp-1',
  title: 'Ortak mektuplarını topla',
  assigneeUserId: 'user-b' as string | null,
  dueAt: '2027-01-15T14:00:00.000Z' as string | null,
  dueTz: 'Europe/Istanbul' as string | null,
};

beforeEach(() => {
  m.session = { user: { id: 'user-a' }, tenantId: 'tenant-a', role: 'TENANT_OWNER' };
  m.opportunity = { id: 'opp-1', workspaceId: 'ws-1' };
  m.membership = { workspaceIds: [] };
  m.task = { id: 'task-1', doneAt: null, opportunity: { workspaceId: 'ws-1' } };
  m.created = [];
  m.updated = [];
  m.tenantSeen = [];
  vi.clearAllMocks();
});

describe('createOpportunityTaskAction', () => {
  test('writes under the session tenant and user, with the due instant and zone', async () => {
    const res = await createOpportunityTaskAction({ ...VALID, title: '  Ortak mektuplarını topla  ' });
    expect(res.success).toBe(true);
    expect(m.tenantSeen).toEqual(['tenant-a']);
    expect(m.created).toEqual([
      {
        tenantId: 'tenant-a',
        opportunityId: 'opp-1',
        title: 'Ortak mektuplarını topla',
        assigneeUserId: 'user-b',
        dueAt: new Date('2027-01-15T14:00:00.000Z'),
        dueTz: 'Europe/Istanbul',
        createdByUserId: 'user-a',
      },
    ]);
    // The membership check names this tenant and the chosen user.
    expect(tx.membership.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: 'tenant-a', userId: 'user-b' }) }),
    );
  });

  test('a caller-sent tenantId or createdByUserId is refused, not written', async () => {
    for (const extra of [{ tenantId: 'tenant-b' }, { createdByUserId: 'someone-else' }]) {
      const res = await createOpportunityTaskAction({ ...VALID, ...extra } as typeof VALID);
      expect(res).toEqual({ success: false, error: 'TASK_INVALID_INPUT' });
    }
    expect(m.created).toEqual([]);
  });

  test('an assignee with no membership here is refused before any write (IDOR)', async () => {
    m.membership = null;
    expect(await createOpportunityTaskAction(VALID)).toEqual({ success: false, error: 'ASSIGNEE_NOT_MEMBER' });
    expect(m.created).toEqual([]);
  });

  test('a member barred from the card workspace is refused', async () => {
    m.membership = { workspaceIds: ['ws-other'] };
    expect(await createOpportunityTaskAction(VALID)).toEqual({ success: false, error: 'ASSIGNEE_NOT_MEMBER' });
    expect(m.created).toEqual([]);
  });

  test('unassigned needs no membership lookup', async () => {
    expect((await createOpportunityTaskAction({ ...VALID, assigneeUserId: null })).success).toBe(true);
    expect(tx.membership.findFirst).not.toHaveBeenCalled();
  });

  test('an opportunity that is not a live one of this tenant is refused', async () => {
    m.opportunity = null;
    expect(await createOpportunityTaskAction(VALID)).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });
    expect(m.created).toEqual([]);
  });

  test.each([
    ['blank title', { title: '   ' }],
    ['control character', { title: 'a\u0000b' }],
    ['title too long', { title: 'x'.repeat(201) }],
    ['unknown zone', { dueTz: 'Mars/Olympus' }],
    ['due not ISO', { dueAt: '15.01.2027 14:00' }],
  ])('bad input (%s) never reaches the database', async (_name, change) => {
    expect(await createOpportunityTaskAction({ ...VALID, ...change })).toEqual({ success: false, error: 'TASK_INVALID_INPUT' });
    expect(m.tenantSeen).toEqual([]);
  });

  test('no session, no write', async () => {
    m.session = null;
    expect(await createOpportunityTaskAction(VALID)).toEqual({ success: false, error: 'TENANT_SCOPE_REQUIRED' });
    expect(m.tenantSeen).toEqual([]);
  });
});

describe('updateOpportunityTaskAction', () => {
  test('DONE stamps doneAt; the write is scoped by tenantId', async () => {
    expect((await updateOpportunityTaskAction({ taskId: 'task-1', status: 'DONE' })).success).toBe(true);
    expect(tx.opportunityTask.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'task-1', tenantId: 'tenant-a' } }),
    );
    expect(m.updated[0]).toMatchObject({ status: 'DONE' });
    expect(m.updated[0]?.doneAt).toBeInstanceOf(Date);
  });

  test('reassigning to a non-member is refused before the write', async () => {
    m.membership = null;
    expect(await updateOpportunityTaskAction({ taskId: 'task-1', assigneeUserId: 'user-x' })).toEqual({
      success: false,
      error: 'ASSIGNEE_NOT_MEMBER',
    });
    expect(m.updated).toEqual([]);
  });

  test('a task that is not this tenant’s is not found', async () => {
    m.task = null;
    expect(await updateOpportunityTaskAction({ taskId: 'task-1', status: 'DONE' })).toEqual({
      success: false,
      error: 'TASK_NOT_FOUND',
    });
  });

  test('an unknown status or an empty change is invalid', async () => {
    expect(await updateOpportunityTaskAction({ taskId: 'task-1', status: 'LATER' as 'DONE' })).toEqual({
      success: false,
      error: 'TASK_INVALID_INPUT',
    });
    expect(await updateOpportunityTaskAction({ taskId: 'task-1' })).toEqual({ success: false, error: 'TASK_INVALID_INPUT' });
    expect(m.tenantSeen).toEqual([]);
  });
});

describe('pure helpers', () => {
  test('memberCoversWorkspace: empty list = every workspace', () => {
    expect(memberCoversWorkspace([], 'ws-1')).toBe(true);
    expect(memberCoversWorkspace(['ws-1', 'ws-2'], 'ws-1')).toBe(true);
    expect(memberCoversWorkspace(['ws-2'], 'ws-1')).toBe(false);
  });

  test('nextDoneAt: stamped on DONE, kept while DONE, cleared when reopened', () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    const earlier = new Date('2026-12-01T09:00:00.000Z');
    expect(nextDoneAt('DONE', null, now)).toBe(now);
    expect(nextDoneAt('DONE', earlier, now)).toBe(earlier);
    expect(nextDoneAt('TODO', earlier, now)).toBeNull();
    expect(nextDoneAt('IN_PROGRESS', null, now)).toBeNull();
  });

  test('toDueInstant: a datetime-local value becomes a UTC instant with its zone', () => {
    const r = toDueInstant('2027-01-15T14:00', 'Europe/Istanbul');
    expect(r?.dueTz).toBe('Europe/Istanbul');
    expect(r?.dueAt).toBe(new Date('2027-01-15T14:00').toISOString());
    expect(toDueInstant('', 'UTC')).toBeNull();
    expect(toDueInstant('15.01.2027', 'UTC')).toBeNull();
  });
});
