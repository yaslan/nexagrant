import { describe, it, expect, vi } from 'vitest';

/**
 * NG-498 (Ö-2, B-2) — the reconcile run's guards: an unknown module is an error (never a silent empty
 * scan), and a `before` younger than MIN_IN_FLIGHT_MINUTES is refused (an in-flight run could be refunded).
 */

vi.mock('@/lib/db', () => ({ withTenant: vi.fn(), prisma: { tenant: { findMany: vi.fn() } } }));
vi.mock('@/lib/llm', () => ({ lockTenantCredits: vi.fn(), releaseAiReservation: vi.fn() }));
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert: vi.fn() }));

import { MIN_IN_FLIGHT_MINUTES, assertReconcilable } from './ai-reservation-reconcile';

const MIN = 60_000;

describe('assertReconcilable (NG-498 Ö-2, B-2)', () => {
  it('accepts M18 and M17 with a before at least MIN_IN_FLIGHT_MINUTES ago', () => {
    const before = new Date(Date.now() - MIN_IN_FLIGHT_MINUTES * MIN - 1000);
    expect(() => assertReconcilable({ modules: ['M18', 'M17'], before })).not.toThrow();
  });

  it('refuses an unknown module (no refId pattern: it would scan nothing and report clean)', () => {
    const before = new Date(Date.now() - 60 * MIN);
    expect(() => assertReconcilable({ modules: ['M99'], before })).toThrow(/unknown module M99/);
  });

  it('refuses an empty module list', () => {
    const before = new Date(Date.now() - 60 * MIN);
    expect(() => assertReconcilable({ modules: [], before })).toThrow(/modules is empty/);
  });

  it('refuses a before younger than the minimum (a live run may still deliver)', () => {
    const before = new Date(Date.now() - 5 * MIN);
    expect(() => assertReconcilable({ modules: ['M18'], before })).toThrow(`at least ${MIN_IN_FLIGHT_MINUTES} minutes`);
  });

  it('refuses before = now (the zero window an operator could pass as --before-minutes 0)', () => {
    expect(() => assertReconcilable({ modules: ['M18'], before: new Date() })).toThrow(`at least ${MIN_IN_FLIGHT_MINUTES} minutes`);
  });

  it('refuses a before one minute short of the derived minimum (the boundary is the derived value, not a literal)', () => {
    const before = new Date(Date.now() - (MIN_IN_FLIGHT_MINUTES * MIN - MIN));
    expect(() => assertReconcilable({ modules: ['M18'], before })).toThrow(`at least ${MIN_IN_FLIGHT_MINUTES} minutes`);
  });
});
