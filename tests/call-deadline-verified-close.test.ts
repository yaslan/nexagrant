/**
 * NG-647 — closing times the call text states, and the one duplicate SEDIA row.
 *
 * Sources (official, read 2026-12-28):
 *  - TÜBİTAK 1709-EUREKA-EUROSTARS 2026/2 Ulusal Çağrı Duyurusu (tubitak.gov.tr PDF), section 13
 *    "Çağrı Takvimi": "EUROSTARS Uluslararası çağrı kapanış (cut-off) tarihi 10 Eylül 2026 (14:00 Brüksel saati)";
 *    "Kuruluş bazlı ön kayıt için son tarih 21 Eylül 2026 (23:59 Türkiye saati)";
 *    "Ulusal ön proje başvuruları için son tarih 24 Eylül 2026 (23:59 Türkiye Saati)".
 * Only these days are verified. Any other day of any other call keeps the old value.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db', () => ({ prisma: { systemAlert: { create: vi.fn() } } }));

import { closeIsoOnDay, verifiedCloseFor } from '../src/lib/call-deadline-time';
import { pickFreshestRows } from '../src/lib/adapters/sedia';
import { EurostarsAdapter } from '../src/lib/adapters/eurostars';
import { TubitakAdapter } from '../src/lib/adapters/tubitak';
import { diffTopic, planTopicChange, type TopicChangeRow, type TopicSnapshot } from '../src/lib/calls/call-changes';

const BASE: TopicSnapshot = {
  title: 'Call A',
  status: 'OPEN',
  budgetPerProjectCents: 100,
  numProjects: 1,
  typeOfAction: 'RIA',
  isLumpSum: false,
  isTwoStage: false,
  eligibility: {},
};

describe('closeIsoOnDay: a wall-clock time in a zone becomes the right UTC instant', () => {
  it('Brussels in summer (CEST, UTC+2): 14:00 is 12:00 UTC', () => {
    expect(closeIsoOnDay('Europe/Brussels', '2026-09-10', 14, 0)).toBe('2026-09-10T12:00:00.000Z');
  });

  it('Brussels in winter (CET, UTC+1): the same 14:00 is 13:00 UTC', () => {
    expect(closeIsoOnDay('Europe/Brussels', '2027-01-20', 14, 0)).toBe('2027-01-20T13:00:00.000Z');
  });

  it('Istanbul has no DST (UTC+3): 23:59 is 20:59 UTC in summer and in winter', () => {
    expect(closeIsoOnDay('Europe/Istanbul', '2026-09-24', 23, 59)).toBe('2026-09-24T20:59:00.000Z');
    expect(closeIsoOnDay('Europe/Istanbul', '2027-01-20', 23, 59)).toBe('2027-01-20T20:59:00.000Z');
  });
});

describe('verifiedCloseFor: only the days the call text states', () => {
  it('EUROSTARS-CALL-11 closes on 10 Sep 2026 at 14:00 Brussels (12:00 UTC)', () => {
    expect(verifiedCloseFor('EUROSTARS-CALL-11', '2026-09-10')).toEqual({
      at: '2026-09-10T12:00:00.000Z',
      tz: 'Europe/Brussels',
    });
  });

  it('TUBITAK-1709 national deadline 24 Sep 2026 closes at 23:59 Türkiye time (20:59 UTC)', () => {
    expect(verifiedCloseFor('TUBITAK-1709', '2026-09-24')).toEqual({
      at: '2026-09-24T20:59:00.000Z',
      tz: 'Europe/Istanbul',
    });
  });

  it('TUBITAK-1709 pre-registration deadline 21 Sep 2026 also closes at 23:59 Türkiye time', () => {
    expect(verifiedCloseFor('TUBITAK-1709', '2026-09-21')?.at).toBe('2026-09-21T20:59:00.000Z');
  });

  it('an unverified day of a verified call is null (the old value stays)', () => {
    expect(verifiedCloseFor('EUROSTARS-CALL-11', '2026-09-11')).toBeNull();
  });

  it('another Eurostars call is null: its time is not verified', () => {
    expect(verifiedCloseFor('EUROSTARS-CALL-10', '2026-03-19')).toBeNull();
  });

  it('an unknown identifier is null', () => {
    expect(verifiedCloseFor('HORIZON-TEST-01', '2026-09-10')).toBeNull();
  });
});

describe('the adapters use the verified time, and only for the verified day', () => {
  it('Eurostars Call 11 card reads 10 Sep 2026 14:00 Brussels', () => {
    const html =
      '<span>Deadline 10 September 2026</span><a>Eurostars Call 11 for projects</a>';
    const topics = new EurostarsAdapter().parseCallsFromHtml(html, new Date('2026-06-01T00:00:00Z'));
    expect(topics).toHaveLength(1);
    expect(topics[0]?.nextDeadlineAt).toBe('2026-09-10T12:00:00.000Z');
    expect(topics[0]?.deadlines[0]).toEqual({ stage: 1, at: '2026-09-10T12:00:00.000Z', tz: 'Europe/Brussels' });
  });

  it('Eurostars Call 10 keeps the old 17:00 UTC value (its time is not verified)', () => {
    const html = '<span>Deadline 19 March 2026</span><a>Eurostars Call 10 for projects</a>';
    const topics = new EurostarsAdapter().parseCallsFromHtml(html, new Date('2026-01-01T00:00:00Z'));
    expect(topics[0]?.nextDeadlineAt).toBe('2026-03-19T17:00:00.000Z');
  });

  it('TÜBİTAK 1709 with a deadline date reads 24.09.2026 at 23:59 Türkiye time', () => {
    // The catalogue's own link text is "1709 - EUREKA-EUROSTARS"; the deadline line names the code the adapter keys on.
    const html =
      '<a href="/tr/destekler/sanayi/uluslararasi-ortakli-destek-programlari/1709-eureka-eurostars">1709 - EUREKA-EUROSTARS</a>' +
      ' <p>TUBITAK-1709 son başvuru: 24.09.2026</p>';
    const topics = new TubitakAdapter().parseCallsFromHtml(html, new Date('2026-06-01T00:00:00Z'));
    const t = topics.find((x) => x.identifier === 'TUBITAK-1709');
    expect(t?.nextDeadlineAt).toBe('2026-09-24T20:59:00.000Z');
    expect(t?.deadlines[0]).toEqual({ stage: 1, at: '2026-09-24T20:59:00.000Z', tz: 'Europe/Istanbul' });
  });
});

describe('the hour correction is not a "deadline changed" record', () => {
  const legacy = (day: string) => [{ stage: 1, at: `${day}T17:00:00.000Z`, tz: 'Europe/Brussels' }];

  it('EUROSTARS-CALL-11: 17:00 UTC → 14:00 Brussels on the same day is no change', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2026-09-10') },
      { ...BASE, deadlines: [{ stage: 1, at: '2026-09-10T12:00:00.000Z', tz: 'Europe/Brussels' }] },
      'EUROSTARS-CALL-11'
    );
    expect(changes).toEqual([]);
  });

  it('the same pair without the call identifier is a change (the rule is scoped to the verified call)', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2026-09-10') },
      { ...BASE, deadlines: [{ stage: 1, at: '2026-09-10T12:00:00.000Z', tz: 'Europe/Brussels' }] }
    );
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('TUBITAK-1709: 17:00 UTC tagged Istanbul → 23:59 Türkiye on the same day is no change', () => {
    const before = [{ stage: 1, at: '2026-09-24T17:00:00.000Z', tz: 'Europe/Istanbul' }];
    const after = [{ stage: 1, at: '2026-09-24T20:59:00.000Z', tz: 'Europe/Istanbul' }];
    expect(diffTopic({ ...BASE, deadlines: before }, { ...BASE, deadlines: after }, 'TUBITAK-1709')).toEqual([]);
  });

  it('EUROSTARS-CALL-11: a real change of day is still recorded', () => {
    const changes = diffTopic(
      { ...BASE, deadlines: legacy('2026-09-10') },
      { ...BASE, deadlines: [{ stage: 1, at: '2026-09-11T12:00:00.000Z', tz: 'Europe/Brussels' }] },
      'EUROSTARS-CALL-11'
    );
    expect(changes.map((c) => c.field)).toEqual(['deadlines']);
  });

  it('the planned change record for the hour fix alone is empty (sync path)', () => {
    const existing = {
      id: 't-eurostars',
      identifier: 'EUROSTARS-CALL-11',
      changeLog: [],
      ...BASE,
      deadlines: legacy('2026-09-10'),
    };
    const planned = planTopicChange(
      existing as unknown as TopicChangeRow,
      { ...BASE, deadlines: [{ stage: 1, at: '2026-09-10T12:00:00.000Z', tz: 'Europe/Brussels' }] },
      { actor: 'sync:k1', now: new Date('2026-12-28T02:00:00Z') }
    );
    expect(planned).toEqual({ entry: null, event: null });
  });
});

describe('SEDIA duplicate row: the copy SEDIA ingested last wins', () => {
  type Fixture = { rows: Array<{ reference: string; url: string; metadata: Record<string, unknown[]> }> };
  const fixture = JSON.parse(
    readFileSync(join(__dirname, 'fixtures', 'ng647-sedia-eche-rows.json'), 'utf8')
  ) as Fixture;

  it('the real fixture holds two rows for ERASMUS-EDU-2022-ECHE-CERT-FP', () => {
    expect(fixture.rows).toHaveLength(2);
    expect(fixture.rows.map((r) => r.metadata.identifier?.[0])).toEqual([
      'ERASMUS-EDU-2022-ECHE-CERT-FP',
      'ERASMUS-EDU-2022-ECHE-CERT-FP',
    ]);
  });

  it('keeps the row ingested 2026-10-06 (the portal copy: last deadline 24 Mar 2026), not the 2022 copy', () => {
    const picked = pickFreshestRows(fixture.rows) as Fixture['rows'];
    expect(picked).toHaveLength(1);
    expect(picked[0]?.url).toContain('/portal/screen/opportunities/topic-details/');
    expect(picked[0]?.metadata.esDA_IngestDate?.[0]).toBe('2026-10-06T11:37:47.169+0200');
  });

  it('keeps the order of the other rows and leaves unique identifiers alone', () => {
    const other = { reference: 'x', url: 'u', metadata: { identifier: ['OTHER-1'] } };
    const out = pickFreshestRows([fixture.rows[1], other, fixture.rows[0]]) as Array<{ metadata: Record<string, unknown[]> }>;
    // Input order: stale copy (dropped), OTHER-1, fresh copy → the kept rows stay in that order.
    expect(out.map((r) => r.metadata.identifier?.[0])).toEqual(['OTHER-1', 'ERASMUS-EDU-2022-ECHE-CERT-FP']);
    expect(out[1]?.metadata.esDA_IngestDate?.[0]).toBe('2026-10-06T11:37:47.169+0200');
  });

  it('a row with no ingest date loses to a dated row; a tie keeps the later row', () => {
    const dated = { metadata: { identifier: ['A'], esDA_IngestDate: ['2026-01-01T00:00:00.000+0000'] }, n: 1 };
    const undated = { metadata: { identifier: ['A'] }, n: 2 };
    const tieLater = { metadata: { identifier: ['A'], esDA_IngestDate: ['2026-01-01T00:00:00.000+0000'] }, n: 3 };
    expect(pickFreshestRows([undated, dated]).map((r) => (r as { n: number }).n)).toEqual([1]);
    expect(pickFreshestRows([dated, tieLater]).map((r) => (r as { n: number }).n)).toEqual([3]);
  });
});
