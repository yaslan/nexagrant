import { describe, expect, it } from 'vitest';
import {
  blockingEntry,
  leftoverGlobs,
  planTsconfigInsert,
  recoveryEntries,
  removeTsconfigLines,
  sequentialE2eNames,
  tsconfigGlobs,
} from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688 kurtarma turu 3 (inceleme K-1, N-1, N-2, N-3). Her denetim kaldırıldığında bu testler kırmızı olur.
// Gerçek senaryo (SIGKILL/SIGINT ortasında kurtarma) ayrıca scripts'te koşuldu; burası karar mantığının birim kanıtı.

describe('K-1: kurtarma kalıntısı (owner.json.stale-<pid>) sonraki koşuda bulunur', () => {
  it('sahiplenme sonrası ölüm: yalnız stale- dosyası kalmış, sahip de ölü → girdi bulunur ve sahibi kurtarmaya girer', () => {
    // owner.json, kurtarma koşusu 4242 tarafından stale-4242 adına alındı; 4242 sonra öldü (SIGKILL).
    const entries = recoveryEntries(['owner.json.stale-4242', 'list', 'shard-1']);
    expect(entries).toEqual([{ file: 'owner.json.stale-4242', claimer: 4242 }]);
  });

  it('owner.json ve birden çok stale- dosyası birlikte: hepsi işlenir, pid sırasıyla, owner.json ilk', () => {
    const entries = recoveryEntries(['owner.json.stale-900', 'owner.json', 'owner.json.stale-17']);
    expect(entries).toEqual([
      { file: 'owner.json', claimer: null },
      { file: 'owner.json.stale-17', claimer: 17 },
      { file: 'owner.json.stale-900', claimer: 900 },
    ]);
  });

  it('geçici ve ilgisiz dosyalar kayıt sayılmaz', () => {
    const names = ['owner.json.123.abcd.tmp', 'owner.json.stale-x', 'owner.json.stale-', 'owner.json.bak', 'notes.txt'];
    expect(recoveryEntries(names)).toEqual([]);
  });

  it('hiç kayıt yoksa boş liste (önceki koşu yok)', () => {
    expect(recoveryEntries(['list', 'shard-1'])).toEqual([]);
  });

  it('kurtarma koşusu hâlâ yaşıyorsa (stale- sahibi) ikinci koşu durur; ölüyse kurtarmaya girer', () => {
    const entries = recoveryEntries(['owner.json.stale-4242']).map((e) => ({ ...e, ownerPid: 111 }));
    const alive = (pid: number) => pid === 4242; // kurtarmayı yürüten koşu hâlâ yaşıyor
    expect(blockingEntry(entries, alive)).toMatchObject({ file: 'owner.json.stale-4242', claimer: 4242 });
    expect(blockingEntry(entries, () => false)).toBeNull();
  });

  it('kayıt sahibi yaşıyorsa (sahiplenilmemiş owner.json) durur', () => {
    const entries = recoveryEntries(['owner.json']).map((e) => ({ ...e, ownerPid: 555 }));
    expect(blockingEntry(entries, (pid: number) => pid === 555)).toMatchObject({ file: 'owner.json', ownerPid: 555 });
    expect(blockingEntry(entries, () => false)).toBeNull();
  });
});

describe('N-2: geri alma sonrası koşunun glob\'u hâlâ duruyorsa tespit edilir', () => {
  const globs = tsconfigGlobs('.e2e-parts/shard-1/next');
  const head = ['{', '  "compilerOptions": {},', '  "include": [', '    "**/*.ts",', '  ]', '}'].join('\n');
  const { text: withGlobs, inserted } = planTsconfigInsert(head, globs);

  it('tam satır eşleşirse glob kalmaz: kırmızı yok', () => {
    const { text: next, missing } = removeTsconfigLines(withGlobs, inserted);
    expect(missing).toBe(0);
    expect(leftoverGlobs(next, inserted)).toEqual([]);
    expect(next).toBe(head); // HEAD metni bayt bayt döner
  });

  it('biçim değişmiş (girinti farklı) satır eşleşmez: glob hâlâ durur ve bildirilir', () => {
    const reformatted = withGlobs.replace(`    "${globs[0]}",`, `\t"${globs[0]}",`);
    const { text: next, missing } = removeTsconfigLines(reformatted, inserted);
    expect(missing).toBe(1);
    expect(leftoverGlobs(next, inserted)).toEqual([globs[0]]);
  });

  it('kullanıcının kendi satırları koşunun glob\'larını içermezse kalıntı sayılmaz', () => {
    const userOnly = head.replace('"**/*.ts",', '"**/*.ts",\n    "src/**/*.tsx",');
    expect(leftoverGlobs(userOnly, inserted)).toEqual([]);
  });
});

describe('N-1: sıralı yol E2E_* değerlerini geçirir; yalnız adları loglanır', () => {
  it('ad listesi döner, değerler dönmez; adres/veritabanı hedefleyenler ayrıca işaretlenir', () => {
    const env = {
      E2E_BASE_URL: 'https://canli.example.invalid',
      E2E_DATABASE_URL: 'postgresql://kullanici:gizli@10.0.0.5/canli',
      E2E_MAILPIT_URL: 'http://127.0.0.1:8025',
      PATH: '/usr/bin',
    };
    const { names, risky } = sequentialE2eNames(env);
    expect(names).toEqual(['E2E_BASE_URL', 'E2E_DATABASE_URL', 'E2E_MAILPIT_URL']);
    expect(risky).toEqual(['E2E_BASE_URL', 'E2E_DATABASE_URL']);
    const logged = JSON.stringify({ names, risky });
    expect(logged).not.toContain('example.invalid');
    expect(logged).not.toContain('gizli');
    expect(logged).not.toContain('127.0.0.1');
  });

  it('E2E_* yoksa boş; riskli ad yoksa uyarı listesi boş', () => {
    expect(sequentialE2eNames({ PATH: '/x' })).toEqual({ names: [], risky: [] });
    expect(sequentialE2eNames({ E2E_MAILPIT_URL: 'http://127.0.0.1:8025' }).risky).toEqual([]);
  });
});
