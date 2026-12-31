import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-698 — an AI answer that is not kept must not cost a credit.
 *
 * The real actions (M10 standard doc, M6 evaluation, M2 section draft, M9 brief) and the real
 * `src/lib/llm.ts` over a real database, as the RLS subject role. Only the provider's `fetch` is
 * replaced. Save and ledger faults are injected at the write that would fail for real.
 */

const SUITE = 'ng698-ai-output-save-refund.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `ng698-${Date.now().toString(36)}`;
const GRANT = 10;


const state = vi.hoisted(() => ({
  rls: undefined as PrismaClient | undefined,
  tenantId: '',
  userId: '',
  requests: 0,
  /** The provider's answer text; '' means an empty answer. */
  answer: '### generated text' as string,
  /** A write (or read, for the saved-record check) that the "database" refuses inside the next transaction. */
  fault: '' as string,
  /** Every write that refunds a reservation is refused: the refund cannot be verified. */
  refundFault: false,
  /** Refund writes are numbered from 0 in a case; from this number on they are refused (-1: none refused). */
  refundFaultFrom: -1,
  refundWrites: 0,
  /** The next transaction that touches this `model.method` runs to its end, then is rolled back (COMMIT refused). */
  commitRefused: '' as string,
  /**
   * COMMIT acknowledgement lost: the first transaction that touches this `model.method` commits,
   * and the caller gets an error anyway (the connection dropped before the answer came back).
   */
  ackLost: '' as string,
  /** The figure scan of a concept-note section throws after the model answered. */
  figureThrow: false,
  /** Armed when the COMMIT acknowledgement is lost: the fault to apply to the next read (the save cannot be read back). */
  faultAfterAckLost: '' as string,
  /** Armed when the COMMIT acknowledgement is lost: from then on the refund check (credit-ledger read) is refused. */
  refundCheckAfterAckLost: false,
  /** Active while the refund check must fail; set by the acknowledgement loss above. */
  refundCheckFault: false,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, prop) => (prop === 'ANTHROPIC_API_KEY' ? 'test-key' : Reflect.get(target, prop)),
    }),
  };
});

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  type Callback = Parameters<typeof actual.withTenant>[1];
  type Tx = Parameters<Callback>[0];
  // Only the models a case faults are wrapped; Prisma's own delegate internals stay untouched.
  const FAULTABLE = new Set(['aiUsageLog', 'followupDoc', 'evaluation', 'conceptNote', 'meetingBrief', 'creditLedger']);
  const faulty = (tx: Tx, touched: Set<string>): Tx =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof prop !== 'string' || !FAULTABLE.has(prop) || !value || typeof value !== 'object') return value;
        return new Proxy(value as object, {
          get(model, method) {
            const target = Reflect.get(model, method);
            if (typeof target !== 'function' || typeof method !== 'string') return target;
            const key = `${prop}.${method}`;
            return (...args: unknown[]) => {
              touched.add(key);
              if (state.fault === key) throw new Error(`test: database refused ${key}`);
              const data = (args[0] as { data?: { reason?: unknown } } | undefined)?.data;
              if (key === 'creditLedger.create' && String(data?.reason).startsWith('refund:')) {
                const index = state.refundWrites;
                state.refundWrites += 1;
                if (state.refundFault || (state.refundFaultFrom >= 0 && index >= state.refundFaultFrom)) {
                  throw new Error('test: database refused the refund write');
                }
              }
              if (key === 'creditLedger.findFirst' && state.refundCheckFault) {
                throw new Error('test: database refused the refund check');
              }
              return (target as (...a: unknown[]) => unknown).apply(model, args);
            };
          },
        });
      },
    });
  return {
    ...actual,
    withTenant: async (tenantId: string, cb: Callback) => {
      const touched = new Set<string>();
      const result = await actual.withTenantOn(state.rls!, tenantId, async (tx) => {
        const value = await cb(faulty(tx, touched));
        if (state.commitRefused && touched.has(state.commitRefused)) {
          // Thrown inside the transaction: it rolls back, so nothing committed; the caller sees a plain failure.
          state.commitRefused = '';
          throw new Error('test: COMMIT refused, the transaction rolled back');
        }
        return value;
      });
      if (state.ackLost && touched.has(state.ackLost)) {
        state.ackLost = '';
        if (state.faultAfterAckLost) state.fault = state.faultAfterAckLost;
        if (state.refundCheckAfterAckLost) state.refundCheckFault = true;
        throw new Error('test: COMMIT acknowledgement lost after the transaction committed');
      }
      return result;
    },
  };
});

vi.mock('@/modules/m2/server/ungrounded-figures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/m2/server/ungrounded-figures')>();
  return {
    ...actual,
    needsFigureReview: (...args: Parameters<typeof actual.needsFigureReview>) => {
      if (state.figureThrow) throw new Error('test: figure scan failed');
      return actual.needsFigureReview(...args);
    },
  };
});

vi.mock('@/lib/tenant', () => ({
  requireTenantAction: async () => ({ tenantId: state.tenantId, userId: state.userId }),
}));
vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: async () => undefined,
  assertModuleWrite: async () => undefined,
}));
vi.mock('@/lib/calendar/sync', () => ({ syncMeetingBriefToCalendar: async () => undefined }));
// Background search needs an embedding key this test does not have; the draft itself does not.
vi.mock('@/lib/rag', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rag')>();
  return { ...actual, buildRagContext: async () => '' };
});
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { createDbClient } = await import('@/lib/db');
const { generateStandardDoc } = await import('@/modules/m10/server/actions');
const { generateAiEvaluation } = await import('@/modules/m6/server/actions');
const { generateMeetingBrief } = await import('@/modules/m9/server/actions');
const { generateSectionDraft } = await import('@/app/[locale]/(app)/[workspace]/concept-notes/actions');
const { generateConceptNoteDraft } = await import('@/modules/m2/server/actions');

let templateCount = 0;
/** A two-section template, platform-wide (tenantId null), as the concept note live test uses. */
async function twoSectionTemplate(): Promise<string> {
  templateCount += 1;
  const tpl = await admin!.conceptTemplate.create({
    data: {
      tenantId: null,
      key: `${RUN}-tpl-${templateCount}`,
      name: `${RUN} template ${templateCount}`,
      version: '1',
      schema: ['background', 'objectives'].map((key) => ({ key, labelKey: key, promptKey: key, maxWords: 200 })),
    },
    select: { id: true },
  });
  return tpl.id;
}

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
const tenants: string[] = [];
const users: string[] = [];

/** The tenant's ledger rows, oldest first, and its balance. */
async function ledger(label: string) {
  const rows = await admin!.creditLedger.findMany({
    where: { tenantId: state.tenantId },
    orderBy: { createdAt: 'asc' },
    select: { delta: true, reason: true, refId: true },
  });
  const balance = rows.reduce((sum, r) => sum + r.delta, 0);
  console.info(`[NG-698] ${label}: balance ${GRANT} -> ${balance}\n` +
    rows.map((r) => `  ${String(r.delta).padStart(3)}  ${r.reason}  ${r.refId ?? '-'}`).join('\n'));
  return { balance, reasons: rows.map((r) => r.reason) };
}

const fakeFetch = () =>
  vi.stubGlobal('fetch', async () => {
    state.requests += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: state.answer }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1000, output_tokens: 500 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

const EVALUATION_JSON = JSON.stringify({
  excellence: 4, impact: 3.5, implementation: 4,
  strengths: ['clear objectives'], weaknesses: ['thin budget'], recommendations: ['add a risk table'],
});

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  fakeFetch();
  ready = true;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (admin) {
    await admin.aiUsageLog.deleteMany({ where: { tenantId: { in: presentIds(tenants) } } }).catch(() => {});
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    for (const id of presentIds(users)) await admin.user.delete({ where: { id } }).catch(() => {});
    await admin.conceptTemplate.deleteMany({ where: { key: { startsWith: RUN } } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

describe('an AI answer that is not kept costs no credit (NG-698)', () => {
  beforeAll(() => {
    if (!ready) skipOrFailInCi(SUITE, skipReason || 'live database not ready');
  });

  beforeEach(async (ctx) => {
    if (!ready) return ctx.skip();
    state.requests = 0;
    state.answer = '### generated text';
    state.fault = '';
    state.refundFault = false;
    state.ackLost = '';
    state.figureThrow = false;
    state.faultAfterAckLost = '';
    state.refundCheckAfterAckLost = false;
    state.refundCheckFault = false;
    state.refundFaultFrom = -1;
    state.refundWrites = 0;
    state.commitRefused = '';
    const key = `${RUN}-${tenants.length}`;
    const tenant = await admin!.tenant.create({
      data: { name: key, slug: key, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenants.push(tenant.id);
    state.tenantId = tenant.id;
    // A real user: the evaluation row references it.
    const user = await admin!.user.create({ data: { email: `${key}@example.invalid`, name: 'Owner' }, select: { id: true } });
    state.userId = user.id;
    users.push(user.id);
    await admin!.creditLedger.create({ data: { tenantId: tenant.id, delta: GRANT, reason: 'purchase' } });
  });

  // Fixtures: an opportunity with a proposal text for M6/M10, a concept note for M2.
  async function opportunity(): Promise<string> {
    const workspace = await admin!.workspace.create({
      data: { tenantId: state.tenantId, name: `${RUN} workspace`, slug: `${RUN}-ws-${tenants.length}` } as never,
      select: { id: true },
    });
    const opp = await admin!.opportunity.create({
      data: { tenantId: state.tenantId, workspaceId: workspace.id, title: `${RUN} opportunity` } as never,
      select: { id: true },
    });
    return opp.id;
  }

  test('M10 save fails after the answer: the debit is refunded once', async () => {
    const oppId = await opportunity();
    state.fault = 'followupDoc.create';
    await expect(generateStandardDoc(oppId, 'NDA')).rejects.toThrow();
    const after = await ledger('M10 save failed');
    expect(state.requests).toBe(1);
    expect(after.balance).toBe(GRANT);
  });

  test('M10 empty answer: nothing is charged', async () => {
    const oppId = await opportunity();
    state.answer = '   ';
    await expect(generateStandardDoc(oppId, 'NDA')).rejects.toThrow();
    const after = await ledger('M10 empty answer');
    expect(after.balance).toBe(GRANT);
  });

  test('M10 saved document: charged exactly once', async () => {
    const oppId = await opportunity();
    await generateStandardDoc(oppId, 'NDA');
    const after = await ledger('M10 saved');
    expect(after.balance).toBe(GRANT - 1);
  });

  /** M6 reads a concept note's text when the opportunity has no Part B. */
  async function withProposal(oppId: string): Promise<void> {
    await admin!.conceptNote.create({
      data: {
        tenantId: state.tenantId,
        opportunityId: oppId,
        templateId: 'ng698-template',
        content: { summary: 'A proposal summary.' },
        createdBy: `user-${state.tenantId}`,
      },
    });
  }

  test('M6 answer is not valid JSON: nothing is charged', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = 'not json at all';
    await expect(generateAiEvaluation(oppId)).rejects.toThrow();
    const after = await ledger('M6 invalid JSON');
    expect(after.balance).toBe(GRANT);
  });

  test('M6 evaluation save fails: nothing is charged', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = EVALUATION_JSON;
    state.fault = 'evaluation.create';
    await expect(generateAiEvaluation(oppId)).rejects.toThrow();
    const after = await ledger('M6 save failed');
    expect(after.balance).toBe(GRANT);
  });

  test('M6 saved evaluation: charged exactly once (3 credits)', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = EVALUATION_JSON;
    await generateAiEvaluation(oppId);
    const after = await ledger('M6 saved');
    expect(after.balance).toBe(GRANT - 3);
  });

  /** An M2 concept note the section draft saves into. */
  async function conceptNote(oppId: string): Promise<string> {
    const note = await admin!.conceptNote.create({
      data: {
        tenantId: state.tenantId,
        opportunityId: oppId,
        templateId: 'ng698-template',
        content: { summary: '' },
        createdBy: state.userId,
      },
      select: { id: true },
    });
    return note.id;
  }

  test('M2 section draft: the text cannot be saved into the note: nothing is charged', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    state.fault = 'conceptNote.update';
    await expect(generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp')).rejects.toThrow();
    const after = await ledger('M2 section save failed');
    expect(state.requests).toBe(1);
    expect(after.balance).toBe(GRANT);
  });

  test('M2 section draft saved: charged exactly once', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    await generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp');
    const after = await ledger('M2 section saved');
    expect(after.balance).toBe(GRANT - 1);
  });

  /** The thrown error's digest: what the browser gets in production, where the message is withheld. */
  async function digestOf(run: () => Promise<unknown>): Promise<string | undefined> {
    const error = await run().then(
      () => undefined,
      (e: unknown) => e,
    );
    return (error as { digest?: string } | undefined)?.digest;
  }

  test('M2 section draft, blank answer: refused before the note is touched; text, version and credit unchanged', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    const before = await admin!.conceptNote.findUniqueOrThrow({ where: { id: noteId }, select: { content: true, version: true } });
    state.answer = '   ';
    expect(await digestOf(() => generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp'))).toBe(
      'AI_OUTPUT_NOT_SAVED_REFUNDED',
    );
    const after = await admin!.conceptNote.findUniqueOrThrow({ where: { id: noteId }, select: { content: true, version: true } });
    expect(after).toEqual(before);
    expect((await ledger('M2 section blank')).balance).toBe(GRANT);
  });

  test('M2 section draft, unknown note: ConceptNoteNotFoundError before the model; nothing charged', async () => {
    await opportunity();
    expect(await digestOf(() => generateSectionDraft('no-such-note', 'summary', 'Summary', 100, 'Opp'))).toBe(
      'CONCEPT_NOTE_NOT_FOUND',
    );
    expect(state.requests).toBe(0);
    expect((await ledger('M2 section unknown note')).balance).toBe(GRANT);
  });

  test('M10 save fails: the refusal names the refunded credit (digest)', async () => {
    const oppId = await opportunity();
    state.fault = 'followupDoc.create';
    expect(await digestOf(() => generateStandardDoc(oppId, 'NDA'))).toBe('AI_OUTPUT_NOT_SAVED_REFUNDED');
  });

  test('M10 empty answer: the refusal names the refunded credit (digest)', async () => {
    const oppId = await opportunity();
    state.answer = '   ';
    expect(await digestOf(() => generateStandardDoc(oppId, 'NDA'))).toBe('AI_OUTPUT_NOT_SAVED_REFUNDED');
  });

  test('M6 answer is not valid JSON: the refusal names the refunded credit (digest)', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = 'not json at all';
    expect(await digestOf(() => generateAiEvaluation(oppId))).toBe('AI_OUTPUT_NOT_SAVED_REFUNDED');
  });

  test('M2 concept note: every section blank: nothing is saved and every credit goes back', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.answer = '   ';
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const after = await ledger('M2 concept note blank');
    expect(result).toMatchObject({ ok: false, code: 'EMPTY_DRAFT' });
    expect(state.requests).toBe(2);
    expect(after.balance).toBe(GRANT);
  });

  test('M2 concept note: the note cannot be saved: nothing is charged', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.fault = 'conceptNote.create';
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const after = await ledger('M2 concept note save failed');
    expect(result).toMatchObject({ ok: false });
    expect(state.requests).toBe(2);
    expect(after.balance).toBe(GRANT);
  });

  test('M2 concept note saved: one credit per drafted section, settled once', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const after = await ledger('M2 concept note saved');
    expect(result).toMatchObject({ ok: true });
    expect(after.balance).toBe(GRANT - 2);
    expect(after.reasons.filter((r) => r === 'settle:M2')).toHaveLength(2);
  });

  test('M9 usage row cannot be written: the debit is refunded and the template is used', async () => {
    state.fault = 'aiUsageLog.create';
    await generateMeetingBrief({ interactionId: 'ng698-usage', partnerName: 'Partner', callTopic: 'topic' });
    const after = await ledger('M9 usage row failed');
    expect(after.balance).toBe(GRANT);
  });

  test('M9 empty answer: nothing is charged', async () => {
    state.answer = '  ';
    const result = await generateMeetingBrief({ interactionId: 'ng698-empty', partnerName: 'Partner', callTopic: 'topic' });
    const after = await ledger('M9 empty answer');
    expect(after.balance).toBe(GRANT);
    expect(result).toMatchObject({ aiGenerated: false });
  });

  // ── NG-698 review B-1: the save committed, the caller's COMMIT acknowledgement was lost. The record
  // exists, so the caller must answer with it (success), never "not saved", and never a second record.

  test('M10 commit acknowledgement lost after the document was saved: the saved document is returned; one document, one credit', async () => {
    const oppId = await opportunity();
    state.ackLost = 'followupDoc.create';
    const doc = await generateStandardDoc(oppId, 'NDA');
    const docs = await admin!.followupDoc.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    const after = await ledger('M10 commit ack lost');
    expect(doc).toMatchObject({ kind: 'NDA', contentText: '### generated text' });
    expect(docs).toBe(1);
    expect(after.balance).toBe(GRANT - 1);
  });

  test('M10 commit acknowledgement lost and the saved record cannot be read: the refusal says the save is unconfirmed, not "not saved"; one document, one credit', async () => {
    const oppId = await opportunity();
    state.ackLost = 'followupDoc.create';
    state.fault = 'followupDoc.findFirst';
    expect(await digestOf(() => generateStandardDoc(oppId, 'NDA'))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const docs = await admin!.followupDoc.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    expect(docs).toBe(1);
    expect((await ledger('M10 ack lost, unreadable')).balance).toBe(GRANT - 1);
  });

  test('M6 commit acknowledgement lost after the evaluation was saved: the evaluation is returned; one row, 3 credits', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = EVALUATION_JSON;
    state.ackLost = 'evaluation.create';
    const result = await generateAiEvaluation(oppId);
    const rows = await admin!.evaluation.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    const after = await ledger('M6 commit ack lost');
    expect(result).toMatchObject({ excellence: 4 });
    expect(rows).toBe(1);
    expect(after.balance).toBe(GRANT - 3);
  });

  test('M2 section draft: commit acknowledgement lost after the text was saved: the text is returned; one credit', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    state.ackLost = 'conceptNote.update';
    const result = await generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp');
    const note = await admin!.conceptNote.findUniqueOrThrow({ where: { id: noteId }, select: { content: true } });
    const after = await ledger('M2 section ack lost');
    expect(result).toMatchObject({ text: '### generated text' });
    expect((note.content as Record<string, string>).summary).toBe('### generated text');
    expect(after.balance).toBe(GRANT - 1);
  });

  test('M2 concept note: commit acknowledgement lost after the note was saved: the note is returned; one note, one credit per section', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.ackLost = 'conceptNote.create';
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const notes = await admin!.conceptNote.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    const after = await ledger('M2 concept note ack lost');
    expect(result).toMatchObject({ ok: true, noteId: expect.any(String) });
    expect(notes).toBe(1);
    expect(after.balance).toBe(GRANT - 2);
  });

  test('M9 commit acknowledgement lost after the brief was saved: the saved brief is returned; one credit', async () => {
    state.ackLost = 'meetingBrief.create';
    const result = await generateMeetingBrief({ interactionId: 'ng698-ack', partnerName: 'Partner', callTopic: 'topic' });
    const after = await ledger('M9 commit ack lost');
    expect(result).toMatchObject({ success: true, aiGenerated: true });
    expect(after.balance).toBe(GRANT - 1);
  });

  test('a save that failed and whose refund cannot be written says refund-pending, never refunded (the outcomes stay apart)', async () => {
    const oppId = await opportunity();
    state.fault = 'followupDoc.create';
    state.refundFault = true;
    expect(await digestOf(() => generateStandardDoc(oppId, 'NDA'))).toBe('AI_OUTPUT_NOT_SAVED_REFUND_PENDING');
    expect((await ledger('M10 refund refused')).balance).toBe(GRANT - 1);
  });

  // ── NG-698 2nd review: the save may have committed and the refund cannot be verified. One record,
  // and the sentence never says "not saved" (the digest is the unconfirmed one, not a NOT_SAVED one).

  test('M10: COMMIT acknowledgement lost and the refund cannot be verified: one document, unconfirmed (not "not saved")', async () => {
    const oppId = await opportunity();
    state.ackLost = 'followupDoc.create';
    state.refundCheckAfterAckLost = true;
    expect(await digestOf(() => generateStandardDoc(oppId, 'NDA'))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const docs = await admin!.followupDoc.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    expect(docs).toBe(1);
    expect((await ledger('M10 ack lost, refund unverifiable')).balance).toBe(GRANT - 1);
  });

  test('M6: COMMIT acknowledgement lost and the refund cannot be verified: one evaluation, unconfirmed (not "not saved")', async () => {
    const oppId = await opportunity();
    await withProposal(oppId);
    state.answer = EVALUATION_JSON;
    state.ackLost = 'evaluation.create';
    state.refundCheckAfterAckLost = true;
    expect(await digestOf(() => generateAiEvaluation(oppId))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const rows = await admin!.evaluation.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    expect(rows).toBe(1);
    expect((await ledger('M6 ack lost, refund unverifiable')).balance).toBe(GRANT - 3);
  });

  test('M2 section draft: COMMIT acknowledgement lost and the refund cannot be verified: one text, unconfirmed (not "not saved")', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    state.ackLost = 'conceptNote.update';
    state.refundCheckAfterAckLost = true;
    expect(await digestOf(() => generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp'))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const note = await admin!.conceptNote.findUniqueOrThrow({ where: { id: noteId }, select: { content: true } });
    expect((note.content as Record<string, string>).summary).toBe('### generated text');
    expect((await ledger('M2 section ack lost, refund unverifiable')).balance).toBe(GRANT - 1);
  });

  test('M2 concept note: COMMIT acknowledgement lost and the refund cannot be verified: one note, the unconfirmed digest on the failure', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.ackLost = 'conceptNote.create';
    state.refundCheckAfterAckLost = true;
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const notes = await admin!.conceptNote.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN', digest: 'AI_OUTPUT_SAVE_UNCONFIRMED' });
    expect(notes).toBe(1);
    expect((await ledger('M2 concept note ack lost, refund unverifiable')).balance).toBe(GRANT - 2);
  });

  test('M9: COMMIT acknowledgement lost and the refund cannot be verified: one brief, unconfirmed (not "not persisted")', async () => {
    state.ackLost = 'meetingBrief.create';
    state.refundCheckAfterAckLost = true;
    expect(await digestOf(() => generateMeetingBrief({ interactionId: 'ng698-ack-refund', partnerName: 'Partner', callTopic: 'topic' }))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const briefs = await admin!.meetingBrief.count({ where: { tenantId: state.tenantId } });
    expect(briefs).toBe(1);
    expect((await ledger('M9 ack lost, refund unverifiable')).balance).toBe(GRANT - 1);
  });

  // ── NG-698 2nd review: the save committed, its record cannot be read back (M2 and M9; M10 is above).

  test('M2 section draft: COMMIT acknowledgement lost and the saved text cannot be read back: unconfirmed; one credit', async () => {
    const oppId = await opportunity();
    const noteId = await conceptNote(oppId);
    state.ackLost = 'conceptNote.update';
    state.faultAfterAckLost = 'conceptNote.findFirst';
    expect(await digestOf(() => generateSectionDraft(noteId, 'summary', 'Summary', 100, 'Opp'))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    expect((await ledger('M2 section ack lost, unreadable')).balance).toBe(GRANT - 1);
  });

  test('M2 concept note: COMMIT acknowledgement lost and the saved note cannot be read back: unconfirmed; one note', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.ackLost = 'conceptNote.create';
    state.faultAfterAckLost = 'conceptNote.findFirst';
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const notes = await admin!.conceptNote.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    expect(result).toMatchObject({ ok: false, digest: 'AI_OUTPUT_SAVE_UNCONFIRMED' });
    expect(notes).toBe(1);
    expect((await ledger('M2 concept note ack lost, unreadable')).balance).toBe(GRANT - 2);
  });

  test('M9: COMMIT acknowledgement lost and the saved brief cannot be read back: unconfirmed; one brief, one credit', async () => {
    state.ackLost = 'meetingBrief.create';
    state.faultAfterAckLost = 'meetingBrief.findFirst';
    expect(await digestOf(() => generateMeetingBrief({ interactionId: 'ng698-ack-unread', partnerName: 'Partner', callTopic: 'topic' }))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const briefs = await admin!.meetingBrief.count({ where: { tenantId: state.tenantId } });
    expect(briefs).toBe(1);
    expect((await ledger('M9 ack lost, unreadable')).balance).toBe(GRANT - 1);
  });

  // ── NG-698 review B-3: a throw after the model answered, inside the M2 section guard.

  test('M2 concept note: the figure scan throws after each answer: every section credit goes back', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.figureThrow = true;
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const after = await ledger('M2 concept note figure scan throws');
    expect(result).toMatchObject({ ok: false });
    expect(state.requests).toBe(2);
    expect(after.balance).toBe(GRANT);
  });

  // ── NG-698 K-1: a template brief holds no reservation, so its COMMIT acknowledgement loss is answered
  // from the database: the saved values mean saved; old values or no row mean rolled back.

  test('M9 template brief: COMMIT acknowledgement lost after the new row was saved: the saved brief is returned; no credit moves', async () => {
    state.answer = '';
    state.ackLost = 'meetingBrief.create';
    const result = await generateMeetingBrief({ interactionId: 'ng698-tpl-new', partnerName: 'Partner', callTopic: 'topic' });
    const after = await ledger('M9 template, ack lost, new row');
    const rows = await admin!.meetingBrief.count({ where: { tenantId: state.tenantId } });
    expect(result).toMatchObject({ success: true, aiGenerated: false });
    expect(rows).toBe(1);
    expect(after.balance).toBe(GRANT);
  });

  test('M9 template brief over an existing brief: COMMIT acknowledgement lost after the update: the new values are returned', async () => {
    expect(await generateMeetingBrief({ interactionId: 'ng698-tpl-upd', partnerName: 'Partner', callTopic: 'topic' })).toMatchObject({ success: true });
    state.answer = '';
    state.ackLost = 'meetingBrief.update';
    const result = await generateMeetingBrief({ interactionId: 'ng698-tpl-upd', partnerName: 'Partner 2', callTopic: 'topic' });
    const after = await ledger('M9 template update, ack lost');
    const rows = await admin!.meetingBrief.findMany({ where: { tenantId: state.tenantId }, select: { partnerName: true } });
    expect(result).toMatchObject({ success: true, aiGenerated: false, brief: { partnerName: 'Partner 2' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.partnerName).toBe('Partner 2');
    expect(after.balance).toBe(GRANT - 1);
  });

  test('M9 template brief over an existing brief: the update is rolled back: BRIEF_NOT_PERSISTED and the old row stays', async () => {
    expect(await generateMeetingBrief({ interactionId: 'ng698-tpl-back', partnerName: 'Partner', callTopic: 'topic' })).toMatchObject({ success: true });
    state.answer = '';
    state.fault = 'meetingBrief.update';
    const result = await generateMeetingBrief({ interactionId: 'ng698-tpl-back', partnerName: 'Partner 2', callTopic: 'topic' });
    const row = await admin!.meetingBrief.findFirstOrThrow({ where: { tenantId: state.tenantId }, select: { partnerName: true, content: true } });
    expect(result).toMatchObject({ success: false, error: 'BRIEF_NOT_PERSISTED' });
    expect(row.partnerName).toBe('Partner');
    expect(row.content).toBe('### generated text');
  });

  test('M9 template brief: every write ran but the COMMIT was refused: BRIEF_NOT_PERSISTED, no row', async () => {
    state.answer = '';
    state.commitRefused = 'meetingBrief.create';
    const result = await generateMeetingBrief({ interactionId: 'ng698-tpl-refused', partnerName: 'Partner', callTopic: 'topic' });
    expect(result).toMatchObject({ success: false, error: 'BRIEF_NOT_PERSISTED' });
    expect(await admin!.meetingBrief.count({ where: { tenantId: state.tenantId } })).toBe(0);
  });

  test('M9 template brief over an existing brief: every write ran but the COMMIT was refused: BRIEF_NOT_PERSISTED and the old row stays', async () => {
    expect(await generateMeetingBrief({ interactionId: 'ng698-tpl-refused-upd', partnerName: 'Partner', callTopic: 'topic' })).toMatchObject({ success: true });
    state.answer = '';
    state.commitRefused = 'meetingBrief.update';
    const result = await generateMeetingBrief({ interactionId: 'ng698-tpl-refused-upd', partnerName: 'Partner 2', callTopic: 'topic' });
    const row = await admin!.meetingBrief.findFirstOrThrow({ where: { tenantId: state.tenantId }, select: { partnerName: true, content: true } });
    expect(result).toMatchObject({ success: false, error: 'BRIEF_NOT_PERSISTED' });
    expect(row).toEqual({ partnerName: 'Partner', content: '### generated text' });
  });

  test('M9 template brief: COMMIT acknowledgement lost and the saved brief cannot be read back: unconfirmed, one brief', async () => {
    state.answer = '';
    state.ackLost = 'meetingBrief.create';
    state.faultAfterAckLost = 'meetingBrief.findFirst';
    expect(await digestOf(() => generateMeetingBrief({ interactionId: 'ng698-tpl-unread', partnerName: 'Partner', callTopic: 'topic' }))).toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    const briefs = await admin!.meetingBrief.count({ where: { tenantId: state.tenantId } });
    expect(briefs).toBe(1);
  });

  // ── NG-698 K-2: a refunded reservation proves the transaction did not commit; the original error stands.

  test('M2 concept note: COMMIT not acknowledged, one refund written and the other refused: not "unconfirmed"', async () => {
    const oppId = await opportunity();
    const templateId = await twoSectionTemplate();
    state.commitRefused = 'conceptNote.create';
    state.refundFaultFrom = 1;
    const result = await generateConceptNoteDraft(oppId, templateId, {});
    const notes = await admin!.conceptNote.count({ where: { tenantId: state.tenantId, opportunityId: oppId } });
    const after = await ledger('M2 concept note commit refused, refunds split');
    expect(result).toMatchObject({ ok: false });
    expect((result as { digest?: string }).digest).not.toBe('AI_OUTPUT_SAVE_UNCONFIRMED');
    expect(notes).toBe(0);
    expect(after.balance).toBe(GRANT - 1);
  });
});
