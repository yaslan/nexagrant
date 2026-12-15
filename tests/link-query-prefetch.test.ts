import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/*
 * NG-461 (guard for NG-458). A `<Link>` whose href only changes the query string can be answered
 * from the client's prefetch cache on a production build when its path is a rewritten Turkish
 * URL (next.config.ts rewrites, e.g. /tr/:workspace/ortaklar → /tr/:workspace/partners). The
 * click then changes the address and keeps the old content. `next dev` does not prefetch, so the
 * e2e gate cannot see it. Rule: every Link/ModuleLink whose href text contains "?" sets
 * `prefetch={false}`. The check reads the literal parts of the href only, so `??` in an
 * expression does not count.
 */
const SRC = path.join(process.cwd(), 'src');

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: false })
    .map((entry) => path.join(dir, String(entry)))
    .filter((file) => file.endsWith('.tsx') && !file.includes(`${path.sep}node_modules${path.sep}`));
}

function literalText(init: ts.Expression | undefined): string {
  if (!init) return '';
  if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) return init.text;
  if (ts.isTemplateExpression(init)) return init.head.text + init.templateSpans.map((s) => s.literal.text).join('');
  return '';
}

function jsxExpressionInner(init: ts.JsxAttributeValue | undefined): ts.Expression | undefined {
  return init && ts.isJsxExpression(init) ? init.expression : undefined;
}

export function queryLinksWithoutPrefetchOff(source: string, file = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (tag === 'Link' || tag === 'ModuleLink') {
        let href = '';
        let prefetchOff = false;
        for (const p of node.attributes.properties) {
          if (!ts.isJsxAttribute(p)) continue;
          const name = p.name.getText(sf);
          if (name === 'href') {
            const inner = jsxExpressionInner(p.initializer);
            href = p.initializer && ts.isStringLiteral(p.initializer) ? p.initializer.text : literalText(inner);
          }
          if (name === 'prefetch' && jsxExpressionInner(p.initializer)?.kind === ts.SyntaxKind.FalseKeyword) {
            prefetchOff = true;
          }
        }
        if (href.includes('?') && !prefetchOff) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          offenders.push(`${file}:${line + 1} ${href.slice(0, 80)}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return offenders;
}

describe('Links that change only the query string do not prefetch (NG-461)', () => {
  it('every Link/ModuleLink with "?" in its href sets prefetch={false}', () => {
    const offenders = tsxFiles(SRC).flatMap((file) =>
      queryLinksWithoutPrefetchOff(readFileSync(file, 'utf8'), path.relative(process.cwd(), file))
    );
    expect(offenders).toEqual([]);
  });

  it('the checker flags a query link without prefetch={false} and accepts one with it', () => {
    expect(queryLinksWithoutPrefetchOff('<Link href={`/a?x=${1}`}>a</Link>')).toHaveLength(1);
    expect(queryLinksWithoutPrefetchOff('<Link href="?" className="c">a</Link>')).toHaveLength(1);
    expect(queryLinksWithoutPrefetchOff('<Link href="?" prefetch={false}>a</Link>')).toEqual([]);
    expect(queryLinksWithoutPrefetchOff('<Link href={a ?? b}>a</Link>')).toEqual([]);
  });
});
