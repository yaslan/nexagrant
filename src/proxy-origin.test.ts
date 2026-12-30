import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMiddlewareRouteMatcher } from 'next/dist/shared/lib/router/utils/middleware-route-matcher';

/**
 * NG-659: the proxy refuses a state-changing `/api` request with a foreign `Origin`
 * (403 FOREIGN_ORIGIN) and passes everything else through. The app origin comes
 * from NEXT_PUBLIC_APP_URL, which env.ts reads once at import, so each case stubs
 * it and loads a fresh copy of the proxy.
 */

const requireFromHere = createRequire(import.meta.url);
type MatcherCompiler = {
  getMiddlewareMatchers: (matcher: unknown, nextConfig: object) => Parameters<typeof getMiddlewareRouteMatcher>[0];
};
const { getMiddlewareMatchers } = requireFromHere('next/dist/build/analysis/get-page-static-info') as MatcherCompiler;

async function loadProxy(appUrl: string | undefined, nodeEnv = 'test') {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('TAX_ID_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
  vi.stubEnv('EMAIL_OPTOUT_SECRET', randomBytes(32).toString('base64'));
  vi.stubEnv('NEXT_PUBLIC_APP_URL', appUrl ?? '');
  return import('./proxy');
}

function req(method: string, url: string, origin?: string) {
  const headers: Record<string, string> = {};
  if (origin !== undefined) headers.origin = origin;
  return new NextRequest(url, { method, headers });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('proxy — cross-origin write refusal (NG-659)', () => {
  it('yabancı Origin ile POST /api: 403 FOREIGN_ORIGIN, rota çalışmaz', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    const res = proxy(req('POST', 'http://localhost:3823/api/m0/open-calls/check', 'https://evil.example'));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Forbidden', code: 'FOREIGN_ORIGIN' });
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('%s da reddedilir', async (method) => {
    const { proxy } = await loadProxy('http://localhost:3823');
    const res = proxy(req(method, 'http://localhost:3823/api/saved-searches/x', 'https://evil.example'));
    expect(res.status).toBe(403);
  });

  it('`Origin: null` reddedilir', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    expect(proxy(req('POST', 'http://localhost:3823/api/feedback', 'null')).status).toBe(403);
  });

  it('kendi Origin (e2e portu) geçer: 200 / NextResponse.next', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    const res = proxy(req('POST', 'http://localhost:3823/api/feedback', 'http://localhost:3823'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('canlı: proxy arkasında Origin https://nexagrant.com geçer, başka alan adı 403', async () => {
    const { proxy } = await loadProxy('https://nexagrant.com', 'production');
    expect(proxy(req('POST', 'https://nexagrant.com/api/feedback', 'https://nexagrant.com')).status).toBe(200);
    expect(proxy(req('POST', 'https://nexagrant.com/api/feedback', 'https://evil.example')).status).toBe(403);
  });

  it('Origin yok: geçer (sunucu tarafı istemci / eski tarayıcı)', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    expect(proxy(req('POST', 'http://localhost:3823/api/feedback')).status).toBe(200);
  });

  it('GET yabancı Origin ile geçer (okuma yazma değildir)', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    expect(proxy(req('GET', 'http://localhost:3823/api/health', 'https://evil.example')).status).toBe(200);
  });

  it.each(['/api/auth/callback/google', '/api/webhooks/stripe', '/api/csp-report'])(
    'istisna %s yabancı Origin ile de geçer',
    async (path) => {
      const { proxy } = await loadProxy('http://localhost:3823');
      expect(proxy(req('POST', `http://localhost:3823${path}`, 'https://evil.example')).status).not.toBe(403);
    }
  );

  it('sayfa yolları etkilenmez: yabancı Origin ile POST /tr/login 403 değil', async () => {
    const { proxy } = await loadProxy('http://localhost:3823');
    const res = proxy(req('POST', 'http://localhost:3823/tr/login', 'https://evil.example'));
    expect(res.status).not.toBe(403);
    expect(res.headers.get('content-security-policy')).toBeTruthy();
  });
});

describe('proxy.config.matcher — /api yalnız Origin ile (NG-659)', () => {
  it('Origin başlığı olan /api isteği proxy çalıştırır; olmayanı çalıştırmaz', async () => {
    const { config } = await loadProxy('http://localhost:3823');
    const runs = getMiddlewareRouteMatcher(getMiddlewareMatchers(config.matcher, {}));
    // Next's matcher reads `req.headers` as a plain object (IncomingHttpHeaders), not a Headers.
    expect(runs('/api/feedback', { headers: { origin: 'https://evil.example' } } as never, {})).toBe(true);
    expect(runs('/api/feedback', { headers: {} } as never, {})).toBe(false);
    // The page catch-all is unchanged by this entry.
    expect(runs('/tr/login', { headers: {} } as never, {})).toBe(true);
  });
});
