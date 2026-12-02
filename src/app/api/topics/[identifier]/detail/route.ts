import { getDetail } from '@/lib/calls/call-detail-api';
import { callDetailDeps } from '@/lib/calls/call-detail-deps';

type Ctx = { params: Promise<{ identifier: string }> };

/** CallDetailData (src/core/contracts/call-detail.ts): documents, draft summary, prep warning (NG-47). */
export async function GET(req: Request, { params }: Ctx) {
  return getDetail(req, (await params).identifier, callDetailDeps);
}
