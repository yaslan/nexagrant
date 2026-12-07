# NG-457 — Aday Bul: "veri yok" ayrımı + Yönetici CORDIS sayfası (qa-gnd kapanış)

**Hüküm:** Kısmen bitti: origin/dev merge'ü çakışmasız tamamlandı, lint + typecheck + tam birim test takımı yeşil (711 dosya, 0 başarısız). Push kapısı (`pnpm gate`, pre-push) ve PR henüz tamamlanmadı; bu rapor push ile birlikte gönderiliyor.

**Platform:** Linux (WSL Ubuntu 24.04, `~/alan/FONBRIDGE-ng457`). Windows host üzerinden git/WSL köprüsüyle koşuldu. mac ve Windows yerel olarak koşulmadı (koşulamadı: web kapsamı, platforma bağlı kod yolu yok).

## Durum

- Dal: `task/ng-457`, önceki kapanış commit'i `9230fc62` (de-gnd, "tell no CORDIS data from no match…").
- `origin/dev` 24 commit geride, dal 1 commit önde idi; `git merge --no-edit origin/dev` ile merge edildi (rebase yok). Merge commit: `3602ecf8`. Çakışma yoktu.
- Kod HEAD (merge sonrası): `3602ecf8`. Bu rapor bu HEAD'in üstünde ayrı bir commit olarak eklenir.

## Kanıt (ham çıktı)

1. `pnpm install --frozen-lockfile` → `Already up to date` (Done in 263ms).
2. İlk `pnpm typecheck` (merge sonrası, Prisma client eski): `Property 'opportunityNote' does not exist on type 'PrismaClient'` hataları (tests/e2e/pipeline-note-persist.spec.ts, tests/opportunity-note.live.test.ts).
   - Kök neden: merge ile `prisma/schema` değişti, client yeniden üretilmemişti.
   - Düzeltme: `pnpm db:generate` → `GEN_EXIT=0`. Kod değişikliği yok.
3. Yeniden `pnpm typecheck` → `TC_EXIT=0` (`tsc --noEmit` temiz). `pnpm lint` → `LINT_EXIT=0`.
4. İlk `pnpm test`: `tests/opportunity-note.live.test.ts` 6 test başarısız (`expected false to be true`; `admin!.opportunityNote.count()` hatası).
   - Kök neden: izole DB `fabrika_test_ng457` (`.env` → `DATABASE_URL`, `127.0.0.1:5577`) NG-455 migration'ını (`prisma/migrations/add-opportunity-note.sql`) henüz almamıştı. Tabloda `OpportunityNote` yoktu; `information_schema` sorgusunda yalnızca `ConceptNote` vardı.
   - Düzeltme: CLAUDE.md'nin önerdiği `pnpm db:setup` (tekrar koşulabilir, yalnız izole DB'ye) → `db-setup: done (127.0.0.1:5577/fabrika_test_ng457)`.
   - Aynı test dosyası sonrası: `✓ tests/opportunity-note.live.test.ts (6 tests)`, `Tests 6 passed (6)`.
5. Tam birim takımı (düzeltmelerden sonra): `Test Files 711 passed | 4 skipped (715)`, `Tests 10085 passed | 76 skipped (10161)`.
   - Not: `TEST_EXIT` değişkeni kabukta boş geldi; sonuç özeti 0 başarısızlık gösteriyor, ham log: `/tmp/test2.log` (WSL içi).

Kullanılan DB: yalnız `127.0.0.1:5577/fabrika_test_ng457`. Paylaşımlı `fabrika` (5433) kullanılmadı. `.env` içeriği okunmadı; yalnızca değişken adları ve host:port/DB kısmı görüldü.

## Değişen dosyalar

- Kod: merge ile `origin/dev`'den gelen dosyalar (NG-454, NG-455, NG-458 vb.). Bu turda elle kod değiştirilmedi.
- Bu rapor: `docs/agent-results/NG-457-qa-gnd.md` (yeni).
- Yerel DB/generate çıktıları git'e girmez (`prisma` client üretimi, `db:setup` tohumlaması).

## Kart DoD durumu

- [x] Kök neden raporda: birim seviyesinde ayrım commit `9230fc62`'de; bu turda kanıtlanan kök nedenler merge sonrası Prisma client ve izole DB migration eksikliği (yukarıda).
- [ ] Veri yok / eşleşme yok ayrımı e2e + ekran görüntüsü: bu turda tarayıcı e2e koşulmadı. Kartın mevcut ekleri (de-gnd) var ama bu kapanışta yeniden doğrulanmadı.
- [ ] Yönetici menüsünde CORDIS, kuyruklu tetikleme, durum göstergesi: doğrulanmadı (tarayıcı yok).
- [ ] RUNBOOK talimatı: bu turda kontrol edilmedi.
- [ ] Kapı + CI yeşil: `pnpm gate` henüz koşmadı (push ile tetiklenir, kilit bekliyor olabilir). PR açılmadı.
- [ ] Worktree silindi: iş bitince yapılacak; şu an silinmedi.
- [x] Platform beyanı: web; Linux/WSL'de koşuldu, mac/Windows koşulmadı.

## Riskler

- `pnpm gate` henüz koşmadı; pre-push kapısında e2e veya RLS kontrolü kırılabilir. Gate kilidi (`~/.cache/fonbridge-gate.lock`) mevcut; bekleme olabilir.
- Tarayıcı doğrulaması (boş CORDIS → açık mesaj, admin menüsü, tetikleme) bu turda yapılmadı.
- `.env` git worktree'de `DATABASE_URL` izole DB'ye bakıyor; kapı sırasında ikinci bir gate aynı DB'yi kullanırsa çakışma olabilir (CLAUDE.md uyarısı).

## Açık sorular

- Sonuç dosyası yolu iki yerde verildi: görev metninde `NG-457-de-gnd.md` ve `NG-457-qa-gnd.md` karışık. Bu kapanış görevi `qa-gnd` olduğu için `NG-457-qa-gnd.md` yazıldı; `D:\agentdesk\docs\agent-results\` kopyası da aynı içerikle yazılacak.
- PR numarası: PR push'tan sonra açılacak; numara bu dosyada yer almıyor, PR açıklamasında ve sohbette verilecek.

## Sonraki adım

1. `pnpm gate` kapısı için push'u başlat: `E2E_PORT=3101 setsid nohup git push -u origin task/ng-457 > ~/alan/ng457-push.log 2>&1 &` (WSL içinde).
2. Kilit beklenirse tek bekleme döngüsüyle izle; başarılıysa PR'ı `dev` tabanına aç ve kabul kriterlerini işaretle.
3. Tarayıcı e2e (boş CORDIS mesajı, admin menüsü, tetikleme) ayrıca doğrulanmalı.
4. İş bitince `git worktree remove` ile worktree silinmeli.
