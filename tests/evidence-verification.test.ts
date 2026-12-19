import { describe, expect, it } from 'vitest';

import {
  EvidenceCategoryInputSchema,
  EvidenceVerifyInputSchema,
  evidenceCategoryOf,
  statusForDecision,
  verificationFields,
  verificationRefusal,
} from '../src/lib/evidence-verification';
import { calculateEvidenceHealthScore } from '../src/lib/evidence-health';

/** NG-588 — evidence verification from the drawer, and the core document list. */

describe('verification decisions', () => {
  it('maps each decision to one known status', () => {
    expect(statusForDecision('VERIFY')).toBe('VALID');
    expect(statusForDecision('REJECT')).toBe('REJECTED');
    expect(statusForDecision('RESET')).toBe('UNVERIFIED');
  });

  it('accepts only the three decisions — no free status string reaches the column', () => {
    expect(EvidenceVerifyInputSchema.safeParse({ evidenceId: 'ev-1', decision: 'VERIFY' }).success).toBe(true);
    expect(EvidenceVerifyInputSchema.safeParse({ evidenceId: 'ev-1', decision: 'verified' }).success).toBe(false);
    expect(EvidenceVerifyInputSchema.safeParse({ evidenceId: 'ev-1', decision: 'VALID' }).success).toBe(false);
    expect(EvidenceVerifyInputSchema.safeParse({ evidenceId: '', decision: 'VERIFY' }).success).toBe(false);
    expect(EvidenceVerifyInputSchema.safeParse({ evidenceId: 'ev-1', decision: 'VERIFY', status: 'VALID' }).success).toBe(false);
  });

  it('records who decided and when, and RESET clears both', () => {
    const now = new Date('2026-12-19T18:00:00Z');
    expect(verificationFields('VERIFY', 'user-1', now)).toEqual({ status: 'VALID', verifiedBy: 'user-1', verifiedAt: now });
    expect(verificationFields('REJECT', 'user-1', now)).toEqual({ status: 'REJECTED', verifiedBy: 'user-1', verifiedAt: now });
    expect(verificationFields('RESET', 'user-1', now)).toEqual({ status: 'UNVERIFIED', verifiedBy: null, verifiedAt: null });
  });

  it('refuses to verify a stored file until its scan is CLEAN', () => {
    for (const scanStatus of ['PENDING', 'ERROR', 'INFECTED', null]) {
      expect(verificationRefusal('VERIFY', { r2ObjectKey: 'tenants/t/x.pdf', scanStatus })).toBe('scan_not_clean');
    }
    expect(verificationRefusal('VERIFY', { r2ObjectKey: 'tenants/t/x.pdf', scanStatus: 'CLEAN' })).toBeNull();
  });

  it('lets a record without a stored file be verified, and never blocks reject or reset', () => {
    expect(verificationRefusal('VERIFY', { r2ObjectKey: null, scanStatus: 'PENDING' })).toBeNull();
    expect(verificationRefusal('REJECT', { r2ObjectKey: 'k', scanStatus: 'PENDING' })).toBeNull();
    expect(verificationRefusal('RESET', { r2ObjectKey: 'k', scanStatus: 'INFECTED' })).toBeNull();
  });
});

describe('category', () => {
  it('accepts CAT-01..CAT-08 only', () => {
    expect(EvidenceCategoryInputSchema.safeParse({ evidenceId: 'ev-1', category: 'CAT-08' }).success).toBe(true);
    expect(EvidenceCategoryInputSchema.safeParse({ evidenceId: 'ev-1', category: 'CAT-09' }).success).toBe(false);
    expect(EvidenceCategoryInputSchema.safeParse({ evidenceId: 'ev-1', category: 'personnel' }).success).toBe(false);
  });

  it('reads the category, falling back to the legacy kind', () => {
    expect(evidenceCategoryOf({ category: 'CAT-02' })).toBe('CAT-02');
    expect(evidenceCategoryOf({ category: 'certificate', kind: 'financial' })).toBe('CAT-02');
    expect(evidenceCategoryOf({ kind: 'corporate' })).toBe('CAT-01');
    expect(evidenceCategoryOf({ category: 'constructor' })).toBeNull();
    expect(evidenceCategoryOf({})).toBeNull();
  });
});

describe('core document list (NG-588)', () => {
  const full = [
    { id: 'a', category: 'CAT-01', title: 'Ticaret Sicil Gazetesi', status: 'VALID', validUntil: null },
    { id: 'b', category: 'CAT-01', title: 'KOBİ Beyannamesi 2026', status: 'VALID', validUntil: null },
    { id: 'c', category: 'CAT-02', title: 'Bilanço 2025', status: 'VALID', validUntil: null },
    { id: 'd', category: 'CAT-06', title: 'GEP', status: 'VALID', validUntil: null },
  ];

  it('is complete when each core category holds a verified document', () => {
    expect(calculateEvidenceHealthScore(full).missingCoreDocs).toEqual([]);
  });

  it('does not count an unverified or rejected upload as a core document', () => {
    const unverified = full.map((i) => ({ ...i, status: 'UNVERIFIED' }));
    expect(calculateEvidenceHealthScore(unverified).missingCoreDocs).toHaveLength(4);
    const rejected = full.map((i) => ({ ...i, status: 'REJECTED' }));
    expect(calculateEvidenceHealthScore(rejected).missingCoreDocs).toHaveLength(4);
  });

  it('does not count an expired document', () => {
    const expired = full.map((i) => (i.id === 'c' ? { ...i, validUntil: '2020-01-01' } : i));
    expect(calculateEvidenceHealthScore(expired).missingCoreDocs).toEqual(['Son Yıl Bilanço / Bağımsız Denetim']);
  });

  it('tells the SME declaration from the trade registry by title', () => {
    const noSme = full.filter((i) => i.id !== 'b');
    expect(calculateEvidenceHealthScore(noSme).missingCoreDocs).toEqual(['KOBİ Beyannamesi (SME Declaration)']);
    const onlySme = full.filter((i) => i.id !== 'a');
    expect(calculateEvidenceHealthScore(onlySme).missingCoreDocs).toEqual(['Ticaret Sicil / Faaliyet Belgesi']);
  });

  it('verifying the documents raises the score', () => {
    const before = calculateEvidenceHealthScore(full.map((i) => ({ ...i, status: 'UNVERIFIED' })));
    const after = calculateEvidenceHealthScore(full);
    expect(after.score).toBeGreaterThan(before.score);
    expect(after.score).toBe(100);
  });
});
