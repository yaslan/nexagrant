import { describe, expect, test, vi } from 'vitest';

// NG-628 Faz B: M0:call-summary is pending the owner's approval, so the gate is closed by default.
// The generation tests below exercise the path behind the gate, so they run with it open; the test
// "POST with the gate closed" checks the closed side with the real gate restored to closed.
const summaryGate = vi.hoisted(() => ({ enabled: true }));
vi.mock('@/lib/calls/call-summary-gate', () => ({ callSummaryEnabled: () => summaryGate.enabled }));
import type { LlmCompletion, LlmGenerateOptions } from '@/lib/llm';
import type { TenantTx } from '@/lib/db';
import type { TenantScope } from '@/lib/tenant';
import type { CallDocumentView } from '@/core/contracts/call-detail';
import { ModuleAccessError } from '@/lib/modules/access';
import {
  getDetail,
  getDocuments,
  getSummary,
  postDocuments,
  postSummary,
  type CallDetailApiDeps,
  type CallTopicRecord,
} from '@/lib/calls/call-detail-api';

/** NG-47: the call detail API — who may read/write, validation, and the CallDetailData shape. */

const topic: CallTopicRecord = {
  id: 'topic1',
  identifier: 'HORIZON-CL5-2027-D3-01',
  title: 'Next-generation storage',
  description: 'Scope ...',
  sourceUrl: null,
  deadlines: [{ stage: 1, at: '2026-12-10T16:00:00Z', tz: 'Europe/Brussels' }],
  nextDeadlineAt: new Date('2026-12-10T16:00:00Z'),
};

const doc: CallDocumentView = {
  id: 'd1',
  name: 'Call text',
  kind: 'CALL_TEXT',
  sourceUrl: 'https://ec.europa.eu/a.pdf',
  storageUrl: null,
  retrievedAt: '2026-11-30T08:00:00.000Z',
};

function scope(over: Partial<TenantScope> = {}): TenantScope {
  return { tenantId: 'ten1', userId: 'u1', role: 'MEMBER', workspaceIds: [], isPlatformAdmin: false, ...over } as TenantScope;
}

function deps(over: Partial<CallDetailApiDeps> & { summaryRow?: Record<string, unknown> | null } = {}) {
  const log = { writes: [] as string[], generate: [] as LlmGenerateOptions[], scopes: [] as Array<{ write?: boolean } | undefined> };
  const row = over.summaryRow ?? null;
  const d: CallDetailApiDeps = {
    requireScope: async (opts) => {
      log.scopes.push(opts);
      return { ok: true, scope: scope() };
    },
    findTopic: async (id) => (id === topic.id || id === topic.identifier ? topic : null),
    listDocuments: async () => [doc],
    recordDocuments: async (_topicId, docs) => {
      log.writes.push(...docs.map((x) => x.sourceUrl));
      return [doc];
    },
    inTenant: async <T,>(_tenantId: string, fn: (tx: TenantTx) => Promise<T>) =>
      fn({
        // The reservation (lock, balance, one usage debit) runs against this ledger; balance 10 covers it.
        $executeRaw: async () => 0,
        creditLedger: {
          aggregate: async () => ({ _sum: { delta: 10 } }),
          create: async () => ({}),
          findFirst: async () => null,
        },
        callAiSummary: {
          findUnique: async () => row,
          upsert: async (a: { create: Record<string, unknown> }) => ({ id: 's1', ...a.create }),
        },
      } as unknown as TenantTx),
    generate: async (o) => {
      log.generate.push(o);
      return { text: 'Özet', inputTokens: 1, outputTokens: 1, credits: 1, provider: 'anthropic', model: 'claude-sonnet-5', stopReason: 'end_turn' } as LlmCompletion;
    },
    assertModule: async () => ({ allowed: true }),
    defaultLocale: async () => 'tr',
    now: () => new Date('2026-11-30T09:00:00Z'),
    ...over,
  };
  return { d, log };
}

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);

describe('GET /api/topics/[identifier]/documents', () => {
  test('a tenant member reads the list, by identifier or by id', async () => {
    const { d } = deps();
    for (const id of [topic.identifier, topic.id]) {
      const res = await getDocuments(id, d);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ topicIdentifier: topic.identifier, documents: [doc] });
    }
  });

  test('no session: the scope response is returned as is', async () => {
    const { d } = deps({ requireScope: async () => ({ ok: false, response: new Response(null, { status: 401 }) }) });
    expect((await getDocuments(topic.identifier, d)).status).toBe(401);
  });

  test('an unknown topic is 404', async () => {
    const { d } = deps();
    expect((await getDocuments('NOPE', d)).status).toBe(404);
  });
});

describe('POST /api/topics/[identifier]/documents', () => {
  const body = JSON.stringify({ documents: [{ name: 'Call text', kind: 'CALL_TEXT', sourceUrl: 'https://ec.europa.eu/a.pdf', retrievedAt: '2026-11-30T08:00:00Z' }] });

  test('a tenant user cannot write to the shared archive (403), nothing is written', async () => {
    const { d, log } = deps();
    const res = await postDocuments(req('/x', { method: 'POST', body }), topic.identifier, d);
    expect(res.status).toBe(403);
    expect(log.writes).toEqual([]);
  });

  test('a platform admin writes; the scope is asked as a write', async () => {
    const { d, log } = deps({ requireScope: async () => ({ ok: true, scope: scope({ isPlatformAdmin: true }) }) });
    const res = await postDocuments(req('/x', { method: 'POST', body }), topic.identifier, d);
    expect(res.status).toBe(200);
    expect(log.writes).toEqual(['https://ec.europa.eu/a.pdf']);
  });

  test('an http address is refused with 400', async () => {
    const { d, log } = deps({ requireScope: async () => ({ ok: true, scope: scope({ isPlatformAdmin: true }) }) });
    const bad = body.replace('https://', 'http://');
    const res = await postDocuments(req('/x', { method: 'POST', body: bad }), topic.identifier, d);
    expect(res.status).toBe(400);
    expect(log.writes).toEqual([]);
  });
});

describe('summary', () => {
  test('GET with no stored summary answers summary: null', async () => {
    const { d } = deps();
    const res = await getSummary(req('/x'), topic.identifier, d);
    expect(await res.json()).toEqual({ topicIdentifier: topic.identifier, summary: null });
  });

  test('GET rejects a locale outside tr|en', async () => {
    const { d } = deps();
    expect((await getSummary(req('/x?locale=de'), topic.identifier, d)).status).toBe(400);
  });

  test('POST is a tenant write, books M0:call-summary, returns the DRAFT view and the credits', async () => {
    const { d, log } = deps();
    const res = await postSummary(req('/x?locale=en', { method: 'POST' }), topic.identifier, d);
    expect(res.status).toBe(200);
    expect(log.scopes).toEqual([{ write: true }]);
    expect(log.generate[0]).toMatchObject({ module: 'M0', purpose: 'call-summary-attempt', creditsReserved: true, tenantId: 'ten1', userId: 'u1' });
    const json = await res.json();
    expect(json.credits).toBe(1);
    expect(json.summary).toMatchObject({ label: 'DRAFT', text: 'Özet', modelVersion: 'claude-sonnet-5', locale: 'en', stale: false, source: `SEDIA ${topic.identifier}` });
  });

  test('POST without credit answers 402 NO_CREDITS', async () => {
    const { d } = deps({
      generate: async () => {
        throw new Error('Insufficient AI credits. Please purchase more credits or upgrade your plan.');
      },
    });
    const res = await postSummary(req('/x', { method: 'POST' }), topic.identifier, d);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'NO_CREDITS' });
  });

  test('POST is refused with 403 when M0 is off: no credit, no model call', async () => {
    const seen: string[] = [];
    const { d, log } = deps({
      assertModule: async (id) => {
        seen.push(id);
        throw new ModuleAccessError('M0', 'OFF', 'MODULE_OFF');
      },
    });
    const res = await postSummary(req('/x?locale=en', { method: 'POST' }), topic.identifier, d);
    expect(seen).toEqual(['M0']);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden', code: 'MODULE_OFF', module: 'M0' });
    expect(log.generate).toEqual([]);
  });

  test('POST with the M0:call-summary price pending: 409, no topic read, no model call, no credit', async () => {
    summaryGate.enabled = false;
    try {
      const { d, log } = deps();
      const res = await postSummary(req('/x?locale=en', { method: 'POST' }), topic.identifier, d);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'ai_summary_disabled', code: 'PENDING_OWNER_APPROVAL' });
      expect(log.generate).toEqual([]);
      expect(log.writes).toEqual([]);
    } finally {
      summaryGate.enabled = true;
    }
  });

  test('POST is refused with 403 when the plan does not cover M0 (module on, plan refusal)', async () => {
    const { d, log } = deps({
      assertModule: async () => {
        throw new ModuleAccessError('M0', 'ON', 'PLAN_UPGRADE_REQUIRED');
      },
    });
    const res = await postSummary(req('/x', { method: 'POST' }), topic.identifier, d);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PLAN_UPGRADE_REQUIRED' });
    expect(log.generate).toEqual([]);
  });

  test('POST with M0 on and the plan covering it reaches the model (200)', async () => {
    const { d, log } = deps({ assertModule: async () => ({ allowed: true }) });
    const res = await postSummary(req('/x', { method: 'POST' }), topic.identifier, d);
    expect(res.status).toBe(200);
    expect(log.generate).toHaveLength(1);
  });

  test('POST with an empty model answer is 502 and stores nothing', async () => {
    const { d } = deps({
      generate: async () => ({ text: ' ', inputTokens: 1, outputTokens: 0, credits: 1, provider: 'a', model: 'm', stopReason: 'end_turn' }) as LlmCompletion,
    });
    expect((await postSummary(req('/x', { method: 'POST' }), topic.identifier, d)).status).toBe(502);
  });
});

describe('GET /api/topics/[identifier]/detail', () => {
  test('returns CallDetailData: documents, summary and the prep warning computed from deadline + tz', async () => {
    const { d } = deps();
    const res = await getDetail(req('/x'), topic.identifier, d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      topicIdentifier: topic.identifier,
      documents: [doc],
      aiSummary: null,
      prepWarning: {
        reason: 'SHORT_PREPARATION',
        daysLeft: 10,
        thresholdDays: 60,
        deadlineAt: '2026-12-10T16:00:00.000Z',
        deadlineTz: 'Europe/Brussels',
        stage: 1,
      },
    });
  });

  test('a far deadline gives prepWarning: null', async () => {
    const far = { ...topic, deadlines: [{ stage: 1, at: '2027-09-15T15:00:00Z', tz: 'Europe/Brussels' }], nextDeadlineAt: null };
    const { d } = deps({ findTopic: async () => far });
    expect((await (await getDetail(req('/x'), topic.identifier, d)).json()).prepWarning).toBeNull();
  });
});
