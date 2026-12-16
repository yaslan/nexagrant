**Hüküm:** Bitti: `tests/m18-ai.live.test.ts` kendi programme'ını oluşturup yalnız onu kullanıyor; filtresiz `programme.findFirst()` kalmadı; m18 + g0 birlikte 3 ardışık koşuda yeşil (42/42), yabancı programme'a bağlı Call sayısı 0; tam `pnpm test` yeşil (694 dosya, 9888 test). Pre-push gate (ilk denemede kırmızı; iki ortam sorunu giderildikten sonra) geçti, `task/ng-438` push edildi, draft PR #519 açık ve tüm CI kontrolleri yeşil.

**Sonuç (son durum):** PR https://github.com/yaslan/nexagrant/pull/519 — draft, base `dev`. CI: build-and-test pass, cordis-worker pass, e2e (1)/(2)/(3)/(4)/(heavy) pass, e2e-gate pass.

**Tip:** bug (test izolasyonu)

**Platform:** WSL2 Linux (Ubuntu 24.04, Node v26.5.0, pnpm 11.25.0, Docker pgvector/pg16). Test kodu platformdan bağımsız; Windows ve mac'te koşulmadı (kartın kapsamı WSL2).

# NG-438 — m18-ai.live paylaşılan DB'de yabancı programme'a Call bağlıyordu

## Ne yapıldı

- **Kök neden (kart Misyon'u):** `tests/m18-ai.live.test.ts` içindeki `makeCall` ve iki satır-içi kurulum, filtresiz `admin.programme.findFirst()` ile bir programme seçip ona Call bağlıyordu. Paylaşılan DB'de bu programme başka bir suite'e (g0-rescore-on-pic) ait olabiliyordu; g0 temizliği yabancı Call yüzünden `Call_programmeId_fkey` ile düşebiliyordu.
- **Düzeltme (yalnız `tests/**`), commit `e4ea4d5a`:**
  1. `PROGRAMME_ID = \`${RUN}-pr\`` eklendi; `beforeAll` bu programme'ı oluşturuyor.
  2. `makeCall` ve iki satır-içi seed bu `PROGRAMME_ID`'yi kullanıyor; üç `findFirst` kaldırıldı.
  3. `afterAll`: önce bu koşunun Call'ları, sonra yalnız `PROGRAMME_ID`'li programme silinir (FK sırası). Skip ya da try/catch ile susturma yok (`.catch(() => {})` yalnız temizlik adımlarında, mevcut desen).
  4. Yeni test `NG-438: every Call this run created sits on its own programme (foreign Calls = 0)`: `callIdentifier` RUN öneki taşıyan Call'ların hepsinin `programmeId === PROGRAMME_ID` olduğunu DB'den sayar.
- **Ortam:** dal `task/ng-438`, `origin/dev` (22136e42) üzerinde; worktree `/home/aslan/alan/.agentspace/worktrees/nexagrant/qa-gnd-ng438`. İzole DB: konteyner `ng438qa-pg` (`127.0.0.1:5598`), DB adı `fabrika_test_ng438` (`fabrika` değil).

## Kanıt (ham çıktı)

### 1. Filtresiz seçim taraması

```
$ grep -rn -E "(programme|call)\.findFirst\(" tests/
tests/m18-ai.live.test.ts:29: * NG-438: this run's own Programme. Calls are attached HERE, never to whatever `programme.findFirst()`
```

Tek eşleşme bir yorum satırı; kod içinde programme/call için filtresiz `findFirst` kalmadı.

### 2. Kuruluma dair not (bu koşuların kanıtı değil, işlem günlüğü)

- İlk `pnpm db:setup` denemesinde `.env` yanlışlıkla paylaşılan `fabrika` DB'sine (`localhost:5433`) işaret ediyordu; adım [2/7] `prisma db push` bu DB'ye koştu. Adım [3/7] `fabrika_app` rolü zaten var olduğu için durdu; `db:rls`, migration ve seed bu DB'ye uygulanmadı. `prisma db push` çıktısı "in sync" dedi; yani yeni bir şema değişikliği uygulanmış olması beklenmiyor, ama bu doğrulanmadı (bkz. Riskler 1).
- `.env` izole DB'ye çevrildi; `db:setup` adım [5/7] `scripts/apply-migrations.sh` çalıştırma izni olmadığı için düştü; kalan adımlar `apply-migrations.sh` + `pnpm db:rls` + `pnpm db:seed` ile elle tamamlandı (`SETUP_TAIL_OK`).

### 3. Üç ardışık yeşil koşu (m18 + g0 birlikte, son DB adıyla)

Komut: `pnpm exec vitest run tests/m18-ai.live.test.ts tests/g0-rescore-on-pic.test.ts` (perl zaman sınırlı sarmalayıcı, 900 sn).

```
run1 rc=0
[NG-438] calls_of_run=5 foreign_programme_calls=0 programme=ng136-mxav20yh-pr
 Test Files  2 passed (2)
      Tests  42 passed (42)
run2 rc=0
[NG-438] calls_of_run=5 foreign_programme_calls=0 programme=ng136-mxav2atq-pr
 Test Files  2 passed (2)
      Tests  42 passed (42)
run3 rc=0
[NG-438] calls_of_run=5 foreign_programme_calls=0 programme=ng136-mxav2lae-pr
 Test Files  2 passed (2)
      Tests  42 passed (42)
```

### 4. Kırmızı → yeşil (düzeltme öncesi)

`origin/dev` sürümü `tests/m18-ai.live.test.ts` ile aynı g0 dosyası birlikte koşuldu:

```
red rc=1
 FAIL  tests/m18-ai.live.test.ts > M18 AI actions through the real llm.ts (NG-136) > eligibility: two concurrent runs on credits for one never take the balance below zero
 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 40 passed (41)
```

Dosya sonra HEAD sürümüne geri alındı (`git diff HEAD` boş).

### 5. Tam test süiti (son DB adıyla)

```
fulltest rc=0
 Test Files  694 passed | 4 skipped (698)
      Tests  9888 passed | 76 skipped (9964)
```

### 6. Lint ve typecheck

```
lint rc=0        ($ eslint)
typecheck rc=0   ($ tsc --noEmit)
```

### 7. Pre-push gate — ilk deneme (kırmızı, push reddedildi)

`git push` (`--no-verify` yok) pre-push tam gate'i koşturdu; gate sırası beklemesinden sonra:

```
Test Files  38 failed | 656 passed | 4 skipped (698)
Tests  79 failed | 9636 passed | 249 skipped (9964)
pre-push: KAPI KIRMIZI (çıkış 1); push durduruldu.
PUSH_RC=1
```

Başarısızlık nedenleri (log'dan):

- **Bağlantı tavanı:** `error: remaining connection slots are reserved for roles with the SUPERUSER attribute` (Postgres 53300) ve `sorry, too many clients already`. Konteyner varsayılan `max_connections=100` ile açılmıştı. Düzeltme: `ALTER SYSTEM SET max_connections = 400` + konteyner yeniden başlatma (`show max_connections` → 400).
- **DB adı koruması:** `jobs-enqueue-force.live.test.ts`: `refusing to write on database "ng438_qa": it is not a test or isolated-gate database`. Düzeltme: DB `fabrika_test_ng438` olarak yeniden adlandırıldı (test kuralının beklediği `fabrika_test_ng<n>` kalıbı); `.env` buna göre güncellendi.
- Zaman aşımları ve "db down" hataları bu iki nedenin ikincil etkisi (tavan dolunca bağlantı alamayan testler).

Düzeltmelerden sonra kalan tek dosya yukarıdaki DB adı hatasıydı; tam süit yeşile döndü (bkz. 5).

## Değişen dosyalar

- `tests/m18-ai.live.test.ts` (commit `e4ea4d5a`, önceki denemeden; doğrulandı)
- `docs/agent-results/NG-438-qa-gnd.md` (bu rapor)

Çalışma ağacında commit'e girmeyen mod değişiklikleri var (Windows checkout kaynaklı). Her commit yalnız kendi dosyasıyla, `git commit -- <dosya>` ile atıldı.

## Riskler

1. **Paylaşılan `fabrika` DB'si:** İlk `db:setup` denemem `prisma db push`'u bu DB'ye (5433) koşturdu. Çıktı "in sync" olduğu için yalnız mevcut şemayı doğrulamış olması beklenir, ama bu DB'nin şema durumu okunarak doğrulanmadı (yalnız salt-okunur bir `prisma migrate diff` ile kontrol edilebilir; bağlantı bilgisi gerektirdiği için yapılmadı). **Sahibinin kontrol etmesi gerekiyor.** `fabrika_app` rolü ve RLS adımı bu DB'de çalıştırılmadı.
2. **`scripts/apply-migrations.sh` çalıştırma izni yok** (WSL worktree'de): `pnpm db:setup` adım [5/7]'de düşüyor. Kod düzeltmesi bu kartın kapsamı dışında; elle `bash scripts/apply-migrations.sh` ile çalıştırıldı.
3. **Gate kuyruğu:** Makine çapı gate kilidi yüzünden pre-push sırası uzun sürüyor (ilk denemede ~70 dk bekleme).
4. **Worktree git metadata:** Önceki denemenin `.git` dosyası UNC yolu yazıyordu; WSL git bunu okuyamadığı için yerel metadata native yola çevrildi (git-tracked değil).

## Açık sorular

- Yok. Teknik seçimler (PROGRAMME_ID adlandırma, DB adı `fabrika_test_ng438`, `max_connections=400`) geri alınabilir; istenirse değiştirilir.

### 8. Push, draft PR ve CI (son durum)

```
PUSH_RC=0   (pre-push gate geçti; --no-verify yok)
 * [new branch]        task/ng-438 -> task/ng-438
PR #519  isDraft=true  state=OPEN  base=dev  head=task/ng-438
build-and-test  pass  7m27s
cordis-worker   pass  40s
e2e (1)         pass  10m58s
e2e (2)         pass  17m20s
e2e (3)         pass  15m30s
e2e (4)         pass  15m36s
e2e (heavy)     pass  6m22s
e2e-gate        pass  3s
```

## Sonraki adım

1. Paylaşılan `fabrika` DB'sinin şema durumunu sahibi kontrol etsin (Risk 1).
2. PR #519 draft; birleştirme yapılmadı (kart "Birleştirme yok" diyor). İnceleme ve birleştirme kararı sahibine ait.
