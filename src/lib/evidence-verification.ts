import { z } from 'zod';

/**
 * Evidence verification and category (NG-588).
 *
 * An upload is written UNVERIFIED (evidence/actions.ts). Before this module the only way out of
 * that state was `verifyEvidenceAction(id, status)`, which no screen called and which wrote any
 * string it was given — tests wrote `'verified'`, a status no reader recognises. The rules live
 * here, as pure functions, so the action, the drawer and the tests share one answer.
 *
 * Who:   a member whose role carries `edit_proposal` (the same role that uploads and deletes).
 * Where: the document inspection drawer on the Evidence page.
 * When:  a stored file can be verified only once its virus scan says CLEAN — a reviewer has to be
 *        able to open the file they vouch for, and only CLEAN files can be downloaded
 *        (src/lib/evidence-scan-gate.ts). A record without a stored file has nothing to scan.
 */

/** The eight evidence categories and the `kind` each one stands for. */
export const EVIDENCE_CATEGORY_KINDS = {
  'CAT-01': 'corporate',
  'CAT-02': 'financial',
  'CAT-03': 'certificate',
  'CAT-04': 'infrastructure',
  'CAT-05': 'performance',
  'CAT-06': 'ethics',
  'CAT-07': 'partner',
  'CAT-08': 'personnel',
} as const;

export type EvidenceCategoryCode = keyof typeof EVIDENCE_CATEGORY_KINDS;

export const EVIDENCE_CATEGORY_CODES = Object.keys(EVIDENCE_CATEGORY_KINDS) as [
  EvidenceCategoryCode,
  ...EvidenceCategoryCode[],
];

/** The category a row belongs to: its `category`, else the one its legacy `kind` maps to. */
export function evidenceCategoryOf(item: { category?: string | null; kind?: string | null }): EvidenceCategoryCode | null {
  if (item.category && Object.hasOwn(EVIDENCE_CATEGORY_KINDS, item.category)) {
    return item.category as EvidenceCategoryCode;
  }
  const kind = item.kind?.toLowerCase();
  if (!kind) return null;
  const hit = (Object.entries(EVIDENCE_CATEGORY_KINDS) as [EvidenceCategoryCode, string][]).find(([, k]) => k === kind);
  return hit ? hit[0] : null;
}

export const EVIDENCE_DECISIONS = ['VERIFY', 'REJECT', 'RESET'] as const;
export type EvidenceDecision = (typeof EVIDENCE_DECISIONS)[number];

export const EvidenceVerifyInputSchema = z
  .object({
    evidenceId: z.string().trim().min(1).max(64),
    decision: z.enum(EVIDENCE_DECISIONS),
    /** The status the drawer showed when the member decided (NG-588 L-1 optimistic guard). */
    expectedStatus: z.string().trim().min(1).max(32),
  })
  .strict();

export const EvidenceCategoryInputSchema = z
  .object({
    evidenceId: z.string().trim().min(1).max(64),
    category: z.enum(EVIDENCE_CATEGORY_CODES),
  })
  .strict();

/**
 * The category an upload names (NG-589). Every upload path — presign, confirm and the FormData
 * fallback — parses it with this; a missing or unknown category is refused as
 * `category_required`, never filled in. The modal used to open on CAT-03 and the server wrote
 * CAT-03 for an empty one, so a CV uploaded without a choice landed in "Certifications".
 */
export const EvidenceUploadCategorySchema = z.enum(EVIDENCE_CATEGORY_CODES);

/** The parsed upload category, or null when it is missing or not one of the eight. */
export function uploadCategoryOf(value: unknown): EvidenceCategoryCode | null {
  const parsed = EvidenceUploadCategorySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The status a decision writes. Expiry stays a date fact: the badge derives EXPIRING_SOON/EXPIRED. */
export function statusForDecision(decision: EvidenceDecision): 'VALID' | 'REJECTED' | 'UNVERIFIED' {
  if (decision === 'VERIFY') return 'VALID';
  if (decision === 'REJECT') return 'REJECTED';
  return 'UNVERIFIED';
}

export type VerificationRefusal = 'scan_not_clean';

/**
 * Why a decision may not be taken on this row, or null when it may.
 * Only VERIFY has a precondition: a stored file must have passed the virus scan.
 * Rejecting or resetting never needs one — saying "no" to an unscanned file is always allowed.
 */
export function verificationRefusal(
  decision: EvidenceDecision,
  row: { r2ObjectKey?: string | null; scanStatus?: string | null },
): VerificationRefusal | null {
  if (decision !== 'VERIFY') return null;
  if (row.r2ObjectKey && row.scanStatus !== 'CLEAN') return 'scan_not_clean';
  return null;
}

/** The columns a decision writes: the status and who decided when (cleared on RESET). */
export function verificationFields(decision: EvidenceDecision, userId: string, now: Date = new Date()) {
  const status = statusForDecision(decision);
  return decision === 'RESET'
    ? { status, verifiedBy: null, verifiedAt: null }
    : { status, verifiedBy: userId, verifiedAt: now };
}
