import { getDocuments, postDocuments } from '@/lib/calls/call-detail-api';
import { callDetailDeps } from '@/lib/calls/call-detail-deps';

import { refuseForeignOrigin } from '@/lib/request-origin';
type Ctx = { params: Promise<{ identifier: string }> };

/** Call document archive of one topic: name, kind, source address, retrieval date (NG-47). */
export async function GET(_req: Request, { params }: Ctx) {
  return getDocuments((await params).identifier, callDetailDeps);
}

/** Record documents (idempotent on topic + source address). Platform admins only: the archive is shared. */
export async function POST(req: Request, { params }: Ctx) {
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  return postDocuments(req, (await params).identifier, callDetailDeps);
}
