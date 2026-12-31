# BILLING.md — Planlar, eklentiler, yetkilendirme, ödeme

> **Rakamların tek kaynağı `src/lib/billing/catalog.ts`'tir.** Bu doküman o
> dosyayı anlatır; ondan farklı bir rakam görürsen doğru olan katalogdur ve bu
> doküman hatalıdır. `Plan` tablosu (`prisma/seed.ts` §2), yetkilendirme
> hesabı (`src/lib/billing.ts`) ve modül manifestolarının `planTiers` alanı da
> aynı dosyadan **türetilir** — hiçbiri elle yazılmaz.

## 1. Katalog

Para birimi **USD**, tutarlar cent (CLAUDE.md kural 9). Aşağıdaki fiyatlar
**liste** fiyatıdır; kampanya indirimi ödeme anında uygulanır (§3).

> **Bütün fiyatlar KDV HARİÇTİR.** KDV, ödeme adımında **alıcının ülkesine**
> göre eklenir (Türkiye %20, Kuveyt %0). Bu tablodaki hiçbir rakam vergi
> içermez; müşterinin kartından çekilen tutar liste fiyatı **artı** o ülkenin
> KDV'sidir. Ayrıntı ve kaynaklar: §1.2. (Patron kararı, 2026-09-08.)

| Plan id | Ad | Aylık liste | Yıllık liste | Aylık eşdeğeri (gösterim) | Koltuk | Çalışma alanı | YZ kredi/ay | Açtığı modüller |
|---|---|---|---|---|---|---|---|---|
| `free` | Discover | — | — | — | 1 | 1 | 10 | M1 (sınırlı), M5 |
| `basic` | Basic | $45,00 | $387,00 | $32,25 | 2 | 1 | 100 | M1 (sınırlı), M2, M3, M5 |
| `pro` | Pro | $87,00 | $747,00 | $62,25 | 6 | 1 | 500 | M1-M6, M8 |
| `ultra` | Ultra | $147,00 | $1.197,00 | $99,75 | 15 | 5 | 2.000 | `ALL_MODULE_IDS` (aşağıdaki nota bakın) |

| Tek seferlik sku | Ad | Liste | İndirim | Ödenen | Kampanya kodu |
|---|---|---|---|---|---|
| `lifetime-ultra` | Ultra Lifetime | $2.576,00 | %50 (sabit) | $1.288,00 | `OMURBOYU20` |

> **Ultra elle yönetilen bir pakettir (K-573060 = A).** `ultra`'nın açtığı
> modüller `src/lib/billing/catalog.ts` içindeki `ALL_MODULE_IDS` sabitidir; bu
> liste modül kayıt defterinden (`src/lib/modules/registry.ts`) **türetilmez**,
> elle tutulur. Registry'de bir modül canlıya alındığında ultra kapsamına
> kendiliğinden girmez: o modülün `ALL_MODULE_IDS`'e eklenip eklenmeyeceği
> bilinçli bir plan kapsamı kararıdır. Bu yüzden ürünün gösterdiği modül sayısı
> (`getModuleCounts()`, "N aktif + M yakında") ile ultra kartındaki modül
> listesi (plan grant'ından, `formatModuleIds`) farklı olabilir; bu bir çelişki
> değildir.

### 1.0 Sayaçlı yetenekler (`PlanGrant.limits`, FO-61)

Plan kartındaki `PlanFeature` (`kind: 'limit'`) satırının `limitKey`'i bu
anahtarlardan birini adlandırır (`PLAN_LIMIT_KEYS`, `src/lib/billing/catalog.ts`).
Rakam yalnız katalogdadır; okuma `partnerSearchGrant(planId, hasM1)` ile.

| `limitKey` | `free` (Discover) | `basic` | `pro` | `ultra` |
|---|---|---|---|---|
| `partner_search_queries_monthly` | 10 / ay | 10 / ay | sınırsız (anahtar yok) | sınırsız (anahtar yok) |
| `partner_search_export` | — | — | — | JSON/CSV dışa aktarma |

- M1'i olmayan bir planda pozitif `partner_search_queries_monthly`, **yalnız
  Partner Search ilan listelerini** (`/api/partner-search/announcements`,
  `/api/organizations/:pic/announcements`) o kadar sorguyla açar; M1'in geri
  kalanı (ortak arama, graf, v1 API) plan yükseltmesi ister. Konu sinyali
  (`/api/topics/:id/partner-signal`, yalnız sayılar) sayaçtan düşmez.
- Ay UTC takvim ayıdır; sayaç `PartnerSearchQuotaUsage` (kiracı × ay), 11. sorgu
  `429 PARTNER_SEARCH_QUOTA_EXCEEDED` + `Retry-After`.
- M1'li planda anahtar yoksa sınırsızdır; M1 eklentisi alan bir Basic kiracı
  Basic'in 10'unu korur (açık soru: `docs/agent-results/TASK-MVCH2R3VSLAJN-be-fb.md`).
- Kamu paketleri (`public-*`) taban planlarının limitlerini devralır.

**`free` satılık bir plan değildir.** Aboneliği olmayan kiracının düştüğü
durumdur: `CATALOG`'da yer almaz (dolayısıyla hiçbir fiyat panelinde
görünmez), ama `Plan` tablosunda satırı vardır çünkü `getEntitlements()`
abonesiz her kiracı için ona düşer.

**FO-41 (F3) paketleme, patron onayı 2026-10-25.** M3 Discover'dan çıktı (Basic
ve üstünde). Discover ve Basic M1'i **sınırlı** açar: ayda 10 ortak araması
(`partnerSearchPerMonth`, sayaç `PartnerSearchQuotaUsage`), salt okunur
(`readOnly`: API anahtarı üretilemez, `/api/v1` kapalı). Sınır tek yerde:
`PlanGrant.moduleLimits` (`src/lib/billing/catalog.ts`, `M1_LIMITED`); bir
eklenti ya da `ModuleState.grandfathered` modülü tam açar. M0 "Yakında"
olduğu sürece Discover/Basic kartında önizleme olarak kalır (erişim vermez).
Discover'da M3'ü açık olan kiracılar `ModuleState.grandfathered` ile M3'ü
korur (migration `module-state-grandfathered.sql`) — ORPHANED'a düşmez.

**TTO Edition (`tto-edition`) satılık değildir** (`purchasable: false`,
`CATALOG`'da fiyat yok, `getAllPlans()` göstermez): M1 (sınırlı) + M4 + M7,
2 koltuk, 1 çalışma alanı, 100 kredi/ay (Basic ile aynı; sözleşme başka
derse orada değişir). Atama yolu ve fiyatı ayrı karar.

**Yıllık fiyat nasıl türetilir:** indirim yıllık toplama **bir kez** uygulanır
ve bir kez yuvarlanır (`YEARLY_DERIVATION`). Aylık eşdeğeri yalnızca gösterim
içindir; ödeme sağlayıcısına asla gönderilmez — gerekçesi katalog dosyasında.

### 1.1 Eklentiler (EUR — yeniden fiyatlandırılmadı)

| Eklenti sku | Ad | Fiyat | Verir |
|---|---|---|---|
| `addon_m6` | Evaluator Lens | €99/ay | M6 |
| `addon_m11` | Full Application | €149/ay | M11 |
| `addon_m7` | TTO Accelerator | €129/ay | M7 |
| `addon_m8_pro` | Consortium Matching Pro | €79/ay | M8 |
| `addon_workspace` | Ek çalışma alanı | €49/ay | +1 çalışma alanı |
| `addon_seat_starter/team/business` | Ek koltuk | €19 / €29 / €39 /ay | +1 koltuk |
| `addon_credits_250` | 250 YZ kredisi | €49 tek seferlik | +250 kredi |

> **Açık karar — `ADDON-USD-1`.** Eklenti kataloğu (`AddOnCatalog`) hâlâ EUR ve
> emekliye ayrılan plan adlarını taşıyor (`addon_seat_team`). Hiçbir satış
> yüzeyinde görünmüyor ve 2026-09-07 itibarıyla `AddOn` tablosunda **0 satır**
> var, bu yüzden kimseyi etkilemiyor. USD'ye çevirmek yeni bir fiyat kararıdır;
> uydurulmadı, karara bırakıldı. Yetkilendirme tarafı çalışmaya devam ediyor:
> `grantsModule` alanları planın üstüne modül eklemeyi sürdürüyor.

**M18 eklentisi — `addon_m18` (NG-623, satış KAPALI).** Patron kararı 27.12.2026:
M18 (müşteri satış hattı) ayrı ücretli eklenti olacak; bu, K-581676 = A'daki
"asla satılmaz" hükmünün yerine geçer. Bugün yalnız sunucu tarafı var (seçenek C):
- `AddOnCatalog` `addon_m18` satırı `grantsModule = 'M18'` taşır; tutar ve
  `stripePriceId` **boş**. Fiyat, para birimi ve hedef kitle kararlaştırılmadı, uydurulmadı.
  Boş Stripe fiyat kimliği yüzünden hiçbir Stripe kalemi bu satıra eşleşmez, `AddOn` satırı yazılmaz.
- Aktif `addon_m18` `AddOn` satırı (ACTIVE abonelik) M18'i ON'da açar; iptal
  (`endedAt`) kapatır, satır kalır. DEV/PILOT önizlemesi eklentiden bağımsız aynen sürer.
- Satın alma ve iptal uçları YOK: bunlar satış yolu kararından sonra (A: Stripe
  abonelik kalemi; B: tek seferlik ödeme) kurulur.
- Abonelik senkronu kalem sırasına bağlı değildir (`extractPlanIdFromSubscription`
  ve `extractAddOnsFromSubscription`, `slice(1)` yok).
- **Planlı iptal (NG-681).** Abonelik iptal için işaretlenince (`cancel_at` ya da
  `cancel_at_period_end`) tarih kiracının canlı `AddOn` satırlarına `cancelAt` olarak yazılır;
  iptal geri alınınca boşalır. `cancelAt` yalnız bilgidir: erişim, Stripe aboneliği bitirip
  `endedAt` yazılana kadar sürer. İki alan da Stripe'ta **aboneliktedir**; dönem sonu
  (`current_period_end`) ise kurulu API sürümünde (`2026-08-26.dahlia`) **kalemdedir**
  (`scheduledCancelAt`, `subscription-sync.ts`). Geç gelen olay hiçbir şeyi değiştirmez (§4.1.2).
- Yalnız eklentiyi dönem sonunda iptal etmek kapsam dışıdır: Stripe'ta tek kalem için böyle bir
  alan yoktur. Satın alma/iptal uçlarıyla birlikte ele alınır.

### 1.2 KDV — alıcının ülkesine göre (patron kararı, 2026-09-08)

Fiyatlar KDV hariçtir ve KDV **alıcının ülkesine** göre eklenir. Bunu tek bir
sunucu ayarı ifade edemez: en fazla bir ülke için doğru olur, geri kalan her ülke
için sessizce yanlıştır. Karardan önce tam olarak öyle bir ayar vardı
(`INVOICE_VAT_RATE`) ve 2026-09-09'da koddan kaldırıldı — aşağıya bakın.

**Oranın tek kaynağı `src/lib/billing/vat-rates.ts`'tir.** Her satır oranın
yanında **kaynağını**, **yürürlük/veri tarihini** ve **rejimini** taşır; kaynağı
olmayan ülke tabloda **yoktur**.

**Oran bilmek, tahsil etmeye karar vermek DEĞİLDİR.** Bu yüzden her satırda bir
`regime` alanı var: `standard` · `reverse_charge` · `exempt` · `unknown`.
**Yalnız `standard` fatura kestirir**; diğer üçü, ülke tabloda olsa bile
tabloda hiç yokmuş gibi davranır (fatura kesilmez + `SystemAlert`).

| Ülke | Oran | Rejim | Tarih | Kaynak |
|---|---|---|---|---|
| TR | %20 | `standard` | 2023-07-10 | Cumhurbaşkanı Kararı 7346 (RG 32241, 2023-07-07) |
| KW | %0 | `standard` | 2018-01-01 | GCC VAT Framework Agreement — Kuveyt uygulamaya koymadı, yürürlükte KDV yok |
| 27 AB üyesi | %17 (LU) – %27 (HU) | `unknown` | veri tarihi 2026-01-26 | Tax Foundation "VAT Rates in Europe" ← EC *Taxes in Europe Database v4*; ayrıca euvat.dev ile bağımsız doğrulandı |

AB üyeleri (patron, 2026-09-08) tabloya **girdi ama `unknown` rejimiyle**:
bugün hiçbirine fatura kesilmiyor. Oranlar, rejim kararı çıktığı gün hafızadan
yeniden türetilmesin diye burada duruyor. **Teknik tuzak: FI %25,5** — oran
alanı tam sayı DEĞİLDİR (tutarlar yine minor unit tam sayı kalır; ondalıklı olan
orandır).

Kaynağı olmayan ülke eklenmez. Ülke eklemek = kaynağı, tarihi ve rejimi olan bir
satır eklemek.

**Bilinmeyen ülke bir cevaptır.** Varsayılan oran yoktur, en yakın komşuya
düşme yoktur. Tabloda olmayan bir ülke "bu satışın vergisini bilmiyoruz"
demektir ve `createInvoiceForPayment` fatura kesmez:
`{ status: 'skipped', reason: 'vat_country_unknown' }` + `SystemAlert`
(`invoice_vat_country_unknown`). Ödeme etkilenmez. Alert iki farklı boşluğu
ayırır, çünkü çözümleri farklıdır: **satır yok** (`country_not_in_table` →
kaynaklı satır ekle) ve **rejim kararı yok** (`regime_not_chargeable` → mali
müşavir hükmü). Zaten tabloda olan bir ülke için "ülkeyi ekle" demek operatörü
daire çizdirir. %20 varsaymak KDV'si olmayan
bir ülkedeki alıcıdan fazla tahsil etmek, %0 varsaymak tahsil edilmemiş bir
vergiyi üstlenmek olurdu — ikisi de mali belgeye uydurma rakam yazmaktır
(ADR-0002'nin kur kuralıyla aynı felsefe).

**Vergi ülkesi `TenantBillingIdentity`'den okunur, `Tenant.country`'den DEĞİL.**
`Tenant.country` kiracının kendi beyanıdır ve hiçbir yerde doğrulanmaz; ona
dayanmak, alıcının bir profil alanını değiştirerek kendi vergisini seçebilmesi
demek olurdu. Fatura kimliği olmayan kiracıya zaten fatura kesilmiyor
(`buyer_identity_missing`).

**Nerede uygulanır:**

| Yüzey | Ne yapar |
|---|---|
| `POST /api/billing/checkout` | Net toplamın üstüne KDV'yi ayrı bir kalem olarak ekler (`src/lib/billing/checkout-tax.ts`); yanıtta `totalMinor` **KDV hariç** kalır, `vatMinor` ve `grossTotalMinor` ayrıca döner |
| `createInvoiceForPayment` | Tahsil edilen tutarı alıcının ülke oranıyla net + KDV'ye ayırır; oran çözülemezse fatura kesmez |
| Fiyat ekranları | `billingPanels.*.vatExclusiveNote` — "Fiyatlar KDV hariçtir…" ibaresi (tr + en) |
| `pnpm efatura:preflight` | KDV bloğu artık env değişkeni değil, satıcının ülkesi için tabloda kaynaklı satır olup olmadığını sorar |

**`INVOICE_VAT_RATE` kaldırıldı** (2026-09-09, TASK-MTTTMECDO7RC8). 2026-09-08
kararıyla hiçbir oranı belirlemez olmuştu; bir süre şemada tutulup preflight
tablosunda **"YOK SAYILIR"** diye raporlandı, ki hâlâ set eden bir kurulum o
sayının çalıştığını sanmasın. Artık şemada, preflight çıktısında, `.env.example`
içinde ve testlerde **hiç yok**: KDV bloğu tek bir ortam değişkeni bile okumaz.
Bir ortam yöneticisinde artık kalmışsa etkisizdir ve silinebilir. Oranı
değiştirmenin tek yolu `src/lib/billing/vat-rates.ts` tablosuna **kaynaklı** bir
satır eklemektir.

**Aritmetik tek yerde:** `vatOnNetMinor` / `grossFromNetMinor`
(`src/lib/money.ts`), minor unit tam sayı, yarım-yukarı yuvarlama. Belge, kayıt
ve fatura paneli aynı fonksiyonu çağırır; bir kuruşluk fark üç ayrı iddia olurdu.

**Açık (mali müşavire sorulacak):** hizmet ihracatı istisnası ve AB B2B tersine
yükümlülük (reverse charge) bu basit "alıcının ülkesi" kuralını değiştirebilir.
Bkz. `docs/agent-results/ADR-0002-geli-tirici-2.md` §6.

### Kredi maliyeti (eylem başına)

| Modül | Eylem | Kredi | Durum |
|---|---|---|---|
| M0 | Çağrı özeti (çağrı detayında YZ özeti; her yerde "taslak / iç ön değerlendirme" etiketli; kiracı ve dil başına saklanır, yeniden okumak ücretsiz, yalnız yeni üretim kredi düşer; NG-47) | 1 | Bekliyor |
| M0 | Çağrı özeti — model çağrısı (ücretsiz; kredi yukarıdaki rezervasyonla düşer, AiUsageLog satırı 0 kredi gösterir; model boş dönerse ya da kayıt yazılamazsa `refund:M0` +1) | 0 | Bekliyor |
| M1 | Profil özeti | 1 | Yayımlandı |
| M2 | Taslak | 1 | Yayımlandı |
| M3 | Kaynak özeti | 1 | Yayımlandı |
| M6 | Değerlendirme | 3 | Yayımlandı |
| M6 | ESR Ayrıştırıcı | 0 | Bekliyor |
| M7 | TTO Hızlandırıcı | 1 | Bekliyor |
| M17 | Interreg ön değerlendirme (kredi, model çağrısından ÖNCE rezerve edilir: kiracı kilidi altında bakiye kontrolü + analiz claim'i + CreditLedger `usage:M17` −3, refId = `<analizKimliği>:<claimMs>`; sonuç yazılamazsa veya koşu ölürse `refund:M17` +3 ile iade edilir; AiUsageLog'daki model çağrı satırları 0 kredi gösterir) | 3 | Bekliyor |
| M17 | Ön değerlendirme — ilk model çağrısı (ücretsiz; kredi yukarıdaki rezervasyonla düşer) | 0 | Bekliyor |
| M17 | Ön değerlendirme — biçim hatası sonrası tek yeniden deneme | 0 | Bekliyor |
| M18 | Kurum zenginleştirme (web sitesinden, en çok 5 sayfa; hiçbir sayfa çekilemezse model çağrılmaz, kredi düşmez; kredi model çağrısından ÖNCE kiracı kilidi altında rezerve edilir: CreditLedger `usage:M18` −1; yanıtta kullanılabilir öneri yoksa ya da çağrı başarısızsa aynı refId ile `refund:M18` +1) | 1 | Yayımlandı (patron onayı: 15.11.2026) |
| M18 | Kurum zenginleştirme — model çağrısı (ücretsiz; kredi yukarıdaki rezervasyonla düşer, AiUsageLog satırı 0 kredi gösterir) | 0 | Bekliyor |
| M18 | Uygunluk ön raporu (kurum × çağrı; iç ön değerlendirme, resmî puan değildir; kredi model çağrısından ÖNCE rezerve edilir: `usage:M18` −2; yanıt boşsa, çağrı başarısızsa ya da TASLAK kaydedilemezse `refund:M18` +2) | 2 | Yayımlandı (patron onayı: 15.11.2026) |
| M18 | Uygunluk ön raporu — model çağrısı (ücretsiz; kredi yukarıdaki rezervasyonla düşer, AiUsageLog satırı 0 kredi gösterir) | 0 | Bekliyor |
| M9 | Brifing (kredi model çağrısından ÖNCE rezerve edilir: `usage:M9` −1; `settle:M9` özet kaydıyla aynı işlemde yazılır; özet kaydedilemezse aynı refId ile `refund:M9` +1; AiUsageLog satırı gerçek kullanımı göstermeye devam eder; NG-692) | 1 | Yayımlandı |
| M10 | Belge | 1 | Yayımlandı |
| M11 | Bölüm | 2 | Yayımlandı |

Kredi bitince YZ özellikleri "satın al" diyaloğu açar; diğer işlevler çalışmaya devam eder.

### Kesilen çağrı (CLAUDE.md kural 5 istisnası, NG-523)

Toplam süre sınırı (`LLM_CALL_TOTAL_MS`, 10 dk) ya da çağıranın son tarihi bir sağlayıcı çağrısını keserse (`src/lib/llm.ts`, `generateCompletion`):

- Rezervasyon iade edilir (`refund:`). Kiracıya kredi düşmez. İade akışı değişmez.
- `AiUsageLog` satırı **yazılmaz**. Bunun yerine `llm-call-cut` SystemAlert (`level: warn`) bırakılır. Uyarının yazılamaması çağıranın sonucunu değiştirmez (en iyi çaba).
- Uyarı `dedupeKey = llm-call-cut:<module>:<purpose>:<UTC saat>` ile saatlik tekilleştirilir (NG-534): yoğun kesintide her çağrı için değil, modül+amaç başına saatte bir satır yazılır. `tenantId` alarma eklenmez; `SystemAlert` kiracı kapsamı dışındadır ve `llm-refund` ile aynı gerekçeyle kiracı kimliği taşımaz.
- **Açık satır birikimi:** tekilleştirme yalnız açık (çözülmemiş) satırı sayar. Kesinti sürerken satır saatte bir birikir: modül+amaç çifti başına günde ≈24 satır. Sınırsız değildir, ama her kesilen çağrıya bir satır da değildir.
- **Sağlayıcı ve model anahtarda değildir (NG-534 Ö-2):** bir satır, kendi saat penceresinde ilk kesilen çağrının `meta.provider` ve `meta.model` değerini taşır. Aynı saatte başka bir sağlayıcının kesilmesi aynı satıra katlanır ve `repeatCount` artar; satırdaki sağlayıcı o saatteki tek sağlayıcı olmayabilir. Sağlayıcı bazlı sayım gerekirse `AiUsageLog`'a değil, uyarı kaynağına bakın.
- **Kapsam notu (NG-534 Ö-3):** dedupe `recordAlert` düzeyinde canlı Postgres'te ölçülür (`tests/llm-call-cut-dedupe.live.test.ts`). Cut yolunun (`generateCompletion` → `alertCutCall`) doğru anahtarı üretmesi birim testte ölçülür (`src/lib/llm.total-limit.test.ts`); cut yolunun canlı DB'de uçtan uca koşturulması bu işte yapılmadı.
- Gerekçe: kesilen çağrıya kullanım bilgisi dönmediği için satırın token değeri tahmin olurdu. 0 kredili satır da `countAiThisMonth` üzerinden aylık NexaGrant kotasını tüketirdi; NG-271 sözleşmesi zaman aşımına uğrayan çağrının yerini geri vermesidir. Patron kararı (10.12.2026): seçenek A.
- **Açık risk:** sağlayıcı kesilen çağrıda token faturalamış olabilir; bu maliyet `AiUsageLog`'da görünmez, yalnız `llm-call-cut` uyarısıyla izlenir. Maliyeti kayda geçirmenin yolu (token tahmini ya da sağlayıcı tarafı kullanım raporu) ayrı bir iştir.

## 2. Yetkilendirme hesabı

```
entitlements(tenant) = PLAN_GRANTS[plan]
  + Σ activeAddOns.grants
  + { seats: plan.seats + sub.seatsExtra, workspaces: plan.workspaces + sub.workspacesExtra }
allowedModules = plan.moduleIds ∪ addOns.grantsModule
```

- Plan tarafı aboneliğin işaret ettiği `Subscription.planVersionId`'den (yayınlanmış
  `PlanVersion`) okunur (`src/lib/billing/entitlement-source.ts`). Sütun `NULL` ise
  (eski satırlar) veya geçersiz bir işaretçiyse derlenmiş `PLAN_GRANTS` kataloğu
  cevaplar — geriye dönük kırılma olmaz (`src/lib/billing.ts`).
- Emekliye ayrılmış bir plan id'si (`team`, `business`…) hâlâ bir abonelikte
  duruyorsa `resolvePlanId()` onu karşılığına çevirir; kiracı kilitlenmez.
- `canEnable(module)`: `module ∈ manifest.planTiers` **ve** bağımlılıklar
  `ON|PILOT`. `planTiers` her manifestoda `plansGrantingModule('M6')` ile
  katalogdan türetilir — ikinci bir liste yoktur.
- Plan düşürme: kapsam dışı kalan modüller `OFF` (kademeli), veri korunur.
- Plan yükseltme: yeni modüller otomatik `ON` **değil**, `PILOT` olur; sahibe
  "aç" önerisi gösterilir (bilinçli açma ilkesi).

## 3. Kampanya kademeleri ve operasyon notu

Kademeler `DISCOUNT_TIERS`'te tanımlıdır; bir kupon kodu kampanyayı **adlandırır**,
oranını belirlemez.

| Kod | İndirim | Sıra | Kümülatif abone eşiği |
|---|---|---|---|
| `ILK5` | %70 | 1 | 5 |
| `SONRAKI10` | %60 | 2 | 15 |
| `LANSMAN50` | %50 | 3 | 35 |
| `KURUCU40` | %40 | 4 | 85 |
| `GROWTH30` | %30 | 5 | 185 |
| `SCALE20` | %20 | 6 | 385 |
| `PROMO10` | %10 | 7 | 885 |
| `NONE` | %0 | — | liste fiyatı |

> ### ⚙️ Operasyon notu — kampanyayı açmak bir deploy adımıdır
>
> - Aktif kademe **sunucudan** gelir: `BILLING_ACTIVE_TIER` çevre değişkeni
>   (`src/lib/billing/active-tier.ts`). Tarayıcının gönderdiği oran hiçbir
>   zaman fiyat belirlemez.
> - **Değişken set edilmemişse indirim YOKTUR** (liste fiyatı). Bu bilinçli bir
>   karardır (patron, 2026-09-07): unutulmuş bir değişkenin ürünü %70 indirimle
>   satması sessiz bir kayıptır, başlamamış bir kampanya ise fiyat sayfasını
>   açan herkesin gördüğü bir şeydir. Değişken boşken süreç başına bir kez uyarı
>   loglanır.
> - Kampanyayı açmak: `BILLING_ACTIVE_TIER=ILK5`. Kapatmak: değişkeni sil veya
>   `NONE` yap. **İkisi de dağıtım gerektirir** — çalışan süreç değişkeni bir
>   kez okur.
> - Tanınmayan bir kod (ör. `BILLING_ACTIVE_TIER=50%`) sessizce kabul edilmez:
>   varsayılana düşer ve uyarı loglar.
> - Kademe kodları **katalogdadır**; koda yeni bir oran yazmak yerine oradaki
>   listeye kademe eklenir.
> - Abone sayısına göre otomatik kademe **bugün çalışmıyor**: `Subscription`
>   tablosu tohum/demo kiracıyı ödeyen müşteriden ayırt edemiyor. Gerekçe ve
>   geçiş yolu `active-tier.ts` başlığında.

## 4. Ödeme sağlayıcıları

### 4.1 Stripe (MVP)

- Ürünler/fiyatlar Stripe'ta; id'ler `Plan.stripePrice*` ve `AddOnCatalog.stripePriceId`.
- Checkout Session (mode=subscription) → webhook `checkout.session.completed`,
  `customer.subscription.updated|deleted`, `invoice.payment_failed` →
  `Subscription`, `AddOn`, `CreditLedger(monthly_grant)`.
- Tutar **daima** `priceLine()` + `getActiveTier()` ile sunucuda hesaplanır;
  istek yalnızca *hangi* planı söyleyebilir, *ne kadar* olduğunu söyleyemez.
- Stripe Customer Portal: kart, fatura, iptal.
- Vergi: Stripe Tax. Türkiye e-fatura entegrasyonu faz 2 — **canlı değil**; doldurulacak
  ortam değişkenleri tek tabloda: `docs/EFATURA_SETUP.md`.

#### 4.1.1 Fiyat kilidi — "katıldığın fiyat seninle kalır" (TASK-MTR882HVZ8BG7)

Pricing sayfasının vaadi: bir kiracı hangi kampanyada abone olduysa, o oranı
kampanya bitse de korur (`src/lib/billing/price-lock.ts`). Kilit
`Subscription`'da beş sütun: `lockedTierCode`, `lockedPercentOff`,
`lockedAmountMinor`, `lockedCurrency`, `priceLockedAt`.

- **Ne kilitleniyor:** *yüzde*, mutlak tutar değil. `lockedAmountMinor` yalnız
  kanıt/denetim amaçlı — "o gün gerçekten ne tahsil edildi" — bir sonraki
  fiyat teklifini o rakamdan değil, kilitli yüzdeyi **o anki** katalog liste
  fiyatına uygulayarak hesaplar (`effectiveTier()` → `priceLine()`). Bu
  bilinçli: yüzde, plan değişince de (yükselt/düşür) taşınabilsin diye
  (`price-lock.test.ts` → "carries the rate across an upgrade and a
  downgrade"). Katalog liste fiyatları (`catalog.ts`'teki `PLANS`) bugüne
  kadar hiç değişmedi; değişirse bu, yeni bir fiyat kararıdır ve o zaman
  kilitli kiracıların yüzdesi yeni liste fiyatına uygulanır — "kilitli %70"
  demek "sabit $26,10 sonsuza dek" değil, "liste fiyatının %70 indirimlisi
  sonsuza dek" demektir.
- **Yazılma anı:** yalnız ilk aktivasyonda ve iptalden sonra yeniden
  aktivasyonda (`priceLockOnActivation`). Aradaki her olay (plan değişikliği,
  yenileme) sütunlara dokunmaz — kilit varsa karar her zaman `keep`.
- **Yenilemede ne olur — kanıtlı:** Bu depoda bir "aboneliği yenilerken yeniden
  fiyatlandır" kod yolu **yok**. `syncStripeSubscription`, Stripe'ın
  `customer.subscription.updated` webhook'unda (yenileme de bunu tetikler)
  çalışan tek fonksiyondur ve hiçbir yerde `stripe.subscriptions.update`
  çağırmaz (`grep -rn "subscriptions\.update" src` → 0 sonuç) — yalnız DB'yi
  Stripe'ın söylediğiyle senkron eder. Asıl tahsilat, checkout anında
  `price_data.unit_amount` ile yaratılan ve aboneliğe kalıcı olarak bağlanan
  Stripe fiyat nesnesinden gelir (`src/app/api/billing/checkout/route.ts`);
  o tutar da `priceLine(line, effectiveTier(lock, shopfrontTier))`'dan gelir
  (aynı dosya, `lockedRateFor()`). Yani "yenilemede ne ödenir" sorusunun
  cevabı, checkout anında **bir kez** bu iki fonksiyonla karara bağlanır,
  sonrası Stripe'ın kendi tekrarlayan faturalama motorudur — ne bizim kodumuz
  ne de bir cron o tutara sonradan dokunur. Testler:
  `subscription-sync.test.ts` → "does not touch the lock when a later event
  arrives under a worse campaign"; `price-lock.test.ts` → "renewal quoting —
  effectiveTier() feeding priceLine(), not a catalogue refresh".
- **İptal:** kilit temizlenir (`clearedPriceLock()`) — yeniden abone olmak
  o günkü kampanyaya yeniden katılmaktır.
- **Bilinen görünürlük açığı — `RENEWAL-UI-1`:** `Subscription.currentPeriodEnd`
  DB'de tutulur ama hiçbir ekranda okunmaz (`grep -rn currentPeriodEnd src`).
  Faturalandırma ayarları sayfası (`settings/billing/page.tsx`) kiracının
  kilitli/güncel oranıyla fiyat tablosunu gösterir ama "bir sonraki
  yenilemede *şu tarihte şu kadar* ödeyeceksin" biçiminde tek bir cümle
  yoktur. Yeni bir ekran açılmadı; bu satır bulguyu kayda geçirir.

#### 4.1.2 Hangi Stripe olayı sayılır (NG-691)

Kiracının tek `Subscription` satırı vardır; sahibi `providerSubId`'deki aboneliktir.
Stripe sırasız teslim eder ve kiracının birden çok aboneliği olabilir. Kurallar
(`subscription-sync.ts`, `stripe-current-subscription.ts`):

- **Satırın kendi aboneliği:** aynı saniyenin olayı dışında Stripe okunmaz. Satır `CANCELED` ise güncelleme yok sayılır
  (Stripe biten aboneliği aynı kimlikle açmaz). Daha yeni bir olay işlendiyse
  (`StripeEventLog.eventCreatedAt`) geç gelen güncelleme plan, eklenti, modül ve `cancelAt`'i değiştirmez.
- **Aynı saniyenin iki olayı (NG-699):** hangisinin yeni olduğu damgadan anlaşılmaz. İkincisi gelince
  abonelik Stripe'tan okunur ve güncel hali yazılır.
- **Başka bir abonelik:** ikisi de Stripe'tan okunur. Satırın aboneliği bittiyse, ilk ödemesi hiç
  alınmadıysa ya da Stripe'ta yoksa, bitmemiş olan satırı devralır. Satırın aboneliği sürüyorsa yalnız
  daha sonra açılmış ve `active`/`trialing` olan devralır. Devralmada olayın içeriği değil Stripe'taki
  güncel hali yazılır.
- **Silme olayı:** satır başka ve süren bir aboneliğinse yok sayılır. Satırın aboneliği bitti ama
  kiracının bilinen başka bir aboneliği sürüyorsa (`active`, `trialing`, `past_due`; denetim kaydındaki
  en yeni 10 abonelik okunur) kiracı ücretsiz plana düşmez, hemen o aboneliğe geçer; kredi verilmez (NG-699).
- **Süren abonelik varken plan satılmaz (NG-699):** her satış yeni bir abonelik açar, eskisini bitiren bir
  çağrı yoktur. Satırda sağlayıcı kimliği olan bir Stripe ya da iyzico aboneliği varsa ve `CANCELED` değilse
  (`TRIALING`, `PAST_DUE`, `PAUSED` ve dönem sonunda bitecek olan dahil) checkout, Stripe'a gitmeden 403
  `SUBSCRIPTION_RUNNING` döner (`subscription-owner.ts` `planSaleBlocker`). Ücretsiz plan, biten abonelik ve
  arkasında abonelik olmayan deneme satın alabilir; tek seferlik lisans satışı etkilenmez. Plan değişikliği
  uygulamada yoktur (NG-711). `incomplete_expired` bu yüzden `CANCELED` yazılır: hiç ödenmemiş ve kalıcı bitmiştir.
- **Kalan sınır (NG-699):** ret, satırı okur; satır ancak ilk ödemenin webhook'uyla yazılır. İki ödeme sayfası
  ilk ödeme işlenmeden açılırsa ikisi de ödenebilir. O zaman aşağıdaki uyarı çıkar, ikinci aboneliğe ilk kredi verilmez.
- **İki süren abonelik (NG-699):** ikisi de tahsil edilir. `SystemAlert` (`TWO_SUBSCRIPTIONS`, yalnız iki
  Stripe kimliği) açılır; hangisinin iptal ve iade edileceği kişinin kararıdır.
- **İlk kredi (NG-699):** bir aboneliğe yalnız ilk kez `active` olduğunda verilir. `past_due` → `active`
  dönüşü kredi vermez; sonraki ayları `credits-monthly-grant` işi verir.
- Yok sayılan olay 200 alır, `Stripe subscription event ignored` uyarısı yazılır, `StripeEventLog`'a girmez.
- **Stripe okunamazsa** (okuma başına 8 sn, bir teslimdeki bütün okumalar için 10 sn; SDK içi deneme
  yok) hiçbir şey yazılmaz, webhook 500 döner, Stripe olayı yeniden teslim eder.

#### 4.1.3 Ödeme hangi kiracıya ve hangi plana yazılır (NG-696)

Checkout ile webhook arasındaki sözleşme tek dosyadadır: `src/lib/billing/stripe-metadata.ts`.

- Checkout, kiracıyı, planı ve planın birim fiyatını **aboneliğe** yazar
  (`subscription_data.metadata.tenantId`, `planId`, `planAmountMinor`, `planCurrency`).
  Stripe, Session `metadata`'sını aboneliğe kopyalamaz. Tek seferlik lisansta bu alan gönderilmez.
- Webhook kiracıyı yalnız aboneliğin `metadata.tenantId` alanından okur; `description` okunmaz.
- `checkout.session.completed`: Session'daki `metadata.tenantId` ve `client_reference_id`, aboneliktekiyle
  aynı olmalıdır. Farklıysa hiçbir şey yazılmaz, webhook 500 döner ve
  `SystemAlert` (`TENANT_MISMATCH`, yalnız Stripe abonelik kimliği) açılır. Kurtarma: aboneliğin
  metadata'sı Stripe'ta düzeltilir; Stripe olayı yeniden teslim edince ödeme işlenir.
- Abonelik kiracı taşımıyorsa ya da kiracı bizde yoksa her abonelik ve fatura olayı 500 döner ve
  abonelik başına tek `SystemAlert` (`TENANT_MISSING`) açılır (NG-699). Kurtarma aynıdır.
- Satırı devralan abonelik (§4.1.2) Stripe'taki güncel halinde de aynı kiracıyı taşımalıdır.
- **Plan:** kalemin fiyatı bir `Plan.stripePrice*` ile eşleşiyorsa o plan (Stripe'ta sonradan plan
  değiştirilmiştir), değilse checkout'un yazdığı `planId`, o da yoksa `free`. Checkout `price_data`
  kullandığı için her satışın fiyat kimliği yenidir ve hiçbir satırla eşleşmez.
- **Plan kalemi (`planItem`, NG-699):** KDV ayrı kalemdir ve Stripe sıra garantisi vermez. Sırayla: katalog
  fiyatlı kalem, checkout'un yazdığı tutardaki kalem, en pahalı kalem. `currentPeriodEnd`,
  `billingInterval` ve kilitlenen fiyat bu kalemden okunur; faturanın açıklaması en yüksek tutarlı satırdan.
- **Bilinmeyen fiyat (NG-699):** Stripe'ta fiyat, katalogda olmayan ve satılandan farklı bir tutara
  çevrilirse plan değişmez, `SystemAlert` (`PLAN_PRICE_UNKNOWN`) açılır. NG-699'dan önceki satışta
  tutar notu yoktur; orada bu uyarı üretilemez.
- Bir ödemede plan tek başına ve bir adet satılır; ikinci bir plan, lisans ya da adet varsa checkout 400
  döner. Adedin Stripe panelinden artırılması denetlenmez.
- Faturanın aboneliği `parent.subscription_details.subscription` alanındadır; eski API sürümündeki
  `subscription` de okunur. Kiracısı bulunamayan fatura 500 döner, sessizce atlanmaz.

### 4.2 iyzico (faz 2, TL) — fiyatları bayat

Aynı `Subscription.provider='iyzico'`; TL liste `src/lib/iyzico.ts`
`TRY_PLAN_PRICES` içinde, kuruş cinsinden.

**Bildirim satıra ne zaman yazılır (NG-699).** Satış bugün kapalıdır (`createIyzicoCheckout`'un
çağıranı yok); kurallar açılmadan önce hazırdır:

- Süren bir Stripe aboneliğinin, ücretsiz pilotun ve iç planın satırı ezilmez. Hiçbir şey yazılmaz;
  `SystemAlert` (`STRIPE_PROTECTED`, `PILOT_PROTECTED`, `INTERNAL_PLAN_PROTECTED`) açılır, çünkü para alınmıştır.
- Bir ödeme bir kez işlenir (`paymentId`); aynı ödeme başka referans koduyla gelirse sonuç `duplicate`.
- Daha yeni `iyziEventTime`'lı bir bildirim işlendiyse eskisi plan ve kredi değiştirmez (`late`); ödeme
  denetim kaydı ve fatura yine yazılır. `iyziEventTime` iyzico imzasının kapsamında değildir ve
  gelmeyebilir; gelmezse sıra denetlenemez.
- Açık kalan: satış açılmadan önce `iyziEventTime`'ın biçimi iyzico test ortamında doğrulanmalıdır.

> ### ⚠️ Açık karar — `TRY-FX-1`: TL fiyatlarının kuru yok
>
> TL tutarlar, emekliye ayrılan EUR merdiveninden **elle yazılmış, tarihsiz,
> ~31,4 TRY/EUR** bir kurla türetilmişti. TASK-MTR6QIE05ZKNH bu satırları
> yaşayan plan id'lerine taşıdı ama **tutarları yeniden türetmedi**: USD/TRY
> kuru belirlemek bir fiyat kararıdır, bir refactor değil.
>
> Ölçüm — tutarların katalog USD liste fiyatına oranı:
>
> | Plan | TL aylık | USD aylık | İma edilen kur |
> |---|---|---|---|
> | `basic` | ₺1.850 | $45 | 41,1 TRY/USD |
> | `pro` | ₺7.850 | $87 | 90,2 TRY/USD |
> | `ultra` | ₺18.900 | $147 | 128,6 TRY/USD |
>
> Tek bir para çifti için üç ayrı kur, aralarında **3,1 kat** fark var; gerçek
> kur ne çıkarsa çıksın en az ikisi yanlış. `ultra` planındaki bir TL alıcısı,
> aynı planı kartla alan birinin yaklaşık üç katını öder.
>
> Risk bugün **teorik**: iyzico faz 2 ve 2026-09-07 itibarıyla her
> `Subscription` satırının sağlayıcısı `stripe`. Ama sağlayıcı açılmadan önce
> fiyatlar yeniden belirlenmelidir. Ayrıca **TL akışına kampanya indirimi
> uygulanmıyor** — kart alıcısı indirimli, TL alıcısı liste fiyatı öder; bu da
> aynı kararın parçasıdır.
>
> `enterprise` planının kendi TL satırı vardı (₺45.000/ay); artık `ultra`'ya
> eşleniyor ve `business`'tan gelen **düşük** tutar korunuyor — bir geçiş
> kimsenin fiyatını yükseltmemelidir.

## 5. Hizmet paketleri ve başarı primi

- Hizmetler `ServiceOrder` (faz 2) ile takip edilir; ödeme Stripe fatura ya da havale.
- Başarı primi: sözleşmede "AB hibesinden ödenmez, uygun maliyet değildir"
  maddesi; hesaplama kademeli (örn. ilk €500 K %5, sonrası %3, tavan €40 K);
  fatura hibe sözleşmesi imzalandığında.
- Uyum notu: EIC Board danışman kılavuzu — başarı primi uygun maliyet değildir.

## 6. API (v1.3)

- Pazar yeri (ilan, sipariş, komisyon, Stripe Connect) kaldırıldı — ADR-0005.
- `ApiKey` (tenant, scope, rate limit) → `/api/v1/partners/*`, €299/ay 10.000
  çağrı; aşımda 429 + üst paket önerisi. *(Bu iki rakam da `ADDON-USD-1`
  kapsamında EUR kaldı.)*

## 7. Raporlama

Yönetici: MRR, ARPA, churn, kredi tüketimi, eklenti oranı (PostHog + Stripe).
Kiracı: fatura geçmişi, kredi geçmişi, koltuk kullanımı.

## 8. Beta → ücretli geçiş (E11 kohortu)

Beta tasarım ortaklarının geçiş koşulları tek kaynakta:
[`src/lib/beta/pricing-transition.ts`](../src/lib/beta/pricing-transition.ts).

Kademe harcamaya değil **katılıma** bağlıdır (sync katılımı + en az bir teklifin
G2'ye ulaşması): `founding` %40 / 12 ay + 24 ay fiyat kilidi · `contributor`
%25 / 12 ay + 12 ay kilit · `alumni` %15 / 6 ay, kilit yok. Kilit bitince artış
12 ayda en çok %20 ve 60 gün önceden yazılı bildirim.

> **Dikkat:** oradaki `CATALOGUE_LIST_CENTS` **dondurulmuş EUR** merdivenidir —
> E11 ortaklarına gösterilen fiyatlar ve yüzdeler o rakamların üzerine
> verilmiştir. Bu doküman §1'deki USD kataloğuyla karıştırılmamalıdır; ikisi
> farklı şeylerdir, çelişki değildir. **Açık karar — `BETA-USD-1`:** kohortun
> GA'da hangi USD planına, hangi indirimle geçeceği kararlaştırılmadı.

Kuralın tamamı ve örnek teklif tablosu: [`E11-PRICING-FEEDBACK.md`](./E11-PRICING-FEEDBACK.md) §11.

## 9. EUR merdiveninin emekliye ayrılması (TASK-MTR6QIE05ZKNH)

2026-09-07'ye kadar ürün iki plan merdiveni tanıyordu: müşteriye gösterilen ve
tahsil edilen USD merdiveni, ve modül/koltuk/kredi yetkilerini gerçekten
belirleyen iç EUR merdiveni (`free/starter/team/business/enterprise`). Yani
**yetkilendirme, müşterinin satın aldığı şeyi tanımıyordu.** Patron kararı:
satış tarafı kazanır.

### Eşleme tablosu

| Emekli EUR planı | Yeni USD planı | Gerekçe |
|---|---|---|
| `free` | `free` (korundu) | Satılık bir plan değil, aboneliksiz kiracının düştüğü durum. Karşılığı yok, davranışı korumak için satırı kaldı. |
| `starter` (€59) | `basic` ($45) | Giriş seviyesi ücretli plan → giriş seviyesi ücretli plan. Modül kümesi birebir aynı (M2, M3, M5). |
| `team` (€249) | `pro` ($87) | Orta plan → orta plan. Modül kümesi birebir aynı (M1–M5, M8). |
| `business` (€599) | `ultra` ($147) | `ultra`, `business`'ın üst kümesidir (üstüne M7 açar). Kayıp yok, kazanç var. |
| `enterprise` (≥€1.500) | `ultra` ($147) | `ALL_MODULE_IDS` (`src/lib/billing/catalog.ts`) listesinin tamamını açan tek plan `ultra`. Bu liste elle tutulur, registry'deki canlı modüllerden türetilmez (§1 notu, K-573060); yeni canlı modül ultra'ya ancak bilinçli bir kararla eklenir. Koltuk/çalışma alanı farkı aşağıda korunur. |

Eşleme **fiyat eşliğine göre değil, yetenek eşliğine göre** yapıldı: USD
merdiveni bütünüyle eski `team` fiyatının altında, dolayısıyla fiyat eşleştirmek
imkânsızdı. Kural şuydu: **hiçbir kiracıdan hiçbir yetenek geri alınmayacak.**

- Her hedef plan, kaynağın modüllerinin üst kümesini açar
  (`catalog.test.ts` → "never takes a module away from a migrated subscription").
- Kaynak plan hedeften **fazla koltuk/çalışma alanı** veriyorsa (yalnız
  `enterprise`: 999/999 → 15/5), fark kiracıyı küçültmek yerine
  `Subscription.seatsExtra` / `workspacesExtra` üzerine taşınır. Migration bunu
  satırı taşımadan **önce** yapar; sonrasında nereden geldiği bilinemezdi.
- Migration, eşlenmemiş bir plana bağlı abonelik kalmışsa eski satırları
  silmeyi **reddeder** (`RAISE EXCEPTION`) — `Subscription.planId`'de yabancı
  anahtar yok, tek koruma bu.

Migration: `prisma/migrations/retire-eur-plan-ladder.sql`
(geri alma: `.down.sql`; çok-bire eşleme birebir tersine çevrilemez — her
`ultra` geri dönüşte `business` olur, yani ikisinin düşüğü, gerekçesi dosyada).

### Bu geçişte açılan kartlar

| Kart | Konu |
|---|---|
| `TRY-FX-1` | TL fiyatlarının kuru yok, indirim de uygulanmıyor (§4.2) |
| `ADDON-USD-1` | Eklenti kataloğu EUR ve eski plan adlarını taşıyor (§1.1) |
| `BETA-USD-1` | E11 kohortunun GA'da hangi USD planına geçeceği belirsiz (§8) |
| `PLAN-DEFAULT-1` | ~~Modül ayarları sayfası, aboneliği olmayan kiracıya orta planı (`pro`) varsayıyor~~ — **kapandı (TASK-MUMH6W5I1W9WC, 29.09.2026):** sayfa ve eylem planı/modülleri `getEntitlements` ile okuyor (`settings/modules/plan-view.ts`); aboneliksiz kiracı `free` (Discover) görür |

## 10. NexaGrant planları (NG-57)

NexaGrant'ın kendi plan kataloğu Fabrika merdiveninden (§1) ayrıdır (K-584182 = A). Tablolar ve deneme akışı için bkz. `docs/DATA_MODEL.md` §33; matrisin tek yazıldığı yer `prisma/seed-data/nexagrant-catalog.ts`.

| Plan | id | Satılır mı | Kapsam (S1) |
|---|---|---|---|
| Ücretsiz Kontrol | `ng-free` | hayır (fallback) | kurum profili; uygunluk kontrolü ayda 3; çağrı listesi (ekran, sınırsız, NG-657); 1 koltuk* |
| Temel | `ng-basic` | evet | + Dış API: çağrı listesi (`/api/v1/calls`), sınırsız uygunluk, TRL, başvur/vazgeç kararı, bülten; 2 koltuk |
| Profesyonel | `ng-pro` | evet | + partner arama, outreach, benzer projeler; 5 koltuk; YZ yazım ayda 50 |
| Kurumsal | `ng-enterprise` | hayır (S2, ön kayıt) | Profesyonel kapsamı; sınırsız koltuk; YZ ayda 300 |

\* Ücretsiz Kontrol'ün koltuk sayısı 06'da yazmıyor; NG-57'de 1 seçildi (açık nokta).

- **Deneme:** 14 gün Profesyonel; kurum tipi `MUNICIPALITY` ise 30 gün. Kart istenmez. Bitince Ücretsiz Kontrol'e düşer (K-584180 = A).
- **İki plan kaydı, tek kapı (NG-639):** Her kiracı kayıtta deneme satırı (`NgSubscription`) alır. Deneme bitince kapı, §1 merdivenindeki canlı plana (`getEntitlements`: Stripe, sözleşme, pilot ya da dahili atama) da bakar: platform planından gelen çağrı arama ve Dış API (`call_api`) Basic ve üstünde; ortak arama ve benzer projeler M1'i tam veren planda (Pro ve üstü ya da M1 eklentisi) açıktır. Sınırlı M1 (Discover, Basic, TTO Edition) bunları açmaz. Kural `src/lib/billing/nexagrant/platform-features.ts`'te. Aylık YZ yazım sayacı da canlı planda (Basic ve üstü) uygulanmaz; orada sınır planın aylık kredisidir. Koltuk sayacı bu kuralın dışındadır.
- **Çağrı listesi ekranı ve Dış API ayrımı (NG-657):** Ekrandaki çağrı listesi (`/api/cagrilar`, özellik `call_search`) her katmanda açık, Ücretsiz Kontrol dahil. Dış API'nin çağrı listesi (`/api/v1/calls` ve API anahtarı, özellik `call_api`) yalnızca ücretli katmanlarda açık; Ücretsiz Kontrol'de kapalı kalır. Ortak arama ve benzer projeler bu değişiklikten etkilenmez. Platform planı (`platform-features.ts`) `call_api`'yi `call_search` ile aynı kuralla (Discover dışındaki canlı plan) açar. Fiyat ve kredi değişmedi.
- **Uygunluk kontrolü (NG-629):** Ücretsizde ayda 3, ücretli planlarda sınırsız (patron kararı). Sıra: NexaGrant planı sınırsızsa sınırsız; değilse §1'deki canlı ücretli plan sınırsız açar; ikisi de yoksa (NexaGrant satırı olmayan Discover dahil) `ng-free` katalog sayısı geçer. Ay İstanbul saatiyle döner. Hak bitince `POST /api/m0/open-calls/check` 403 `NG_PLAN_LIMIT_REACHED` ile `allowance {limit, used, remaining, renewsAt}` döner. M0 "Yakında" olduğu sürece rota kapalıdır (`COMING_SOON`).
- **Fiyat:** Hücreler TRY ve EUR, yıllık ve aylık olarak açıldı (K-584156 = A). **Tutar yok:** NG-57 kartı tutar üretmiyor, tutarlar mali müşavir onayını bekliyor. Tutarı NULL olan hücre satın alınamaz.
- **Kararlaştırılmayanlar:** Para birimi seçim kuralı (NG-244 §3) ve TL ödeme sağlayıcısı (§3.3). Ödeme entegrasyonu NG-57 kapsamında değil.
- **Başarı primi** bu katalogda yer almaz ve uygun maliyet olarak modellenmez (§5).
