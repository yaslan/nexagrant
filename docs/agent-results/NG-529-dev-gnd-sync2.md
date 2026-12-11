---
görev: NG-529 (TASK-MXHAGHJP529HM) — NG-529#sync2
kod: NG-529
ajan: dev-gnd
motor: Claude Haiku 5.5 (claude-haiku-5-5)
tip: bug (kırmızı test, dal kaynaklı)
okur: lider
hüküm: KISMİ — kod düzeltmesi commit'lendi ve yerelde doğrulandı; push gate kilidi nedeniyle bekliyor; CI run id henüz yok. Merge yok, canlı yok.
platform: Windows 11 Pro + WSL Ubuntu-24.04 (repo WSL'de, Postgres pgvector/pg16 Docker konteyneri). Koşulamayan platform yok; macOS/Linux-yerel koşulmadı.
sürüm: feat/ng-529-identity-write-guard @ 37a3a71e (origin/dev 408ebddd üzerine)
tarih: 2026-12-11
---

# NG-529#sync2 — kırmızı test: "drops the probe role after a partial measurement and after a failed one"

## Ne yapıldı
1. Aynı testi origin/dev'de (`408ebddd`, ayrı detached worktree `FONBRIDGE-ng529-dev`) koştum: 4/4 yeşil. Dal (`1b6cd847`) ise 1 kırmızı.
2. Ayırt ettim: sorun **dal kaynaklı**. Dev'de yeşillik, ölçüm rolünün ilgisiz izin hatalarından geliyordu.
3. Kök nedeni kanıtladım (aşağıda) ve assertion'ı **gevşetmeden** test kurulumunu düzelttim.
4. Hedefli set, typecheck, lint, mutasyon suite yeşil.
5. Commit: `37a3a71e test(rls): seed a tenant-bound AuditEvent before the leak probe (NG-529)`.
6. Push: pre-push gate'i kuyruğa girdi, makine çapı gate kilidi bekleniyor (aşağıda).

## Kök neden (kanıtlı)

Dal kırmızısı (`/home/aslan/ng529b-partial.log`):

```
⚠  KISMİ ÖLÇÜM, yeşil değil: 77 kiracıya özel tabloda politika yerinde; rls_verify_probe rolüyle okuma ÖLÇÜLMEDİ (kiracıya ait satır yok), yazma AiUsageLog üzerinde kiracı sınırında reddedildi.
: expected 'Kiracıya özel model: 77 · RLS açık ta…' to contain 'KİRACI İZOLASYONU UYGULANMIYOR'
```

- Test DB'sinde `AuditEvent` tablosunda **hiç satır yoktu** (seed `DEMO=false` → AuditEvent=0, Tenant=0; demo seed bile AuditEvent üretmiyordu). `populatedTables` kiracı bağlı satırı olan tabloyu topladığı için `AuditEvent` ölçüme girmedi; okuma sondası koşmadı; `failures` boş kaldı → verdict "KISMİ ÖLÇÜM".
- Dev'de aynı test yeşildi. Ama dev'de ölçüm rolü `enter_system_scope`'a EXECUTE iznine sahip değil; yazma sondaları `permission denied for table ExpertFounderCounter / ExpertPreRegistration / …` ile düşüyor → `failures>0` → "UYGULANMIYOR". Yani dev'in yeşilliği **ilgisiz izin hatalarından**, sızıntı ölçümünden değil. Dal (ADR-0013 sealer ayrımı) bu izin hatalarını kaldırdı; test tesadüfen kırmızıya döndü.
- Hipotez izole DB'de doğrulandı (`/home/aslan/hyp-leak.log`, `/home/aslan/hyp-no-leak.log`):
  - AuditEvent'e bir kiracı satırı ekli, sızıntı politikası YOK → ✓ "okuma (pozitif): AuditEvent kendi kiracısı bağlamında 1 satır döndü", ✓ "okuma (negatif): app.tenant_id yokken 15 dolu tablonun hepsi 0 satır döndü".
  - Aynı + `ng528_leak` (SELECT USING(true)) → `❌ KİRACI İZOLASYONU UYGULANMIYOR` · `AuditEvent: kiracı bağlamı YOKKEN 1 satır okunuyor (tabloda 1 satır var)`.

## Düzeltme (`37a3a71e`, yalnız `tests/rls-verify-partial-measurement.live.test.ts`, +12 satır)
- Sızıntı politikasından önce `SEED_DEMO=true` seed + `INSERT INTO "AuditEvent" … SELECT … FROM "Tenant" LIMIT 1` (kiracı bağlı satır).
- Başarısız dal için ek sıkılaştırma: `expect(failed.out, …).toContain('AuditEvent: kiracı bağlamı YOKKEN')` — hatanın doğru tabloya bağlandığını sabitler.
- Verdict string'ine ve mevcut assertion'lara dokunulmadı; gevşetme yok.

## Test sonuçları (ham özet)

| Koşu | Sonuç | Kanıt dosyası |
|---|---|---|
| dev (408ebddd) partial | `Tests 4 passed (4)` | `/home/aslan/ng529-dev-partial3.log` |
| dal (1b6cd847) partial, düzeltme öncesi | `Tests 1 failed | 3 passed (4)` | `/home/aslan/ng529b-partial.log` |
| dal (37a3a71e) partial | `Tests 4 passed (4)` | `/home/aslan/ng529b-partial-fixed.log` |
| dal hedefli 8 dosya (rls-verdict, rls-verify-app-role, rls-verify-partial-measurement, identity-create-user, identity-write-guard, system-alert, system-role-injection, system-scope) | `Test Files 8 passed (8)`, `Tests 75 passed (75)`, TARGET_RC=0 | `/home/aslan/ng529b-targeted.log` |
| mutasyon: rls-verify-system-scope-policy-set (`RLS_MUTATION_DB=ng529_mutation`, `DATABASE_URL*` = ng529_mutation) | `Test Files 1 passed (1)`, `Tests 8 passed (8)`, MUT_RC=0 | `/home/aslan/ng529b-mutation.log` |
| typecheck (`tsc --noEmit`) | rc=0 | `/home/aslan/ng529b-typecheck.log` |
| lint | `0 errors, 10 warnings`, rc=0 | `/home/aslan/ng529b-lint.log` |
| `pnpm test` (tam, izole DB) | `Test Files 787 passed | 4 skipped (791)`, `Tests 10946 passed | 76 skipped (11022)`, TEST_RC=0 | `/home/aslan/ng529-unit-diag.log` |

**Dürüstlük notu (ilk mutasyon koşusu):** İlk mutasyon koşusu bozuk shell değişkenleriyle (`$(…)` dış kabukta genişledi) yapıldı; testler `.env` DB'sine bağlandı ve 3 test kırmızı döndü. Bu koşu geçersizdir. Aynı dosya doğru ortamda (`run-mutation.sh`, `run-ng183-envdb.sh`) yeniden koşuldu; sonuçlar yukarıdaki tabloda. 3 kırmızı yeniden üretilemedi.

## Push durumu (açık)
- İlk push denemesi (`b7ronph4m`): pre-push gate `pnpm test` adımında kırmızı döndü; özet satırı üretilmeden süreç bitti (`[ELIFECYCLE] Command failed.`). Aynı betik `pnpm test`'i izole DB'de yeniden koştuğunda **TEST_RC=0** (tablo yukarıda). Tekrarlanamadı; nedeni belirlenemedi.
- İkinci deneme (`b2cqt69ty`): gate'e girmeden makine çapı kilidi bekledi. Kilit `FONBRIDGE-ng546` (task/ng-546, pid 1313200) gate'inde; önümde ng534 ve ng544 push'ları da var. Süre `timeout` ile kesildi (`PUSH_EXIT=124`). Kilide dokunulmadı.
- Uzak dal hâlâ `dad03080…` (`git ls-remote`). Yani **push yapılmadı, CI #595 yeni head'de yok**.

## Açık sorular / riskler
- Gate `pnpm test`'te `rls-verify-partial-measurement` dosyası gate içinde `4 skipped` göründü (`/home/aslan/ng529-push-clean.log`), standalone koşuda ise 4/4 geçti. Gate'in ortam değişkenlerinin (`DATABASE_URL_RLS_TEST`) bu testi neden atladığı doğrulanmadı. Bu, kırmızı testin gate'te gerçekten koştuğunun kanıtlanamadığı anlamına gelir.
- Sonuç yolu: brif `D:\agentdesk/docs/agent-results/NG-529-dev-gnd-sync-2.md` diyor, görev metni ise `docs/agent-results/NG-529-dev-gnd-sync2.md`. Bu dosya ikincisine yazıldı; lider yolu onaylamalı.
- Dev worktree (`FONBRIDGE-ng529-dev`) ve scratch DB'ler (`ng529_mutation`, `ng528dbg`, konteyner `ng529dev-pg`) hâlâ duruyor; temizlik push sonrası yapılacak.

## Sonraki adım
1. Gate kilidi boşalınca `E2E_PORT=3529 git push origin feat/ng-529-identity-write-guard` (pre-push gate kendisi koşar; `--no-verify` yok).
2. Push çıkış kodu + CI run id (`gh run list`) kaydedilip bu dosyaya eklenecek.
3. Dev worktree: `git worktree remove /home/aslan/alan/FONBRIDGE-ng529-dev` (prune yok); `docker rm -f ng529dev-pg`.
