import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { requireId } from './helpers/teardown-guard';

/**
 * NG-61 B3 (patron 05.12): an EXPERT is not a plan seat. POST /api/invitations runs for real
 * against Postgres over `fabrika_app` (NOBYPASSRLS, asserted) on a tenant whose seats are all
 * taken: an EXPERT invitation is still issued (200), a MEMBER invitation is refused
 * (403 SEAT_LIMIT_REACHED). Only the session, the SMTP transport and SystemAlert are replaced.
 *
 * Mutant: put back the seat checks for EXPERT (remove the `role !== 'EXPERT'` guard in
 * src/app/api/invitations/route.ts) and the EXPERT case turns 403.
 *
 * `.live`: needs the docker-compose Postgres and `pnpm db:rls-role`.
 */

const SUITE = 'invitation-expert-seat.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `es-${Date.now().toString(36)}`;
const SEATS = 6;

const state = vi.hoisted(() => ({
  rls: undefined as import('@prisma/client').PrismaClient | undefined,
  scope: { tenantId: '', userId: '', role: 'TENANT_OWNER', workspaceIds: [] as string[], isPlatformAdmin: false },
}));
const send = vi.hoisted(() => vi.fn(async (_message: { to: string; subject: string; text?: string }) => {}));
const envOverride = vi.hoisted(() => ({
  NODE_ENV: 'production',
  // Fake SMTP host: smtpMailer is replaced below, so no connection is ever opened.
  SMTP_HOST: 'smtp.example.invalid' as string | undefined,
  SMTP_PORT: '587' as string | undefined,
  SMTP_FROM: 'NexaGrant <noreply@example.invalid>' as string | undefined,
  NEXT_PUBLIC_APP_URL: 'https://app.example.invalid' as string | undefined,
}));
const recordAlert = vi.hoisted(() => vi.fn(async () => ({ status: 'recorded', id: 'a1' })));

vi.mock('@/lib/tenant', () => ({
  requireTenantApi: async () => ({ ok: true, scope: state.scope }),
}));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    withTenant: (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
      actual.withTenantOn(state.rls!, tenantId, cb),
  };
});
vi.mock('@/lib/email/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/mailer')>();
  return { ...actual, smtpMailer: () => send };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key) => (key in envOverride ? envOverride[key as keyof typeof envOverride] : Reflect.get(target, key)),
    }),
  };
});
vi.mock('@/lib/observability/system-alert', () => ({ recordAlert }));

const { createDbClient } = await import('@/lib/db');
const { POST } = await import('@/app/api/invitations/route');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let seq = 0;

type Body = { success?: boolean; code?: string; seats?: { limit: number; members: number; pendingInvitations: number } };

const nextEmail = () => `${RUN}-${++seq}@example.invalid`;

async function invite(email: string, role: 'EXPERT' | 'MEMBER'): Promise<{ status: number; body: Body }> {
  const res = await POST(
    new Request('http://localhost/api/invitations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, role }),
    })
  );
  return { status: res.status, body: (await res.json()) as Body };
}

beforeAll(async () => {
  const rlsUrl = requireRlsTestUrl(RLS_URL, SUITE);
  if (!ADMIN_URL) skipOrFailInCi(SUITE, 'DATABASE_URL is not set');
  if (!rlsUrl || !ADMIN_URL) {
    skipReason = 'DATABASE_URL_RLS_TEST / DATABASE_URL not set. Run `pnpm db:rls-role`.';
    return;
  }
  state.rls = createDbClient(rlsUrl);
  admin = createDbClient(ADMIN_URL);
  try {
    await state.rls.$connect();
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  await assertRlsSubjectRole(state.rls, SUITE);
  try {
    const t = await admin.tenant.create({
      data: { name: `${RUN} Kurum`, slug: RUN, country: 'TR', kind: 'ORGANIZATION' },
      select: { id: true },
    });
    tenantId = t.id;
    // Same seat arithmetic as invitation-seat-race.live.test.ts: the free plan's one seat + extras.
    await admin.subscription.create({
      data: {
        tenantId,
        planId: 'free',
        status: 'TRIALING',
        provider: 'pilot',
        trialEndsAt: new Date(Date.now() + 30 * 86_400_000),
        seatsExtra: SEATS - 1,
      },
    });
    state.scope = { ...state.scope, tenantId, userId: `${RUN}-owner` };
    ready = true;
  } catch (e) {
    skipReason = `database unavailable: ${e instanceof Error ? e.message : String(e)}`;
    skipOrFailInCi(SUITE, skipReason);
  }
});

beforeEach(async (ctx) => {
  if (!ready) ctx.skip(skipReason);
  send.mockReset();
  send.mockImplementation(async () => {});
  recordAlert.mockClear();
  envOverride.NEXT_PUBLIC_APP_URL = 'https://app.example.invalid';
  await admin!.invitation.deleteMany({ where: { tenantId: requireId(tenantId, 'tenantId') } });
  await admin!.auditEvent.deleteMany({ where: { tenantId: requireId(tenantId, 'tenantId') } });
});

afterAll(async () => {
  // Cascades to the tenant's Subscription, Invitation and AuditEvent rows.
  if (admin && tenantId) await admin.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

/** Pending MEMBER invitations that take every seat of the plan. */
async function fillEverySeat(): Promise<void> {
  for (let i = 0; i < SEATS; i++) {
    await admin!.invitation.create({
      data: {
        email: nextEmail(),
        tenantId,
        tokenHash: `${RUN}-fill-${i}`.padEnd(64, '0'),
        role: 'MEMBER',
        expires: new Date(Date.now() + 86_400_000),
      },
    });
  }
}

describe('an EXPERT invitation on a tenant with no free seat (NG-61 B3)', () => {
  test('the seats are full: an EXPERT invitation is issued and takes no seat', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await fillEverySeat();
    const expertEmail = nextEmail();

    const res = await invite(expertEmail, 'EXPERT');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const row = await admin!.invitation.findFirst({ where: { tenantId, email: expertEmail } });
    expect(row?.role).toBe('EXPERT');
    // Still exactly the seated invitations: the EXPERT row is not counted.
    expect(await admin!.invitation.count({ where: { tenantId, role: 'MEMBER', acceptedAt: null } })).toBe(SEATS);
  });

  test('control: on the same full tenant a MEMBER invitation is refused with SEAT_LIMIT_REACHED', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await fillEverySeat();

    const res = await invite(nextEmail(), 'MEMBER');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SEAT_LIMIT_REACHED');
    expect(res.body.seats).toEqual({ limit: SEATS, members: 0, pendingInvitations: SEATS });
  });
});
