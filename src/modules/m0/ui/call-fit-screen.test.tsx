// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    openCalls: items.length,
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
    expect(screen.getByTestId('call-fit-notice').textContent).toBe('Bu açılış bu ayki 1 kontrol hakkınızı kullandı. Kalan hak: 1.');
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

  test('403 NG_PLAN_LIMIT_REACHED: no red alert; the row keeps the used-up line; the live region says it once; focus stays on the row', async () => {
    const net = stubFetch((url) => {
      if (url.includes('/check')) {
        return json(403, { error: 'Forbidden', code: 'NG_PLAN_LIMIT_REACHED', feature: 'eligibility_check', allowance: { limit: 3, used: 3, remaining: 0, renewsAt } });
      }
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    const exhausted = await screen.findByTestId('call-fit-exhausted');
    expect(exhausted.textContent).toMatch(/Bu ay kontrol hakkınız bitti\. Haklar .+ tarihinde yenilenir/);
    expect(screen.queryByRole('alert')).toBeNull();
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toMatch(/Bu ay kontrol hakkınız bitti\. Haklar .+ tarihinde yenilenir/);
    await waitFor(() => expect(document.activeElement?.id).toBe('call-fit-A'));
    expect(screen.queryByRole('button', { name: /Çağrı A için/ })).toBeNull();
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

  test('NG-667: a 503 from a full queue on the list is said in plain Turkish, not as an error code', async () => {
    stubFetch(() => json(503, { error: 'overloaded' }, { 'Retry-After': '5' }));
    renderScreen();
    expect(await screen.findByText('Şu an çok fazla istek işleniyor. Birkaç saniye sonra tekrar deneyin.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('overloaded');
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

  test('no open calls at all says so, not the profile sentence', async () => {
    stubFetch(() => json(200, listBody([], { total: 0, recommendedCount: 0, openCalls: 0 })));
    renderScreen();
    expect((await screen.findByTestId('call-fit-empty')).textContent).toBe('Şu an açık çağrı yok.');
  });

  test('open calls exist but none fits the profile shows the profile sentence', async () => {
    stubFetch(() => json(200, listBody([], { total: 0, recommendedCount: 0, openCalls: 4 })));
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

const openedRow = (identifier: string, title: string, extra: Record<string, unknown> = {}) => ({
  ...lockedRow(identifier, title),
  locked: false,
  recommended: false,
  status: 'scored',
  score: 72.4,
  criteria: [{ criterion: 'country', state: 'scored', points: 25, max: 25, code: 'ULKE_UYGUN' }],
  ...extra,
});

describe('CallFitScreen: NG-630 review fixes', () => {
  test('A-1: with no check left, a locked row has no open button and says the allowance is used up', async () => {
    const net = stubFetch(() =>
      json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: { limit: 3, used: 3, remaining: 0, renewsAt } })),
    );
    renderScreen();
    const row = await screen.findByTestId('call-fit-row');
    expect(within(row).queryByRole('button')).toBeNull();
    expect(within(row).getByTestId('call-fit-exhausted').textContent).toMatch(/^Bu ay kontrol hakkınız bitti\. Haklar .+ tarihinde yenilenir\.$/);
    expect(row.textContent).not.toContain('Kalan hak: 0');
    // One line only: no "use one check" sentence and no second copy of the exhausted text.
    expect(row.textContent).not.toContain('Açmak için bir kontrol hakkı kullanılır');
    expect(row.textContent?.match(/kontrol hakkınız bitti/g)).toHaveLength(1);
    expect(net.posts()).toHaveLength(0);
  });

  test('A-2: a blocked call says "cannot apply" before anything else and shows no score number', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) {
        return json(200, { charged: true, allowance: { ...cappedAllowance, used: 2, remaining: 1 }, item: openedRow('A', 'Çağrı A', { status: 'country_not_eligible', score: 90 }) });
      }
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    const blocked = await screen.findByTestId('call-fit-blocked');
    expect(blocked.textContent).toBe('Bu çağrıya başvuramazsınız: ülke şartı uymuyor.');
    const score = screen.getByTestId('call-fit-score');
    expect(score.textContent).toBe('Uygun olmadığı için puan gösterilmez.');
    expect(score.textContent).not.toMatch(/90/);
    expect(blocked.compareDocumentPosition(score) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('A-2: an applicant-type block gets its own sentence', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) {
        return json(200, { charged: true, allowance: cappedAllowance, item: openedRow('A', 'Çağrı A', { status: 'applicant_type_not_eligible', score: 60 }) });
      }
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    expect((await screen.findByTestId('call-fit-blocked')).textContent).toBe('Bu çağrıya başvuramazsınız: kurum türü şartı uymuyor.');
  });

  test('A-3: after a successful open, keyboard focus moves to the opened row heading (its button is gone)', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) return json(200, { charged: true, allowance: { ...cappedAllowance, used: 2, remaining: 1 }, item: openedRow('A', 'Çağrı A') });
      return json(200, listBody([lockedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2 }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    await screen.findByTestId('call-fit-score');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Çağrı A'));
    expect(document.activeElement?.tagName).toBe('H2');
  });

  test('A-4: the notice also sits beside the opened row, hidden from assistive tech; the live region reads it once', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) return json(200, { charged: true, allowance: { ...cappedAllowance, used: 2, remaining: 1 }, item: openedRow('A', 'Çағrı A') });
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    const rowCopy = await screen.findByTestId('call-fit-row-notice');
    expect(rowCopy.textContent).toBe('Bu açılış bu ayki 1 kontrol hakkınızı kullandı. Kalan hak: 1.');
    expect(rowCopy.getAttribute('aria-hidden')).toBe('true');
    const live = screen.getByTestId('call-fit-notice').closest('[aria-live="polite"]');
    expect(live?.textContent).toBe('Bu açılış bu ayki 1 kontrol hakkınızı kullandı. Kalan hak: 1.');
    expect(document.querySelectorAll('[aria-hidden="true"][data-testid="call-fit-row-notice"]')).toHaveLength(1);
  });

  test('A-5: a list page that was read before an opening finished does not take the allowance back', async () => {
    let releasePage2: (r: Response) => void = () => {};
    const staleAllowance = { limit: 3, used: 1, remaining: 2, renewsAt };
    const freshAllowance = { limit: 3, used: 2, remaining: 1, renewsAt };
    stubFetch((url) => {
      if (url.includes('page=2')) return new Promise<Response>((resolve) => (releasePage2 = resolve));
      if (url.includes('/check')) return json(200, { charged: true, allowance: freshAllowance, item: openedRow('A', 'Çağrı A') });
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { totalPages: 2, total: 2, allowance: staleAllowance }));
    });
    renderScreen();
    await screen.findByTestId('call-fit-list');
    fireEvent.click(screen.getByRole('button', { name: 'Daha fazla çağrı göster' }));
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    await waitFor(() => expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3'));
    releasePage2(json(200, listBody([lockedRow('B', 'Çağrı B')], { page: 2, totalPages: 2, total: 2, allowance: staleAllowance })));
    await waitFor(() => expect(screen.getAllByTestId('call-fit-row')).toHaveLength(2));
    expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3');
    expect(screen.getByTestId('call-fit-allowance').textContent).not.toContain('1 / 3');
  });
});

describe('CallFitScreen: review round 3 (NG-630 E-1, Ö-1, Ö-2, Ö-4 and notes)', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  test('E-1: the allowance line is not a live region; an opening changes exactly one live region, and it says what is left', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) return json(200, { charged: true, allowance: { ...cappedAllowance, used: 2, remaining: 1 }, item: openedRow('A', 'Çağrı A') });
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    await screen.findByTestId('call-fit-row');
    const allowanceBox = screen.getByTestId('call-fit-allowance');
    expect(allowanceBox.getAttribute('role')).toBeNull();
    expect(allowanceBox.querySelector('[role="status"], [aria-live]')).toBeNull();
    const regions = () => Array.from(document.querySelectorAll('[role="status"], [aria-live]'));
    const before = new Map(regions().map((el) => [el, el.textContent]));
    fireEvent.click(screen.getByRole('button', { name: /Çağrı A için/ }));
    await screen.findByTestId('call-fit-notice');
    const changed = regions().filter((el) => el.textContent !== before.get(el));
    expect(changed).toHaveLength(1);
    expect(changed[0]?.textContent).toBe('Bu açılış bu ayki 1 kontrol hakkınızı kullandı. Kalan hak: 1.');
  });

  test('Ö-1: after renewsAt passes, returning to the tab sends one list GET; before it, or when hidden, nothing is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T20:50:00.000Z'));
    const exhausted = { limit: 3, used: 3, remaining: 0, renewsAt: '2026-12-31T21:00:00.000Z' };
    const renewed = { limit: 3, used: 0, remaining: 3, renewsAt: '2027-01-31T21:00:00.000Z' };
    let listCalls = 0;
    const net = stubFetch(() => {
      listCalls += 1;
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: listCalls === 1 ? exhausted : renewed }));
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    renderScreen();
    await screen.findByTestId('call-fit-exhausted');
    const gets = () => net.calls.filter((c) => c.method === 'GET').length;

    window.dispatchEvent(new Event('focus'));
    expect(gets()).toBe(1);

    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(gets()).toBe(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(gets()).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('call-fit-exhausted')).toBeNull());
    expect(screen.getByTestId('call-fit-allowance').textContent).toContain('0 / 3');
    expect(screen.getByRole('button', { name: /Çağrı A için/ })).toBeTruthy();

    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(gets()).toBe(2);
    expect(net.posts()).toHaveLength(0);
  });

  test('Ö-1: taking the window focus after renewsAt also reloads the list once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const exhausted = { limit: 3, used: 3, remaining: 0, renewsAt: '2026-12-31T21:00:00.000Z' };
    const renewed = { limit: 3, used: 0, remaining: 3, renewsAt: '2027-01-31T21:00:00.000Z' };
    let listCalls = 0;
    const net = stubFetch(() => {
      listCalls += 1;
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: listCalls === 1 ? exhausted : renewed }));
    });
    renderScreen();
    await screen.findByTestId('call-fit-exhausted');
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.queryByTestId('call-fit-exhausted')).toBeNull());
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(net.posts()).toHaveLength(0);
  });

  test('Ö-2: two clicks before the button is disabled send one check POST (the synchronous guard)', async () => {
    const net = stubFetch((url) => {
      if (url.includes('/check')) return new Promise<Response>(() => {});
      return json(200, listBody([lockedRow('A', 'Çağrı A')]));
    });
    renderScreen();
    const button = await screen.findByRole('button', { name: /Çağrı A için/ });
    expect(button.hasAttribute('disabled')).toBe(false);
    act(() => {
      button.click();
      button.click();
    });
    expect(net.calls.filter((c) => c.url === '/api/m0/open-calls/check')).toHaveLength(1);
    expect(net.posts()).toHaveLength(1);
  });

  test('Ö-4: with a locked row the order note says recommended calls come first; with every row open it keeps the score sentence', async () => {
    stubFetch(() => json(200, listBody([lockedRow('A', 'Çağrı A'), openedRow('B', 'Çağrı B')], { total: 2 })));
    const { unmount } = renderScreen();
    await screen.findByTestId('call-fit-list');
    expect(screen.getByText(/Önerilen çağrılar üstte gösterilir\./, { selector: 'p' })).toBeTruthy();
    expect(screen.queryByText(/Liste puana göre sıralıdır/)).toBeNull();
    unmount();

    stubFetch(() => json(200, listBody([openedRow('A', 'Çağrı A'), openedRow('B', 'Çağrı B')], { total: 2 })));
    renderScreen();
    await screen.findByTestId('call-fit-list');
    expect(screen.getByText(/Liste puana göre sıralıdır\./, { selector: 'p' })).toBeTruthy();
    expect(screen.queryByText(/Önerilen çağrılar üstte/)).toBeNull();
  });

  test('network error on open: one list GET refreshes the allowance and the row, no second POST; an opened row drops the error and says it is open', async () => {
    let listCalls = 0;
    const net = stubFetch((url) => {
      if (url.includes('/check')) throw new TypeError('Failed to fetch');
      listCalls += 1;
      if (listCalls === 1) return json(200, listBody([lockedRow('A', 'Çağrı A')]));
      return json(200, listBody([openedRow('A', 'Çağrı A')], { allowance: { ...cappedAllowance, used: 2, remaining: 1 } }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    await waitFor(() => expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3'));
    await waitFor(() => expect(screen.getByTestId('call-fit-row').getAttribute('data-locked')).toBe('false'));
    expect(screen.queryByText('Bağlantı kurulamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.')).toBeNull();
    expect(screen.getByTestId('call-fit-notice').textContent).toBe('Çağrı açıldı. Kalan hak: 1.');
    expect(net.posts()).toHaveLength(1);
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  test('network error on open: when the list still shows the row locked, the error stays and no opening is claimed', async () => {
    let listCalls = 0;
    const net = stubFetch((url) => {
      if (url.includes('/check')) throw new TypeError('Failed to fetch');
      listCalls += 1;
      if (listCalls === 1) return json(200, listBody([lockedRow('A', 'Çağrı A')]));
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: { ...cappedAllowance, used: 1, remaining: 2 } }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    await waitFor(() => expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2));
    await waitFor(() => expect(screen.getByText('Bağlantı kurulamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.')).toBeTruthy());
    expect(screen.getByTestId('call-fit-row').getAttribute('data-locked')).toBe('true');
    expect(screen.queryByTestId('call-fit-notice')).toBeNull();
    expect(net.posts()).toHaveLength(1);
  });

  test('error.moduleOff: a member is told the workspace admin can turn it on, with no settings path', async () => {
    stubFetch(() => json(403, { code: 'MODULE_OFF' }));
    renderScreen();
    await screen.findByTestId('call-fit-error');
    expect(screen.getByText('Çağrı Uyum Analizi bu kuruluş için kapalı. Çalışma alanı yöneticiniz açabilir.')).toBeTruthy();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('CallFitScreen: review round 4 (NG-630 Ö-A, Ö-B, Ö-D)', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  test('Ö-D: focus and visibilitychange arriving together after renewsAt send one list GET', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const past = { limit: 3, used: 3, remaining: 0, renewsAt: '2026-12-31T21:00:00.000Z' };
    const renewed = { limit: 3, used: 0, remaining: 3, renewsAt: '2027-01-31T21:00:00.000Z' };
    let listCalls = 0;
    const net = stubFetch(() => {
      listCalls += 1;
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: listCalls === 1 ? past : renewed }));
    });
    renderScreen();
    await screen.findByTestId('call-fit-exhausted');
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryByTestId('call-fit-exhausted')).toBeNull());
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(net.posts()).toHaveLength(0);
  });

  test('Ö-B: a renewal that comes while an opening is in flight waits for it, then one list GET follows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const past = { limit: 3, used: 1, remaining: 2, renewsAt: '2026-12-31T21:00:00.000Z' };
    const renewed = { limit: 3, used: 0, remaining: 3, renewsAt: '2027-01-31T21:00:00.000Z' };
    const check = deferred<Response>();
    let listCalls = 0;
    const net = stubFetch((url) => {
      if (url.includes('/check')) return check.promise;
      listCalls += 1;
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: listCalls === 1 ? past : renewed }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    window.dispatchEvent(new Event('focus'));
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    check.resolve(json(200, { charged: true, allowance: { ...past, used: 2, remaining: 1 }, item: openedRow('A', 'Çağrı A') }));
    await waitFor(() => expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('call-fit-allowance').textContent).toContain('0 / 3'));
    expect(net.posts()).toHaveLength(1);
  });

  test('Ö-B: a list read on its way when an opening finished does not take the allowance back; it is read once more', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const past = { limit: 3, used: 1, remaining: 2, renewsAt: '2026-12-31T21:00:00.000Z' };
    const after = { limit: 3, used: 2, remaining: 1, renewsAt: '2026-12-31T21:00:00.000Z' };
    const staleRead = deferred<Response>();
    let listCalls = 0;
    const net = stubFetch((url) => {
      if (url.includes('/check')) return json(200, { charged: true, allowance: after, item: openedRow('A', 'Çağrı A') });
      listCalls += 1;
      if (listCalls === 1) return json(200, listBody([lockedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2, allowance: past }));
      if (listCalls === 2) return staleRead.promise;
      return json(200, listBody([openedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2, allowance: after }));
    });
    renderScreen();
    await screen.findByRole('button', { name: /Çağrı A için/ });
    window.dispatchEvent(new Event('focus'));
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /Çağrı A için/ }));
    await screen.findByTestId('call-fit-notice');
    staleRead.resolve(json(200, listBody([lockedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2, allowance: past })));
    await waitFor(() => expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(3));
    await waitFor(() => expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3'));
    expect(screen.queryByText(/1 \/ 3/)).toBeNull();
    expect(net.posts()).toHaveLength(1);
  });

  test('Ö-A/Ö-B: a list read on its way after a network error does not write back an allowance an opening already passed', async () => {
    const staleRead = deferred<Response>();
    const after = { ...cappedAllowance, used: 2, remaining: 1 };
    let listCalls = 0;
    const net = stubFetch((url) => {
      if (url.includes('/check')) {
        if (net.posts().length === 1) throw new TypeError('Failed to fetch');
        return json(200, { charged: true, allowance: after, item: openedRow('B', 'Çağrı B') });
      }
      listCalls += 1;
      if (listCalls === 1) return json(200, listBody([lockedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2 }));
      if (listCalls === 2) return staleRead.promise;
      return json(200, listBody([openedRow('A', 'Çağrı A'), openedRow('B', 'Çağrı B')], { total: 2, allowance: after }));
    });
    renderScreen();
    fireEvent.click(await screen.findByRole('button', { name: /Çağrı A için/ }));
    await waitFor(() => expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: /Çağrı B için/ }));
    await screen.findByTestId('call-fit-notice');
    staleRead.resolve(json(200, listBody([lockedRow('A', 'Çağrı A'), lockedRow('B', 'Çağrı B')], { total: 2, allowance: cappedAllowance })));
    await waitFor(() => expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(3));
    await waitFor(() => expect(screen.getByTestId('call-fit-allowance').textContent).toContain('2 / 3'));
    expect(screen.queryByText('Bağlantı kurulamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.')).toBeNull();
    expect(net.posts()).toHaveLength(2);
  });
});

describe('CallFitScreen: NG-671 focus in the commit that shows the exhausted line', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  test('NG-671: a focus sent in the same commit that shows "Kalan hak: 0" after renewsAt still reloads the list once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T21:10:00.000Z'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const past = { limit: 3, used: 3, remaining: 0, renewsAt: '2026-12-31T21:00:00.000Z' };
    const renewed = { limit: 3, used: 0, remaining: 3, renewsAt: '2027-01-31T21:00:00.000Z' };
    let listCalls = 0;
    const net = stubFetch(() => {
      listCalls += 1;
      return json(200, listBody([lockedRow('A', 'Çağrı A')], { allowance: listCalls === 1 ? past : renewed }));
    });
    // The event is sent from the DOM mutation that inserts the exhausted line, before any effect of that render has run.
    const sent = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('[data-testid="call-fit-exhausted"]')) return;
        observer.disconnect();
        window.dispatchEvent(new Event('focus'));
        resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    renderScreen();
    await sent;
    await waitFor(() => expect(screen.queryByTestId('call-fit-exhausted')).toBeNull());
    expect(net.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(net.posts()).toHaveLength(0);
  });
});
