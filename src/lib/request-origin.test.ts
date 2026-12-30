import { describe, expect, it } from 'vitest';
import { expectedAppOrigin, isForeignOrigin, isOriginCheckedRequest } from './request-origin';

const PROD = { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://nexagrant.com' } as const;
const E2E = { NODE_ENV: 'test', NEXT_PUBLIC_APP_URL: 'http://localhost:3823' } as const;

describe('isOriginCheckedRequest (NG-659 rota kapsamı)', () => {
  it.each([
    ['POST', '/api/m0/open-calls/check'],
    ['POST', '/api/feedback'],
    ['PUT', '/api/saved-searches/x'],
    ['PATCH', '/api/team/members/x'],
    ['DELETE', '/api/gdpr/delete'],
    ['POST', '/api/billing/quote'],
    ['post', '/api/feedback'],
  ])('denetler: %s %s', (method, path) => {
    expect(isOriginCheckedRequest(method, path)).toBe(true);
  });

  it.each([
    ['GET', '/api/m0/open-calls/check'],
    ['HEAD', '/api/feedback'],
    ['OPTIONS', '/api/feedback'],
    // Auth.js ve Google dönüşü: kendi CSRF jetonu var.
    ['POST', '/api/auth/callback/google'],
    ['POST', '/api/auth/[...nextauth]'],
    ['POST', '/api/auth'],
    // Webhook: sağlayıcı imzası; tarayıcı değil, Origin yok.
    ['POST', '/api/webhooks/stripe'],
    ['POST', '/api/webhooks/iyzico'],
    ['POST', '/api/webhooks'],
    // CSP raporu: opak origin'li (sandbox) belgeler `Origin: null` ile yollar.
    ['POST', '/api/csp-report'],
    // Segment sınırı: `/apifoo` ve `/api-docs` API değildir.
    ['POST', '/apifoo'],
    ['POST', '/api-docs'],
    ['POST', '/tr/login'],
  ])('denetlemez: %s %s', (method, path) => {
    expect(isOriginCheckedRequest(method, path)).toBe(false);
  });
});

describe('expectedAppOrigin / isForeignOrigin (NG-659)', () => {
  it('canlıda NEXT_PUBLIC_APP_URL kökeni (proxy arkasında da bu)', () => {
    expect(expectedAppOrigin(PROD)).toBe('https://nexagrant.com');
    expect(isForeignOrigin('https://nexagrant.com', PROD)).toBe(false);
    expect(isForeignOrigin('https://evil.example', PROD)).toBe(true);
    // Aynı site, başka alt alan: yabancı kabul edilir.
    expect(isForeignOrigin('https://www.nexagrant.com', PROD)).toBe(true);
    // Şema farkı: http:// yerine https:// beklenir.
    expect(isForeignOrigin('http://nexagrant.com', PROD)).toBe(true);
  });

  it('e2e portu: BASE_URL (E2E_PORT) kökeni; başka port yabancı', () => {
    expect(expectedAppOrigin(E2E)).toBe('http://localhost:3823');
    expect(isForeignOrigin('http://localhost:3823', E2E)).toBe(false);
    expect(isForeignOrigin('http://localhost:3000', E2E)).toBe(true);
    expect(isForeignOrigin('http://127.0.0.1:3823', E2E)).toBe(true);
  });

  it('`Origin: null` (opak origin) yabancıdır', () => {
    expect(isForeignOrigin('null', PROD)).toBe(true);
  });

  it('Origin başlığı yoksa yabancı değildir (sunucu tarafı istemci, eski tarayıcı)', () => {
    expect(isForeignOrigin(null, PROD)).toBe(false);
  });

  it('kendi kökeni, yol ve sorgu olmadan karşılaştırılır', () => {
    // Tarayıcı Origin'e yol koymaz; ama yanlışlıkla eklenmiş yol de kökeni değiştirmez.
    expect(expectedAppOrigin({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://nexagrant.com/tr' })).toBe(
      'https://nexagrant.com'
    );
  });

  it('canlıda NEXT_PUBLIC_APP_URL yoksa sabit canlı alan adı (hardcode değil: appUrl üzerinden)', () => {
    expect(expectedAppOrigin({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: undefined })).toBe(
      'https://nexagrant.com'
    );
  });
});
