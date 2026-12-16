import { NextResponse } from 'next/server';

import { bulkContactExportRefusal } from '@/lib/contact-log/export-guard';

/**
 * GET /api/contact-log/export — refused for every request, with or without a query string.
 * ContactLog rows name people, and no bulk export of them exists (NG-56, spec §17.3). The
 * refusal carries no rows, counts or identifiers.
 */
// The request is not read: no query string changes the answer.
export async function GET(_request?: Request) {
  // The status is a literal here: the API error-body guard (tests/api/api-error-body-guard.test.ts)
  // reads each route file and needs to see that a non-5xx status is set in the file itself.
  const refusal = bulkContactExportRefusal();
  return NextResponse.json(refusal.body, {
    status: 403,
    headers: { 'Cache-Control': 'no-store' },
  });
}
