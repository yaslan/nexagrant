---
sözleşme: 3
görev: TASK-MXDKA7SNFMCIR
kod: NG-481
ajan: fe-gnd
motor: claude
tip: hata
okur: ekip
hüküm: Bitti: board.tsx'in iki açılış action'ı artık yakalanıyor ve sayfadan çıkınca sessiz kalıyor. NG-459 spec'i 7/7 yeşil, unhandledRejection 2'den 0'a indi. currentMember null durumunun tr+en ayrı metni var ve 3 yeni e2e testi eski kodda kırmızı, yenisinde yeşil. İzole DB'de gate koşulmadı, çünkü lider talimatıyla gate liderde.
platform: Linux (WSL2 Ubuntu 24.04, Chromium headless). Değişiklik yalnız tarayıcı tarafı React kodu ve i18n; süreç, dosya yolu, kabuk ya da kısayol yolu yok. Bu yüzden mac ve Windows'ta davranış aynı. Bu iki platformda ayrıca koşulmadı.
sürüm: 1
tarih: 2026-12-07T18:47:43.088Z
---

# NG-480 + NG-481 — fırsat panosu açılış action'ları: hata yakalama, iptal, "üye kaydı yok" durumu

hüküm: Bitti: board.tsx açılış action'ları yakalanıyor ve sayfadan çıkınca sessiz kalıyor; NG-459 7/7, unhandledRejection 2→0; noMember metni tr+en; 3 yeni e2e kırmızı→yeşil. İzole DB'de gate koşulmadı (lider talimatı, gate liderde).
platform: Linux (WSL2 Ubuntu 24.04, Chromium headless). Yalnız tarayıcı tarafı React + i18n değişti, platforma bağlı yol yok; mac ve Windows ayrıca koşulmadı.

## Ne yapıldı
Dal `task/ng-481`, taban `c56bd327` (NG-475 B1). NG-475 dalına commit atılmadı.

| Commit | İçerik |
|---|---|
| `54b0b22e` | İki açılış action'ında `.catch`, iptal bayrağı, `noMember` durumu, öneri çipleri için hata notu, yeni e2e |
| `7c88228d` | Oluştur formundaki sahip `<select>`'i yükleme başarısız olunca "Yükleniyor…" yerine "Üye listesi yüklenemedi." diyor |

### Kök neden (NG-481 DoD 1)
- `board.tsx` (taban c56bd327): `:150-155` aralığındaki `useEffect` içinde `getSuggestedTopics().then(...)` çağrısının `.catch`'i yoktu. `getOpportunityFormMembers` (`:132-144`) NG-475'te `.catch` almıştı, ama iptal bayrağı yoktu.
- NG-459 trace'indeki action kimlikleri: `00b2025e9ca6` → `getOpportunityFormMembers`, `009bd4195e81` → `getSuggestedTopics`. Bu koşudaki dev derlemesinde kimlikler `00750c7cf1fe` → `getOpportunityFormMembers` ve `00d26c9da6bc` → `getSuggestedTopics` (`.next/dev/server/server-reference-manifest.json`, worker: yalnız `pipeline/page`).
- **Önemli bulgu:** ret, pano henüz unmount olmadan geliyor. Teşhis logu (`DIAG path=… mounted=…`) şunu gösterdi:
  - `member list failed … path=/tr/ng459-e2e/firsatlar mounted=true`
  - `suggested topics failed … path=/tr/ng459-e2e/pipeline/<id>/consortium mounted=true`

  Yani yalnız `cancelled`/unmount bayrağı yetmiyor: o anda hem URL hâlâ pano adresi olabiliyor hem de bileşen mount'lu. Bu yüzden hata kısa bir bekleme sonrası raporlanıyor (aşağıda).

### Düzeltme (`src/app/[locale]/(app)/[workspace]/pipeline/board.tsx`)
- `mountedRef`: mount effect'i `true` yapıyor, cleanup `false` yapıyor. `then` içinde pano gittiyse state'e dokunulmuyor, yani unmount sonrası setState yok.
- `reportUnlessLeft(report)`: ret gelince `LEAVE_GRACE_MS = 1500` ms bekliyor. Pano hâlâ mount'luysa `console.warn('[pipeline board] … failed to load: …')` yazıyor ve hata durumunu kuruyor; değilse kullanıcı sayfadan ayrılmış demektir ve sessiz kalınıyor. `.catch(() => {})` yok, hiçbir hata yutulmuyor.
- `getOpportunityFormMembers`:
  - `success:false` veya ret → `error`. Mevcut "Üye listesi yüklenemedi." metni ve "Yeniden dene" düğmesi kullanılıyor.
  - `success:true` ve `currentMember:null` → **yeni `noMember` durumu**. Yeniden deneme düğmesi yok; metin `board.membersNoOwnRow` ("Bu çalışma alanında üye kaydınız yok, bu yüzden not ekleyemezsiniz. Çalışma alanı yöneticinizden sizi eklemesini isteyin." / en karşılığı). "Ekle" düğmesi pasif ve `aria-describedby` bu metne bağlı. Kartta da modalda da aynı.
- `getSuggestedTopics`: başarısız olursa çiplerin yerine `board.suggestedLoadFailed` ("Önerilen çağrılar yüklenemedi. Topic kodunu elle yazabilirsiniz.") çıkıyor ve konsola `console.warn` yazılıyor. Öneriler isteğe bağlı olduğu için form engellenmiyor.
- Oluştur formunun sahip seçicisi, üye yüklemesi başarısız olunca artık "Yükleniyor…" demiyor, "Üye listesi yüklenemedi." diyor (02 numaralı karede fark edildi).
- `grep -n "\.then(" board.tsx` taraması: başka bir açılış action'ı yok. Diğer action'lar `startTransition` içinde `try/catch` ile çağrılıyor.

## Kanıt (ham çıktı)
**NG-459 spec'i** (`git show task/ng-459:…` ile geçici alındı, commit'e katılmadı), `E2E_PORT=3481`, süre duvarlı:
```
# önce (c56bd327 board.tsx)
[WebServer] [browser] ⨯ unhandledRejection: Error: An unexpected response was received from the server.   (6a)
[WebServer] [browser] ⨯ unhandledRejection: Error: An unexpected response was received from the server.   (6b)
  7 passed (35.5s)
unhandledRejection count: 2

# sonra (7c88228d)
  7 passed (46.0s)
unhandledRejection: 0
board warns: 0        # grep -c '[pipeline board]' — gezinme kaynaklı ret sessiz
```
**Yeni spec** `tests/e2e/pipeline-board-mount-actions.spec.ts`:
```
# eski board.tsx ile (kırmızı)
  ✘  1 no member row of your own: its own message, no retry, "Ekle" passive (tr and en)
  ✘  2 both mount actions fail with a 500: the failure is shown, nothing is unhandled
  ✘  3 leaving the board while its mount actions are in flight stays silent (real click)
  3 failed
unhandledRejection: 4

# yeni board.tsx ile (yeşil, NG-475 spec'iyle birlikte)
  ✓  1 no member row of your own …            (5.3s)
  ✓  2 both mount actions fail with a 500 …    (3.7s)
  ✓  3 leaving the board … (real click)        (5.2s)
  ✓  4 pipeline-note-add-gated: passive until the member list loads
  ✓  5 pipeline-note-add-gated: member-list load error shows a message and a retry
  5 passed (31.5s)
```
**Statik kontroller:** `lint=0`, `typecheck=0`. `i18n:check`: "✅ i18n check passed: both catalogs agree, every key used in src/ resolves". Pre-commit kancası: "✓ Kapı temiz (staged kapsamı)".

**Ekran görüntüleri** (worktree `test-artifacts/NG-481-screenshots/`, karta iliştirildi):
- `01-no-member-row-tr.png`, `01-no-member-row-en.png`: ayrı metin görünüyor, retry yok, "Ekle" pasif.
- `02-forced-500-errors-shown.png`: zorla 500 sonrası öneri çipleri yerine not çıkıyor, sahip seçicide "Üye listesi yüklenemedi." yazıyor. Kart altındaki hata ve retry test içinde doğrulandı.
- `03-left-board-no-issue.png`: karttaki "Konsorsiyum" bağlantısına gerçek tıklamayla panodan çıkıldı. Next göstergesinde "Issue" rozeti yok, `pageerror` listesi boş, uyarı yok.

### Testlerin nasıl kurulduğu
- `noMember` gerçek veriyle kurulamıyor: üyelik satırı olmayan oturum `/no-workspace`'e yönleniyor. Bu yüzden action yanıtı yolda düzenleniyor: RSC gövdesinde `"currentMember":"$1:members:0"` (bir referans) `null`'a çevriliyor ve testte `expect(edited).not.toBe(body)` ile düzenlemenin gerçekten olduğu kontrol ediliyor.
- Layout'taki `listNotifications` de aynı URL'ye argümansız POST atıyor. Bu yüzden testler pano action'larını gerçek yanıtın gövdesinden tanıyor (`"currentMember"` / `"topics":`) ve yalnız onlara dokunuyor.

## Değişen dosyalar
- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx`
- `messages/tr.json`, `messages/en.json`: `board.membersNoOwnRow`, `board.suggestedLoadFailed`
- `tests/e2e/pipeline-board-mount-actions.spec.ts` (yeni)
- `actions.ts` ve `ng-459-p0-acceptance-flow.spec.ts` değişmedi.

## Riskler
- **Bekleme süresi:** gerçek bir açılış hatası kullanıcıya 1,5 sn gecikmeyle görünüyor; bu sürede durum "Yükleniyor…" kalıyor. Gezinmenin commit'i 1,5 sn'den uzun sürerse ret yine sessiz kalmaz, `console.warn` olur ve ayrılmakta olan panoda hata durumu kurulur. Bu durumda bile `unhandledRejection` oluşmuyor ve kullanıcı bir şey görmüyor.
- `noMember` yalnız yanıt düzenlenerek test edildi; gerçek bir veri senaryosu yok.

## Kapsam dışı bulgu → NG-490
Tüm action'lar 500'e çevrildiğinde kalan `unhandledRejection`'lar panodan değil, layout'taki bildirim zilinden geliyor: `src/components/UserMenu.tsx:228` satırındaki `listNotifications().then(...)` çağrısının `.catch`'i yok (action id `40a8508369ff` → `listNotifications`). `pipeline-note-add-gated.spec.ts` koşusunda 4 satır bu kaynaktan. Takip kartı açıldı: **NG-490** (`TASK-MXDMB77R86D4B`, backlog).

## Açık sorular
Yok.

## Sonraki adım
- Push ve gate liderde. Dal `task/ng-481` bu sırayla `c56bd327` → `54b0b22e` → `7c88228d`; NG-475 birleşince rebase gerekmeyebilir, gerekirse bana dönün.
- İzole DB konteyneri `ng481-pg` (127.0.0.1:5581) gate için açık bırakıldı; işi bitince `docker rm -f ng481-pg`.

## DoD — NG-480 (TASK-MXDKA7SNFMCIR)
- [x] `getSuggestedTopics` hatası yakalanıyor; e2e logunda unhandledRejection yok (NG-459: 0; yeni spec: 0)
- [x] `currentMember` null durumu ayrı metinle gösteriliyor (tr+en, 01 kareleri)
- [x] İki dal için test (yeni spec test 1 = noMember, test 2 = zorla 500 / öneri hatası)
- [x] Hüküm + platform beyanı

## DoD — NG-481 (TASK-MXDKIWJCKXDG8)
- [x] Kök neden kanıtlı (action kimlikleri, satır numaraları, DIAG logu)
- [x] Açılış action'larında iptal bayrağı ve `.catch` var, unmount sonrası setState yok
- [x] NG-459 spec'i 7/7 yeşil, `unhandledRejection` 2 → 0
- [x] Zorla 500'de kullanıcıya hata görünüyor (02 karesi + test 2)
- [~] lint + typecheck temiz; **izole DB'de `pnpm gate` koşulmadı**, çünkü lider talimatı "gate KOŞMA". DB hazır ve açık bırakıldı.
- [x] Platform beyanı: Linux/WSL'de koşuldu; mac ve Windows'a özgü yol yok, ayrıca koşulmadı
