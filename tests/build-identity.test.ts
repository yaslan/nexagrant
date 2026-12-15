import { describe, expect, it } from 'vitest';
import { buildIdentity } from '@/lib/env';
import { GET } from '@/app/api/health/route';

// NG-488: /api/health commit kimliği ve build zamanı. Fail → pass: boş/bozuk girdi unknown/null, geçerli girdi kısa SHA ve gerçek zaman.

describe('buildIdentity', () => {
  it('ayarlı commit ve gerçek UTC zamanı döner (commit 8 hane)', () => {
    expect(
      buildIdentity({ FB_BUILD_COMMIT: '14bcd8e10abcdef0123456789abcdef012345678', FB_BUILD_AT: '2026-12-07T18:00:00Z' })
    ).toEqual({ commit: '14bcd8e1', builtAt: '2026-12-07T18:00:00Z' });
  });

  it('commit tanımsızsa unknown, zaman tanımsızsa null (boş değer dahil)', () => {
    expect(buildIdentity({})).toEqual({ commit: 'unknown', builtAt: null });
    expect(buildIdentity({ FB_BUILD_COMMIT: '  ', FB_BUILD_AT: '' })).toEqual({ commit: 'unknown', builtAt: null });
  });

  it('hex olmayan commit değerini kabul etmez (sızıntı ya da çöp yazılmaz)', () => {
    expect(buildIdentity({ FB_BUILD_COMMIT: 'rm -rf /; echo' }).commit).toBe('unknown');
    expect(buildIdentity({ FB_BUILD_COMMIT: 'abc' }).commit).toBe('unknown'); // 7 haneden kısa
  });

  it('takvimde olmayan zamanı (2026-02-31) null sayar', () => {
    expect(buildIdentity({ FB_BUILD_COMMIT: 'abcdef1', FB_BUILD_AT: '2026-02-31T00:00:00Z' })).toEqual({
      commit: 'abcdef1',
      builtAt: null,
    });
  });
});

describe('GET /api/health', () => {
  it('status, commit ve builtAt alanlarını döner; başka alan sızdırmaz', async () => {
    const res = GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['builtAt', 'commit', 'status']);
    expect(body.status).toBe('ok');
    expect(typeof body.commit).toBe('string');
    expect(body.builtAt === null || typeof body.builtAt === 'string').toBe(true);
  });
});
