/**
 * Başvuru aşamaları (deadline stages) — pure, UI ve adapter tarafından ortak kullanılır.
 *
 * SEDIA aynı son tarihi birden çok `budgetTopicActionMap` kaydı için tekrarlar; her
 * kayıt için ayrı satır basmak yerine tarih değerine göre tekilleştirilir ve
 * kronolojik olarak aşama numarası yeniden verilir.
 */
export type DeadlineStage = { stage: number; at: string; tz: string };

export function dedupeDeadlineStages<T extends { at: string; tz: string }>(
  deadlines: readonly T[]
): DeadlineStage[] {
  const byInstant = new Map<number, T>();
  for (const d of deadlines) {
    const ms = new Date(d.at).getTime();
    // Keep the first record for an instant; unparseable values are dropped rather than shown.
    if (Number.isNaN(ms) || byInstant.has(ms)) continue;
    byInstant.set(ms, d);
  }
  return [...byInstant.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, d], idx) => ({ stage: idx + 1, at: d.at, tz: d.tz }));
}
