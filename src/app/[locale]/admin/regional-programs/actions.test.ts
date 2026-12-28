import { beforeEach, describe, expect, test, vi } from 'vitest';

const store = vi.hoisted(() => ({
  addProvinceToProgram: vi.fn(async () => ({ ok: true, value: {} })),
  removeProvinceFromProgram: vi.fn(async () => ({ ok: true, value: {} })),
  setRegionalProgramLink: vi.fn(async () => ({ ok: true, value: {} })),
  setRegionalProgramPublished: vi.fn(async () => ({ ok: true, value: {} })),
  bulkRouteRegionalProgram: vi.fn(async () => ({ ok: true, value: { preview: { empty: [], alreadyRouted: [] }, applied: 0 } })),
}));
const view = vi.hoisted(() => ({ loadRegionalProgramView: vi.fn(async () => []) }));
const auth = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn() }));
vi.mock('@/lib/regional-programs/store', () => store);
vi.mock('@/lib/regional-programs/view', () => view);
vi.mock('@/lib/tenant', () => auth);

import {
  addRegionalProvinceAction,
  bulkRouteRegionalProgramAction,
  listRegionalProgramsAction,
  removeRegionalProvinceAction,
  setRegionalLinkAction,
  setRegionalPublishedAction,
} from './actions';

/** NG-650: the values the admin's screen showed when the form was drawn (the page's own stored values). */
const shown = {
  officialUrl: 'https://www.istka.org.tr/eski-destek',
  lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  verificationNote: 'Eski not',
};

const link = {
  programId: 'rp_1',
  officialUrl: 'https://www.istka.org.tr/destek-turleri',
  verifiedDate: '2026-12-28',
  declaredHttpStatus: 200,
  expected: shown,
};

/** NG-637 — every regional-program admin action is platform-admin only, validates input, and reaches the store only then. */
describe('regional-programs admin actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.requirePlatformAdmin.mockResolvedValue({ userId: 'admin_1' });
  });

  test('a non-admin is refused before any store or view call, by every action', async () => {
    auth.requirePlatformAdmin.mockRejectedValue(new Error('PLATFORM_ADMIN_REQUIRED'));
    await expect(listRegionalProgramsAction()).rejects.toThrow('PLATFORM_ADMIN_REQUIRED');
    await expect(addRegionalProvinceAction({ programId: 'rp_1', province: 'Rize' })).rejects.toThrow();
    await expect(removeRegionalProvinceAction({ programId: 'rp_1', province: 'Rize' })).rejects.toThrow();
    await expect(setRegionalLinkAction(link)).rejects.toThrow();
    await expect(setRegionalPublishedAction({ programId: 'rp_1', published: true })).rejects.toThrow();
    await expect(bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't', overwrite: false, apply: true })).rejects.toThrow();
    expect(view.loadRegionalProgramView).not.toHaveBeenCalled();
    for (const fn of Object.values(store)) expect(fn).not.toHaveBeenCalled();
  });

  test('add and remove pass the admin id as actor; malformed input never reaches the store', async () => {
    await addRegionalProvinceAction({ programId: 'rp_1', province: 'Rize' });
    expect(store.addProvinceToProgram).toHaveBeenCalledWith({ programId: 'rp_1', province: 'Rize' }, 'admin_1');
    await removeRegionalProvinceAction({ programId: 'rp_1', province: 'Rize' });
    expect(store.removeProvinceFromProgram).toHaveBeenCalledWith({ programId: 'rp_1', province: 'Rize' }, 'admin_1');

    expect(await addRegionalProvinceAction({ programId: '', province: 'Rize' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await removeRegionalProvinceAction({ province: 'Rize' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await removeRegionalProvinceAction({ programId: 'rp_1', province: 5 })).toEqual({ ok: false, error: 'invalid_input' });
    expect(store.addProvinceToProgram).toHaveBeenCalledTimes(1);
    expect(store.removeProvinceFromProgram).toHaveBeenCalledTimes(1);
  });

  test('a link is stored with the UTC date of the chosen day and the admin declared status', async () => {
    await setRegionalLinkAction(link);
    expect(store.setRegionalProgramLink).toHaveBeenCalledWith(
      {
        programId: 'rp_1',
        officialUrl: link.officialUrl,
        verifiedAt: new Date(Date.UTC(2026, 11, 28)),
        verifiedHttpStatus: 200,
        // No note in the request: the store keeps the stored note (NG-637 Ö-1). The page always sends one.
        verificationNote: undefined,
        expected: shown,
      },
      'admin_1'
    );
  });

  test('NG-650: a link request without what the screen showed is refused before the store (no blind overwrite)', async () => {
    const withoutExpected: Record<string, unknown> = { ...link };
    delete withoutExpected.expected;
    expect(await setRegionalLinkAction(withoutExpected)).toEqual({ ok: false, error: 'invalid_input' });
    expect(await setRegionalLinkAction({ ...link, expected: { ...shown, lastVerifiedAt: 'ayni gun' } })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await setRegionalLinkAction({ ...link, expected: { ...shown, officialUrl: 5 } })).toEqual({ ok: false, error: 'invalid_input' });
    expect(store.setRegionalProgramLink).not.toHaveBeenCalled();
  });

  test('NG-650: the shown values reach the store as typed; an unset date or note is null, not omitted', async () => {
    await setRegionalLinkAction({ ...link, expected: { officialUrl: null, lastVerifiedAt: null, verificationNote: null } });
    expect(store.setRegionalProgramLink).toHaveBeenLastCalledWith(
      expect.objectContaining({ expected: { officialUrl: null, lastVerifiedAt: null, verificationNote: null } }),
      'admin_1'
    );
  });

  test('the note is sent as typed: an empty note clears it, an omitted note is left for the store to keep (NG-637 Ö-1)', async () => {
    await setRegionalLinkAction({ ...link, note: '  Yeni not  ' });
    expect(store.setRegionalProgramLink).toHaveBeenLastCalledWith(expect.objectContaining({ verificationNote: 'Yeni not' }), 'admin_1');
    await setRegionalLinkAction({ ...link, note: '' });
    expect(store.setRegionalProgramLink).toHaveBeenLastCalledWith(expect.objectContaining({ verificationNote: null }), 'admin_1');
    await setRegionalLinkAction(link);
    const [sent] = store.setRegionalProgramLink.mock.lastCall as unknown as [{ verificationNote?: unknown }];
    expect(sent.verificationNote).toBeUndefined();
  });

  test('a future verification date is refused on the server, before the store', async () => {
    const future = new Date();
    future.setUTCDate(future.getUTCDate() + 3);
    const day = future.toISOString().slice(0, 10);
    expect(await setRegionalLinkAction({ ...link, verifiedDate: day })).toEqual({ ok: false, error: 'future_date' });
    expect(store.setRegionalProgramLink).not.toHaveBeenCalled();
  });

  test('a date that does not exist in the calendar is refused', async () => {
    expect(await setRegionalLinkAction({ ...link, verifiedDate: '2026-02-31' })).toEqual({ ok: false, error: 'invalid_date' });
    expect(await setRegionalLinkAction({ ...link, verifiedDate: 'yarin' })).toEqual({ ok: false, error: 'invalid_date' });
    expect(store.setRegionalProgramLink).not.toHaveBeenCalled();
  });

  test('a malformed link or publish request never reaches the store', async () => {
    expect(await setRegionalLinkAction({ ...link, declaredHttpStatus: 'ok' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await setRegionalLinkAction({ ...link, officialUrl: '' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(await setRegionalPublishedAction({ programId: 'rp_1', published: 'yes' })).toEqual({ ok: false, error: 'invalid_input' });
    expect(store.setRegionalProgramLink).not.toHaveBeenCalled();
    expect(store.setRegionalProgramPublished).not.toHaveBeenCalled();
  });

  test('bulk route passes the admin id, the choice to overwrite and the apply flag through; preview is the default path', async () => {
    await bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't_1', overwrite: false, apply: false });
    expect(store.bulkRouteRegionalProgram).toHaveBeenCalledWith({ programId: 'rp_1', targetTenantId: 't_1', overwrite: false, apply: false }, 'admin_1');
    expect(await bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't_1', overwrite: 'yes', apply: true })).toEqual({
      ok: false,
      error: 'invalid_input',
    });
    expect(store.bulkRouteRegionalProgram).toHaveBeenCalledTimes(1);
  });

  test('bulk apply must carry the previewed plan; the plan is validated and handed to the store for comparison only (NG-637 Ö-2)', async () => {
    const shown = { empty: ['Zonguldak'], alreadyRouted: [{ province: 'Bartın', tenantId: 't_b', same: false }] };
    expect(await bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't_1', overwrite: true, apply: true })).toEqual({
      ok: false,
      error: 'invalid_input',
    });
    expect(
      await bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't_1', overwrite: true, apply: true, expected: { empty: [5], alreadyRouted: [] } })
    ).toEqual({ ok: false, error: 'invalid_input' });
    expect(store.bulkRouteRegionalProgram).not.toHaveBeenCalled();

    await bulkRouteRegionalProgramAction({ programId: 'rp_1', targetTenantId: 't_1', overwrite: true, apply: true, expected: shown });
    expect(store.bulkRouteRegionalProgram).toHaveBeenCalledWith(
      { programId: 'rp_1', targetTenantId: 't_1', overwrite: true, apply: true, expected: shown },
      'admin_1'
    );
  });
});
