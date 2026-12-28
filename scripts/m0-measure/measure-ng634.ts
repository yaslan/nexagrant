/**
 * NG-634 measurement. Offline: the full SEDIA snapshot pool (same pool rules as measure-r5.ts), all
 * nine profiles, both keyword languages (tr, en). Scores through the production `scoreOpenCalls`
 * (call-fit.ts), so the number is the rule that the route serves. The OLD rule (confident, score > 0)
 * is recomputed from the same items for the P1-P3 regression and for the comparison.
 *
 * Labels: P1-P3 from labels-full/ (round 3, the set measure-r3.ts uses), P4-P6 labels-r4/, P7-P9 labels-r5/.
 * No network, no database, no AI call. Thresholds are NOT tuned here: the numbers are printed as they are.
 *
 * Usage: pnpm exec tsx scripts/m0-measure/measure-ng634.ts [--out <file.json>]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CALL_FIT_RECOMMEND_MIN_SCORE,
  CALL_FIT_TIMEZONE,
  type CallFitCall,
  scoreOpenCalls,
  type CallFitItem,
} from '@/modules/m0/server/call-fit';

import type { RuleProfile } from '@/lib/scoring/call-rule-score';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = 'fixtures/sedia-open-full-2026-12-27.json';
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;

interface Snapshot {
  fetchedAt: string;
  topics: Array<{
    identifier: string;
    title: string;
    callTitle?: string;
    keywords: unknown[];
    description?: string | null;
    eligibility?: { eligibleCountries?: string[] | null; countriesExcluded?: string[] | null; restricted?: string | null } | null;
    trl?: number | null;
    deadlines?: Array<{ stage: number; at: string; tz: string }>;
  }>;
}
interface ProfileFile {
  profiles: Array<{
    id: string;
    label: string;
    country: string;
    orgType: string;
    trlRange: [number, number];
    keywords: { tr: string[]; en: string[] };
  }>;
}

const readText = (name: string): string => readFileSync(join(HERE, name), 'utf8');
const snapshotRaw = readText(FIXTURE);
const snapshot = JSON.parse(snapshotRaw) as Snapshot;
const now = snapshot.fetchedAt;

// Pool: same rules as measure-r5.ts (duplicates by identifier dropped, all-deadlines-passed removed).
const seen = new Set<string>();
const pool: Snapshot['topics'] = [];
let duplicates = 0;
let expired = 0;
let noDeadline = 0;
for (const t of snapshot.topics) {
  if (seen.has(t.identifier)) {
    duplicates++;
    continue;
  }
  seen.add(t.identifier);
  const ats = (t.deadlines ?? []).map((d) => d.at);
  if (ats.length === 0) {
    noDeadline++;
    pool.push(t);
    continue;
  }
  if (ats.every((at) => at < now)) {
    expired++;
    continue;
  }
  pool.push(t);
}

// Same shape as the production loader (call-fit-data.ts): eligibility = countriesExcluded / restricted
// when the row records them (null otherwise), deadlines keep the tz of their own row.
const calls: CallFitCall[] = pool.map((t) => {
  const excluded = (t.eligibility?.countriesExcluded ?? []).filter((c) => typeof c === 'string' && c.length > 0);
  const restricted = t.eligibility?.restricted?.trim() ? t.eligibility.restricted : null;
  const deadlines = (t.deadlines ?? []).map((d) => ({ at: d.at, tz: d.tz || CALL_FIT_TIMEZONE }));
  return {
    identifier: t.identifier,
    title: t.title,
    callTitle: t.callTitle ?? null,
    keywords: t.keywords,
    description: t.description ?? null,
    eligibleCountries: t.eligibility?.eligibleCountries ?? null,
    eligibility: excluded.length === 0 && restricted === null ? null : { restricted, countriesExcluded: excluded },
    eligibleApplicantTypes: [],
    trl: t.trl ?? null,
    deadlineAts: deadlines.map((d) => d.at),
    deadlines,
  };
});

const profileFile: ProfileFile = {
  profiles: [
    ...(JSON.parse(readText('profiles.json')) as ProfileFile).profiles,
    ...(JSON.parse(readText('profiles-r4.json')) as ProfileFile).profiles,
    ...(JSON.parse(readText('profiles-r5.json')) as ProfileFile).profiles,
  ],
};
const labelDirOf = (id: string): string => {
  if (/^P[1-3]-/.test(id)) return 'labels-full';
  if (/^P[7-9]-/.test(id)) return 'labels-r5';
  return 'labels-r4';
};

// Old rule (before NG-634), recomputed from the same production items: confident = known weight >= 50,
// recommended = scored && confident && score > 0 && a keyword hit.
interface Row {
  identifier: string;
  status: string;
  score: number | null;
  knownWeight: number;
  hit: boolean;
  newRec: boolean;
  oldRec: boolean;
  relevant: boolean;
}

function oldRecommended(item: CallFitItem): boolean {
  const knownWeight = item.criteria.filter((c) => c.state !== 'unknown').reduce((s, c) => s + c.max, 0);
  const hit = item.titleHits.length + item.bodyHits.length > 0;
  return item.status === 'scored' && knownWeight >= 50 && (item.score ?? 0) > 0 && hit;
}

const profileRows: Array<Record<string, unknown>> = [];
const tables: string[] = [];
const detail: Record<string, unknown> = {};

for (const p of profileFile.profiles) {
  const labels = JSON.parse(readText(`${labelDirOf(p.id)}/${p.id}.json`)) as { relevant: string[] };
  const relevant = new Set(labels.relevant);
  const relevantInPool = [...relevant].filter((id) => seen.has(id)).length;
  for (const lang of ['tr', 'en'] as const) {
    const keywords = p.keywords[lang];
    const profile: RuleProfile = { country: p.country, orgType: p.orgType, trlRange: p.trlRange, keywords };
    // scoreOpenCalls applies the production glossary (TR_EN_TERMS) itself.
    const { items, recommendedCount } = scoreOpenCalls(profile, calls, now);
    const rows: Row[] = items.map((item) => ({
      identifier: item.identifier,
      status: item.status,
      score: item.score,
      knownWeight: item.criteria.filter((c) => c.state !== 'unknown').reduce((s, c) => s + c.max, 0),
      hit: item.titleHits.length + item.bodyHits.length > 0,
      newRec: item.recommended,
      oldRec: oldRecommended(item),
      relevant: relevant.has(item.identifier),
    }));
    const newRecs = rows.filter((r) => r.newRec);
    const oldRecs = rows.filter((r) => r.oldRec);
    const newRel = newRecs.filter((r) => r.relevant).length;
    const oldRel = oldRecs.filter((r) => r.relevant).length;
    const scored = rows.filter((r) => r.status === 'scored').length;
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    // Sanity: the production count must equal the independent count from the rule (owner decision
    // 28.12.2026: an unknown TRL does not stop a recommendation; a blocked call never is one).
    const allowed = (status: string) => status === 'scored' || status === 'call_trl_unknown';
    const independent = rows.filter((r) => allowed(r.status) && r.hit && (r.score ?? 0) >= CALL_FIT_RECOMMEND_MIN_SCORE).length;
    if (independent !== recommendedCount) throw new Error(`${p.id} ${lang}: production ${recommendedCount} != independent ${independent}`);

    const row = {
      profile: p.id,
      label: p.label,
      lang,
      keywords,
      pool: calls.length,
      scored,
      byStatus,
      relevantTotal: relevant.size,
      relevantInPool,
      oldRecommended: oldRecs.length,
      oldRelevantRecommended: oldRel,
      newRecommended: recommendedCount,
      newRelevantRecommended: newRel,
      newPrecision: recommendedCount ? Number((newRel / recommendedCount).toFixed(3)) : null,
      newRecallOfRelevantInPool: relevantInPool ? Number((newRel / relevantInPool).toFixed(3)) : null,
    };
    profileRows.push(row);
    detail[`${p.id}-${lang}`] = newRecs.map((r) => ({
      identifier: r.identifier,
      score: r.score,
      relevant: r.relevant,
      titleOrBodyHit: r.hit,
    }));
    tables.push(
      `| ${p.id} | ${lang} | ${calls.length} | ${scored} | ${oldRecs.length} (${oldRel} ilgili) | ${recommendedCount} (${newRel} ilgili) | ${row.newPrecision ?? '-'} | ${relevantInPool}/${relevant.size} |`,
    );
  }
}

const report = {
  task: 'NG-634',
  rule: { recommended: 'not blocked && topic hit && score >= CALL_FIT_RECOMMEND_MIN_SCORE', threshold: CALL_FIT_RECOMMEND_MIN_SCORE },
  snapshot: { fetchedAt: now, rawCount: snapshot.topics.length, sha256: createHash('sha256').update(snapshotRaw).digest('hex') },
  pool: { count: calls.length, duplicates, expiredRemoved: expired, noDeadline },
  rows: profileRows,
  newRecommendedDetail: detail,
};

const header =
  '| profil | dil | havuz | scored | eski öneri (ilgili) | yeni öneri (ilgili) | yeni kesinlik | etikette havuzda/toplam |\n|---|---|---|---|---|---|---|---|';
console.log(header);
console.log(tables.join('\n'));
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`wrote ${outFile}`);
}
