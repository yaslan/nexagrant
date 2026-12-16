import type { TenantTx } from '@/lib/db';
import { cordisOrgTypeFields, orgTypeFromCordis, type EvidenceOrgTypeFields } from '@/lib/org-type';

/**
 * NG-468 (K-590630 = C): the organisation type a new Evidence row of this tenant starts with.
 *
 * The CORDIS link is the tenant's own PIC (`Tenant.pic`, nine bare digits, src/lib/pic.ts)
 * matched to `CordisOrganization.organisationId`. Evidence belongs to the tenant, so its
 * organisation is the tenant's organisation. No PIC, no CORDIS row, or a CORDIS type that maps
 * to nothing (OTH) → both fields null: the row is "not stated" and a member picks the type.
 *
 * Runs inside the caller's tenant transaction. Tenant carries no RLS and is read by id;
 * CordisOrganization is system-wide reference data and is only read.
 */
export async function cordisOrgTypeForTenant(
  tx: Pick<TenantTx, 'tenant' | 'cordisOrganization'>,
  tenantId: string,
): Promise<EvidenceOrgTypeFields> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { pic: true } });
  const pic = tenant?.pic?.trim();
  if (!pic) return cordisOrgTypeFields(null);
  const org = await tx.cordisOrganization.findUnique({
    where: { organisationId: pic },
    select: { activityType: true, sme: true },
  });
  return cordisOrgTypeFields(org ? orgTypeFromCordis(org.activityType, org.sme) : null);
}
