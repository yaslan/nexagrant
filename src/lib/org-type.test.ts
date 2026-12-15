import { describe, expect, it } from 'vitest';

import {
  EvidenceOrgTypeInputSchema,
  ORG_TYPES,
  cordisOrgTypeFields,
  orgTypeFromCordis,
  userOrgTypeFields,
} from './org-type';
import { cordisOrgTypeForTenant } from './evidence/org-type-source';
import { OrgType } from '@prisma/client';

describe('ORG_TYPES (NG-468)', () => {
  it('is exactly the Prisma OrgType enum', () => {
    // The client is built from prisma/schema.prisma; a value added there must be added here
    // (and to messages Evidence.orgType.options), or the screen cannot show it.
    expect([...ORG_TYPES].sort()).toEqual(Object.values(OrgType).sort());
  });
});

describe('orgTypeFromCordis (NG-468, K-590630 = C)', () => {
  it.each([
    ['PRC', true, 'SME'],
    ['PRC', false, 'LARGE'],
    ['HES', false, 'UNIVERSITY'],
    ['REC', false, 'RESEARCH'],
    ['PUB', false, 'PUBLIC'],
    // sme only splits PRC; a university flagged sme stays a university.
    ['HES', true, 'UNIVERSITY'],
  ] as const)('%s (sme=%s) → %s', (activityType, sme, expected) => {
    expect(orgTypeFromCordis(activityType, sme)).toBe(expected);
  });

  it('reads the code case-insensitively and trimmed', () => {
    expect(orgTypeFromCordis(' prc ', true)).toBe('SME');
    expect(orgTypeFromCordis('hes', null)).toBe('UNIVERSITY');
  });

  it('guesses nothing for OTH, empty or unknown codes', () => {
    expect(orgTypeFromCordis('OTH', false)).toBeNull();
    expect(orgTypeFromCordis('OTH', true)).toBeNull();
    expect(orgTypeFromCordis('', true)).toBeNull();
    expect(orgTypeFromCordis(null, true)).toBeNull();
    expect(orgTypeFromCordis(undefined, undefined)).toBeNull();
    expect(orgTypeFromCordis('XYZ', false)).toBeNull();
  });
});

describe('field pairs (CHECK Evidence_orgType_source_pair)', () => {
  it('a CORDIS value is marked CORDIS; none is "not stated"', () => {
    expect(cordisOrgTypeFields('UNIVERSITY')).toEqual({ orgType: 'UNIVERSITY', orgTypeSource: 'CORDIS' });
    expect(cordisOrgTypeFields(null)).toEqual({ orgType: null, orgTypeSource: null });
  });

  it('a user correction is USER, even when it repeats the CORDIS value', () => {
    expect(userOrgTypeFields('NGO')).toEqual({ orgType: 'NGO', orgTypeSource: 'USER' });
    expect(userOrgTypeFields('UNIVERSITY')).toEqual({ orgType: 'UNIVERSITY', orgTypeSource: 'USER' });
  });

  it('clearing sets both back to null', () => {
    expect(userOrgTypeFields(null)).toEqual({ orgType: null, orgTypeSource: null });
  });
});

describe('EvidenceOrgTypeInputSchema', () => {
  it('accepts a type or null', () => {
    expect(EvidenceOrgTypeInputSchema.parse({ evidenceId: 'ev-1', orgType: 'CLUSTER' })).toEqual({
      evidenceId: 'ev-1',
      orgType: 'CLUSTER',
    });
    expect(EvidenceOrgTypeInputSchema.parse({ evidenceId: ' ev-1 ', orgType: null }).evidenceId).toBe('ev-1');
  });

  it.each([
    ['unknown type', { evidenceId: 'ev-1', orgType: 'HES' }],
    ['lower-case type', { evidenceId: 'ev-1', orgType: 'sme' }],
    ['missing type', { evidenceId: 'ev-1' }],
    ['empty id', { evidenceId: '  ', orgType: 'SME' }],
    ['overlong id', { evidenceId: 'x'.repeat(65), orgType: 'SME' }],
    ['client-chosen source', { evidenceId: 'ev-1', orgType: 'SME', orgTypeSource: 'CORDIS' }],
    ['client-chosen tenant', { evidenceId: 'ev-1', orgType: 'SME', tenantId: 't-2' }],
    ['not an object', 'SME'],
  ])('refuses %s', (_label, input) => {
    expect(EvidenceOrgTypeInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('cordisOrgTypeForTenant', () => {
  function fakeTx(pic: string | null | undefined, org: { activityType: string | null; sme: boolean } | null) {
    const calls: { cordis: unknown[] } = { cordis: [] };
    const tx = {
      tenant: {
        findUnique: async () => (pic === undefined ? null : { pic }),
      },
      cordisOrganization: {
        findUnique: async (args: unknown) => {
          calls.cordis.push(args);
          return org;
        },
      },
    } as unknown as Parameters<typeof cordisOrgTypeForTenant>[0];
    return { tx, calls };
  }

  it('derives the type from the CORDIS row of the tenant PIC', async () => {
    const { tx, calls } = fakeTx('999468001', { activityType: 'PRC', sme: true });
    await expect(cordisOrgTypeForTenant(tx, 't-1')).resolves.toEqual({ orgType: 'SME', orgTypeSource: 'CORDIS' });
    expect(calls.cordis).toEqual([
      { where: { organisationId: '999468001' }, select: { activityType: true, sme: true } },
    ]);
  });

  it('is "not stated" without a PIC, without a CORDIS row, or for OTH', async () => {
    const none = { orgType: null, orgTypeSource: null };
    const noPic = fakeTx(null, { activityType: 'HES', sme: false });
    await expect(cordisOrgTypeForTenant(noPic.tx, 't-1')).resolves.toEqual(none);
    expect(noPic.calls.cordis).toHaveLength(0);
    await expect(cordisOrgTypeForTenant(fakeTx('  ', null).tx, 't-1')).resolves.toEqual(none);
    await expect(cordisOrgTypeForTenant(fakeTx(undefined, null).tx, 't-1')).resolves.toEqual(none);
    await expect(cordisOrgTypeForTenant(fakeTx('999468001', null).tx, 't-1')).resolves.toEqual(none);
    await expect(
      cordisOrgTypeForTenant(fakeTx('999468001', { activityType: 'OTH', sme: true }).tx, 't-1'),
    ).resolves.toEqual(none);
  });
});
