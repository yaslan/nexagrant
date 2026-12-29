import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * TASK-NG-450 — a pipeline note's author is the signed-in user, read on the server.
 * NG-455 — the note is saved through `createOpportunityNote`, and only a saved note is a success.
 *
 * Before NG-450, `addOpportunityNote` took `authorName` / `authorAvatar` from the
 * browser and wrote them straight into the note, so any member could post as another.
 * These tests call the real action with a forged author in the payload and assert the
 * note is written under the session user. The database row itself is measured in
 * tests/opportunity-note.live.test.ts.
 */

const session = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const notes = vi.hoisted(() => ({ createOpportunityNote: vi.fn() }));

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => session.current) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// NG-658: the M5 gate is covered by tests/pipeline-m5-gate.live.test.ts; these tests are about other rules.
vi.mock('@/lib/modules/access', () => ({
  assertModuleAccess: vi.fn(async () => undefined),
  checkModuleAccess: vi.fn(async () => ({ allowed: true, status: 'ON', reason: 'OK' })),
}));
vi.mock('@/lib/billing/pilot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/pilot')>();
  return { ...actual, assertTenantWritable: vi.fn(async () => undefined) };
});
vi.mock('@/lib/db', () => {
  const unreachable = () => {
    throw new Error('the database must not be reached in this test');
  };
  return {
    prisma: new Proxy({}, { get: unreachable }),
    // The transaction handle is opaque here: only `createOpportunityNote` (mocked) receives it.
    withTenant: vi.fn(async (_tenantId: string, cb: (tx: unknown) => unknown) => cb({ tx: true })),
  };
});
vi.mock('@/lib/k5-pipeline/opportunity-notes', () => ({
  createOpportunityNote: notes.createOpportunityNote,
  createFirstOpportunityNote: vi.fn(),
}));
vi.mock('@/lib/k5-pipeline/pipelineStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/k5-pipeline/pipelineStore')>();
  return {
    ...actual,
    getWorkspaceMembers: vi.fn(async () => [
      { id: 'u-ada', name: 'Ada Birinci', role: 'Kiracı Sahibi', avatar: 'A' },
      { id: 'u-bora', name: 'Bora İkinci', role: 'Üye', avatar: 'B' },
    ]),
  };
});

import { addOpportunityNote } from '@/app/[locale]/(app)/[workspace]/pipeline/actions';

const written = () => notes.createOpportunityNote.mock.calls.at(-1)?.[1];

beforeEach(() => {
  notes.createOpportunityNote.mockReset();
  notes.createOpportunityNote.mockImplementation(async (_tx: unknown, input: { authorUserId: string; text: string }) => ({
    id: 'n-1',
    text: input.text,
    authorId: input.authorUserId,
    authorName: input.authorUserId === 'u-ada' ? 'Ada Birinci' : 'Bora İkinci',
    authorAvatar: input.authorUserId === 'u-ada' ? 'A' : 'B',
    createdAt: '2026-12-06T18:00:00.000Z',
  }));
  session.current = { user: { id: 'u-ada' }, tenantId: 't-1', role: 'TENANT_OWNER' };
});

describe('addOpportunityNote: the author comes from the session, not the payload', () => {
  it('ignores a forged authorName and authorAvatar and writes the session user', async () => {
    // A payload a hostile or stale client could send. Held in a variable so the excess-property
    // check of the parameter type does not reject it at compile time: this is the wire shape.
    const forged = {
      opportunityId: 'o-1',
      text: 'Merhaba',
      authorName: 'Bora İkinci',
      authorAvatar: 'B',
    };

    const res = await addOpportunityNote(forged);

    expect(res.success).toBe(true);
    expect(written()).toEqual({ tenantId: 't-1', opportunityId: 'o-1', authorUserId: 'u-ada', text: 'Merhaba' });
    if (res.success) expect(res.note.authorName).toBe('Ada Birinci');
  });

  it('writes under whoever is signed in', async () => {
    session.current = { user: { id: 'u-bora' }, tenantId: 't-1', role: 'TENANT_OWNER' };

    await addOpportunityNote({ opportunityId: 'o-1', text: 'Not' });

    expect(written()).toMatchObject({ authorUserId: 'u-bora' });
  });

  it('refuses a session that has no membership in this tenant, rather than guessing an author', async () => {
    session.current = { user: { id: 'u-yabanci' }, tenantId: 't-1', role: 'TENANT_OWNER' };

    const res = await addOpportunityNote({ opportunityId: 'o-1', text: 'Not' });

    expect(res).toEqual({ success: false, error: 'AUTHOR_UNRESOLVED' });
    expect(notes.createOpportunityNote).not.toHaveBeenCalled();
  });

  it('refuses an empty note', async () => {
    const res = await addOpportunityNote({ opportunityId: 'o-1', text: '   ' });

    expect(res).toEqual({ success: false, error: 'INVALID_INPUT' });
    expect(notes.createOpportunityNote).not.toHaveBeenCalled();
  });
});

describe('addOpportunityNote: success means a saved row (NG-455)', () => {
  it('answers NOTE_SAVE_FAILED, not success, when the write throws', async () => {
    notes.createOpportunityNote.mockRejectedValueOnce(new Error('connection reset'));

    const res = await addOpportunityNote({ opportunityId: 'o-1', text: 'Kaybolmasın' });

    expect(res).toEqual({ success: false, error: 'NOTE_SAVE_FAILED' });
  });

  it('answers OPPORTUNITY_NOT_FOUND, not success, when there is no live opportunity to write on', async () => {
    notes.createOpportunityNote.mockResolvedValueOnce(null);

    const res = await addOpportunityNote({ opportunityId: 'o-yok', text: 'Boşluğa' });

    expect(res).toEqual({ success: false, error: 'OPPORTUNITY_NOT_FOUND' });
  });
});
