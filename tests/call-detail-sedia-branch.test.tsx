// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import trMessages from '../messages/tr.json';
import enMessages from '../messages/en.json';

/**
 * NG-13 (K1-2): the SEDIA branch of the call detail page. A live SEDIA topic that does not publish
 * `typesOfAction` or `frameworkProgramme` must show "Bilinmiyor" / "Unknown" in the header badges,
 * never the invented 'Grant' or 'EU Funding' defaults the adapter used to write.
 */

const state = vi.hoisted(() => ({
  locale: 'tr' as 'tr' | 'en',
  topic: null as Record<string, unknown> | null,
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));

vi.mock('next-intl/server', async () => {
  const catalogues = {
    tr: (await import('../messages/tr.json')).default,
    en: (await import('../messages/en.json')).default,
  } as const;
  return {
    getTranslations: async (namespace: string) => {
      return (key: string, values?: Record<string, string | number>) => {
        const messages = catalogues[state.locale] as unknown as Record<string, Record<string, string>>;
        const template = messages[namespace]?.[key] ?? key;
        return Object.entries(values ?? {}).reduce(
          (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
          template,
        );
      };
    },
  };
});

// No stored topic: the page falls through to the live SEDIA adapter.
vi.mock('@/lib/db', () => ({
  prisma: { topic: { findFirst: vi.fn(async () => null) } },
  withTenant: async (_tenantId: string, cb: (tx: unknown) => unknown) => cb({}),
}));
// NG-658: with M5 open the page looks up a live opportunity for the call; this call has none.
vi.mock('@/lib/k5-pipeline/call-opportunity', () => ({
  findLiveCallOpportunityId: async () => null,
  lockCallOpportunityRef: async () => undefined,
}));
vi.mock('@/lib/calls/topic-ref', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/calls/topic-ref')>()),
  canonicalTopicRef: async (_tx: unknown, raw: string | null | undefined) => raw ?? null,
}));

// NG-454: the page resolves a code it has not stored through `resolveTopicByCode` (exact SEDIA
// lookup + idempotent store). Here SEDIA has the topic and the store did not happen, so the page
// renders the live record: the branch this file tests. The lookup itself is pinned by
// tests/calls-resolve-topic.test.ts.
vi.mock('@/lib/calls/resolve-topic', () => ({
  resolveTopicByCode: async () => (state.topic ? { kind: 'live', topic: state.topic } : { kind: 'not_found' }),
}));

// NG-658: the call page reads the M5 state; this test is about the Sedia branch, so M5 is open.
vi.mock('@/lib/modules/access', () => ({
  checkModuleAccess: vi.fn(async () => ({ allowed: true, status: 'ON', reason: 'OK' })),
  assertModuleAccess: vi.fn(async () => undefined),
}));
// The owner may view proposals and manage modules, so the button area (the add button or the closed
// note) is rendered and the new cases can see it.
vi.mock('@/lib/tenant', () => ({
  requireTenantPage: async () => ({ role: 'TENANT_OWNER', tenantId: 'tenant-1' }),
}));

vi.mock('@/lib/workspaces', () => ({
  normalizeWorkspaceSlug: (slug: string) => slug,
  resolveScopedWorkspace: async () => ({ slug: 'acme' }),
}));

vi.mock('@/lib/routes', () => ({
  getWorkspaceRoute: () => '/x',
  publicCallDetailHref: () => '/x',
}));

vi.mock('@/app/[locale]/(app)/[workspace]/calls/[id]/add-button', () => ({
  default: () => React.createElement('button', { type: 'button', 'data-testid': 'add-to-pipeline' }, 'add'),
}));

vi.mock('@/app/[locale]/(app)/[workspace]/relationships/actions', () => ({
  createRelationship: async () => undefined,
}));

vi.mock('@/modules/m1/ui/partner-search/PartnerSignalBox', () => ({
  PartnerSignalBox: () => null,
}));

// PrepWarning and AiSummaryBox are async server components (BE-06 has no source yet); the client
// renderer cannot mount them, and neither is part of the SEDIA branch under test.
vi.mock('@/components/calls/CallDetailSections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/calls/CallDetailSections')>();
  return { ...actual, PrepWarning: () => null, AiSummaryBox: () => null };
});

import CallDetailsPage from '@/app/[locale]/(app)/[workspace]/calls/[id]/page';

afterEach(() => {
  cleanup();
  state.locale = 'tr';
  state.topic = null;
});

const TOPIC_ID = 'HORIZON-CL5-2026-01-TEST';

function sediaTopic(overrides: Record<string, unknown>) {
  return {
    identifier: TOPIC_ID,
    title: 'Açık kaynak iklim modelleri',
    status: 'OPEN',
    typeOfAction: null,
    frameworkProgramme: null,
    budgetPerProjectCents: null,
    numProjects: null,
    deadlines: [],
    description: null,
    keywords: [],
    ...overrides,
  };
}

async function renderDetail(locale: 'tr' | 'en') {
  state.locale = locale;
  const element = await CallDetailsPage({
    params: Promise.resolve({ id: TOPIC_ID, workspace: 'acme', locale }),
  });
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'tr' ? trMessages : enMessages}>
      {element}
    </NextIntlClientProvider>,
  );
}

describe('call detail page, SEDIA branch with missing fields', () => {
  test('an unpublished typesOfAction and frameworkProgramme show "Bilinmiyor", never the old defaults', async () => {
    state.topic = sediaTopic({ typeOfAction: null, frameworkProgramme: null });

    await renderDetail('tr');

    expect(screen.getAllByText('Bilinmiyor').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('Grant')).toBeNull();
    expect(screen.queryByText('EU Funding')).toBeNull();
  });

  test('an unpublished field shows "Unknown" in the English locale', async () => {
    state.topic = sediaTopic({ typeOfAction: null, frameworkProgramme: null });

    await renderDetail('en');

    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('Grant')).toBeNull();
    expect(screen.queryByText('EU Funding')).toBeNull();
  });

  test('a published typesOfAction is shown as the source gives it', async () => {
    state.topic = sediaTopic({
      typeOfAction: 'Research and Innovation Action',
      frameworkProgramme: 'Horizon Europe',
    });

    await renderDetail('tr');

    expect(screen.getByText('Research and Innovation Action')).toBeTruthy();
    expect(screen.getByText('Horizon Europe')).toBeTruthy();
    expect(screen.queryByText('Bilinmiyor')).toBeNull();
  });
});

// NG-683 B-1: the live branch takes the next deadline from the adapter (`nextDeadlineAt`, computed
// with the call's own multiple cut-off flag), never by recomputing it with a constant. The values
// below are what `normalizeResult` writes: a single-stage pick is the first date (even when it has
// passed), a multiple cut-off pick is the earliest round still ahead.
const PAST_STAGE = { stage: 1, at: '2020-03-01T17:00:00.000Z', tz: 'Europe/Brussels' };
const FUTURE_STAGE = { stage: 2, at: '2099-09-01T17:00:00.000Z', tz: 'Europe/Brussels' };

describe('call detail page, SEDIA branch: next deadline from the adapter (NG-683 B-1)', () => {
  test('a two-stage call whose first stage has passed reads CLOSED, with the closed note and no add button', async () => {
    state.topic = sediaTopic({
      status: 'OPEN',
      deadlines: [PAST_STAGE, FUTURE_STAGE],
      nextDeadlineAt: PAST_STAGE.at,
    });

    await renderDetail('tr');

    expect(screen.getByTestId('call-status-badge').textContent).toBe('KAPANDI');
    expect(screen.getByTestId('call-closed-note')).toBeTruthy();
    expect(screen.queryByTestId('add-to-pipeline')).toBeNull();
  });

  test('a multiple cut-off call whose first round has passed stays OPEN while a later round is ahead', async () => {
    state.topic = sediaTopic({
      status: 'OPEN',
      deadlines: [PAST_STAGE, FUTURE_STAGE],
      nextDeadlineAt: FUTURE_STAGE.at,
    });

    await renderDetail('tr');

    expect(screen.getByTestId('call-status-badge').textContent).toBe('AÇIK');
    expect(screen.queryByTestId('call-closed-note')).toBeNull();
    expect(screen.getByTestId('add-to-pipeline')).toBeTruthy();
  });

  test('an OPEN call without any deadline stays OPEN and offers the add button', async () => {
    state.topic = sediaTopic({ status: 'OPEN', deadlines: [], nextDeadlineAt: null });

    await renderDetail('tr');

    expect(screen.getByTestId('call-status-badge').textContent).toBe('AÇIK');
    expect(screen.queryByTestId('call-closed-note')).toBeNull();
    expect(screen.getByTestId('add-to-pipeline')).toBeTruthy();
  });
});
