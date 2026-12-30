import { getSummary, postSummary } from '@/lib/calls/call-detail-api';
import { callDetailDeps } from '@/lib/calls/call-detail-deps';

import { refuseForeignOrigin } from '@/lib/request-origin';
type Ctx = { params: Promise<{ identifier: string }> };

/** The stored draft AI summary for this tenant and locale (`?locale=tr|en`), or null (NG-47). */
export async function GET(req: Request, { params }: Ctx) {
  return getSummary(req, (await params).identifier, callDetailDeps);
}

/** Generate the draft summary through src/lib/llm.ts (1 credit, M0:call-summary) and store it. */
export async function POST(req: Request, { params }: Ctx) {
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  return postSummary(req, (await params).identifier, callDetailDeps);
}
