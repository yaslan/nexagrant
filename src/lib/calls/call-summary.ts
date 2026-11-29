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
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { separatedPrompt, type PromptLocale } from '@/lib/ai/prompts';
import { generateCompletion, type LlmCompletion, type LlmGenerateOptions } from '@/lib/llm';
import type { TenantTx } from '@/lib/db';
import {
  CALL_AI_SUMMARY_LABEL,
  type CallAiSummaryView,
  type CallDocumentView,
} from '@/core/contracts/call-detail';

export const CALL_SUMMARY_MODULE = 'M0';
export const CALL_SUMMARY_PURPOSE = 'call-summary';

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

export interface GenerateCallSummaryDeps {
  /** Tests only; unset, the call goes to src/lib/llm.ts `generateCompletion` (the only model door). */
  generate?: (options: LlmGenerateOptions) => Promise<LlmCompletion>;
  /** Runs `fn` in a tenant transaction (`withTenant`). */
  inTenant: <T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
  now?: () => Date;
}

/**
 * Generate (or regenerate) the draft summary and store it, one row per tenant × topic × locale.
 * The credit is taken by `generateCompletion` (reserved before the provider is called, refunded by
 * it when the provider fails); an empty answer throws {@link EmptyCallSummaryError} and stores nothing.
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
  const request = separatedPrompt('m0/call-summary', {}, callSummaryData(topic, documents), locale);
  const completion = await (deps.generate ?? generateCompletion)({
    tenantId,
    userId,
    module: CALL_SUMMARY_MODULE,
    purpose: CALL_SUMMARY_PURPOSE,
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
  return { summary: toCallAiSummaryView(row, sourceVersion), credits: completion.credits };
}
