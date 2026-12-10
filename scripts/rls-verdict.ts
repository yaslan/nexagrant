/**
 * The last line of a passing scripts/check-rls-live.ts run (NG-528). It names only the probes that
 * ran: with no tenant row anywhere (a fresh install) the read probe has nothing to read, and the run
 * is not green. `green` is what the caller turns into the exit code.
 */
export function rlsVerdict(v: { models: number; role: string; readTables: number; writeMeasured: boolean }): { text: string; green: boolean } {
  const read = v.readTables > 0 ? `okuma ${v.readTables} dolu tabloda kiracı sınırında reddedildi` : 'okuma ÖLÇÜLMEDİ (kiracıya ait satır yok)';
  const write = v.writeMeasured ? 'yazma AiUsageLog üzerinde kiracı sınırında reddedildi' : 'yazma ÖLÇÜLMEDİ (AiUsageLog tablosu yok)';
  const green = v.readTables > 0 && v.writeMeasured;
  const head = green ? '✅' : '⚠  KISMİ ÖLÇÜM, yeşil değil:';
  const text = `${head} ${v.models} kiracıya özel tabloda politika yerinde; ${v.role} rolüyle ${read}, ${write}.`;
  return { text, green };
}
