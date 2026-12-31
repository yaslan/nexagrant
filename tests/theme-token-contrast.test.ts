import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test, expect } from 'vitest';
import { CALL_STATUS_BADGE_CLASS } from '../src/lib/call-display';

/**
 * AKTAR-MURBCJ0A-1 K-4 — `text-muted` is body-size secondary text, so the `--muted`
 * token must reach WCAG AA (4.5:1) on every ground it sits on, in both themes.
 *
 * #64748B on the light --ground #F4F6F8 was 4.39:1 and alone made 277 axe
 * color-contrast violations across 18 pages. Checking the token pair here catches
 * a regression before a page is rendered; the ratio is the WCAG 2.x formula.
 */

const css = readFileSync(resolve(__dirname, '../src/app/globals.css'), 'utf8');

function block(selector: RegExp): Record<string, string> {
  const match = css.match(selector);
  if (!match) throw new Error(`no block for ${selector}`);
  return Object.fromEntries(
    [...(match[1] ?? '').matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1], m[2]]),
  );
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const themes = {
  light: block(/:root\s*\{([^}]*)\}/),
  dark: block(/\.dark,\s*\[data-theme="dark"\]\s*\{([^}]*)\}/),
};

describe.each(Object.entries(themes))('--muted contrast (%s)', (_, tokens) => {
  test.each(['ground', 'surface', 'surface-hover'])('on --%s is at least 4.5:1', (bg) => {
    const fg = tokens.muted;
    const ground = tokens[bg];
    if (!fg || !ground) throw new Error(`--muted or --${bg} missing from globals.css`);
    expect(contrast(fg, ground)).toBeGreaterThanOrEqual(4.5);
  });
});

/**
 * NG-2 — the green/yellow/red status language has to be readable as text. `--ok`, `--amber` and
 * `--bad` are fine as accents in the dark theme, but in the light one they measure 3.77, 3.19 and
 * 4.83 on white and fall further on --ground and on their own tint, so text uses the `-ink` step
 * (the same split as --accent / --accent-ink). `-strong` carries white text (--accent-strong).
 */
function hexToRgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/** The solid colour a `bg-x/15` utility paints over `under`. */
function tint(hex: string, under: string, alpha: number): string {
  const [f, u] = [hexToRgb(hex), hexToRgb(under)];
  return `#${f.map((c, i) => Math.round(c * alpha + (u[i] as number) * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;
}

describe.each(Object.entries(themes))('status language contrast (%s)', (_, tokens) => {
  const need = (name: string): string => {
    const value = tokens[name];
    if (!value) throw new Error(`--${name} missing from globals.css`);
    return value;
  };

  describe.each(['ok', 'amber', 'bad'])('--%s-ink', (status) => {
    test.each(['ground', 'surface', 'surface-hover'])('on --%s is at least 4.5:1', (bg) => {
      expect(contrast(need(`${status}-ink`), need(bg))).toBeGreaterThanOrEqual(4.5);
    });

    test.each(['ground', 'surface'])('on its own tint over --%s is at least 4.5:1', (bg) => {
      expect(contrast(need(`${status}-ink`), tint(need(status), need(bg), 0.15))).toBeGreaterThanOrEqual(4.5);
    });
  });

  test.each(['accent-strong', 'bad-strong'])('white on --%s is at least 4.5:1', (fill) => {
    expect(contrast('#ffffff', need(fill))).toBeGreaterThanOrEqual(4.5);
  });
});

/**
 * NG-2 (K-576956) — the accent moved to the logo blues. `text-accent` and `text-accent-ink` both paint
 * --accent-ink (--text-color-accent in globals.css), `bg-accent` and `bg-accent-strong` carry white
 * text, and a border or ring only needs the 3:1 of WCAG 1.4.11.
 */
describe.each(Object.entries(themes))('accent contrast (%s)', (_, tokens) => {
  const need = (name: string): string => {
    const value = tokens[name];
    if (!value) throw new Error(`--${name} missing from globals.css`);
    return value;
  };

  test.each(['ground', 'surface', 'surface-hover'])('--accent-ink on --%s is at least 4.5:1', (bg) => {
    expect(contrast(need('accent-ink'), need(bg))).toBeGreaterThanOrEqual(4.5);
  });

  describe.each(['ground', 'surface'])('over --%s', (bg) => {
    test.each([0.1, 0.12, 0.15, 0.2])('--accent-ink on the %s tint of --accent is at least 4.5:1', (alpha) => {
      expect(contrast(need('accent-ink'), tint(need('accent'), need(bg), alpha))).toBeGreaterThanOrEqual(4.5);
    });
  });

  test('white on --accent is at least 4.5:1, since 69 bg-accent call sites carry white text', () => {
    expect(contrast('#ffffff', need('accent'))).toBeGreaterThanOrEqual(4.5);
  });

  test.each(['ground', 'surface', 'surface-hover'])('--accent as a border on --%s is at least 3:1', (bg) => {
    expect(contrast(need('accent'), need(bg))).toBeGreaterThanOrEqual(3);
  });
});

/**
 * NG-13 (crw-gnd 3rd round, desgn-gnd) — the call-detail status chip paints `bg-ok/15` with text.
 * `text-ok` measured 3.14:1 on that tint in the light theme; the chip must use `text-ok-ink`.
 * NG-683: the chip's colour follows the status, so the page reads the shared table and every
 * status in it is measured, not only the green one.
 */
describe('call detail status chip (NG-13)', () => {
  const pageSrc = readFileSync(
    resolve(__dirname, '../src/app/[locale]/(app)/[workspace]/calls/[id]/page.tsx'),
    'utf8',
  );
  const chip = pageSrc.match(/data-testid="call-status-badge"\s+className=\{`([^`]*)`\}/);

  test('the status chip takes its colours from the shared table only', () => {
    const classes = chip?.[1] ?? '';
    expect(classes).toContain('${CALL_STATUS_BADGE_CLASS[call.status].detail}');
    expect(classes).not.toMatch(/\b(bg-|text-(?!xs\b))/);
  });

  test('the status chip uses the -ink text step, not text-ok', () => {
    const classes = CALL_STATUS_BADGE_CLASS.OPEN.detail;
    expect(classes).toMatch(/\btext-ok-ink\b/);
    expect(classes).not.toMatch(/\btext-ok(?![\w-])/);
  });

  test.each([themes.light, themes.dark])('text-ok-ink on the bg-ok/15 tint is at least 4.5:1', (tokens) => {
    const bg = tint(tokens.ok as string, tokens.ground as string, 0.15);
    expect(contrast(tokens['ok-ink'] as string, bg)).toBeGreaterThanOrEqual(4.5);
  });

  describe.each(Object.entries(CALL_STATUS_BADGE_CLASS))('%s', (_, { detail }) => {
    test.each(Object.entries(themes))('its text on its own tint is at least 4.5:1 (%s)', (_theme, tokens) => {
      const fill = detail.match(/\bbg-([\w-]+)\/(\d+)/);
      const fg = tokens[detail.match(/\btext-([\w-]+)/)?.[1] ?? ''];
      const base = tokens[fill?.[1] ?? ''];
      if (!fill || !fg || !base) throw new Error(`theme token missing for "${detail}"`);
      for (const under of [tokens.ground, tokens.surface]) {
        expect(contrast(fg, tint(base, under as string, Number(fill[2]) / 100))).toBeGreaterThanOrEqual(4.5);
      }
    });
  });
});

test('text-accent reads the text step, so the fill can stay under white text', () => {
  expect(css).toMatch(/--text-color-accent:\s*var\(--accent-ink\)/);
});

/**
 * NG-63 — the accent colours that were still hard-coded after NG-2 (`#003D5C` on the sign-in and
 * home buttons, `#0369A1` in the survey e-mail, the cyan `#22d3ee` of the cart and pricing pages)
 * are now the token classes. This guard keeps them from coming back in the source.
 */
describe('no hard-coded accent left in src (NG-63)', () => {
  const retired = /003D5C|0369A1|22d3ee|67e8f9/i;
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
    });

  test('the retired hex values appear in no source file', () => {
    const hits = walk(resolve(__dirname, '../src')).filter((f) => retired.test(readFileSync(f, 'utf8')));
    expect(hits.map((f) => f.replace(/.*\/src\//, 'src/'))).toEqual([]);
  });
});

/**
 * NG-63 (review B1/B2) — a `bg-accent/N` tint that carries `text-accent-ink` must keep AA on the dark
 * card ground. The tint list above stops at /20, so /40–/80 went unchecked and shipped at 2.98–3.94:1.
 * Every alpha is collected from src, so a new tint on a text-accent-ink line is measured too.
 */
describe('accent tint carrying text-accent-ink stays AA on the dark card (NG-63)', () => {
  const darkCard = '#0e182e';
  const dark = themes.dark;
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
    });
  const alphas = new Set<number>();
  for (const file of walk(resolve(__dirname, '../src'))) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('text-accent-ink')) continue;
      for (const m of line.matchAll(/\bbg-accent\/(\d{1,3})\b/g)) alphas.add(Number(m[1]));
    }
  }

  test('the scan finds at least the known call sites', () => {
    expect(alphas.size).toBeGreaterThan(0);
  });

  test.each([...alphas])('bg-accent/%i with text-accent-ink is at least 4.5:1 on --card', (pct) => {
    const bg = tint(dark.accent as string, darkCard, pct / 100);
    expect(contrast(dark['accent-ink'] as string, bg)).toBeGreaterThanOrEqual(4.5);
  });
});

/**
 * NG-93 — the Settings → Billing "lifetime" card keeps a hard-coded dark ground (#0b1426) in both
 * themes, the same card PricingClient draws. It carries the `dark` class so `text-accent-ink`
 * resolves to the dark step (#8FB0FF); these pairs are measured on that ground, not on the light
 * token. The turquoise it replaces (cyan-400/300, #22d3ee) must not come back in BillingClient.
 */
describe('lifetime card on its dark ground (NG-93)', () => {
  const lifetimeGround = '#0b1426';
  const pill = '#0f172a'; // bg-slate-900 scarcity pill
  const need = (name: string): string => {
    const value = themes.dark[name];
    if (!value) throw new Error(`--${name} missing from the dark theme`);
    return value;
  };

  test.each([lifetimeGround, pill])('text-accent-ink on %s is at least 4.5:1', (bg) => {
    expect(contrast(need('accent-ink'), bg)).toBeGreaterThanOrEqual(4.5);
  });

  test.each([0.2, 0.3])('text-accent-ink on bg-accent/%s of the card is at least 4.5:1', (alpha) => {
    expect(contrast(need('accent-ink'), tint(need('accent'), lifetimeGround, alpha))).toBeGreaterThanOrEqual(4.5);
  });

  test('white on the CTA fill bg-accent-strong is at least 4.5:1', () => {
    expect(contrast('#ffffff', need('accent-strong'))).toBeGreaterThanOrEqual(4.5);
  });

  test('BillingClient carries no cyan/turquoise class or hex', () => {
    const src = readFileSync(
      resolve(__dirname, '../src/app/[locale]/(app)/[workspace]/settings/billing/BillingClient.tsx'),
      'utf8',
    );
    expect(src.match(/cyan-|34,211,238|22d3ee/gi) ?? []).toEqual([]);
  });
});

/**
 * NG-114 — the struck-through list price on the Settings → Billing TTO plan card was
 * `text-slate-400` (#94A3B8): 2.63:1 on the white --surface, axe color-contrast serious. It now
 * takes the existing `text-muted` token (the secondary-text step NG-93 family already measures at
 * >= 4.5:1 on surface), so no new colour is introduced. The strike-through line stays as is.
 */
describe('TTO plan card struck-through price (NG-114)', () => {
  const billing = readFileSync(
    resolve(__dirname, '../src/app/[locale]/(app)/[workspace]/settings/billing/BillingClient.tsx'),
    'utf8',
  );
  const planPrice = billing.match(/className="([^"]*line-through font-medium)"/);

  test('the plan card list price is present in BillingClient', () => {
    expect(planPrice).not.toBeNull();
  });

  test('it paints the muted text token, not text-slate-400', () => {
    const classes = planPrice?.[1] ?? '';
    expect(classes).toMatch(/\btext-muted\b/);
    expect(classes).not.toMatch(/\btext-slate-400\b/);
  });

  test('muted on the plan card surface is at least 4.5:1 in the light theme', () => {
    expect(contrast(themes.light.muted as string, themes.light.surface as string)).toBeGreaterThanOrEqual(4.5);
  });
});
