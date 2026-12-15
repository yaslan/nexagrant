import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * NG-461. The list's `meta.ingestionEnabled` must be absent when the flag row cannot be read, so
 * the UI shows its neutral empty state rather than "alım kapalı". The ingestor still treats an
 * unreadable flag as OFF (isPartnerSearchIngestionEnabled).
 */
const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: { platformSetting: { findUnique: h.findUnique } } }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));

import { isPartnerSearchIngestionEnabled, readPartnerSearchIngestionFlag } from '@/modules/m1/server/partner-search/flag';

beforeEach(() => {
  h.findUnique.mockReset();
});

describe('partner-search ingestion flag read (NG-461)', () => {
  it('a stored true is true', async () => {
    h.findUnique.mockResolvedValue({ value: true });
    expect(await readPartnerSearchIngestionFlag()).toBe(true);
    expect(await isPartnerSearchIngestionEnabled()).toBe(true);
  });

  it('a stored false is false (the switch was read and is off)', async () => {
    h.findUnique.mockResolvedValue({ value: false });
    expect(await readPartnerSearchIngestionFlag()).toBe(false);
  });

  it('a missing row is false, not unknown', async () => {
    h.findUnique.mockResolvedValue(null);
    expect(await readPartnerSearchIngestionFlag()).toBe(false);
  });

  it('a failed read is null (unknown), so the UI can say nothing about the switch', async () => {
    h.findUnique.mockRejectedValue(new Error('connection lost'));
    expect(await readPartnerSearchIngestionFlag()).toBeNull();
  });

  it('a failed read still means OFF for the ingestor', async () => {
    h.findUnique.mockRejectedValue(new Error('connection lost'));
    expect(await isPartnerSearchIngestionEnabled()).toBe(false);
  });
});
