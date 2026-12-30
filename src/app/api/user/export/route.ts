import { NextResponse } from 'next/server';
import { internalError } from '@/lib/api-error';
import { exportUserData } from '@/actions/user/export-data';
import { refuseForeignOrigin } from '@/lib/request-origin';

/**
 * POST /api/user/export — KVKK md.11 / GDPR art.20 data portability.
 * Returns the signed-in subject's data as a downloadable JSON document.
 */
export async function POST(req: Request) {
  const foreignRefusal = refuseForeignOrigin(req);
  if (foreignRefusal) return foreignRefusal;
  const result = await exportUserData();

  if (!result.success || !result.data) {
    if (result.error === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    return internalError({ error: 'export_failed' });
  }

  const filename = `nexagrant-data-export-${new Date().toISOString().split('T')[0]}.json`;

  return new NextResponse(JSON.stringify(result.data, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
