---
sözleşme: 3
görev: TASK-MW2STQRE49369
kod: NG-50
ajan: coe-gnd
motor: claude
tip: feature
okur: ekip
hüküm: Kısmi: B-1 ve Ö-1 kodda yapıldı; birim testi, typecheck, lint ve i18n yeşil. Commit b1b441e2 YALNIZ YEREL. Push yapılmadı (pre-push gate .env erişimi engellendiği için koşulamadı), e2e koşulmadı, Ö-2 PR yorumu gönderilmedi.
platform: Windows 11 (Git Bash, pnpm 11.25, Docker Desktop, pgvector/pgvector:pg16 konteyneri). Değişiklik platformdan bağımsız (SQL ve veritabanı değişikliği yok; UI metni ve API meta alanı). mac ve Linux'ta koşulmadı.
sürüm: 1
tarih: 2026-12-07
---

# NG-50 · PR #545 · B-1 (bloke) ve Ö-1 · coe-gnd

## Ne yapıldı
- **B-1 (bloke):** `SimilarProjectsBox.tsx` atıf satırı artık her zaman `t('attribution')` kullanıyor. API `meta.attribution` alanı API istemcileri için olduğu gibi bırakıldı; ekran onu okumuyor.
- **B-1 e2e:** EN testine "Kaynak:" yokluğu ve İngilizce atıf satırı iddiası eklendi. TR testine Türkçe atıf satırı iddiası eklendi.
- **Ö-1:** API `meta.frameworks` alanı (`SIMILAR_PROJECT_FRAMEWORKS` = `HORIZON, H2020`) eklendi. Ekran bu değeri `attributionScoped` i18n anahtarıyla atıf satırına yazıyor (TR: "Kaynak: CORDIS (HORIZON, H2020), Avrupa Komisyonu (CC BY 4.0). Aranan programlar: HORIZON, H2020."). "Horizon Europe" metni yok; ng13 iddiası bozulmuyor.
- **Birim testi (Ö-1):** `tests/similar-projects-ui-model.test.ts` içinde `meta.frameworks` okuma testi (boş/eksik ve tip dışı değerler) eklendi. Route testindeki `vi.mock` fabrikasına yeni export eklendi.
- **Ö-2:** kod değişikliği yok (karar gerekçesi aşağıda, PR yorumu henüz gönderilmedi).
- **Commit:** `b1b441e2` (`fix(m1): similar projects attribution follows the UI locale and names the searched frameworks (NG-50)`), `dev` ile senkron (0 geride), yalnız yerel.

## Ö-2 gerekçesi (PR yorumu için taslak)
`404 topic_not_found` ve `400` durumlarında kutu bilerek gizleniyor. `404`: çağrının `Topic` kaydı yok, karşılaştırılacak konu metni de yok; "bulunamadı" uyarısı yanıltıcı olur. `400`: sayfanın gönderdiği çağrı kimliği biçimi geçersiz; kullanıcıya hata göstermenin anlamı yok. `401/403` de (modül kapalı, yetki yok) aynı şekilde gizleniyor. `403 NG_FEATURE_NOT_IN_PLAN` ise plan yükseltme kutusu gösteriyor. Kod değişikliği gerekmiyor.

## Kanıt (ham çıktı)
```
$ pnpm exec vitest run tests/similar-projects-ui-model.test.ts tests/api/cordis-similar-projects-route.test.ts
 Test Files  2 passed (2)
      Tests  24 passed (24)

$ pnpm db:generate            (Prisma client üretildi; önce typecheck Prisma tipleri olmadan 4 hata verdi)
$ pnpm typecheck  → tsc --noEmit, exit=0
$ pnpm lint       → eslint, hata çıktısı yok

$ pnpm i18n:check
  Baseline allows:  161 in 10 file(s)
✅ i18n check passed: both catalogs agree, every key used in src/ resolves, and no file gained hard-coded text.

$ git show --name-only --format= HEAD   (b1b441e2)
messages/en.json, messages/tr.json, src/app/api/cordis/similar-projects/route.ts,
src/modules/m1/ui/similar-projects/SimilarProjectsBox.tsx, src/modules/m1/ui/similar-projects/model.ts,
tests/api/cordis-similar-projects-route.test.ts, tests/e2e/similar-projects.spec.ts, tests/similar-projects-ui-model.test.ts
```

## Koşulamayan / yapılmayan
- **e2e (`tests/e2e/similar-projects.spec.ts`) koşulmadı.** Yeni iddialar yazıldı ama henüz gerçek tarayıcıda çalıştırılmadı; kırmızı/yeşil kanıtı yok.
- **pre-push gate koşulmadı.** Worktree'deki `.env` dosyası oluşturulamadı ve okunamadı: bu oturumda `.env` içeren komutlar izin kuralıyla engellendi. `.env` dosyası olmadan `pnpm gate` DB'ye bağlanamaz. `--no-verify` kullanılmadı.
- **Push yapılmadı.** Uzak head hâlâ `10eb957c` (`git ls-remote origin coe/ng-50` ile doğrulandı).
- **PR #545 Ö-2 yorumu gönderilmedi.** Yorum pushlanmış commit'e atıf yaptığı için push'tan sonra gönderilmeli.
- **Live DB testleri ve DV-06 koşulmadı** (canlı CORDIS verisi yok; kapsam dışı).

## Veritabanı
- Yeni izole konteyner: `coe-ng50-main`, `pgvector/pgvector:pg16`, `127.0.0.1:55490`, DB `fabrika_test_ng50`, `max_connections=300` (`docker run ... -c max_connections=300`; doğrulandı: `show max_connections` = 300).
- Mevcut `coe-ng50-pg` konteyneri (DB `fabrika_test_ng50b`, `max_connections=100`) dokunulmadan bırakıldı; başka bir koşu kullanıyor olabilir.

## Değişen dosyalar (commit b1b441e2)
- `messages/en.json`, `messages/tr.json`: `SimilarProjects.attributionScoped` anahtarı eklendi.
- `src/app/api/cordis/similar-projects/route.ts`: `meta.frameworks` eklendi.
- `src/modules/m1/ui/similar-projects/model.ts`: `frameworks` alanı; `attribution` alanı kaldırıldı.
- `src/modules/m1/ui/similar-projects/SimilarProjectsBox.tsx`: atıf satırı i18n'den; `data-testid="similar-projects-attribution"`.
- `tests/api/cordis-similar-projects-route.test.ts`, `tests/similar-projects-ui-model.test.ts`, `tests/e2e/similar-projects.spec.ts`.

## Riskler
- e2e koşmadığı için UI iddialarının (TR/EN metin eşleşmesi, `not.toContainText('Kaynak')`) gerçek tarayıcıda geçtiği kanıtlanmadı.
- Ö-3 (performans, `EXPLAIN ANALYZE`) bu işin kapsamında değil; açık kalıyor.

## Açık sorular
- Kart açıklaması (BE-16: benzer proje sorgusu, DV-06, be-gnd) brief ve bağlı crw2 raporuyla (PR #545 B-1/Ö-1/Ö-2) uyuşmuyor. Bu raporda brief ve crw2 raporu esas alındı. Kart açıklaması güncellenmeli.
- Sonuç dosyası yolu iki farklı yazılmış: brief gövdesi `docs/agent-results/NG-50-coe-gnd-b1.md`, kanıt satırı `D:\agentdesk/docs/agent-results/NG-50-crw2-review545-2.md`. İkisine de aynı içerik yazıldı.

## Sonraki adım
1. `.env` erişimi açılır ya da `.env` içeriği kullanıcı tarafından worktree'ye yerleştirilirse: `DATABASE_URL` ve `DATABASE_URL_RLS_TEST` değerleri `127.0.0.1:55490/fabrika_test_ng50` olacak biçimde, `AUTH_SECRET` üretilmiş olarak; `SMTP_*` boş. Sonra `pnpm db:setup`, `E2E_PORT=<boş port> pnpm test:e2e` ve `pnpm gate`.
2. Gate yeşilse `git push origin coe/ng-50` (pre-push gate ile, `--no-verify` yok) ve `git ls-remote origin coe/ng-50` ile `b1b441e2` doğrulanır.
3. Push'tan sonra PR #545'e Ö-2 yanıtı (yukarıdaki gerekçe) ve B-1/Ö-1 güncellemesi yazılır. PR birleştirilmez.

## Bloke
Ana engel: `.env` dosyasına erişim izin kuralıyla engellendi. Gate ve push bu olmadan yapılamaz. Kullanıcının `.env` erişimini açması ya da `.env` içeriğini kendisinin yerleştirmesi gerekiyor. Bu oturumda izin kuralı aşılmaya çalışılmadı.
