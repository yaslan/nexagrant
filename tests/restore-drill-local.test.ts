// NG-579: deploy/vps/restore-drill-local.sh — R2 yargı bölgesi seçimi (eu / bölgesiz) ve geçersiz değer.
// Gerçek R2 ya da Docker kullanılmaz: aws, docker, age, shasum sahte betiklerle değiştirilir.
// Betik etkileşimlidir; girdiler stdin'den (satır satır) verilir. Hiçbir sır gerçek değildir.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/vps/restore-drill-local.sh');
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const KEY_ID = 'fedcba9876543210fedcba9876543210';
const KEY_SECRET = 'FAKE-secret-0123456789abcdefghijkl';

let dir: string;
let binDir: string;
let home: string;
let awsLog: string;
let ageKeyFile: string;

function fakeBin(name: string, body: string) {
  const p = join(binDir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

// Girdi sırası: R2 Account ID, kova adı (boş = varsayılan), yargı bölgesi, Access Key ID, Secret, age anahtar yolu.
function run(region: string) {
  const input = [ACCOUNT, '', region, KEY_ID, KEY_SECRET, ageKeyFile, ''].join('\n');
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    input,
    env: {
      NODE_ENV: 'test',
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: home,
      FAKE_AWS_LOG: awsLog,
    },
  });
}

const awsCalls = () => (existsSync(awsLog) ? readFileSync(awsLog, 'utf8') : '');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ng579-drill-'));
  binDir = join(dir, 'bin');
  home = join(dir, 'home');
  awsLog = join(dir, 'aws.log');
  ageKeyFile = join(dir, 'age-key.txt');
  mkdirSync(binDir);
  mkdirSync(home);
  writeFileSync(ageKeyFile, 'AGE-SECRET-KEY-FAKE\n');
  // Sahte aws: her çağrıyı kaydeder; kova listesi boş döner (indirme ve çözme hiç başlamaz).
  fakeBin('aws', `echo "$@" >> "$FAKE_AWS_LOG"\nexit 0`);
  fakeBin('docker', 'exit 0');
  fakeBin('age', 'exit 0');
  fakeBin('shasum', 'exit 0');
  fakeBin('openssl', 'echo 0123456789abcdef0123456789abcdef');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('R2 yargı bölgesi (restore-drill-local.sh)', () => {
  it('eu seçilince AB uç nokta kurulur (<hesap>.eu.r2.cloudflarestorage.com)', () => {
    const r = run('eu');
    const out = r.stdout + r.stderr;
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toContain(`--endpoint-url https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);
    }
    // Hesap kimliği log'a basılmaz.
    expect(out).not.toContain(ACCOUNT);
    expect(r.status).not.toBe(0); // sahte aws kova listesi vermez: betik kendi FAIL'iyle durur
    expect(out).toContain('yargı bölgesi=AB');
  });

  it('boş (bölgesiz) seçilince bölgesiz uç nokta kurulur; AB ekine gidilmez', () => {
    const r = run('');
    const out = r.stdout + r.stderr;
    const calls = awsCalls().trim().split('\n');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toContain(`--endpoint-url https://${ACCOUNT}.r2.cloudflarestorage.com`);
      expect(c).not.toContain('.eu.');
    }
    expect(out).not.toContain(ACCOUNT);
    expect(out).toContain('yargı bölgesi=bölgesiz');
  });

  it('geçersiz değer (us) hemen durur; R2 ile hiç temas edilmez', () => {
    const r = run('us');
    const out = r.stdout + r.stderr;
    expect(r.status).not.toBe(0);
    expect(out).toContain('R2_JURISDICTION geçersiz');
    expect(awsCalls()).toBe('');
  });
});

// Tam akış: aws, age, docker sahte; shasum GERÇEK (bütünlük denetimi gerçekten çalışsın).
// Sahte docker, betiğin sorduğu sorulara FAKE_COUNTS ve sabit bir döküm envanteriyle (TOC) yanıt verir.
describe('yedek içeriği (restore-drill-local.sh)', () => {
  const KEY = 'db/fonbridge-20261217T000000Z.dump.age';
  const BODY = 'SIFRELI-DOKUM';
  const CORE = ['ModuleCatalog', 'Plan', 'Programme', 'Tenant', 'User', 'Membership'];
  const counts = (over: Record<string, number | null> = {}) =>
    Object.entries({ ...Object.fromEntries(CORE.map((t) => [t, 3])), AuditEvent: 0, ...over })
      .filter(([, n]) => n !== null)
      .map(([t, n]) => `public.${t} ${n}`);
  const dockerLog = () => readFileSync(join(dir, 'docker.log'), 'utf8');

  function drill(rows: string[], opt: { sha?: string; restoreFail?: boolean } = {}) {
    const sha = opt.sha ?? createHash('sha256').update(BODY).digest('hex');
    writeFileSync(join(dir, 'counts'), rows.join('\n') + '\n');
    writeFileSync(join(dir, 'toc'), rows.map((r, i) => `${i}; 1259 ${i} TABLE ${r.split(' ')[0]!.replace('.', ' ')} fabrika_owner`).join('\n') + '\n');
    rmSync(join(binDir, 'shasum'));
    fakeBin('sleep', 'exit 0');
    fakeBin('age', `while [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done\ncat "$1" > "$out"`);
    fakeBin(
      'aws',
      `if [ "$1" = s3api ]; then echo '${KEY}'; exit 0; fi\n` +
        `case "$3" in *.sha256) echo '${sha}  ${KEY.slice(3)}' > "$4" ;; *) printf '%s' '${BODY}' > "$4" ;; esac`,
    );
    fakeBin(
      'docker',
      `echo "$*" >> '${dir}/docker.log'\n` +
        `case "$*" in\n` +
        `  *"pg_restore --list"*) cat '${dir}/toc' ;;\n` +
        `  *pg_restore*) exit ${opt.restoreFail ? 1 : 0} ;;\n` +
        `  *string_agg*) echo SAYIM ;;\n` +
        `  *SAYIM*) cat '${dir}/counts' ;;\n` +
        `  *relrowsecurity*) echo '0 7' ;;\n` +
        `  *pg_policies*) echo 0 ;;\n` +
        `esac\nexit 0`,
    );
    const r = run('eu');
    return { status: r.status, out: r.stdout + r.stderr };
  }

  it('dolu yedek geçer (çekirdek dışı bir tablo boş olabilir)', () => {
    const r = drill(counts());
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('PROVA: ok');
  });

  it('0 satırlı yedek geçmez', () => {
    const r = drill(counts(Object.fromEntries(CORE.map((t) => [t, 0]))));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('yedek boş');
    expect(r.out).not.toContain('PROVA: ok');
  });

  it('yalnız çekirdek dışı satır varsa (toplam > 0) yine geçmez ve boş tabloların hepsini söyler', () => {
    const r = drill(counts({ ...Object.fromEntries(CORE.map((t) => [t, 0])), AuditEvent: 1 }));
    expect(r.status).not.toBe(0);
    for (const t of CORE) expect(r.out).toContain(`${t}(0 satır)`);
  });

  it.each(CORE)('çekirdek tablo %s boşsa geçmez; mesaj yalnız onu adlandırır', (t) => {
    const r = drill(counts({ [t]: 0 }));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(`çekirdek tablo boş ya da eksik: ${t}(0 satır);`);
    expect(r.out).not.toContain('PROVA: ok');
  });

  it('çekirdek tablo dökümde hiç yoksa geçmez', () => {
    const r = drill(counts({ Tenant: null }));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('Tenant(tablo yok)');
  });

  it('sha256 uyuşmazsa çözmeden durur; konteyner kalkmaz', () => {
    const r = drill(counts(), { sha: '0'.repeat(64) });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('sha256 uyuşmuyor');
    expect(r.out).not.toContain('çözüldü:');
    expect(dockerLog()).not.toMatch(/^run /m);
  });

  it('pg_restore ilk hatada durur (--exit-on-error) ve hatası provayı düşürür', () => {
    const r = drill(counts(), { restoreFail: true });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('pg_restore başarısız');
    expect(dockerLog()).toMatch(/pg_restore .*--exit-on-error/);
  });
});
