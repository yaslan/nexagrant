---
tip: spike
hüküm: Kısmen bitti — adım 1 (keşif) tamamlandı; şema/veri kaynağı kararı lidere soruldu, kod değişikliği yapılmadı.
platform: Linux (WSL Ubuntu-24.04) — yalnız okuma/keşif; kod yolu platforma bağlı değil. Tarayıcı/e2e koşulmadı (değişiklik yok).
kod: NG-465
---

# NG-465 · Kanıtlarda kurum tipi (adım 1: keşif)

**Kart:** TASK-MXCEPR4ZB8S39 · **Dal:** task/ng-465 (dev'den, `46c4deb21`) · **Worktree:** `/home/aslan/alan/.agentspace/worktrees/nexagrant/be-gnd-ng465`

## Ne yapıldı

Kart adım 1'i istiyor: Evidence ve TopicStat verisinde kurum tipi var mı, yoksa nereden türetilebilir? Büyük bir şema değişikliğinden önce lidere sorulacak. Yalnız okuma yapıldı; kod, şema, migration ve test değişmedi.

## Bulgular

### 1. Evidence (`prisma/schema.prisma`, `model Evidence`)
- **Kurum tipi alanı YOK.** Alanlar: `kind`, `category`, `issuingAuthority` (serbest metin: TSE, İTO, TÜRKAK…), `documentNumber`, `tags`, `extractedFields` (JSON).
- Evidence `tenantId` ile kiracıya aittir. Yani kayıt başına bir "kurum" değil, sahibi olan kiracının kendi belgeleri vardır.
- `issuingAuthority` kurum tipi değildir: düzenleyen kuruluşun adını serbest metin olarak tutar, sınıflandırılmamıştır.

### 2. Kiracı (Tenant) düzeyinde kurum tipi VAR
- `model Tenant` → `orgType OrgType @default(SME)`.
- `enum OrgType`: `SME, LARGE, UNIVERSITY, RESEARCH, PUBLIC, NGO, CONSULTANCY, CLUSTER, MUNICIPALITY`.
- Bu, kullanıcının kurum tipidir ("kullanıcının kurum tipine uyanlar öne çıksın" için kullanılabilir). Ancak kiracı başına sabittir; kanıt kaydına göre gruplamak için bir anlamı yoktur.

### 3. TopicStat (`model TopicStat`, K3 Horizon Dashboard içe aktarımı)
- `orgType String?` alanı VAR. Kaynak: `src/lib/k3-topic-stats/horizonDashboard.ts` (içe aktarılan CSV/tablo sütunu, `parseOrgType`). Kayıt `topicPrefix + country + orgType` anahtarıyla tutulur; `proposals`, `funded`, `successRate` oranları bu kayıtlardan gelir.
- Bu veri **konu başına istatistik**tir (ör. "HORIZON-CL5… / KOBİ: başarı oranı"). Kanıt (Evidence) kaydı değildir.
- Kural 7 açısından uygun kaynaktır: kurum tipine göre oran göstermek için TopicStat kaydına bağlanabilir.

### 4. Türetme kaynağı: M1 partner-search (`src/modules/m1/server/partner-search/ingestor.ts`, `orgTypeFor`)
- Portal'ın `organisationType` metninden (CORDIS/Funding & Tenders benzeri) `HES | REC | PRC | PUB | OTH` kodu türetilir: "private" → PRC (şirket), "higher/secondary education" → HES, "research" → REC, "public" → PUB, diğer → OTH.
- Bu, kart önerisindeki "CORDIS katılımcı türü" ile aynı mantıktadır ve kod içinde zaten vardır. Ancak M1 kapsamındadır; kart "kanıt modülü" dışına (M1) dokunmayı yasaklar. Eşleme fonksiyonu yeniden kullanılabilir, kopyalanmamalıdır.

## Değerlendirme

| Soru | Cevap |
|---|---|
| Evidence'da kurum tipi var mı? | Hayır. |
| TopicStat'te var mı? | Evet, `orgType` (konu-bazlı oran kaynağı). |
| Kullanıcının kurum tipi var mı? | Evet, `Tenant.orgType` (enum, 9 değer). |
| Kanıtları kurum tipine göre gruplamak için kaynak? | Doğrudan yok. Kanıt başına kurum tipi eklemek **şema değişikliği** gerektirir (Evidence'a yeni alan + migration + backfill + RLS etkisi yok, ama DATA_MODEL güncellemesi gerekir). |

## Açık sorular (lidere — karar bekleniyor)

1. **Anlam:** "Kanıtı kurum tipine göre filtrele" ne demek?
   - (a) Kanıtın **ilgili/düzenleyen kuruluş tipi** (ör. belgeyi düzenleyen kurum: üniversite, kamu, STK). Bu için Evidence'a yeni alan gerekir ve veri girişi/OCR kaynağı tanımlanmalı.
   - (b) Kullanıcının kurum tipine göre **TopicStat oranlarını** (konu başına başarı oranı, KOBİ/üniversite…) göster ve öne çıkar. Şema değişikliği gerektirmez; Kural 7 ile uyumludur.
2. Önerim: **(b)** ile başla. Geri alınabilir, şema değişmez, mevcut `TopicStat.orgType` ve `Tenant.orgType` kullanılır. (a) için büyük şema kararı lidere ait; istenirse ayrı bir kart açılır.
3. Eşleme: M1'deki `orgTypeFor` (HES/REC/PRC/PUB/OTH) ile Tenant `OrgType` (SME/LARGE/…) ve TopicStat `orgType` değerleri farklı sözlüklerdedir. Ortak bir eşleme gerekecek. Önerim: tek bir eşleme modülü, kanıt modülü içinde; M1 fonksiyonunu import etmek yerine yeniden kullanılacak sabit tablo. Modül sınır kuralı (kural 2) M1'i doğrudan import etmeyi yasaklar; bu yüzden `src/core/contracts` üzerinden ya da kopyalanmadan ortak bir yardımcıyla çözülmeli.

## Riskler

- (a) seçilirse Evidence'a alan eklemek ve `docs/DATA_MODEL.md` güncellemek gerekir; tüm mevcut kanıt kayıtları için değer boş kalır (`null`), gruplamada "belirtilmemiş" kovası olur.
- TopicStat verisi Horizon Dashboard çağrı/konu bazlıdır; kanıt kaydıyla konu bağı zayıftır (`topicId` nullable). Kullanıcıya "bu konuda KOBİ'lerin başarı oranı" gösterilirken hangi çağrı/konu olduğu açık yazılmalı.

## Değişen dosyalar

Yok (yalnız bu rapor dosyası eklendi).

## Doğrulama

- Keşif: `prisma/schema.prisma` (`model Evidence`, `model TopicStat`, `model Tenant`, `enum OrgType`), `src/lib/k3-topic-stats/horizonDashboard.ts`, `src/modules/m1/server/partner-search/ingestor.ts` (`orgTypeFor`) okundu.
- Birim test / e2e / gate: koşulmadı, çünkü kod değişikliği yok. Kabul kriterleri (birim, e2e, i18n, gate, PR base dev) adım 2 onaylandıktan sonra geçerli olacak.

## Sonraki adım

Lider (a) mı (b) mi seçsin. Önerim (b). Seçim gelince: dev'den bu worktree'de (task/ng-465) uygulama, Kural 7 gereği her oranın TopicStat kaydına bağlanması, i18n TR+EN, birim ve e2e mutlu yol, gate, PR base `dev`.
