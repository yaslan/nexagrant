'use server';

import { createHash } from 'node:crypto';
import { withTenant, withTenantLockPool } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import type { TenantScope } from '@/lib/tenant';
import { isServiceBusy } from '@/lib/service-busy';
import { revalidatePath } from 'next/cache';
import {
  getPresignedUploadUrl,
  objectStoreMissingInProduction,
  deleteTenantObject,
  deleteObjectBytes,
  evidenceUploadType,
  finalKeyOfIncoming,
  copyIncomingObject,
  isFinalUploadRefusal,
  uploadFileToR2,
  tenantObjectKeyOf,
  EVIDENCE_BUCKET,
  EVIDENCE_COPY_DEADLINE_MS,
} from '@/lib/storage';
import { extractEvidenceMetadata } from '@/lib/evidence-ai';
import { calculateEvidenceHealthScore, HealthScoreResult, MinimalEvidenceItem } from '@/lib/evidence-health';
import { errorCode, errorMessage } from '@/lib/errors';
import { EVIDENCE_READ_ACTION, evidenceReadWhere } from '@/lib/evidence-access';
import { isPresentId } from '@/lib/required-id';
import { EVIDENCE_SCAN_RETRY_WAITS_MS, enqueueEvidenceScan } from '@/lib/evidence-scan';
import { cordisOrgTypeForTenant } from '@/lib/evidence/org-type-source';
import { EvidenceOrgTypeInputSchema, userOrgTypeFields } from '@/lib/org-type';
import {
  EVIDENCE_CATEGORY_KINDS,
  EvidenceCategoryInputSchema,
  EvidenceVerifyInputSchema,
  uploadCategoryOf,
  verificationFields,
  verificationRefusal,
  type VerificationRefusal,
} from '@/lib/evidence-verification';
import { validUntilFromInput } from '@/lib/evidence-status';
import type { EvidenceItemData } from './evidence-client';
import { scanRemovedIds } from './data';

/**
 * Retrieves all Evidence items for active tenant
 */
export async function getEvidenceItemsAction(categoryFilter?: string) {
  // Y-1 (TASK-MUNTTZ94LJWBC): the external partner has no `view_proposal` and
  // is refused; below `edit_proposal` only the open levels are listed.
  const { tenantId, role } = await requireTenantAction({ readOnly: true, can: EVIDENCE_READ_ACTION });
  const readable = evidenceReadWhere(role);
  if (!readable) return [];

  try {
    const whereClause: Record<string, unknown> = { tenantId, ...readable };
    if (categoryFilter && categoryFilter !== 'ALL') {
      whereClause.category = categoryFilter;
    }

    const items = await withTenant(tenantId, async (tx) => {
      const rows = await tx.evidence.findMany({
        where: whereClause,
        include: {
          claimLinks: {
            include: {
              claim: true,
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
      });
      const removed = await scanRemovedIds(tx, tenantId, rows.map((row) => row.id));
      return rows.map((row) => ({ ...row, scanObjectRemoved: removed.has(row.id) }));
    });

    return (items as unknown as EvidenceItemData[]) || [];
  } catch (error) {
    console.warn(`[getEvidenceItemsAction] DB error: ${errorMessage(error)}`);
    return [];
  }
}

/**
 * What the evidence screen reads while a scan is open (NG-264 (b)): each row's id and
 * scan state, and whether the server will still retry a failed scan. Same tenant, role
 * and read rule as getEvidenceItemsAction, without the claim join.
 *
 * `ok: false` is a failed read. An `ok` answer that lacks a row means the row is gone
 * (NG-264 Ö-2); an empty list is not a failure, so the two are told apart by `ok`.
 */
export async function getEvidenceScanStatusAction(): Promise<
  | { ok: true; rows: Array<{ id: string; scanStatus: string; scanObjectRemoved: boolean; retrying: boolean }> }
  | { ok: false }
> {
  const { tenantId, role } = await requireTenantAction({ readOnly: true, can: EVIDENCE_READ_ACTION });
  const readable = evidenceReadWhere(role);
  if (!readable) return { ok: true, rows: [] };

  try {
    const rows = await withTenant(tenantId, async (tx) => {
      const found = await tx.evidence.findMany({
        where: { tenantId, ...readable },
        select: { id: true, scanStatus: true, scanAttempts: true },
      });
      // Only an INFECTED row can say "removed"; the others need no removal lookup.
      const removed = await scanRemovedIds(
        tx,
        tenantId,
        found.filter((row) => row.scanStatus === 'INFECTED').map((row) => row.id),
      );
      return found.map((row) => ({ ...row, scanObjectRemoved: removed.has(row.id) }));
    });
    return {
      ok: true,
      rows: rows.map((row) => ({
        id: row.id,
        scanStatus: row.scanStatus,
        scanObjectRemoved: row.scanObjectRemoved,
        // A PENDING row is always waited for. For an ERROR row, scanEvidence (evidence-scan.ts)
        // writes scanAttempts = k + 1 when attempt k fails and queues attempt k + 1 while
        // EVIDENCE_SCAN_RETRY_WAITS_MS[k] exists. So scanAttempts 1..WAITS.length each still have
        // a queued try (the last one is the longest wait); only past WAITS.length are the retries
        // over, and the sweep takes the row, hours later (NG-264 review E-2).
        retrying:
          row.scanStatus === 'PENDING' ||
          (row.scanStatus === 'ERROR' && row.scanAttempts <= EVIDENCE_SCAN_RETRY_WAITS_MS.length),
      })),
    };
  } catch (error) {
    console.warn(`[getEvidenceScanStatusAction] DB error: ${errorMessage(error)}`);
    return { ok: false };
  }
}

/**
 * Generates Presigned PUT Upload URL for Cloudflare R2 direct browser upload.
 *
 * Only an allowed type within the size limit gets a URL, and that type and the
 * exact size are signed into it (B-1, TASK-MUNODY0DVDWC5): all three arguments
 * come from the browser, and the form's `accept` is not a server check.
 */
export async function getPresignedUploadUrlAction(
  category: string,
  fileName: string,
  mimeType: string,
  fileSizeBytes: number
) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });

  // NG-589: the category is the user's choice, checked against the eight; no silent default.
  const uploadCategory = uploadCategoryOf(category);
  if (!uploadCategory) return { success: false as const, error: 'category_required' as const };

  if (typeof fileName !== 'string' || typeof mimeType !== 'string') {
    return { success: false as const, error: 'unsupported_type' as const };
  }
  const allowed = evidenceUploadType(fileName, mimeType, fileSizeBytes);
  if (!allowed.ok) return { success: false as const, error: allowed.error };

  // A production server without R2 has no store to upload to: the dev
  // stand-in answers 404 there. Refuse before the browser sends a byte, with a
  // code the screen translates, instead of handing out a URL that cannot work
  // (TASK-MUSFO7ELD7WYF). Logged as an error: it is a deployment fault, not a
  // user mistake, and every upload fails until R2_* is set.
  if (objectStoreMissingInProduction()) {
    console.error('[getPresignedUploadUrlAction] no object store configured in production (R2_ACCOUNT_ID unset); upload refused');
    return { success: false as const, error: 'object_store_unconfigured' as const };
  }

  try {
    const { uploadUrl, objectKey } = await getPresignedUploadUrl(
      tenantId,
      'org-default',
      uploadCategory,
      fileName,
      allowed.contentType,
      fileSizeBytes
    );
    return { success: true as const, uploadUrl, objectKey, contentType: allowed.contentType };
  } catch (error) {
    console.warn(`[getPresignedUploadUrlAction] presign error: ${errorMessage(error)}`);
    return { success: false as const, error: 'storage_unavailable' as const };
  }
}

/**
 * Y-1 (TASK-MUO64MVW8TLMX): confirms of one final key run one at a time. A
 * confirm waits at most `CONFIRM_LOCK_WAIT_MS` for the one ahead of it and then
 * answers `save_failed` (retryable).
 *
 * The lock is held across the store copy, so everything that could end the
 * transaction early is bounded, and the copy gets only the time that is left
 * (Y-2/Y-3, TASK-MUO9IFMMVRUDJ, İNCELEME-92): each statement after the lock
 * `CONFIRM_STATEMENT_MS`; a connection left idle inside the transaction — a
 * frozen process, a network split — is closed by Postgres after
 * `CONFIRM_IDLE_MS`, which frees the lock (it used to be held until TCP
 * keepalive noticed, hours); and the copy ends `CONFIRM_MARGIN_MS` before
 * either that or the transaction's own timeout could end the transaction and
 * let the lock go under it. All three are transaction-local, never left on
 * the pooled connection.
 */
const CONFIRM_LOCK_WAIT_MS = 10_000;
const CONFIRM_STATEMENT_MS = 5_000;
const CONFIRM_IDLE_MS = 20_000;
const CONFIRM_MARGIN_MS = 2_000;
const CONFIRM_MIN_COPY_MS = 1_000;
const CONFIRM_TX_TIMEOUT_MS =
  CONFIRM_LOCK_WAIT_MS + CONFIRM_STATEMENT_MS + EVIDENCE_COPY_DEADLINE_MS + CONFIRM_STATEMENT_MS + 5_000;

/**
 * How long the copy may take: the store deadline, or less when the transaction
 * could end sooner. `lastSentAt` is when the last statement was *sent*:
 * Postgres starts the idle clock when it finished, which is no earlier, so a
 * process that stalls after the answer came back is counted too.
 */
function copyTimeLeft(txStartedAt: number, lastSentAt: number): number {
  const now = Date.now();
  return Math.min(
    EVIDENCE_COPY_DEADLINE_MS,
    lastSentAt + CONFIRM_IDLE_MS - CONFIRM_MARGIN_MS - now,
    // The row is still to be written after the copy.
    txStartedAt + CONFIRM_TX_TIMEOUT_MS - CONFIRM_STATEMENT_MS - CONFIRM_MARGIN_MS - now
  );
}

function confirmLockKey(finalKey: string): bigint {
  return createHash('sha256').update(`evidence-confirm:${finalKey}`).digest().readBigInt64BE(0);
}

/**
 * Confirms an evidence file upload and saves the DB record.
 *
 * Only what the user actually typed is stored. There is no OCR behind the upload, so
 * `extractEvidenceMetadata()` reports nothing (see src/lib/evidence-ai.ts) and the
 * issuing authority, document number and validity date stay empty until a human fills
 * them in. This used to be the opposite: an invented certificate was written to every
 * row and mirrored into `Claim` records, which CLAUDE.md §7 forbids.
 */
export async function confirmEvidenceUploadAction(data: {
  title: string;
  category: string;
  objectKey: string;
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  validUntil?: string;
  issuingAuthority?: string;
  confidentiality?: string;
  language?: string;
}) {
  // A pilot check that got no connection from the application pool
  // (`ServiceBusyError`, src/lib/tenant.ts) is answered, not thrown: the upload
  // screen says "busy, nothing was saved" (TASK-MUOGR5FDKLH22, İNCELEME-103
  // G-1 Ö-1). Every other refusal — an ended pilot, a role that may not
  // upload, anything unexpected — leaves as it was thrown. The check stays a
  // declaration inside the `try`: that is a shape the role-check guard reads
  // (tests/server-action-rbac-guard.test.ts), and every `catch` here leaves.
  let scope: TenantScope;
  try {
    const checked = await requireTenantAction({ can: 'edit_proposal' });
    scope = checked;
  } catch (error) {
    if (isServiceBusy(error)) return { success: false as const, error: 'service_busy' as const };
    throw error;
  }
  const { tenantId, userId } = scope;

  // NG-589: no silent CAT-03. The legacy `kind` follows the category (same map as the drawer's
  // category change), so the browser cannot write a `kind` outside the documented list.
  const category = uploadCategoryOf(data?.category);
  if (!category) return { success: false as const, error: 'category_required' as const };
  const kind = EVIDENCE_CATEGORY_KINDS[category];

  // The key comes back from the browser. Only one under this tenant's own prefix
  // may be recorded: the row's key is what deleteEvidence later removes from the
  // store, so accepting another tenant's key let a member delete that tenant's
  // file (Y-4, TASK-MUN80W2VFY56R). And only a staging key (D-1,
  // TASK-MUNTTZ94LJWBC): the row records the final key it is copied to, which
  // no signed PUT names, so the checked file cannot be replaced afterwards.
  const objectKey = tenantObjectKeyOf(tenantId, data?.objectKey);
  const finalKey = finalKeyOfIncoming(tenantId, data?.objectKey);
  if (!objectKey || objectKey !== data.objectKey || !finalKey) {
    return { success: false as const, error: 'invalid_object_key' as const };
  }

  // No reader runs over the file yet, so this reports nothing rather than guessing.
  const extracted = await extractEvidenceMetadata();

  // The user's date, or none. A document with no stated expiry does not get one.
  // Stored as 00:00 UTC of that day (validUntil contract, src/lib/evidence-status.ts).
  const finalValidUntil = validUntilFromInput(data.validUntil);

  // B-1 (TASK-MUO122UPRPJQH, İNCELEME-77): the staging object — the user's
  // only copy until the row exists — is removed last, after the row is
  // committed. The order is: already recorded? → check and copy to the final
  // key → save the row → remove the staging object. A failure at any step
  // before the last leaves the staging object and no row, returns an error,
  // and the same confirm can be sent again. This used to delete the staging
  // object inside the row's transaction; a store slower than its 5 s ended the
  // transaction, the copy was deleted as well, and a "DB offline" branch
  // reported success with a made-up id.
  //
  // Y-1 (TASK-MUO64MVW8TLMX, İNCELEME-82): the first three steps hold a lock
  // on the final key until the row is committed. Without it a second confirm
  // of the same key could read "not recorded" before the first one committed,
  // and its copy — of whatever the still-valid signed PUT had put under the
  // staging key meanwhile — landed on the final key after the first confirm
  // had answered success: the recorded file changed under its row. Now the
  // second confirm waits for the first, finds the row, and copies nothing.
  // Nothing is deleted inside the transaction, and the copy has its own
  // deadline, so it has ended before the transaction can end and let the
  // lock go.
  //
  // B-1 (TASK-MUO9IFMMVRUDJ, İNCELEME-92): the transaction runs on its own
  // small pool (`withTenantLockPool`). It holds its connection for as long as
  // the store takes; on the application pool a slow store let ten confirms
  // take every connection, and every other request of every tenant failed.
  let outcome;
  try {
    outcome = await withTenantLockPool(
      tenantId,
      async (tx) => {
        const txStartedAt = Date.now();
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${CONFIRM_LOCK_WAIT_MS}ms`}, true),
          set_config('idle_in_transaction_session_timeout', ${`${CONFIRM_IDLE_MS}ms`}, true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${confirmLockKey(finalKey)})`;
        // After the lock: the wait for it has its own limit above.
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${`${CONFIRM_STATEMENT_MS}ms`}, true)`;

        // D-3 (TASK-MUNTTZ94LJWBC): a key already on a row is not copied again,
        // so a PUT to the staging key after confirm cannot reach the recorded file.
        const readSentAt = Date.now();
        const recorded = await tx.evidence.findFirst({ where: { tenantId, r2ObjectKey: finalKey }, select: { id: true } });
        if (recorded) return { kind: 'recorded' as const };

        const timeLeft = copyTimeLeft(txStartedAt, readSentAt);
        if (timeLeft < CONFIRM_MIN_COPY_MS) return { kind: 'not_copied' as const, error: 'storage_unavailable' as const };

        // What was stored, not what the browser says it stored (B-1/B-3,
        // TASK-MUNODY0DVDWC5): it must exist, be an allowed type of its key's
        // extension, within the limit, and begin with that format's bytes.
        const copied = await copyIncomingObject(objectKey, finalKey, timeLeft);
        if (!copied.ok) return { kind: 'not_copied' as const, error: copied.error };

        // NG-468: the tenant's CORDIS participant type, or "not stated" (both null).
        const orgTypeFields = await cordisOrgTypeForTenant(tx, tenantId);

        const evidence = await tx.evidence.create({
          data: {
            tenantId,
            title: data.title || data.fileName.replace(/\.[^/.]+$/, ''),
            category,
            kind,
            body: extracted.ocrSummary ?? '',
            description: `Uploaded document: ${data.fileName}`,
            language: data.language || 'tr',
            // Only the value the user entered. `extracted` has nothing to add.
            issuingAuthority: data.issuingAuthority || null,
            documentNumber: null,
            validUntil: finalValidUntil,
            confidentiality: data.confidentiality || 'INTERNAL',
            // An upload is not a verification. The row says so in the column built for it,
            // and the list badges it as unverified until someone actually checks it.
            status: 'UNVERIFIED',
            r2ObjectKey: finalKey,
            fileBucket: EVIDENCE_BUCKET,
            fileName: data.fileName,
            // What the store holds, never the browser's figures.
            fileSizeBytes: copied.size,
            mimeType: copied.contentType,
            // No public link (B-2): evidence is read through the authenticated
            // download route, never from a URL anyone holding it can open.
            fileUrl: null,
            ocrText: extracted.ocrSummary,
            extractedFields: {
              // `extracted: false` is the record that nothing was read off the document,
              // so a later reader cannot mistake these blanks for a failed extraction.
              extracted: extracted.extracted,
              maskedPiiFound: extracted.maskedPiiFound,
            },
            tags: extracted.tags,
            createdBy: userId,
            ...orgTypeFields,
          },
        });
        return { kind: 'saved' as const, evidence };
      },
      { timeout: CONFIRM_TX_TIMEOUT_MS }
    );
  } catch (error) {
    if (errorCode(error) === 'P2002') {
      // (tenantId, r2ObjectKey) is unique; the lock makes this unreachable for
      // confirms, but a row written by another path is still a row.
      await deleteObjectBytes(objectKey);
      return { success: false as const, error: 'already_confirmed' as const };
    }
    // No success without a row: a failed pre-check, a lock not granted in
    // time, a failed or timed-out row save. The staging object stays, so
    // trying again works; a copy under the final key is left too (D-3 of
    // İNCELEME-77) and the next try writes the same checked bytes over it.
    console.warn(`[confirmEvidenceUploadAction] DB error: ${errorMessage(error)}`);
    return { success: false as const, error: 'save_failed' as const };
  }

  if (outcome.kind === 'recorded') {
    await deleteObjectBytes(objectKey);
    return { success: false as const, error: 'already_confirmed' as const };
  }
  if (outcome.kind === 'not_copied') {
    // A file that is not acceptable stays unacceptable: it is removed. A store
    // that failed keeps the upload for the next try.
    if (isFinalUploadRefusal(outcome.error)) await deleteObjectBytes(objectKey);
    return { success: false as const, error: outcome.error };
  }
  const evidence = outcome.evidence;

  // No claim is created here. Uploading a file is not evidence for any statement,
  // and the rows this used to write ("independently audited", "fully compliant
  // with international standards", at confidence 0.95) were backed by nothing.
  // A claim is written when a person makes it and links it to this document.

  // The row holds the final key, so the staging object can go. If this delete
  // fails, a later confirm of the key reports already_confirmed and retries it.
  if (!(await deleteObjectBytes(objectKey))) {
    console.warn(`[confirmEvidenceUploadAction] staging object left behind: ${objectKey}`);
  }

  // NG-239: the row is PENDING (schema default) and does not download until the
  // scan says CLEAN. A queue write that fails leaves it PENDING; the sweep
  // queues it then. Never fails the upload.
  await enqueueEvidenceScan({ tenantId, evidenceId: evidence.id, attempt: 0 });

  revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
  return { success: true, evidence };
}

/**
 * Traditional FormData upload fallback
 */
export async function createEvidence(formData: FormData) {
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });

  // NG-589: same rule as the presigned path — a category from the list, or a refusal; the
  // legacy `kind` follows it, whatever the form sent.
  const category = uploadCategoryOf(formData.get('category'));
  if (!category) return { success: false as const, error: 'category_required' as const };
  const kind = EVIDENCE_CATEGORY_KINDS[category];

  const title = formData.get('title') as string;
  const body = (formData.get('body') as string) || '';
  const validUntilRaw = formData.get('validUntil') as string;
  const file = formData.get('file') as File | null;

  let objectKey = null;
  let fileName = null;
  let fileSizeBytes = null;
  let mimeType = null;

  if (file && file.size > 0) {
    // Key built by the storage module from sanitised parts; the file name used to
    // go into it verbatim, `../` included (TASK-MUN80W2VFY56R).
    // Same type and size rules as the presigned path (B-1); a refused file is
    // not stored and the row gets no key.
    const stored = await uploadFileToR2(file, tenantId, category);
    objectKey = stored?.objectKey ?? null;
    fileName = file.name;
    fileSizeBytes = file.size;
    mimeType = stored?.contentType ?? null;
  }

  const validUntil = validUntilFromInput(validUntilRaw);
  // Same as the presigned path: nothing is read off the file, so nothing is invented.
  const extracted = await extractEvidenceMetadata();

  try {
    const rawEvidence = await withTenant(tenantId, async (tx) =>
      tx.evidence.create({
      data: {
        // NG-468: same source as the presigned path.
        ...(await cordisOrgTypeForTenant(tx, tenantId)),
        tenantId,
        title: title || fileName || 'Kanıt Belgesi',
        kind,
        category,
        body: body || extracted.ocrSummary || '',
        validUntil,
        r2ObjectKey: objectKey,
        fileName,
        fileSizeBytes,
        mimeType,
        // No public link (B-2, TASK-MUNODY0DVDWC5).
        fileUrl: null,
        ocrText: extracted.ocrSummary,
        tags: extracted.tags,
        // NG-588 B-1: same as the presigned path. Nobody has checked an upload yet.
        status: 'UNVERIFIED',
        createdBy: userId,
      },
      })
    );
    const evidence = rawEvidence as unknown as EvidenceItemData;
    // NG-239: same as confirm — PENDING until scanned; only a row with a stored file is scanned.
    if (objectKey) await enqueueEvidenceScan({ tenantId, evidenceId: evidence.id, attempt: 0 });

    revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
    return evidence;
  } catch (err) {
    console.warn(`[createEvidence] DB fallback: ${errorMessage(err)}`);
    return {
      id: `ev-mock-${Date.now()}`,
      tenantId,
      title: title || 'Kanıt Belgesi',
      kind,
      category,
      body: body || extracted.ocrSummary || '',
      validUntil,
      fileUrl: null,
      createdAt: new Date(),
    };
  }
}

/**
 * Deletes an Evidence Item and removes associated file from R2
 */
export async function deleteEvidence(evidenceId: string) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  // A server action's arguments come from the client, whatever the signature
  // says. Prisma drops an `undefined` key from `where`, so without this a call
  // with no id would find "any evidence" and then delete every row of the
  // tenant (TASK-MUMSUA77J1C6Q).
  if (!isPresentId(evidenceId)) return { success: false };

  let deleted = 0;
  try {
    // An evidence id is guessable, so the row is looked up *and* deleted by
    // (id, tenantId). `deleteMany` is deliberate: `delete({ where: { id } })`
    // would remove another tenant's document.
    deleted = await withTenant<number>(tenantId, async (tx) => {
      const ev = await tx.evidence.findFirst({ where: { id: evidenceId, tenantId } });
      if (!ev) return 0;

      // Only a key under this tenant's prefix is removed from the store; a row
      // that names anything else loses its row, not someone else's file.
      if (ev.r2ObjectKey || ev.fileUrl) {
        await deleteTenantObject(tenantId, ev.r2ObjectKey || ev.fileUrl!);
      }

      const result = await tx.evidence.deleteMany({ where: { id: evidenceId, tenantId } });
      return result.count;
    });
  } catch (error) {
    console.warn(`[deleteEvidence] DB error: ${errorMessage(error)}`);
    return { success: false };
  }

  revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
  return { success: deleted > 0 };
}

/**
 * NG-588: a member verifies, rejects or resets a document from the inspection drawer.
 *
 * The decision is parsed with zod (VERIFY | REJECT | RESET); the status it writes comes from
 * `statusForDecision`, never from the client, so no unknown status reaches the column. VERIFY
 * and REJECT record who decided and when; RESET clears both. A stored file can be verified only
 * once its virus scan is CLEAN — checked on the row and repeated in the UPDATE's WHERE so a scan
 * result that changes in between cannot slip through. Matched by (id, tenantId).
 */
export async function verifyEvidenceAction(input: unknown) {
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  const parsed = EvidenceVerifyInputSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: 'invalid_input' as const };
  const { evidenceId, decision, expectedStatus } = parsed.data;
  // Client-supplied: Prisma drops an `undefined` key from `where` (TASK-MUN2KUHP1BP18).
  if (!isPresentId(evidenceId)) return { success: false as const, error: 'invalid_input' as const };

  const fields = verificationFields(decision, userId);
  type Outcome =
    | { kind: 'not_found' }
    | { kind: 'refused'; error: VerificationRefusal | 'stale' }
    | { kind: 'updated'; count: number };
  let outcome: Outcome;
  try {
    outcome = await withTenant<Outcome>(tenantId, async (tx) => {
      const row = await tx.evidence.findFirst({
        where: { id: evidenceId, tenantId },
        select: { r2ObjectKey: true, scanStatus: true, status: true },
      });
      if (!row) return { kind: 'not_found' };
      // NG-588 L-1: the drawer decided on the status it showed. If someone else decided
      // since, refuse instead of silently overwriting their decision.
      if (row.status !== expectedStatus) return { kind: 'refused', error: 'stale' };
      const refusal = verificationRefusal(decision, row);
      if (refusal) return { kind: 'refused', error: refusal };
      // `updateMany` so the tenant id is part of the WHERE clause; `update` only
      // accepts a unique selector and would flip another tenant's row.
      // Verifying a stored file re-checks CLEAN in the same statement, so a scan
      // result that changed after the read above cannot be verified over. Two
      // literal wheres, not a conditional spread: every key is visibly present
      // (tests/where-guard-src.test.ts). `status: row.status` is the optimistic guard
      // (L-1): a decision written between the read and this UPDATE makes it match nothing.
      const result =
        decision === 'VERIFY' && row.r2ObjectKey
          ? await tx.evidence.updateMany({
              where: { id: evidenceId, tenantId, status: row.status, scanStatus: 'CLEAN' },
              data: fields,
            })
          : await tx.evidence.updateMany({
              where: { id: evidenceId, tenantId, status: row.status },
              data: fields,
            });
      if (result.count === 0) {
        // Tell the two misses apart by reading the row again.
        const now = await tx.evidence.findFirst({
          where: { id: evidenceId, tenantId },
          select: { scanStatus: true, status: true },
        });
        if (now && now.status === row.status && decision === 'VERIFY' && row.r2ObjectKey && now.scanStatus !== 'CLEAN') {
          return { kind: 'refused', error: 'scan_not_clean' };
        }
        return { kind: 'refused', error: 'stale' };
      }
      return { kind: 'updated', count: result.count };
    });
  } catch (error) {
    console.warn(`[verifyEvidenceAction] DB error: ${errorMessage(error)}`);
    return { success: false as const, error: 'save_failed' as const };
  }
  if (outcome.kind === 'not_found') return { success: false as const, error: 'not_found' as const };
  if (outcome.kind === 'refused') return { success: false as const, error: outcome.error };

  revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
  return {
    success: true as const,
    status: fields.status,
    verifiedBy: fields.verifiedBy,
    verifiedAt: fields.verifiedAt ? fields.verifiedAt.toISOString() : null,
  };
}

/**
 * NG-588: a member moves a document to another category from the inspection drawer.
 *
 * zod limits the category to CAT-01..CAT-08 and the legacy `kind` follows it, so the two cannot
 * disagree. The stored file is not moved: its key keeps the category it was uploaded under and
 * stays readable through the download route, which looks the row up by id.
 *
 * NG-588 M-2 (owner decision A): the health score matches core documents by category, so the
 * category is part of what a reviewer verified. Moving a document to another category returns it
 * to UNVERIFIED and clears who decided; picking the category it already has changes nothing.
 */
export async function setEvidenceCategoryAction(input: unknown) {
  const { tenantId, userId } = await requireTenantAction({ can: 'edit_proposal' });
  const parsed = EvidenceCategoryInputSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: 'invalid_input' as const };
  const { evidenceId, category } = parsed.data;
  if (!isPresentId(evidenceId)) return { success: false as const, error: 'invalid_input' as const };
  const kind = EVIDENCE_CATEGORY_KINDS[category];

  const reset = verificationFields('RESET', userId);
  type Saved = { status: string; verifiedBy: string | null; verifiedAt: Date | null } | null;
  let saved: Saved = null;
  try {
    saved = await withTenant<Saved>(tenantId, async (tx) => {
      const row = await tx.evidence.findFirst({
        where: { id: evidenceId, tenantId },
        select: { category: true, status: true, verifiedBy: true, verifiedAt: true },
      });
      if (!row) return null;
      if (row.category === category) {
        // Same shelf: only the legacy `kind` is brought in line; the decision stands.
        await tx.evidence.updateMany({ where: { id: evidenceId, tenantId }, data: { kind } });
        return { status: row.status, verifiedBy: row.verifiedBy, verifiedAt: row.verifiedAt };
      }
      const result = await tx.evidence.updateMany({
        where: { id: evidenceId, tenantId },
        data: { category, kind, ...reset },
      });
      return result.count === 0 ? null : reset;
    });
  } catch (error) {
    console.warn(`[setEvidenceCategoryAction] DB error: ${errorMessage(error)}`);
    return { success: false as const, error: 'save_failed' as const };
  }
  if (!saved) return { success: false as const, error: 'not_found' as const };

  revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
  return {
    success: true as const,
    category,
    kind,
    status: saved.status,
    verifiedBy: saved.verifiedBy,
    verifiedAt: saved.verifiedAt ? saved.verifiedAt.toISOString() : null,
  };
}

/**
 * NG-468 (K-590630 = C): a member sets, corrects or clears a document's organisation type.
 *
 * Same role as the other evidence writes (`edit_proposal`). The input is parsed with zod; the
 * source is not an input: any type a member chooses — the CORDIS one included — is recorded as
 * USER, and `null` clears both fields back to "not stated" (src/lib/org-type.ts). The row is
 * matched by (id, tenantId), so another tenant's id updates nothing.
 */
export async function setEvidenceOrgTypeAction(input: unknown) {
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  const parsed = EvidenceOrgTypeInputSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: 'invalid_input' as const };
  const { evidenceId, orgType } = parsed.data;
  if (!isPresentId(evidenceId)) return { success: false as const, error: 'invalid_input' as const };
  const fields = userOrgTypeFields(orgType);

  let updated = 0;
  try {
    updated = await withTenant<number>(tenantId, async (tx) => {
      const result = await tx.evidence.updateMany({
        where: { id: evidenceId, tenantId },
        data: fields,
      });
      return result.count;
    });
  } catch (error) {
    console.warn(`[setEvidenceOrgTypeAction] DB error: ${errorMessage(error)}`);
    return { success: false as const, error: 'save_failed' as const };
  }
  if (updated === 0) return { success: false as const, error: 'not_found' as const };

  revalidatePath('/[locale]/(app)/[workspace]/evidence', 'page');
  return { success: true as const, ...fields };
}

/**
 * Generates Evidence Pack Health Score (0-100) for tenant
 */
export async function getHealthScoreAction(): Promise<HealthScoreResult> {
  const { tenantId, role } = await requireTenantAction({ readOnly: true });
  // The score names documents, so it is built from the rows the role may read.
  const readable = evidenceReadWhere(role);
  if (!readable) return calculateEvidenceHealthScore([]);

  try {
    const items = await withTenant<MinimalEvidenceItem[]>(tenantId, (tx) =>
      tx.evidence.findMany({
        where: { tenantId, ...readable },
        select: {
          id: true,
          kind: true,
          category: true,
          status: true,
          validUntil: true,
          title: true,
          verifiedAt: true,
        },
      })
    );

    return calculateEvidenceHealthScore(items);
  } catch (error) {
    // CLAUDE.md §7: a score shown to the user is derived from real Evidence rows
    // or not shown at all. The previous fallback invented three documents, so a
    // tenant with an empty pack saw a healthy score during a DB outage.
    console.warn(`[getHealthScoreAction] DB error: ${errorMessage(error)}`);
    return calculateEvidenceHealthScore([]);
  }
}
