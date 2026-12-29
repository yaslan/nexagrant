'use server';

import { z } from 'zod';
import { requirePlatformAdmin } from '@/lib/tenant';
import {
  addProvinceToProgram,
  bulkRouteRegionalProgram,
  removeProvinceFromProgram,
  setRegionalProgramLink,
  setRegionalProgramPublished,
} from '@/lib/regional-programs/store';
import { parseVerifiedDate } from '@/lib/regional-programs/input';
import { loadRegionalProgramView, type RegionalProgramView } from '@/lib/regional-programs/view';
import type { BulkRouteResult, RegionalProgramError, RegionalProgramRow } from '@/core/contracts/regional-programs';

/**
 * NG-637 — platform-admin sunucu eylemleri (bölgesel programlar ekranı ve Lead Yönlendirme toplu eşleme).
 * Her eylem kendi yetkisini `requirePlatformAdmin()` ile denetler; girdi Zod ile doğrulanır; iş mantığı
 * `src/lib/regional-programs/store.ts` içindedir (burada kopyalanmaz). Gelecek tarih burada reddedilir.
 */

export type AdminError = RegionalProgramError | 'invalid_input' | 'invalid_date' | 'future_date';
export type AdminResult<T> = { ok: true; value: T } | { ok: false; error: AdminError; programId?: string };

const idSchema = z.string().min(1).max(64);
const provinceSchema = z.string().min(1).max(40);

const addSchema = z.object({ programId: idSchema, province: provinceSchema });
const removeSchema = z.object({ programId: idSchema, province: provinceSchema });
const linkSchema = z.object({
  programId: idSchema,
  officialUrl: z.string().trim().min(1).max(2048),
  verifiedDate: z.string().max(10),
  /** Yöneticinin beyanı: sayfayı açtığını ve HTTP 200 aldığını kendisi bildirir. Sunucu URL'yi çekmez. */
  declaredHttpStatus: z.number().int().min(100).max(599),
  note: z.string().trim().max(500).optional(),
  /** NG-650: what the screen showed (the stored values, not the draft). Required: a save without it is refused. */
  expected: z.object({
    officialUrl: z.string().max(2048).nullable(),
    lastVerifiedAt: z.iso.datetime().nullable(),
    verificationNote: z.string().max(500).nullable(),
  }),
});
const publishSchema = z.object({ programId: idSchema, published: z.boolean() });
/** Onaylanan önizleme (NG-637 Ö-2): ekranda gösterilen iller ve o anki yönlendirme sahipleri. */
const previewSchema = z.object({
  empty: z.array(provinceSchema).max(81),
  alreadyRouted: z.array(z.object({ province: provinceSchema, tenantId: idSchema, same: z.boolean() })).max(81),
});
const bulkSchema = z
  .object({ programId: idSchema, targetTenantId: idSchema, overwrite: z.boolean(), apply: z.boolean(), expected: previewSchema.optional() })
  .refine((v) => !v.apply || v.expected !== undefined, { message: 'expected_required', path: ['expected'] });

/** Not alanı (NG-637 Ö-1): gönderilmediyse undefined (mevcut korunur); boşsa null (bilerek silinir). */
function noteOf(note: string | undefined): string | null | undefined {
  if (note === undefined) return undefined;
  return note === '' ? null : note;
}

export async function listRegionalProgramsAction(): Promise<RegionalProgramView[]> {
  await requirePlatformAdmin();
  return loadRegionalProgramView();
}

export async function addRegionalProvinceAction(input: unknown): Promise<AdminResult<RegionalProgramRow>> {
  const { userId } = await requirePlatformAdmin();
  const parsed = addSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_input' };
  return addProvinceToProgram(parsed.data, userId);
}

export async function removeRegionalProvinceAction(input: unknown): Promise<AdminResult<RegionalProgramRow>> {
  const { userId } = await requirePlatformAdmin();
  const parsed = removeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_input' };
  return removeProvinceFromProgram(parsed.data, userId);
}

export async function setRegionalLinkAction(input: unknown): Promise<AdminResult<RegionalProgramRow>> {
  const { userId } = await requirePlatformAdmin();
  const parsed = linkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_input' };
  const date = parseVerifiedDate(parsed.data.verifiedDate);
  if (!date.ok) return { ok: false, error: date.error };
  return setRegionalProgramLink(
    {
      programId: parsed.data.programId,
      officialUrl: parsed.data.officialUrl,
      verifiedAt: date.date,
      verifiedHttpStatus: parsed.data.declaredHttpStatus,
      verificationNote: noteOf(parsed.data.note),
      expected: parsed.data.expected,
    },
    userId
  );
}

export async function setRegionalPublishedAction(input: unknown): Promise<AdminResult<RegionalProgramRow>> {
  const { userId } = await requirePlatformAdmin();
  const parsed = publishSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_input' };
  return setRegionalProgramPublished(parsed.data, userId);
}

/** Toplu eşleme. `apply: false` yalnız önizler; `overwrite` açık seçimdir (varsayılan false). */
export async function bulkRouteRegionalProgramAction(input: unknown): Promise<AdminResult<BulkRouteResult>> {
  const { userId } = await requirePlatformAdmin();
  const parsed = bulkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid_input' };
  return bulkRouteRegionalProgram(parsed.data, userId);
}
