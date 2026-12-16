# NG-398 — uzman ön kaydı DEFINER sertleştirme (K2-2, K3-1, K3-2, K3-3, K3-4, K3-B)

**Hüküm:** KOD HAZIR, GATE YEŞİL DEĞİL → `FAIL:st1 gate-kilidi-bekleme` (DONE yazılmadı).
Tam `pnpm gate` makine çapı kilidi (`~/.cache/fonbridge-gate.lock`) yüzünden koşamadı: sırayla ng-402, ng-403, ng-401 gate'leri kilidi aldı. İlk gate (pid 211903) 1 saat sırada bekledi ve GATE_RC yazmadan sonlandı (log 0 bayt). İkinci koşum başlatıldı (pid 889715, log `~/ng398-logs/gate2.log`); bu rapor yazıldığı anda sonuç yok.

**Platform beyanı:** Host Windows 11 Pro 10.0.26300; koşum WSL Ubuntu-24.04 (worktree `~/alan/wt/ng-398`, izole DB `fabrika_test_ng398` @ 127.0.0.1:5538, konteyner `ng398-pg`, E2E_PORT=3198).

## Ne yapıldı

- **K2-2 (sayaç/soğuma DB'de):** `expert_prereg_reissue(p_id, p_email, p_token, p_expires, p_ip_hash)` artık soğumayı (5 dk, `lastSubmittedAt`), gün penceresini (24 sa) ve günlük limiti (3) DB `now()` ile hesaplıyor; `FOR UPDATE` ile satır kilidi. Çağıran sayaç/pencere/saat göndermiyor. Reddetme 0 döner; `register.ts` 0'ı 429 `rate_limited` yapar. IP attempt yazımı başarılı reissue'dan sonraya alındı.
- **K3-1 (verify `now()`):** `expert_prereg_verify(p_token, p_founder_number)` — `p_now` kaldırıldı; süre ve `emailVerifiedAt` `(now() AT TIME ZONE 'utc')::timestamp(3)`. TS tarafı yalnız mesaj için 'expired' kontrolü tutuyor.
- **Rollback şekil doğrulaması:** `expert_prereg_rollback` önceki değerlerde `verifyTokenHash`/`ipHash` 64-hex veya NULL, `verifyMailCount` 0..3 zorunlu kılıyor.
- **K3-2 (ham token log/bind):** ölçüm + not (aşağıda); RELEASE_CHECKLIST §3.1 2 satır.
- **K3-3 (DEFINER sahibi):** `scripts/check-rls-live.ts` katalog sorgusu `owner_is_table_owner` ve `owner_is_app` kontrolü ekledi; yeni imzalar listede.
- **K3-4:** `docs/RELEASE_CHECKLIST.md` §3.1 adım 3 altına "migration + kod aynı pencerede" notu.
- **K3-B:** `register.ts` rollback catch yorumu NG-392/K1-1 kalan riskini doğru anlatacak şekilde düzeltildi.
- **Migration:** eski imzalar (`expert_prereg_verify(text,timestamp,integer)`, `expert_prereg_reissue(... 8 arg)`) `DROP FUNCTION IF EXISTS` ile düşürülüyor; down dosyası da yeni→eski sırasıyla düşürüyor.
- **Testler:** `src/lib/expert-prereg/server/{verify,register}.test.ts` yeni SQL semantiğine göre; canlı `tests/public-intake-append-only.live.test.ts` (b2, e2 eklendi; (c), (e), (g), P3/P4 yeni imzalara uyarlandı; kilit blokları ve NG-399 alanı DOKUNULMADI, satır 211+ düzenlendi); `tests/expert-prereg-app-role.live.test.ts` (cooldown DB saatine göre, `t1 = new Date()`).

## Kanıt (ham çıktı)

Migration, aynı izole DB'de iki kez (db:setup + iki elle koşum):
```
DBSETUP_RC=0
db-setup: done (127.0.0.1:5538/fabrika_test_ng398)
psql ... expert-prereg-token-writes.sql  RUN1_RC=0  RUN2_RC=0  ERROR satırı: 0
NOTICE: function public.expert_prereg_verify(text,pg_catalog.timestamp,pg_catalog.int4) does not exist, skipping   (eski imza, ilk koşumda)
```
Katalog sonrası (değişmez: yalnız 3 imza, hepsi SECURITY DEFINER):
```
 expert_prereg_reissue  | p_id text, p_email text, p_token text, p_expires timestamp without time zone, p_ip_hash text | t
 expert_prereg_rollback | p_id text, p_token text, p_previous jsonb                                                    | t
 expert_prereg_verify   | p_token text, p_founder_number integer                                                       | t
 expert_rows = 0   (testler rollback'li; veri değişmedi)
```
Loglama ölçümü (K3-2, izole DB):
```
log_parameter_max_length = -1
log_statement = none
log_min_error_statement = error
log_min_duration_statement = -1
```

Kapılar (gate dışı, tek tek):
```
pnpm typecheck            TYPECHECK_RC=0   (önce 4 TS2365/TS2339 hatası vardı: register.test.ts Row tipi; düzeltildi)
pnpm lint                 LINT_RC=0
pnpm exec vitest run src/lib/expert-prereg   Test Files 8 passed (8); Tests 86 passed (86)
pnpm rls:check            RLSCHECK_RC=0  (39 tablo ENABLE+FORCE; 10 politikasız tablo DISABLE)
pnpm rls:verify --require-db   RLSVERIFY_RC=0  (70 kiracı tablosu, fabrika_app ile ölçüldü)
pnpm rls:bypass-check     BYPASS_RC=0  ("no new tenant bypass", 74 sanctioned, 0 owed)
vitest live (2 dosya)     LIVE_RC=0  Test Files 2 passed (2)  (ilk koşumda 5 test düştü; kök neden: IP hash 'ng392-ip' 64-hex değil → migration 0 döndürür; app-role'da t1 TS saatinin +6 dk'sı expires'ı 24 sa penceresinin dışına itiyordu. İkisi de test fixture'ı düzeltilerek giderildi, migration gevşetilmedi.)
```

## Değişen dosyalar

- `prisma/migrations/expert-prereg-token-writes.sql`
- `prisma/migrations/expert-prereg-token-writes.down.sql`
- `src/lib/expert-prereg/server/token-writes.ts`
- `src/lib/expert-prereg/server/verify.ts`
- `src/lib/expert-prereg/server/register.ts`
- `src/lib/expert-prereg/server/verify.test.ts`
- `src/lib/expert-prereg/server/register.test.ts`
- `scripts/check-rls-live.ts`
- `tests/public-intake-append-only.live.test.ts`
- `tests/expert-prereg-app-role.live.test.ts`
- `docs/RELEASE_CHECKLIST.md`
- `docs/agent-results/NG-398-be-gnd.md` (bu rapor)

`prisma/rls.sql` ve `tests/rls-coverage.test.ts` DEĞİŞTİRİLMEDİ (DO bloğu karşılaştırması).

## Riskler

- **Gate kanıtı yok.** Tam `pnpm gate` (e2e dahil) koşmadı; PR CI henüz yok. Merge öncesi zorunlu.
- **K1-1 kalan risk (kabul edilmiş):** kendi token'ıyla re-issue → verify/delete zinciri hâlâ açık; P3/P4 bunu bilinen değer olarak ölçüyor (sec-gnd kararı, 2026-11-28).
- **Ham token loglanabilir:** ölçüm `log_min_error_statement=error` + `log_parameter_max_length=-1` → hatalı çağrı parametreleriyle loga düşer. Canlı DB'de ölçülmeli; bkz. RELEASE_CHECKLIST §3.1 notu.
- **Migration + kod aynı pencerede:** yeni imzalar eski koda karşı kırılır (K3-4).

## Açık sorular

1. Kilit sırası: gate'lerin uzun beklemesi için bu worktree'nin sırasını öne almak mı, yoksa gate'i daha sonra koşmak mı?
2. NG-399 (`origin/task/ng-399`, PR #474) yalnız dosyanın üst kısmındaki import'ları ve beforeAll/afterAll kilit bloklarını siliyor; benim hunk'larım 211+ satırında. Çakışma beklemiyorum ama dev'de henüz yok, birleşince doğrulanacak.

## Sonraki adım

1. Gate'i bekle (`~/ng398-logs/gate2.log`, `GATE_RC`). Yeşilse: `git commit -- <yollar>` (git add -A yok), `git fetch origin && git merge origin/dev`, `setsid nohup` ile push (`PUSH_RC`), `git ls-remote origin refs/heads/task/ng-398` doğrulaması, taslak PR dev'e (merge yok).
2. Yeşil değilse: bu rapor `FAIL:st1 gate-kilidi-bekleme` ile kalır; kodu commit'le, push'u gate yeşil olana kadar yapma.
3. `docker rm -f ng398-pg` yalnız iş bitince.
