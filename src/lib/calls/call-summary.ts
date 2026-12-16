/**
 * Draft AI summary of one call topic (NG-47 / BE-06; şartname §5 "YZ özeti çıkarılır").
 *
 * - The model is reached only through src/lib/llm.ts (`generateCompletion`), which reserves the
 *   credit, writes AiUsageLog and books the call to `M0:call-summary` (src/lib/billing/catalog.ts).
 * - The prompt is a file (src/lib/ai/prompts/m0/call-summary.<locale>.ts) holding instructions
 *   only; the call text and the document list go as separate data via `separatedPrompt` (NG-40).
 * - What is stored (CallAiSummary, tenant-scoped, RLS): the text, the label DRAFT (a DB CHECK
 *   allows nothing else), the source, a fingerprint of the exact source data, the provider and
 *   model the provider reported, and when it was generated. The screen shows it as
 *   "taslak / iç ön değerlendirme", never as an official evaluation.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { separatedPrompt, type PromptLocale } from '@/lib/ai/prompts';
import {
  generateCompletion,
  lockTenantCredits,
  releaseAiReservation,
  reserveAiAction,
  resolveCredits,
  type LlmCompletion,
  type LlmGenerateOptions,
} from '@/lib/llm';
import type { TenantTx } from '@/lib/db';
import { recordAlert } from '@/lib/observability/system-alert';
import {
  CALL_AI_SUMMARY_LABEL,
  type CallAiSummaryView,
  type CallDocumentView,
} from '@/core/contracts/call-detail';

export const CALL_SUMMARY_MODULE = 'M0';
export const CALL_SUMMARY_PURPOSE = 'call-summary';
/**
 * The free catalogue key of the model call itself (the M18 `-attempt` pattern): the price is
 * reserved once under {@link CALL_SUMMARY_PURPOSE} before the call and given back when no summary is
 * saved, so the call is logged in AiUsageLog without a second debit.
 */
export const CALL_SUMMARY_ATTEMPT_PURPOSE = `${CALL_SUMMARY_PURPOSE}-attempt`;

/** The description is cut here before it goes to the model: a topic text is a few thousand chars. */
export const MAX_DESCRIPTION_CHARS = 20_000;
/** A summary longer than this is cut on storage; the prompt asks for 250 words. */
export const MAX_SUMMARY_CHARS = 6_000;

/** The topic fields the summary is made from. */
export interface CallSummarySource {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  sourceUrl: string | null;
}

type DocumentForSummary = Pick<CallDocumentView, 'name' | 'kind' | 'sourceUrl'>;

function describeDocuments(documents: readonly DocumentForSummary[]): string {
  if (documents.length === 0) return '(none recorded)';
  return documents.map((d) => `- ${d.name} [${d.kind}] ${d.sourceUrl}`).join('\n');
}

/** The data block sent to the model, field by field. One function so the fingerprint hashes exactly it. */
export function callSummaryData(topic: CallSummarySource, documents: readonly DocumentForSummary[]) {
  return {
    identifier: topic.identifier,
    title: topic.title,
    description: (topic.description ?? '').slice(0, MAX_DESCRIPTION_CHARS) || '(no description published)',
    documents: describeDocuments(documents),
  };
}

/**
 * `sha256:<16 hex>` of the data the model would read. Documents are sorted by source address so
 * the order they were listed in does not change it. When the topic text or its document list
 * changes, the stored summary's fingerprint stops matching and the view reports `stale: true`.
 */
export function callSummarySourceVersion(topic: CallSummarySource, documents: readonly DocumentForSummary[]): string {
  const sorted = [...documents].sort((a, b) => a.sourceUrl.localeCompare(b.sourceUrl));
  const data = callSummaryData(topic, sorted);
  return `sha256:${createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)}`;
}

/** Human-readable source shown under the summary: the topic's own page, or its SEDIA identifier. */
export function callSummarySourceLabel(topic: CallSummarySource): string {
  return topic.sourceUrl?.trim() || `SEDIA ${topic.identifier}`;
}

type CallAiSummaryRow = Prisma.CallAiSummaryGetPayload<object>;

export function toCallAiSummaryView(row: CallAiSummaryRow, currentSourceVersion: string): CallAiSummaryView {
  return {
    label: CALL_AI_SUMMARY_LABEL,
    text: row.text,
    source: row.source,
    sourceVersion: row.sourceVersion,
    modelVersion: row.model,
    generatedAt: row.generatedAt.toISOString(),
    locale: row.locale === 'en' ? 'en' : 'tr',
    stale: row.sourceVersion !== currentSourceVersion,
  };
}

/** The stored summary for (tenant, topic, locale) in a tenant transaction, or null. */
export async function getCallSummary(
  tx: TenantTx,
  input: { tenantId: string; topic: CallSummarySource; documents: readonly DocumentForSummary[]; locale: PromptLocale },
): Promise<CallAiSummaryView | null> {
  const row = await tx.callAiSummary.findUnique({
    where: { tenantId_topicId_locale: { tenantId: input.tenantId, topicId: input.topic.id, locale: input.locale } },
  });
  if (!row) return null;
  return toCallAiSummaryView(row, callSummarySourceVersion(input.topic, input.documents));
}

export class EmptyCallSummaryError extends Error {
  constructor() {
    super('the model returned an empty call summary');
    this.name = 'EmptyCallSummaryError';
  }
}

/** Same message llm.ts throws, so the route maps both to NO_CREDITS (402). */
export class InsufficientCallSummaryCreditsError extends Error {
  constructor() {
    super('Insufficient AI credits. Please purchase more credits or upgrade your plan.');
    this.name = 'InsufficientCallSummaryCreditsError';
  }
}

export interface GenerateCallSummaryDeps {
  /** Tests only; unset, the call goes to src/lib/llm.ts `generateCompletion` (the only model door). */
  generate?: (options: LlmGenerateOptions) => Promise<LlmCompletion>;
  /** Runs `fn` in a tenant transaction (`withTenant`). */
  inTenant: <T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
  /** Tests only; unset, the price is reserved in CreditLedger under the tenant credit lock. */
  reserve?: (tenantId: string) => Promise<string>;
  /** Tests only; unset, the reservation is refunded as one `refund:M0` row with the same refId. */
  release?: (tenantId: string, refId: string) => Promise<void>;
  now?: () => Date;
}

/**
 * Debits the summary's price under the tenant credit lock, before the model is called (the M18 / M17
 * reservation, FO-274). Returns the reservation's refId. Throws, writing nothing, when the balance
 * does not cover the price.
 */
export async function reserveCallSummaryCredit(
  tenantId: string,
  inTenant: GenerateCallSummaryDeps['inTenant'],
): Promise<string> {
  const refId = `${CALL_SUMMARY_MODULE}:${CALL_SUMMARY_PURPOSE}:${randomUUID()}`;
  const reserved = await inTenant(tenantId, async (tx) => {
    await lockTenantCredits(tx, tenantId);
    return reserveAiAction(tx, { tenantId, module: CALL_SUMMARY_MODULE, purpose: CALL_SUMMARY_PURPOSE, refId });
  });
  if (!reserved) throw new InsufficientCallSummaryCreditsError();
  return refId;
}

/**
 * Gives the reservation back: one `refund:M0` row for `refId`, idempotent (releaseAiReservation).
 * Never throws, so the caller's own outcome (empty answer, save error, provider error) is what the
 * tenant sees. A refund that still fails after retries leaves the debit standing and opens an
 * `llm-refund` SystemAlert, the same queue llm.ts uses (no tenant id, no content).
 */
export async function releaseCallSummaryCredit(
  tenantId: string,
  refId: string,
  inTenant: GenerateCallSummaryDeps['inTenant'],
): Promise<void> {
  const ATTEMPTS = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await inTenant(tenantId, async (tx) => {
        await lockTenantCredits(tx, tenantId);
        await releaseAiReservation(tx, { tenantId, module: CALL_SUMMARY_MODULE, refId });
      });
      return;
    } catch (e) {
      lastError = e;
      if (attempt < ATTEMPTS) await new Promise((res) => setTimeout(res, 200 * attempt));
    }
  }
  console.error('[m0-call-summary] refund failed after retries; reservation debit left standing', {
    module: CALL_SUMMARY_MODULE,
    refId,
  }, lastError);
  try {
    await recordAlert({
      level: 'error',
      source: 'llm-refund',
      message: 'AI credit reservation could not be refunded; the debit stands until reconciled',
      meta: { module: CALL_SUMMARY_MODULE, purpose: CALL_SUMMARY_PURPOSE, reservation: refId },
      dedupeKey: `llm-refund:${refId}`,
    });
  } catch {
    // Best-effort: an alert that cannot be written must not replace the caller's outcome.
  }
}

/**
 * Generate (or regenerate) the draft summary and store it, one row per tenant × topic × locale.
 *
 * Credit (the M18 pattern, src/modules/m18/server/ai-credits.ts): the price of `M0:call-summary` is
 * reserved under the tenant lock before the model call; the call itself is booked to the free
 * `M0:call-summary-attempt` with `creditsReserved`, so it is logged in AiUsageLog and moves no credit.
 * The reservation IS the charge when a summary is saved. When nothing is delivered (provider error,
 * truncated or refused answer, empty answer, failed save) it is refunded, and the error propagates.
 */
export async function generateCallSummary(
  input: {
    tenantId: string;
    userId: string;
    topic: CallSummarySource;
    documents: readonly DocumentForSummary[];
    locale: PromptLocale;
  },
  deps: GenerateCallSummaryDeps,
): Promise<{ summary: CallAiSummaryView; credits: number }> {
  const { tenantId, userId, topic, documents, locale } = input;
  const price = resolveCredits(CALL_SUMMARY_MODULE, CALL_SUMMARY_PURPOSE).credits;
  const reserve = deps.reserve ?? ((id: string) => reserveCallSummaryCredit(id, deps.inTenant));
  const release = deps.release ?? ((id: string, ref: string) => releaseCallSummaryCredit(id, ref, deps.inTenant));

  const refId = await reserve(tenantId);
  try {
    const request = separatedPrompt('m0/call-summary', {}, callSummaryData(topic, documents), locale);
    const completion = await (deps.generate ?? generateCompletion)({
      tenantId,
      userId,
      module: CALL_SUMMARY_MODULE,
      purpose: CALL_SUMMARY_ATTEMPT_PURPOSE,
      creditsReserved: true,
      reservationRefId: refId,
      ...request,
    });

    const text = completion.text.trim().slice(0, MAX_SUMMARY_CHARS);
    if (!text) throw new EmptyCallSummaryError();

    const sourceVersion = callSummarySourceVersion(topic, documents);
    const fields = {
      label: CALL_AI_SUMMARY_LABEL,
      text,
      source: callSummarySourceLabel(topic),
      sourceVersion,
      provider: completion.provider,
      model: completion.model,
      generatedAt: (deps.now ?? (() => new Date()))(),
      generatedBy: userId,
    };
    const row = await deps.inTenant(tenantId, (tx) =>
      tx.callAiSummary.upsert({
        where: { tenantId_topicId_locale: { tenantId, topicId: topic.id, locale } },
        create: { tenantId, topicId: topic.id, locale, ...fields },
        update: fields,
      }),
    );
    return { summary: toCallAiSummaryView(row, sourceVersion), credits: price };
  } catch (error) {
    // Nothing was delivered to the tenant: the reservation goes back, then the error carries on.
    await release(tenantId, refId);
    throw error;
  }
}
