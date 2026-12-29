/**
 * NG-48 K2-2: a call change sends the opportunity back to G0 re-approval. While the flag is set,
 * `evaluateOpportunityGate` must accept G0 from G2 (the one backward move the flag opens); without
 * the flag the same request is refused as out of order.
 *
 * Mutant M18 (`const reapproval = false`) must turn the flag-on case red.
 * The real action runs; the database and the gate engine are the only fakes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { m } = vi.hoisted(() => ({
  m: {
    session: null as Record<string, unknown> | null,
    withTenant: vi.fn(),
    evaluateGate: vi.fn(),
  },
}));

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => m.session) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// NG-658: the M5 gate is covered by tests/pipeline-m5-gate.live.test.ts; these tests are about other rules.
vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: vi.fn(async () => undefined),
  checkModuleAccess: vi.fn(async () => ({ allowed: true, status: 'ON', reason: 'OK' })),
}));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ get: () => undefined })),
}));
vi.mock('@/lib/billing/pilot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/pilot')>();
  return { ...actual, assertTenantWritable: vi.fn(async () => undefined) };
});
vi.mock('@/lib/db', () => ({
  prisma: new Proxy({}, { get: () => { throw new Error('the database must be reached only through withTenant'); } }),
  withTenant: m.withTenant,
}));
vi.mock('@/lib/gates/evaluate', () => ({ evaluateGate: m.evaluateGate }));

import { evaluateOpportunityGate } from '@/app/[locale]/(app)/[workspace]/pipeline/actions';

const PASSED = { passed: true, reasons: ['ok'] };

function stageRow(row: { stage: string; g0ReapprovalRequiredAt: Date | null }) {
  const tx = { opportunity: { findFirst: vi.fn(async () => row) } };
  m.withTenant.mockImplementation(async (_tenantId: string, fn: (t: typeof tx) => unknown) => fn(tx));
  return tx;
}

beforeEach(() => {
  m.session = { user: { id: 'user-1', name: 'Test User', email: 't@example.test' }, tenantId: 'tenant-A', role: 'PIPELINE_MANAGER' };
  m.withTenant.mockReset();
  m.evaluateGate.mockReset();
  m.evaluateGate.mockResolvedValue(PASSED);
});

describe('evaluateOpportunityGate: G0 re-approval after a call change (NG-48 K2-2)', () => {
  it('flag set, opportunity in G2, gate G0 → the G0 gate runs and succeeds', async () => {
    stageRow({ stage: 'G2', g0ReapprovalRequiredAt: new Date('2026-11-20T10:00:00.000Z') });

    await expect(evaluateOpportunityGate({ opportunityId: 'opp-1', gate: 'G0' })).resolves.toEqual({
      success: true,
      ...PASSED,
    });
    expect(m.evaluateGate).toHaveBeenCalledWith('opp-1', 'G0', 'tenant-A', 'user-1');
  });

  it('flag clear, opportunity in G2, gate G0 → refused as out of order, the engine never runs', async () => {
    stageRow({ stage: 'G2', g0ReapprovalRequiredAt: null });

    await expect(evaluateOpportunityGate({ opportunityId: 'opp-1', gate: 'G0' })).resolves.toEqual({
      success: false,
      error: 'GATE_OUT_OF_ORDER',
    });
    expect(m.evaluateGate).not.toHaveBeenCalled();
  });
});
