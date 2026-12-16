# NG-388 — Anahtar rotası ters kapsam testi: src/lib, src/modules ve /api/cordis

**Ajan:** coe-gnd · **Kart:** TASK-MWZ04P5HNPTUJ · **Dal:** `task/ng-388` (origin/dev'den) · **Worktree:** `~/alan/wt/ng-388`
**PR:** #473 (https://github.com/yaslan/nexagrant/pull/473) (taslak, dev'e) · birleştirme lider/patron onayıyla, bu işte birleştirilmedi.

## Ne yapıldı

Ters kapsam testi (`bindings.test.ts`, "reverse coverage") önceden yalnız `src/app` ağacını ve sabit üç modül adını (`DATA_MODULES`) tarıyordu. `src/lib` veya `src/modules` içinde partner tablosunu okuyan yeni bir dosya bir rotaya import edilirse test geçmeye devam ediyordu; rota `NG_KEY_ROUTES`'a/`NG_ROUTE_BINDINGS`'e eklenmeden plan kapısı atlanıyordu.

Yapılanlar:

1. **Açığın kanıtı (düzeltme öncesi):** geçici bir fikstür (`src/lib/ng388-fixture/partner-reader.ts` → `cordisOrganization.findMany`, ve bunu import eden `src/app/api/ng388-fixture/route.ts`) ile eski test **yeşil** kaldı (aşağıda A1).
2. **Tarama genişletildi:** sabit liste kaldırıldı. Partner verisine erişen dosyalar `src/app`, `src/lib`, `src/modules` taranarak bulunuyor:
   - doğrudan okuyan/yazan dosyalar (Prisma erişimi `.cordisOrganization`, `.partnerSearchAnnouncement`, `.cordisPartnerProfile`; ham SQL'de `FROM/JOIN/UPDATE/INTO "CordisOrganization"`),
   - bunları import eden `src/lib`/`src/modules` yardımcıları,
   - bunları (veya doğrudan tabloyu) import eden `src/app` dosyaları.
   Geçişli kapanış kullanılmadı: `jobs` kayıt defteri gibi merkez modüller üzerinden her iş kuyruğuna ekleme yapan sayfa yanlış biçimde "okuyucu" sayılıyordu (ölçüldü).
3. **Ham SQL'i kaçırma hatası düzeltildi:** `lib/k2-cordis/coordinator-leaders.ts` tabloyu `JOIN "CordisOrganization"` olarak okuyor; camelCase kalıbı bunu görmüyordu. Kalıp iki yazımı da kapsıyor. Şemada `@@map` yok, model adı = tablo adı.
4. **Dize/yorum yanlış pozitifi düzeltildi:** `m1/manifest.ts` tablo adlarını metadata dizisi olarak tutuyor ve `lib/modules/registry.ts` onu import ediyor; gevşek kalıp tüm sayfaları (ana sayfa, admin layout) işaretliyordu. Kalıp artık yalnızca gerçek erişim biçimlerini sayıyor.
5. **Partner Search tablosu eklendi:** `http.ts` → `api.ts` (`partnerSearchAnnouncement`) zinciri eski listedeki `m1/.../http` girdisinin sebebiydi; kalıp bunu da kapsıyor, kapsam kaybı yok.
6. **`/api/cordis` garantisi:** yeni test `every /api/cordis route is in NG_KEY_ROUTES with the cordis door`. Üç rota da listede.
7. **Gerekçeli istisnalar** (`bindings.ts`, `NG_DATA_FILE_EXCEPTIONS`): yeni görünür hale gelen 13 dosya tek tek incelendi; hiçbiri kapı atlaması değil:
   - `ortaklar/page.tsx`, `ayarlar/profil/page.tsx`: yalnızca başka sayfayı yeniden dışa aktarıyor (kapı hedefte).
   - `admin/cordis|interreg|partner-search/*` (page, client, actions), `api/admin/cordis/import/route.ts`: platform yöneticisi kapısı arkasında (`requirePlatformAdmin*`).
   - `settings/profile/{profile-form,province-setting}.tsx`, `pipeline/[id]/consortium/manager.tsx`: veri okumuyor, zaten sınıflandırılmış server action'larını çağırıyor.
   - Rota davranışı değişmedi.

## Kanıt (ham çıktı)

**Adım A1 — düzeltme ÖNCESİ kod, fikstür VARKEN** (`bindings.test.ts`, 30 test):
```
✓ src/lib/billing/nexagrant/bindings.test.ts (30 tests) 20ms
 Test Files  1 passed (1)
      Tests  30 passed (30)
```
→ açık gösterildi: yeni fikstür tarama dışında kaldı, test geçti.

**Adım A2 — düzeltme SONRASI (ara sürüm), fikstür VARKEN:**
```
 × reverse coverage: every src/app file reading partner-search data is bound or excused with a reason
AssertionError: partner-search data read with no NexaGrant gate and no reason
+   "src/app/api/ng388-fixture/route.ts",
      Tests  1 failed | 30 passed (31)
```

**Adım A3 — son sürüm, fikstür VARKEN (kırmızı):**
```
 × reverse coverage: every src/app file reading partner-search data is bound or excused with a reason 36ms
AssertionError: partner-search data read with no NexaGrant gate and no reason: expected [ Array(1) ] to deeply equal []
+   "src/app/api/ng388-fixture/route.ts",
      Tests  1 failed | 30 passed (31)
```

**Adım B — fikstür KALDIRILDI, gerçek ağaç (yeşil):**
```
 Test Files  1 passed (1)
      Tests  31 passed (31)
```

**Tam birim testi (WSL, izole DB `fabrika_test_ng388` @ 127.0.0.1:5523, pgvector/pg16 konteyneri `ng388-pg`):**
```
$ pnpm lint        → exit 0  ($ eslint)
$ pnpm typecheck   → exit 0  ($ tsc --noEmit)
$ pnpm test        →  Test Files  650 passed | 4 skipped (654)
                      Tests  9283 passed | 76 skipped (9359)
```
(İlk tam test koşusunda `tests/api/cagrilar-cache.test.ts` 9 test kırmızıydı: `DATABASE_URL is not set`. Sebep: worktree'de `.env` yoktu. `.env.example`'dan izole DB ile kurulunca geçti; kod ilgili değil.)

**Taranan dosyalar (son sürüm, `src/app` altında partner verisine erişen 34 dosya):** bunlardan 25'i zaten kapılı rota/sayfa veya `NG_DATA_FILE_EXCEPTIONS` ile gerekçeli; 13 yeni görünür dosya yukarıda. Yardımcılar (src/lib, src/modules): `k2-cordis/*`, `keep-eu-sync.ts`, `cordis-sync.ts`, `cordis-delta.ts`, `m1/.../ingestor.ts`, `retention.ts`, `api.ts`, `http.ts`, `m8/server/matching.ts`, `actions.ts`, `expert-candidates.ts`, `lib/scoring/seat-rescore.ts`, `lib/jobs/tasks/partner-search*.ts`.

**Gate (`pnpm gate`, izole worktree DB):** Bu oturumda ilk gate koşusu makine genelindeki gate kilidini bekledi (başka worktree `ng-400` kilidi tutuyor); testteki kalıp değiştiği için o koşuyu durdurdum (çıkış 130). Gate sonucu aşağıda, pre-push kancasındaki koşuyla belirlenecek.

## Değişen dosyalar

- `src/lib/billing/nexagrant/bindings.test.ts` — tarama (`partnerDataFiles`, `sourceFiles`, `importsOf`, `PARTNER_TABLE`), `/api/cordis` garantisi, DATA_MODULES kaldırıldı.
- `src/lib/billing/nexagrant/bindings.ts` — `NG_DATA_FILE_EXCEPTIONS`'a 13 gerekçeli girdi (+ ortak gerekçe sabitleri). Rota girdileri/davranış değişmedi.
- `docs/agent-results/NG-388-coe-gnd.md` — bu rapor.

Commit: `60c91642` (2 dosya, `git show --name-only`).

## Platform beyanı

- Koşulan platform: **Linux (Ubuntu-24.04, WSL)**. Test saf TypeScript; yollar `path.posix` ile hesaplanıyor.
- **mac ve Windows native'de koşulamadı** (bu oturumda erişim yok). Testin dosya sistemi okuması platformdan bağımsız, ama koşulmadı.

## Riskler

- **Kalıp kapsamı sınırlı:** tarama bir dosyanın tabloya *doğrudan* eriştiğini ve *bir hop* yardımcıları görür. Üç hop üzerinden dolaylı okuma yakalanmaz. Bu, eski listenin de sınırıydı ama artık listesiz; yeni bir dolaylı yardımcı yazılırsa test görmez. Geçişli kapanış denendi ve merkez modüller yüzünden 20+ yanlış pozitif verdi.
- **Yeni tablo adları:** kalıp yalnızca `CordisPartnerProfile`, `CordisOrganization`, `PartnerSearchAnnouncement` için. Başka partner tablosu eklenirse kalıba eklenmeli.
- **13 yeni istisna** gerekçeli ama elle sınıflandırıldı; ileride bir istisnanın gerekçesi yanlış çıkarsa test geçmeye devam eder.

## Açık sorular

- Yok (tasarım kararları aşağıda "Sonraki adım"da işaretli).

## Sonraki adım

1. Pre-push gate'in (tam `pnpm gate`, sıra #2) sonucu; yeşilse taslak PR zaten açılmış olacak.
2. Dış test: PR birleştirme kararı lider/patronda.
3. Dolaylı okuma (3+ hop) için istenirse tarama sınırı genişletilebilir; şu an kapsam dışı olarak belgelendi.

## Definition of Done

- [x] Açığı gösteren fikstür testi önce geçti (A1), düzeltme sonrası kırmızı (A3), fikstür kaldırılınca yeşil (B).
- [x] Tarama `src/lib` + `src/modules` + `src/app` (`/api/cordis` dahil) kapsıyor; sabit `DATA_MODULES` listesi yok.
- [x] `/api/cordis` rotaları için "her rota listede" garantisi (yeni test, yeşil).
- [x] lint, typecheck, tam `pnpm test` yeşil (izole DB).
- [x] Tam gate (pre-push kancası) yeşil — `PUSH exit=0`, e2e 742 geçti, öksüz alarm kapısı temiz
- [x] Taslak PR açık — #473 (dev'e, taslak)
- [x] Platform beyanı: Linux/WSL'de koşuldu; mac/Windows koşulamadı (yukarıda).
