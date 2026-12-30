import { NextResponse } from 'next/server';
import { appUrl, type AppUrlSource } from '@/lib/app-url';
import { env } from '@/lib/env';

/**
 * Cross-site write guard for `/api` (NG-659, NG-631 F3).
 *
 * A state-changing request (POST/PUT/PATCH/DELETE) that names a foreign `Origin`
 * is refused before the route reads its body. The session cookie is `SameSite=Lax`,
 * so a cross-site POST normally goes out without it; but a `text/plain` form POST
 * from another port or subdomain of the same site still carries the cookie and was
 * accepted. Checking `Origin` against the app's own origin closes that gap.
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
 * Decisions:
 * - The expected origin is `appUrl()` (NEXT_PUBLIC_APP_URL), never the request
 *   `Host`: behind the TLS proxy the browser's `Origin` is the public domain, and a
 *   `Host` the client can influence would be a weaker reference. In e2e the
 *   server gets NEXT_PUBLIC_APP_URL = its own BASE_URL (playwright.config.ts), so
 *   the port follows E2E_PORT.
 * - A missing `Origin` is ALLOWED. Every browser sends it on a cross-origin
 *   POST/PUT/PATCH/DELETE, so the attack this guards against always carries one;
 *   a request without it is a non-browser client (webhook, cron, server-to-server)
 *   or an older same-origin browser that omits it. Refusing those would break
 *   them for no gain against CSRF.
 * - The literal `Origin: null` (sandboxed iframe, redirect, privacy modes) is a
 *   foreign origin and is refused.
 * - Exempt: `/api/auth/*` (Auth.js keeps its own CSRF token and Google's return
 *   trip), `/api/webhooks/*` (Stripe/iyzico, signed payloads, no browser), and
 *   `/api/csp-report` (browsers send CSP reports from opaque-origin documents,
 *   e.g. the sandboxed CORDIS iframe, with `Origin: null`; the report carries no
 *   authority, so refusing it would only lose the report).
 * - Exempt by exact path: the three opt-out routes in `EMAIL_TOKEN_EXEMPT` (NG-659 L-1).
 *   They have no session; the signed token in the request is the authority. Their
 *   confirmation pages are `Referrer-Policy: no-referrer`, so the browser sends
 *   `Origin: null` on the form POST and this guard would refuse every unsubscribe.
 *   Exact paths only: a route added under /api/email/ is checked unless listed here.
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
  ['/api/email/resubscribe-request', 'public address form; no session, the reply never depends on the address'],
]);

export function isOriginCheckedRequest(method: string, pathname: string): boolean {
  if (!ORIGIN_CHECKED_METHODS.has(method.toUpperCase())) return false;
  if (!(pathname === '/api' || pathname.startsWith('/api/'))) return false;
  if (EXEMPT_EXACT.has(pathname) || EMAIL_TOKEN_EXEMPT.has(pathname)) return false;
  return !EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** The app's own origin as a browser sends it (scheme, host, port). */
export function expectedAppOrigin(source: AppUrlSource = env): string {
  return new URL(appUrl(source)).origin;
}

/**
 * True when the request names an origin other than the app's own. No `Origin`
 * header (null) is not foreign; see the decisions above.
 */
export function isForeignOrigin(origin: string | null, source: AppUrlSource = env): boolean {
  if (origin === null) return false;
  return origin !== expectedAppOrigin(source);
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
 * never the body.
 */
export function refuseForeignOrigin(request: Request): NextResponse | null {
  // No Origin header: nothing to compare (see the decisions above). Checked first so a
  // request without one never reads the environment or the URL.
  const origin = request.headers.get('origin');
  if (origin === null) return null;
  if (!isCheckedWrite(request)) return null;
  if (!isForeignOrigin(origin)) return null;
  return NextResponse.json(
    { error: 'Forbidden', code: 'FOREIGN_ORIGIN' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } },
  );
}
