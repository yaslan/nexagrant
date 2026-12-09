import { describe, expect, it } from 'vitest';

import { bulkContactExportRefusal } from './export-guard';

describe('bulkContactExportRefusal (NG-56 §17.3: toplu dışa aktarım yasak)', () => {
  it('refuses with 403 and a fixed error code, whatever the request asked for', () => {
    const refusal = bulkContactExportRefusal();
    expect(refusal.status).toBe(403);
    expect(refusal.body).toEqual({ error: 'bulk_contact_export_refused' });
  });

  it('carries no rows, counts or identifiers in the body', () => {
    const serialized = JSON.stringify(bulkContactExportRefusal().body);
    expect(serialized).not.toMatch(/rows|count|items|@/);
  });
});
