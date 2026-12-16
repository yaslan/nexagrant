# NG-388 — PR #473 K2-1 / K2-2 düzeltmesi (coe-gnd, 2. tur)

**Ajan:** coe-gnd (Kod Otomasyon Mühendisi) · **Kart:** TASK-MWZ04P5HNPTUJ (NG-388) · **PR:** #473 (taslak, dev'e) · **Dal:** `task/ng-388` · **Commit:** `27d2dcc8` · **Worktree:** `~/alan/wt/ng-388` (WSL)
**Girdi:** inceleme raporu `NG-388-crw-gnd.md` (crw-gnd, `cfd1bd18` üzerinde, K2-1 ve K2-2).

## Hüküm

Bitti: K2-1 (sıraya bağlı tarama) ve K2-2 (tablo kalıbı) düzeltildi; birim testleri kırmızıdan yeşile döndü, gerçek ağaç yeşil, pre-push gate izole DB ile geçti (`PUSH exit=0`).

## Ne yapıldı

1. **K2-1 (sıra bağımlılığı).** `partnerDataFiles` saf bir `scanPartnerData(paths, source)` fonksiyonuna çekildi. Yollar sıralanıyor; `src/app` katmanı sabit noktaya kadar genişliyor (`while (changed)`). `src/lib` ve `src/modules` katmanı bilerek tek hop kaldı (aşağıda gerekçe). Mutant C'nin `a` ve `z` varyantları ile bir sıra-bağımsızlık testi bellek içi fikstürle eklendi.
2. **K2-2 (kalıp).** `PARTNER_TABLE` beş biçimi sayıyor: Prisma erişimi (`tx.cordisOrganization`), köşeli erişim (`prisma["cordisOrganization"]`), yıkıcı atama (`const { cordisOrganization } = tx`), relation `include`/`select` (`cordisOrganization: true | {`), ve SQL (`FROM|JOIN|UPDATE|INTO`, şema önekli `public."X"` dahil). Her biçim için birim testi var; m1 manifestinin dize dizisi (`'CordisOrganization',`) tetiklemiyor.
3. **Gerçek ağaçta çıkan tek yeni okuyucu.** Düzeltilmiş tarama, `src/app/[locale]/(app)/[workspace]/settings/profile/layout.tsx` dosyasını okuyucu olarak yakaladı. Zincir: layout → `province-setting.tsx` (zaten `PROFILE_CLIENT` ile istisnalı) → `settings/profile/actions.ts` (istisnalı) → partner tablosuna dokunan lib. Layout'un kendisi yalnız `tenant` satırını okuyor (`view_proposal` arkasında). Bu gerçek bir yanlış pozitif olarak değil, geçişli bir okuyucu olarak değerlendirildi ve gerekçeli istisna eklendi (`bindings.ts`).
4. **Yorum düzeltmesi.** "yeni yardımcı yazıldığı gün kapsanır" iddiası kaldırıldı; kapsamın sınırı (src/app her derinlikte; lib/modules tek hop; lib içinde iki hop kapsam dışı) testin yorumunda yazılı.

## Kanıt (ham çıktı)

**Temel (değişiklik öncesi, `bindings.test.ts` 31 test):**
```
 ✓ src/lib/billing/nexagrant/bindings.test.ts (31 tests) 40ms
 Test Files  1 passed (1)
      Tests  31 passed (31)
```

**ÖNCE — fikstür ve yeni kalıp testleri eklendi, düzeltme yok (kırmızı):**
```
 × route under src/app/api/ng388-c/a behind an excused helper is flagged
 ✓ route under src/app/api/ng388-c/z behind an excused helper is flagged
 × K2-1: the result does not depend on the order the files are listed in
AssertionError: route dir a: expected [] to deeply equal [ 'src/app/api/ng388-c/a/route.ts' ]
 × K2-2 pattern: raw schema-qualified → SELECT * FROM public."CordisOrganization"
 × K2-2 pattern: raw schema-qualified JOIN → JOIN public . "CordisPartnerProfile" p ON 1=1
 × K2-2 pattern: destructured accessor → const { cordisOrganization: co } = tx
 × K2-2 pattern: destructured shorthand → const { cordisOrganization } = tx
 × K2-2 pattern: bracket accessor → await prisma["cordisOrganization"].count()
 × K2-2 pattern: bracket single quote → await prisma['partnerSearchAnnouncement'].count()
 × K2-2 pattern: relation include → findMany({ include: { cordisOrganization: true } })
 × K2-2 pattern: relation select object → findMany({ select: { cordisOrganization: { select: { id: true } } } })
 Test Files  1 failed (1)
      Tests  10 failed | 39 passed (49)
```
Mutant C'nin `a` varyantı kırmızı (K2-1 tekrar üretildi); `z` yeşil — inceleyenin bulduğu asimetri aynen.

**SONRA — düzeltme + layout istisnası (yeşil):**
```
 ✓ src/lib/billing/nexagrant/bindings.test.ts (49 tests) 67ms
 Test Files  1 passed (1)
      Tests  49 passed (49)
```
Bu koşuda `a` ve `z` varyantları, sıra-bağımsızlık testi ve 10 K2-2 biçimi hepsi yeşil; gerçek ağaçtaki "ilk koşuda layout bulunmadı" hatası (`reverse coverage` → `["…/settings/profile/layout.tsx"]`) layout istisnasıyla kapandı.

**Gerçek ağaç yeni-kalıp probu (818 kaynak dosya, `src/app` + `src/lib` + `src/modules`):**
```
gerçek ağaç taranan dosya=818 yeni-ek=0
--- özet: sentetik başarısız=0 ---
```
Yeni beş kalıp, eski kalıbın kaçırmadığı hiçbir dosyayı ek olarak yakalamadı. m1 manifesti eşleşmiyor (testte ayrıca doğrulandı).

**Lint ve typecheck:**
```
LINT_EXIT=0   ($ eslint)
TC_EXIT=0     ($ tsc --noEmit)
```

**Pre-push gate (izole DB `fabrika_test_ng388`, port 5523; `E2E_PORT=5581`; `--no-verify` yok):**
```
→ veritabanı: 127.0.0.1:5523/fabrika_test_ng388
tam gate: kod/yapılandırma dokundu: src/lib/billing/nexagrant/bindings.test.ts
 ✓ tests/public-intake-append-only.live.test.ts (19 tests) 230ms
 Test Files  650 passed | 4 skipped (654)
      Tests  9283 passed | 76 skipped (9359)
 742 passed (27.8m)            ← e2e (22 skipped)
Öksüz alarm yok ...
 * [new branch]        task/ng-388 -> task/ng-388
PUSH exit=0
```
Gate sırası: ng-400 ve ng-399 kilitleri bitene kadar bekledi (~28 dk), sonra koştu.

## Odak noktaları (rapor isteklerine göre)

- **"Gerçek erişim biçimlerini sayıyor" ifadesi.** Artık ölçülmüş: beş biçim, her biri için birim testi; eski ifadenin yerine kapsam sınırı yazıldı.
- **"Gate yeşil" ifadesi.** Bu tur için kanıt yukarıdaki push gate çıktısı (`PUSH exit=0`, commit `27d2dcc8`). Önceki turdaki "yeşil" iddiası bu commit'e bağlı değil.
- **`public-intake-append-only.live.test.ts` (inceleme K3).** Brief bu dosyanın dev'de kırmızı olduğunu ve NG-400 kapsamında olduğunu söylüyor. Bu izole DB'de (dev `302dfa92` tabanında DB kurulumuyla) **19/19 geçti**. Yani CI'daki kırmızı bu ortamda yeniden üretilemedi; nedeni doğrulanmadı. Dosyaya dokunulmadı.
- **e2e-gate.** İnceleme raporu CI'da e2e'nin atlandığını yazıyordu; yerel push gate'inde e2e koştu: 742 geçti, 22 atlandı. CI'daki `e2e-gate` kırmızısının nedeni bu turda incelenmedi.

## Değişen dosyalar

- `src/lib/billing/nexagrant/bindings.test.ts` — `PARTNER_TABLE` (5 biçim), `scanPartnerData` (sıralı, src/app sabit nokta), `unaccountedReaders`, fikstür ve kalıp testleri, yorum düzeltmeleri.
- `src/lib/billing/nexagrant/bindings.ts` — `NG_DATA_FILE_EXCEPTIONS`'a `settings/profile/layout.tsx` girdisi (gerekçeli, 5 satır).
- `docs/agent-results/NG-388-coe-gnd-2.md` — bu rapor.

## Riskler

- **Tek hop sınırı (lib/modules).** Bir `src/lib` dosyası yalnız bir lib yardımcısını import ediyorsa (iki hop) ve o yardımcı tabloyu okuyorsa, bu dosyayı import eden rota kapsanmaz. Bu bilinçli: geçişli kapanış, iş kuyruğunun kayıt defterini (`job runner`) import eden her sayfayı yanlış işaretlerdi. Sınır deterministik; sıraya bağlı değil. Ama bir açık nokta olarak kalıyor.
- **Layout istisnası bir yargı çağrısı.** Gerekçe kodla doğrulandı (layout yalnız tenant satırını okuyor), ama istisna listesi bir kez daha ele alınmalı.
- **Mutant C gerçek ağaçta yeniden üretilmedi.** Mutant fikstürle (bellek içi) test edildi; gerçek dizinde mutant dosyası koşulmadı.

## Açık sorular

1. **Sonuç dosyası yolu.** Brief iki yer veriyor: (a) `~/alan/wt/ng-388-review/docs/agent-results/NG-388-crw-gnd.md` — bu, incelemenin kendi raporu (crw-gnd'nin dosyası); üzerine yazmadım, çünkü bir kanıt dosyası bir kez yazılır. (b) `docs/agent-results/NG-388-coe-gnd-2.md` (worktree, dal) — bu raporu buraya yazdım. Lider (a) için ne istediğini söylesin.
2. **Layout istisnası.** Kabul edilip edilmeyeceği.

## Platform beyanı

- **Koşulan:** Linux (WSL Ubuntu-24.04, Node 26.5.0, pnpm 11.25.0).
- **Koşulmayan:** mac ve Windows native — koşulmadı. Kod yolu platforma bağlı değil: tarama `readdirSync`/`path.posix` kullanıyor; dosya listesi artık açıkça sıralanıyor, bu yüzden NTFS ve ext4 arasındaki sıra farkı sonucu etkilemez (önceki kodda etkiliydi).

## Sonraki adım

1. PR #473 (taslak kalır) yeni commit `27d2dcc8` ile güncellenecek; CI yeniden koşacak. `e2e-gate` ve `build-and-test` sonuçları CI'da ayrıca kontrol edilmeli.
2. Lider, sonuç dosyası yolunu (açık soru 1) ve layout istisnasını onaylarsa birleştirme incelemesine geçilir; birleştirme yapılmaz.
3. NG-400 kapsamında `public-intake-append-only` CI kırmızısının nedeni ayrıca araştırılmalı. Bu turda neden bulunmadı; izole DB'de geçtiği için CI ortamı/veri durumu bir aday, ama doğrulanmadı.

## Definition of Done

- [x] K2-1: `a` ve `z` mutantları ve sıra-bağımsızlık fikstür testi; önce kırmızı (ham çıktı), sonra yeşil.
- [x] K2-2: beş gerçek erişim biçimi için birim testi; önce kırmızı, sonra yeşil; m1 manifesti tetiklemiyor.
- [x] Gerçek ağaçta yeni yanlış pozitif: 0 (818 dosya probu); tek geçişli okuyucu (layout) gerekçeli istisnayla kapandı.
- [x] Yorum iddiaları gerçek kapsama uyduruldu ("gate yeşil" ifadesi commit'e bağlı kanıtla değiştirildi).
- [x] `pnpm lint && pnpm typecheck` geçti.
- [x] Pre-push gate izole DB ile geçti, `--no-verify` yok (`PUSH exit=0`).
- [x] `public-intake-append-only.live.test.ts` dosyasına dokunulmadı; izole DB'de 19/19 geçti, CI kırmızısı yeniden üretilmedi.
- [x] PR #473 taslak; birleştirme yapılmadı.
- [x] Platform beyanı: Linux (WSL). mac ve Windows native koşulmadı.
