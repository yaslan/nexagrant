import { describe, expect, test } from 'vitest';
import { Role } from '@prisma/client';

import { assignmentTargetWhere, isLiveExpertGrant } from '@/lib/expert-assignment/server/access';
import { seatInvitationRole, seatMembershipWhere } from '@/lib/billing/seat-limit';
import { can, canRoleApprove } from '@/lib/rbac';

/** NG-61 (Uzman): the pure rules behind the expert's reads, decisions and seat count. */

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

  test('has no tenant-wide proposal read or admin action', () => {
    expect(can(Role.EXPERT, 'view_proposal')).toBe(false);
    expect(can(Role.EXPERT, 'manage_users')).toBe(false);
    expect(can(Role.EXPERT, 'manage_approvals')).toBe(false);
    expect(can(Role.EXPERT, 'approve_dual_approval')).toBe(false);
  });

  test('never reaches a two-person approval threshold', () => {
    expect(canRoleApprove(Role.EXPERT, Role.MEMBER)).toBe(false);
    expect(canRoleApprove(Role.EXPERT, Role.TENANT_OWNER)).toBe(false);
  });
});

describe('an EXPERT is not a plan seat', () => {
  test('the membership seat filter excludes EXPERT and keeps every other role', () => {
    expect(seatMembershipWhere('t1')).toEqual({ tenantId: 't1', role: { not: Role.EXPERT } });
  });

  test('an EXPERT invitation takes no seat', () => {
    expect(seatInvitationRole()).toEqual({ role: { not: Role.EXPERT } });
  });
});
