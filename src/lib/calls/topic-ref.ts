import type { Prisma } from '@prisma/client';

/**
 * NG-417 K3-4 — `Opportunity.topicId` holds a Topic.id or the portal identifier a user copied into
 * the pipeline form. The form used to keep the text as typed (only trimmed), so
 * "horizon-cl5-2026-d4-01" never matched the topic "HORIZON-CL5-2026-D4-01": the G0 score lost its
 * topic and a call change never reached the opportunity. Writers store the topic's own spelling;
 * readers ({@link findTopicByRef}, the call-change fan-out) also match case-insensitively, which
 * covers rows written before this change.
 */

/** Trimmed text, or null when nothing was typed. */
export function normalizeTopicRef(raw: string | null | undefined): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return v === '' ? null : v;
}

type TopicFinder<S extends Prisma.TopicSelect> = {
  topic: {
    findUnique(args: { where: Prisma.TopicWhereUniqueInput; select: S }): Promise<unknown>;
    findFirst(args: { where: Prisma.TopicWhereInput; select: S; orderBy: Prisma.TopicOrderByWithRelationInput }): Promise<unknown>;
  };
};

/**
 * The topic a reference names: by id, then by exact identifier, then by identifier in any case
 * (the lowest identifier wins if two differ only in case, so the pick is stable).
 */
export async function findTopicByRef<S extends Prisma.TopicSelect>(
  client: TopicFinder<S>,
  ref: string,
  select: S
): Promise<Prisma.TopicGetPayload<{ select: S }> | null> {
  const found =
    (await client.topic.findUnique({ where: { id: ref }, select })) ??
    (await client.topic.findUnique({ where: { identifier: ref }, select })) ??
    (await client.topic.findFirst({
      where: { identifier: { equals: ref, mode: 'insensitive' } },
      select,
      orderBy: { identifier: 'asc' },
    }));
  return (found as Prisma.TopicGetPayload<{ select: S }> | null) ?? null;
}

/**
 * What the pipeline stores for a typed reference: the topic's own identifier when one matches in
 * any case (a Topic.id stays as given), else the trimmed text (a call not synced yet).
 */
export async function canonicalTopicRef(
  client: TopicFinder<{ id: true; identifier: true }>,
  raw: string | null | undefined
): Promise<string | null> {
  const ref = normalizeTopicRef(raw);
  if (!ref) return null;
  const topic = await findTopicByRef(client, ref, { id: true, identifier: true });
  if (!topic) return ref;
  return topic.id === ref ? ref : topic.identifier;
}
