/**
 * NG-48 K2-1 (TR ajans yolu): `persistAgencyRun` logs a tracked topic change in the same topic
 * write and carries it once to the linked opportunities; an unchanged topic logs nothing.
 *
 * Mutants this file must turn red: M16 (no change entry appended with the topic write), M17 (no
 * `carryCallChanges` call). The store is in memory; only the write shape and the hand-off are
 * observed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const store = vi.hoisted(() => ({
  topics: new Map<string, Record<string, unknown>>(),
  calls: new Map<string, Record<string, unknown>>(),
  carry: vi.fn(async (..._args: unknown[]) => null),
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    // NG-417 K3-5: the change entry is appended in SQL inside a transaction with the topic write.
    $executeRaw: vi.fn(async (_sql: TemplateStringsArray, json: string, max: number, topicId: string) => {
      for (const [identifier, row] of store.topics) {
        if (row.id === topicId) {
          const log = Array.isArray(row.changeLog) ? (row.changeLog as unknown[]) : [];
          store.topics.set(identifier, { ...row, changeLog: [...log, JSON.parse(json)].slice(-max) });
          return 1;
        }
      }
      return 0;
    }),
    $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
    rawFetch: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    },
    programme: { upsert: vi.fn(async () => ({})) },
    call: {
      findUnique: vi.fn(async ({ where }: { where: { callIdentifier: string } }) => store.calls.get(where.callIdentifier) ?? null),
      upsert: vi.fn(async ({ where }: { where: { callIdentifier: string } }) => {
        const row = { id: `call-${where.callIdentifier}` };
        store.calls.set(where.callIdentifier, row);
        return row;
      }),
    },
    topic: {
      findUnique: vi.fn(async ({ where }: { where: { identifier: string } }) => store.topics.get(where.identifier) ?? null),
      upsert: vi.fn(
        async ({
          where,
          update,
          create,
        }: {
          where: { identifier: string };
          update: Record<string, unknown>;
          create: Record<string, unknown>;
        }) => {
          const current = store.topics.get(where.identifier);
          const row = current
            ? { ...current, ...update }
            : { id: `topic-${store.topics.size + 1}`, ...create };
          store.topics.set(where.identifier, row);
          return row;
        },
      ),
    },
  },
}));

vi.mock('@/lib/observability/system-alert', () => ({
  recordAlert: vi.fn(async () => ({ status: 'recorded' })),
}));

vi.mock('@/lib/calls/call-changes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/calls/call-changes')>();
  return { ...actual, carryCallChanges: store.carry };
});

import { prisma } from '@/lib/db';
import { persistAgencyRun, type AgencyRunSummary } from '../tr-agency-calls';

const FX = path.join(__dirname, 'fixtures', 'tr-agency');
const load = (name: string): AgencyRunSummary =>
  JSON.parse(readFileSync(path.join(FX, name), 'utf-8')) as AgencyRunSummary;

const TOPIC_IDENTIFIER = 'ISTKA:İSTKA/2026/YEG#1';

beforeEach(() => {
  store.topics.clear();
  store.calls.clear();
  store.carry.mockClear();
  vi.mocked(prisma.topic.upsert).mockClear();
});

describe('persistAgencyRun: call change log and fan-out (NG-48 K2-1, TR ajans)', () => {
  it('a moved deadline is logged with its field and zone, and carried once as one event', async () => {
    const first = load('run-istka.json');
    await persistAgencyRun(first);
    store.carry.mockClear();

    const moved = structuredClone(first);
    moved.calls[0]!.deadlineAt = '2026-12-09T20:59:00+00:00';
    await persistAgencyRun(moved);

    const log = store.topics.get(TOPIC_IDENTIFIER)!.changeLog as Array<{
      id: string;
      tz: string;
      fields: Array<{ field: string }>;
    }>;
    const last = log.at(-1)!;
    expect(last.fields.map((f) => f.field)).toEqual(['deadlines']);
    expect(last.tz).toBe('Europe/Istanbul');

    expect(store.carry).toHaveBeenCalledTimes(1);
    const events = store.carry.mock.calls[0]![0] as Array<Record<string, unknown>>;
    expect(events).toEqual([
      expect.objectContaining({ identifier: TOPIC_IDENTIFIER, fields: ['deadlines'], changeId: last.id }),
    ]);
  });

  it('an unchanged topic writes no change log and carries no event', async () => {
    const run = load('run-istka.json');
    await persistAgencyRun(run);
    vi.mocked(prisma.topic.upsert).mockClear();
    store.carry.mockClear();

    await persistAgencyRun(run);

    const update = vi.mocked(prisma.topic.upsert).mock.calls[0]![0].update as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(update, 'changeLog')).toBe(false);
    expect(store.topics.get(TOPIC_IDENTIFIER)!.changeLog).toBeUndefined();
    expect(store.carry).toHaveBeenCalledTimes(1);
    expect(store.carry.mock.calls[0]![0]).toEqual([]);
  });
});
