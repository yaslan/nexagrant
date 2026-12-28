# NG-623 — Müşteri satış modülü eklentisi 1/3 (ödeme, yetki ve iptal, satış KAPALI) — ara rapor

**Kart:** TASK-MY64H2NIUYAYP · **Ajan:** be-gnd · **Dal:** task/ng-623 (taban origin/dev 533867c3) · **Worktree:** /home/aslan/alan/FONBRIDGE-worktrees/ng-623

## Hüküm

**DURDU — kod yazılmadı.** Kartın 1. adımı ("eklenti bugünkü abonelik yolunda anlamlı çalışmıyorsa kod yazmadan DUR ve seçenekleri raporla") uygulandı. Mevcut yolda eklentinin satın alınabilir ve iptal edilebilir olması için Fabrika tarafında uç yok; yalnız Stripe-tarafı senkron var. Satın alma/iptal ucu kurmak fiyat/Stripe kalemi kararı gerektiriyor; bu karar verilmedi, uydurulmadı.

## Ne yapıldı

1. Kartın tamamı `get_task` ile okundu.
2. Worktree origin/dev'den açıldı: `task/ng-623` → `/home/aslan/alan/FONBRIDGE-worktrees/ng-623`. Başka worktree'lere dokunulmadı.
3. Eklenti yolu salt okuma ile ölçüldü (aşağıdaki kanıt). Kod değişikliği yok.
4. Sohbete soru olarak yazıldı (karar aracı hata verdi, bkz. "Riskler").

Bu raporun dışında dosya değişmedi. Gate, DB konteyneri ve push çalıştırılmadı (kod yok).

## Kanıt (ölçüm, salt okuma)

**Eklenti yalnız Stripe senkronundan açılıp kapanıyor; Fabrika'da satın alma başlatan uç yok:**
- `src/lib/billing/storefront.ts:318-342` — `priceLineForTenant` yalnız plan sku'larını (`storefrontPlans`) ve lifetime kataloğunu fiyatlar; `AddOnCatalog` okumaz. Eklenti sku'su checkout'a gelirse `PlanNotAvailableError` → 400.
- `AddOnCatalog` okunan yerler yalnız iki yer: `src/lib/billing.ts:182` (yetki hesabı) ve `src/lib/billing/subscription-sync.ts:96` (Stripe kalemini sku'ya eşleme, `stripePriceId` ile).
- `src/app/api/billing/checkout/route.ts` eklenti kataloğunu okumuyor (`items` → `requestedLines` → `priceLineForTenant`).

**Eklenti yetkisi aboneliğe bağlı:**
- `prisma/schema.prisma:506-516` — `AddOn.tenantId` → `Subscription` ilişkisi (`onDelete: Cascade`). Abonesi olmayan (free) kiracı eklenti satın alamaz; satır yazılamaz.
- `src/lib/billing.ts:181-193` — aktif `AddOn` satırı `grantsModule` üzerinden `allowedModules`'a eklenir ve modülün plan kısıtı silinir. Abonelik durumu (`ACTIVE/TRIALING`) bu döngüde kontrol edilmiyor; iptal akışı eklentileri kapatarak bunu dolaylı olarak sağlıyor (aşağıdaki 4. madde).

**Eklenti iptali tek başına yok:**
- `src/lib/billing/subscription-sync.ts:567-584` — eklenti kalemi Stripe'ta silinince `endedAt` yazılır (senkron yolu).
- `src/lib/billing/subscription-sync.ts:830` — abonelik iptalinde `tx.addOn.updateMany({ where: { tenantId, endedAt: null }, data: { endedAt } })` ile TÜM eklentiler kapanır. Tek eklentiyi kapatan bir uç yok.

**Kalem sırası varsayımı (kart "ters sıra" testi istiyor):**
- `src/lib/billing/subscription-sync.ts:56-70` — plan `items.data[0]`'a göre belirlenmiyor; `prisma.plan.findFirst` ile `stripePriceMonthly/Yearly` eşleşmesi yapılıyor. Plan kimliği sıradan bağımsız.
- `src/lib/billing/subscription-sync.ts:79-93` — eklenti çıkarımı `items.data.slice(1)` kullanıyor: ilk kalem planın olduğu varsayılıyor. Eklenti kalemi ilk sıraya gelirse ilk eklenti yanlışlıkla "plan" kabul edilmez ama **atlanır** (ilk kalem eklenti olsa bile slice(1) onu dışlar). Bu, kart maddesinin doğrulamasında düzeltilmesi gereken bir hata.

**M18 manifest ve yetki tuzağı:**
- `src/modules/m18/manifest.ts:29,66` — `addOnSku: null`, `addonPurchasable: false`, `planTiers: []`.
- `src/lib/modules/state-machine.ts:246-266, 284` — `isUnsoldBeta` `addOnSku === null` koşuluna bağlı; `addOnSku` doldurulursa M18 DEV/PILOT ön izlemesi plan kontrolüne girer ve `planTiers: []` yüzünden kapanır. Kartın "DEV/PILOT erişimi bozulmamalı" hükmü bu yüzden doğrudan tehlikede. Çözüm, `state-machine.ts` ve `tenant-access.ts:113` (`isUnsoldBeta` kullanımı) birlikte ele alınmalı.

## Değişen dosyalar

- `docs/agent-results/NG-623-be-gnd.md` (bu rapor) — yalnız bu dosya.

## Platform beyanı

Platform: **Linux** (WSL Ubuntu-24.04, `/home/aslan/alan/FONBRIDGE-worktrees/ng-623`). Bu iş yalnız okuma/ölçüm yaptı; platforma bağlı kod yolu değişmedi. Windows ve macOS'ta doğrulanmadı (kod değişmedi, koşulamadı → bu iş için gerekmiyor).

## Definition of Done (kart)

- [ ] Satış kapalı: fiyat yok, uç reddediyor — **yapılmadı** (uç yok; karar bekliyor)
- [ ] Eklenti açar, iptal kapatır, veri korunur — **yapılmadı**
- [ ] DEV/PILOT erişimi ve mevcut paketler değişmedi — **yapılmadı** (değişiklik yok, test yazılmadı)
- [ ] Tekrarlı webhook, kalem sırası ve kiracı izolasyonu testli — **yapılmadı**
- [ ] FE sözleşmesi raporda — **yapılmadı**
- [ ] Gate yeşil, PR açık, birleştirilmedi — **yapılmadı** (kod yok; PR açılmadı)
- [x] Platform beyanı — yukarıda

## Riskler

1. **Karar aracı hatası:** `karar_sor` iki denemede de `duplicate key value violates unique constraint "decisions_code_idx"` döndü; `karar_listesi` eşleşen karar göstermedi. Soru sohbete `soru` olarak yazıldı (m-my64jq67-b1e2911a). Kart kararı sisteme düşmedi.
2. **Stripe sıra varsayımı:** `slice(1)` ve `items.data[0]` davranışı Stripe'un kalem sırasına bağlı; sıra değişirse eklenti dışlanır. Düzeltmeden eklenti satışı açılmamalı.
3. **M18 kapsam riski:** `addOnSku` doldurulursa DEV/PILOT erişimi `isUnsoldBeta` kuralıyla birlikte değişir. Test olmadan yapılmamalı.
4. **Sonuç dosyası yolu:** Brief `D:\agentdesk/docs/agent-results/NG-623-be-gnd.md` diyor; kart ve proje (nexagrant) ise repo içindeki `docs/agent-results/NG-623-be-gnd.md` yolunu gösteriyor. Başka projeye yazmamak için rapor repo içine yazıldı.

## Açık sorular

1. **Satın alma/iptal yolu** (karar bekliyor): A (Stripe abonelik kalemi), B (ayrı tek seferlik ödeme) veya C (şimdilik yalnız senkron/okuma). Önerim C; ayrıntı sohbette.
2. **Abonesiz kiracı:** Eklenti yalnız ücretli abonelikle mi alınsın? (Şema bunu zorunlu kılıyor: `AddOn` → `Subscription`.)
3. **Tek eklenti iptali:** Abonelik iptali tüm eklentileri kapatıyor; tek eklenti iptali gerekiyorsa kalem silme yolu tanımlanmalı.

## Sonraki adım

Karar gelince (öneri C):
1. `subscription-sync.ts` kalem sırası düzeltmesi (`slice(1)` yerine `stripePriceId` eşleşmesi) + testler.
2. `addon_m18` kataloğu, fiyat/`stripePriceId` boş (uydurma yok).
3. `isUnsoldBeta` ve DEV/PILOT yetkisinin eklenti sonrasında korunması + `tests/modules/m18-beta-access.test.ts` güncellemesi.
4. Satış kapalı uçları (kodlu red, sağlayıcı çağrısı 0) ve kanıtlı canlı DB testleri (`fabrika_test_ng623`).
5. Gate ve PR (base dev), birleştirme yok.

## Kanıt kayıtları

- Ölçüm kaynakları: `src/lib/billing.ts:181-193`, `src/lib/billing/subscription-sync.ts:56-93, 567-620, 830`, `src/lib/billing/storefront.ts:318-342`, `src/app/api/billing/checkout/route.ts`, `prisma/schema.prisma:370-381, 506-516`, `src/modules/m18/manifest.ts:29, 66`, `src/lib/modules/state-machine.ts:246-284`.
- Karar aracı hatası: `mcp__agentdesk-task__karar_sor` → `RET: duplicate key value violates unique constraint "decisions_code_idx"` (2 deneme).
