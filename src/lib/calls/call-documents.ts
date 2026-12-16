/**
 * Call document archive (NG-47 / BE-06; şartname §5 "Çağrı belgeleri arşivlenir", §4 call_document).
 *
 * CallDocument is shared public data, like Topic: one row per (topic, source address), no tenantId,
 * RLS disabled (scripts/rls-models.ts SYSTEM_WIDE). Writing is idempotent: the same document taken
 * again updates its name, kind, archived copy and retrieval time instead of adding a second row,
 * so a K1 re-run or a retried admin POST never duplicates the list.
 */
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@prisma/client';
import { CALL_DOCUMENT_KINDS, type CallDocumentKind, type CallDocumentView } from '@/core/contracts/call-detail';

/** Only https: an archived address is shown to users as a link (DB CHECK says the same). */
const httpsUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((u) => u.startsWith('https://'), { message: 'must be an https:// address' });

export const CallDocumentInputSchema = z.object({
  name: z.string().trim().min(1).max(300),
  kind: z.enum(CALL_DOCUMENT_KINDS),
  sourceUrl: httpsUrl,
  storageUrl: httpsUrl.nullish(),
  contentHash: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullish(),
  retrievedAt: z.coerce.date(),
});
export type CallDocumentInput = z.infer<typeof CallDocumentInputSchema>;

/** At most this many documents in one write: a topic publishes a handful, not hundreds. */
export const MAX_DOCUMENTS_PER_WRITE = 50;

export const CallDocumentBatchSchema = z.object({
  documents: z.array(CallDocumentInputSchema).min(1).max(MAX_DOCUMENTS_PER_WRITE),
});

type CallDocumentRow = Prisma.CallDocumentGetPayload<object>;

function isKind(value: string): value is CallDocumentKind {
  return (CALL_DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function toCallDocumentView(row: CallDocumentRow): CallDocumentView {
  return {
    id: row.id,
    name: row.name,
    // The DB CHECK keeps kind inside the list; OTHER covers a value written before a kind was retired.
    kind: isKind(row.kind) ? row.kind : 'OTHER',
    sourceUrl: row.sourceUrl,
    storageUrl: row.storageUrl,
    retrievedAt: row.retrievedAt.toISOString(),
  };
}

type Db = Pick<PrismaClient, 'callDocument'>;

/** Newest retrieval first, then by name, so the list is stable between reads. */
export async function listCallDocuments(db: Db, topicId: string): Promise<CallDocumentView[]> {
  const rows = await db.callDocument.findMany({
    where: { topicId },
    orderBy: [{ retrievedAt: 'desc' }, { name: 'asc' }],
  });
  return rows.map(toCallDocumentView);
}

/**
 * Upsert each document on (topicId, sourceUrl). Duplicate source addresses inside one batch
 * collapse to the last one, so the batch cannot fight itself. Returns the topic's whole list.
 */
export async function recordCallDocuments(
  db: Db,
  topicId: string,
  documents: readonly CallDocumentInput[],
): Promise<CallDocumentView[]> {
  const bySource = new Map<string, CallDocumentInput>();
  for (const doc of documents) bySource.set(doc.sourceUrl, doc);

  for (const doc of bySource.values()) {
    const fields = {
      name: doc.name,
      kind: doc.kind,
      storageUrl: doc.storageUrl ?? null,
      contentHash: doc.contentHash ?? null,
      retrievedAt: doc.retrievedAt,
    };
    await db.callDocument.upsert({
      where: { topicId_sourceUrl: { topicId, sourceUrl: doc.sourceUrl } },
      create: { topicId, sourceUrl: doc.sourceUrl, ...fields },
      update: fields,
    });
  }
  return listCallDocuments(db, topicId);
}
