# NG-581 — PR #645 düzeltmeleri (B1–B4) ve canlı şekil ölçümü — de-gnd (rapor 3)

**Platform:** Windows 11 ana makine + WSL2 Ubuntu-24.04 (Linux) üzerinde test edildi. macOS üzerinde test edilmedi.
**Hüküm:** KISMİ — B1–B4 ve canlı şekil senaryosu tamam; **`pnpm gate` KIRMIZI (`GATE_EXIT=1`)**, push yapılmadı.

## Ne yapıldı

- **B1** (`tests/setup-rls-role-owner.live.test.ts`): afterAll artık önce `DROP OWNED BY`, sonra `DROP ROLE` çalıştırır; hatalar `console.warn` ile yazılır ve sonunda yeniden fırlatılır (yutulmaz); `pg_roles` üzerinden rolün kalmadığı doğrulanır.
- **B2:** Rol DDL'leri (CREATE ROLE, GRANT, DROP OWNED BY, DROP ROLE) `withRoleDdlLock(ADMIN_URL, …)` içinde. Script kendi kilidini aldığı için testler script'i kilit içinde çağırmaz. CREATE DATABASE ve sahip tablosu oluşturma kilit dışında.
- **B3 (seçim: ops.sh koruması):** `deploy/vps/ops.sh` rls-role dalına `DATABASE_URL_SYSTEM` boşsa duran kontrol eklendi. Gerekçe: `scripts/setup-rls-role.ts` parolayı üretip `.env`'e yazıyor; tek kullanımlık konteynerde bu yazım kaybolur, bu yüzden yalnızca doküman düzeltmesi yetmez.
- **B4:** `docs/RELEASE_CHECKLIST.md` içindeki çift `2b.` satırı kaldırıldı; dolu DB güncelleme sırası ve `DATABASE_URL_SYSTEM` notu adım 2'nin alt maddesi olarak eklendi.
- **Canlı şekil (a):** Ölçülen yapı (`fabrika_owner`: `fabrika_app` üzerinde ADMIN t / INHERIT f / SET f; `fabrika_system` üzerinde ADMIN f / INHERIT t / SET t) ayrı bir test kümesi olarak eklendi.
- **(c):** `deploy/vps/ops.sh` rls-role komutu `worker_run owner …` ile koşuyor; `worker_run owner`, `DATABASE_URL`'i `.env.db` içindeki `OWNER_DATABASE_URL` ile değiştiriyor. Yani canlıda `setup-rls-role.ts` **`fabrika_owner` rolüyle** koşar, süper kullanıcı `fabrika` ile değil.

## Kanıt (ham çıktı)

**Kırmızı → yeşil (B1):** Eski #645 testi `fo581own_*` rolünü kümede bıraktı (LOGIN, BYPASSRLS, CREATEROLE, üyelik satırları). Yeni testle aynı kümede 0 kalıntı.

**Yeni test, #645 SQL'i ile yeşil** (izole DB `fabrika_test_ng581`, `max_connections=300`):
```
Test Files  1 passed
Tests  10 passed   (2 şekil × 5: fixture, sahip koşu1, sahip koşu2, süper koşu1, süper koşu2)
✓ tests/setup-rls-role-owner.live.test.ts (10 tests) 1496ms
```

**Kırmızı (eski `origin/dev` SQL'i geçici olarak):** İki şekil de sahibin ilk koşusunda kırıldı:
```
❌ permission denied to alter role
```

**Canlı şekil (a), #645 SQL'i, sahip ve süper kullanıcı, ikişer koşu:** Hepsi `exit=0`. Çıktı: `✅ fabrika_app already exists; grants applied to this database… Password left unchanged.` (aynısı fabrika_system için). Üyelik satırları koşulardan sonra değişmedi:
```
fabrika_app|ng581live_owner|fabrika|t|f|f
fabrika_system|ng581live_owner|fabrika|f|t|t
```
Sonuç: canlı şekil #645 SQL'ini **kırmıyor**, çünkü adım 4 `pg_has_role(owner, sys, 'SET')` = t olduğu için GRANT'i atlıyor.

**Gate (tam `pnpm gate`, izole DB, E2E_PORT=3581):**
```
✖ [4/11] pnpm test: 135598 ms, çıkış 1
Test Files  1 failed | 833 passed | 4 skipped (838)
Tests  1 failed | 11314 passed | 143 skipped (11458)
FAIL  tests/rls-verify-probe-role-per-run.live.test.ts > NG-547 … > a run leaves a probe role in use by another session alone and still passes
AssertionError: expected 1 to be +0   (run.code)
❌ KİRACI İZOLASYONU UYGULANMIYOR … AiUsageLog: DOĞRU kiracı bağlamında da 0 satır okunuyor — ölçüm geçersiz
GATE_EXIT=1
```
Lint ve typecheck gate içinde geçti (`pnpm lint` çıkış 0, `pnpm typecheck` çıkış 0).

**Aynı test dosyası tek başına (izole DB):**
```
✓ tests/rls-verify-probe-role-per-run.live.test.ts (2 tests) 1998ms
Test Files  1 passed (1)   Tests  2 passed (2)
PROBE_EXIT=0
```

## Değişen dosyalar

- `tests/setup-rls-role-owner.live.test.ts`
- `deploy/vps/ops.sh`
- `docs/RELEASE_CHECKLIST.md`
- `docs/agent-results/NG-581-de-gnd-3.md` (bu rapor)

`prisma/rls-app-role.sql` ve `prisma/rls-system-role.sql` değişmedi (#645 düzeltmesi zaten dalda; kırmızı koşu için geçici olarak `origin/dev` sürümüne alınıp HEAD'e geri yüklendi, `RESTORED_OK`).

## Riskler

- **Gate kırmızı.** Başarısız test NG-547/#646'dan gelen `rls-verify-probe-role-per-run`; tek başına geçiyor, tam gate'te `AiUsageLog` için "doğru kiracı bağlamında 0 satır" ölçümü geçersiz çıkıyor. Kök neden **doğrulanmadı**. Olası sebep: aynı DB'de paralel koşan bir testin `AiUsageLog` verisini silmesi ya da sıra bağımlılığı. Bu, #646'nın kendi kodunda; benim değişikliklerimin bu ölçümü etkilediğine dair kanıt yok.
- Test, `rls:verify` ölçüm bağlamına göre "güvenlik durumu" diye işaretliyor. Bu bir ortam/veri sorunu olabilir, ama izolasyonun gerçekten uygulanmadığı ihtimali kanıtlanmış değil; ayrım yapılmadan push edilmemeli.
- Canlı şekil testi, ölçümün tek bir tarihli ölçüme dayanıyor (19.12.2026, leed-gnd); canlı değişirse test güncellenmeli.
- macOS denenmedi.

## Açık sorular

1. NG-547 testinin tam gate'te neden `AiUsageLog` için 0 satır gördüğü: hangi paralel test bu tabloyu temizliyor? Bu, #646'nın sahibi (ya da qa) tarafından doğrulanmalı.
2. Gate'i tekrar koşturmak mı, yoksa önce #646 testini sıra-bağımsız hale getirmek mi? (Görev "retry yok" dediği için tekrar koşmadım.)

## Sonraki adım

- Karar bekleniyor: (a) NG-547 kök nedeni araştırılsın, sonra gate yeniden koşsun; ya da (b) #645 için yalnızca benim üç dosyam (B1–B4) kapsamıyla ayrı bir PR'a alınsın, NG-547 sorunu ayrı işlensin.
- Gate yeşil olmadan `task/ng-581` push edilmedi; `#645` güncellenmedi.
- `docker rm -f ng581-pg` (izole konteyner) iş bitince kaldırılacak; henüz kaldırılmadı, karar bekleniyor.

FAIL:st1 gate kırmızı — NG-547 probe-role testi tam gate'te `AiUsageLog` ölçümü 0 satır; tek başına geçiyor; kök neden doğrulanmadı, push yapılmadı.
