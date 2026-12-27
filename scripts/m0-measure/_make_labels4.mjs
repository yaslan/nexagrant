// Untracked helper (not committed): converts the hand-made index lists below into label files.
// The indices were chosen by reading the pool dump (title + description head), blind to scores and glossary.
// Index = position in the active pool (same order as _pool_dump.mjs).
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

// Index lists by hand (see the labelling pass in the report).
const LISTS = {
  'P4-tarim-kooperatif': [125, 126, 280, 281, 296, 300, 301, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 319, 320, 321, 394, 403, 404, 406, 439, 452],
  'P5-kultur-dernek': [12, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 150, 151, 152, 153, 154, 155, 156, 157, 167],
  'P6-lojistik-kobi': [128, 171, 241, 242, 243, 244, 246, 248, 249, 250, 260, 261, 262, 394, 395, 400, 401, 459],
};

const RULES = {
  'P4-tarim-kooperatif': 'relevant = tarımsal üretim ve çiftlik uygulamaları, gıda güvenliği / kalitesi / işleme, tarımda su kullanımı, hasat sonrası ve gıda kaybı, kırsal tarım değer zinciri. Yalnız genel biyoekonomi/biyoteknoloji (tarım bağı yok) = ilgisiz.',
  'P5-kultur-dernek': 'relevant = kültür mirası, müze ve dijital müze, sanat ve sanat eğitimi, yaratıcı endüstriler, festival, kültürel çeşitlilik ve katılım. Konusu kültür olmayan genel dijital/AI çağrısı = ilgisiz.',
  'P6-lojistik-kobi': 'relevant = yük ve yolcu taşımacılığı, lojistik ve tedarik zinciri, toplu taşıma, sürdürülebilir ulaşım ve mobilite, depo ve liman otomasyonu, karayolu taşıtlarının elektrifikasyonu ve şarjı. Ulaşımla ilgisi olmayan enerji/üretim = ilgisiz.',
};

mkdirSync(new URL('./labels-r4/', import.meta.url), { recursive: true });
for (const [id, idxs] of Object.entries(LISTS)) {
  const relevant = [...new Set(idxs)].sort((a, b) => a - b).map((i) => {
    const t = pool[i];
    if (!t) throw new Error(`bad index ${i} for ${id}`);
    return t.identifier;
  });
  const out = {
    profile: id,
    labelledBy: 'coe-gnd, title + description head read by hand, blind to scores, glossary and v2 code (4. tur)',
    pool: '474 active unique calls (fixtures/sedia-open-full-2026-12-27.json, deadlines not all passed at 2026-12-27T17:56Z)',
    rule: RULES[id],
    relevant,
  };
  writeFileSync(new URL(`./labels-r4/${id}.json`, import.meta.url), JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(id, 'relevant=', relevant.length);
}
console.log('pool=', pool.length);
