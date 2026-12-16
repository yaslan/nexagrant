import { describe, expect, test } from 'vitest';
import { LeadContactIdSchema, mayExportLeadContact } from '@/lib/lead-contact/single-export';

describe('single-person contact-log export: role (NG-496 Q3)', () => {
  test.each(['TENANT_OWNER', 'TENANT_ADMIN'])('%s may export one person', (role) => {
    expect(mayExportLeadContact(role)).toBe(true);
  });

  test.each(['PIPELINE_MANAGER', 'WRITER', 'MEMBER', 'GUEST_PARTNER', 'EXPERT', 'NOT_A_ROLE', ''])(
    '%s may not',
    (role) => {
      expect(mayExportLeadContact(role)).toBe(false);
    },
  );

  test('no role at all may not', () => {
    expect(mayExportLeadContact(undefined)).toBe(false);
    expect(mayExportLeadContact(null)).toBe(false);
  });
});

describe('single-person contact-log export: one id only (NG-496 Q3)', () => {
  test('one id-shaped token is accepted', () => {
    expect(LeadContactIdSchema.safeParse('clx9abc_DEF-1').success).toBe(true);
  });

  test.each(['a,b', 'a b', '*', '%', '', 'a/../b', 'x'.repeat(65)])('%j is refused', (value) => {
    expect(LeadContactIdSchema.safeParse(value).success).toBe(false);
  });
});
