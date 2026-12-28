import { systemDbClient, prisma } from '@/lib/db';
import { withSystemScopeOn } from '@/lib/system-scope';
import type { RegionalProgramRow } from '@/core/contracts/regional-programs';
import { listRegionalPrograms } from './store';

/**
 * NG-637 — yönetici ekranının okuma görünümü: ajans satırı + son değiştireninin adı. Adı bulmak için
 * kullanıcı tablosu okunur (yalnız `id`/`name`, platform kapsamında). İş kuralı yok; yazma yok.
 */

export type RegionalProgramView = RegionalProgramRow & { updatedByName: string | null };

export async function loadRegionalProgramView(db: typeof prisma = systemDbClient()): Promise<RegionalProgramView[]> {
  const rows = await listRegionalPrograms(db);
  const ids = [...new Set(rows.map((r) => r.updatedBy).filter((id): id is string => !!id))];
  const names = new Map<string, string | null>();
  if (ids.length > 0) {
    const users = await withSystemScopeOn(db, 'platform-admin', 'regional-program.actor-names', (tx) =>
      tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    );
    for (const u of users) names.set(u.id, u.name?.trim() || null);
  }
  return rows.map((r) => ({ ...r, updatedByName: r.updatedBy ? names.get(r.updatedBy) ?? null : null }));
}
