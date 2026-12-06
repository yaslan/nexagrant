import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * TASK-NG-450 — a pipeline note's author is the signed-in user, read on the server.
 *
 * Before this, `addOpportunityNote` took `authorName` / `authorAvatar` from the
 * browser and wrote them straight into the note, so any member could post as another.
 * These tests call the real action with a forged author in the payload and assert the
 * stored note still names the session user.
 */

const session = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => session.current) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/billing/pilot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/pilot')>();
  return { ...actual, assertTenantWritable: vi.fn(async () => undefined) };
});
vi.mock('@/lib/db', () => {
  const unreachable = () => {
    throw new Error('the database must not be reached in this test');
  };
  return { prisma: new Proxy({}, { get: unreachable }), withTenant: vi.fn(async () => unreachable()) };
});
vi.mock('@/lib/k5-pipeline/pipelineStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/k5-pipeline/pipelineStore')>();
  return {
    ...actual,
    getWorkspaceMembers: vi.fn(async () => [
      { id: 'u-ada', name: 'Ada Birinci', role: 'Kiracı Sahibi', avatar: 'A' },
      { id: 'u-bora', name: 'Bora İkinci', role: 'Üye', avatar: 'B' },
    ]),
    addInMemoryOpportunityNote: vi.fn(() => true),
  };
});

import { addOpportunityNote } from '@/app/[locale]/(app)/[workspace]/pipeline/actions';
import { addInMemoryOpportunityNote } from '@/lib/k5-pipeline/pipelineStore';

const stored = () => vi.mocked(addInMemoryOpportunityNote).mock.calls.at(-1)?.[2];

beforeEach(() => {
  vi.mocked(addInMemoryOpportunityNote).mockClear();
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
    expect(stored()).toMatchObject({
      text: 'Merhaba',
      authorId: 'u-ada',
      authorName: 'Ada Birinci',
      authorAvatar: 'A',
    });
    if (res.success) expect(res.note.authorName).toBe('Ada Birinci');
  });

  it('writes under the name of whoever is signed in', async () => {
    session.current = { user: { id: 'u-bora' }, tenantId: 't-1', role: 'TENANT_OWNER' };

    await addOpportunityNote({ opportunityId: 'o-1', text: 'Not' });

    expect(stored()).toMatchObject({ authorId: 'u-bora', authorName: 'Bora İkinci', authorAvatar: 'B' });
  });

  it('refuses a session that has no membership in this tenant, rather than guessing an author', async () => {
    session.current = { user: { id: 'u-yabanci' }, tenantId: 't-1', role: 'TENANT_OWNER' };

    const res = await addOpportunityNote({ opportunityId: 'o-1', text: 'Not' });

    expect(res).toEqual({ success: false, error: 'AUTHOR_UNRESOLVED' });
    expect(addInMemoryOpportunityNote).not.toHaveBeenCalled();
  });

  it('refuses an empty note', async () => {
    const res = await addOpportunityNote({ opportunityId: 'o-1', text: '   ' });

    expect(res).toEqual({ success: false, error: 'INVALID_INPUT' });
    expect(addInMemoryOpportunityNote).not.toHaveBeenCalled();
  });
});
