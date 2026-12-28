// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import trMessages from '../../../../messages/tr.json';
import { CallFitScreen } from './call-fit-screen';

function renderScreen() {
  return render(
    <NextIntlClientProvider locale="tr" messages={trMessages} timeZone="Europe/Istanbul">
      <CallFitScreen locale="tr" workspace="ws" />
    </NextIntlClientProvider>,
  );
}

const renewsAt = '2027-01-31T21:00:00.000Z';
const cappedAllowance = { limit: 3, used: 1, remaining: 2, renewsAt };

function lockedRow(identifier: string, title: string) {
  return {
    identifier,
    title,
    recommended: true,
    deadline: '2027-03-01T12:00:00.000Z',
    deadlineTz: 'Europe/Brussels',
    missingInfo: [],
    locked: true,
  };
}

function listBody(items: unknown[], extra: Record<string, unknown> = {}) {
  return {
    asOf: '2026-12-28T00:00:00.000Z',
    recommendedCount: 1,
    page: 1,
    totalPages: 1,
    total: items.length,
    allowance: cappedAllowance,
    items,
    ...extra,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function stubFetch(route: Route) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    return route(url, init);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls, posts: () => calls.filter((c) => c.method === 'POST') };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CallFitScreen: reading the list never spends a check', () => {
  test('mount issues only GET of one page of 50; no POST', async () => {
    const net = stubFetch(() => json(200, listBody([lockedRow('A', 'Çağrı A')])));
    renderScreen();
    await screen.findByTestId('call-fit-list');
    expect(net.calls.map((c) => [c.method, c.url])).toEqual([['GET', '/api/m0/open-calls?page=1&pageSize=50']]);
    expect(net.posts()).toHaveLength(0);
  });

  test('a locked row shows title, recommended flag and the open button, but no score', async () => {
    stubFetch(() => json(200, listBody([lockedRow('A', 'Çağrı A')])));
    renderScreen();
    const row = await screen.findByTestId('call-fit-row');
    expect(row.getAttribute('data-locked')).toBe('true');
    expect(within(row).getByText('Çağrı A')).toBeTruthy();
    expect(within(row).getByText('Önerilen')).toBeTruthy();
    expect(within(row).getByRole('button', { name: /Çağrı A için puanı ve gerekçeyi aç/ })).toBeTruthy();
    expect(screen.queryByTestId('call-fit-score')).toBeNull();
  });

  test('the allowance line shows used / limit and a renewal date, never null', async () => {
    stubFetch(() => json(200, listBody([lockedRow('A', 'Çağrı A')])));
    renderScreen();
    const line = await screen.findByTestId('call-fit-allowance');
    expect(line.textContent).toContain('1 / 3');
    expect(line.textContent).toContain('Kalan: 2');
    expect(line.textContent).toMatch(/Haklar .+ tarihinde yenilenir/);
    expect(line.textContent).not.toMatch(/null/);
  });

  test('an unlimited plan shows the unlimited sentence and no number', async () => {
    stubFetch(() =>
      json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: { limit: null, used: 0, remaining: null, renewsAt } })),
    );
    renderScreen();
    const line = await screen.findByTestId('call-fit-allowance');
    expect(line.textContent).toBe('Bu planda kontrol sınırsızdır.');
  });
});

describe('CallFitScreen: opening a locked call', () => {
  test('one click sends one POST with the identifier and shows the score, rationale and charged notice', async () => {
    const opened = {
      identifier: 'A',
      title: 'Çağrı A',
      recommended: true,
      deadline: '2027-03-01T12:00:00.000Z',
      deadlineTz: 'Europe/Brussels',
      missingInfo: [],
      locked: false,
      status: 'scored',
      score: 72.4,
      criteria: [{ criterion: 'country', state: 'scored', points: 25, max: 25, code: 'ULKE_UYGUN' }],
    };
    const net = stubFetch((url) => {
      if (url.includes('/check')) return json(200, { asOf: 'x', charged: true, allowance: { ...cappedAllowance, used: 2, remaining: 1 }, item: opened });
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    const button = await screen.findByRole('button', { name: /Çağrı A için/ });
    fireEvent.click(button);

    await waitFor(() => expect(screen.getByTestId('call-fit-score').textContent).toContain('72 / 100'));
    expect(net.posts()).toHaveLength(1);
    expect(net.posts()[0]?.body).toEqual({ identifier: 'A' });
    expect(screen.getByTestId('call-fit-notice').textContent).toBe('Bu açılış bu ayki 1 kontrol hakkınızı kullandı.');
    expect(screen.getByTestId('call-fit-score').textContent).toContain('iç ön değerlendirme');
    expect(screen.getByText('Ülke şartı uyuyor.')).toBeTruthy();
    expect(screen.getByText('Seçilme garantisi değildir.')).toBeTruthy();
    expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3');
  });

  test('a double click while the first request is in flight sends only one POST', async () => {
    let release: (r: Response) => void = () => {};
    const net = stubFetch((url) => {
      if (url.includes('/check')) return new Promise<Response>((resolve) => (release = resolve));
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    const button = await screen.findByRole('button', { name: /Çağrı A için/ });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(net.posts()).toHaveLength(1);
    release(json(200, { charged: false, allowance: cappedAllowance, item: { ...lockedRow('A', 'Çağrı A'), locked: false, status: 'scored', score: 10, criteria: [] } }));
    await waitFor(() => expect(screen.getByTestId('call-fit-notice').textContent).toContain('hak kullanılmadı'));
    expect(net.posts()).toHaveLength(1);
  });

  test('403 NG_PLAN_LIMIT_REACHED shows used / limit and the renewal date, and no check is spent by the page', async () => {
    const net = stubFetch((url) => {
      if (url.includes('/check')) {
        return json(403, { error: 'Forbidden', code: 'NG_PLAN_LIMIT_REACHED', feature: 'eligibility_check', allowance: { limit: 3, used: 3, remaining: 0, renewsAt } });
      }
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('3 / 3');
    expect(alert.textContent).toMatch(/Haklar .+ tarihinde yenilenir/);
    expect(alert.textContent).not.toMatch(/NG_PLAN_LIMIT_REACHED/);
    expect(net.posts()).toHaveLength(1);
  });

  test('429 shows the seconds from Retry-After', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) return json(429, { error: 'rate_limited' }, { 'Retry-After': '42' });
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Çok fazla istek gönderildi. 42 saniye sonra tekrar deneyin.');
  });

  test('404 call_not_open is said in plain language', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) return json(404, { error: 'call_not_open' });
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Bu çağrı artık açık görünmüyor. Listeyi yenileyin.');
  });
});

describe('CallFitScreen: list states', () => {
  test('409 profile_empty shows the profile guidance with a link, not a raw code', async () => {
    stubFetch(() => json(409, { error: 'profile_empty' }));
    renderScreen();
    const box = await screen.findByTestId('call-fit-profile');
    expect(box.textContent).toContain('Önce profilinizi doldurun.');
    expect(box.querySelector('a')).toBeTruthy();
    expect(box.textContent).not.toContain('profile_empty');
  });

  test('409 profile_incomplete lists the missing fields in plain words', async () => {
    stubFetch(() => json(409, { error: 'profile_incomplete', missing: ['country', 'trlRange'] }));
    renderScreen();
    const box = await screen.findByTestId('call-fit-profile');
    expect(box.textContent).toContain('Eksik alanlar: ülke ve TRL aralığı.');
  });

  test('no open calls shows the empty sentence', async () => {
    stubFetch(() => json(200, listBody([], { total: 0, recommendedCount: 0 })));
    renderScreen();
    expect((await screen.findByTestId('call-fit-empty')).textContent).toBe('Profilinize uygun açık çağrı bulunmuyor.');
  });

  test('TRL unknown and missing info show the sentence for the missing field, not the raw token', async () => {
    stubFetch(() => json(200, listBody([{ ...lockedRow('A', 'Çağrı A'), missingInfo: ['call.trl', 'profile.keywords'] }])));
    renderScreen();
    const row = await screen.findByTestId('call-fit-row');
    expect(within(row).getByText("Çağrının TRL bilgisi (karşılaştırılmadı)")).toBeTruthy();
    expect(row.textContent).not.toContain('call.trl');
  });

  test('500 shows the generic sentence with a retry button and no status code', async () => {
    let fail = true;
    stubFetch(() => (fail ? json(500, { error: 'boom' }) : json(200, listBody([lockedRow('A', 'Çağrı A')]))));
    renderScreen();
    const alert = await screen.findByTestId('call-fit-error');
    expect(alert.textContent).toContain('Beklenmeyen bir hata oluştu.');
    expect(alert.textContent).not.toMatch(/500|boom/);
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Yeniden dene' }));
    await screen.findByTestId('call-fit-list');
  });

  test('a network failure shows the connection sentence', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    renderScreen();
    expect((await screen.findByTestId('call-fit-error')).textContent).toContain('Bağlantı kurulamadı.');
  });

  test('an unlimited plan that has used checks never prints null or undefined', async () => {
    stubFetch(() => json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: { limit: null, used: 5, remaining: null, renewsAt } })));
    renderScreen();
    const line = await screen.findByTestId('call-fit-allowance');
    expect(line.textContent).not.toMatch(/null|undefined/);
  });
});

describe('CallFitScreen: paging', () => {
  test('load more asks for the next page and appends it without repeats', async () => {
    const net = stubFetch((url) => {
      if (url.includes('page=2')) {
        return json(200, listBody([lockedRow('B', 'Çağrı B')], { page: 2, totalPages: 2, total: 2 }));
      }
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { totalPages: 2, total: 2 }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha fazla çağrı göster' }));
    await waitFor(() => expect(screen.getAllByTestId('call-fit-row')).toHaveLength(2));
    expect(net.calls.map((c) => c.url)).toEqual([
      '/api/m0/open-calls?page=1&pageSize=50',
      '/api/m0/open-calls?page=2&pageSize=50',
    ]);
    expect(net.posts()).toHaveLength(0);
  });
});
