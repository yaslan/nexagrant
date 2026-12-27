/**
 * The HTTP side of the call detail data (NG-47 / BE-06), shared by the three routes under
 * /api/topics/[identifier]/{documents,summary,detail}. Handlers take their collaborators as
 * arguments so tests drive them without a session or a provider; the route files only wire the
 * real ones in (src/lib/calls/call-detail-deps.ts).
 *
 * Who may do what:
 * - Reading documents, the summary and the warning: any member of a tenant (requireTenantApi).
 * - Generating a summary: a tenant write (`{ write: true }`: a read-only pilot cannot spend credit).
 * - Writing to the document archive: platform admins only. CallDocument is shared by every tenant,
 *   so a tenant user adding a row would publish it to all the others.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { internalError } from '@/lib/api-error';
import type { TenantScope } from '@/lib/tenant';
import type { TenantTx } from '@/lib/db';
import type { LlmCompletion, LlmGenerateOptions } from '@/lib/llm';
import { NgPlanLimitError } from '@/lib/billing/nexagrant/usage';
import { ModuleAccessError } from '@/lib/modules/access';
import { callSummaryEnabled } from '@/lib/calls/call-summary-gate';
import type { PromptLocale } from '@/lib/ai/prompts';
import type { CallDetailData, CallDocumentView } from '@/core/contracts/call-detail';
import { CallDocumentBatchSchema, type CallDocumentInput } from '@/lib/calls/call-documents';
import {
  EmptyCallSummaryError,
  generateCallSummary,
  getCallSummary,
  type CallSummarySource,
} from '@/lib/calls/call-summary';
import { computePrepWarning } from '@/lib/calls/prep-warning';

export interface CallTopicRecord extends CallSummarySource {
  deadlines: unknown;
  nextDeadlineAt: Date | null;
}

type ScopeResult = { ok: true; scope: TenantScope } | { ok: false; response: Response };

export interface CallDetailApiDeps {
  requireScope: (opts?: { write?: boolean }) => Promise<ScopeResult>;
  /** Topic by cuid or by SEDIA identifier (the call detail page accepts both). */
  findTopic: (idOrIdentifier: string) => Promise<CallTopicRecord | null>;
  listDocuments: (topicId: string) => Promise<CallDocumentView[]>;
  recordDocuments: (topicId: string, docs: readonly CallDocumentInput[]) => Promise<CallDocumentView[]>;
  inTenant: <T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
  /**
   * The module gate of a credit-spending action (`assertModuleAccess`: module state AND plan), run
   * before any credit is reserved. Throws ModuleAccessError when the tenant may not use the module.
   */
  assertModule: (moduleId: 'M0') => Promise<unknown>;
  /** Tests only; unset, call-summary.ts uses src/lib/llm.ts `generateCompletion`. */
  generate?: (options: LlmGenerateOptions) => Promise<LlmCompletion>;
  /** The user's UI locale (promptLocale()) when the request names none. */
  defaultLocale: () => Promise<PromptLocale>;
  now: () => Date;
}

const LocaleSchema = z.enum(['tr', 'en']);
const IdentifierSchema = z.string().trim().min(1).max(200);

function notFound() {
  return NextResponse.json({ error: 'not_found', code: 'TOPIC_NOT_FOUND' }, { status: 404 });
}

function badRequest(code: string, issues?: unknown) {
  return NextResponse.json({ error: 'bad_request', code, ...(issues ? { issues } : {}) }, { status: 400 });
}

async function localeOf(req: Request, deps: CallDetailApiDeps): Promise<PromptLocale | null> {
  const raw = new URL(req.url).searchParams.get('locale');
  if (raw === null) return deps.defaultLocale();
  const parsed = LocaleSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function findTopic(identifier: string, deps: CallDetailApiDeps): Promise<CallTopicRecord | null> {
  const id = IdentifierSchema.safeParse(identifier);
  if (!id.success) return null;
  return deps.findTopic(id.data);
}

export async function getDocuments(identifier: string, deps: CallDetailApiDeps): Promise<Response> {
  const scope = await deps.requireScope();
  if (!scope.ok) return scope.response;
  try {
    const topic = await findTopic(identifier, deps);
    if (!topic) return notFound();
    return NextResponse.json({ topicIdentifier: topic.identifier, documents: await deps.listDocuments(topic.id) });
  } catch (error) {
    console.error('[topics][documents][GET]', error);
    return internalError();
  }
}

export async function postDocuments(req: Request, identifier: string, deps: CallDetailApiDeps): Promise<Response> {
  const scope = await deps.requireScope({ write: true });
  if (!scope.ok) return scope.response;
  if (!scope.scope.isPlatformAdmin) {
    return NextResponse.json({ error: 'forbidden', code: 'PLATFORM_ADMIN_REQUIRED' }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest('INVALID_JSON');
  }
  const parsed = CallDocumentBatchSchema.safeParse(body);
  if (!parsed.success) return badRequest('INVALID_DOCUMENTS', parsed.error.issues);
  try {
    const topic = await findTopic(identifier, deps);
    if (!topic) return notFound();
    const documents = await deps.recordDocuments(topic.id, parsed.data.documents);
    return NextResponse.json({ topicIdentifier: topic.identifier, documents });
  } catch (error) {
    console.error('[topics][documents][POST]', error);
    return internalError();
  }
}

export async function getSummary(req: Request, identifier: string, deps: CallDetailApiDeps): Promise<Response> {
  const scope = await deps.requireScope();
  if (!scope.ok) return scope.response;
  const locale = await localeOf(req, deps);
  if (!locale) return badRequest('INVALID_LOCALE');
  try {
    const topic = await findTopic(identifier, deps);
    if (!topic) return notFound();
    const documents = await deps.listDocuments(topic.id);
    const { tenantId } = scope.scope;
    const summary = await deps.inTenant(tenantId, (tx) => getCallSummary(tx, { tenantId, topic, documents, locale }));
    return NextResponse.json({ topicIdentifier: topic.identifier, summary });
  } catch (error) {
    console.error('[topics][summary][GET]', error);
    return internalError();
  }
}

export async function postSummary(req: Request, identifier: string, deps: CallDetailApiDeps): Promise<Response> {
  const scope = await deps.requireScope({ write: true });
  if (!scope.ok) return scope.response;
  // The module gate comes before the locale check, the topic read and any credit (NG-47 K2-2): an M0
  // tenant that is switched off, or whose plan does not cover M0, gets 403 and spends nothing.
  try {
    await deps.assertModule('M0');
  } catch (error) {
    if (error instanceof ModuleAccessError) {
      return NextResponse.json({ error: 'forbidden', code: error.reason, module: error.moduleId }, { status: 403 });
    }
    throw error;
  }
  // NG-628 Faz B: while the M0:call-summary price is pending the owner's approval, nothing below runs:
  // no topic read, no LLM call, no credit debit (AiUsageLog and CreditLedger stay untouched).
  if (!callSummaryEnabled()) {
    return NextResponse.json({ error: 'ai_summary_disabled', code: 'PENDING_OWNER_APPROVAL' }, { status: 409 });
  }
  const locale = await localeOf(req, deps);
  if (!locale) return badRequest('INVALID_LOCALE');
  try {
    const topic = await findTopic(identifier, deps);
    if (!topic) return notFound();
    const documents = await deps.listDocuments(topic.id);
    const { tenantId, userId } = scope.scope;
    const { summary, credits } = await generateCallSummary(
      { tenantId, userId, topic, documents, locale },
      { generate: deps.generate, inTenant: deps.inTenant, now: deps.now },
    );
    return NextResponse.json({ topicIdentifier: topic.identifier, summary, credits });
  } catch (error) {
    // llm.ts refuses before any provider call when the balance cannot cover the price.
    if (error instanceof Error && /Insufficient AI credits/.test(error.message)) {
      return NextResponse.json({ error: 'payment_required', code: 'NO_CREDITS' }, { status: 402 });
    }
    if (error instanceof NgPlanLimitError) {
      return NextResponse.json({ error: 'payment_required', code: error.code }, { status: 402 });
    }
    if (error instanceof EmptyCallSummaryError) {
      return internalError({ error: 'bad_gateway', code: 'EMPTY_SUMMARY' }, { status: 502 });
    }
    console.error('[topics][summary][POST]', error);
    return internalError();
  }
}

export async function getDetail(req: Request, identifier: string, deps: CallDetailApiDeps): Promise<Response> {
  const scope = await deps.requireScope();
  if (!scope.ok) return scope.response;
  const locale = await localeOf(req, deps);
  if (!locale) return badRequest('INVALID_LOCALE');
  try {
    const topic = await findTopic(identifier, deps);
    if (!topic) return notFound();
    const documents = await deps.listDocuments(topic.id);
    const { tenantId } = scope.scope;
    const aiSummary = await deps.inTenant(tenantId, (tx) =>
      getCallSummary(tx, { tenantId, topic, documents, locale }),
    );
    const data: CallDetailData = {
      topicIdentifier: topic.identifier,
      documents,
      aiSummary,
      prepWarning: computePrepWarning({
        deadlines: topic.deadlines,
        nextDeadlineAt: topic.nextDeadlineAt,
        now: deps.now(),
      }),
    };
    return NextResponse.json(data);
  } catch (error) {
    console.error('[topics][detail][GET]', error);
    return internalError();
  }
}
