import { z } from 'zod';

/**
 * Organisation type, shared (NG-468, K-590630 = C).
 *
 * The values of the Prisma `OrgType` enum (Tenant.orgType, Evidence.orgType), and the one
 * mapping from a CORDIS participant type to it. Lives in `src/lib`, not in a module: the
 * evidence pack (M3) needs it, and module code may not import another module (CLAUDE.md
 * rule 2). M1's `orgTypeFor` is a different function — it reads the portal's free-text
 * `organisationType` into the five CORDIS codes — and is not used here: CordisOrganization
 * already stores the code in `activityType`.
 *
 * Pure: no IO. The read of the tenant's CORDIS row is in src/lib/evidence/org-type-source.ts.
 */

export const ORG_TYPES = [
  'SME',
  'LARGE',
  'UNIVERSITY',
  'RESEARCH',
  'PUBLIC',
  'NGO',
  'CONSULTANCY',
  'CLUSTER',
  'MUNICIPALITY',
] as const;
export type OrgTypeValue = (typeof ORG_TYPES)[number];

export const OrgTypeSchema = z.enum(ORG_TYPES);

/** Where an Evidence row's orgType came from (Prisma `EvidenceOrgTypeSource`). */
export type OrgTypeSourceValue = 'CORDIS' | 'USER';

/**
 * CORDIS participant type (`CordisOrganization.activityType`: HES, REC, PRC, PUB, OTH) and its
 * `sme` flag → OrgType.
 *
 *   PRC + sme → SME          PRC, not sme → LARGE
 *   HES       → UNIVERSITY   REC          → RESEARCH       PUB → PUBLIC
 *   OTH, empty, unknown → null
 *
 * OTH covers NGOs, clusters, associations and anything else; CORDIS does not say which, so no
 * type is guessed and the user picks one. The code is compared case-insensitively and trimmed:
 * the dump writes it upper-case, but nothing else guarantees that.
 */
export function orgTypeFromCordis(
  activityType: string | null | undefined,
  sme: boolean | null | undefined,
): OrgTypeValue | null {
  switch ((activityType ?? '').trim().toUpperCase()) {
    case 'PRC':
      return sme ? 'SME' : 'LARGE';
    case 'HES':
      return 'UNIVERSITY';
    case 'REC':
      return 'RESEARCH';
    case 'PUB':
      return 'PUBLIC';
    default:
      return null;
  }
}

/** The pair written to Evidence: both set or both null (CHECK Evidence_orgType_source_pair). */
export interface EvidenceOrgTypeFields {
  orgType: OrgTypeValue | null;
  orgTypeSource: OrgTypeSourceValue | null;
}

/** A CORDIS-derived value, or "not stated" when CORDIS gives none. */
export function cordisOrgTypeFields(orgType: OrgTypeValue | null): EvidenceOrgTypeFields {
  return orgType ? { orgType, orgTypeSource: 'CORDIS' } : { orgType: null, orgTypeSource: null };
}

/**
 * What the evidence screen sends to set or clear a row's type (setEvidenceOrgTypeAction).
 * `orgType: null` clears it. Unknown keys are refused: the source is never taken from the client.
 */
export const EvidenceOrgTypeInputSchema = z
  .object({
    evidenceId: z.string().trim().min(1).max(64),
    orgType: OrgTypeSchema.nullable(),
  })
  .strict();
export type EvidenceOrgTypeInput = z.infer<typeof EvidenceOrgTypeInputSchema>;

/**
 * A member's choice. Choosing a type — the CORDIS one included — makes it USER: a person has now
 * stated it. `null` clears it back to "not stated".
 */
export function userOrgTypeFields(orgType: OrgTypeValue | null): EvidenceOrgTypeFields {
  return orgType ? { orgType, orgTypeSource: 'USER' } : { orgType: null, orgTypeSource: null };
}
