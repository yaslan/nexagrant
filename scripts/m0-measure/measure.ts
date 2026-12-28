/**
 * NG-628 Faz A measurement. Offline: reads the SEDIA snapshot, the profiles and the labels
 * committed before the scorer (see CRITERIA.md). No network, no database, no AI call.
 *
 * Usage:
 *   pnpm exec tsx scripts/m0-measure/measure.ts [--glossary] [--out <file.json>]
 *
 * Without --glossary the profile keywords are matched as written. With it, the terms in
 * src/lib/scoring/tr-en-terms.ts are also tried. Output is deterministic for the same inputs.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  rankRuleScores,
  type RuleCall,
  type RuleProfile,
  type RuleScore,
  scoreCallForProfile,
} from '@/lib/scoring/call-rule-score';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOP_N = 10;
const MIN_RELEVANT_TOP10 = 7;
const MIN_GAP = 20;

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
    deadlines?: unknown[];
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

const args = process.argv.slice(2);
const useGlossary = args.includes('--glossary');
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : undefined;

const readJson = <T>(name: string): { value: T; raw: string } => {
  const raw = readFileSync(join(HERE, name), 'utf8');
  return { value: JSON.parse(raw) as T, raw };
};

const snapshotFile = readJson<Snapshot>('fixtures/sedia-open-2026-12-27.json');
const profileFile = readJson<ProfileFile>('profiles.json');
const snapshot = snapshotFile.value;

async function loadGlossary(): Promise<Record<string, readonly string[]>> {
  const mod = (await import('@/lib/scoring/tr-en-terms')) as { TR_EN_TERMS: Record<string, readonly string[]> };
  return mod.TR_EN_TERMS;
}

function toRuleCall(topic: Snapshot['topics'][number]): RuleCall {
  return {
    identifier: topic.identifier,
    title: topic.title,
    callTitle: topic.callTitle ?? null,
    keywords: topic.keywords,
    description: topic.description ?? null,
    eligibleCountries: topic.eligibility?.eligibleCountries ?? null,
    // The SEDIA adapter does not map applicant types; Call.eligibleApplicantTypes is empty for these topics.
    eligibleApplicantTypes: [],
    trl: topic.trl ?? null,
  };
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

async function main(): Promise<void> {
  const glossary = useGlossary ? await loadGlossary() : undefined;
  const calls = snapshot.topics.map(toRuleCall);
  const titleById = new Map(snapshot.topics.map((t) => [t.identifier, t.title]));

  const runs: Record<string, unknown>[] = [];
  const criterionCounts: Record<string, Record<string, number>> = {};

  for (const p of profileFile.value.profiles) {
    const labels = readJson<{ relevant: string[] }>(`labels/${p.id}.json`).value;
    const relevant = new Set(labels.relevant);
    for (const lang of ['tr', 'en'] as const) {
      const profile: RuleProfile = {
        country: p.country,
        orgType: p.orgType,
        trlRange: p.trlRange,
        keywords: p.keywords[lang],
      };
      const scores: RuleScore[] = calls.map((c) => scoreCallForProfile(profile, c, { glossary }));
      const ranked = rankRuleScores(scores);
      const top = ranked.slice(0, TOP_N);
      const relevantTop = top.filter((s) => relevant.has(s.identifier)).length;

      const numeric = scores.map((s) => s.score).filter((v): v is number => v !== null);
      const topNumeric = top.map((s) => s.score).filter((v): v is number => v !== null);
      const topMean = topNumeric.length ? topNumeric.reduce((a, b) => a + b, 0) / topNumeric.length : 0;
      const med = numeric.length ? median(numeric) : 0;
      const gap = topMean - med;
      const passed = relevantTop >= MIN_RELEVANT_TOP10 && gap >= MIN_GAP;

      const missed = ranked
        .map((s, index) => ({ s, rank: index + 1 }))
        .filter(({ s, rank }) => relevant.has(s.identifier) && rank > TOP_N)
        .slice(0, 5)
        .map(({ s, rank }) => ({
          identifier: s.identifier,
          title: titleById.get(s.identifier),
          rank,
          score: s.score,
          blockReasons: s.blockReasons,
          topicHits: s.topicHits,
        }));

      const counts: Record<string, number> = {};
      for (const s of scores) {
        for (const c of s.criteria) counts[`${c.criterion}:${c.state}`] = (counts[`${c.criterion}:${c.state}`] ?? 0) + 1;
      }
      criterionCounts[`${p.id}/${lang}`] = counts;

      runs.push({
        profile: p.id,
        label: p.label,
        lang,
        keywords: p.keywords[lang],
        relevantTotal: relevant.size,
        relevantTop10: relevantTop,
        top10MeanScore: Number(topMean.toFixed(2)),
        medianScore: Number(med.toFixed(2)),
        gap: Number(gap.toFixed(2)),
        scoredCalls: numeric.length,
        blockedInTop10: top.filter((s) => s.blocked).length,
        passed,
        top10: top.map((s, index) => ({
          rank: index + 1,
          identifier: s.identifier,
          title: titleById.get(s.identifier),
          score: s.score,
          relevant: relevant.has(s.identifier),
          knownWeight: s.knownWeight,
          confident: s.confident,
          criteria: s.criteria.map((c) => ({ criterion: c.criterion, state: c.state, points: c.points, code: c.code })),
          blockReasons: s.blockReasons,
          topicHits: s.topicHits,
        })),
        missedRelevant: missed,
      });
    }
  }

  const report = {
    version: 'call-rule-1',
    glossary: useGlossary ? 'tr-en-terms' : 'none',
    snapshot: { fetchedAt: snapshot.fetchedAt, count: snapshot.topics.length, sha256: sha256(snapshotFile.raw) },
    profilesSha256: sha256(profileFile.raw),
    criteria: { topN: TOP_N, minRelevantTop10: MIN_RELEVANT_TOP10, minGap: MIN_GAP },
    criterionCounts,
    runs,
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (outFile) writeFileSync(outFile, json, 'utf8');
  console.log(`sha256=${sha256(json)}`);
  for (const r of runs) {
    console.log(
      `${String(r.profile).padEnd(16)} ${r.lang} relevantTop10=${r.relevantTop10}/10 top10Mean=${r.top10MeanScore} median=${r.medianScore} gap=${r.gap} scored=${r.scoredCalls} passed=${r.passed}`,
    );
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
