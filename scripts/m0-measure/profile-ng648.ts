/**
 * NG-648 profile. Offline: the same SEDIA snapshot pool and the same CallFitCall mapping as
 * measure-ng634.ts, scored through the production `scoreOpenCalls` (call-fit.ts). Prints wall time per
 * run and the time of the parts the scoring spends its time in (text folding, glossary folding, the rest).
 * No network, no database. Nothing is tuned here.
 *
 * Usage: pnpm exec tsx scripts/m0-measure/profile-ng648.ts [--runs 5] [--profile P1-tr]
 */
import { performance } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALL_FIT_TIMEZONE, type CallFitCall, scoreOpenCalls } from '@/modules/m0/server/call-fit';
import { foldTerm, normalizeKeywordList, type RuleProfile } from '@/lib/scoring/call-rule-score';
import { TR_EN_TERMS } from '@/lib/scoring/tr-en-terms';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const runs = Number(argOf('--runs', '5'));
const profileId = argOf('--profile', 'P1-tr');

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

const snapshot = JSON.parse(readFileSync(join(HERE, 'fixtures/sedia-open-full-2026-12-27.json'), 'utf8')) as Snapshot;
const now = snapshot.fetchedAt;
// `--all`: every raw row of the snapshot (1065 in the 27.12.2026 full fixture, the size the NG-634 load
// report used). Without it the pool is what the loader serves: expired calls removed (474).
const everything = args.includes('--all');
const seen = new Set<string>();
const pool: Snapshot['topics'] = [];
for (const t of snapshot.topics) {
  if (!everything && seen.has(t.identifier)) continue;
  seen.add(t.identifier);
  const ats = (t.deadlines ?? []).map((d) => d.at);
  if (!everything && ats.length > 0 && ats.every((at) => at < now)) continue;
  pool.push(t);
}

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

const profilesFile = JSON.parse(readFileSync(join(HERE, 'profiles.json'), 'utf8')) as {
  profiles: Array<{ id: string; country: string; orgType: string; trlRange: [number, number]; keywords: { tr: string[]; en: string[] } }>;
};
const pick = /-en$/.test(profileId) ? 'en' : 'tr';
const base = profilesFile.profiles.find((p) => profileId.startsWith(p.id)) ?? profilesFile.profiles[0];
if (!base) throw new Error('no profile');
const profile: RuleProfile = {
  country: base.country,
  orgType: base.orgType,
  trlRange: base.trlRange,
  keywords: base.keywords[pick],
};

function time<T>(fn: () => T): { ms: number; value: T } {
  const t0 = performance.now();
  const value = fn();
  return { ms: performance.now() - t0, value };
}

console.log(`pool=${calls.length} profile=${base.id} lang=${pick} keywords=${profile.keywords.length} runs=${runs}`);
const totals: number[] = [];
for (let run = 1; run <= runs; run++) {
  const whole = time(() => scoreOpenCalls(profile, calls, now));
  // Part 1: text folding of every call (title, call title, keywords, description), once per call.
  const folding = time(() => {
    for (const c of calls) {
      foldTerm(c.title);
      foldTerm([c.callTitle ?? '', ...normalizeKeywordList(c.keywords), c.description ?? ''].join(' \n '));
    }
  });
  // Part 2: glossary folding, as production does it: once per scored call (per scorer pass).
  const glossary = time(() => {
    for (let i = 0; i < calls.length; i++) {
      for (const [key, terms] of Object.entries(TR_EN_TERMS)) {
        foldTerm(key);
        for (const term of terms) foldTerm(term);
      }
    }
  });
  totals.push(whole.ms);
  console.log(
    `run=${run} whole_ms=${whole.ms.toFixed(0)} fold_text_ms=${folding.ms.toFixed(0)} fold_glossary_ms=${glossary.ms.toFixed(0)} ` +
      `recommended=${whole.value.recommendedCount} items=${whole.value.items.length}`,
  );
}
const sorted = [...totals].sort((a, b) => a - b);
console.log(`median_whole_ms=${sorted[Math.floor(sorted.length / 2)]?.toFixed(0)} min=${sorted[0]?.toFixed(0)} max=${sorted.at(-1)?.toFixed(0)}`);
