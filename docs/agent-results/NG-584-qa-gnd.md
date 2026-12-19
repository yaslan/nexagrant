# NG-584 — rls:verify pozitif okuma yarışı: kırmızı → yeşil, mutasyon kanıtı (qa-gnd)

hüküm: Bitti. Yarış deterministik olarak yeniden üretildi (kırmızı), düzeltildi (yeşil), gerçek izolasyon kayıpları mutasyonla yakalandı, pre-push tam `pnpm gate` 11/11 yeşil. PR #652 (`task/ng-584` → `dev`) açık; merge yapılmadı, inceleme crw-gnd.
tip: hata

Kart: TASK-MXSM52LBZ7J8T (NG-584) · Dal: `task/ng-584` (origin/dev a401d0f5, NG-583 #648 üstünde) · Base: `dev` · PR: https://github.com/yaslan/nexagrant/pull/652
Commitler: `aa501879` (kırmızı test + seam), `8f2be1b9` (düzeltme; `scripts/check-rls-live.ts`), `4396b7f4` (test düzeltmesi: iki tabloya seed).
Platform: Windows 11 Pro ana makine; koşular WSL Ubuntu-24.04 (Linux) içinde, Docker `ng584-pg` (pgvector/pg16, `127.0.0.1:5584`), izole DB `fabrika_test_ng584`, `max_connections=300`. macOS koşulmadı (erişim yok). Windows-native koşulmadı.

## Sorun
`scripts/check-rls-live.ts` `probeIsolation` §2: kiracı seçimi (sahip bağlantısı, `busiestTenant`) ile pozitif okuma (uygulama rolü) ayrı anlarda yapılıyordu. Arada bir commit o kiracının satırlarını silerse, betik "DOĞRU kiracı bağlamında da 0 satır" diyerek izolasyon kırık alarmı veriyordu (yanlış alarm).

## Düzeltme
- Seçim ve okuma tek paylaşımlı snapshot'ta: `beginSharedSnapshot(truth, m)` (NG-569 kalıbı; sahip `repeatable read` + `pg_export_snapshot`, uygulama rolü `set transaction snapshot`).
- Snapshot içinde kiracı seçilir, `app.tenant_id` set edilir, sayılır; sayım sahibin seçimle aynı snapshot'ta yaptığı sayımla karşılaştırılır.
- Seçimde kiracı satırı yoksa açık check: `okuma (pozitif): <t> ölçüm anında kiracı satırı içermiyor (ortak snapshot) — atlandı` (fail değil).
- Test seam'i: `RLS_VERIFY_TEST_PAUSE_FILE` env set ise seçim ile okuma arasında `.ready` yazar, `.go` bekler. Env yoksa no-op; gerçek gate'te set edilmez.

## Kanıt (ham çıktı)

### 1. Kırmızı (eski kod, `aa501879`)
Test: `tests/rls-verify-positive-read-race.live.test.ts`. Kurulum: örneklenen tablolara (`AiUsageLog`, `AuditEvent`) RACE_A (en yoğun kiracı + 2 satır) ve RACE_B (1 satır); seam'de pause; test RACE_A satırlarını siler, sonra `.go`.
Beklenen: çıktıda `DOĞRU kiracı bağlamında da 0 satır` YOK; `okuma (pozitif): <tablo> kendi kiracısı bağlamında N satır` VAR. Eski kodda yarış düşürdü (kırmızı; log: `/home/aslan/ng584-red.log`).
Yeniden test (düzeltilmiş test + eski betik): `AiUsageLog: DOĞRU kiracı bağlamında da 0 satır okunuyor — ölçüm geçersiz`, EXIT 1 (`/home/aslan/ng584-red-retest.log`).

### 2. Yeşil (düzeltme, `8f2be1b9` + `4396b7f4`)
Aynı test, aynı seam: geçti. Log: `/home/aslan/ng584-green.log`; düzeltilmiş test 4 dosyada 10/10 (`/home/aslan/ng584-fix-4files.log`, EXIT 0).

### 3. Mutasyon kanıtları (izole DB, her biri geri alındı)
| # | Değişiklik | Çıkış | Kırmızı satır | Geri alma |
|---|---|---|---|---|
| A | AuditEvent `ENABLE ROW LEVEL SECURITY` kapalı (`DISABLE`) | 1 | `❌ KİRACI İZOLASYONU EKSİK` (katalog) | ENABLE, çıkış 0 |
| B | AuditEvent `tenant_isolation` `USING (true)` (dolu tablo: `demo-tenant` için 2 satır `ng584-mutb-1/2`) | 1 | `❌ KİRACI İZOLASYONU UYGULANMIYOR — AuditEvent: kiracı bağlamı YOKKEN 2 satır okunuyor` | orijinal ifade geri yüklendi, `rls:verify` çıkış 0 |
| C | `REVOKE SELECT ON "AuditEvent" FROM fabrika_app` | 1 | `❌ permission denied for table AuditEvent` | `GRANT`, çıkış 0 |

Ara bulgu (geçersiz mutasyon, düzeltildi): ilk B denemesinde AuditEvent boştu (önceki testin afterAll'ı satırları silmişti); `populatedTables` boş tabloyu ölçmediği için betik EXIT=0 verdi. Dolu tablo ile yeniden koşuldu, yakalandı.

Son doğrulama (tüm mutasyonlardan sonra): `pnpm rls:verify --require-db` çıkış 0 (`/home/aslan/ng584-final-verify.log`).

### 4. Regresyon ve gate
- `rls-verify-*` canlı testleri (7 dosya): 7 dosya geçti, 17 test geçti, 4 atlandı (önceden `skipIf`). Log: `/home/aslan/ng584-regress.log`.
- `eslint` (2 dosya) çıkış 0; `tsc --noEmit` çıkış 0.
- Pre-push tam `pnpm gate`, üç koşu:
  1. Commit `8f2be1b9`, KIRMIZI adım 4/11 `pnpm test`. Log: `/home/aslan/ng584-push.log`. Kök nedenler:
     - Dosya-düzeyi 3 hata (`admin-cordis-k2-replace-failed`, `jobs-enqueue-force`, `systemalert-dedupe-index`): "refusing to write on database \"ng584\"". Koruyucu `TEST_DB_NAME = /^fabrika_test(_ng[0-9]+[a-z]?)?$/` ile DB adı `fabrika_test_ng<sayı>` biçimini zorunlu tutuyor. Düzeltme: DB `fabrika_test_ng584` olarak yeniden kuruldu (`pnpm db:setup` çıkış 0), `.env` yönlendirildi. Test kodu değişmedi.
     - `rls-verify-positive-read-race`: precondition "AuditEvent örneklenmeli" başarısız (örneklenen `AiUsageLog`). Kök neden: `probe` örnek tabloyu model sırasında İLK dolu tablodan seçiyor; seed'li DB'de `AiUsageLog` önce geliyor. Düzeltme commit'i `4396b7f4`: iki örnek tabloya da satır.
  2. Commit `4396b7f4`, KIRMIZI adım 4/11 `pnpm test` (çıkış 1). Log: `/home/aslan/ng584-push2.log` (ilk kopyası). Tek hata: `rls-verify-probe-role-per-run` (NG-547): `rls_verify_probe already exists on this cluster; refusing to touch a role this file did not create`. Kök neden: önceki kesilmiş koşulardan (uygulama yeniden başlatması) kalan üç küme-genel rol (`rls_verify_probe`, `rls_verify_probe_142040_4de8fa53`, `rls_verify_probe_142046_6fc6d167`). Aktif oturumu yoktu. Yalnız bu worktree'nin izole konteynerinde düşürüldü (`DROP ROLE` ×3, kalan `rls_verify%` sayısı 0). Dosya tek başına 2/2 geçti (`/home/aslan/ng584-probe-role.log`). Test gevşetilmedi.
  3. Commit `4396b7f4`, YEŞİL: tüm 11 adım çıkış 0 (`/home/aslan/ng584-push2.log`, son koşu). Adım 4 `pnpm test`: 834 dosya / 11373 test geçti; adım 10 `pnpm test:e2e` (44 dk) çıkış 0; adım 11 `pnpm alerts:check` çıkış 0. Remote: `* [new branch] task/ng-584 -> task/ng-584`.

### Gate uyarısı (bilgi)
Test kalıntısı uyarısı (`kiracı 23 (taban 14), kullanıcı 44 (taban 22); eşik kiracı 16, kullanıcı 26`) ilk koşudan kalan veriden geliyordu; DB sıfırlanıp yeniden kurulduktan sonra da gate yeşil geçti.

## Değişen dosyalar
- `scripts/check-rls-live.ts` (seam; snapshot + busiestTenant)
- `tests/rls-verify-positive-read-race.live.test.ts` (yeni)
- Bu rapor: `docs/agent-results/NG-584-qa-gnd.md`

Worktree'de commit'e DAHİL EDİLMEDİ: `.claude/skills/*`, `.gemini/skills/*`, `.qwen/skills/*` mod değişiklikleri (checkout kaynaklı, önceden var); `.env` (gitignored).

## Riskler
1. `RLS_VERIFY_TEST_PAUSE_FILE` seam'i üretim script'inde duruyor (env-gated). Gate'te set edilmez.
2. `busiestTenant` seçimi `populatedTables` ile aynı mantığı tekrarlıyor (refactor bırakıldı).
3. §2c (sahte kapsam) ve sealer pozitif kontrolü (snapshot'sız) aynı tür TOCTOU riski taşıyor. Kapsam dışı.
4. Boş tablodaki izolasyon kaybı görünmez (`populatedTables` boş tabloyu ölçmez).
5. Küme-genel probe rolleri, kesilmiş koşulardan kalırsa sonraki gate'i kırar (NG-547 testinin koruyucusu bunu yakalar; temizlik elle yapıldı). Kalıcı çözüm ayrı iş olarak düşünülebilir.

## Açık sorular
- Seam'in üretim script'inde kalması kabul mü? (lider kararı)
- §2c ve sealer pozitif kontrolü için snapshot'a taşıma ayrı iş olarak açılsın mı?

## Definition of Done (kart)
- [x] Kırmızı→yeşil ham çıktı (bölüm 1–2)
- [x] Mutasyon kanıtı: gerçek izolasyon kaybında `rls:verify` kırmızı (bölüm 3)
- [x] Gate yeşil: 11/11, son koşu (`/home/aslan/ng584-push2.log`)
- [x] PR base dev açık (#652), birleştirme yok
- [x] Platform beyanı (Windows ana makine + WSL Linux; macOS koşulmadı)

DONE:st2 — gerekçe: gate yeşil, PR #652 açık, merge yok. (Son satır yalnız iş bitince yazılır.)
