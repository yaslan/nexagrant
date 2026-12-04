import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GATE_RULES } from '@/lib/scoring/defaults';
import {
  NEW_TENANT_G1_RULES,
  readTenantG1Choices,
  resolveG1Rules,
  withNewTenantGateRules,
  withTenantG1Rule,
} from '@/lib/gates/g1-rules';
import { g1SeatsWithoutNda, type G1Seat } from '@/lib/gates/g1-consortium';

// NG-390: the NDA rule is off in the code default, on for tenants created from NG-390 on, and never
// backfilled. Every reader (the gate, the consortium screen) goes through resolveG1Rules.

function seat(over: Partial<G1Seat>): G1Seat {
  return {
    id: 's-1',
    roleKey: 'research',
    required: true,
    status: 'INVITED',
    organizationId: 'org-1',
    partnerOrgId: null,
    memberStage: null,
    loiReceivedAt: null,
    ndaSignedAt: null,
    ...over,
  } as G1Seat;
}

describe('resolveG1Rules (NG-390 NDA rule)', () => {
  it('keeps the code default (off) for a tenant with no G1 choice, so old tenants are not backfilled', () => {
    expect(DEFAULT_GATE_RULES.G1.requireNdaForCriticalSeats).toBe(false);
    expect(resolveG1Rules({}).requireNdaForCriticalSeats).toBe(false);
    expect(resolveG1Rules(null).requireNdaForCriticalSeats).toBe(false);
  });

  it('applies the tenant boolean choice on top of the default', () => {
    const settings = { gateRules: { G1: { requireNdaForCriticalSeats: true } } };
    expect(resolveG1Rules(settings).requireNdaForCriticalSeats).toBe(true);
  });

  it('treats a malformed stored value as no choice (the default applies)', () => {
    const settings = { gateRules: { G1: { requireNdaForCriticalSeats: 'yes' } } };
    expect(readTenantG1Choices(settings)).toEqual({});
    expect(resolveG1Rules(settings).requireNdaForCriticalSeats).toBe(false);
  });
});

describe('withNewTenantGateRules', () => {
  it('starts a new tenant with the NDA rule on, and the budget-share rule on too', () => {
    const settings = withNewTenantGateRules();
    expect(NEW_TENANT_G1_RULES.requireNdaForCriticalSeats).toBe(true);
    expect(resolveG1Rules(settings).requireNdaForCriticalSeats).toBe(true);
    expect(resolveG1Rules(settings).requireAgreedBudgetShareForCriticalSeats).toBe(true);
  });

  it('keeps the other settings the tenant creation path already wrote', () => {
    const settings = withNewTenantGateRules({ locale: 'tr', gateRules: { G0: { x: 1 } } });
    expect(settings).toMatchObject({ locale: 'tr', gateRules: { G0: { x: 1 } } });
  });

  it('lets a tenant switch the rule off again (Settings → Gates writes the same key)', () => {
    const off = withTenantG1Rule(withNewTenantGateRules(), 'requireNdaForCriticalSeats', false);
    expect(resolveG1Rules(off).requireNdaForCriticalSeats).toBe(false);
    expect(resolveG1Rules(off).requireAgreedBudgetShareForCriticalSeats).toBe(true);
  });
});

// NG-390 B3: every production path that creates a tenant must write the new-tenant rules. A path that
// forgets the wrapper creates a tenant with the rules off, and no behaviour test notices (CRW C2/C3).
// Source scan: the four production paths (the seed and calibration scripts create no real tenant).
describe('tenant creation paths write the new-tenant G1 rules (NG-390 B3)', () => {
  const CREATION_PATHS = ['src/lib/auth.ts', 'src/lib/oauth-registration.ts', 'scripts/beta-onboarding.ts', 'scripts/create-superadmin.ts'];
  for (const path of CREATION_PATHS) {
    it(`${path} sets settings with withNewTenantGateRules`, () => {
      const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
      expect(source).toMatch(/settings:\s*withNewTenantGateRules\(/);
    });
  }
});

describe('g1SeatsWithoutNda', () => {
  it('lists a required seat that names a member and has no NDA', () => {
    expect(g1SeatsWithoutNda([seat({})]).map((s) => s.id)).toEqual(['s-1']);
  });

  it('does not list a seat whose NDA is on file', () => {
    expect(g1SeatsWithoutNda([seat({ ndaSignedAt: new Date('2026-12-01T00:00:00Z') })])).toEqual([]);
  });

  it('does not list an optional seat or a seat that names no member', () => {
    expect(g1SeatsWithoutNda([seat({ required: false })])).toEqual([]);
    expect(g1SeatsWithoutNda([seat({ organizationId: null, partnerOrgId: null })])).toEqual([]);
  });

  it('counts a partner organisation as a member too', () => {
    expect(g1SeatsWithoutNda([seat({ organizationId: null, partnerOrgId: 'p-1' })]).map((s) => s.id)).toEqual(['s-1']);
  });
});
