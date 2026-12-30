import { NextResponse } from 'next/server';
import { appUrl, type AppUrlSource } from '@/lib/app-url';
import { env } from '@/lib/env';

/**
 * Cross-site write guard for `/api` (NG-659, NG-631 F3).
 *
 * A state-changing request (POST/PUT/PATCH/DELETE) that comes from another site is refused
 * before the route reads its body. The session cookie is `SameSite=Lax`, so a cross-site POST
 * normally goes out without it; but a `text/plain` form POST from another port or subdomain of
 * the same site still carries the cookie and was accepted. `Origin` and `Sec-Fetch-Site` close
 * that gap.
 *
 * Where it runs: at the top of each session-guarded write handler, through
 * `refuseForeignOrigin(req)`. It does NOT run in src/proxy.ts. Next.js buffers a
 * request body (up to `experimental.proxyClientMaxBodySize`, 10 MB by default) for
 * every request a proxy matches, and hands the route only that prefix: a same-origin
 * 15 MB upload then reached its route cut at 10 MB (`400 bad_form`), and an
 * anonymous client could make the server hold ~10 MB per request with an `Origin`
 * header (measured in docs/agent-results/NG-659-sec-gnd-2.md). A handler runs after
 * the route has read nothing, so the check costs no buffer.
 *
 * Decision table (lead's decision, NG-659 B-1/B-3). `Origin` decides first; `Sec-Fetch-Site`
 * only where `Origin` is missing or `null`:
 * - `Origin` = the app's own origin (NEXT_PUBLIC_APP_URL): allowed, whatever Sec-Fetch-Site says.
 * - `Origin` = any other origin: 403, whatever Sec-Fetch-Site says.
 * - `Origin: null` (sandboxed iframe, redirect, no-referrer page): allowed ONLY with
 *   `Sec-Fetch-Site: same-origin` (our own no-referrer form). Otherwise 403. Consequence: an
 *   older browser that sends `Origin: null` without Sec-Fetch-Site is refused too.
 * - `Origin` missing: 403 if `Sec-Fetch-Site` is `cross-site` or `same-site` (a browser that
 *   stripped `Origin`, B-3); allowed if it is `same-origin`, `none` or absent (webhook, cron,
 *   server-side clients, an older same-origin browser). An unknown Sec-Fetch-Site value counts
 *   as absent.
 * - The expected origin is `appUrl()` (NEXT_PUBLIC_APP_URL), never the request `Host`: behind
 *   the TLS proxy the browser's `Origin` is the public domain, and a `Host` the client can
 *   influence would be a weaker reference. In e2e the server gets NEXT_PUBLIC_APP_URL = its own
 *   BASE_URL (playwright.config.ts), so the port follows E2E_PORT.
 * - Exempt: `/api/auth/*` (Auth.js keeps its own CSRF token and Google's return trip),
 *   `/api/webhooks/*` (Stripe/iyzico, signed payloads, no browser), and `/api/csp-report`
 *   (browsers send CSP reports from opaque-origin documents, e.g. the sandboxed CORDIS iframe,
 *   with `Origin: null`; the report carries no authority, so refusing it would only lose the
 *   report).
 * - Exempt by exact path: the two signed-token routes in `EMAIL_TOKEN_EXEMPT`. They have no
 *   session; the signed token in the request is the authority. Their confirmation pages are
 *   `Referrer-Policy: no-referrer`, so the form POST arrives with `Origin: null`; the RFC 8058
 *   one-click POST arrives with no `Origin`. Exact paths only: a route added under /api/email/
 *   is checked unless listed here. `/api/email/resubscribe-request` (public address form, B-4)
 *   is NOT exempt: its own no-referrer form is same-origin and passes the table above.
 * - Read-only methods are not checked: GET/HEAD/OPTIONS do not change state here.
 */

export const ORIGIN_CHECKED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const EXEMPT_PREFIXES = ['/api/auth/', '/api/webhooks/'];
const EXEMPT_EXACT = new Set(['/api/auth', '/api/webhooks', '/api/csp-report']);

/**
 * Routes that skip the guard, with the reason. Pinned by request-origin-coverage.test.ts:
 * a route not listed here must call refuseForeignOrigin.
 */
export const EMAIL_TOKEN_EXEMPT: ReadonlyMap<string, string> = new Map([
  ['/api/email/opt-out', 'signed opt-out token (t); RFC 8058 one-click POST carries no browser context'],
  ['/api/email/resubscribe', 'signed resubscribe token (t) from the lift link'],
]);

/**
 * True when the request path is exempt from the guard (own auth, signed webhooks, CSP reports,
 * the two signed-token routes). The one place this decision lives: the runtime check below and
 * the route audit in request-origin-coverage.test.ts both call it, on the request pathname.
 */
export function isExemptPath(pathname: string): boolean {
  if (EXEMPT_EXACT.has(pathname) || EMAIL_TOKEN_EXEMPT.has(pathname)) return true;
  return EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isOriginCheckedRequest(method: string, pathname: string): boolean {
  if (!ORIGIN_CHECKED_METHODS.has(method.toUpperCase())) return false;
  if (!(pathname === '/api' || pathname.startsWith('/api/'))) return false;
  return !isExemptPath(pathname);
}

/** The app's own origin as a browser sends it (scheme, host, port). */
export function expectedAppOrigin(source: AppUrlSource = env): string {
  return new URL(appUrl(source)).origin;
}

/**
 * True when the request names an origin other than the app's own. Raw comparison only: the
 * literal `null` counts as foreign here; whether a `null` is refused depends on Sec-Fetch-Site,
 * which is decided in isRefusedByOrigin.
 */
export function isForeignOrigin(origin: string | null, source: AppUrlSource = env): boolean {
  if (origin === null) return false;
  return origin !== expectedAppOrigin(source);
}

/**
 * The decision table above, as a pure function of the two headers. `true` = refuse (403).
 * Headers only; the body and the URL are never read here.
 *
 * `source` is optional and is only read when an Origin header is present: the app URL
 * (`env`) is not touched for a request without Origin, as before NG-659, so a test that
 * mocks `@/lib/env` without that key keeps working.
 */
export function isRefusedByOrigin(origin: string | null, secFetchSite: string | null, source?: AppUrlSource): boolean {
  if (origin !== null && origin !== 'null') return isForeignOrigin(origin, source);
  const site = secFetchSite?.trim().toLowerCase() ?? null;
  if (origin === 'null') return site !== 'same-origin';
  return site === 'cross-site' || site === 'same-site';
}

/**
 * Method and path test for a request object. A URL that does not parse falls back to
 * the method alone, so an unreadable path is still checked (fail closed).
 */
function isCheckedWrite(request: Request): boolean {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return ORIGIN_CHECKED_METHODS.has(request.method.toUpperCase());
  }
  return isOriginCheckedRequest(request.method, pathname);
}

/**
 * The one call a session-guarded write handler makes first:
 * `const refused = refuseForeignOrigin(req); if (refused) return refused;`
 * Returns the 403 for a cross-site write, else null. Reads only headers and the URL,
 * never the body. The URL is read only once the headers already call for a refusal.
 */
export function refuseForeignOrigin(request: Request): NextResponse | null {
  const refuse = isRefusedByOrigin(request.headers.get('origin'), request.headers.get('sec-fetch-site'));
  if (!refuse) return null;
  if (!isCheckedWrite(request)) return null;
  return NextResponse.json(
    { error: 'Forbidden', code: 'FOREIGN_ORIGIN' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } },
  );
}
