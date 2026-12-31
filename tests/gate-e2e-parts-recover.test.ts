import { describe, expect, it } from 'vitest';
import {
  blockedMessage,
  blockingEntry,
  finishVerdict,
  leftoverGlobs,
  planTsconfigInsert,
  procLocation,
  recordDeletable,
  recoveryEntries,
  recoveryTsconfigError,
  removeTsconfigLines,
  revertSummary,
  sequentialE2eNames,
  sequentialWarnings,
  tsconfigGlobs,
  tsconfigLeftFailure,
} from '../scripts/gate-e2e-parts-lib.mjs';

// NG-688 kurtarma turu 3 ve 4 (inceleme K-1, N-1, N-2, N-3, E-1, B-1). Bu dosya ana betikteki kararların SAF
// fonksiyonlarını kilitler: her koşul bu dosyadaki bir testle ölçülür. Ana betiğin bu fonksiyonlara bağlanması
// ayrıca kilitli: parçası alt süreçle (gate-e2e-parts-wiring.test.ts), parçası kaynak denetimiyle.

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
    const kindOf = (pid: number) => (pid === 4242 ? 'this-tree' : 'none'); // kurtarmayı yürüten koşu hâlâ yaşıyor
    expect(blockingEntry(entries, kindOf)).toMatchObject({ file: 'owner.json.stale-4242', claimer: 4242, pid: 4242 });
    expect(blockingEntry(entries, () => 'none')).toBeNull();
  });

  it('kayıt sahibi yaşıyorsa (sahiplenilmemiş owner.json) durur', () => {
    const entries = recoveryEntries(['owner.json']).map((e) => ({ ...e, ownerPid: 555 }));
    expect(blockingEntry(entries, (pid: number) => (pid === 555 ? 'this-tree' : 'none'))).toMatchObject({
      file: 'owner.json',
      ownerPid: 555,
      pid: 555,
    });
    expect(blockingEntry(entries, () => 'none')).toBeNull();
  });

  it('ikisi de yaşıyorsa kurtarmayı yürüten pid (claimer) gösterilir', () => {
    const entries = recoveryEntries(['owner.json.stale-4242']).map((e) => ({ ...e, ownerPid: 111 }));
    expect(blockingEntry(entries, () => 'this-tree')).toMatchObject({ pid: 4242, claimer: 4242 });
  });
});

describe('E-1: yaşayan pid bu ağacın koşusu mu (procLocation) ve mesaj ne öneriyor (blockedMessage)', () => {
  it('cwd okunamadıysa bilinmiyor; ağacın kökü ise bu ağaç; değilse başka', () => {
    expect(procLocation({ cwd: undefined, root: '/r/ng-688' })).toBe('unknown');
    expect(procLocation({ cwd: '/r/ng-688', root: '/r/ng-688' })).toBe('this-tree');
    expect(procLocation({ cwd: '/r/other', root: '/r/ng-688' })).toBe('other');
  });

  it('bu ağacın koşusuysa "kill <pid>" önerir (beklemek ya da kendi kararıyla durdurmak için)', () => {
    const msg = blockedMessage({ pid: 1015332, kind: 'this-tree', claimer: null, ownerPid: 1015332 });
    expect(msg).toContain('kill 1015332');
  });

  it('başka dizindeki pid için öldürme önermez; kayıdı elle silmeyi söyler', () => {
    const msg = blockedMessage({ pid: 777, kind: 'other', claimer: null, ownerPid: 777 });
    expect(msg).not.toMatch(/kill \d/);
    expect(msg).toContain('bu ağacın koşusu değil');
    expect(msg).toContain('owner.json');
    expect(msg).toContain('elle silip');
  });

  it('doğrulanamayan pid için de öldürme önermez', () => {
    const msg = blockedMessage({ pid: 777, kind: 'unknown', claimer: null, ownerPid: 777 });
    expect(msg).not.toMatch(/kill \d/);
    expect(msg).toContain('doğrulanamadı');
  });

  it('kurtarmayı yürüten pid ile kayıt sahibi ayrı ayrı adlandırılır', () => {
    const msg = blockedMessage({ pid: 4242, kind: 'this-tree', claimer: 4242, ownerPid: 111 });
    expect(msg).toContain('kurtarmayı yürüten pid 4242 (kayıt sahibi 111)');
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

  it('kurtarmada glob kalırsa hata metni; kalmazsa null', () => {
    expect(recoveryTsconfigError(4242, [])).toBeNull();
    expect(recoveryTsconfigError(4242, [globs[0] as string])).toContain('ölmüş koşunun (pid 4242)');
    expect(tsconfigLeftFailure([])).toBeNull();
    expect(tsconfigLeftFailure([globs[0] as string])).toContain('elle kaldırın');
  });

  it('son karar: glob kalıntısı kodu en az 1 yapar ve bildirilir; kalıntı yoksa sonuç aynen kalır', () => {
    const green = { code: 0, failed: [] as string[] };
    expect(finishVerdict(green, [])).toEqual({ code: 0, failed: [] });
    const red = finishVerdict(green, [globs[0] as string]);
    expect(red.code).toBe(1);
    expect(red.failed).toHaveLength(1);
    // Zaten kırmızı bir parçanın kodu korunur (0'a düşmez, 1'e ezilmez).
    expect(finishVerdict({ code: 3, failed: ['x'] }, [globs[0] as string])).toMatchObject({ code: 3 });
    expect(finishVerdict({ code: 3, failed: ['x'] }, [])).toEqual({ code: 3, failed: ['x'] });
  });

  it('sahip kaydı yalnız süreçler öldüyse VE glob kalmadıysa silinir', () => {
    expect(recordDeletable({ stopOk: true, tsconfigLeft: [] })).toBe(true);
    expect(recordDeletable({ stopOk: true, tsconfigLeft: [globs[0] as string] })).toBe(false);
    expect(recordDeletable({ stopOk: false, tsconfigLeft: [] })).toBe(false);
  });
});

describe('N-3b: geri alma özeti yanıltıcı değil', () => {
  it('satır silindiyse sayısını ve kullanıcı düzenlemelerinin korunduğunu yazar', () => {
    expect(revertSummary({ total: 2, missing: 0, reason: 'bitiş' })).toBe(
      'tsconfig.json: koşunun eklediği 2 include satırı kaldırıldı (bitiş); kullanıcı düzenlemeleri korundu',
    );
  });

  it('hiç satır silinmediyse "korundu" demez: satır tam biçimiyle yoktu', () => {
    const msg = revertSummary({ total: 2, missing: 2, reason: 'bitiş' });
    expect(msg).toContain('tam biçimiyle bulunamadı');
    expect(msg).toContain('dokunulmadı');
    expect(msg).not.toContain('korundu');
    expect(msg).not.toMatch(/\b0 satır/);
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

  it('sıralı yol günlüğü: ad satırı ve her riskli ad için UYARI; değer hiçbir satırda yok', () => {
    const env = { E2E_BASE_URL: 'https://canli.example.invalid', E2E_DATABASE_URL: 'postgresql://u:gizli@h/d' };
    const lines = sequentialWarnings(env);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('E2E_BASE_URL E2E_DATABASE_URL');
    expect(lines[1]).toContain('UYARI: E2E_BASE_URL');
    expect(lines[2]).toContain('UYARI: E2E_DATABASE_URL');
    const all = lines.join('\n');
    expect(all).not.toContain('example.invalid');
    expect(all).not.toContain('gizli');
    expect(sequentialWarnings({ PATH: '/x' })).toEqual([]);
  });
});
