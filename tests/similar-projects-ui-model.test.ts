import { describe, expect, test } from 'vitest';

import { durationMonths, orderedMembers, readSimilarProjects, similarBoxAnswer } from '@/modules/m1/ui/similar-projects/model';

/**
 * NG-50 (BE-16) — the call-detail box reads `/api/cordis/similar-projects`
 * defensively: a row without CORDIS evidence for itself is not shown (rule 7),
 * an unknown status is an error, the empty statuses stay readable.
 */

function member(id: string, role = 'participant') {
  return { organisationId: id, name: `Org ${id}`, country: 'DE', activityType: 'HES', sme: false, role, ecContributionCents: 1000 };
}
function project(id: string, extra: Record<string, unknown> = {}) {
  return {
    projectId: id,
    acronym: `A${id}`,
    title: `Project ${id}`,
    framework: 'HORIZON',
    status: 'SIGNED',
    startDate: '2024-01-01',
    endDate: '2027-12-31',
    topicCodes: ['HORIZON-CL5-2024-D4-01'],
    cordisUrl: `https://cordis.europa.eu/project/id/${id}`,
    similarity: { score: 4, matchedBy: ['same_topic', 'bogus'] },
    budget: { currency: 'EUR', totalCostCents: 500_000_000, ecMaxContributionCents: 400_000_000 },
    consortium: { size: 2, countries: ['DE', 'TR'], coordinator: member('c', 'coordinator'), members: [member('c', 'coordinator'), member('p')] },
    evidence: { source: 'CORDIS', projectId: id, importedAt: '2026-12-01T00:00:00.000Z' },
    ...extra,
  };
}
function body(status: string, data: unknown[]) {
  return { success: true, status, topicIdentifier: 'T', minimum: 5, meta: { frameworks: ['HORIZON', 'H2020'] }, data };
}

describe('readSimilarProjects', () => {
  test('ok answer: every project kept with budget and consortium; unknown signals dropped', () => {
    const view = readSimilarProjects(body('ok', ['1', '2', '3', '4', '5'].map((id) => project(id))));
    expect(view?.status).toBe('ok');
    expect(view?.projects).toHaveLength(5);
    expect(view?.frameworks).toEqual(['HORIZON', 'H2020']);
    const first = view?.projects[0];
    expect(first?.budget).toEqual({ currency: 'EUR', totalCostCents: 500_000_000, ecMaxContributionCents: 400_000_000 });
    expect(first?.consortium.size).toBe(2);
    expect(first?.consortium.coordinator?.organisationId).toBe('c');
    expect(first?.similarity.matchedBy).toEqual(['same_topic']);
  });

  test('a row without evidence, or with evidence for another record, is not shown', () => {
    const view = readSimilarProjects(
      body('insufficient', [
        project('1'),
        project('2', { evidence: undefined }),
        project('3', { evidence: { source: 'CORDIS', projectId: 'other', importedAt: '' } }),
        project('4', { evidence: { source: 'KEEP', projectId: '4', importedAt: '' } }),
      ]),
    );
    expect(view?.projects.map((p) => p.projectId)).toEqual(['1']);
  });

  test('a non-integer amount becomes null (shown as "unknown"), never a float', () => {
    const view = readSimilarProjects(body('ok', [project('1', { budget: { totalCostCents: 12.5, ecMaxContributionCents: '9' } })]));
    expect(view?.projects[0]?.budget.totalCostCents).toBeNull();
    expect(view?.projects[0]?.budget.ecMaxContributionCents).toBeNull();
  });

  test.each(['no_data', 'no_match'])('empty status %s stays readable with no projects', (status) => {
    const view = readSimilarProjects(body(status, []));
    expect(view).toEqual({ status, minimum: 5, frameworks: ['HORIZON', 'H2020'], projects: [] });
  });

  test('the searched programmes come from meta.frameworks (the attribution names them); none when absent', () => {
    expect(readSimilarProjects({ success: true, status: 'ok', minimum: 5, data: [project('1')] })?.frameworks).toEqual([]);
    const withMeta = { ...body('ok', [project('1')]), meta: { frameworks: ['HORIZON', '', 7, 'H2020'] } };
    expect(readSimilarProjects(withMeta)?.frameworks).toEqual(['HORIZON', 'H2020']);
  });

  test('unknown status, failure body or missing data is unreadable (the box shows an error)', () => {
    expect(readSimilarProjects(body('maybe', []))).toBeNull();
    expect(readSimilarProjects({ success: false, error: 'internal_error' })).toBeNull();
    expect(readSimilarProjects({ success: true, status: 'ok' })).toBeNull();
    expect(readSimilarProjects(null)).toBeNull();
  });
});

describe('orderedMembers', () => {
  test('coordinator first, not repeated', () => {
    const view = readSimilarProjects(
      body('ok', [project('1', { consortium: { size: 2, countries: [], coordinator: member('c', 'coordinator'), members: [member('p'), member('c', 'coordinator')] } })]),
    );
    const p = view?.projects[0];
    expect(p && orderedMembers(p).map((m) => m.organisationId)).toEqual(['c', 'p']);
  });
});

describe('NG-16 outputs and duration', () => {
  test('outputs absent from the answer stay null (shown as "veri hazırlanıyor"), never an empty list', () => {
    const view = readSimilarProjects(body('ok', [project('1')]));
    expect(view?.projects[0]?.outputs).toBeNull();
  });

  test('outputs present: kept as strings; an empty array means the record has none', () => {
    const view = readSimilarProjects(body('ok', [project('1', { outputs: ['Toolkit', 7, ''] }), project('2', { outputs: [] })]));
    expect(view?.projects[0]?.outputs).toEqual(['Toolkit']);
    expect(view?.projects[1]?.outputs).toEqual([]);
  });

  test('duration counts both ends in whole months', () => {
    expect(durationMonths('2024-01-01', '2027-12-31')).toBe(48);
    expect(durationMonths('2024-03-01', '2024-03-31')).toBe(1);
  });

  test('duration is null (shown as unknown) when a date is missing, unreadable or reversed', () => {
    expect(durationMonths(null, '2027-12-31')).toBeNull();
    expect(durationMonths('2024-01-01', null)).toBeNull();
    expect(durationMonths('not-a-date', '2027-12-31')).toBeNull();
    expect(durationMonths('2027-12-31', '2024-01-01')).toBeNull();
  });

  test('404 (topic the API does not know yet) is shown as data preparing, not hidden (NG-495)', () => {
    const answer = similarBoxAnswer(404, { success: false, error: 'topic_not_found' });
    expect(answer).toEqual({ kind: 'ready', view: expect.objectContaining({ status: 'no_data', projects: [] }) });
  });

  test('400, 401 and 403 (refused, not allowed) stay hidden (NG-495)', () => {
    for (const status of [400, 401, 403]) {
      expect(similarBoxAnswer(status, { success: false })).toEqual({ kind: 'hidden' });
    }
  });

  test('403 NG_FEATURE_NOT_IN_PLAN is the upgrade prompt; other failures are errors', () => {
    expect(similarBoxAnswer(403, { code: 'NG_FEATURE_NOT_IN_PLAN' })).toEqual({ kind: 'upgrade' });
    expect(similarBoxAnswer(500, {})).toEqual({ kind: 'error' });
    expect(similarBoxAnswer(200, { status: 'unknown_status' })).toEqual({ kind: 'error' });
  });
});
