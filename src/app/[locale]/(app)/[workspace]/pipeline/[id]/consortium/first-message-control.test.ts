import { describe, expect, it } from 'vitest';
import { missingFirstMessageFields } from '@/lib/email/first-contact';
import { canSendFirstMessage, firstContactFieldsFromSettings } from './first-message-control';

describe('canSendFirstMessage (NG-524 Ö-1, the send_first_message door)', () => {
  it('owner and admin may send; every other role and an unknown role may not', () => {
    expect(canSendFirstMessage('TENANT_OWNER')).toBe(true);
    expect(canSendFirstMessage('TENANT_ADMIN')).toBe(true);
    for (const role of ['MEMBER', 'WRITER', 'VIEWER', 'NOT_A_ROLE', '', null, undefined]) {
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
