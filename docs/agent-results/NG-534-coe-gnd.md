# NG-534 — llm-call-cut uyarısı saatlik dedupe + kesilen çağrıda hold testi (coe-gnd)

> **Güncel içerik: [NG-534-coe-gnd-2.md](NG-534-coe-gnd-2.md).** Bu dosya ilk sürümdür; PR #602 inceleme düzeltmeleri (Ö-1..Ö-5) orada. (NG-551 Ö-5 notu; aşağıdaki metin değiştirilmedi.)

**Hüküm:** KOD TAMAM, GATE YEŞİL (11/11 adım çıkış 0). Push ve dev'e taslak PR henüz yapılmadı: push öncesi kanca tam gate'i yeniden koşturur ve ortak gate kilidi kuyruğunda (sıra #4, tahmini ≈06:41) bekliyor. PR numarası, SHA (push sonrası) ve CI sonucu bu dosyanın sonraki sürümünde (`-2.md`) eklenecek.

**Platform beyanı:** Sunucu tarafı iş. Doğrulama Windows 11 Pro ana makinede, WSL Ubuntu-24.04 içinde yapıldı (Linux, Node 26, pnpm 11.25.0, Postgres pgvector pg16 Docker konteyneri). Windows-yerel koşu yapılmadı.

## Ne yapıldı

1. **Ö-2 — saatlik dedupeKey.** `src/lib/llm.ts`: `cutAlertDedupeKey({module, purpose}, at)` → `llm-call-cut:<module>:<purpose>:<UTC saat>` (`toISOString().slice(0,13)`). `alertCutCall` bu anahtarı `recordAlert`'e geçiriyor. `tenantId` anahtarda yok. Gerekçe `docs/BILLING.md` "Kesilen çağrı" bölümünde tek madde olarak yazıldı: SystemAlert kiracı kapsamı dışında, llm-refund ile aynı gerekçe.
2. **Ö-1 — hold serbest kalma testi.** `src/lib/llm.ng-quota.test.ts`: "a call cut by its deadline gives the hold back and leaves a cut trace (NG-534)". Harness `h.holds` ile `holds.size === 0` ve `holdsTaken === 1` doğrulanıyor; `recordAlert` mock'u `llm-call-cut` kaynağını kontrol ediyor.
3. **Ö-3 — yorum düzeltmesi.** `llm.ts` içindeki countAiThisMonth yorumu: "counts every generation row, whatever its credits; only embedding rows are excluded, src/lib/billing/nexagrant/usage.ts:124". Kart `llm.ts:822-826` diyordu; yorum o satırlarda değildi, ilgili yorum ~830 civarında düzeltildi.
4. **Dedupe testleri.** `src/lib/llm.total-limit.test.ts`: anahtar biçimi ve saat eşleşmesi, `tenant_` öneki yok. `tests/llm-call-cut-dedupe.live.test.ts` (yeni): gerçek Postgres'te aynı saatte iki kesilen çağrı → tek satır (`deduped:true`), sonraki saatte ikinci satır.

## Kanıt (ham çıktı)

**Mutant M1** — cut yolunda `releaseHoldQuietly` kaldırıldı:
```
FAIL  src/lib/llm.ng-quota.test.ts > ... a call cut by its deadline gives the hold back ...
AssertionError: expected 1 to be 0
FAIL  ... a provider error gives the hold back (existing)
```
Kırıldı; dosya geri yüklendi, diff temiz.

**Mutant M2** — `dedupeKey` satırı kaldırıldı:
```
Tests  1 failed | 12 passed (13)
FAIL  ... the llm-call-cut alert carries dedupeKey llm-call-cut:<module>:<purpose>:<UTC hour>
```
Yalnız dedupe testi kırıldı; geri yüklendi, diff temiz.

**Lint / typecheck / odaklı testler:**
```
pnpm lint        → çıkış 0
pnpm typecheck   → çıkış 0
vitest (llm-call-cut-dedupe.live, llm.ng-quota, llm.total-limit, llm.refund)
Test Files  4 passed (4)   Tests  31 passed (31)   [canlı test skip değil]
```

**Tam gate** (`E2E_PORT=3101 timeout 14400 pnpm gate`, izole DB `fabrika_test_ng534`, log `/tmp/ng534-gate2.log` WSL). Kilit kuyruğu yaklaşık 2 saat sürdü; gate kilidi atlanmadı.
```
 1.      1533 ms  çıkış 0  pnpm db:generate
 2.     25816 ms  çıkış 0  pnpm lint
 3.      3958 ms  çıkış 0  pnpm typecheck
 4.     71143 ms  çıkış 0  pnpm test
 5.      1714 ms  çıkış 0  pnpm i18n:check
 6.       444 ms  çıkış 0  pnpm rls:check
 7.       713 ms  çıkış 0  pnpm rls:bypass-check
 8.      1142 ms  çıkış 0  pnpm rls:verify --require-db
 9.       424 ms  çıkış 0  pnpm db:rls-role
10.   2267838 ms  çıkış 0  pnpm test:e2e
11.      5605 ms  çıkış 0  pnpm alerts:check
 Test Files  780 passed | 4 skipped (784)
      Tests  10902 passed | 76 skipped (10978)
```
Not: log'da görülen `FAILED` / `REACHED_BEHIND_THE_GATE` metinleri, testlerin kasıtlı stderr çıktısı ve test adları; başarısızlık değil. Ayrıca `GATE_EXIT` satırı yazılmadı (sarmalayıcıda eklenmemişti); sonuç yukarıdaki adım tablosundan okunuyor.

**Dedupe commit'i:** `cfb8d70f` (yerel, henüz push edilmedi), 5 dosya: `docs/BILLING.md`, `src/lib/llm.ts`, `src/lib/llm.ng-quota.test.ts`, `src/lib/llm.total-limit.test.ts`, `tests/llm-call-cut-dedupe.live.test.ts`.

## Değişen dosyalar

- `src/lib/llm.ts` (+18/-1): `cutAlertDedupeKey`, dedupeKey bağlantısı, Ö-3 yorumu
- `src/lib/llm.ng-quota.test.ts` (+19): cut → hold serbest kalma testi, recordAlert mock
- `src/lib/llm.total-limit.test.ts` (+17): saatlik anahtar testi
- `tests/llm-call-cut-dedupe.live.test.ts` (yeni): canlı DB dedupe testi
- `docs/BILLING.md` (+1): "Kesilen çağrı" gerekçesi
- `docs/agent-results/NG-534-coe-gnd.md` (bu dosya)

Dokunulmadı: `usage.ts`, `ai-reservation-reconcile.ts`, K-591717 (AiUsageLog cut satırı yazılmaz).

Yerel-only değişiklikler (commit'e girmez): `.env`, `DATABASE_URL_RLS_TEST`, `chmod +x scripts/*.sh githooks/*`, worktree `.git` işaretçisi (Linux gitdir yoluna çevrildi, orijinali `/tmp/ng534-dotgit.bak`), `.claude/.gemini/.qwen` skill symlink'lerinin `T` değişiklikleri.

## Riskler

- Push kancası tam gate'i yeniden koşturur; kilit kuyruğu saatlerce sürebilir.
- Dedupe, aynı saatte aynı modül+amaç için tek uyarı bırakır. Saat içindeki tekrar sayısı `repeatCount` ile izlenir; ayrıntı kaybı var.
- Yorum düzeltmesi davranış değişikliği değil, yalnız belge.

## Açık sorular

1. **Sonuç dosyası yolu.** Görev metni `D:\agentdesk/docs/agent-results/NG-534-coe-gnd.md` yazıyor; kart ve proje kuralı proje içindeki `docs/agent-results/` yolunu gösteriyor. Proje içine yazdım; `D:\agentdesk`'e dokunmadım. Doğru yol bu mu?
2. **Kuyruk.** Push gate'i ≈06:41 civarı başlayabilir. Beklemek mi, yoksa taslak commit olarak bırakmak mı?

## Sonraki adım

1. `git push -u origin task/ng-534` (kanca tam gate'i koşturur; `--no-verify` yok).
2. `dev`'e taslak PR; CI yeşil bekleniyor; PR numarası, SHA ve CI sonucu bu dosyaya `-2.md` olarak eklenecek.
3. Kart TASK-MXI2GEWKAKZ53: `review` ve merge_state `isolated`.
4. Yerel `.git` işaretçisini orijinale döndür; `docker rm -f ng534-pg`.
