import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * NG-458 (P0 #5). On nexagrant.com the "Canlı Partner İlanları" tab changed the address to
 * /tr/<ws>/ortaklar?tab=live but kept the CORDIS content. Reproduced on a production build
 * (E2E_WEB_SERVER=start, tests/e2e/m1-partner-signal.spec.ts "the live tab replaces the CORDIS
 * table"): the client router prefetched the route tree of the rewritten Turkish URL
 * (next.config.ts: /tr/:workspace/ortaklar → /tr/:workspace/partners) and then answered the click
 * from that cache without any request, so the page never re-rendered. The English URL, which is
 * not rewritten, did fetch on click. With prefetch off the click is a real navigation request on
 * both paths. `next dev` does not prefetch, so the e2e gate cannot see this; this check holds it.
 */
const PAGE = path.join(process.cwd(), 'src/app/[locale]/(app)/[workspace]/partners/page.tsx');

function tabLinks(source: string): string[] {
  const nav = source.match(/<nav[^>]*data-testid="partners-tabs"[^>]*>([\s\S]*?)<\/nav>/);
  expect(nav, 'the partners tab <nav> is where page.tsx renders it').not.toBeNull();
  return [...(nav?.[1] ?? '').matchAll(/<Link\b([\s\S]*?)>/g)].map((m) => m[1] ?? '');
}

describe('partners page tabs (NG-458)', () => {
  it('both tab links opt out of prefetch, so a click on the rewritten /tr URL is a real navigation', () => {
    const links = tabLinks(readFileSync(PAGE, 'utf8'));
    expect(links.map((l) => l.match(/data-testid="([^"]+)"/)?.[1])).toEqual(['partners-tab-cordis', 'partners-tab-live']);
    for (const attrs of links) expect(attrs).toMatch(/\bprefetch=\{false\}/);
  });
});
