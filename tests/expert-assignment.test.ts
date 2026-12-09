import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';
import { Role } from '@prisma/client';

import { assignmentTargetWhere, isLiveExpertGrant } from '@/lib/expert-assignment/server/access';
import { catalogPageNumber, clampCatalogPage } from '@/lib/expert-assignment/server/catalog';
import { seatInvitationRole, seatMembershipWhere } from '@/lib/billing/seat-limit';
import { can, canRoleApprove, type Action } from '@/lib/rbac';

/** NG-61 (Uzman): the pure rules behind the expert's reads, decisions and seat count. */

/**
 * Every Action name, read from the `export type Action` union in rbac.ts. The union is a type
 * only (no runtime list), so the source text is the list; rbac.ts itself is not touched.
 */
function allActions(): Action[] {
  const source = readFileSync(path.join(process.cwd(), 'src/lib/rbac.ts'), 'utf8');
  const union = /export type Action =([\s\S]*?);/.exec(source)?.[1] ?? '';
  return [...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as Action);
}

describe('assignmentTargetWhere', () => {
  test('a call target filters on callId only', () => {
    expect(assignmentTargetWhere({ callId: 'c1' })).toEqual({ callId: 'c1' });
  });

  test('an opportunity target filters on opportunityId only', () => {
    expect(assignmentTargetWhere({ opportunityId: 'o1' })).toEqual({ opportunityId: 'o1' });
  });
});

describe('isLiveExpertGrant', () => {
  test('a live row of a current EXPERT grants', () => {
    expect(isLiveExpertGrant({ revokedAt: null, membershipRole: Role.EXPERT })).toBe(true);
  });

  test('a revoked row grants nothing, even for an EXPERT', () => {
    expect(isLiveExpertGrant({ revokedAt: new Date(), membershipRole: Role.EXPERT })).toBe(false);
  });

  test('a row whose user is no longer EXPERT grants nothing (role change)', () => {
    expect(isLiveExpertGrant({ revokedAt: null, membershipRole: Role.MEMBER })).toBe(false);
    expect(isLiveExpertGrant({ revokedAt: null, membershipRole: Role.TENANT_ADMIN })).toBe(false);
  });

  test('a user with no membership grants nothing', () => {
    expect(isLiveExpertGrant({ revokedAt: null, membershipRole: undefined })).toBe(false);
    expect(isLiveExpertGrant({ revokedAt: null, membershipRole: null })).toBe(false);
  });
});

describe('the EXPERT role table', () => {
  test('reads assigned rows and decides call eligibility', () => {
    expect(can(Role.EXPERT, 'view_assigned')).toBe(true);
    expect(can(Role.EXPERT, 'approve_call_eligibility')).toBe(true);
  });

  // NG-61 B2 (SEC-NG): an exact set, not a list of "no"s. A new action granted to EXPERT by
  // mistake (e.g. manage_workspaces) fails here, whatever its name.
  test('of every Action in rbac.ts, EXPERT is granted exactly four', () => {
    const actions = allActions();
    // The parse must see the union: a silent empty list would make the check below pass vacuously.
    expect(actions).toEqual(expect.arrayContaining(['manage_workspaces', 'view_assigned', 'view_proposal']));
    const granted = actions.filter((a) => can(Role.EXPERT, a)).sort();
    expect(granted).toEqual(['approve_call_eligibility', 'contribute_assigned', 'search_calls', 'view_assigned']);
  });

  test('never reaches a two-person approval threshold', () => {
    expect(canRoleApprove(Role.EXPERT, Role.MEMBER)).toBe(false);
    expect(canRoleApprove(Role.EXPERT, Role.TENANT_OWNER)).toBe(false);
  });
});

describe('the panel asks the expert opportunity gate (CRW-NG O1)', () => {
  // The gate itself is measured on the database (tests/m6-expert-panel-gate.live.test.ts); a page
  // cannot be rendered here, so its call is pinned in source, before the first tenant read.
  test('panel page: passesExpertOpportunityGate on the route id, before the opportunity read', () => {
    const source = readFileSync(
      path.join(process.cwd(), 'src/app/[locale]/(app)/[workspace]/opportunities/[id]/evaluations/panel/page.tsx'),
      'utf8'
    );
    const gate = source.indexOf('passesExpertOpportunityGate(tx, { tenantId, userId, role, opportunity: id })');
    const read = source.indexOf('tx.opportunity.findFirst(');
    expect(gate, 'gate call present').toBeGreaterThan(-1);
    expect(read, 'opportunity read present').toBeGreaterThan(-1);
    expect(gate).toBeLessThan(read);
  });
});

describe('the two expert actions stay with EXPERT only (CRW-NG D3)', () => {
  // Every other Role value, read from the enum, so a role added later is covered too.
  const others = Object.values(Role).filter((r) => r !== Role.EXPERT);

  test('the enum still has other roles to check', () => {
    expect(others.length).toBeGreaterThan(0);
  });

  for (const r of others) {
    test(`${r} has neither view_assigned nor approve_call_eligibility`, () => {
      expect(can(r, 'view_assigned')).toBe(false);
      expect(can(r, 'approve_call_eligibility')).toBe(false);
    });
  }
});

describe('an EXPERT is not a plan seat', () => {
  test('the membership seat filter excludes EXPERT and keeps every other role', () => {
    expect(seatMembershipWhere('t1')).toEqual({ tenantId: 't1', role: { not: Role.EXPERT } });
  });

  test('an EXPERT invitation takes no seat', () => {
    expect(seatInvitationRole()).toEqual({ role: { not: Role.EXPERT } });
  });
});

describe('NG-441: catalogPageNumber (the ?sayfa= of the expert call catalogue)', () => {
  test('a positive integer is that page', () => {
    expect(catalogPageNumber('3')).toBe(3);
    expect(catalogPageNumber(['2', '9'])).toBe(2);
  });

  test('anything else is page 1', () => {
    for (const raw of [undefined, '', '0', '-1', '1.5', 'abc', '1e3', '9999999', []]) {
      expect(catalogPageNumber(raw as string | string[] | undefined)).toBe(1);
    }
  });
});

describe('NG-443: clampCatalogPage (the last page is the ceiling of the catalogue)', () => {
  test('a page inside the catalogue is kept', () => {
    expect(clampCatalogPage(1, 120)).toBe(1);
    expect(clampCatalogPage(3, 120)).toBe(3);
  });

  test('the last page is ceil(total / 50), and page 0 or negative falls to page 1', () => {
    expect(clampCatalogPage(3, 101)).toBe(3);
    expect(clampCatalogPage(0, 120)).toBe(1);
    expect(clampCatalogPage(-5, 120)).toBe(1);
    expect(clampCatalogPage(Number.NaN, 120)).toBe(1);
  });

  test('one past the last page reads the last page', () => {
    expect(clampCatalogPage(4, 120)).toBe(3);
    expect(clampCatalogPage(51, 100)).toBe(2);
  });

  test('?sayfa=999999 reads the last page, not an offset of about 50 million', () => {
    expect(clampCatalogPage(999999, 120)).toBe(3);
    expect(clampCatalogPage(999999, 1)).toBe(1);
  });

  test('an empty catalogue has one page', () => {
    expect(clampCatalogPage(999999, 0)).toBe(1);
    expect(clampCatalogPage(2, 0)).toBe(1);
  });
});
