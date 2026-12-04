import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { envValue } from './helpers/dotenv';
import { assertRlsSubjectRole, requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import { presentIds } from './helpers/teardown-guard';

/**
 * NG-21: `previewGate` runs the gate engine for the gate screens and writes nothing.
 *
 * A page view must not file a GateDecision, move the stage or touch the stored G0 score. Each case
 * also runs `evaluateGate` on the same row as a control, so the assertion is shown to be able to
 * fail: the control does write.
 *
 * `.live`: needs Postgres and `pnpm db:rls-role`. Locally a missing database skips the file; in CI
 * it fails (tests/helpers/live-db-role.ts).
 */

const SUITE = 'gate-preview.live';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
const ADMIN_URL = envValue('DATABASE_URL');
const RUN = `gate-preview-${Date.now().toString(36)}`;

const state = vi.hoisted(() => ({ rls: undefined as PrismaClient | undefined }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const withTenant = (tenantId: string, cb: Parameters<typeof actual.withTenant>[1]) =>
    actual.withTenantOn(state.rls!, tenantId, cb);
  return { ...actual, withTenant };
});

const { createDbClient } = await import('@/lib/db');
const { evaluateGate, previewGate } = await import('@/lib/gates/evaluate');

let admin: PrismaClient | undefined;
let ready = false;
let skipReason = '';
let tenantId = '';
let workspaceId = '';
let topicId = '';
const tenants: string[] = [];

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
  const t = await admin.tenant.create({
    data: { name: RUN, slug: RUN, country: 'TR', kind: 'ORGANIZATION' },
    select: { id: true },
  });
  tenants.push(t.id);
  tenantId = t.id;
  workspaceId = (await admin.workspace.create({ data: { tenantId, name: RUN, slug: RUN } })).id;
  // A topic with one TopicStat row: the G0 scorer has evidence, so the score is a number (NG-21 K3-4).
  const programme = await admin.programme.create({ data: { id: `${RUN}-P`, name: RUN, sourceKey: RUN } });
  const call = await admin.call.create({ data: { programmeId: programme.id, callIdentifier: `${RUN}-CALL`, title: RUN } });
  const topic = await admin.topic.create({
    data: { callId: call.id, identifier: `${RUN}-TOPIC`, title: RUN, status: 'OPEN', deadlines: [] },
    select: { id: true },
  });
  topicId = topic.id;
  await admin.topicStat.create({
    data: { topicId, topicPrefix: `${RUN}-TOPIC`, country: null, successRate: 20, source: SUITE },
  });
  ready = true;
});

beforeEach((ctx) => {
  if (!ready) ctx.skip(skipReason);
});

afterAll(async () => {
  if (admin) {
    for (const id of presentIds(tenants)) await admin.tenant.delete({ where: { id } }).catch(() => {});
    await admin.topicStat.deleteMany({ where: { source: SUITE } }).catch(() => {});
    await admin.topic.deleteMany({ where: { identifier: `${RUN}-TOPIC` } }).catch(() => {});
    await admin.call.deleteMany({ where: { callIdentifier: `${RUN}-CALL` } }).catch(() => {});
    await admin.programme.deleteMany({ where: { id: `${RUN}-P` } }).catch(() => {});
  }
  await Promise.all([state.rls, admin].map((c) => c?.$disconnect().catch(() => {})));
});

const snapshot = async (id: string) => ({
  row: await admin!.opportunity.findUniqueOrThrow({
    where: { id },
    select: { stage: true, g0Score: true, updatedAt: true },
  }),
  decisions: await admin!.gateDecision.count({ where: { opportunityId: id } }),
  topicMatches: await admin!.topicMatch.count({ where: { opportunityId: id } }),
});

describe('previewGate writes nothing', () => {
  test('a passing gate: same answer as the engine, no decision, stage unchanged', async () => {
    // G4 passes unless the opportunity is withdrawn or rejected; the order check lives in the action.
    const o = await admin!.opportunity.create({ data: { tenantId, workspaceId, title: `${RUN} pass`, stage: 'G0' } });
    const before = await snapshot(o.id);

    const preview = await previewGate(o.id, 'G4', tenantId);
    expect(preview.passed).toBe(true);
    expect(await snapshot(o.id)).toEqual(before);

    // Control: the real run files the decision and moves the stage.
    const real = await evaluateGate(o.id, 'G4', tenantId, `${RUN}-control`);
    expect(real.passed).toBe(preview.passed);
    const after = await snapshot(o.id);
    expect(after.decisions).toBe(before.decisions + 1);
    expect(after.row.stage).toBe('G4');
  });

  test('G0 without evidence: refused with reasons, the stored score is left as it was', async () => {
    const o = await admin!.opportunity.create({
      data: { tenantId, workspaceId, title: `${RUN} g0`, stage: 'G0', g0Score: 55 },
    });
    const before = await snapshot(o.id);

    const preview = await previewGate(o.id, 'G0', tenantId);
    expect(preview.passed).toBe(false);
    expect(preview.reasonDetails?.length ?? 0).toBeGreaterThan(0);
    expect(await snapshot(o.id)).toEqual(before);

    // Control: the real run clears a score the evidence no longer supports (NG-59) and files it.
    const real = await evaluateGate(o.id, 'G0', tenantId, `${RUN}-control`);
    expect(real.reasons).toEqual(preview.reasons);
    const after = await snapshot(o.id);
    expect(after.decisions).toBe(before.decisions + 1);
    expect(after.row.g0Score).toBeNull();
  });

  test('G0 with a scored topic: the preview computes the score but writes no TopicMatch and no g0Score', async () => {
    const o = await admin!.opportunity.create({
      data: { tenantId, workspaceId, topicId, title: `${RUN} g0 scored`, stage: 'G0' },
    });
    const before = await snapshot(o.id);
    expect(before.row.g0Score).toBeNull();

    const preview = await previewGate(o.id, 'G0', tenantId);
    expect(preview.reasonDetails?.some((r) => r.code === 'G0_NO_EVIDENCE')).toBe(false);
    expect(await snapshot(o.id)).toEqual(before);

    // Control: the real run files the score and its TopicMatch evidence row (the persistG0 branch).
    await evaluateGate(o.id, 'G0', tenantId, `${RUN}-control`);
    const after = await snapshot(o.id);
    expect(after.row.g0Score).not.toBeNull();
    expect(after.topicMatches).toBe(before.topicMatches + 1);
    expect(after.decisions).toBe(before.decisions + 1);
  });
});
