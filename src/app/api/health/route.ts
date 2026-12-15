import { buildIdentity } from '@/lib/env';

/**
 * Liveness probe for the host and for uptime monitoring (FO-260, nexagrant.com on
 * Hostinger Cloud hosting). It answers 200 when the Next server process is up and
 * serving requests. It reads no session and no database. The only values it returns are
 * the build identity (NG-488): `commit` (short git revision, or `unknown`) and `builtAt`
 * (UTC build instant, or null), so an operator can compare the live build with the
 * commit they deployed. Rollback: delete this file.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(): Response {
  const { commit, builtAt } = buildIdentity();
  return Response.json({ status: 'ok', commit, builtAt }, { headers: { 'Cache-Control': 'no-store' } });
}
