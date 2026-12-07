import { describe, expect, it } from 'vitest';

import { candidateOrgKey } from './seat-view';

// NG-18 fix 6: a candidate row whose organisation is a tenant-private partner has no CORDIS id.
describe('candidateOrgKey (NG-18 partner candidates)', () => {
  it('uses the CORDIS PIC of a CORDIS candidate', () => {
    expect(candidateOrgKey({ organizationId: 'PIC-1', partnerOrgId: null })).toBe('PIC-1');
  });

  it('falls back to the partner key when the CORDIS id is null', () => {
    expect(candidateOrgKey({ organizationId: null, partnerOrgId: 'po-7' })).toBe('partner:po-7');
  });

  it('answers null when a candidate has neither an organisation nor a partner', () => {
    expect(candidateOrgKey({ organizationId: null, partnerOrgId: null })).toBeNull();
    expect(candidateOrgKey({ organizationId: null })).toBeNull();
  });
});
