/**
 * Başvuru aşamaları (deadline stages) — pure, UI ve adapter tarafından ortak kullanılır.
 *
 * SEDIA aynı son tarihi birden çok `budgetTopicActionMap` kaydı için tekrarlar; her
 * kayıt için ayrı satır basmak yerine tarih değerine göre tekilleştirilir ve
 * kronolojik olarak aşama numarası yeniden verilir.
 */
export type DeadlineStage = { stage: number; at: string; tz: string };

/**
 * The deadline that decides whether a call is still open (NG-641).
 *
 * - Two-stage call: its first stage. Once that closes, no new application is taken.
 * - `multiple cut-off` call (several rounds): the earliest round still ahead of `now`, so a round
 *   that has passed does not hide the next one. When every round has passed, the last one.
 * - Any other call: the first stage, as before.
 *
 * `stages` must be in chronological order (as `dedupeDeadlineStages` returns them). A deadline equal
 * to `now` is still ahead, the same boundary `effectiveTopicStatus` uses.
 */
export function pickNextDeadline(
  stages: readonly { at: string }[],
  multipleCutOff: boolean,
  now: Date,
): string | null {
  const first = stages[0];
  if (!first) return null;
  if (!multipleCutOff) return first.at;
  // The earliest cut-off still ahead, whatever the order the stages came in.
  let ahead: { at: string } | null = null;
  for (const s of stages) {
    if (new Date(s.at).getTime() < now.getTime()) continue;
    if (ahead === null || new Date(s.at).getTime() < new Date(ahead.at).getTime()) ahead = s;
  }
  return (ahead ?? stages[stages.length - 1]!).at;
}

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
