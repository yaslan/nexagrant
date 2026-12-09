import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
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
 *
 * NG-461: the tab links are read with the TypeScript parser, not a regex. A regex that stops at
 * the first `>` ends early on attributes such as `onClick={() => …}` and would miss `prefetch`.
 */
const PAGE = path.join(process.cwd(), 'src/app/[locale]/(app)/[workspace]/partners/page.tsx');

type TabLink = { testid: string | undefined; prefetchOff: boolean };

function attributesOf(opening: ts.JsxOpeningLikeElement): ts.JsxAttributes {
  return opening.attributes;
}

function attributeNamed(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const p of attrs.properties) {
    if (ts.isJsxAttribute(p) && p.name.getText() === name) return p;
  }
  return undefined;
}

function stringAttr(attrs: ts.JsxAttributes, name: string): string | undefined {
  const a = attributeNamed(attrs, name);
  const init = a?.initializer;
  if (init && ts.isStringLiteral(init)) return init.text;
  return undefined;
}

function isPrefetchOff(attrs: ts.JsxAttributes): boolean {
  const a = attributeNamed(attrs, 'prefetch');
  const init = a?.initializer;
  return !!init && ts.isJsxExpression(init) && init.expression?.kind === ts.SyntaxKind.FalseKeyword;
}

/** Every `<Link>` under the element whose `data-testid` is `partners-tabs`, in source order. */
export function tabLinks(source: string): TabLink[] {
  const file = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let nav: ts.JsxElement | undefined;
  const findNav = (node: ts.Node): void => {
    if (!nav && ts.isJsxElement(node) && stringAttr(attributesOf(node.openingElement), 'data-testid') === 'partners-tabs') {
      nav = node;
      return;
    }
    ts.forEachChild(node, findNav);
  };
  findNav(file);
  if (!nav) throw new Error('the partners tab <nav data-testid="partners-tabs"> is not in the source');

  const links: TabLink[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (node.tagName.getText() === 'Link') {
        const attrs = attributesOf(node);
        links.push({ testid: stringAttr(attrs, 'data-testid'), prefetchOff: isPrefetchOff(attrs) });
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(nav);
  return links;
}

describe('partners page tabs (NG-458)', () => {
  it('both tab links opt out of prefetch, so a click on the rewritten /tr URL is a real navigation', () => {
    const links = tabLinks(readFileSync(PAGE, 'utf8'));
    expect(links.map((l) => l.testid)).toEqual(['partners-tab-cordis', 'partners-tab-live']);
    for (const l of links) expect(l.prefetchOff, `${l.testid} must set prefetch={false}`).toBe(true);
  });

  it('reads prefetch past attributes that contain ">" or "=>" (NG-461 parser guard)', () => {
    const fixture = `
      <nav data-testid="partners-tabs">
        <Link href="/a" onClick={() => track('x')} aria-label={t('a')} className="c" prefetch={false} data-testid="partners-tab-a">A</Link>
        <Link href="/b" onClick={() => track('y')} data-testid="partners-tab-b">B</Link>
      </nav>`;
    expect(tabLinks(fixture)).toEqual([
      { testid: 'partners-tab-a', prefetchOff: true },
      { testid: 'partners-tab-b', prefetchOff: false },
    ]);
  });
});
