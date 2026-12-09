import { describe, expect, it } from 'vitest';

import { GET } from './route';

describe('GET /api/contact-log/export (NG-56: toplu dışa aktarım reddi)', () => {
  it('answers 403 for a bulk request and returns no data', async () => {
    const res = await GET(new Request('http://localhost/api/contact-log/export?all=1'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'bulk_contact_export_refused' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('refuses the same way with no query at all', async () => {
    const res = await GET(new Request('http://localhost/api/contact-log/export'));
    expect(res.status).toBe(403);
  });
});
