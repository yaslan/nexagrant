import { describe, expect, it } from 'vitest';
import { expectedAppOrigin, isForeignOrigin, isOriginCheckedRequest, isRefusedByOrigin } from './request-origin';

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
    // B-4: the public address form is checked; only its signed-token siblings are exempt.
    ['POST', '/api/email/resubscribe-request'],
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
    // İmzalı token rotaları (opt-out RFC 8058; resubscribe imzalı bağlantı).
    ['POST', '/api/email/opt-out'],
    ['POST', '/api/email/resubscribe'],
    // Segment sınırı: `/apifoo` ve `/api-docs` API değildir.
    ['POST', '/apifoo'],
    ['POST', '/api-docs'],
    ['POST', '/tr/login'],
  ])('denetlemez: %s %s', (method, path) => {
    expect(isOriginCheckedRequest(method, path)).toBe(false);
  });
});

describe('isRefusedByOrigin: kural tablosu (lider kararı, NG-659 B-1/B-3)', () => {
  const OWN = 'https://nexagrant.com';
  const FOREIGN = 'https://evil.example';
  // Sec-Fetch-Site sütunları: same-origin | same-site | cross-site | none | (başlık yok)
  // Her satır bir Origin durumu; `true` = 403, `false` = izin.
  const cells: ReadonlyArray<readonly [label: string, origin: string | null, site: string | null, refused: boolean]> = [
    // Origin uygulamanın adresi: Sec-Fetch-Site ne olursa olsun izin.
    ['uygulama', OWN, 'same-origin', false],
    ['uygulama', OWN, 'same-site', false],
    ['uygulama', OWN, 'cross-site', false],
    ['uygulama', OWN, 'none', false],
    ['uygulama', OWN, null, false],
    // Origin başka bir adres: Sec-Fetch-Site ne olursa olsun 403.
    ['yabancı', FOREIGN, 'same-origin', true],
    ['yabancı', FOREIGN, 'same-site', true],
    ['yabancı', FOREIGN, 'cross-site', true],
    ['yabancı', FOREIGN, 'none', true],
    ['yabancı', FOREIGN, null, true],
    // Origin: null: yalnız same-origin ise izin (kendi no-referrer formu).
    ['null', 'null', 'same-origin', false],
    ['null', 'null', 'same-site', true],
    ['null', 'null', 'cross-site', true],
    ['null', 'null', 'none', true],
    ['null', 'null', null, true],
    // Origin yok: cross-site ya da same-site ise 403; diğerleri izin (webhook, cron, sunucu istemcisi).
    ['yok', null, 'same-origin', false],
    ['yok', null, 'same-site', true],
    ['yok', null, 'cross-site', true],
    ['yok', null, 'none', false],
    ['yok', null, null, false],
  ];

  for (const [label, origin, site, refused] of cells) {
    it(`Origin=${label}, Sec-Fetch-Site=${site ?? 'yok'} → ${refused ? '403' : 'izin'}`, () => {
      expect(isRefusedByOrigin(origin, site, PROD)).toBe(refused);
    });
  }

  it('Sec-Fetch-Site büyük/küçük harf ve boşluktan bağımsız', () => {
    expect(isRefusedByOrigin(null, ' Cross-Site ', PROD)).toBe(true);
    expect(isRefusedByOrigin('null', ' SAME-ORIGIN ', PROD)).toBe(false);
  });

  it('tanımadığı Sec-Fetch-Site değeri cross/same-site sayılmaz (Origin yokken izin)', () => {
    expect(isRefusedByOrigin(null, 'banana', PROD)).toBe(false);
  });

  it('e2e: BASE_URL kökeni de uygulama adresi sayılır', () => {
    expect(isRefusedByOrigin('http://localhost:3823', 'same-origin', E2E)).toBe(false);
    expect(isRefusedByOrigin('http://localhost:3000', 'same-origin', E2E)).toBe(true);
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

  it('ham karşılaştırma: `null` literal uygulama kökeni değildir (karar isRefusedByOrigin\'de, Sec-Fetch-Site ile)', () => {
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
