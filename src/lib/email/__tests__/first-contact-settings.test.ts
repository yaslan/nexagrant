import { describe, expect, it } from 'vitest';

import { missingFirstMessageFields } from '../first-contact';
import {
  FirstContactSettingsSchema,
  SENDABLE_FIRST_MESSAGE_FIELDS,
  withFirstContact,
  type FirstContactSettings,
} from '../first-contact-settings';

const VALID: FirstContactSettings = {
  senderOrganization: 'NexaGrant Danışmanlık',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://nexagrant.com/gizlilik',
};

describe('FirstContactSettingsSchema (NG-511 Q7 settings)', () => {
  it('accepts the five sendable parts and trims them', () => {
    const parsed = FirstContactSettingsSchema.safeParse({ ...VALID, senderOrganization: '  NexaGrant  ' });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.senderOrganization).toBe('NexaGrant');
  });

  it('has exactly the sendable Q7 fields: no opt-out link, no missing part', () => {
    expect(SENDABLE_FIRST_MESSAGE_FIELDS).toEqual([
      'senderOrganization',
      'senderPerson',
      'dataSource',
      'purpose',
      'privacyPolicyUrl',
    ]);
    expect(Object.keys(FirstContactSettingsSchema.shape).sort()).toEqual([...SENDABLE_FIRST_MESSAGE_FIELDS].sort());
  });

  it('refuses a blank part', () => {
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, purpose: '   ' }).success).toBe(false);
  });

  it('refuses a privacy link that is not https (http, mailto, garbage)', () => {
    for (const bad of ['http://nexagrant.com/gizlilik', 'mailto:info@nexagrant.com', 'nexagrant.com/gizlilik', 'https://']) {
      expect(FirstContactSettingsSchema.safeParse({ ...VALID, privacyPolicyUrl: bad }).success).toBe(false);
    }
  });

  it('refuses an over-long part (the upper bounds)', () => {
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, senderPerson: 'a'.repeat(201) }).success).toBe(false);
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, purpose: 'a'.repeat(501) }).success).toBe(false);
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, senderOrganization: 'a'.repeat(200) }).success).toBe(true);
  });

  it('refuses an unknown key (strict): a client cannot smuggle a field into the settings JSON', () => {
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, optOutUrl: 'https://x.example/out' }).success).toBe(false);
    expect(FirstContactSettingsSchema.safeParse({ ...VALID, role: 'TENANT_OWNER' }).success).toBe(false);
  });

  it('refuses a missing part', () => {
    const partial: Partial<FirstContactSettings> = { ...VALID };
    delete partial.dataSource;
    expect(FirstContactSettingsSchema.safeParse(partial).success).toBe(false);
  });
});

describe('withFirstContact', () => {
  it('replaces firstContact and keeps every other settings key', () => {
    const before = { scoringWeights: { a: 1 }, gateRules: { g1: true }, firstContact: { senderOrganization: 'Eski' } };
    const after = withFirstContact(before, VALID);
    expect(after.scoringWeights).toEqual({ a: 1 });
    expect(after.gateRules).toEqual({ g1: true });
    expect(after.firstContact).toEqual(VALID);
  });

  it('starts from an empty object when the tenant has no settings', () => {
    expect(withFirstContact(null, VALID)).toEqual({ firstContact: VALID });
    expect(withFirstContact([], VALID)).toEqual({ firstContact: VALID });
    expect(withFirstContact('x', VALID)).toEqual({ firstContact: VALID });
  });

  it('round-trips into the consortium reader: a saved block has no missing Q7 part', () => {
    const settings = JSON.parse(JSON.stringify(withFirstContact({}, VALID)));
    const fields = settings.firstContact as Record<string, string>;
    expect(missingFirstMessageFields(fields).filter((name) => name !== 'optOutUrl')).toEqual([]);
  });
});
