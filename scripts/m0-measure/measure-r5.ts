/**
 * NG-628 Faz A, 5. tur measurement. Offline: reads the full SEDIA snapshot, the profiles of
 * rounds 4 (P4-P6, labels-r4/) and 5 (P7-P9, labels-r5/). Labels were committed before any run
 * that used them. No network, no database, no AI call.
 *
 * Usage:
 *   pnpm exec tsx scripts/m0-measure/measure-r5.ts --version v1|v2 [--glossary] [--out <file.json>]
 *
 * Pool: the snapshot's topics, duplicates by identifier dropped (first kept), calls whose
 * deadlines have all passed at snapshot.fetchedAt removed. Calls with no deadline are kept
 * and counted separately.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  rankRuleScores,
  type RuleProfile,
  type RuleScore,
  scoreCallForProfile,
} from '@/lib/scoring/call-rule-score';
import {
  rankRuleScoresV2,
  type RuleCallV2,
  type RuleScoreV2,
  scoreCallForProfileV2,
} from '@/lib/scoring/call-rule-score-v2';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = 'fixtures/sedia-open-full-2026-12-27.json';
const TOP_N = 10;
const MIN_RELEVANT_TOP10 = 7;
const MIN_GAP = 20;

const args = process.argv.slice(2);
const argOf = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const version = argOf('--version') ?? 'v1';
if (version !== 'v1' && version !== 'v2') throw new Error(`--version must be v1 or v2, got ${version}`);
const useGlossary = args.includes('--glossary');
const outFile = argOf('--out');

interface Snapshot {
  fetchedAt: string;
  topics: Array<{
    identifier: string;
    title: string;
    callTitle?: string;
    keywords: unknown[];
    description?: string | null;
    eligibility?: { eligibleCountries?: string[] | null } | null;
    trl?: number | null;
    deadlines?: Array<{ stage: number; at: string; tz: string }>;
    nextDeadlineAt?: string | null;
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
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const snapshotRaw = readText(FIXTURE);
const snapshot = JSON.parse(snapshotRaw) as Snapshot;
const profileRaw = readText('profiles-r4.json') + '\n' + readText('profiles-r5.json');
const profileFiles = [readText('profiles-r4.json'), readText('profiles-r5.json')].map(
  (raw) => JSON.parse(raw) as ProfileFile,
);
const profileFile: ProfileFile = { profiles: profileFiles.flatMap((f) => f.profiles) };
const labelDirOf = (id: string): string => (/^P[7-9]-/.test(id) ? 'labels-r5' : 'labels-r4');
const now = snapshot.fetchedAt;

// ---- pool -------------------------------------------------------------------------------
const seen = new Set<string>();
let duplicates = 0;
let expired = 0;
let noDeadline = 0;
const pool: Snapshot['topics'] = [];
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

const toCall = (t: Snapshot['topics'][number]): RuleCallV2 => ({
  identifier: t.identifier,
  title: t.title,
  callTitle: t.callTitle ?? null,
  keywords: t.keywords,
  description: t.description ?? null,
  eligibleCountries: t.eligibility?.eligibleCountries ?? null,
  // The SEDIA adapter does not map applicant types; Call.eligibleApplicantTypes is empty for these topics.
  eligibleApplicantTypes: [],
  trl: t.trl ?? null,
  deadlineAts: (t.deadlines ?? []).map((d) => d.at),
});

const calls = pool.map(toCall);
const byId = new Map(pool.map((t) => [t.identifier, t]));

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

async function loadGlossary(): Promise<Record<string, readonly string[]>> {
  const mod = (await import('@/lib/scoring/tr-en-terms')) as { TR_EN_TERMS: Record<string, readonly string[]> };
  return mod.TR_EN_TERMS;
}

interface Row {
  identifier: string;
  score: number | null;
  blocked: boolean;
  blockReasons: string[];
  confident: boolean;
  knownWeight: number;
  unknownCriteria: string[];
  titleHits: string[];
  bodyHits: string[];
  nearestUpcoming: string | null;
}

async function main(): Promise<void> {
  const glossary = useGlossary ? await loadGlossary() : undefined;
  const titleById = new Map(pool.map((t) => [t.identifier, t.title]));
  const knownCounts = {
    country: calls.filter((c) => (c.eligibleCountries ?? []).length > 0).length,
    applicantType: calls.filter((c) => c.eligibleApplicantTypes.length > 0).length,
    trl: calls.filter((c) => c.trl !== null).length,
  };

  const runs: Record<string, unknown>[] = [];
  for (const p of profileFile.profiles) {
    const labels = JSON.parse(readText(`${labelDirOf(p.id)}/${p.id}.json`)) as { relevant: string[] };
    const relevant = new Set(labels.relevant);
    for (const lang of ['tr', 'en'] as const) {
      const profile: RuleProfile = {
        country: p.country,
        orgType: p.orgType,
        trlRange: p.trlRange,
        keywords: p.keywords[lang],
      };

      // Keyword facts (title / body) are the same for v1 and v2; v2's scorer reports them.
      const v2Scores: RuleScoreV2[] = calls.map((c) => scoreCallForProfileV2(profile, c, now, { glossary }));
      const v1Scores: RuleScore[] = calls.map((c) => scoreCallForProfile(profile, c, { glossary }));
      const rows: Row[] = v2Scores.map((split, i) => {
        const s = version === 'v1' ? v1Scores[i]! : split;
        return {
          identifier: s.identifier,
          score: s.score,
          blocked: s.blocked,
          blockReasons: s.blockReasons,
          confident: s.confident,
          knownWeight: s.knownWeight,
          unknownCriteria: s.criteria.filter((x) => x.state === 'unknown').map((x) => x.criterion),
          // Keyword facts are identical for v1 and v2; v2's scorer reports the title/body split.
          titleHits: split.titleHits,
          bodyHits: split.bodyHits,
          nearestUpcoming: split.nearestUpcoming,
        };
      });
      const rankedIds = (
        version === 'v1' ? rankRuleScores(v1Scores) : rankRuleScoresV2(v2Scores)
      ).map((s) => s.identifier);
      const rowById = new Map(rows.map((r) => [r.identifier, r]));
      const ranked = rankedIds.map((id) => rowById.get(id)!);
      const top = ranked.slice(0, TOP_N);
      const relevantTop = top.filter((r) => relevant.has(r.identifier)).length;
      const numeric = rows.map((r) => r.score).filter((v): v is number => v !== null);
      const topNumeric = top.map((r) => r.score).filter((v): v is number => v !== null);
      const topMean = topNumeric.length ? topNumeric.reduce((a, b) => a + b, 0) / topNumeric.length : 0;
      const med = numeric.length ? median(numeric) : 0;
      const gap = topMean - med;

      const missed = ranked
        .map((r, index) => ({ r, rank: index + 1 }))
        .filter(({ r, rank }) => relevant.has(r.identifier) && rank > TOP_N)
        .slice(0, 5)
        .map(({ r, rank }) => ({
          rank,
          identifier: r.identifier,
          title: titleById.get(r.identifier),
          score: r.score,
          blocked: r.blocked,
          titleHits: r.titleHits,
          bodyHits: r.bodyHits,
        }));

      runs.push({
        version,
        profile: p.id,
        label: p.label,
        lang,
        keywords: p.keywords[lang],
        relevantTotal: relevant.size,
        relevantInPool: [...relevant].filter((id) => byId.has(id)).length,
        relevantTop10: relevantTop,
        top10MeanScore: Number(topMean.toFixed(2)),
        medianScore: Number(med.toFixed(2)),
        gap: Number(gap.toFixed(2)),
        scoredCalls: numeric.length,
        blockedInTop10: top.filter((r) => r.blocked).length,
        passed: relevantTop >= MIN_RELEVANT_TOP10 && gap >= MIN_GAP,
        top10: top.map((r, index) => {
          const call = byId.get(r.identifier)!;
          return {
            rank: index + 1,
            identifier: r.identifier,
            title: call.title,
            score: r.score,
            relevant: relevant.has(r.identifier),
            blocked: r.blocked,
            blockReasons: r.blockReasons,
            unknownCriteria: r.unknownCriteria,
            titleHits: r.titleHits,
            bodyHits: r.bodyHits,
            knownWeight: r.knownWeight,
            confident: r.confident,
            deadlines: (call.deadlines ?? []).map((d) => d.at),
          };
        }),
        missedRelevant: missed,
      });
    }
  }

  const report = {
    version: version === 'v1' ? 'call-rule-1' : 'call-rule-2',
    glossary: useGlossary ? 'tr-en-terms' : 'none',
    snapshot: { fetchedAt: now, rawCount: snapshot.topics.length, sha256: sha256(snapshotRaw) },
    pool: { count: pool.length, duplicates, expiredRemoved: expired, noDeadline },
    knownCounts,
    profilesSha256: sha256(profileRaw),
    criteria: { topN: TOP_N, minRelevantTop10: MIN_RELEVANT_TOP10, minGap: MIN_GAP },
    runs,
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (outFile) writeFileSync(outFile, json, 'utf8');
  console.log(`version=${version} glossary=${useGlossary ? 'tr-en-terms' : 'none'}`);
  console.log(`pool=${pool.length} duplicates=${duplicates} expiredRemoved=${expired} noDeadline=${noDeadline}`);
  console.log(`known country=${knownCounts.country} applicantType=${knownCounts.applicantType} trl=${knownCounts.trl}`);
  console.log(`sha256=${sha256(json)}`);
  for (const r of runs) {
    console.log(
      `${String(r.profile).padEnd(16)} ${r.lang} relevantTop10=${r.relevantTop10}/10 top10Mean=${r.top10MeanScore} median=${r.medianScore} gap=${r.gap} scored=${r.scoredCalls} passed=${r.passed}`,
    );
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
