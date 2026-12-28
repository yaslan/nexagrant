import { describe, expect, it } from 'vitest';
import type { RuleProfile } from '@/lib/scoring/call-rule-score';
import { type RuleCallV2, scoreCallForProfileV2 } from '@/lib/scoring/call-rule-score-v2';
import { GENERIC_KEYWORDS } from '@/lib/scoring/call-rule-score-v2';
import { TR_EN_TERMS } from '@/lib/scoring/tr-en-terms';

const NOW = '2026-12-27T17:56:00.000Z';

const call = (over: Partial<RuleCallV2> & Pick<RuleCallV2, 'identifier' | 'title'>): RuleCallV2 => ({
  keywords: [],
  description: null,
  callTitle: null,
  eligibleCountries: null,
  eligibleApplicantTypes: [],
  trl: null,
  ...over,
});

const profileWith = (keywords: string[]): RuleProfile => ({
  country: null,
  orgType: null,
  trlRange: null,
  keywords,
});

describe('GENERIC_KEYWORDS: tek başına genel kelime eşleşmez', () => {
  it('genel kelimeler kriter kabul edilmez (dijital, yönetim, sürdürülebilir)', () => {
    const generic = ['dijital', 'yönetim', 'sürdürülebilir', 'inovasyon'];
    for (const keyword of generic) {
      const score = scoreCallForProfileV2(
        profileWith([keyword]),
        call({ identifier: 'C-1', title: `Çağrı ${keyword} başlığı` }),
        NOW,
      );
      expect(score.titleHits).toEqual([]);
      expect(score.bodyHits).toEqual([]);
    }
  });

  it('genel kelime listesi dışındaki kelime normal eşleşir', () => {
    const score = scoreCallForProfileV2(
      profileWith(['biyomedikal']),
      call({ identifier: 'C-2', title: 'Biyomedikal cihazlar' }),
      NOW,
    );
    expect(score.titleHits).toEqual(['biyomedikal']);
  });

  it('GENERIC_KEYWORDS dijital ve yönetim içerir', () => {
    expect(GENERIC_KEYWORDS.has('dijital')).toBe(true);
    expect(GENERIC_KEYWORDS.has('yonetim')).toBe(true);
  });
});

describe('çok kelimeli ifade bölünmez', () => {
  it('"organik tarım" profil anahtarı yalnız "tarım" geçen çağrıyla eşleşmez', () => {
    const score = scoreCallForProfileV2(
      profileWith(['organik tarım']),
      call({ identifier: 'C-3', title: 'Tarım politikası ve kırsal kalkınma' }),
      NOW,
      { glossary: TR_EN_TERMS },
    );
    expect(score.titleHits).toEqual([]);
    expect(score.bodyHits).toEqual([]);
  });

  it('"organik tarım" ifadesi başlıkta geçince eşleşir', () => {
    const score = scoreCallForProfileV2(
      profileWith(['organik tarım']),
      call({ identifier: 'C-4', title: 'Organic farming innovations' }),
      NOW,
      { glossary: TR_EN_TERMS },
    );
    // Hits are reported in folded form (ı→i, diacritics removed).
    expect(score.titleHits).toEqual(['organik tarim']);
  });
});

describe('sözlük (TR → EN)', () => {
  it('Türkçe anahtar İngilizce çağrı başlığıyla eşleşir (sözlük açık)', () => {
    const score = scoreCallForProfileV2(
      profileWith(['turizm']),
      call({ identifier: 'C-5', title: 'Sustainable tourism pathways' }),
      NOW,
      { glossary: TR_EN_TERMS },
    );
    expect(score.titleHits).toEqual(['turizm']);
  });

  it('sözlük yokken aynı çağrı eşleşmez', () => {
    const score = scoreCallForProfileV2(
      profileWith(['turizm']),
      call({ identifier: 'C-6', title: 'Sustainable tourism pathways' }),
      NOW,
    );
    expect(score.titleHits).toEqual([]);
  });

  it('her sözlük girdisi en az bir İngilizce terim taşır ve boş değildir', () => {
    for (const [key, terms] of Object.entries(TR_EN_TERMS)) {
      expect(key.trim().length, `anahtar: ${key}`).toBeGreaterThan(0);
      expect(terms.length, `terim yok: ${key}`).toBeGreaterThan(0);
      for (const term of terms) expect(term.trim().length, `boş terim: ${key}`).toBeGreaterThan(0);
    }
  });

  it('kısa kök/kısaltma girdileri sözlükte yok (yanlış eşleşme riski)', () => {
    const risky = ['su', 'sea', 'art', 'sel'];
    for (const word of risky) expect(Object.keys(TR_EN_TERMS)).not.toContain(word);
  });
});
