import { beforeEach, describe, expect, it, vi } from 'vitest';

// NG-19 B-1: the role door of "Gönderdim" is decided in the action, before any write. These tests
// call the real action; the session, the database and the row writer are replaced.

const requireTenantAction = vi.hoisted(() => vi.fn());
const markRow = vi.hoisted(() => vi.fn(async () => 'marked' as const));

vi.mock('@/lib/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenant')>()),
  requireTenantAction,
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) => cb({}),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/modules/m8/server/outreach-sent', () => ({ markOutreachStepSent: markRow }));

const { ForbiddenRoleError } = await import('@/lib/tenant');
const { markOutreachStepSentAction } = await import('./actions');

describe('markOutreachStepSentAction (NG-19 B-1 role door)', () => {
  beforeEach(() => {
    markRow.mockClear();
    requireTenantAction.mockReset();
  });

  it.each(['PIPELINE_MANAGER', 'WRITER', 'MEMBER'])('%s is refused with FORBIDDEN_ROLE and nothing is written', async (role) => {
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role });
    const err = await markOutreachStepSentAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenRoleError);
    expect((err as InstanceType<typeof ForbiddenRoleError>).message).toContain('send_first_message');
    expect(markRow).not.toHaveBeenCalled();
  });

  it.each(['TENANT_OWNER', 'TENANT_ADMIN'])('%s may mark a visible draft', async (role) => {
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role });
    await expect(markOutreachStepSentAction('st-1')).resolves.toEqual({ ok: true });
    // NG-539: the signed-in user is the actor of the audit row.
    expect(markRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: 'tenant-1', stepId: 'st-1', actorId: 'user-1' }));
  });

  it('a malformed step id is "not markable" (Zod input check), not a thrown error', async () => {
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role: 'TENANT_OWNER' });
    await expect(markOutreachStepSentAction('')).resolves.toEqual({ ok: false, code: 'outreachNotMarkable' });
    await expect(markOutreachStepSentAction('x'.repeat(65))).resolves.toEqual({ ok: false, code: 'outreachNotMarkable' });
    expect(markRow).not.toHaveBeenCalled();
  });
});
