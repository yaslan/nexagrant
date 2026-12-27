// Prints markdown tables (top 10 per profile x language, plus first 5 missed relevant calls) from a round-5 results JSON.
// Usage: node scripts/m0-measure/tables-r5.mjs <results.json>
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const report = JSON.parse(readFileSync(file, 'utf8'));
const clip = (s, n) => (s ?? '').replace(/\|/g, '/').slice(0, n);
const fmtHits = (r) => {
  const t = r.titleHits.length ? `başlık: ${r.titleHits.join(', ')}` : '';
  const b = r.bodyHits.length ? `açıklama: ${r.bodyHits.join(', ')}` : '';
  return [t, b].filter(Boolean).join('; ') || '—';
};
const fmtDeadline = (r) => (r.deadlines && r.deadlines[0] ? r.deadlines[0].slice(0, 10) : '—');

for (const run of report.runs) {
  console.log(`\n### ${run.profile} · ${run.lang.toUpperCase()} · anahtar: ${run.keywords.join(', ')}`);
  console.log(`ilk 10 ilgili: ${run.relevantTop10}/10 · ortalama(ilk10)=${run.top10MeanScore} · medyan=${run.medianScore} · fark=${run.gap} · geçti=${run.passed}\n`);
  console.log('| # | Çağrı (kod) | Başlık | Puan | İlgili | Eşleşen kelime ve yer | Son tarih | Bilinmeyen ölçüt |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const r of run.top10) {
    const unknown = r.unknownCriteria.length ? r.unknownCriteria.join(', ') : '—';
    console.log(`| ${r.rank} | ${r.identifier} | ${clip(r.title, 70)} | ${r.score} | ${r.relevant ? 'evet' : 'hayır'} | ${fmtHits(r)} | ${fmtDeadline(r)} | ${unknown} |`);
  }
  if (run.missedRelevant.length) {
    console.log(`\nKaçırılan ilk 5 ilgili çağrı (ilk 10 dışı):`);
    for (const m of run.missedRelevant) {
      console.log(`- sıra ${m.rank} · ${m.identifier} · ${clip(m.title, 80)} · puan ${m.score} · ${fmtHits(m)}`);
    }
  }
}
