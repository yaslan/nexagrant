import { appUrl, type AppUrlSource } from '@/lib/app-url';
import { env } from '@/lib/env';

/**
 * Cross-site write guard for `/api` (NG-659, NG-631 F3).
 *
 * A state-changing request (POST/PUT/PATCH/DELETE) that names a foreign `Origin`
 * is refused before any route runs. The session cookie is `SameSite=Lax`, so a
 * cross-site POST normally goes out without it; but a `text/plain` form POST from
 * another port or subdomain of the same site still carries the cookie and was
 * accepted. Checking `Origin` against the app's own origin closes that gap for
 * every route at once: this is the only place that decides it, routes do not
 * repeat it. The proxy runs it (src/proxy.ts) for `/api` requests that carry an
 * `Origin` header (matcher `has`), so requests without one never reach it.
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
 * - Read-only methods are not checked: GET/HEAD/OPTIONS do not change state here.
 */

export const ORIGIN_CHECKED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const EXEMPT_PREFIXES = ['/api/auth/', '/api/webhooks/'];
const EXEMPT_EXACT = new Set(['/api/auth', '/api/webhooks', '/api/csp-report']);

export function isOriginCheckedRequest(method: string, pathname: string): boolean {
  if (!ORIGIN_CHECKED_METHODS.has(method.toUpperCase())) return false;
  if (!(pathname === '/api' || pathname.startsWith('/api/'))) return false;
  if (EXEMPT_EXACT.has(pathname)) return false;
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
