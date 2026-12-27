/**
 * NG-628 Faz A: public SEDIA open/forthcoming calls, saved as a snapshot for the
 * offline measurement (scripts/m0-measure/measure.ts). No tenant, profile or user
 * text is sent: the query is the adapter default (`***`, all topics).
 *
 * Usage: pnpm exec tsx scripts/m0-measure/fetch-sedia.ts <out.json> [maxPages=3]
 * maxPages 11 walks the whole open + forthcoming pool (1065 on 27.12.2026, pageSize 100).
 */
import { writeFileSync } from 'node:fs';
import { SediaAdapter, SEDIA_STABLE_SORT } from '@/lib/adapters/sedia';

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error('usage: fetch-sedia.ts <out.json> [maxPages]');
  const maxPages = Number(process.argv[3] ?? 3);
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error('maxPages must be a positive integer');

  const adapter = new SediaAdapter();
  const fetchedAt = new Date().toISOString();
  const result = await adapter.searchSedia({ pageSize: 100, maxPages, startPage: 1 });
  const snapshot = {
    fetchedAt,
    source: 'https://api.tech.ec.europa.eu/search-api/prod/rest/search (SEDIA public, adapter defaults)',
    sort: SEDIA_STABLE_SORT,
    totalResults: result.totalResults,
    count: result.topics.length,
    errors: result.errors,
    schemaDrift: result.schemaDrift,
    topics: result.topics,
  };
  writeFileSync(out, JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(
    JSON.stringify({
      out,
      count: snapshot.count,
      totalResults: snapshot.totalResults,
      errors: snapshot.errors,
      schemaDrift: snapshot.schemaDrift.length,
      fetchedAt,
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
