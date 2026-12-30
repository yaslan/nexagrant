import { describe, expect, test } from 'vitest';
import trMessages from '../../../../messages/tr.json';
import enMessages from '../../../../messages/en.json';
import type { CallFitListItem, MissingInfo } from '@/modules/m0/server/call-fit';
import {
  REASON_CODES,
  allowanceView,
  appendPage,
  failureOf,
  missingKeyOf,
  reasonKeyOf,
  retryAfterSeconds,
  scoreLabelOf,
  withOpenedRow,
  type CallFitAllowance,
  type CallFitRow,
} from './call-fit-view';

const allowance: CallFitAllowance = { limit: 3, used: 3, remaining: 0, renewsAt: '2027-01-31T21:00:00.000Z' };

describe('failureOf: every code the NG-629 contract lists has one screen meaning', () => {
  test('401 is a session end', () => {
    expect(failureOf(401, { error: 'unauthorized' }, null)).toEqual({ key: 'session' });
  });

  test.each([
    ['COMING_SOON', 'comingSoon'],
    ['MODULE_OFF', 'moduleOff'],
    ['PLAN_UPGRADE_REQUIRED', 'planUpgrade'],
    ['ROLE', 'role'],
    ['NG_FEATURE_NOT_IN_PLAN', 'featureNotInPlan'],
    ['NG_MODULE_CLOSED', 'moduleClosed'],
    ['NG_ROLE_FORBIDDEN', 'role'],
  ])('403 %s', (code, key) => {
    expect(failureOf(403, { error: 'forbidden', code }, null)).toEqual({ key });
  });

  test('403 with an unlisted code is generic, never the raw code', () => {
    expect(failureOf(403, { error: 'forbidden', code: 'SOMETHING_NEW' }, null)).toEqual({ key: 'generic' });
  });

  test('403 NG_PLAN_LIMIT_REACHED keeps the allowance it carries', () => {
    expect(
      failureOf(403, { error: 'Forbidden', code: 'NG_PLAN_LIMIT_REACHED', feature: 'eligibility_check', allowance }, null),
    ).toEqual({ key: 'planLimit', allowance });
  });

  test('NG-667: 503 overloaded is its own message, not generic; another 503 stays generic', () => {
    expect(failureOf(503, { error: 'overloaded' }, '5')).toEqual({ key: 'overloaded' });
    expect(failureOf(503, { error: 'something_else' }, '5')).toEqual({ key: 'generic' });
  });

  test('429 reads Retry-After; a missing or bad header is generic, not a guess', () => {
    expect(failureOf(429, { error: 'rate_limited' }, '42')).toEqual({ key: 'rateLimited', retryAfter: 42 });
    expect(failureOf(429, { error: 'rate_limited' }, null)).toEqual({ key: 'generic' });
    expect(failureOf(429, { error: 'rate_limited' }, '-3')).toEqual({ key: 'generic' });
  });

  test('409 profile_empty', () => {
    expect(failureOf(409, { error: 'profile_empty' }, null)).toEqual({ key: 'profileEmpty' });
  });

  test('409 profile_incomplete carries the missing fields', () => {
    expect(failureOf(409, { error: 'profile_incomplete', missing: ['country', 'trlRange'] }, null)).toEqual({
      key: 'profileIncomplete',
      missing: ['country', 'trlRange'],
    });
  });

  test('404 call_not_open', () => {
    expect(failureOf(404, { error: 'call_not_open' }, null)).toEqual({ key: 'callNotOpen' });
  });

  test('500 and a non-JSON body are generic', () => {
    expect(failureOf(500, null, null)).toEqual({ key: 'generic' });
    expect(failureOf(500, 'Internal error stack', null)).toEqual({ key: 'generic' });
  });

  test('400 invalid_paging / invalid_body is generic (the screen never sends one)', () => {
    expect(failureOf(400, { error: 'invalid_paging', field: 'page' }, null)).toEqual({ key: 'generic' });
  });
});

describe('retryAfterSeconds', () => {
  test('accepts a positive whole number only', () => {
    expect(retryAfterSeconds('1')).toBe(1);
    expect(retryAfterSeconds(' 60 ')).toBe(60);
    expect(retryAfterSeconds('0')).toBeNull();
    expect(retryAfterSeconds('1.5')).toBeNull();
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull();
  });
});

describe('allowanceView: an unlimited plan never prints a number', () => {
  test('limit null is unlimited, with no used/limit/remaining', () => {
    expect(allowanceView({ limit: null, used: 0, remaining: null, renewsAt: allowance.renewsAt })).toEqual({ unlimited: true });
  });

  test('a capped plan shows used, limit and remaining', () => {
    expect(allowanceView({ limit: 3, used: 1, remaining: 2, renewsAt: allowance.renewsAt })).toEqual({
      unlimited: false,
      used: 1,
      limit: 3,
      remaining: 2,
    });
  });

  test('remaining never goes below zero in the text', () => {
    expect(allowanceView({ limit: 3, used: 5, remaining: -2, renewsAt: allowance.renewsAt })).toMatchObject({ remaining: 0 });
  });
});

describe('scoreLabelOf: an unknown score is null, never 0 (NG-634)', () => {
  test('null stays null', () => {
    expect(scoreLabelOf(null)).toBeNull();
  });
  test('a number is rounded', () => {
    expect(scoreLabelOf(72.4)).toBe(72);
    expect(scoreLabelOf(0)).toBe(0);
  });
  test('a non-finite value is null', () => {
    expect(scoreLabelOf(Number.NaN)).toBeNull();
  });
});

function lockedRow(identifier: string): CallFitRow {
  return {
    identifier,
    title: `Call ${identifier}`,
    recommended: true,
    deadline: null,
    deadlineTz: 'Europe/Brussels',
    missingInfo: [],
    locked: true,
  };
}

function openRow(identifier: string): CallFitRow {
  const item: CallFitListItem = {
    ...lockedRow(identifier),
    locked: false,
    identifier,
    status: 'scored',
    score: 80,
    deadline: null,
    criteria: [],
    countedCriteria: [],
    unknownCriteria: [],
    titleHits: [],
    bodyHits: [],
  } as unknown as CallFitListItem;
  return item;
}

describe('row changes', () => {
  test('withOpenedRow replaces only the opened row and keeps the order', () => {
    const rows = [lockedRow('A'), lockedRow('B'), lockedRow('C')];
    const next = withOpenedRow(rows, openRow('B'));
    expect(next.map((r) => r.identifier)).toEqual(['A', 'B', 'C']);
    expect(next[0]).toBe(rows[0]);
    expect(next[1]).toMatchObject({ locked: false, score: 80 });
    expect(next[2]).toBe(rows[2]);
  });

  test('appendPage does not repeat a call that moved between two page requests', () => {
    const rows = [lockedRow('A'), lockedRow('B')];
    const next = appendPage(rows, [lockedRow('B'), lockedRow('C')]);
    expect(next.map((r) => r.identifier)).toEqual(['A', 'B', 'C']);
  });
});

describe('reasonKeyOf and missingKeyOf map to dictionary keys', () => {
  test('a known code keeps its name, an unknown one is "unknown"', () => {
    expect(reasonKeyOf('ULKE_UYGUN')).toBe('ULKE_UYGUN');
    expect(reasonKeyOf('SOMETHING_NEW')).toBe('unknown');
  });

  const infos: MissingInfo[] = [
    'call.eligibleCountries',
    'call.eligibleApplicantTypes',
    'call.trl',
    'profile.country',
    'profile.orgType',
    'profile.trlRange',
    'profile.keywords',
  ];

  test.each(infos)('%s has a sentence in both languages', (info) => {
    const key = missingKeyOf(info);
    expect(trMessages.callFit.missing).toHaveProperty(key);
    expect(enMessages.callFit.missing).toHaveProperty(key);
  });
});

describe('messages: the callFit namespace is complete in both languages', () => {
  const reasonCodes = [
    'ULKE_UYGUN',
    'ULKE_UYGUN_DEGIL',
    'KURUM_TURU_UYGUN',
    'KURUM_TURU_UYGUN_DEGIL',
    'TRL_UYUMLU',
    'TRL_UYUMSUZ',
    'KONU_ORTUSMUYOR',
    'KONU_ORTUSUYOR',
    'KONU_KISMEN',
    'KONU_BASLIKTA',
    'KONU_ACIKLAMADA',
    'PROFIL_ULKE_YOK',
    'KISIT_KAYDI_YOK',
    'KAYIT_YOK',
    'PROFIL_KURUM_YOK',
    'PROFIL_TRL_YOK',
    'TRL_BILINMIYOR',
    'PROFIL_ANAHTAR_YOK',
    'unknown',
  ];
  const errorKeys = [
    'listTitle',
    'retry',
    'session',
    'moduleOff',
    'comingSoon',
    'planUpgrade',
    'role',
    'featureNotInPlan',
    'moduleClosed',
    'rateLimited',
    'overloaded',
    'profileEmpty',
    'profileIncomplete',
    'profileMissing',
    'openProfile',
    'callNotOpen',
    'planLimit',
    'network',
    'generic',
  ];

  test.each([
    ['tr', trMessages],
    ['en', enMessages],
  ])('%s has every reason, error and notice key', (_lang, messages) => {
    const ns = messages.callFit as Record<string, unknown>;
    for (const code of reasonCodes) expect(ns.reason as Record<string, string>).toHaveProperty(code);
    for (const key of errorKeys) expect(ns.error as Record<string, string>).toHaveProperty(key);
    expect(ns.notice as Record<string, string>).toHaveProperty('charged');
    expect(ns.notice as Record<string, string>).toHaveProperty('notCharged');
    expect(ns.profileField as Record<string, string>).toHaveProperty('country');
    expect(ns.profileField as Record<string, string>).toHaveProperty('trlRange');
  });

  test('the screen never shows a raw code: no value is empty', () => {
    for (const messages of [trMessages, enMessages]) {
      const ns = messages.callFit as Record<string, unknown>;
      for (const value of Object.values(ns.reason as Record<string, string>)) expect(value.trim().length).toBeGreaterThan(0);
      for (const value of Object.values(ns.error as Record<string, string>)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});

describe('reasonKeyOf: the codes the screen has a sentence for (NG-630 Ö-3)', () => {
  test('REASON_CODES and callFit.reason in both dictionaries name the same codes (plus unknown)', () => {
    const codes = Object.keys(REASON_CODES).sort();
    expect(codes).toHaveLength(18);
    for (const dict of [trMessages, enMessages]) {
      const keys = Object.keys(dict.callFit.reason).filter((k) => k !== 'unknown').sort();
      expect(keys).toEqual(codes);
    }
  });

  test('a code outside the list reads as unknown; a listed code keeps its own key', () => {
    expect(reasonKeyOf('KONU_KISMEN')).toBe('KONU_KISMEN');
    expect(reasonKeyOf('YENI_KOD')).toBe('unknown');
  });
});
