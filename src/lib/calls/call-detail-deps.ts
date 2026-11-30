/**
 * The real collaborators of src/lib/calls/call-detail-api.ts, wired once for the three routes.
 * Topic and CallDocument are shared public tables (no tenantId, RLS disabled), read with `prisma`;
 * CallAiSummary is tenant data and goes through `withTenant` only.
 */
import { prisma, withTenant } from '@/lib/db';
import { requireTenantApi } from '@/lib/tenant';
import { assertModuleAccess } from '@/lib/modules/access';
import { promptLocale } from '@/lib/ai/prompts/locale';
import { listCallDocuments, recordCallDocuments } from '@/lib/calls/call-documents';
import type { CallDetailApiDeps } from '@/lib/calls/call-detail-api';

export const callDetailDeps: CallDetailApiDeps = {
  requireScope: (opts) => requireTenantApi(opts),
  findTopic: (idOrIdentifier) =>
    prisma.topic.findFirst({
      where: { OR: [{ id: idOrIdentifier }, { identifier: idOrIdentifier }] },
      select: {
        id: true,
        identifier: true,
        title: true,
        description: true,
        sourceUrl: true,
        deadlines: true,
        nextDeadlineAt: true,
      },
    }),
  listDocuments: (topicId) => listCallDocuments(prisma, topicId),
  recordDocuments: (topicId, docs) => recordCallDocuments(prisma, topicId, docs),
  inTenant: (tenantId, fn) => withTenant(tenantId, fn),
  assertModule: (moduleId) => assertModuleAccess(moduleId),
  defaultLocale: promptLocale,
  now: () => new Date(),
};
