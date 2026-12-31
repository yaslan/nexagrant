'use server';

import { withTenant } from '@/lib/db';
import { requireTenantAction } from '@/lib/tenant';
import { assertModuleAccess } from '@/lib/modules/access';
import {
  generateCompletion,
  lockTenantCredits,
  refundUndeliveredCall,
  refundUndeliveredCallOutcome,
  settleAiReservation,
} from '@/lib/llm';
import { AiOutputSaveUnconfirmedError } from '@/lib/ai-refund-note';
import { separatedPrompt } from '@/lib/ai/prompts';
import { promptLocale } from '@/lib/ai/prompts/locale';
import { revalidatePath } from 'next/cache';
import { syncMeetingBriefToCalendar } from '@/lib/calendar/sync';
import { errorMessage } from '@/lib/errors';
import type { MeetingBriefRow } from '@/types/db-rows';
import { templateBrief } from '@/modules/m9/brief-template';
import { dealBriefContextText } from '@/lib/ports/deal-brief-context';
import { isPresentId } from '@/lib/required-id';
import { displayInteractionKey, scopedInteractionKey } from '@/modules/m9/server/interaction-key';

/**
 * M9 meeting briefs.
 *
 * `tenantId` and `userId` used to be *parameters*: the briefs client component
 * read them off the page and passed them back in. A server action is a public
 * POST endpoint, so those were attacker-controlled — any value could be sent
 * and the brief, the credit charge and the DB row all followed it. Both are
 * now read from the session inside the action and cannot be overridden.
 */

type GenerateBriefResult =
  | { success: true; brief: MeetingBriefRow; aiGenerated: boolean }
  | {
      success: false;
      brief: null;
      error: 'INVALID_INTERACTION_ID' | 'REQUEST_IN_PROGRESS';
    }
  | {
      success: false;
      brief: null;
      error: 'BRIEF_NOT_PERSISTED';
      /** NG-692: true only when this attempt's credit was taken and is confirmed back. */
      creditReturned: boolean;
    };

/**
 * NG-679: the run in progress for each tenant-scoped client key (see generateMeetingBrief). `fingerprint`
 * is the input that shapes the brief (deal, opportunity, locale); a request with the same key and a
 * different fingerprint is not allowed to share the answer.
 */
const briefsInFlight = new Map<string, { fingerprint: string; run: Promise<GenerateBriefResult> }>();

/**
 * NG-698 K-1: the brief this call wrote, read back by id (tenant-scoped). Null when there is no id or
 * no row. A failing read is `AiOutputSaveUnconfirmedError`: the save may have committed and we cannot see it.
 */
async function readCommittedBrief(tenantId: string, id: string | undefined): Promise<MeetingBriefRow | null> {
  if (!id) return null;
  try {
    return await withTenant<MeetingBriefRow | null>(tenantId, (tx) =>
      tx.meetingBrief.findFirst({ where: { id, tenantId } }),
    );
  } catch (readErr) {
    console.warn('[M9 generateMeetingBrief] read-back failed:', errorMessage(readErr));
    throw new AiOutputSaveUnconfirmedError('brief written but could not be read back');
  }
}

export async function generateMeetingBrief({
  interactionId,
  partnerName,
  callTopic,
  meetingScheduledAt,
  meetingScheduledTz = 'Europe/Brussels',
  opportunityId,
  dealId,
}: {
  interactionId: string;
  partnerName: string;
  callTopic: string;
  meetingScheduledAt?: Date;
  meetingScheduledTz?: string;
  /**
   * The opportunity the brief is for (ROADMAP open decision #14). The briefs
   * page always passes it; left out, the brief is stored unlinked, which is
   * what every brief written before the column existed is.
   */
  opportunityId?: string;
  /**
   * NG-136 / M18-F5: a client-pipeline deal the meeting is about. Its context (organisation, call,
   * an APPROVED eligibility pre-report only) reaches the prompt through the deal brief context
   * contract (src/core/contracts/deal-brief-context.ts) — M9 does not import M18.
   */
  dealId?: string;
}): Promise<GenerateBriefResult> {
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M9');
  const scope = await requireTenantAction({ can: 'edit_proposal' });
  const { tenantId, userId } = scope;

  // NG-678: the key comes from the client, whatever its type says. A missing,
  // blank or non-string key is refused here, before the opportunity and deal
  // checks, the model call and the credit debit.
  if (!isPresentId(interactionId)) {
    return { success: false, brief: null, error: 'INVALID_INTERACTION_ID' as const };
  }

  // The FK only checks that the opportunity exists, not whose it is (constraint
  // checks run without RLS), and the id comes from the client. Refused here,
  // before the model is paid for, when it is not an opportunity of this tenant.
  if (opportunityId !== undefined) {
    const opp = await withTenant<{ id: string } | null>(tenantId, (tx) =>
      tx.opportunity.findFirst({ where: { id: opportunityId, tenantId }, select: { id: true } })
    );
    if (!opp) throw new Error(`Opportunity ${opportunityId} not found in this workspace.`);
  }
  // NG-679: the locale and the deal are checked for THIS request, before it can join a run in progress.
  // Refused (module closed, role without client_pipeline_read, deal not this tenant's) before the model
  // is paid for, like the opportunity check above. A refused request never reaches the shared run, so
  // it can neither receive another request's answer nor hand its refusal to a request that is allowed.
  const locale = await promptLocale();
  let dealContext: string | null = null;
  if (dealId !== undefined) {
    dealContext = await dealBriefContextText(scope, dealId);
    if (dealContext === null) throw new Error(`Deal ${dealId} not found in this workspace.`);
  }

  // NG-679: one model call and one credit per tenant + client key at a time. A second request with the
  // same key and the same brief input (partner, topic, meeting time and zone, deal, opportunity, locale)
  // that arrives while the first is running gets the first one's answer; it does not call the model
  // again. A request with the same key but any other input is refused (REQUEST_IN_PROGRESS) before the
  // model: it must not be answered with another input's brief, and it must not start a second paid run
  // under the same key. Process-local: no DB connection or transaction is held across the model call, and
  // the entry is removed when the run ends, whether it succeeded or failed.
  const flightKey = scopedInteractionKey(tenantId, interactionId);
  const fingerprint = JSON.stringify([
    partnerName,
    callTopic,
    meetingScheduledAt && !Number.isNaN(meetingScheduledAt.getTime()) ? meetingScheduledAt.toISOString() : null,
    meetingScheduledTz,
    dealId ?? null,
    opportunityId ?? null,
    locale,
  ]);
  const inFlight = briefsInFlight.get(flightKey);
  if (inFlight) {
    if (inFlight.fingerprint === fingerprint) return inFlight.run;
    return { success: false, brief: null, error: 'REQUEST_IN_PROGRESS' as const };
  }

  const run = (async () => {
    const request = separatedPrompt(
      'm9/meeting-brief',
      {},
      { partner_name: partnerName, call_topic: callTopic, deal_context: dealContext ?? 'none' },
      locale,
    );

    // `aiGenerated` decides two things below: whether an AI credit is debited, and
    // whether the brief is stored as a template draft. A brief the model never
    // wrote must not be charged for or presented as one.
    let aiGenerated = true;
    let briefContent = '';
    // NG-692: the credit is reserved before the model call and becomes a charge only in the
    // transaction that saves the brief (settle); when the save fails it is refunded below.
    const call = { tenantId, module: 'M9', purpose: 'meeting_brief' };
    let openReservation: string | undefined;
    try {
      const completion = await generateCompletion({ ...call, userId, settleByCaller: true, ...request });
      briefContent = completion.text;
      openReservation = completion.openReservation;
      // NG-698: an empty answer is not a brief: it is refunded and the template is used, as on error.
      if (briefContent.trim() === '') {
        if (openReservation) await refundUndeliveredCall(call, openReservation);
        openReservation = undefined;
        throw new Error('M9 model returned an empty brief');
      }
    } catch (e) {
      console.warn('[M9 generateMeetingBrief] LLM call fallback:', errorMessage(e));
      aiGenerated = false;
      briefContent = templateBrief({ partnerName, callTopic });
    }

    // NG-698 review B-1: the id of the brief this transaction wrote, known even if its COMMIT
    // acknowledgement is lost afterwards (the settle row then exists too).
    // `written`: set by `settle`, the last statement of the transaction (NG-698 2nd review).
    const committed: { id?: string; written?: boolean } = {};
    try {
      // NG-678: the column is globally unique, so the stored value carries the
      // tenant (see interaction-key.ts). Rows written before that are matched on
      // the bare key, inside this tenant only.
      const storedKey = scopedInteractionKey(tenantId, interactionId);
      const saved = await withTenant<MeetingBriefRow>(tenantId, async (tx) => {
        const existing =
          (await tx.meetingBrief.findFirst({
            where: { interactionId: storedKey, tenantId },
            select: { id: true },
          })) ??
          (await tx.meetingBrief.findFirst({
            where: { interactionId, tenantId },
            select: { id: true },
          }));

        // Runs after the brief's own write, so the credit lock is held only until commit.
        const settle = async (row: MeetingBriefRow) => {
          committed.id = row.id;
          if (openReservation) {
            await lockTenantCredits(tx, tenantId);
            await settleAiReservation(tx, { tenantId, module: call.module, refId: openReservation });
          }
          committed.written = true;
          return row;
        };

        if (existing) {
          return settle(await tx.meetingBrief.update({
            where: { id: existing.id },
            data: {
              content: briefContent,
              partnerName,
              meetingScheduledAt,
              meetingScheduledTz,
              ...(opportunityId !== undefined ? { opportunityId } : {}),
            },
          }));
        }

        return settle(await tx.meetingBrief.create({
          data: {
            tenantId,
            interactionId: storedKey,
            content: briefContent,
            partnerName,
            meetingScheduledAt,
            meetingScheduledTz,
            opportunityId: opportunityId ?? null,
          },
        }));
      });

      try {
        revalidatePath('/[locale]/(app)/[workspace]/opportunities/[id]/briefs', 'page');
      } catch (_e) {}

      // Sync brief to connected calendar providers
      try {
        await withTenant(tenantId, async (tx) => {
          await syncMeetingBriefToCalendar(tx, tenantId, userId, saved);
        });
      } catch (e) {
        console.warn('[M9 generateMeetingBrief] Calendar sync failed (non-critical):', errorMessage(e));
      }

      // The screen gets the key it sent, not the stored, tenant-prefixed value.
      const brief = { ...saved, interactionId: displayInteractionKey(saved.interactionId, tenantId) };
      return { success: true as const, brief, aiGenerated };
    } catch (e) {
      console.warn('[M9 generateMeetingBrief] DB write failed:', errorMessage(e));
      // Awaited inside the shared run: a request that joined it gets the same answer, and the credit
      // is back before the user can try again.
      const refund = openReservation ? await refundUndeliveredCallOutcome(call, openReservation) : 'none';
      // The answer for a brief that is in the database (shared by the reserved and the template path).
      const answerSaved = (row: MeetingBriefRow) => ({
        success: true as const,
        brief: { ...row, interactionId: displayInteractionKey(row.interactionId, tenantId) },
        aiGenerated,
      });
      // Update leaves an undefined field as it was, so only the fields this call sets are compared.
      const holdsWrittenValues = (row: MeetingBriefRow) =>
        row.content === briefContent &&
        row.partnerName === partnerName &&
        row.meetingScheduledTz === meetingScheduledTz &&
        (meetingScheduledAt === undefined || row.meetingScheduledAt?.getTime() === meetingScheduledAt.getTime()) &&
        (opportunityId === undefined || row.opportunityId === opportunityId);
      if (refund === 'already-settled') {
        // NG-698 review B-1: the brief COMMITTED and only the acknowledgement was lost. Answering "not
        // persisted" would invite a second brief and a second charge; answer with the saved brief.
        const row = await readCommittedBrief(tenantId, committed.id);
        if (!row) throw new AiOutputSaveUnconfirmedError('brief committed but could not be read back');
        return answerSaved(row);
      }
      if (refund === 'none' && committed.written) {
        // NG-698 K-1: a template draft holds no reservation, so the refund check says nothing. The write
        // ran and its COMMIT acknowledgement may have been lost: read the row back and compare the values
        // this call wrote. Equal values: the brief is saved, answer with it. Old values or no row: it was
        // rolled back, so "not persisted" stays true.
        const row = await readCommittedBrief(tenantId, committed.id);
        if (row && holdsWrittenValues(row)) return answerSaved(row);
      }
      if (refund === 'failed' && committed.written) {
        // NG-698 2nd review: the brief was written and its refund could not be verified, so the commit
        // may have been lost. Unconfirmed, never "not persisted" (that reads as nothing was saved).
        throw new AiOutputSaveUnconfirmedError('brief written but its refund could not be verified');
      }
      const creditReturned = refund === 'refunded';
      return { success: false as const, brief: null, error: 'BRIEF_NOT_PERSISTED' as const, creditReturned };
    }
  })();
  briefsInFlight.set(flightKey, { fingerprint, run });
  try {
    return await run;
  } finally {
    if (briefsInFlight.get(flightKey)?.run === run) briefsInFlight.delete(flightKey);
  }
}

export async function savePostMeetingNotes({
  briefId,
  partnerName,
  notes,
  decisions,
  actionItems,
  nextMeetingDate,
}: {
  briefId: string;
  partnerName: string;
  notes: string;
  decisions: string;
  actionItems: string[];
  nextMeetingDate?: string;
}) {
  // Module gate: refuse before any side effect — an LLM call writes AiUsageLog
  // and debits CreditLedger, so a closed module checked later still costs credits.
  await assertModuleAccess('M9');
  const { tenantId } = await requireTenantAction({ can: 'edit_proposal' });
  const formattedPostNotes = `\n\n---
### 📝 Toplantı Sonrası Notlar & Alınan Kararlar (${new Date().toLocaleDateString('tr-TR')})
- **Ortak:** ${partnerName}
- **Kararlar:** ${decisions || 'Ön anlaşma sağlandı.'}
- **Toplantı Notları:** ${notes}

#### 🎯 Alınan Aksiyon Maddeleri:
${actionItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}

${nextMeetingDate ? `- **Sonraki Görüşme Tarihi:** ${nextMeetingDate}` : ''}`;

  let appended = false;
  try {
    appended = await withTenant<boolean>(tenantId, async (tx) => {
      // Scoped read: a brief id from another tenant must not be found here.
      const brief = await tx.meetingBrief.findFirst({ where: { id: briefId, tenantId } });
      if (!brief) return false;

      await tx.meetingBrief.update({
        where: { id: brief.id },
        data: { content: brief.content + formattedPostNotes },
      });
      return true;
    });
  } catch (dbErr) {
    console.warn('[savePostMeetingNotes] DB update failed:', errorMessage(dbErr));
    return { success: false, formattedPostNotes: '' };
  }

  if (!appended) {
    return { success: false, formattedPostNotes: '' };
  }

  try {
    revalidatePath('/[locale]/(app)/[workspace]/opportunities/[id]/briefs', 'page');
  } catch (_e) {}

  return { success: true, formattedPostNotes };
}
