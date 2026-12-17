import { withSystemScope } from '@/lib/system-scope';
import { ownerTx } from '../helpers/owner-db';
import { cleanupIdentity, seedIdentity } from './session';

/*
 * A tenant that cannot run out of seats, for specs that issue invitations (NG-545).
 *
 * demo-tenant is shared by most specs and is already past its plan's seat limit, so
 * POST /api/invitations answers 403 SEAT_LIMIT_REACHED there. Instead of editing the plan
 * or the seat code, this fixture gives the tenant a real subscription on the `basic` plan
 * with a large `seatsExtra`: the seat count still comes from getEntitlements() (plan seats +
 * add-ons + seatsExtra), the same path a paying tenant uses. Nothing in src/ is bypassed.
 *
 * Only this tenant's rows are written and removed; demo-tenant is never touched.
 */

export const INVITE_TENANT = 'ng545-invite-tenant';
/** Far above any count a single spec invites; the limit is still enforced, just not reached. */
export const INVITE_TENANT_SEATS_EXTRA = 1000;

export interface InviteOwner {
  userId: string;
  email: string;
}

export async function seedInviteTenant(owner: InviteOwner): Promise<void> {
  await withSystemScope('platform-admin', 'e2e.invite-tenant.seed', async (tx) => {
    await tx.tenant.upsert({
      where: { id: INVITE_TENANT },
      create: { id: INVITE_TENANT, name: 'invite e2e (internal)', slug: INVITE_TENANT, country: 'TR', orgType: 'SME' },
      update: {},
    });
    await tx.subscription.upsert({
      where: { tenantId: INVITE_TENANT },
      create: { tenantId: INVITE_TENANT, planId: 'basic', status: 'ACTIVE', seatsExtra: INVITE_TENANT_SEATS_EXTRA },
      update: { planId: 'basic', status: 'ACTIVE', planVersionId: null, seatsExtra: INVITE_TENANT_SEATS_EXTRA },
    });
  });
  await seedIdentity({ userId: owner.userId, email: owner.email, role: 'TENANT_OWNER', tenantId: INVITE_TENANT, workspaceIds: [] });
}

/**
 * Removes this tenant's rows. Runs on the schema-owner client (helpers/owner-db.ts): the
 * fabrika_system role that withSystemScope logs in as may not delete AuditEvent (ADR-0013 A),
 * and the spec's own cleanup has to be able to clear the audit rows the invitation wrote.
 */
export async function cleanupInviteTenant(owner: InviteOwner): Promise<void> {
  await cleanupIdentity([owner.userId]);
  await ownerTx(async (tx) => {
    await tx.invitation.deleteMany({ where: { tenantId: INVITE_TENANT } });
    await tx.auditEvent.deleteMany({ where: { tenantId: INVITE_TENANT } });
    await tx.membership.deleteMany({ where: { tenantId: INVITE_TENANT } });
    await tx.subscription.deleteMany({ where: { tenantId: INVITE_TENANT } });
    await tx.tenant.deleteMany({ where: { id: INVITE_TENANT } });
  });
}
