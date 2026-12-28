// NG-628 5. tur label writer. Indices were chosen by reading the whole active pool (title + description head),
// blind to scores, the glossary and the v2 code. Index = position in the active pool (same order as _pool_dump.mjs).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const snap = JSON.parse(readFileSync(new URL('./fixtures/sedia-open-full-2026-12-27.json', import.meta.url), 'utf8'));
const now = snap.fetchedAt;
const seen = new Set();
const pool = [];
for (const t of snap.topics) {
  if (seen.has(t.identifier)) continue;
  seen.add(t.identifier);
  const ats = (t.deadlines ?? []).map((d) => d.at);
  if (ats.length && ats.every((at) => at < now)) continue;
  pool.push(t);
}

const LISTS = {
  'P7-turizm-isletme': [155, 396],
  'P8-afet-yonetimi': [173, 174, 175, 473],
  'P9-engelli-haklari': [7, 113, 164, 343],
};

const RULES = {
  'P7-turizm-isletme': 'relevant = turizm ürün/destinasyon/konaklama; sürdürülebilir, kültürel veya kıyı/su turizmi. Turizmle yalnız dolaylı ilgisi olan çağrı = ilgisiz.',
  'P8-afet-yonetimi': 'relevant = afet ve kriz yönetimi, afet hazırlığı ve müdahalesi, acil durum yanıtı, afet direnci, erken uyarı. İklim uyum/direnci, bilimsel aşırı olay araştırması, siber hazırlık, sporda acil durum = ilgisiz.',
  'P9-engelli-haklari': 'relevant = engelli kişilerin hakları, engellilik, zihinsel/gelişimsel engel, bağımsız yaşam, engelli kişilere yönelik sağlık/istihdam. Genel erişilebilir ulaşım ya da genel çeşitlilik (engel odağı yoksa) = ilgisiz.',
};

mkdirSync(new URL('./labels-r5/', import.meta.url), { recursive: true });
for (const [id, idxs] of Object.entries(LISTS)) {
  const relevant = [...new Set(idxs)].sort((a, b) => a - b).map((i) => {
    const t = pool[i];
    if (!t) throw new Error(`bad index ${i} for ${id}`);
    return t.identifier;
  });
  const out = {
    profile: id,
    labelledBy: 'coe-gnd, whole pool read by title + description head (5. tur), blind to scores and v2 code',
    pool: '474 active unique calls (fixtures/sedia-open-full-2026-12-27.json)',
    rule: RULES[id],
    relevant,
  };
  writeFileSync(new URL(`./labels-r5/${id}.json`, import.meta.url), JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(id, 'relevant=', relevant.length, relevant.join(','));
}
console.log('pool=', pool.length);
