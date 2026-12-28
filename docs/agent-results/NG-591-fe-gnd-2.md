# NG-591 — Kısa ekranda modal gönder düğmesi: ölçüm ve düzeltme

**Ajan:** fe-gnd · **Kart:** TASK-MXUR07AXL8LZP · **Dal:** `task/ng-591` (origin/dev `e253b571` üzerine) · **Worktree:** `/home/aslan/alan/FONBRIDGE-worktrees/ng-591`

## Özet
Sonuç: ölçülen 6 modal tipinin (6 × 3 viewport = 18 ölçüm satırı) hiçbirinde düğme veya kutu görünür alanın dışına çıkmadı. Taşan modal olmadığı için **kod değiştirilmedi**; yalnız ölçüm spec'i ve bu rapor eklendi. Beş modal (ayar modül kaskadı, admin modül kaskadı, evidence çekmecesi, sepet çekmecesi, tarih aralığı) bu koşuda **ölçülemedi**; nedenleri aşağıda.

**Hüküm:** Kısmen bitti — ölçülen modallarda taşma yok, kod değişmedi; ölçülemeyen 5 modal açık.

## Ölçüm yöntemi
- Spec: `tests/e2e/ng591-short-screen-modals.spec.ts` (gerçek Playwright-Chromium, Next dev sunucusu, izole DB `fabrika_test_ng591`).
- Viewport: 390×600, 768×500, 1440×800.
- Her modal açıldıktan sonra kutu (`dialogTop/dialogBottom`) ve içindeki tüm görünür `button, a, input, textarea, select, [role=button]` öğelerinin `getBoundingClientRect()` değerleri, pencere yüksekliğiyle karşılaştırıldı. Görünür alan dışında kalan öğe varsa `outOfView` listesine yazıldı.
- Spec her ölçümde `expect(outOfView).toEqual([])` ve `verdict === 'tasmiyor'` assert eder; yani bu bir regresyon koruyucusudur.
- Not: `privacy-delete` kutusu, `fixed inset-0` katmanın kendisi (dış sarmalayıcı) olduğu için yükseklik her zaman pencere kadardır; asıl kontrol içindeki düğmelerin koordinatlarıdır.

## Ham ölçüm (`test-artifacts/NG-591-evidence/measure-before.ndjson`, px)

| Modal | Viewport | Kutu top–bottom | Dışarıdaki öğe | Sonuç |
|---|---|---|---|---|
| privacy-delete (settings/privacy onay) | 390×600 | 0–600 (overlay) | yok | taşmıyor |
| privacy-delete | 768×500 | 0–500 (overlay) | yok | taşmıyor |
| privacy-delete | 1440×800 | 0–800 (overlay) | yok | taşmıyor |
| approvals-new (yeni talep) | 390×600 | 52–548 | yok | taşmıyor |
| approvals-new | 768×500 | 2–498 | yok | taşmıyor (sınırda: 496 px) |
| approvals-new | 1440×800 | 152–648 | yok | taşmıyor |
| approvals-reject (red modalı) | 390×600 | 159–442 | yok | taşmıyor |
| approvals-reject | 768×500 | 117–384 | yok | taşmıyor |
| approvals-reject | 1440×800 | 267–534 | yok | taşmıyor |
| team-remove (alertdialog) | 390×600 | 203–397 | yok | taşmıyor |
| team-remove | 768×500 | 158–342 | yok | taşmıyor |
| team-remove | 1440×800 | 308–492 | yok | taşmıyor |
| blog-link (Bağlantı ekle) | 390×600 | 143–458 | yok | taşmıyor |
| blog-link | 768×500 | 93–408 | yok | taşmıyor |
| blog-link | 1440×800 | 243–558 | yok | taşmıyor |
| blog-image (Görsel ekle) | 390×600 | 146–455 | yok | taşmıyor |
| blog-image | 768×500 | 96–405 | yok | taşmıyor |
| blog-image | 1440×800 | 246–555 | yok | taşmıyor |

Koşu: `E2E_PORT=3161 MEASURE_TAG=before npx playwright test tests/e2e/ng591-short-screen-modals.spec.ts --workers=1` → **15 passed** (5 test × 3 viewport; blog testi iki satır üretir → 18 satır).

Ekran görüntüleri: `test-artifacts/NG-591-evidence/before-<modal>-<WxH>.png` (18 dosya).

## Ölçülemeyen modaller (açık)
| Modal (kart listesi) | Neden ölçülmedi |
|---|---|
| settings/modules kaskad onayı (`modules/client.tsx ~686`) | Test tenant'ında M5 "etkin" olmuyor (kart "Planınıza dahil, açılabilir" gösteriyor; plan yetkisi seed'i gerekiyor). Spec'e eklendi, tıklama `Kapat` düğmesine kadar çalıştı, kaskad diyaloğu açılmadı; kaldırıldı. |
| admin/modules kaskad onayı (`admin/modules/client.tsx ~228`) | Admin modül ekranı için ayrı seed + platform admin oturumu gerekir; bu koşuda yapılmadı. |
| evidence çekmecesi / kanıt modalı (`evidence-client.tsx ~780`) | Ekranı açmak için kanıt kaydı seed'i gerekir; yapılmadı. Dosya adı kartta `evidence-client.tsx`, kodda `EvidenceDrawer.tsx`. |
| sepet çekmecesi (`CartDrawer.tsx ~341`) | Sepete ürün eklenmesi gerekir; yapılmadı. |
| tarih aralığı (`m5 DateRangeFilter`) | Doğrulanmadı; tetikleyici sayfası bu koşuda bulunmadı. |

Bu beş modal için kartın "önce ölç" kuralı yerine getirilmedi. Yeniden açılırsa ölçüm aynı spec'e eklenebilir.

## Değişen dosyalar
- `tests/e2e/ng591-short-screen-modals.spec.ts` (yeni; ölçüm + regresyon assert'leri)
- `docs/agent-results/NG-591-fe-gnd.md` (bu rapor)

**Kod değişikliği yok.** `pnpm lint` 0 hata (9 uyarı, hiçbiri yeni dosyada), `pnpm typecheck` 0, `pnpm i18n:check` 0. Hiçbir `src/` dosyasına dokunulmadı; `git diff origin/dev -- src` boştur.

## Önce / sonra
Kod değişmediği için "sonra" ekran görüntüsü yoktur; "önce" görüntüleri yukarıdaki klasörde. Kart DoD'sundaki "taşan modaller düzeltildi / gerçek tıklama e2e" maddeleri, taşan modal bulunmadığı için uygulanmadı.

## Riskler
- `approvals-new` 768×500'de kutu 496 px yüksekliğinde; sığıyor ama payı çok dar. Yazı boyutu veya içerik büyürse taşar. Düzeltme gerekirse NG-582/586 kalıbı (`max-h-[calc(100dvh-2rem)]` + iç scroll) uygulanabilir.
- Ölçülmeyen 5 modal için "taşmıyor" hükmü verilmez.
- Yalnız Chromium ölçüldü; mac Safari/Firefox koşulamadı. Düzen CSS viewport birimlerine (`dvh`) dayanmadığı için sonuç platforma göre değişebilir.

## Platform beyanı
Windows host (Windows 11) üzerinde WSL2 Ubuntu-24.04 içinde, Chromium ile ölçüldü. **mac: koşulamadı** (bu ortamda mac yok). Linux: WSL Ubuntu üzerinde koşuldu.

## Açık sorular
- Ölçülemeyen 5 modal için (özellikle admin modül kaskadı ve evidence) ayrı bir kart açılıp seed ile ölçülsün mü? Öneri: evet.

## Gate sonucu
- `E2E_PORT=3161 pnpm gate` (izole DB `fabrika_test_ng591`): **11/11 adım çıkış 0**, e2e 891 passed, `alerts:check` 0. Log: `/home/aslan/ng591-gate3.log`.
- İlk koşuda tek e2e testi (`tests/e2e/admin-blog-persistence.spec.ts:90`, 60 sn zaman aşımı, screenshot sırasında) düştü. Aynı spec tek başına 3/3 geçti; ikinci tam koşu temiz geçti. Yük kaynaklı geçici hata olarak yorumlandı, kanıtı tekrar koşudur.
- Gate `--no-verify` olmadan koştu.

## Sonraki adım
1. Commit + push (`task/ng-591`); pre-push kancası gate'i yeniden koşar.
2. PR base `dev`; birleştirme yapılmayacak.
3. Kart `review`; `ng591-pg` konteyneri kaldırılır.
