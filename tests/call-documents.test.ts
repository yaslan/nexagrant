import { describe, expect, test } from 'vitest';
import {
  CallDocumentBatchSchema,
  CallDocumentInputSchema,
  listCallDocuments,
  recordCallDocuments,
  toCallDocumentView,
} from '@/lib/calls/call-documents';

/** NG-47: the call document archive — validation, the view shape, idempotent writes. */

type Row = {
  id: string;
  topicId: string;
  name: string;
  kind: string;
  sourceUrl: string;
  storageUrl: string | null;
  contentHash: string | null;
  retrievedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

/** An in-memory stand-in for prisma.callDocument with the unique (topicId, sourceUrl). */
function fakeDb() {
  const rows: Row[] = [];
  let n = 0;
  const callDocument = {
    async findMany(args: { where: { topicId: string } }) {
      return rows
        .filter((r) => r.topicId === args.where.topicId)
        .sort((a, b) => b.retrievedAt.getTime() - a.retrievedAt.getTime() || a.name.localeCompare(b.name));
    },
    async upsert(args: {
      where: { topicId_sourceUrl: { topicId: string; sourceUrl: string } };
      create: Omit<Row, 'id' | 'createdAt' | 'updatedAt'>;
      update: Partial<Row>;
    }) {
      const { topicId, sourceUrl } = args.where.topicId_sourceUrl;
      const hit = rows.find((r) => r.topicId === topicId && r.sourceUrl === sourceUrl);
      if (hit) {
        Object.assign(hit, args.update, { updatedAt: new Date() });
        return hit;
      }
      const row: Row = { id: `doc${++n}`, createdAt: new Date(), updatedAt: new Date(), ...args.create };
      rows.push(row);
      return row;
    },
  };
  return { rows, db: { callDocument } as unknown as Parameters<typeof listCallDocuments>[0] };
}

const base = {
  name: 'Work programme 2026-2027 — Cluster 5',
  kind: 'WORK_PROGRAMME',
  sourceUrl: 'https://ec.europa.eu/info/funding-tenders/opportunities/docs/wp-cl5.pdf',
  retrievedAt: '2026-11-30T08:00:00Z',
};

describe('CallDocumentInputSchema', () => {
  test('accepts a complete document and turns retrievedAt into a Date', () => {
    const parsed = CallDocumentInputSchema.parse(base);
    expect(parsed.retrievedAt).toEqual(new Date('2026-11-30T08:00:00Z'));
  });

  test.each([
    ['an http address', { ...base, sourceUrl: 'http://example.org/a.pdf' }],
    ['a javascript: address', { ...base, sourceUrl: 'javascript:alert(1)' }],
    ['an unknown kind', { ...base, kind: 'BROCHURE' }],
    ['an empty name', { ...base, name: '  ' }],
    ['no retrieval date', { ...base, retrievedAt: undefined }],
    ['a malformed content hash', { ...base, contentHash: 'md5:abc' }],
  ])('rejects %s', (_label, input) => {
    expect(CallDocumentInputSchema.safeParse(input).success).toBe(false);
  });

  test('a batch holds 1 to 50 documents', () => {
    expect(CallDocumentBatchSchema.safeParse({ documents: [] }).success).toBe(false);
    expect(CallDocumentBatchSchema.safeParse({ documents: Array(51).fill(base) }).success).toBe(false);
    expect(CallDocumentBatchSchema.safeParse({ documents: [base] }).success).toBe(true);
  });
});

describe('recordCallDocuments', () => {
  test('lists name, kind, source address and retrieval date for each document', async () => {
    const { db } = fakeDb();
    const list = await recordCallDocuments(db, 't1', [CallDocumentInputSchema.parse(base)]);
    expect(list).toEqual([
      {
        id: 'doc1',
        name: base.name,
        kind: 'WORK_PROGRAMME',
        sourceUrl: base.sourceUrl,
        storageUrl: null,
        retrievedAt: '2026-11-30T08:00:00.000Z',
      },
    ]);
  });

  test('taking the same document again updates it instead of adding a row (idempotent)', async () => {
    const { db, rows } = fakeDb();
    await recordCallDocuments(db, 't1', [CallDocumentInputSchema.parse(base)]);
    const again = await recordCallDocuments(db, 't1', [
      CallDocumentInputSchema.parse({ ...base, retrievedAt: '2026-12-01T08:00:00Z', name: 'WP CL5 (v2)' }),
    ]);
    expect(rows).toHaveLength(1);
    expect(again[0]).toMatchObject({ name: 'WP CL5 (v2)', retrievedAt: '2026-12-01T08:00:00.000Z' });
  });

  test('duplicates inside one batch collapse to the last one', async () => {
    const { db, rows } = fakeDb();
    await recordCallDocuments(db, 't1', [
      CallDocumentInputSchema.parse({ ...base, name: 'first' }),
      CallDocumentInputSchema.parse({ ...base, name: 'last' }),
    ]);
    expect(rows.map((r) => r.name)).toEqual(['last']);
  });

  test('documents of another topic are not listed', async () => {
    const { db } = fakeDb();
    await recordCallDocuments(db, 't1', [CallDocumentInputSchema.parse(base)]);
    expect(await listCallDocuments(db, 't2')).toEqual([]);
  });

  test('newest retrieval first', async () => {
    const { db } = fakeDb();
    const list = await recordCallDocuments(db, 't1', [
      CallDocumentInputSchema.parse({ ...base, name: 'old', sourceUrl: 'https://x.eu/old.pdf', retrievedAt: '2026-10-01T00:00:00Z' }),
      CallDocumentInputSchema.parse({ ...base, name: 'new', sourceUrl: 'https://x.eu/new.pdf', retrievedAt: '2026-11-01T00:00:00Z' }),
    ]);
    expect(list.map((d) => d.name)).toEqual(['new', 'old']);
  });
});

describe('toCallDocumentView', () => {
  test('a kind outside the list reads as OTHER', () => {
    const view = toCallDocumentView({
      id: 'd', topicId: 't', name: 'n', kind: 'RETIRED', sourceUrl: 'https://x.eu/a', storageUrl: null,
      contentHash: null, retrievedAt: new Date('2026-01-01T00:00:00Z'), createdAt: new Date(), updatedAt: new Date(),
    });
    expect(view.kind).toBe('OTHER');
  });
});
