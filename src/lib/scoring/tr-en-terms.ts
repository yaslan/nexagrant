/**
 * NG-628 — a free, hand-kept Turkish → English term glossary for the rule score's topic
 * criterion. SEDIA text is in English; a tenant's keywords are often Turkish, so without
 * this a Turkish profile matches nothing (measured 27.12.2026: 0 hits on every call).
 *
 * Written from general grant vocabulary, not tuned on the measurement's labels. Keys are
 * the Turkish phrase as a tenant would type it (matching folds case and diacritics).
 * Values are English phrases as they appear in EU call texts. Short acronyms ("AI") are
 * left out: the matcher works on word starts, so "ai" would hit "aid", "air" and "aim".
 *
 * Add a pair here when a measured profile shows a Turkish term that matches nothing.
 * Changing an entry changes scores: re-run scripts/m0-measure/measure.ts.
 */
export const TR_EN_TERMS: Readonly<Record<string, readonly string[]>> = {
  // Digital and AI
  'yapay zeka': ['artificial intelligence', 'machine learning'],
  'makine öğrenmesi': ['machine learning'],
  'veri bilimi': ['data science'],
  'dijital dönüşüm': ['digital transformation'],
  'siber güvenlik': ['cybersecurity', 'cyber security'],
  'büyük veri': ['big data'],
  // Health and life sciences
  'sağlık': ['health'],
  'dijital sağlık': ['digital health'],
  'biyomedikal': ['biomedical'],
  'ilaç': ['medicine', 'pharmaceutical'],
  'kanser': ['cancer'],
  // Energy
  'enerji': ['energy'],
  'yenilenebilir enerji': ['renewable energy'],
  'güneş enerjisi': ['solar'],
  'rüzgâr enerjisi': ['wind energy'],
  'rüzgar enerjisi': ['wind energy'],
  'enerji verimliliği': ['energy efficiency'],
  'akıllı şebeke': ['smart grid'],
  'hidrojen': ['hydrogen'],
  // Climate and environment
  'iklim': ['climate'],
  'iklim değişikliği': ['climate change'],
  'çevre': ['environment'],
  'döngüsel ekonomi': ['circular economy'],
  'biyoçeşitlilik': ['biodiversity'],
  // Cities, municipalities, regions
  'kentsel': ['urban'],
  'şehir': ['city', 'cities'],
  'şehirler': ['cities', 'city'],
  'sürdürülebilir şehirler': ['sustainable cities'],
  'belediye': ['municipality', 'municipal', 'municipalities'],
  'yeşil altyapı': ['green infrastructure'],
  'bölgesel kalkınma': ['regional development'],
  // Education, culture, youth
  'eğitim': ['education'],
  'yükseköğretim': ['higher education'],
  'mesleki eğitim': ['vocational education'],
  'kültür': ['culture', 'cultural'],
  'gençlik': ['youth'],
  'girişimcilik': ['entrepreneurship'],
  // Industry, SMEs, agriculture
  'kobi': ['sme', 'small and medium'],
  'küçük ve orta ölçekli işletme': ['small and medium'],
  'tarım': ['agriculture', 'agricultural'],
  'ulaştırma': ['transport'],
  // Society
  'göç': ['migration'],
  'insan hakları': ['human rights'],
  'demokrasi': ['democracy'],
  'eşitlik': ['equality'],
  'kadın': ['women', 'gender'],
};
