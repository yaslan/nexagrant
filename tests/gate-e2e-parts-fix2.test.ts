import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CORES_PER_SERVER,
  MAX_CONCURRENT_SERVERS,
  capShards,
  createExclusive,
  droppedE2eNames,
  liveGroups,
  parseOwnerRecord,
  planTsconfigInsert,
  removeTsconfigLines,
  suiteEnv,
  tsconfigGlobs,
  writeFileAtomic,
} from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688 düzeltme turu 2 (inceleme B-A, B-B, Ö-1, Ö-2, Ö-3). Her denetim kaldırıldığında bu testler kırmızı olur.

const ROOT = path.join(import.meta.dirname, '..');
const HEAD_TSCONFIG = fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8');

describe('B-A: tsconfig.json yalnız koşunun eklediği satırlarla geri alınır', () => {
  const globs = [...tsconfigGlobs('.e2e-parts/shard-1/next'), ...tsconfigGlobs('.e2e-parts/heavy/next')];

  it('distDir için Next\'in beklediği iki types glob\'u üretilir', () => {
    expect(tsconfigGlobs('.e2e-parts/shard-1/next')).toEqual([
      '.e2e-parts/shard-1/next/types/**/*.ts',
      '.e2e-parts/shard-1/next/dev/types/**/*.ts',
    ]);
  });

  it('eksik girdiler include dizisine eklenir; ikinci ekleme hiçbir şey eklemez (idempotent)', () => {
    const first = planTsconfigInsert(HEAD_TSCONFIG, globs);
    expect(first.inserted).toHaveLength(globs.length);
    expect(first.text).toContain(`"${globs[0]}"`);
    const second = planTsconfigInsert(first.text, globs);
    expect(second.inserted).toEqual([]);
    expect(second.text).toBe(first.text);
  });

  it('ekle sonra geri al: HEAD metni bayt bayt aynen döner (yalnız betiğin değişikliği senaryosu)', () => {
    const { text, inserted } = planTsconfigInsert(HEAD_TSCONFIG, globs);
    const back = removeTsconfigLines(text, inserted);
    expect(back.missing).toBe(0);
    expect(back.text).toBe(HEAD_TSCONFIG);
  });

  it('koşu sırasında kullanıcı düzenlemesi (ekleme sonrası) geri alımda korunur', () => {
    const { text, inserted } = planTsconfigInsert(HEAD_TSCONFIG, globs);
    const edited = text.replace('"strict": true,', '"strict": true,\n    // USER-EDIT-MARKER');
    const back = removeTsconfigLines(edited, inserted);
    expect(back.missing).toBe(0);
    expect(back.text).toContain('// USER-EDIT-MARKER');
    expect(back.text).toBe(HEAD_TSCONFIG.replace('"strict": true,', '"strict": true,\n    // USER-EDIT-MARKER'));
  });

  it('ölü kayıt + kullanıcı düzenlemesi: yalnız kayıtlı satırlar silinir, işaret kalır', () => {
    const { text, inserted } = planTsconfigInsert(HEAD_TSCONFIG, globs);
    const withMarker = `${text}\n// USER-EDIT-MARKER\n`;
    const back = removeTsconfigLines(withMarker, inserted);
    expect(back.text).toContain('// USER-EDIT-MARKER');
    for (const line of inserted) expect(back.text).not.toContain(line);
  });

  it('elle silinmiş bir satır sayılır ve uyarı için döner; başka satıra dokunulmaz', () => {
    const { inserted } = planTsconfigInsert(HEAD_TSCONFIG, globs);
    const back = removeTsconfigLines(HEAD_TSCONFIG, inserted);
    expect(back.missing).toBe(inserted.length);
    expect(back.text).toBe(HEAD_TSCONFIG);
  });

  it('CRLF satır sonu korunur', () => {
    const crlf = HEAD_TSCONFIG.replace(/\n/g, '\r\n');
    const { text, inserted } = planTsconfigInsert(crlf, globs);
    expect(text.includes('\r\n')).toBe(true);
    expect(removeTsconfigLines(text, inserted).text).toBe(crlf);
  });

  it('include dizisi yoksa hiçbir şey yazılmaz: hata (betik anlamadığı dosyaya dokunmaz)', () => {
    expect(() => planTsconfigInsert('{"compilerOptions": {}}', globs)).toThrow(/include/);
  });
});

describe('B-B: sıralı yol çağıranın E2E_* adres değerlerini düşürmez; parçalı yol düşenlerin adını bilir', () => {
  const caller = {
    E2E_MAILPIT_URL: 'http://localhost:9025',
    E2E_SMTP_HOST: 'mail.local',
    E2E_SMTP_PORT: '9026',
    E2E_BASE_URL: 'http://localhost:3100',
    E2E_WEB_SERVER: 'start',
    PATH: '/usr/bin',
  };

  it('sıralı yolda hiçbir E2E_* değeri süzülmez (önceki hata: sanitizeEnv düşürüyordu)', () => {
    const env = suiteEnv(caller, { sequential: true });
    expect(env.E2E_MAILPIT_URL).toBe('http://localhost:9025');
    expect(env.E2E_SMTP_HOST).toBe('mail.local');
    expect(env.E2E_SMTP_PORT).toBe('9026');
    expect(env.E2E_BASE_URL).toBe('http://localhost:3100');
  });

  it('parçalı yolda adres değişkenleri süzülür (parça kendi adresini alır)', () => {
    const env = suiteEnv(caller, { sequential: false });
    expect(env).not.toHaveProperty('E2E_MAILPIT_URL');
    expect(env).not.toHaveProperty('E2E_SMTP_PORT');
    expect(env).not.toHaveProperty('E2E_BASE_URL');
    expect(env.E2E_WEB_SERVER).toBe('start');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('parçalı yolda düşen değişkenlerin ADLARI döner; değerleri dönmez', () => {
    const names = droppedE2eNames(caller);
    expect(names).toEqual(['E2E_BASE_URL', 'E2E_MAILPIT_URL', 'E2E_SMTP_HOST', 'E2E_SMTP_PORT']);
    expect(JSON.stringify(names)).not.toContain('localhost');
    expect(JSON.stringify(names)).not.toContain('mail.local');
  });
});

describe('Ö-1: sahip kaydı atomik, özel oluşturulur; bozuk kayıt "kayıt yok" sayılmaz', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-owner-'));
  const file = path.join(dir, 'owner.json');

  it('bozuk, boş ya da pid\'siz kayıt hata fırlatır (kayıt yok değil)', () => {
    expect(() => parseOwnerRecord('', 'owner.json')).toThrow(/okunamıyor/);
    expect(() => parseOwnerRecord('{', 'owner.json')).toThrow(/okunamıyor/);
    expect(() => parseOwnerRecord('{"pid":0}', 'owner.json')).toThrow(/okunamıyor/);
  });

  it('geçerli kayıt çözülür', () => {
    expect(parseOwnerRecord('{"pid":123,"tsconfigInserted":[]}', 'owner.json').pid).toBe(123);
  });

  it('özel oluşturma: ikinci deneme EEXIST verir, ilk kayıt bozulmaz, geçici dosya kalmaz', () => {
    createExclusive(file, '{"pid":1}');
    let code = '';
    try {
      createExclusive(file, '{"pid":2}');
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code ?? '';
    }
    expect(code).toBe('EEXIST');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).pid).toBe(1);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('atomik yazım: üzerine yazar, okuyan yarım içerik görmez; geçici dosya kalmaz', () => {
    writeFileAtomic(file, '{"pid":7}');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).pid).toBe(7);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('Ö-2: süreç grubu kimliği yalnız üyesi yaşayan grupta kalır', () => {
  it('lideri çıkmış ama torunu yaşayan grup kalır; üyesi kalmayan düşer', () => {
    const groups = new Set([10, 20, 30]);
    const table = [
      { pid: 11, ppid: 10, pgid: 10, zombie: false }, // 10: torun yaşıyor
      { pid: 21, ppid: 20, pgid: 20, zombie: true }, // 20: yalnız zombi
      // 30: hiç satır yok
    ];
    expect([...liveGroups(groups, table)]).toEqual([10]);
  });
});

describe('Ö-3: eşzamanlı sunucu sayısı açık bir üst sınırla sınırlı; ağır spec dahil', () => {
  const big = { memAvailMiB: 51181, cpus: 24, load1: 2, dockerOk: true, requested: 4, extra: 1 };

  it('sabit üst sınır 4 (koşulmuş en yüksek düzen: 3 parça + ağır spec)', () => {
    expect(MAX_CONCURRENT_SERVERS).toBe(4);
    expect(CORES_PER_SERVER).toBe(4);
  });

  it('büyük makinede: 4 istenen, sabit 4 sınırlı → 3 parça + ağır spec = 4 eşzamanlı sunucu', () => {
    const cap = capShards(big);
    expect(cap.sequential).toBe(false);
    expect(cap.shards).toBe(3);
    expect(cap.reason).toMatch(/4 yerine 3 shard/);
  });

  it('çekirdek sınırı en küçükse (8 çekirdek → 2 sunucu) ağır spec ile 1 parça: sıralı', () => {
    const cap = capShards({ ...big, cpus: 8 });
    expect(cap.sequential).toBe(true);
    expect(cap.reason).toMatch(/çekirdek/);
  });

  it('16 çekirdekte (4 sunucu) sabit sınır da 4: eşitlikte sabit sınır metinde; 3 parça + ağır spec', () => {
    const cap = capShards({ ...big, cpus: 16 });
    expect(cap.sequential).toBe(false);
    expect(cap.shards).toBe(3);
    expect(cap.reason).toMatch(/eşzamanlı sunucu sınırı/);
  });

  it('bellek sınırı en küçükse sıralı (20 GB boş: 1 sunucu)', () => {
    const cap = capShards({ ...big, memAvailMiB: 20000 });
    expect(cap.sequential).toBe(true);
    expect(cap.reason).toMatch(/bellek/);
  });

  it('isteğin üstünde shard açılmaz', () => {
    expect(capShards({ ...big, requested: 2 }).shards).toBe(2);
  });
});
