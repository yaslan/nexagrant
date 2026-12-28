/**
 * NG-648 equivalence dump. Offline, no database. Scores the full SEDIA snapshot (all 1065 raw rows, the
 * same set the NG-634 load report used) for all nine measurement profiles, both keyword languages, through
 * the production `scoreOpenCalls`. Writes one record per profile and language: sha256 of the whole item list
 * (score, status, recommended, criteria, hits, missingInfo, deadline) and the identifier order, plus the
 * recommended list. Run before and after a change and compare the files: the same input must give the same
 * points, order and recommendation list.
 *
 * Usage: pnpm exec tsx scripts/m0-measure/equivalence-ng648.ts --out <file.json>
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALL_FIT_TIMEZONE, type CallFitCall, scoreOpenCalls } from '@/modules/m0/server/call-fit';
import type { RuleProfile } from '@/lib/scoring/call-rule-score';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;
if (!outFile) throw new Error('--out <file.json> is required');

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
  profiles: Array<{ id: string; country: string; orgType: string; trlRange: [number, number]; keywords: { tr: string[]; en: string[] } }>;
}

const readJson = <T>(name: string): T => JSON.parse(readFileSync(join(HERE, name), 'utf8')) as T;
const snapshot = readJson<Snapshot>('fixtures/sedia-open-full-2026-12-27.json');
const now = snapshot.fetchedAt;

const calls: CallFitCall[] = snapshot.topics.map((t) => {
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

const profiles = [
  ...readJson<ProfileFile>('profiles.json').profiles,
  ...readJson<ProfileFile>('profiles-r4.json').profiles,
  ...readJson<ProfileFile>('profiles-r5.json').profiles,
];

const records: Array<Record<string, unknown>> = [];
for (const p of profiles) {
  for (const lang of ['tr', 'en'] as const) {
    const profile: RuleProfile = { country: p.country, orgType: p.orgType, trlRange: p.trlRange, keywords: p.keywords[lang] };
    const { items, recommendedCount } = scoreOpenCalls(profile, calls, now);
    records.push({
      profile: p.id,
      lang,
      items: items.length,
      recommendedCount,
      sha256: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
      order: createHash('sha256').update(items.map((i) => i.identifier).join('\n')).digest('hex'),
      recommended: items.filter((i) => i.recommended).map((i) => i.identifier),
    });
  }
}
writeFileSync(outFile, JSON.stringify({ calls: calls.length, now, records }, null, 2));
console.log(`wrote ${outFile}: ${records.length} records over ${calls.length} calls`);
