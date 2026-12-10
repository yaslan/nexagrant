import { describe, expect, it } from 'vitest';
import { Role } from '@prisma/client';
import { missingFirstMessageFields } from '@/lib/email/first-contact';
import { canSendFirstMessage, firstContactFieldsFromSettings } from './first-message-control';

describe('canSendFirstMessage (NG-524 Ö-1, the send_first_message door)', () => {
  it('owner and admin may send', () => {
    expect(canSendFirstMessage('TENANT_OWNER')).toBe(true);
    expect(canSendFirstMessage('TENANT_ADMIN')).toBe(true);
  });

  // Ö-5: iterate the real enum, so a role added later is covered without editing this test.
  it('every other Role of the enum, and an unknown role, may not', () => {
    const others = Object.values(Role).filter((r) => r !== 'TENANT_OWNER' && r !== 'TENANT_ADMIN');
    expect(others.length).toBeGreaterThan(0);
    for (const role of others) {
      expect(canSendFirstMessage(role), role).toBe(false);
    }
    for (const role of ['NOT_A_ROLE', '', null, undefined]) {
      expect(canSendFirstMessage(role), String(role)).toBe(false);
    }
  });
});

describe('firstContactFieldsFromSettings (NG-97 Q7 source)', () => {
  it('reads the five sendable parts from Tenant.settings.firstContact and nothing else', () => {
    const fields = firstContactFieldsFromSettings({
      firstContact: {
        senderOrganization: 'Örnek Ltd.',
        senderPerson: 'Ad Soyad',
        dataSource: 'Kurum web sitesi',
        purpose: 'Konsorsiyum davet',
        privacyPolicyUrl: 'https://example.invalid/gizlilik',
        optOutUrl: 'https://evil.invalid/',
        extra: 'ignored',
      },
    });
    expect(fields).toEqual({
      senderOrganization: 'Örnek Ltd.',
      senderPerson: 'Ad Soyad',
      dataSource: 'Kurum web sitesi',
      purpose: 'Konsorsiyum davet',
      privacyPolicyUrl: 'https://example.invalid/gizlilik',
    });
  });

  it('a tenant without the block gives no fields, so the Q7 check lists every part as missing', () => {
    expect(firstContactFieldsFromSettings({})).toBeNull();
    expect(firstContactFieldsFromSettings(null)).toBeNull();
    expect(firstContactFieldsFromSettings('x')).toBeNull();
    const missing = missingFirstMessageFields({}).filter((n) => n !== 'optOutUrl');
    expect(missing).toEqual(['senderOrganization', 'senderPerson', 'dataSource', 'purpose', 'privacyPolicyUrl']);
  });

  it('a non-web privacy link is reported missing (the button stays closed)', () => {
    const fields = firstContactFieldsFromSettings({
      firstContact: {
        senderOrganization: 'A',
        senderPerson: 'B',
        dataSource: 'C',
        purpose: 'D',
        privacyPolicyUrl: 'javascript:alert(1)',
      },
    });
    expect(missingFirstMessageFields(fields ?? {})).toContain('privacyPolicyUrl');
  });
});
