import { beforeEach, describe, expect, it, vi } from 'vitest';

// NG-19 B-1: the role door of "Gönderdim" is decided in the action, before any write.
// NG-540: the M8 module door (switched on, inside the plan) is decided there too.
// These tests call the real action and the real module decision (checkModuleAccess ->
// decideModuleAccess); only the session, the ModuleState/entitlement reads, the tenant
// scope and the row writer are replaced.

const requireTenantAction = vi.hoisted(() => vi.fn());
const markRow = vi.hoisted(() => vi.fn(async () => 'marked' as const));
const returnRow = vi.hoisted(() => vi.fn(async (): Promise<string> => 'returned'));
const h = vi.hoisted(() => ({
  auth: vi.fn(),
  moduleStateFindMany: vi.fn(),
  getEntitlements: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ auth: h.auth }));
vi.mock('@/lib/billing', () => ({ getEntitlements: h.getEntitlements }));
vi.mock('@/lib/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenant')>()),
  requireTenantAction,
}));
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) =>
    cb({ moduleState: { findMany: h.moduleStateFindMany } }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/modules/m8/server/outreach-sent', () => ({ markOutreachStepSent: markRow, returnOutreachStepToDraft: returnRow }));

const { ForbiddenRoleError } = await import('@/lib/tenant');
const { ModuleAccessError } = await import('@/lib/modules/access');
const { markOutreachStepSentAction, returnOutreachStepToDraftAction } = await import('./actions');

const SESSION = {
  user: { id: 'user-1' },
  tenantId: 'tenant-1',
  role: 'TENANT_OWNER',
  workspaceIds: ['ws-1'],
  isPlatformAdmin: false,
};

/** M8 at `status` for tenant-1, and the plan's module list (`allowed`) with optional limits. */
function arrangeM8(opts: { status: string; allowed: string[]; limits?: Record<string, { readOnly?: boolean }> }) {
  h.auth.mockResolvedValue(SESSION);
  h.moduleStateFindMany.mockResolvedValue([{ moduleId: 'M8', status: opts.status }]);
  h.getEntitlements.mockResolvedValue({
    allowedModules: opts.allowed,
    moduleLimits: opts.limits ?? {},
    seats: 6,
    workspaces: 1,
    aiCreditsMonthly: 500,
  });
}

describe('markOutreachStepSentAction (NG-19 B-1 role door, NG-540 M8 module door)', () => {
  beforeEach(() => {
    markRow.mockClear();
    requireTenantAction.mockReset();
    h.auth.mockReset();
    h.moduleStateFindMany.mockReset();
    h.getEntitlements.mockReset();
    // Default: M8 ON and inside the plan, so each test changes only the fact it is about.
    arrangeM8({ status: 'ON', allowed: ['M8'] });
  });

  it.each(['PIPELINE_MANAGER', 'WRITER', 'MEMBER'])('%s is refused with FORBIDDEN_ROLE and nothing is written', async (role) => {
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role });
    const err = await markOutreachStepSentAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenRoleError);
    expect((err as InstanceType<typeof ForbiddenRoleError>).message).toContain('send_first_message');
    expect(markRow).not.toHaveBeenCalled();
  });

  it.each(['TENANT_OWNER', 'TENANT_ADMIN'])('%s with M8 on and in the plan may mark a visible draft', async (role) => {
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

  it('M8 switched off (OFF) → refused with MODULE_OFF, nothing written', async () => {
    arrangeM8({ status: 'OFF', allowed: ['M8'] });
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', role: 'TENANT_OWNER' });
    const err = await markOutreachStepSentAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as InstanceType<typeof ModuleAccessError>).reason).toBe('MODULE_OFF');
    expect((err as InstanceType<typeof ModuleAccessError>).digest).toBe('MODULE_ACCESS_DENIED');
    expect(markRow).not.toHaveBeenCalled();
  });

  it('M8 on but outside the plan → refused with PLAN_UPGRADE_REQUIRED, nothing written', async () => {
    arrangeM8({ status: 'ON', allowed: ['M1', 'M2'] });
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', role: 'TENANT_OWNER' });
    const err = await markOutreachStepSentAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as InstanceType<typeof ModuleAccessError>).reason).toBe('PLAN_UPGRADE_REQUIRED');
    expect(markRow).not.toHaveBeenCalled();
  });

  it('M8 on and in the plan, but the plan grants it read only → refused with READ_ONLY_PLAN (a write)', async () => {
    arrangeM8({ status: 'ON', allowed: ['M8'], limits: { M8: { readOnly: true } } });
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', role: 'TENANT_OWNER' });
    const err = await markOutreachStepSentAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect((err as InstanceType<typeof ModuleAccessError>).reason).toBe('READ_ONLY_PLAN');
    expect(markRow).not.toHaveBeenCalled();
  });
});

describe('returnOutreachStepToDraftAction (NG-577 "Taslağa al"): the same doors as "Gönderdim"', () => {
  beforeEach(() => {
    returnRow.mockClear();
    requireTenantAction.mockReset();
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role: 'TENANT_OWNER' });
    arrangeM8({ status: 'ON', allowed: ['M8'] });
  });

  it.each(['PIPELINE_MANAGER', 'WRITER', 'MEMBER'])('%s is refused with FORBIDDEN_ROLE and nothing is written', async (role) => {
    requireTenantAction.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1', role });
    const err = await returnOutreachStepToDraftAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenRoleError);
    expect(returnRow).not.toHaveBeenCalled();
  });

  it('an allowed role writes once, as the signed-in user', async () => {
    await expect(returnOutreachStepToDraftAction('st-1')).resolves.toEqual({ ok: true });
    expect(returnRow).toHaveBeenCalledTimes(1);
    expect(returnRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: 'tenant-1', stepId: 'st-1', actorId: 'user-1' }));
  });

  it('a malformed id, and a step that is no longer unconfirmed, get one code', async () => {
    await expect(returnOutreachStepToDraftAction('')).resolves.toEqual({ ok: false, code: 'outreachNotReturnable' });
    expect(returnRow).not.toHaveBeenCalled();
    returnRow.mockResolvedValueOnce('not_returnable');
    await expect(returnOutreachStepToDraftAction('st-1')).resolves.toEqual({ ok: false, code: 'outreachNotReturnable' });
  });

  it('M8 switched off → refused with MODULE_OFF, nothing written', async () => {
    arrangeM8({ status: 'OFF', allowed: ['M8'] });
    const err = await returnOutreachStepToDraftAction('st-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModuleAccessError);
    expect(returnRow).not.toHaveBeenCalled();
  });
});
