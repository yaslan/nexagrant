import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EMAIL_TOKEN_EXEMPT, expectedAppOrigin, refuseForeignOrigin } from './request-origin';

// NG-659: the origin guard lives at the top of each write handler (not in src/proxy.ts),
// so a new write route that forgets the call would silently skip it. This test fails then.

const API_ROOT = join(process.cwd(), 'src', 'app', 'api');
const WRITE_HANDLER = /^export async function (POST|PUT|PATCH|DELETE)\(/m;
const EXEMPT = [`${sep}auth${sep}`, `${sep}webhooks${sep}`, `${sep}csp-report${sep}`];

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === 'route.ts' ? [full] : [];
  });
}

/** `src/app/api/email/opt-out/route.ts` → `/api/email/opt-out` (the pathname the guard sees). */
function routePathOf(file: string): string {
  return `/api/${relative(API_ROOT, dirname(file)).split(sep).join('/')}`;
}

describe('origin guard covers every session write route (NG-659)', () => {
  const writeRoutes = routeFiles(API_ROOT).filter((file) => WRITE_HANDLER.test(readFileSync(file, 'utf8')));

  it('finds the write routes (guard against an empty scan)', () => {
    expect(writeRoutes.length).toBeGreaterThan(30);
  });

  it('the token exemption is exactly the three opt-out routes, each with a reason (NG-659 L-1)', () => {
    expect([...EMAIL_TOKEN_EXEMPT.keys()].sort()).toEqual([
      '/api/email/opt-out',
      '/api/email/resubscribe',
      '/api/email/resubscribe-request',
    ]);
    for (const reason of EMAIL_TOKEN_EXEMPT.values()) expect(reason.length).toBeGreaterThan(20);
  });

  it('every token-exempt route is a real write route in the scan', () => {
    const found = writeRoutes.map(routePathOf);
    for (const path of EMAIL_TOKEN_EXEMPT.keys()) expect(found).toContain(path);
  });

  for (const file of writeRoutes) {
    const rel = relative(process.cwd(), file);
    const tokenExempt = EMAIL_TOKEN_EXEMPT.has(routePathOf(file));
    const exempt = tokenExempt || EXEMPT.some((part) => file.includes(part));
    if (exempt) {
      it(`${rel} is exempt (own auth, signature or no browser)`, () => {
        expect(readFileSync(file, 'utf8')).not.toContain('refuseForeignOrigin(');
      });
    } else {
      it(`${rel} calls refuseForeignOrigin before reading the body`, () => {
        const text = readFileSync(file, 'utf8');
        const call = text.indexOf('refuseForeignOrigin(');
        expect(call).toBeGreaterThan(-1);
        // The call must come before any body read in the handler.
        const bodyRead = text.search(/await (req|request|_req)\.(formData|json|text|arrayBuffer)\(/);
        if (bodyRead !== -1) expect(call).toBeLessThan(bodyRead);
      });
    }
  }
});

describe('refuseForeignOrigin (Request-based)', () => {
  const own = expectedAppOrigin();
  const write = (origin?: string) =>
    new Request('http://localhost/api/feedback', {
      method: 'POST',
      headers: origin === undefined ? {} : { origin },
    });

  it('yabancı Origin ile yazma: 403 FOREIGN_ORIGIN, no-store', async () => {
    const res = refuseForeignOrigin(write('https://evil.example'));
    expect(res?.status).toBe(403);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(await res?.json()).toEqual({ error: 'Forbidden', code: 'FOREIGN_ORIGIN' });
  });

  it('kendi Origin ile yazma: null (devam)', () => {
    expect(refuseForeignOrigin(write(own))).toBeNull();
  });

  it('Origin yok: null (sunucu tarafı istemci)', () => {
    expect(refuseForeignOrigin(write())).toBeNull();
  });

  it('Origin: null (opak) yazma: 403', () => {
    expect(refuseForeignOrigin(write('null'))?.status).toBe(403);
  });

  it('URL çözülemezse yöntemle karar verir: yabancı Origin ile yazma 403 (fail closed)', () => {
    const unreadable = { method: 'POST', url: 'not a url', headers: new Headers({ origin: 'https://evil.example' }) } as unknown as Request;
    expect(refuseForeignOrigin(unreadable)?.status).toBe(403);
  });

  it('Origin yoksa URL okunmaz, null döner', () => {
    const unreadable = { method: 'POST', url: 'not a url', headers: new Headers() } as unknown as Request;
    expect(refuseForeignOrigin(unreadable)).toBeNull();
  });

  it('GET: kontrol edilmez', () => {
    const get = new Request('http://localhost/api/feedback', { method: 'GET', headers: { origin: 'https://evil.example' } });
    expect(refuseForeignOrigin(get)).toBeNull();
  });

  // NG-659 L-1: the opt-out confirm form on a no-referrer page sends `Origin: null`; the
  // one-click RFC 8058 POST sends none. Both reach the handler (the token is the check).
  const to = (path: string, origin?: string) =>
    new Request(`http://localhost${path}?t=x`, { method: 'POST', headers: origin === undefined ? {} : { origin } });

  it('token-exempt route: Origin: null (opaque, no-referrer form) is not refused', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out', 'null'))).toBeNull();
    expect(refuseForeignOrigin(to('/api/email/resubscribe', 'null'))).toBeNull();
    expect(refuseForeignOrigin(to('/api/email/resubscribe-request', 'null'))).toBeNull();
  });

  it('token-exempt route: a foreign Origin is not refused either (the token is the authority)', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out', 'https://evil.example'))).toBeNull();
  });

  it('a route that only looks like a token-exempt one is still checked (exact match)', () => {
    expect(refuseForeignOrigin(to('/api/email/opt-out-x', 'null'))?.status).toBe(403);
    expect(refuseForeignOrigin(to('/api/email/resubscribe/x', 'https://evil.example'))?.status).toBe(403);
  });
});
