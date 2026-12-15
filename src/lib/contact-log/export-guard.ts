/**
 * NG-56 (BE-15, spec §17.3) — bulk export of contact-log rows is refused.
 *
 * A contact log names people and what was said to them. A file of every row, from any query
 * string, would move person data out of the application in one piece, so there is no bulk
 * export of `ContactLog`. This is the one answer, kept as a pure value so the route and the test
 * share it. The per-subject export (src/actions/user/export-data.ts) is a separate path and is
 * not changed here.
 */
export const BULK_CONTACT_EXPORT_STATUS = 403 as const;

export interface BulkContactExportRefusal {
  status: typeof BULK_CONTACT_EXPORT_STATUS;
  body: { error: 'bulk_contact_export_refused' };
}

export function bulkContactExportRefusal(): BulkContactExportRefusal {
  return { status: BULK_CONTACT_EXPORT_STATUS, body: { error: 'bulk_contact_export_refused' } };
}
