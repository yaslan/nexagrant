# DATA_MODEL.md — Veri modeli

Kaynak: `prisma/schema.prisma` (bağlayıcı). Bu dosya niyeti ve ilişkileri açıklar.

## 1. Kiracılık

- `Tenant` (şirket/kurum) → `Workspace` (danışmanlıklar için müşteri başına; KOBİ'de tek) → iş kayıtları.
- `Membership(tenant, user, role, workspaceIds[])`; boş `workspaceIds` = tüm çalışma alanları.
- **Paylaşımlı (tenant-agnostik) tablolar:** `Programme, Call, Topic, TopicStat, CallDocument, Organization, Project, Participation, OrgTopicStat, Collab, ModuleCatalog, Plan, AddOnCatalog, Document(tenantId=null), RawFetch, SystemAlert`. RLS: herkese okuma, yalnızca sistem yazma.
- **Kiracıya özel:** geri kalan tümü; `tenantId` zorunlu, RLS `tenant_id = current_setting('app.tenant_id')`.
  Tek istisna sınıfı `tenantId String?` taşıyan tablolardır (`Document`, `Chunk`, `ConceptTemplate`,
  `AuditEvent`) — bkz. §1.1; onlar `tenant_or_shared` politikasını alır.
  ⚠️ `AuditEvent`'in bu sınıfta olması, onu bir idempotency anahtarı olarak kullanmayı
  imkânsız kılar: kiracısı olan bir satır, kiracı bağlamı dışında ne yazılabilir ne okunabilir.
  Stripe webhook'u bu yüzden ayrı bir tabloya taşındı — §17.
- ⚠️ **`SystemAlert` kiracı içeriği taşımaz.** Tabloda `tenantId` yoktur ve `prisma/rls.sql`
  içinde **hiçbir politikası yoktur** — buraya yazılan her şey kiracı yalıtımının dışındadır.
  Uyarılara başlık, gövde, e-posta, sayfa adresi veya `tenantId` yazılmaz; yalnızca
  RLS korumalı satıra bir kimlik referansı (ör. `feedbackId`) ve kapalı kümeli sınıflandırma
  alanları konur. Tek yazar: `src/lib/observability/system-alert.ts` (`recordAlert`), kimlik
  görünümlü anahtarları (`email`, `token`, `apiKey`, …) düşürür ve `redactedKeys` ile bildirir.
  Okuyucu: `/[locale]/admin/alerts` (yalnız platform-admin).
  İndeksler: `[createdAt]`, `[source, createdAt]`, `[resolvedAt, createdAt]`
  (`prisma/migrations/add-systemalert-console-indexes.sql`); ayrıca kısmi ifade indeksi
  `SystemAlert_dedupeKey_open_idx` (NG-551, §6).

### 1.1 RLS politika sınıfları (TASK-MTU6HUB8FUHMG)

Her tablo üç sınıftan **birine** girer. Sınıf `scripts/rls-models.ts` içinde tanımlıdır ve iki
kapı da (statik `pnpm rls:check`, canlı `pnpm rls:verify`) aynı listeyi okur.

| Sınıf | Politika | `rls-models.ts` | Anlamı |
|---|---|---|---|
| Kiracıya özel | `tenant_isolation` (+ FORCE) | listede yok (varsayılan) | `tenantId` **zorunlu**; yalnız kendi kiracısı okur/yazar |
| Kiracısı olmayabilen | `tenant_or_shared` | `NULLABLE_TENANT` | `tenantId` **`String?`**; `NULL` satır herkese açık |
| Sistem tablosu | politika yok | `SYSTEM_WIDE` | tabloda `tenantId` **hiç yok** |

- ⚠️ `SYSTEM_WIDE` **iki kapıdan da muafiyettir.** Oraya konan bir tablo için kapı asla kırmızı
  yanmaz. Bu yüzden bir tablo oraya "kiracısı yok" olduğu için girer, "kapı sussun" diye değil.
  `ClaimEvidenceLink` ve `EvidenceReminder` bu listede duruyordu; ikisi de bir kiracının
  `Claim`/`Evidence` satırlarını birbirine bağlıyor, `EvidenceReminder.recipientEmails` ise
  o kiracının insanlarının e-posta adresi. İkisine de `tenantId String` eklendi
  (`prisma/migrations/add-evidence-link-tenant-id.sql`), `tenant_isolation` kapsamına alındı,
  `SYSTEM_WIDE`'dan çıkarıldı. RLS satırdaki **kolonu** okur; yabancı anahtarı takip edip
  `Evidence.tenantId`'ye gitmez — bu yüzden kolon tabloda bulunmak zorundadır.
- ⚠️ **`tenantId` `String?` ise `tenant_isolation` YANLIŞ politikadır.** SQL'de `NULL = 'x'`
  sonucu `true` değil `NULL`'dur, yani `tenantId`'si boş satır ne `USING` ne `WITH CHECK`
  koşulunu geçer: yazılamaz ve okunamaz, üstelik sessizce. `AuditEvent.tenantId` `String?` olduğu
  hâlde sıkı politikadaydı; `src/actions/user/request-deletion.ts` hiçbir kiracıya üye olmayan bir
  kullanıcının KVKK/GDPR silme talebi için tam da böyle bir satır yazıyor, o iz kayboluyordu.
  `AuditEvent` artık `Document`/`Chunk`/`ConceptTemplate` ile aynı `tenant_or_shared` desenini
  kullanıyor (`prisma/migrations/auditevent-tenant-or-shared.sql`); `tenantId` **dolu** satırlar
  için hiçbir gevşeme yok, yalnız boş olanlar yaşayabiliyor. Tablo, sıkı döngüden çıkarken
  kaybettiği `FORCE ROW LEVEL SECURITY`'yi ayrı bir satırla koruyor.
- Sınırlar `tests/rls-coverage.test.ts` ile bağlanmıştır: `SYSTEM_WIDE` üyesi hiçbir modelde
  `tenantId` olamaz, `NULLABLE_TENANT` üyesinin `tenantId`'si `String?` olmak zorundadır.

## 2. Ana akış (K5)

```
Topic ──(TopicMatch: K1 fitScore, tenant×topic)──▶ Opportunity(stage G0..G4, intendedRole)
   Opportunity ──(TopicMatch: g0Score + breakdown, fırsat başına)──▶ kanıt kaydı
   Opportunity ──▶ GateDecision[] (her kapı; inputs JSON; ruleVersion)
   Opportunity ──▶ ConsortiumSeat[] (roleKey; organizationId | partnerOrgId; status; memberStage + niyet mektubu, §35)
                       └─▶ SeatCandidate[] (M8 puanları)
   Opportunity ──▶ ConceptNote[] (M2) ──▶ Proposal (1:1; esrScores; outcome)
   Opportunity ──▶ Effort[] (kişi-saat)
```

Durumlar: `Opportunity.stage` yalnızca `GateDecision(passed=true)` ile ilerler; geri alma yönetici yetkisiyle ve olay kaydıyla.

**G0 ↔ ESR kalibrasyonu (E11.3).** Kalibrasyon için ayrı bir tablo yok; mevcut zincir yeniden
kullanılıyor: her örnek bir `Opportunity` (`g0Score` = bileşik skor), bir `Proposal`
(`esrScores` = `{total, threshold, outcome, labelSource}`, `outcome` = gerçek etiket) ve bir
`GateDecision` (`gate=G0`, `passed` = tahmin, `inputs` = yedi özellik + ağırlıklar + gerekçeler,
`ruleVersion='g0-canonical-1.0'`). Tüm satırlar `tenantId='esr-calibration'` iç kiracısında durur, bu
yüzden bir tasarım ortağının hattında ya da KPI panosunda **görünmez**. Üretici:
`pnpm beta:esr-calibration --apply`; geri alma `pnpm beta:esr-calibration:rollback --apply`.

## 3. Ortak istihbaratı (K2/M1/M4)

- `Organization` (PIC) paylaşımlı; `OrgTopicStat(organizationId, topicPrefix)` konu öneki bazlı liderlik; `Collab(orgA, orgB)` iş birliği grafı (orgA < orgB normalize).
- Kiracıya özel katman: `Relationship` (odak kişi, sıcaklık, sonraki adım) + `Interaction` + `PartnerOrg` (CORDIS'te olmayanlar).
- "Ortak kartı" görünümü = `Organization ⨝ OrgTopicStat ⨝ Relationship(tenant)`.

## 4. Kanıt (M3) ve YZ (K6)

- `Evidence` kiracıya özel; `sourceUrl` zorunlu (kind=stat için). `validUntil` geçince UI uyarısı.
- `Evidence` doğrulama (NG-588; migration `add-evidence-verified-by.sql`, mevcut `tenant_isolation` kapsar, yeni
  tablo yok): `status` sütun varsayılanı `UNVERIFIED` (eskiden `VALID`; aynı migration değiştirir, mevcut satırlar
  dokunulmaz) ve her yükleme yolu `UNVERIFIED` yazar; detay panelinden `edit_proposal` yetkili üye Doğrula
  (`VALID`), Reddet (`REJECTED`) ya da Geri al (`UNVERIFIED`) der. `verifiedBy String?` (kullanıcı id) +
  `verifiedAt DateTime?` karar verilince dolar, Geri al ile boşalır. Karar, panelin gösterdiği `status` ile
  satırdakini karşılaştırır; arada başka karar yazıldıysa `stale` ile reddedilir. Dosyası olan belge yalnız virüs
  taraması `CLEAN` iken doğrulanabilir (UPDATE'te de denetlenir). Kurallar tek yerde: `src/lib/evidence-verification.ts`.
  Sağlık skorunun zorunlu belge listesi kategori kodlarıyla eşleşir (CAT-01 kurumsal kimlik, başlığında KOBİ/SME
  geçen CAT-01 KOBİ beyanı, CAT-02 mali, CAT-06 etik/GEP) ve yalnız doğrulanmış (`verifiedAt` dolu), süresi
  geçmemiş belge sayılır; eski varsayılandan kalan, kimsenin karar vermediği `VALID` sayılmaz. Kategori detay
  panelinden değiştirilebilir; `kind` kategoriden türetilir; kategori değişince karar geri alınır (`UNVERIFIED`).
  Reddedilmiş (`REJECTED`) belge de buna dahil (NG-603 N-2): kategori değişince `UNVERIFIED`, `verifiedBy`/`verifiedAt` boşalır.
  Liste ve panel rozeti `verifiedAt` boş bir `VALID` satırı "Doğrulanmamış" gösterir (NG-603 R-1, yalnız görünüm:
  `evidenceDisplayBadge`); zil ve sağlık skoru `status`'u okumaya devam eder.
- `Evidence` kategori zorunlu (NG-589): yükleme yolları (`getPresignedUploadUrlAction`, `confirmEvidenceUploadAction`,
  `createEvidence`) kategoriyi `CAT-01..CAT-08`'e karşı Zod ile doğrular; boş/geçersiz değer `category_required` ile
  reddedilir, sessiz `CAT-03` varsayılanı yok. `kind` istemciden alınmaz, `EVIDENCE_CATEGORY_KINDS[category]` yazılır.
  Eski yüklemelerden kalan `kind = 'cat-0x'` satırları için migration yok: okuyucu (`evidenceCategoryOf`) önce
  `category`'ye bakar, kategorisi tanınmayan satır "Kategorisiz" görünür ve panelden kategori seçilince `kind` düzelir.
  Sütunun DB varsayılanı da yok (NG-605; migration `drop-evidence-category-default.sql`, eskiden `'certificate'`):
  `category` NOT NULL'dır, kategori yazmayan bir INSERT (seed, betik, elle SQL) 23502 ile reddedilir. Mevcut satırlar
  değişmez; eskiden kalan `category = 'certificate'` satırını okuyucu `kind` üzerinden eşler.
- `Evidence.validUntil` kontratı (NG-602): saklanan değer belgenin son geçerli gününün 00:00 UTC'sidir; yazıcılar
  günü `validUntilFromInput` ile çevirir (`src/lib/evidence-status.ts`). Gün hesabı `EVIDENCE_DAY_TZ`
  (`Europe/Istanbul`) takvimiyle yapılır; son gün `daysLeft = 0` ("Bugün son gün") ve hâlâ geçerlidir.
- `Evidence` kurum tipi (NG-468, K-590630 = C; migration `add-evidence-org-type.sql`, mevcut `tenant_isolation`
  politikası kapsar, yeni tablo yok): `orgType OrgType?` (`Tenant.orgType` ile aynı enum) + `orgTypeSource
  EvidenceOrgTypeSource?` (`CORDIS|USER`). CHECK `Evidence_orgType_source_pair`: ikisi birlikte NULL ya da birlikte
  dolu. **Kaynak:** yükleme (U2 confirm, U3 FormData) kiracının `Tenant.pic`'ini `CordisOrganization.organisationId`
  ile eşler; bulunursa `activityType` + `sme` → `orgType` (`PRC`+sme→`SME`, `PRC`→`LARGE`, `HES`→`UNIVERSITY`,
  `REC`→`RESEARCH`, `PUB`→`PUBLIC`; `OTH`/bilinmeyen → NULL), kaynak `CORDIS`. Eşleme tek yerde:
  `src/lib/org-type.ts` (`orgTypeFromCordis`; M1 `orgTypeFor` portal serbest metnini okur, kullanılmaz — kural 2).
  CORDIS bağı yoksa NULL kalır; üye `setEvidenceOrgTypeAction` (zod, `edit_proposal`) ile seçer ya da CORDIS
  değerini düzeltir → kaynak `USER`; `null` ikisini de temizler. Mevcut satırlar doldurulmaz (NULL, ekranda
  "Belirtilmemiş"). `CordisOrganization` sistem-geneli başvuru verisidir, yalnız okunur.
  **Anlık kopya (NG-472):** `orgType` yükleme anındaki kopyadır; `Tenant.pic` sonradan değişirse ya da CORDIS
  satırı yenilenirse eski `Evidence` satırları güncellenmez (yeniden eşleme yok; kiracı kurumunu değiştirirse
  eski kanıt kendi kurum tipini korur, düzeltmek için üye `USER` ile seçer). Okuma yolu yalnız
  `src/lib/evidence/org-type-source.ts` (kiracının kendi PIC satırı); ters-kapsam testinde
  `NG_PIC_ONLY_READERS` ile tek dosya olarak muaf, evidence rotaları değil.
- `Evidence` virüs taraması (NG-239, §18.3; migration `add-evidence-scan-status.sql`, mevcut `tenant_isolation`
  politikası kapsar): `scanStatus EvidenceScanStatus` (`PENDING|CLEAN|INFECTED|ERROR`, varsayılan `PENDING`),
  `scannedAt` (son taramanın bittiği an), `scanSignature` (yalnız `INFECTED`'de clamd imza adı), `scanAttempts`
  (başarısız tarama sayısı; kuyruktaki işin hangi denemeye ait olduğunu da belirler). İndeks `(tenantId, scanStatus)`
  süpürme için. Yükleme (U2 confirm, U3 FormData) satırı `PENDING` yazar ve `evidence-scan` işini kuyruğa koyar.
  **Yalnız `CLEAN` iner** — tek kural `src/lib/evidence-scan-gate.ts` (indirme rotası, presigned GET ve ekran aynı
  fonksiyonu çağırır). `INFECTED` (NG-263 sırası): önce satır `INFECTED` + `AuditEvent` `evidence.scan.infected`
  (`data`: `{ signature }`, kiracı kapsamında, aynı transaction); sonra nesne depodan silinir ve sonucu ikinci
  `AuditEvent` `evidence.scan.object_removed` (`data`: `{ objectDeleted: boolean }`) + `SystemAlert` `error`
  (`source: evidence-scan`, kiracı kimliği ve dosya adı YOK). `AuditEvent` satırları güncellenmez; silme sonucu
  yeni bir satırdır. Yarım kalan silme bir sonraki çalıştırmada `object_removed` yoksa tamamlanır. Başarısız silme
  (`objectDeleted:false`) süpürmeyle bekleme sonrası yeniden denenir (NG-279; şema değişikliği yok: durum
  `object_removed` olaylarının sırasından okunur, her deneme yeni olay ve `createdAt` denemenin anı). `ERROR` (clamd yok/kapalı/zaman
  aşımı/okunamayan nesne/clamd sınırı aşıldı `limits_exceeded` — `AlertExceedsMax yes` ile): inmez, 1 dk → 5 dk → 30 dk yeniden dener (`evidence-scan:<evidenceId>:<attempt>`), sonra
  `warn` alarm; `evidence-scan-sweep` (her 15 dk) iş kaybolmuş `PENDING` (>2 dk) ve tükenmiş `ERROR` (>6 sa)
  satırlarını kiracı başına sayfa sayfa yeniden kuyruğa koyar (kalıcı düşmüş iş aynı anahtarla değiştirilir). Migration öncesi satırlar da `PENDING` olur ve süpürmeyle taranır (kapalı hata:
  taranana kadar inmez).
- `Document/Chunk` RAG deposu; kamusal belgeler paylaşımlı, yüklemeler kiracıya özel. `Chunk.embedding` pgvector(1536).
- `AiUsageLog` her çağrı; `CreditLedger` bakiye = SUM(delta). Kredi düşümü ve log aynı transaction'da.
  - **`AiUsageLog.refId` — rezervasyon teslim işareti (NG-387, NG-202 B3).** Nullable `refId String?` + indeksler `(tenantId, refId)` ve `(module, createdAt)`. `generateCompletion` yalnız **tam (complete)** yanıtta rezervasyonun `CreditLedger.refId`'sini yazar: çağıran `creditsReserved` ise `reservationRefId` (M18: `withM18Reservation`'ın refId'si), kendisi rezerve ettiyse kendi refId'si; kesik/reddedilmiş yanıtta, rezervasyonsuz çağrıda ve NG-387 öncesi her satırda `NULL`. RLS değişmedi (tablo zaten kiracı izolasyonlu). Migration `prisma/migrations/ai-usage-log-ref-id.sql` (additive, idempotent; geri alma `.down.sql`, kayıplı: işaretler gider).
  - **Öksüz rezervasyon iadesi.** `ai-reservation-orphans` işi (`*/15 * * * *`, `src/lib/jobs/tasks/ai-reservation-orphans.ts` → `src/lib/ai/reservation-orphans.ts`) şu `usage:M18` borcunu (refId `M18:…`) aynı refId ile `refund:M18` yazarak iade eder: `RESERVATION_ORPHAN_MINUTES`'tan (`src/lib/env.ts`, varsayılan 60, 1..10080) eski, aynı kiracı+refId ile ne `refund:M18` ne `AiUsageLog.refId` eşleşmesi olan ve `ORPHAN_SWEEP_SINCE` (`src/lib/env.ts`, ISO-8601 UTC, NG-387 deploy anı) ile başlayan `createdAt >= since` satır. Kesim ortam değişkeninde sabittir, "modülün ilk işareti" gibi veriden türetilmez (NG-387 B-1: sonradan gelen bir işaret önceki öksüzü düşürüyordu). Kesim boşsa iş hiçbir şey iade etmez, `{skipped:'no-cutoff'}` döner ve tek uyarı loglar. Kesimden önceki satırlar teslim edilmiş olabilir; kanıtlanamaz, dokunulmaz.
  - **"Teslim işareti" tanımı (NG-387 K-1, karar (a)):** `AiUsageLog.refId` = model yanıtı alındı ve tam (`complete`) yanıt geldi; rapor kaydedildi mi değil. İşaret yazımı yanıt alındığında (`generateCompletion` tx'i) yapılır; çağıran raporu sonra kaydeder. Yanıt alındıktan sonra, rapor kaydedilmeden süreç ölürse kredi kalır ve iade edilmez: bu bilinen, kabul edilmiş bir pencere (ms–saniye, deploy öldürmesi). İade `releaseAiReservation` ile, kiracı kredi kilidi altında, kilit altında yeniden okunarak (idempotent; ikinci koşu bir şey yazmaz). `withSystemScope('cross-tenant-job')` (`scripts/tenant-bypass-baseline.json` check D). **Yalnız M18**: M17 koşuları işaret yazmaz, kendi süpürücüleri `m17-stale-runs` (FO-317) iade eder; bu iş `usage:M17`'ye bakmaz. Öksüz bulununca TEK `warn` `SystemAlert` (`source='ai-reservation-orphans'`, `meta = { released, credits, more, olderThanMinutes, modules }`; kiracı id'si/refId YOK); yoksa alarm yok. İş hata verirse `ai-reservation-orphans-job` kaynağıyla `error` alarmı. Canlı test: `tests/ai-reservation-orphans.live.test.ts`.

## 5. Modül ve yetkilendirme

- `ModuleCatalog` manifestlerden seed; `ModuleState(tenant, module) ∈ {OFF, DEV, PILOT, ON}`.
- `Plan` → varsayılan `modules[]`, koltuk, çalışma alanı, kredi; `AddOn(sku)` → `AddOnCatalog.grantsModule|grantsSeats|grantsCredits|grantsWorkspaces`.
- `AddOn.endedAt` erişimi kapatır: boşsa ya da gelecekteyse satır canlıdır. Kural tek yerdedir (`isAddonLive`, `src/lib/billing/addon-live.ts`); hem `getEntitlements` hem ekrandaki durum (`addonStatusOf`) onu kullanır. `AddOn.cancelAt DateTime?` (NG-681, `prisma/migrations/add-addon-cancel-at.sql`) **yalnız bilgidir**: aboneliğin planlanmış iptal tarihi; NULL = planlı iptal yok. Erişimi hiçbir zaman kapatmaz ve gelecekteki bir iptal `endedAt`'e yazılmaz. Biten satırda son bilinen değer kalır. RLS değişmedi (`tenant_isolation`).
- `Plan` **elle yazılmaz**: `src/lib/billing/catalog.ts`'in izdüşümüdür (`free`, `basic`, `pro`, `ultra`; USD liste fiyatı) ve `prisma/seed.ts` §2 tarafından yazılır. EUR merdiveni (`starter/team/business/enterprise`) `prisma/migrations/retire-eur-plan-ladder.sql` ile emekliye ayrıldı — eşleme tablosu ve gerekçesi `docs/BILLING.md` §9. `Subscription.planId`'de yabancı anahtar **yoktur**; emekli bir id ile karşılaşan kod `resolvePlanId()` ile karşılığına çevirir.
- Etkin kapsam (`entitlements(tenant)`) = plan + aktif eklentiler + `ModuleState.grandfathered` satırları; `canEnable` bunu ve bağımlılıkları kontrol eder.
- `ModuleState.grandfathered Boolean @default(false)` — FO-41 (TASK-MVC4JRKUKYPLU). `true` olan satırın modülü, plan ne derse desin kiracıya **tam** açık kalır (`getEntitlements` `allowedModules`'e ekler, `moduleLimits`'ten siler). Neden: F3 paketlemesinde M3 Discover'dan Basic'e taşındı; Discover'da M3'ü açık kiracılar ORPHANED'a düşmesin. Yalnız migration yazar (`prisma/migrations/module-state-grandfathered.sql`, tek seferlik backfill: `moduleId='M3' AND status<>'OFF'` ve `free` dışı canlı aboneliği olmayan kiracı); `BEFORE INSERT/UPDATE` trigger'ı tablo sahibi olmayan rolün (fabrika_app) `true` yazmasını reddeder, `true → false` serbesttir. RLS: tablonun mevcut `tenant_isolation` + `system_scope` politikaları. Geri alma: `.down.sql` (bayrak listesi kaybolur, önce `SELECT` ile saklayın).
- Plan modül sınırı (`PlanGrant.moduleLimits`, kodda; tablo değil): Discover, Basic ve TTO Edition M1'i sınırlı verir (`partnerSearchPerMonth: 10`, `readOnly: true`). Aylık arama sayacı `PartnerSearchQuotaUsage(tenantId, month 'YYYY-MM' UTC, count)` tablosundadır.

### 5.1 Katılım fiyatı kilidi (`Subscription.locked*`) — TASK-MTR882HVZ8BG7

Fiyat sayfası iki katalogda da **"Katıldığınız fiyat sabit kalır"** diyor. Bunu
karşılayan hiçbir kayıt yoktu: `Subscription` yalnızca plan/durum/dönem tutuyordu,
her fiyat `getActiveTier()`'dan (o an açık kampanya) hesaplanıyordu. Ölçüm: ILK5
altında Pro aylık $26.10 ile katılan kiracı, kampanya kapandığında aynı plan için
$87.00 görüyordu (3,33×).

| Sütun | Tip | Anlamı |
|---|---|---|
| `lockedTierCode` | `String?` | Oranın geldiği kampanya (ör. `ILK5`) — köken bilgisi, fiyat otoritesi değil |
| `lockedPercentOff` | `Int?` | Yenilemede ve bu kiracının her yeni satırında uygulanan oran |
| `lockedAmountMinor` | `Int?` | O oranla bir dönemin gerçekte kaça mal olduğu (minor unit, kural 9) |
| `lockedCurrency` | `String?` | `lockedAmountMinor`'ın para birimi |
| `priceLockedAt` | `DateTime?` | Kilidin yazıldığı an |

- **Beşi birlikte** ya doludur ya boştur; `Subscription_price_lock_complete`
  CHECK kısıtı yarım yazılmış bir kilidi veritabanı seviyesinde reddeder
  (`lockedPercentOff` 0–100, `lockedAmountMinor` ≥ 0 da orada doğrulanır).
- **Hepsi NULL** = kilit yokken satılmış abonelik; vitrin kademesiyle
  fiyatlanmaya devam eder. Ne sattığımız kayıtlı olmadığı için bugünkü kampanyayı
  üstüne damgalamak müşterinin oranını sessizce **yükseltebilirdi**.
- Kural tek yerde: `src/lib/billing/price-lock.ts` (saf, birim testli).
  Yazma yolları: `subscription-sync.ts` (Stripe) ve `iyzico.ts`. Okuma yolları:
  `settings/billing/page.tsx` ve `POST /api/billing/checkout`.
- **Neden ayrı tablo değil:** `Subscription` kiracı başına tek satırdır
  (`tenantId` birincil anahtar) ve kilit o tek canlı sözleşmenin bir özelliğidir,
  bir olay akışı değil. Ayrı tablo "hangi satır güncel" kuralını gerektirir ve o
  kural tarif ettiği abonelik satırıyla çelişebilir; bir sütun kendisiyle
  çelişemez. Tarihçe kaybolmuyor: `AuditEvent` her abonelik yazımını kaydediyor
  ve artık kilidi de payload'ında taşıyor.
- **RLS:** yeni tablo yok, `Subscription` zaten `tenant_isolation` listesinde;
  39/39 değişmedi.

Migration: `prisma/migrations/add-subscription-price-lock.sql` (additive +
idempotent) — geri alma: `add-subscription-price-lock.down.sql` (**yıkıcı**:
sütunları düşürmek her abonenin katılım oranını siler ve geri hesaplanamaz).

## 6. İndeks ve performans notları

- `Topic(nextDeadlineAt)`, `TopicMatch(tenantId, g0Score)`, `TopicMatch(tenantId, opportunityId)` (pano rozetinin toplu okuması), `OrgTopicStat(topicPrefix, coordinatorCount)`, `Relationship(tenantId, lastContactAt)`.
- **`AuditEvent(target, createdAt)` (NG-544):** e-posta opt-out okumaları `target` ile süzer (`src/lib/email/opt-out-store.ts` `optedOutIn`; NG-502 Ö-1 ile gelen `newestStateAt` ve tekrar kontrolü). Tablo yalnız büyür (saklama yok, §7), indeks yokken her okuma tam tarama yapıyordu. 200 bin satırda ölçüldü: Parallel Seq Scan, 3993 blok, 10–16 ms → Index Scan, 7–10 blok, < 0,1 ms. Uygulama rolüyle (`fabrika_app`, RLS altında) plan aynı. Migration `prisma/migrations/add-audit-event-target-index.sql` (`CREATE INDEX CONCURRENTLY`, yarıda kalmış INVALID indeksi onarır, additive, idempotent). Geri alma `.down.sql` (yalnız indeksi düşürür, veri değişmez). Canlıda bu dosya `prisma db push`'tan **önce** koşar (`docs/RELEASE_CHECKLIST.md` §3.1 0c), yoksa db push indeksi CONCURRENTLY olmadan kurar ve kurulum boyunca `AuditEvent` yazmalarını bekletir. RLS değişmedi.
- **`SystemAlert ((meta #> '{alertDedupeKey}'), createdAt) WHERE resolvedAt IS NULL` (NG-551):** `recordAlert` tekilleştirmesinin (`findOpenDuplicate`, `src/lib/observability/system-alert.ts`) anahtarla araması için kısmi ifade indeksi `SystemAlert_dedupeKey_open_idx`. İndeks yokken yeni bir anahtarın ilk araması (ör. `llm-call-cut`'ın yeni modül/amaç/UTC saat anahtarı) `SystemAlert_createdAt_idx`'i geriye doğru baştan sona yürüyordu, `[source, createdAt]`'i değil. 100 bin satırda ölçüldü: 100 040 satır filtrede elendi, 2554 blok, 48,9 ms → Index Scan, 3 blok, 0,044 ms (ham EXPLAIN: `docs/agent-results/REVIEW-NG551-crw-gnd.md`). Uygulama rolüyle (`fabrika_app`) plan aynı. **İfade `->>` değil `#>`:** Prisma `meta: { path, equals }`'u `("meta" #> ARRAY[$3]::text[])::jsonb::jsonb = $4` olarak gönderir, planlayıcı bunu `meta #> '{alertDedupeKey}'` sabitine katlar. `->>` ile kurulan indeks bu sorguda hiç seçilmedi (ölçüldü). Katlama, parametrelerin plan anında bilinmesine dayanır: `@prisma/adapter-pg` adsız ifade gönderir (`src/lib/db.ts` ona `statementNameGenerator` vermez). Adlı ifadeye geçilirse generic planda indeks eşleşmeyebilir. Prisma bu indeksi ifade edemez, şemada yoktur, `db push` dokunmaz (`prisma migrate diff` bu indeks için DROP üretmiyor, aynı rapor). Migration `prisma/migrations/add-systemalert-dedupe-key-index.sql` (`CREATE INDEX CONCURRENTLY`, yarıda kalmış INVALID indeksi onarır, tanımı farklı aynı adlı indekste durur, additive, idempotent). Geri alma `.down.sql` (yalnız indeksi düşürür, veri değişmez). Canlı: `docs/RELEASE_CHECKLIST.md` §3.1 0d. Anahtarsız (message ile) arama bu indeksi kullanmaz, 100 bin satırda tam taramadır (kapsam dışı). RLS değişmedi (`SystemAlert`'in politikası yok, §1).
- Embedding sorguları için `CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)` (migration'da ham SQL).
- CORDIS yükleme: worker Parquet → `COPY` ile geçici tabloya → upsert; ORM ile satır satır değil.

## 7. Silme ve saklama

- Kiracı silme: `Tenant` cascade; paylaşımlı veriye dokunmaz. O kiracının `AuditEvent` satırları da cascade ile silinir (`AuditEvent.tenant` `onDelete: Cascade`); `tenantId` boş satırlar kalır.
- `AuditEvent` saklaması: süre sınırı ve budama işi **yok**, satırlar kalıcıdır. Hesap silindiğinde `docs/legal/processing-register.md` §13'teki mekanizma uygulanır: `purgeDueUsers` `actorId`'yi NULL'lar, `user.erased` satırı kimlik yerine tek yönlü özet (`subjectRefOf`, `src/lib/legal/subject-ref.ts`) taşır; serbest `data` JSON'u değiştirilmez. Süreli saklama/budama istenirse ayrı karar ve iş gerekir.
- `RawFetch` 90 gün; `AiUsageLog` 24 ay (şeffaflık beyanı için).
- `RawFetch` yalnızca **içerik değiştiğinde** yazılır (`hash` karşılaştırması). Aynı yükü her gece yeniden saklamak tabloyu günde ~1200 satır büyütür, denetim değeri katmaz.
- `Topic.eligibility` (Json) şekli: `{ restricted: "EU_EEA_CH_ONLY" | "TR" | null, eligibleCountries: string[], countriesExcluded: string[], notes?: string, minPartners?: number, minCountries?: number }`. `eligibleCountries` boş dizi = tespit edilmiş kısıt yok. **NG-52:** `minPartners`/`minCountries` çağrının asgari konsorsiyumudur (şartname §4 "asgari ortak"); SEDIA bağdaştırıcısı `conditions` metninden `parseMinimumConsortium` ile okur, metin söylemiyorsa anahtar **yazılmaz** (varsayılan sayı yok). M8 asgari ortak ön filtresi (`src/modules/m8/server/minimum-partners.ts`, şartname §6) bu iki anahtarı okur. Additive JSON anahtarı: migration yok; eski satırlarda anahtar yok = eşik bilinmiyor = filtre yok.
- **NG-46 (K-587827 = B):** `Topic.trl Int?` konunun beklenen TRL'idir (1..9, `Topic_trl_range_check`); `NULL` = bilinmiyor. Çağrı değil konu düzeyinde: bir çağrı farklı TRL hedefli konuları (RIA/IA) birlikte taşır. SEDIA bu alanı yayımlamaz, K1 işi yazmaz; şimdilik elle doldurulur, demo tohumu örnek değer koyar (`prisma/seed-calls.ts`). Okuyanlar: `GET /api/v1/calls` (`trlMin`/`trlMax`/`includeUnknownTrl` süzgeci, `ideaTrl` ile satır başına `trlFit`; `src/lib/calls-filters.ts`) ve çağrılar sayfası (`/api/cagrilar` yanıtında `trl`, `NULL` → "Bilinmiyor"). `NULL` TRL'de uyum terimi uygulanmaz (`trlFactor: null`, `reason: call_trl_unknown`, `src/lib/scoring/trl-fit.ts`); sıfır sayılmaz. Aynı API'nin `orgType` süzgeci `Call.eligibleApplicantTypes`'ı okur; boş liste = kısıt kaydı yok, süzgeçten geçer. `country` süzgeci (ISO 3166-1 alpha-2, atanmış 249 kod `src/lib/iso-country.ts`; `EU`/`UK`/`XX` 400) `Topic.eligibility.eligibleCountries`'i okur: anahtar yok, `null` ya da boş liste = kısıt yok, geçer (M8 okuması); listede ülke ya da üyesi olduğu grup jetonu (`EU`, `EEA`; `CH` kendisi; G0 listesi `src/lib/scoring/g0-features.ts`) varsa geçer. TR ortak ülkedir, `EU`/`EEA`/`CH` listeli konu TR için düşer. `countriesExcluded` bu süzgeçte okunmaz (G0 kapısı okur). SQL ile bellek içi anlam `tests/calls-country-filter.live.test.ts`'te eşitlenir. Migration: `prisma/migrations/add-topic-trl.sql` (additive, idempotent) · geri alma: `add-topic-trl.down.sql`. Paylaşımlı tablo, yeni RLS politikası gerekmez.
- `Call.openDate` K1 günlük işi tarafından SEDIA `plannedOpeningDate`/`startDate` alanından doldurulur. Çağrının yaşı (`ageInDays`) **saklanmaz**, bu alandan türetilir.

### 7.1 Yumuşak silme (soft delete) — KVKK md.7/md.11 · GDPR md.17

Migration: `prisma/migrations/add-soft-delete.sql` (additive + idempotent) · geri alma: `add-soft-delete.down.sql`.

- `User`: `deletionRequestedAt`, `deletedAt`, `deletionReason`.
- `Tenant`, `Workspace`, `Opportunity`, `Proposal`, `GateDecision`, `Effort`: `deletedAt`, `deletionReason`.
- `deletedAt IS NULL` = canlı kayıt. Silme talebi kaydı **yok etmez**: hesabı hemen erişime kapatır ve 30 günlük itiraz süresi başlatır; kullanıcı bu sürede iptal edebilir (`cancelAccountDeletion`).
- Geri dönüşü olmayan silme tek bir yerde: `usersScheduledDeletion` işi (günlük 03:00 UTC) → `purgeDueUsers()`. Her silme için `AuditEvent(type='user.erased')` yazılır; özne, silinen kimliği geri üretmemek için `sha256(userId)` ile referanslanır.
- `deletionReason` değerleri: `subject_request` (kullanıcı talebi) · `policy` · `tenant_cascade`.
- Yeni sütunlar mevcut satır-seviyesi politikaları değiştirmez: `prisma/rls.sql` politikaları `tenantId` üzerinden satır bazlı çalışır, sütun eklemek kapsamı etkilemez.

#### 7.1.1 FK'siz `User.id` sütunları — imhada koparılan vs. saklanan (istisna: `OpportunityNote.authorUserId` FK'lidir, aşağıdaki satıra bakın)

`DELETE FROM "User"` yabancı anahtarı olmayan sütunlara ulaşamaz; bu yüzden `purgeDueUsers()`
her birini **elle** adlandırır. Kural: özneye ait satır silinir, kiracıya ait satır kalır ve
yalnız kişiye giden bağ koparılır.

| Sütun | İmhada | Gerekçe |
|---|---|---|
| `CalendarConnection.userId`, `SavedSearch.userId` | satır silinir | özneye ait veri |
| `Effort.userId` | satır silinir | özneye ait veri |
| `AiUsageLog.userId`, `AuditEvent.actorId`, `Opportunity.ownerId`, `Feedback.userId`, `ProposalUsage.usedByUserId` | `NULL` | kayıt kiracının; yalnız bağ kopar |
| `OpportunityNote.authorUserId` | `NULL` (FK `ON DELETE SET NULL`, `add-opportunity-note.sql`) | not kiracının kaydıdır; yazar bağı kopar, metin kalır. Bu sütunun bir FK'si var, `DELETE FROM "User"` onu kendisi boşaltır; `purgeDueUsers` elle dokunmaz |
| `Relationship.ownerUserId` | `NULL` | **aşağıya bakınız** |
| `DualApprovalStep.actorUserId` (+ `actorName`) | **saklanır** | imza kaydı; `@@unique([followupDocId, actorUserId])` buna dayanır. Saklama `docs/legal/processing-register.md` §12'de **adıyla** beyan edilir |
| `Consent.userId` | **saklanır** | aydınlatma/onay kaydı; bkz. §15. Bağı koparmak kaydın var olma sebebini yok eder — "birine gösterildi" ispatı, kimin olduğu silinince ispat olmaktan çıkar. Aynı dayanak: KVKK md.5/2-e / GDPR md.17(3)(e) |

**`Relationship.ownerUserId` — 2026-09-08 kararı (A4, Seçenek C).** Migration:
`prisma/migrations/relationship-owner-nullable.sql` · geri alma:
`relationship-owner-nullable.down.sql` (NULL satır varsa Postgres reddeder — dosyanın başındaki
uyarıya bakın).

- Sütun `String` → `String?`. `NULL` = **atanmamış** ("yeni odak kişi gerekiyor"); imhadan sonra
  ilişki bu duruma düşer.
- Neden koparılıyor: bu bir **iş ataması**, kayıt değil. Üzerinde hiçbir bütünlük kuralı yok
  (tek yapı `@@index([tenantId, ownerUserId])`) ve dış taraf ayrı sütunlarda
  (`counterpartName`, `counterpartEmail`) durduğu için kişi erişildiğinde saklanmasının
  hukuki dayanağı yok. `DualApprovalStep` ile aynı vaka değildir; ikisi ayrı karara bağlandı.
- İlişki satırı **silinmez**: kiracının ortak kaydıdır, dış taraf bilgisiyle birlikte kalır.
- Etkilenen tüketici: `m4WeeklySummary` sahipsiz satırları gruplamaz (bildirilecek kimse yok),
  `unassignedCount` olarak sayar.

### 7.2 Fırsat arşivleme (üründen giriş noktası)

`Opportunity.deletedAt` uzun süre yalnız şemada durdu; üründe onu yazan bir yol yoktu, yani bir fırsat ancak SQL'den siliniyordu. Arşivleme akışı bu boşluğu kapatır:

- Eylem: `archiveOpportunity` (`src/app/[locale]/(app)/[workspace]/pipeline/actions.ts`). `withTenant` içinde çalışır; filtre hem `id` hem `tenantId` taşır, `deletedAt: null` da filtrenin parçasıdır (iki kez arşivlemek ilk damgayı ezmez).
- Yetki: `src/lib/pipeline/archive.ts` — `TENANT_OWNER` · `TENANT_ADMIN` · `PIPELINE_MANAGER` her kaydı, diğer roller yalnız `ownerId`'si kendilerine ait kaydı arşivler. Sahipsiz kayıt (`ownerId = null`) yalnız bu üç role açıktır.
- İz: aynı işlem içinde `AuditEvent(type='opportunity.archived', target=<opportunityId>)`; `deletionReason = 'archived_by_user'`.
- Görünürlük: `deletedAt` dolu kayıt panodan, listelerden, KPI'lardan, panel CSV'sinden, `/api/v1/opportunities` yanıtından ve G0 puanlayıcıdan düşer; detay sayfası 404 verir. Kayıt, kapı kararları ve efor satırları veritabanında kalır.
- **Geri alma üründe yok.** Arşivden çıkarma yalnız veritabanından `deletedAt = NULL` ile yapılabilir; ürün içi geri alma açık bir iş kalemidir.

## 8. v1.1+ tablolar (şemada yorum olarak)

`Evaluation` (M6), `MeetingBrief` (M9), `FollowupDoc` (M10), `ApplicationPart` (M11), `TtoPortfolioItem` (M7), `ApiKey`. (Pazar yeri tabloları kaldırıldı — ADR-0005, `prisma/migrations/drop-marketplace.sql`.)

`ApiKey` hız sınırı (TASK-MUN80XIW5NPV1): `rateWindowStartedAt` + `rateWindowCount` anahtar başına sabit 1 dakikalık pencereyi tutar; `src/lib/api-auth.ts` her `/api/v1` isteğinde tek `UPDATE … RETURNING` ile sayar ve `API_KEY_RATE_LIMIT_PER_MINUTE` (1.000, `src/lib/api-rate-limit.ts`) aşılınca 429 + `Retry-After` döner. Migration: `prisma/migrations/add-api-key-rate-window.sql`.

### 8.1 M6 Evaluator Lens — değerlendirme paneli

`Evaluation` tek tablo, iki şekil taşır; ayrım `readerType` alanındadır:

| readerType | Bağlam | Kullanan alanlar |
|---|---|---|
| `HUMAN` \| `AI` | v1.0 tek-okuyucu merceği, `Opportunity` üzerinde | `excellence`, `impact`, `implementation`, `weaknesses`, `calibration` |
| `PANEL` | v1.1 çok-değerlendiricili panel, `Proposal` üzerinde | `proposalId`, `status`, `avgScore` + `Reviewer` / `Criterion` / `Score` |

v1.1 sütunlarının tümü nullable ya da varsayılanlıdır; mevcut v1.0 satırları ve
`src/modules/m6/server/actions.ts` çağrıları etkilenmez.

- `Reviewer` — panele atanmış değerlendirici. `role`: `evaluator | coordinator`, `status`: `pending | completed`.
  `@@unique([evaluationId, userId])` bir kullanıcının aynı panele iki kez atanmasını engeller.
- `Criterion` — ağırlıklı puanlama ekseni (`Innovation | Feasibility | Impact | Communication`).
  `weight` 0..1 (DB CHECK), bir panelde toplamı 1.0 olmalıdır. `@@unique([evaluationId, name])`.
- `Score` — bir değerlendiricinin bir kriter için verdiği not. `score` 1..5 (DB CHECK `Score_score_check`;
  Prisma CHECK üretemediği için migration dosyasında tanımlıdır). `submittedAt` taslak aşamasında `null`.
  `@@unique([reviewerId, criterionId])` çift puanlamayı engeller.

Dördü de kiracıya özeldir (`tenantId` + `tenant_isolation` RLS politikası).
`Evaluation` silinince `Reviewer`/`Criterion`, `Reviewer` veya `Criterion` silinince `Score` cascade ile silinir.

Migration: `prisma/migrations/add-m6-evaluator-lens.sql` (idempotent, additive) —
geri alma: `prisma/migrations/add-m6-evaluator-lens.down.sql` (yıkıcı, açık onay ister).
TypeScript sözleşmeleri: `src/modules/m6/types.ts`.

### 8.2 M9 Takvim Entegrasyonu — Google Calendar & Outlook Senkronizasyonu

`CalendarConnection` — kiracıya özel takvim sağlayıcısı bağlantıları.

| Alan | Not |
|---|---|
| `tenantId`, `userId`, `provider` | Composite unique key: bir kullanıcı, kiracı başına bir sağlayıcı (google, outlook, ics). |
| `externalId` | Sağlayıcı tarafı ID (Google: calendar ID; Outlook: mailbox addresi). |
| `accessToken`, `refreshToken` | OAuth tokenleri. `CALENDAR_ENCRYPTION_KEY` env değişkeni ile AES-256-GCM algoritması üzerinden şifrelenir (`src/lib/calendar/encryption.ts`, `saveCalendarConnectionTokens`). Çıktı `fkenc1:<iv_hex>:<tag_hex>:<cipher_hex>` zarf formatındadır. Düz metin token yazılması `src/lib/db.ts`'teki Prisma extension (`withCalendarTokenGate`) tarafından engellenir. Anahtar yokluğunda 503 (`CalendarEncryptionNotConfiguredError`) fırlatılır. |
| `tokenExpiresAt` | Token refresh gerekli mi kontrolü. |
| `isConnected`, `lastSyncAt` | Bağlantı durumu ve son senkronizasyon. |

Kiracıya özeldir (`tenantId` + `tenant_isolation` RLS politikası).

**Senkronizasyon:** `MeetingBrief` oluşturulup/güncellenirken, eğer `meetingScheduledAt` belirlenmişse,
`syncMeetingBriefToCalendar()` (`src/lib/calendar/sync.ts`) kiracı kullanıcısının tüm etkin takvim
bağlantılarına olayı kopyalar. Hata (OAuth token geçerliliği vs.) `SystemAlert` üretiyor, iş kırılmıyor.

**Fırsat bağlantısı (TASK-MULQLQIE3ES6G, ROADMAP Açık karar #14):** `MeetingBrief.opportunityId`
nullable, `Opportunity(id)`'ye FK, `ON DELETE SET NULL` (brief kullanıcının kendi metni; fırsat
fiziksel silinse de kalır, bağlantısız görünür) + `@@index([tenantId, opportunityId])`.
`/opportunities/[id]/briefs` yalnız o fırsatın brief'lerini ve ayrı başlık altında kiracının
**fırsata bağlı olmayan** brief'lerini listeler (`listBriefsForOpportunity`,
`src/modules/m9/server/brief-lists.ts`); diğer fırsatların brief'leri okunmaz. Kolondan önce yazılmış
satırlar NULL kaldı — hangi fırsat için yazıldıkları kayıtlı değildi, tahminle bağlanmadı. FK kiracıyı
denetlemez (kısıt denetimi RLS'i atlar); `generateMeetingBrief` başka kiracının fırsat id'sini LLM
çağrısından önce reddeder. RLS değişmedi (`MeetingBrief` zaten `tenant_isolation` listesinde).
Migration: `prisma/migrations/add-meeting-brief-opportunity.sql` (additive, idempotent) — geri alma:
`add-meeting-brief-opportunity.down.sql`.

**Sağlayıcı mimarisi:** `CalendarProvider` arayüzü (`src/lib/calendar/provider.ts`) — connect/disconnect/createEvent/updateEvent/deleteEvent.
Uygulamalar: `IcsProvider` (mevcut generateIcsContent'i wrap), `GoogleCalendarProvider` ve `OutlookCalendarProvider` (mock; OAuth env anahtarları olmadığında).

**Migration:** `prisma/migrations/add-calendar-connections/migration.sql` (idempotent, additive) — 
migration reset gerekiyor (Prisma güvenlik onayı: kullanıcı `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`'ı
onaylamalı).

### 8.3 M10 Çift Onay — kalıcı onay adımları (TASK-MTSAIWF4ENUSL)

Akışın ara adımları uzun süre yalnız React state'inde yaşadı: finans onayı veriliyor, sayfa
yenileniyor, onay kayboluyordu. Kalıcı olan tek olgu `FollowupDoc.signedAt` idi — yani banner'ın
2. ve 3. aşaması, imzalanıp konsorsiyuma gidecek bir doküman hakkında bellekte tutulan bir
iddiaydı. İki parça kalıcı hale getirildi:

**1. Akışı açan gönderim — `FollowupDoc` üzerinde (yeni sütunlar):**

| Alan | Not |
|---|---|
| `approvalSubmittedAt` | Doküman akışa alındığı an. `null` = akışta değil (banner "boşta"). |
| `approvalSubmittedById` | Akışa alan oturumun kullanıcı id'si — kaydı atfedilebilir kılan alan. |
| `approvalSubmittedByName` | Görünen adın o andaki **anlık görüntüsü**; kullanıcı adını sonradan değiştirse de onay kaydı okunabilir kalır. |

**2. Departman onayları — `DualApprovalStep` (yeni tablo, kiracıya özel):**

| Alan | Not |
|---|---|
| `tenantId` | `tenant_isolation` RLS politikası (prisma/rls.sql + migration içinde de bildirilir). |
| `followupDocId` | `FollowupDoc`'a FK, `onDelete: Cascade`. |
| `department` | `FINANCE` \| `LEGAL`. |
| `actorUserId`, `actorName` | Onayı veren oturum. **FK değildir**: onay bir imzadır, onu üreten kullanıcı satırındaki değişikliği aşmalıdır. |
| `note`, `decidedAt` | Onay notu ve zamanı; onay kaydı satırı bu ikisiyle tamamlanır. |

Çift onayın iki kuralı **uygulama kontrolü değil, unique index**:

- `@@unique([followupDocId, department])` — bir departman bir dokümanı bir kez onaylar.
- `@@unique([followupDocId, actorUserId])` — bir kişi aynı dokümanda en fazla bir departmanı onaylar.
  "Dual"ın iki tık değil iki kişi anlamına gelmesini sağlayan index budur. Gönderim bir sign-off
  değildir, dolayısıyla akışı açan kişi bir departmanı hâlâ onaylayabilir (iki kişilik akış).

Uygulama tarafında aynı kurallar `refusalForDepartmentApproval()` (`src/lib/dual-approval.ts`) ile
okunabilir bir gerekçeye çevrilir; ekrandaki aşama `deriveDualApprovalState()` ile satırlardan
türetilir — yani yanan bir aşama, karşılığında bir satır olduğu anlamına gelir. Hukuk adımı akışı
tamamlar ve imza (`signedAt`) **aynı işlem içinde** yazılır: 4. aşamanın yandığı ama dokümanın
imzasız olduğu bir aralık yoktur. Yeni revizyon (`createNewVersion`) devraldığı onayları siler —
başka bir metne verilmiş onay yeni sürümü imzalamaz.

**Neden `ApprovalRequest` genişletilmedi:** o tablo tek onaylayanlı (`approverId`, `requiredRole`,
`expiresAt`, `executedAt`) genel bir maker-checker isteği modeller; iki departmanın ayrı ayrı
imzaladığı bir akış oraya kardinalite olarak sığmaz (yine de bir alt tablo gerekirdi). Ayrıca
`/approvals` ekranı o tablonun tüm satırlarını listeler ve Onayla/Reddet düğmeleri hiçbir şey
yazmayan stub aksiyonlara bağlıdır — M10 satırlarını oraya koymak, çalışmayan düğmelerin altına
gerçek dokümanlar sermek olurdu.

**Migration:** `prisma/migrations/add-m10-dual-approval-persistence/migration.sql` (idempotent,
additive) — geri alma: aynı klasörde `down.sql` (yıkıcı, açık onay ister).

---

## 9. Beta geri bildirimi (E11.2)

`Feedback` — beta tasarım ortaklarının uygulama içinden gönderdiği kayıtlar. Kiracıya özeldir
(`tenantId` + `tenant_isolation` RLS politikası); triyaj panelini yalnız platform yöneticisi
görür ve o okuma bilinçli olarak kiracılar arasıdır (rota admin layout'unda, her server action
kendi içinde ayrıca rol kontrolü yapar).

| Alan | Not |
|---|---|
| `category` | `BUG · FEATURE_REQUEST · UX · PERFORMANCE · DATA_QUALITY · OTHER` |
| `impact` | Bildirenin beyanı: `BLOCKER · MAJOR · MINOR · IDEA` |
| `priority` | Yürürlükteki öncelik (`P0…P3`). Triyajda elle değiştirilebilir. |
| `autoPriority` | Kural motorunun ilk kararı. **Elle değiştirilse de korunur** — ikisi arasındaki fark, kuralların ne kadar isabetli olduğunun ölçüsüdür. |
| `triageReason` | Hangi kuralın çalıştığı (`impact:BLOCKER`, `keyword:data-loss`, `…>capped:UX`). Kararın denetlenebilirliği. |
| `status` | `NEW · TRIAGED · IN_PROGRESS · RESOLVED · WONT_FIX` |
| `screenshotKey` | R2 nesne anahtarı — **hiçbir zaman açık URL değil**; indirme bağlantısı istendiğinde imzalanır. R2 yapılandırılmamışsa `null` kalır **ve görsel kaybolur**: bildiren kişiye gönderim ekranında söylenir, ayrıca `beta-feedback-screenshot` kaynaklı bir `SystemAlert` yazılır. |
| `alertStatus` / `alertId` | `recorded · failed` (`legacy` = SystemAlert kanalından önceki kayıt). `alertId` → `SystemAlert.id`. Uyarı bir yükselticidir, doğruluk kaynağı satırın kendisidir. |
| `triagedById` / `triagedAt` / `triageNote` | Kimin, ne zaman, hangi gerekçeyle karar verdiği. |

Yazma sırası kasıtlıdır: **önce satır** (triyaj saf fonksiyon, başarısız olamaz), sonra ekran
görüntüsü, sonra `SystemAlert`. Son iki adım "en iyi çaba"dır ve gönderimi düşürmez —
R2 kesintisinde ya da uyarı yazılamadığında ortağın bildirimi yine de kaydedilir
(`src/lib/feedback/submit.ts`). Sonucun satıra damgalanması da (`alertStatus`/`alertId`)
kırılmaz: kayıt zaten kalıcıdır, damga başarısız olursa kullanıcıya hata gösterilmez.

Dış hata izleme servisi **kullanılmaz** (patron kararı, TASK-MTQUN8VV6DK8C): veri
dağıtımdan çıkmaz. Yükseltme kanalı `SystemAlert` tablosu ve `/[locale]/admin/alerts`
konsoludur.

İndeksler: `[tenantId, createdAt]` (kiracı listesi), `[tenantId, status, priority]` (açık
kayıtlar), `[priority, status]` ve `[createdAt]` (platform geneli triyaj panosu ve haftalık özet).

Öncelik kuralları ve yanıt süresi bütçeleri: `src/lib/feedback/triage.ts` —
`PRIORITY_SLA_HOURS` sabiti `docs/BETA_GUIDE.md § 5` tablosunu izler, ikisi birlikte değişir.

Migration: `prisma/migrations/add-feedback.sql` (idempotent, additive; RLS politikasını da
kurar) — geri alma: `prisma/migrations/add-feedback.down.sql` (yıkıcı: tabloyu ve içindeki tüm
bildirimleri siler, önce dışa aktarın). Sütun adları
`prisma/migrations/rename-feedback-alert-columns.sql` ile nötr adlara taşındı; eski dış izleyici
kimlikleri silinmeden tek bir `SystemAlert` satırına (`source = 'feedback-migration'`)
arşivlendi, geri alma bunu geri oynatır (kayıpsız).

## 10. Ömür boyu lisans (TASK-MTR962OV5YGVX)

`LifetimeLicence` — "ilk 20 firma" kampanyasında satılan tek seferlik ömür boyu lisansın
kaydı. Kiracıya özeldir (`tenantId` + `tenant_isolation` RLS politikası). Bu tablo eklenmeden
önce satış **hiçbir yere yazılmıyordu**: Stripe webhook'u `checkout.session.completed` olayında
yalnız `session.subscription` doluysa iş yapıyor, tek seferlik `lifetime-ultra` ödemesi
tahsil edilip unutuluyordu. Fiyat sayfasındaki "5 lisans sahibi · Sıradaki lisans #6"
rozeti de bu yüzden mesaj kataloğuna elle yazılmış bir cümleydi — CLAUDE.md kural 7 ihlali.
Rozet artık bu satırları sayar.

| Alan | Not |
|---|---|
| `seq` | Sınırlı serideki sırası (1'den başlar). Rozet `seq+1`'i "sıradaki lisans" olarak gösterir. **Benzersiz** — iki lisans aynı sırayı iddia edemez. |
| `sku` | `lifetime-ultra` (`src/lib/billing/catalog.ts`). |
| `amountMinor` / `currency` | Gerçekten tahsil edilen tutar, minor unit (CLAUDE.md kural 9). Liste fiyatı değil: hangi kampanyada satıldığı kaydın parçası. |
| `providerEventId` | **Benzersiz** — bir Stripe olayı en fazla bir lisans yazar. Aynı olay yeniden gönderilirse ikinci satır oluşmaz. |
| `providerSessionId` | **Benzersiz** — aynı checkout oturumu *yeni bir olay kimliğiyle* gelse de ikinci satır oluşmaz. |
| `purchasedAt` | Stripe oturumunun oluşturulma zamanı (UTC). |

Üst sınır (20) veri sabitidir: `LIFETIME_LICENCE_CAP`, `src/lib/billing/catalog.ts`.
Türetme `src/lib/billing/lifetime-licence.ts` içindeki saf `lifetimeScarcity()` fonksiyonunda
ve dört durumu var — `unknown` (sayı okunamadı), `none` (0 sahip), `available` (N sahip,
sıradaki N+1), `sold-out` (N ≥ 20). `unknown` bilinçli olarak ayrı bir durumdur: sayım
okunamadığında rozet **hiçbir sayı iddia etmez**, sessizce sıfıra düşmez — yanlış bir sıfır da
en az uydurma bir beş kadar yanlıştır.

**Genel sayım ve RLS.** Fiyat sayfası herkese açıktır, yani hiçbir kiracının içinde değildir;
`tenant_isolation` altında sıfır satır okur ve "henüz sahip yok" derdi (ölçüldü: `fabrika_app`
rolüyle doğrudan `SELECT` = 0, gerçek satır sayısı 20). Bu yüzden sayım
`public.lifetime_licence_count()` üzerinden alınır — `prisma/rls.sql`'de tanımlı, `SECURITY
DEFINER`, argümansız, **yalnız bir tamsayı** döndüren fonksiyon: satır dönmediği için hiçbir
kiracı bu yoldan görünmez. Fonksiyon yoksa sayım `null` olur ve rozet `unknown` durumuna düşer.

Seed **yoktur ve olmamalıdır**: seed'lenmiş bir lisans, seed'lenmiş bir satıştır — rozet yine
kimsenin ödemediği sahipleri duyurmaya başlar (`prisma/seed.ts` §2 sonundaki not).

Migration: `prisma/migrations/add-lifetime-licence.sql` (additive + idempotent; tabloyu,
benzersizlik indekslerini, RLS politikasını ve sayaç fonksiyonunu kurar — iki kez koşuldu,
ikincisi no-op) — geri alma: `prisma/migrations/add-lifetime-licence.down.sql` (yıkıcı:
tabloyu ve tüm lisans kayıtlarını siler; ödeme Stripe'ta kalır, bu veritabanında hiçbir iz
kalmaz — önce dışa aktarın).

**Açık:** `src/app/[locale]/(app)/[workspace]/settings/billing/BillingClient.tsx` içindeki
aynı rozet (`billingPanels.settings.lifetimeOwners` / `lifetimeNext`) hâlâ elle yazılmış
"5 lisans sahibi" metnini gösteriyor; bu görevin dosya kapsamı dışındaydı, ayrı kart gerekiyor.

## 11. Fatura (TASK-MTRD9QBJ2G32E)

`Invoice` — bir kiracıya gerçekten kesilmiş faturanın kaydı. Kiracıya özeldir
(`tenantId` + `tenant_isolation` RLS politikası; `pnpm rls:verify` ile canlı ölçüldü).

Bu tablo eklenmeden önce fatura **hiçbir yerde tutulmuyordu**, ama
`GET /api/billing/invoices/[id]/export` yine de bir Türk e-Faturası **üretiyordu**: ETTN,
tedarikçi VKN'si, vergi dairesi, `isEfaturaUser: true` ve iki kalem, rota dosyasına gömülü
sabitlerdi. Rota oturum aramıyordu ve id'ye bakmıyordu — herhangi bir id ile, oturumsuz,
`200` ve indirilebilir XML/PDF/HTML dönüyordu; belgenin altında "mali mühür ile
onaylanmıştır" yazıyordu. Belgenin anlattığı fatura hiçbir yerde yoktu.

| Alan | Not |
|---|---|
| `number` | Müşterinin gördüğü ve andığı numara. **Kiracı içinde benzersiz**, global değil: iki kiracıya farklı kesenlerden aynı seri gelebilir. |
| `issuedAt` | Düzenleme anı, UTC (CLAUDE.md kural 10). |
| `buyerName` / `buyerVknTckn` / `buyerTaxOffice` / `buyerAddress` / `buyerCity` / `buyerCountry` | Alıcının mali kimliğinin **kesim anındaki fotoğrafı**. Bilerek `Tenant`'a join değil: fatura, kiracı adını değiştirdikten sonra da kime kesildiğini söylemeye devam etmek zorundadır. |
| `lines` | `InvoiceLine[]` (JSONB). Birim fiyatlar **minor unit** (CLAUDE.md kural 9); majör birime tek bir yerde, `invoice-document.ts` içinde çevrilir. Şeması zod ile okunur; okunamayan satır boş fatura değil **hatadır**. |
| `ettn` | Belgenin kendi UUID'si. **Benzersiz** — kayıt yazılırken atanır, koda gömülü değildir. |
| `gibEnvelopeId` | **Yalnız** GİB entegratör üzerinden gönderimi gerçekten kabul ettiğinde dolar. `NULL` = belge hiç gönderilmedi; bu durumda `src/lib/efatura.ts` hem XML'e hem yazdırılabilir sayfaya "mali değeri yoktur" damgasını basar ve mali mühür iddiasını **yazmaz**. Bugün ürün hiçbir şeyi göndermiyor, yani her satırda `NULL`. |
| `fxRate` / `fxRateDate` / `fxRateSource` / `grandTotalTryMinor` | Yabancı para faturasının **TCMB döviz alış kuru**, kurun yayımlandığı **gün**, kaynağı (`TCMB`) ve **TL karşılığı** (ödenecek genel toplam, minor unit). TRY faturada dördü de `NULL`; başka her para biriminde dördü de zorunlu — `Invoice_fx_required_for_foreign_currency` CHECK kısıtı bunu veritabanı düzeyinde uygular. Bkz. `docs/adr/ADR-0002-foreign-currency-invoice-fx.md`. |

**Tedarikçi kimliği bu tabloda değildir.** Satıcı NexaGrant'ın kendisidir; her kiracının
faturasında aynıdır ve uygulamanın seçebileceği bir şey değildir. `src/lib/env.ts` üzerinden
yapılandırılır (`INVOICE_SUPPLIER_NAME`, `_VKN`, `_TAX_OFFICE`, `_ADDRESS`, `_CITY`;
`_COUNTRY` ve `_EMAIL` isteğe bağlı). Hiçbirinin varsayılanı **yoktur**: eksikse rota belge
üretmez, `503` ile eksik değişkenleri **adıyla** sayar. Bunlar go-live ayarlarıdır.

**Gönderim entegratör üzerinden olur ve henüz yoktur.** GİB'e iletim lisanslı bir özel
entegratör gerektirir; arayüz ve hata yolları `src/lib/efatura-integrator.ts` içinde,
kimlik bilgileri `EFATURA_INTEGRATOR_*` değişkenlerinde. Dördü de dolmadan gönderim
denenmez (`not_configured`), o entegratöre ait adaptör yazılmadan da gönderilmiş sayılmaz
(`provider_unsupported`). Patronun dolduracağı tam liste: `docs/EFATURA_SETUP.md`.

**Seed yoktur ve olmamalıdır:** seed'lenmiş bir fatura, kesilmemiş bir faturadır.

### 11.1 Yabancı para faturasında kur ve TL karşılığı (ADR-0002)

VUK 215/280/385: yurt içi bir işlemde döviz cinsinden kesilen fatura, **düzenleme
tarihindeki TCMB döviz alış kurunu** ve **TL karşılığını** da göstermek zorundadır;
göstermezse VUK 352 II-7 uyarınca ikinci derece usulsüzlük. ADR-0002 (2026-09-08,
Seçenek (b)) faturayı kendi para biriminde kesip bu iki bilgiyi **satıra yazmayı**
seçti — yalnız XML'de hesaplamayı değil; böylece kesilmiş bir fatura sonradan aynı
rakamlarla yeniden üretilebilir (CLAUDE.md kural 7).

- **Kur nereden gelir:** `src/lib/fx/tcmb.ts` → TCMB'nin günlük bülteni
  (`https://www.tcmb.gov.tr/kurlar/YYYYMM/DDMMYYYY.xml`, kimlik bilgisi gerektirmez).
  Okunan alan `ForexBuying` (alış); `Unit` dikkate alınır, çünkü TCMB bazı para
  birimlerini 100 birim üzerinden kotalar.
- **Hafta sonu / tatil:** TCMB o gün bülten yayımlamaz (HTTP 404). Yürürlükteki kur
  **en son yayımlanan** bültenin kurudur, bu yüzden istemci gün gün geriye kayar
  (en çok `MAX_LOOKBACK_DAYS` = 10 gün) ve **fiilen kullanılan gün** `fxRateDate`'e
  yazılır. Kayma kayıtta görünür, ima edilmez.
- **TCMB'ye ulaşılamazsa geriye KAYILMAZ.** Bağlantı hatası, zaman aşımı ve 5xx
  anında `unreachable` ile biter; yalnız 404 ("o gün bülten yok") imleci geriye taşır.
  Kesinti sırasında geriye kaymak, eski bir kuru geçerli bir kurmuş gibi göstermenin
  ta kendisi olurdu.
- **Kur yoksa fatura da yok** (patron kararı, 2026-09-08): `createInvoiceForPayment`
  `{ status: 'skipped', reason: 'fx_rate_unavailable' }` döner, **hiç satır yazmaz**,
  `SystemAlert` üretir; ödeme etkilenmez ve TCMB döndüğünde aynı `paymentRef` ile
  fatura kesilir. **Son bilinen kur kullanılmaz.** Kayıt taşımayan bir döviz belgesi
  ayrıca `foreignCurrencyFilingBlock` tarafından GİB'e hiç ulaştırılmaz (`blocked`).
- **`TCMB_BASE_URL`** yalnız testin gerçek bankaya çıkmaması için vardır; gerçek
  ortamda boş bırakılır. Farklı bir kur kaynağı koymak için değildir.

Migration: `prisma/migrations/add-invoice.sql` +
`prisma/migrations/add-invoice-fx-rate.sql` (ikisi de additive + idempotent) — geri
alma: `prisma/migrations/add-invoice.down.sql` (yıkıcı: tabloyu ve tüm fatura
kayıtlarını siler; fatura mali bir belgedir, bu refleks bir geri alma değildir) ve
`prisma/migrations/add-invoice-fx-rate.down.sql` (satırlar kalır ama kesilmiş döviz
faturalarının kur kanıtı silinir ve geri getirilemez).

CHECK kısıtı `NOT VALID` eklenir: yazılan/güncellenen her satırda uygulanır, kural
konmadan önce yazılmış satırlar olduğu yerde bırakılır (yerel DB'de böyle bir satır
ölçüldü: TASK-MTSWLWDONWA3W'den kalan `qa-fx-…-USD` QA verisi). Bir ortamda böyle
satır kalmadığında kısıt tek deyimle terfi ettirilebilir:
`ALTER TABLE "Invoice" VALIDATE CONSTRAINT "Invoice_fx_required_for_foreign_currency";`

**Açık:** Ayarlar → Faturalandırma ekranındaki fatura tablosu hâlâ `BillingClient.tsx`
içindeki iki sabit `DEMO_INVOICES` satırını listeliyor (satır 76-92) ve indirme sütununda
bağlantı yok (ölçüldü: sayfada `a[href*="/api/billing/invoices/"]` sayısı = 0). Satırlar
"Demo örnek" rozetiyle işaretli, yani ekran yalan söylemiyor; ama gerçek `Invoice`
satırlarına bağlı da değil. Bağlamak yeni i18n anahtarı (boş durum metni) gerektiriyor ve
`messages/*.json` bu görevin kapsamı dışındaydı — ayrı kart gerekiyor.

### 11.1 Faturayı kim yazar (TASK-MTSWL8ADKZKDM)

`Invoice` tablosu, dışa aktarma rotası ve UBL-TR üreteci vardı; **hiçbir üretim kodu
satır yazmıyordu.** Ölçüm (dev @ `aa11d85`):

```
$ grep -rniE "invoice\.(create|upsert|createMany)" src scripts prisma tests workers
tests/e2e/invoice-export-real-record.spec.ts:81:      prisma.invoice.create({
tests/e2e/billing-invoice-history.spec.ts:90:    await prisma.invoice.create({
```

İki test dosyası, sıfır üretim yazıcısı. Ödeme alınıyor, yalnız `AuditEvent` yazılıyordu;
dolayısıyla ödeme yapmış her müşterinin faturası yoktu ve export her zaman `404` dönüyordu.

Artık **iki ödeme yolu da tek bir fonksiyondan** yazıyor:
`src/lib/billing/invoice-writer.ts` → `createInvoiceForPayment()`. Stripe
(`subscription-sync.ts` → `logInvoicePayment`) ve iyzico (`iyzico.ts` webhook senkronu)
onu çağırır; ikisi aynı satış için farklı belge üretemez.

| Alan | Not |
|---|---|
| `paymentRef` | Faturanın kesildiği sağlayıcı ödemesi. **Kiracı içinde benzersiz** — yeniden iletilen bir webhook ikinci belge kesemez. Yazma yolu eklenmeden önce kesilmiş satırlarda `NULL`; Postgres benzersiz indekste NULL'ları ayrık saydığı için bu satırlar çakışmaz. |

`TenantBillingIdentity` — alıcının **güncel** mali kimliği (kiracı başına tek satır,
`tenantId` birincil anahtar + `tenant_isolation` RLS). Şemada bunu tutan **hiçbir yer
yoktu**: `Tenant` yalnız görünen ad ve ISO ülke kodu taşıyor, Faturalandırma paneli ise
alıcı kimliğini **en yeni faturadan** okuyordu — yani ancak daha önceki bir faturanın
iddia ettiğini yankılayabiliyordu. Bu tablo olmadan `Invoice.buyer*` alanlarını doldurmanın
tek yolu bir mükellef **uydurmaktı**; TASK-MTRD9QBJ2G32E bu depodan tam olarak onu temizledi.

- Bu satır **değişebilir**; `Invoice.buyer*` kesim anındaki dondurulmuş fotoğraftır.
  Buradaki bir yazım hatasını düzeltmek, müşteriye gitmiş bir belgeyi geriye dönük değiştirmez.
- Kiracının satırı **yoksa ya da bir alanı boşsa fatura kesilmez**: ödeme kaydı yerinde
  kalır, `SystemAlert` (`invoice_buyer_identity_missing`) eksik alanları **adıyla** sayar.
  Uyarıya alanların **adı** yazılır, **değeri** değil — uyarı izi müşterinin vergi
  kimliğinin ikinci bir kopyası olmamalıdır.
- **Bu satırı bugün hiçbir ürün ekranı doldurmuyor** — toplama arayüzü ayrı bir kart.
  O ekran yazılana kadar canlıda kesilecek fatura sayısı sıfırdır (aşağıya bakın).

**KDV: ortam değişkeni değil, alıcının ülkesi.** Bir satışın hangi oranda
vergilendiği satıcıya, ürüne ve **alıcıya** dair mali bir olgudur; kodun ya da bir
sunucu ayarının seçebileceği bir sabit değil. Patron kararı (2026-09-08): fiyatlar
KDV **hariç** ilan edilir, oran alıcının ülkesinden gelir ve tek kaynağı
`src/lib/billing/vat-rates.ts`'tir — her satır oranın yanında kaynağını, yürürlük
tarihini ve rejimini taşır. Ülkenin kaynaklı satırı yoksa **fatura kesilmez**
(`SystemAlert: invoice_vat_country_unknown`); ödeme etkilenmez. `%0` geçerli ve
çözülmüş bir cevaptır (Kuveyt) — "oran bilinmiyor" ile aynı şey **değildir**.
Bunu belirleyen `INVOICE_VAT_RATE` ayarı 2026-09-09'da tamamen **kaldırıldı**
(TASK-MTTTMECDO7RC8); ne şemada ne preflight'ta bir izi kalmıştır.

Tahsil edilen tutar **KDV dahil** kabul edilip ayrıştırılır, çünkü değişmez şudur:
**faturanın genel toplamı tahsil edilen parayla birebir aynı olmak zorundadır.**
Ayrıştırmanın bir inceliği ölçüldü: `net + round(net × oran/100)` her tam sayıya
**denk gelmez** — %20'de her altı tutardan yalnız beşine ulaşır. Tek kalemde birebir
eşleşme dayatan bir şema, ödemelerin yaklaşık **altıda birini** faturasız bırakırdı
(200 000 minor unit'e kadar: %20'de tutarların %16,67'si; %18'de %15,25; %10'da %9,09).
Bunun yerine taşmayan en büyük net alınır ve kalan artık, **kendi 0 KDV'li
"Yuvarlama farkı" kalemi** olarak belgeye yazılır. Ölçüldü: bu artık test edilen her oran
ve tutarda **en fazla 1 kuruştur** ve `net + KDV + yuvarlama` her zaman tahsilata eşittir.

**`profileId` bugün bir varsayımdır.** Doğru değer alıcının GİB'de e-Fatura mükellefi olup
olmadığına bağlıdır (`TICARIFATURA` ise mükellef, `EARSIVFATURA` değilse). Bu sorgu lisanslı
entegratör gerektirir, sözleşme yoktur — yani cevap bugün gerçekten bilinmiyor.
`EARSIVFATURA` yazılır ve her kesimde `invoice_profile_assumed` uyarısı düşer. Bu yalnızca
hiçbir belge **gönderilmediği** için güvenlidir (`gibEnvelopeId` her satırda `NULL`, belgede
"mali değeri yoktur" damgası). İlk gerçek gönderimden önce bu değeri taşıyan her satır
mükellef sorgusuyla yeniden profillenmelidir.

Numara: `FB-<yıl>-<altı hane>`, kiracı içinde artan. Tahsis, en yüksek numarayı okuyup bir
sonrakini yazarak yapılır; hakemlik `@@unique([tenantId, number])` indeksindedir ve
benzersizlik ihlalinde üç kez yeniden denenir. Eşzamanlı üç ödemeyle canlı DB'de ölçüldü.

Migration: `prisma/migrations/add-invoice-write-path.sql` (additive + idempotent; iki kez
koşuldu) — geri alma: `add-invoice-write-path.down.sql` (`TenantBillingIdentity`'yi düşürmek
kiracıların verdiği mali kimliklerin **tek** kopyasını siler; `paymentRef`'i düşürmek ödeme
başına tekillik güvencesini kaldırır — ödeme alan bir ortamda koşulmaz).

## 12. `SavedSearch` gerçek yazıcısı (TASK-MTS6M5819RW93)

`SavedSearch` modeli ve `tenant_isolation` RLS politikası zaten şemadaydı, ama depoda hiçbir
yazıcısı yoktu: `/calls` sayfasındaki "Aramayı Kaydet" düğmesi `setTimeout(500)` + toast'tı ve
`src/lib/jobs/tasks/alerts-daily.ts`'in her 08:00 UTC'de okuduğu `notify: true` sorgusu bu
yüzden üretimde her zaman boş dönüyordu (bkz. `docs/agent-results/TASK-MTRNQN0NNVBYM-blog-yazar.md`).
Bu görev gerçek yazıcıyı ekledi; tablo/RLS **değişmedi**, migration yok.

- `GET/POST /api/saved-searches`, `PATCH/DELETE /api/saved-searches/[id]` — hepsi
  `requireTenantApi()` + `withTenant(tenantId, ...)` üzerinden.
- **Liste/silme/bildirim değişikliği `tenantId` + `userId` ile daraltılır** — bir kurum üyesi
  başka bir üyenin kayıtlı aramasını göremez/silemez/susturamaz. Bilinçli bir ürün kararı:
  "Kayıtlı Aramalarım" kişisel bir liste. `alerts-daily.ts`'in günlük dijest sorgusu
  (`SAVED_SEARCH_ALERT_QUERY`) bundan bağımsız — kiracı genelinde `notify: true` olan her
  satırı okur, tek bir kullanıcıya daraltmaz.
- `filters` şekli tek kaynaktan: `alerts-daily.ts`'in dışa açtığı `SavedSearchFiltersSchema`
  (yalnızca `q`/`status`, `.partial()`) buradan import edilir, burada tekrar tanımlanmaz — alan
  adları burada ile cron'da ayrışırsa cron sessizce "filtresiz" davranışa düşer (o dosyadaki not).

## 13. Sürümlü paketler ve özel paket (TASK-MTRJ32BZBY2AI)

`Plan` bir üründür (`free`/`basic`/`pro`/`ultra`) ve bugün ne sattığımızı tutar —
ama **ne sattığımızın tarihçesini** tutmaz. Bir paketin koltuk sayısı düşürülünce
o pakete önceden abone olmuş kiracının hangi şartlarla satın aldığı geri
okunamıyordu; §5.1'in fiyat için çözdüğü sorunun kapsam (koltuk / çalışma alanı /
kredi / modül) tarafı. Bu bölüm o boşluğu kapatan üç tabloyu tarif eder.

| Tablo | Kapsam | Ne tutar |
|---|---|---|
| `PlanVersion` | platform | Bir paketin **değişmez** anlık görüntüsü: fiyat, koltuk, çalışma alanı, kredi, `modules[]` |
| `PlanFeature` | platform | O sürümün kart maddeleri — sıralı, iki dilde |
| `PlanAssignment` | **kiracıya özel** | Özel (private) bir paketin bir kiracıya verilmesi |

### 13.1 `PlanVersion` — yayınlanan sürüm değişmez

| Sütun | Tip | Anlamı |
|---|---|---|
| `planId` | `String` | `Plan.id` (FK, `ON DELETE RESTRICT`) |
| `version` | `Int` | Paket içinde artan sayaç; `(planId, version)` benzersiz |
| `status` | `String` | `draft` \| `published` \| `archived` |
| `monthlyCents` / `yearlyCents` / `currency` | `Int` / `Int` / `String` | Kural 9: minor unit + para birimi |
| `seats` / `workspaces` / `aiCreditsMonthly` | `Int` | O sürümün kapsamı |
| `modules` | `String[]` | Sürümün açtığı modüller |
| `publishedBy` / `publishedAt` | `String?` / `DateTime?` | Kim, ne zaman yayınladı |

- **Değişmezlik kod kuralıdır, kolon kısıtı değil:** `updateDraftVersion`,
  `publishVersion` ve `discardDraftVersion` `draft` olmayan bir sürümde
  `PublishedVersionImmutableError` fırlatır (`src/lib/billing/plan-repository.ts`).
  Yayınlanmış bir paketi düzenlemek `createDraftVersion` ile **yeni** bir sürüm
  yaratır; yayın, önceki `published` satırı `archived` yapar ve satır okunur kalır.
- **Neden okunur kalır:** `Subscription.planVersionId` (nullable, `ON DELETE SET
  NULL`) satılan sürüme çivilenir. Sürüm arşivlense de abonelik satın alındığı
  şartları okumaya devam eder — §5.1'deki `locked*` ile aynı ilke, farklı eksen.
- **Hak-ediş bu sütundan okunur (TASK-MTSJH8NMAXPRM).** `getEntitlements`
  aboneliğin işaret ettiği `PlanVersion`'ı okur; sütun `NULL` ise derlenmiş
  `PLAN_GRANTS` kataloğu cevaplar — sürüm yazılmadan önce satılmış bir satır
  sessizce yeniden hak-edişlenmez. Kural ve reddedilen iki işaretçi (başka
  paketin sürümü, `draft`) `src/lib/billing/entitlement-source.ts`'te.
  Sütunu **kim yazar:** ilk satış ve paket değişiminde abonelik yazıcıları
  (`subscription-sync.ts`, `iyzico.ts`), yayında `publishVersion` (o paketteki
  **canlı** abonelikleri yeni sürüme taşır; `CANCELED` satır bittiği sürümde
  kalır), ve bir kereye mahsus `pnpm db:backfill-plan-version`.
- **Yayın canlı kiracıya ULAŞIR.** `computePublishImpact`'in "bu değişiklik N
  canlı kiracının limitini düşürüyor" uyarısı ve onu geri yazma zorunluluğu
  ancak bu yüzden anlamlı; öncesinde yayın hiçbir kiracıya ulaşmıyordu.
- `Plan` satırı yayında **izdüşüm olarak** güncellenir (mevcut `Plan`
  okuyucuları bozulmasın diye bilinçli çift-yazım). Üç müşteri yüzeyi
  `PlanVersion`'dan render edildiğinde bu çift-yazım kaldırılmalıdır.

### 13.2 `PlanFeature` — kart maddesi vaat ettiğinden fazlasını söyleyemez

| Sütun | Tip | Anlamı |
|---|---|---|
| `planVersionId` | `String` | `PlanVersion.id` (FK, `ON DELETE CASCADE`) |
| `order` | `Int` | Karttaki sıra |
| `kind` | `String` | `module` \| `limit` \| `text` |
| `moduleId` / `limitKey` | `String?` | `kind`'a göre dolan alan |
| `textTr` / `textEn` | `String?` | Kural 8: yeni metin iki dile birden yazılır |

`kind='module'` bir madde yalnızca **o sürümün `modules[]` dizisindeki** ve
`ModuleCatalog`'ta var olan bir modülü gösterebilir; ihlal
`ModuleNotGrantedError` ile hem kaydederken hem yayınlarken reddedilir (yayındaki
kontrol, kayıt kapısını atlayıp doğrudan tabloya yazılmış satırı da yakalar).
Kural 7'nin fiyat kartı karşılığı: kart, paketin açmadığı bir modülü vaat edemez.

### 13.3 `PlanAssignment` — özel paket (RLS'li tek tablo)

| Sütun | Tip | Anlamı |
|---|---|---|
| `planId` | `String` | `Plan.id` (FK, `ON DELETE RESTRICT`) |
| `tenantId` | `String` | `Tenant.id` (FK, `ON DELETE CASCADE`) — RLS anahtarı |
| `assignedBy` / `assignedAt` / `note` | `String?` / `DateTime` / `String?` | Denetim izi |

`(planId, tenantId)` benzersizdir, yani atama idempotenttir. `Plan.visibility`
(`public` \| `private` \| `archived`, varsayılan `public`) hangi paketin
vitrinde olduğunu söyler; `private` paket yalnızca kendisine atanmış kiracıya
görünür ve bu daraltmayı `plansVisibleToTenant(tenantId)` yapar
(`public` olanlar + bu kiracıya atananlar).

**RLS:** `PlanAssignment` `prisma/rls.sql`'deki kanonik `tenant_isolation`
listesindedir (kiracı sayısı 40 → 41). `Plan`, `PlanVersion` ve `PlanFeature`
**platform** tablolarıdır: katalog her kiracı için aynıdır, bu yüzden
`platform_read` (SELECT, `USING (true)`) herkese okutur ve
`platform_no_insert` / `platform_no_update` / `platform_no_delete` kiracı
bağlantısına yazdırmaz. Postgres'te bir politika tek komut adlandırır ve INSERT
politikası `USING` değil `WITH CHECK` alır — üç yazma komutu bu yüzden üç ayrı
politikadır.

Migration: `prisma/migrations/add-plan-versioning/migration.sql` (additive +
idempotent, RLS politikaları dosyanın içinde) — geri alma: aynı klasördeki
`down.sql` (**yıkıcı**: sürüm tarihçesini ve atamaları siler). Depodaki düz
`prisma/migrations/*.sql` dosyaları `prisma migrate deploy`'un gözüne görünmez;
yalnızca klasörlü olanlar uygulanır. Bu yüzden **elle** uygulanmaları gerekir ve
sayıları `docs/RELEASE_CHECKLIST.md` §1'de sayılarak listelenir (2026-09-09
ölçümü: 12 düz dosya, 5 klasörlü; veritabanı Prisma'ya göre yalnız 5'ini
uygulanmış biliyor).

**Bugünkü sınır (bilinçli):** `plansVisibleToTenant` ve `listPublicPlans`
hazırdır ama fiyat sayfası, ayarlar faturalama paneli ve checkout hâlâ statik
`src/lib/billing/catalog.ts`'ten okur. Yani stüdyoda açılan bir paket — herkese
açık ya da özel — henüz hiçbir müşteri yüzeyinde satılmaz; `visibility` şu an
yalnız yönetim ekranında anlamlıdır. Üç yüzeyin `PlanVersion`'dan render'ı bu
kartın kapsamı dışındadır.

## 14. `TopicMatch` fırsat başına anahtarlı (TASK-MTQ63RR8Z0G8E)

`TopicMatch` iki tür satır tutar ve ikisi `opportunityId` ile ayrılır:

| satır | `opportunityId` | anlamı |
|---|---|---|
| K1 eşleşmesi | `NULL` | `fitScore` — kiracı × konu uyumu. Konu başına **tek** satır. |
| G0 kanıt kaydı | dolu | `g0Score` + `breakdown` — **tek bir fırsatın** puanı ve ölçüt dökümü. |

**Neden.** G0 puanı konunun değil fırsatın özelliğidir: `budgetRoleEconomy` (ağırlık 10)
`Opportunity.intendedRole`'ü, `researchAndEndUser` (ağırlık 12) o fırsatın `ConsortiumSeat`
satırlarını okur. `Opportunity.topicId` ise unique değil — aynı konuda N fırsat serbest. Tablo
`@@unique([tenantId, topicId])` iken ikinci skorlama birincinin satırının üzerine yazıyordu ve
kanıt kaydını okuyan pano, hayatta kalan satırı **iki kartta birden** çiziyordu: aynı konuda
koordinatör 44.9, ortak 48.23 ölçüldü, panoda iki kart da 48.23 gösterdi, koordinatörün kendi
detay sayfası ise 44.9 dedi. Aynı fırsat, iki ekran, iki sayı — CLAUDE.md §7 ihlali.

**Anahtar.** `@@unique([tenantId, topicId, opportunityId])`, veritabanında `NULLS NOT DISTINCT`
(Postgres ≥ 15) ile kurulur; böylece `opportunityId` NULL olan K1 satırı da konu başına tek kalır.
Prisma bu niteliği ifade edemediği için K1 satırı `findFirst` + `create`/`update` ile okunup
yazılır (`src/lib/scoring/g0-compute.ts`, `prisma/seed.ts`); fırsat satırı normal `upsert` ile.

**Okuma yüzeyleri.** Pano rozeti (`pipeline/page.tsx`) kanıt satırını **fırsat kimliğiyle** çeker
(tek toplu sorgu); detay sayfası aynı puanı `computeG0ForOpportunity` ile canlı hesaplar ve
hiçbir şey yazmaz. `Opportunity.g0Score` bir önbellek sütunudur: `persistG0` doldurur, ama tohum
verisi de yazabildiği için hiçbir ekran onu doğrudan çizmez.

**PIC değişince yeniden hesaplama (FO-384).** Kiracı PIC kaydeder, temizler veya yönetici kaldırırsa
kiracının **G0 aşamasındaki aktif** fırsatları `rescoreOpportunityG0` ile yeniden puanlanır
(`src/lib/scoring/g0-rescore-tenant.ts`). "Aktif" şemadan okunur: `stage = G0`, `status = ACTIVE`
ve `deletedAt` boş (`G0_RESCORE_SCOPE`, `src/lib/scoring/g0-compute.ts`; K-577267 seçenek A). Liste,
sayfalı devam, kuyruk işi ve yazım aynı filtreyi kullanır. G1–G4 ile `FUNDED`, `WITHDRAWN`,
`SUBMITTED`, `REJECTED`, `ABOVE_THRESHOLD` ve arşivli satırların `g0Score`, `TopicMatch.g0Score`,
`updatedAt` ve `GateDecision` kayıtları PIC değişiminde yazılmaz. Liste ile yazım arasında aşaması
değişen fırsat yazılmaz (`TopicMatch` dahil); bu `failed` değil, `archived` sayılır ve alarm
üretmez (`G0LeftScopeError`). Kapı yolu (`persistG0`, `scripts/rescore-g0.ts`) bu filtreden etkilenmez.
Puan değişmediyse `Opportunity` satırına hiç
yazılmaz; değiştiyse `updatedAt` korunur (pano "son dokunulan" sırasını bozmaz). `TopicMatch`
kanıt kaydı her koşuda yenilenir. Puan hesaplanamazsa (`coverage === 0`) saklanan değer `null`
ile değiştirilir. İstek içinde 25 sn'lik bütçe biter ve kalan fırsatlar `g0-rescore-tenant`
işine (`src/lib/jobs/tasks/g0-rescore-tenant.ts`) bırakılır; iş kiracı ve değişiklik kimliğiyle
kaldığı imleçten (`afterId`, fırsat kimliği sırası) devam eder. Kuyruğa koyamazsa `SystemAlert`
(`source: g0-rescore-after-pic`, kiracı kimliği yok) üretilir. Canlı veriye geriye dönük yazma
bu yoldan yapılmaz; `pnpm jobs:g0-rescore` ayrı bir patron kararıdır.

**Geri doldurma.** `prisma/migrations/topicmatch-per-opportunity/migration.sql` eski konu-başına
satırları şöyle ayırır: kanıt yükü taşıyan bir satır, o kiracıda o konuda **tek** canlı fırsat
varsa o fırsata bağlanır (gerçek K1 `fitScore`'u da varsa puan yeni bir fırsat satırına taşınır,
K1 satırı konu düzeyinde kalır); atfedilemiyorsa (0 veya >1 aday) `g0Score` **temizlenir** ve
sebebi `breakdown`'a yazılır — tahminle bir fırsata yapıştırılmaz. Yeniden hesaplama:
`pnpm jobs:g0-rescore -- --apply`. Geri alma: aynı klasörde `down.sql` (yıkıcı — konu başına tek
satıra çöker, yani geri alınan bozuk davranışın kendisi).

**RLS.** Yeni tablo yok; `TopicMatch` `tenant_isolation` politikasını `prisma/rls.sql`'den almaya
devam eder ve yeni sütun kiracı anahtarı değildir.

## 15. `Consent` — aydınlatma ve rıza kaydı (TASK-MTSWLANXSU0IG)

Migration: `prisma/migrations/add-consent-record.sql` · geri alma: `add-consent-record.down.sql`
(geri alma **kaydı yok eder** ve başka hiçbir tablodan yeniden üretilemez — dosyanın başındaki
dışa aktarma uyarısına bakın). RLS: `tenant_isolation` (`prisma/rls.sql` FOREACH dizisi).

**Neden var.** 2026-09-10'a kadar `grep -n "Consent" prisma/schema.prisma` sıfır sonuç
veriyordu: bir kullanıcının hangi metne, ne zaman, hangi sürümüne onay verdiği hiçbir yerde
kayıtlı değildi. GDPR md.5(2) ispat yükünü veri sorumlusuna verir; ispatlanamayan bir
aydınlatma, yapılmış olsa bile yapılmamış sayılır.

**Kapsamı envanter belirler, tercih değil.** `docs/legal/processing-register.md` 18 işleme
faaliyeti sayar. Bunlardan **yalnız biri** açık rızaya dayanır: §11 (Google/Outlook takvim
OAuth, KVKK md.5/1 / GDPR md.6(1)(a)) — ve o faaliyet bugün hiç veri yazmıyor. Hesap
oluşturma (§1) **sözleşme** temellidir (md.5/2-c / md.6(1)(b)). Bu yüzden kayıt formundaki
kutu "rıza veriyorum" demez: sözleşmeye dayanan bir işleme için rıza istemek, dayandığımız
hukuki sebebi yanlış beyan etmek ve var olmayan bir geri çekme hakkı ima etmek olurdu.

| Sütun | Not |
|---|---|
| `tenantId` | CLAUDE.md kural 1. Aydınlatma NexaGrant'a verilir ama satır, hesabın açıldığı kiracıya kapsanır — kiracı sahibi kendi üyelerinin kaydını denetleyebilir, başkasınınkini göremez |
| `userId` | FK **değil**, imhada **silinmez** (§7.1.1) |
| `kind` | `DISCLOSURE_ACK` (md.10 / md.13 aydınlatma — hukuki sebep DEĞİL) · `TERMS_ACCEPTANCE` (sözleşmenin kurulması) · `EXPLICIT_CONSENT` (md.6(1)(a) — yalnız bunda geri çekme anlamlı) |
| `purpose` | `ACCOUNT_REGISTRATION` (§1) · `CALENDAR_OAUTH` (§11, henüz satır yok) · `LEAD_INTAKE` (NG-138: hazırlık karnesi ziyaretçisinin talebinin danışman kiracısına aktarılmasına rızası; `userId = 'public-lead:<PublicLead.id>'`, hesap yok; migration `add-consent-purpose-lead-intake.sql`) |
| `documentId` + `documentVersion` | Metnin **kendisi saklanmaz**; kimliği ve sürümü saklanır. Metin `messages/{tr,en}.json` içinde `t()` anahtarı olarak yaşar, `src/app/[locale]/privacy` ve `/terms` sunar. Sürüm `src/lib/legal/consent-documents.ts`'te tek yerde beyan edilir; metin değişince **aynı commit'te** sürüm artırılır, eski satırlar eski sürümde kalır ve doğruyu söylemeye devam eder |
| `withdrawnAt` | Geri çekme **işaretlenir, silinmez**. Silinmiş bir geri çekme, hiç olmamış bir geri çekmeden ayırt edilemez |
| `ipAddress` / `userAgent` | **Bilerek yok.** İspat kaydına uyan saklama süresi §12'nin `DualApprovalStep` için savunduğu süredir (md.17(3)(e) — hesabın ömrünün ötesinde). Süresiz saklanan bir ağ tanımlayıcısı, envanterin kendi §22 boşluk #1'ine yeni bir madde ekler. İspat için gereken dört sütun zaten var: kim, hangi belge, hangi sürüm, ne zaman |

**Yazma yolu — iki tane var, ikisi de kapsanır.** Bir NexaGrant hesabı iki ayrı yerde doğar:

1. `authorize` (`src/lib/auth.ts`) — e-posta/şifre formu. Onay, kimlik bilgileriyle **birlikte**
   gelir, yani hesap var olmadan **önce** doğrulanır; onaysız kayıt reddedilir (`null` döner).
   Onay satırı hesabın açıldığı **aynı transaction** içinde yazılır: yazım düşerse kullanıcı,
   kiracı, çalışma alanı ve üyelik de geri alınır.
2. `events.createUser` (`src/lib/auth.ts`) — Google/Microsoft OAuth. Adaptör kullanıcıyı zaten
   yaratmış olduğu için burada reddetmek mümkün değil; onay, `signIn` öncesinde sunucu
   tarafında kurulan kısa ömürlü httpOnly çerezle taşınır
   (`src/lib/legal/registration-ack-cookie.ts`). Çerez yoksa satır **yazılmaz** — uydurulmuş
   bir kayıt, eksik kayıttan kötüdür — ve `SystemAlert` (`auth-registration-consent`) üretilir.

**`bindTransactionToTenant`.** Kayıt akışı `withTenant`'ı kullanamayan tek akıştır: kiracı,
ona ihtiyaç duyan transaction'ın ortasında doğar, dolayısıyla transaction açılırken
kapsanacak bir kiracı yoktur. `set_config('app.tenant_id', …, is_local => true)` kiracı id'si
oluşur oluşmaz uygulanır — `withTenantOn`'un kullandığı mekanizmanın aynısı
(`src/lib/db.ts`). Bu çağrı eklenene kadar `Membership` ve `Workspace` bu transaction'da
`app.tenant_id` hiç kurulmadan yazılıyordu; yerel SUPERUSER rolüyle çalıştığı için görünmüyordu,
`fabrika_app` (NOBYPASSRLS) rolüyle `tenant_isolation` hepsini reddederdi.


## 16. Yeni kiracı tablosunun RLS'i nereye yazılır (TASK-MTVDSSJTZCY4T)

Kural tek cümle: **kiracıya özel bir tablo kuran migration, o tablonun
politikasını aynı dosyada kurar** — `ENABLE` + `FORCE` + `tenant_isolation`,
sözcüğü sözcüğüne `prisma/rls.sql:19-21`'deki ifadeyle. `prisma/rls.sql` tek
doğruluk kaynağı olmayı sürdürür ve `pnpm db:rls` her koşuşta politikayı
yeniden kurar (`DROP POLICY IF EXISTS` + `CREATE`, idempotent); migration'daki
kopya yalnız aradaki pencereyi kapatır. O pencere varsayım değil, yayın
yönteminin kendisidir: `docs/RELEASE_CHECKLIST.md` §1 düz
`prisma/migrations/*.sql` dosyalarının kod yayınından önce **elle, tek tek**
uygulanmasını ister ve `pnpm db:rls` ayrı bir adımdır. Arada tablo, üstünde
satır düzeyi güvenlik **açık bile olmadan**, bir kiracının satırlarını tutar —
ölçüldü (2026-09-10, temiz veritabanı, üç migration uygulandı, `db:rls`
koşulmadı): `Invoice`, `TenantBillingIdentity` ve `MeetingBrief` için
`relrowsecurity=f`, politika sayısı 0; `app.tenant_id='tenant-a'` kurulu bir
`fabrika_app` benzeri rol `MeetingBrief`'te **iki kiracının** satırını da
okudu. Kapı bunu `pnpm rls:check` içindeki CHECK 4b ile kontrol eder
(`scripts/rls-migrations.ts`): migration'ın kendi `CREATE TABLE` gövdesinde
`tenantId` gören ve aynı dosyada politika bulamayan her tablo için kırmızı
yanar, tablo adını ve satırı söyleyerek — tablo `schema.prisma`'ya daha
girmemiş olsa bile. `SYSTEM_WIDE` / `NULLABLE_TENANT` istisnaları yine
`scripts/rls-models.ts`'ten okunur, böylece üç kapı "kapsandı"nın ne demek
olduğu konusunda ayrışamaz. Muafiyet listesi **yoktur**: bir tabloyu listeye
yazmak, kartın kapattığı pencereyi kalıcı hâle getirmek olurdu.

## 17. `StripeEventLog` — webhook idempotency anahtarı (TASK-MTVSBEO7VX6Y4 · ADR-0003)

Stripe webhook'unun "bu olayı zaten işledim" kaydı. Üç handler
(`syncStripeSubscription`, `handleSubscriptionCancellation`, `logInvoicePayment`)
her teslimatın başında bu tabloyu okur ve parayı yazan transaction'ın **ilk**
ifadesinde satırı ekler.

| Sütun | Tip | Not |
|---|---|---|
| `id` | `String @id @default(cuid())` | Geriye dönük dolumla gelen satırlar `gen_random_uuid()` taşır |
| `tenantId` | `String` (NOT NULL) | `tenant_isolation` politikasını almasının sebebi bu |
| `stripeEventId` | `String @unique` | Kilidi veritabanına devreden kısıt |
| `handler` | `String` | `subscription.sync` \| `subscription.cancel` \| `invoice.payment` |
| `eventCreatedAt` | `DateTime?` | NG-681: Stripe'ın `event.created` değeri (saniye). Geç gelen abonelik olayını ayırır; daha yenisi işlendiyse olay yok sayılır (NG-691), aynı saniyede başka olay varsa Stripe okunur (NG-699, `docs/BILLING.md` §4.1.2). Eski satırlarda ve `invoice.payment`'ta NULL |
| `processedAt` | `DateTime @default(now())` | Dolumda kaynak `AuditEvent.createdAt` |

**Neden `AuditEvent` yetmedi.** Anahtar önceden bir `AuditEvent` satırıydı ve
`data->>'stripeEventId'` ile aranıyordu. `AuditEvent.tenantId` nullable olduğu
için o tablo §1.1'deki `tenant_or_shared` sınıfındadır: kiracısı **olan** bir
satır ancak `app.tenant_id` o kiracıya ayarlıyken yazılabilir ve okunabilir.
Anahtar ise en sonda, paradan sonra, `withTenant`'ın **dışında** yazılıyordu.
Bugün uygulama BYPASSRLS bir rolle (`fabrika`) bağlandığı için bu görünmüyor;
`fabrika_app` altında ölçüldü: para yazıldı (`Subscription=1 CreditLedger=1`),
anahtar yazılamadı (`AuditEvent=0`), guard okuması kör
(`no tenant set: 0`), ve iptal edilmiş bir abonelik bayat bir `active`
olayının tekrar gönderimiyle ACTIVE'e dönüp aylık tahsisi ikinci kez aldı.

**Neden UNIQUE.** Oku-sonra-yaz guard'ı tekrar gönderimi çözer, aynı olayın iki
**eşzamanlı** teslimatını çözmez. Ölçüldü: kısıt kaldırıldığında 8 eşzamanlı
teslimat 8 anahtar + 8 kredi satırı yazıyor (777 yerine 6216 kredi); kısıt
yerindeyken 1 + 1. Kilit artık denetim izinden ayrıdır — `AuditEvent` satırları
yazılmaya devam eder, ama birinin silinmesi bir tekrar oynatmanın kilidini
açmaz.

**Büyüme ve budama.** Webhook başına bir satır, satır ~150 bayt. Budama işi
**bugün yok**; Stripe üç gün tekrar gönderdiği için 90 günden eski satırlar
güvenle silinebilir, ama o ayrı bir kart (bkz. ADR-0003 §Riskler).

RLS: politika `prisma/rls.sql` tenant-scoped dizisinde **ve** kendi
migration'ında (`prisma/migrations/add-stripe-event-log/migration.sql`) —
§16'nın kuralı. Geri alma: aynı dizinde `down.sql`.

## 18. Ajans ↔ kurum bağı ve toplu davet kodu (TASK-MULRQJQYM0NAM · FB KAMU B1)

Migration: `prisma/migrations/add-agency-invite-code.sql` · geri alma: `add-agency-invite-code.down.sql`
(geri alma tüm kodları ve tüm ajans bağlarını siler; kurumların hesabı ve verisi kalır).
Sonrasında `pnpm db:rls` koşulmalı.

**Model.** Ajans ayrı bir model değildir: `Tenant.kind = AGENCY` olan bir kiracıdır (varsayılan
`ORGANIZATION`). Ajans personeli o kiracının sıradan `Membership`'idir. Kodla açılan kiracı
`Tenant.agencyId` ile ajansa bağlanır; bu alan yalnız kayıtta, kodun kullanıldığı transaction'da
yazılır. Ajans silinirse bağ `SET NULL` olur.

**`AgencyInviteCode`.** `tenantId` = ajans (bu ad sayesinde `tenant_isolation` ve tüm RLS
araçları tabloyu olduğu gibi kapsar). Kodun kendisi saklanmaz: yalnız normalize edilmiş halinin
SHA-256'sı (`codeHash`) ve gösterim için son 4 karakter (`codeHint`). Kod 12 karakter,
0/O/1/I/L/U içermeyen 30 harflik alfabeden (`src/lib/agency/invite-code.ts`).
**Kullanım sınırı yok** (TASK-MUM4WVYLSH9IT, leed-fb 29.09): kod yalnız `expiresAt` (≤ 1 yıl) ve
`revokedAt` ile yönetilir. `usedCount` iç sayaçtır, ajansa gösterilmez; `CHECK (usedCount >= 0)`.
`maxUses` emekli kolon: nullable, yeni kod yazmaz, hiçbir yer okumaz (eski satırlar değerini korur).

**Kullanım.** Kayıt olan kişinin kiracısı olmadığı için koda `tenant_isolation` üzerinden
ulaşamaz. Tek kapı `public.redeem_agency_invite(code_hash)` (SECURITY DEFINER,
`search_path = public, pg_temp`): tek `UPDATE … SET usedCount = usedCount + 1 WHERE
revokedAt IS NULL AND expiresAt > now … RETURNING tenantId` (`agency-invite-no-max-uses.sql`).
Satır kilidi eşzamanlı kullanımları sıraya koyar, hiçbir kullanım kaybolmaz. Sınır olmadığı için
ret "tükendi" anlamına gelemez; kodunu kayıt formunda deneyen ajans panelde gördüğünden fazlasını
öğrenmez (TASK-MUM3TMP8HU76G Ö-1). Fonksiyon ajans
id'si ya da NULL döndürür; kodun var olup olmadığı, süresinin dolup dolmadığı dışarıdan ayırt
edilemez. `app.system_scope` fonksiyon düzeyinde açılır, çıkışta (hata dahil) geri alınır.
Reddedilen denemeler `public.note_agency_invite_rejection(code_hash)` ile `AuditEvent`'e
yalnız sebep olarak yazılır (`agency.invite.rejected`; kod, hash ve kişi yok).

**Ajans kurumun içeriğini okuyamaz.** Hiçbir RLS politikası `agencyId`'ye bakmaz. Ajans oturumu
`app.tenant_id = ajans` ile çalışır; bağlı kurumun satırları 0 döner, yazma 42501 alır
(`tests/agency-invite.live.test.ts`, `fabrika_app` ile). B2/B3'teki toplu sayılar, satır değil
sayı döndüren SECURITY DEFINER fonksiyonlarla gelecek.

## 19. Kurumun ili — `Tenant.province` (TASK-MULV3JXS1AW5X · FB KAMU)

Migration: `prisma/migrations/add-tenant-province.sql` · geri alma: `add-tenant-province.down.sql`
(sütunu siler; girilmiş iller kaybolur). Ajans panosu için ek fonksiyon:
`add-agency-funnel-province.sql` · geri alma: `add-agency-funnel-province.down.sql` (önce bu
geri alınır, sonra sütun).

**Alan.** `Tenant.province String?` (NULL = bildirilmedi ya da kurum Türkiye'de değil). Ayar
JSON'unda anahtar değil, sütun (LEED-FB kararı, 29.09.2026): B2/B3 il kırılımı bu alana
`GROUP BY` yapar.

**Değer: plaka kodu değil, il adı.** `src/lib/readiness/provinces.ts` içindeki `TR_PROVINCES`
yazımıyla birebir (`'İstanbul'`, `'Şanlıurfa'`). Karne paylaşım bağlantısı (`?il=Samsun`) ve
kamu kataloğu (`turkeyRegions`) zaten bu adları kullanıyor; tek sözlük üçüne de yeter ve arada
kod↔ad çevirisi gerekmez. Aynı 81 ad veritabanında `CHECK ("Tenant_province_check")` olarak
durur; `src/lib/province.test.ts` iki listenin ayrışmasını yakalar. Uygulamaya giren her değer
`toTenantProvince` (`src/lib/province.ts`) üzerinden geçer: listede olmayan değer hata değil,
NULL'dur (alan isteğe bağlı, kaydı durdurmaz).

**Nerede yazılır.**
- Kayıt (`src/app/[locale]/login/AuthCard.tsx`): isteğe bağlı il seçimi. Kayıtla açılan her
  kiracı `country = 'TR'` olduğundan soru her kayıtta sorulur; `provinceAppliesTo(country)` TR
  dışı bir kiracıda alanı hiç tutmaz. Karneden gelen `?il=` değeri seçimi önceden doldurur
  (`readinessSignupPath(locale, province)`).
  - Credentials dalı: `authorize` → `tenant.create({ province })`.
  - OAuth dalı: il, onay çerezi gibi 15 dakikalık httpOnly bir çerezle
    (`src/lib/registration-province-cookie.ts`) `createUser` olayına taşınır. Çerez her OAuth
    başlangıcında yazılır ya da silinir; önceki bir seçim sonraki kayda geçmez.
- Kurum ayarları (`settings/profile`): sahip/yönetici (`manage_users`) değiştirir; her
  değişiklik `AuditEvent: tenant.province.updated` (`{ from, to }`).

**`Tenant.pic` (FO-383).** Kurumun PIC'i; G0 puanı CORDIS geçmişini bununla okur. Ayarlar →
Kurumsal Profil'den sahip/yönetici (`manage_users`) girer, değiştirir, temizler; 9 hane
(`src/lib/pic.ts`). CORDIS'te karşılığı varsa kuruluş adı gösterilip onay istenir (onay sunucuda
zorunlu), karşılığı yoksa kaydedilir ve geçmiş puanı eklenmeyeceği söylenir. Silinmemiş başka bir
kiracıda duran PIC reddedilir; benzersizlik indeksi yok, yarışı PIC başına
`pg_advisory_xact_lock` kapatır. Her değişiklik `AuditEvent: tenant.pic.updated`
(`{ from, to, cordisName }`). Portaldaki gerçek sahiplik otomatik doğrulanmaz. Red mesajı gerçek
sahibi destek adresine yönlendirir; platform yöneticisi Admin → Kiracılar → kiracı detayından
PIC'i kaldırır (K-576942): zorunlu not, yalnız ekranda görülen değer silinir, `AuditEvent:
tenant.pic.removed` (`{ from, note }`, `actorId` = yönetici, `tenantId` = hedef kiracı). Kaldırma
yeniden puanlama yapmaz: `Opportunity.g0Score` ve `TopicMatch.g0Score` bir sonraki yeniden
hesaba kadar eski değerde kalır.

FO-386: "başka hesapta kayıtlı" cevabı evet/hayır olduğundan, yeni bir PIC'i soran her kayıt
kullanıcı başına sayılır (`PIC_LOOKUPS_PER_HOUR`, `UserWindowLimiter`: süreç içi, N örnek N katı
izin verir, yeniden başlatma sayacı sıfırlar). Sayım kilitten ve sorgudan önce yapılır; sınır
aşılınca hiçbir şey sorgulanmaz ve kaydedilmez. Ret `AuditEvent: tenant.pic.refused`
(`{ pic, reason }`, `reason` = `picTaken` | `rateLimited`, `actorId` = soran, `tenantId` = soranın
kiracısı) yazar; PIC'i tutan kiracı satırda geçmez, onun kaydına da satır düşmez. `rateLimited`
kullanıcı başına saatte bir satırdır.

FO-389: sayaç kayan pencerelidir (sabit pencere kenarında 2x burst vermez; reddedilen soru
sayılmaz). Davetsiz hesap (ajans davet kodundan gelmemiş: `agencyId` boş; canlı abonelik yok
[`ACTIVE`/`TRIALING`/`PAST_DUE`; pilot de bir `Subscription`'dır], ömür boyu lisans yok) saatte
`PIC_LOOKUPS_PER_HOUR_UNSOLICITED` (3) soru sorar ve her soru `PicLookupBudget` ortak günlük
bütçesinden (`PIC_UNSOLICITED_LOOKUPS_PER_DAY`, 2000) harcar. Tavan dolunca davetsiz hesap, hangi
PIC'i sorarsa sorsun, aynı `picRateLimited` cevabını (sonraki UTC gece yarısına kalan süreyle)
alır: PIC listede mi, başka kiracıda mı bilgisi verilmez. Davetli, pilot ve ücretli kiracı bütçeyi
harcamaz, tavandan etkilenmez. `tenant.pic.refused` satırı kiracı başına günde
`PIC_REFUSAL_ROWS_PER_TENANT_PER_DAY` (50) ile sebep başına (`picTaken` / `rateLimited`) sınırlıdır; ret
yine de verilir, yalnız satır yazılmaz. Sebep başına sayılır ki bir günlük `picTaken` satırı "sınır aşıldı"
satırını gizlemesin. Yeni tablo: `PicLookupBudget` (§24, `SYSTEM_WIDE`, politikasız).

FO-389 inceleme düzeltmeleri: bütçe harcaması profil işleminin içinden, uygulama havuzundan ikinci
bir bağlantı isteyemez (10 eşzamanlı davetsiz soru havuzu kilitliyordu); harcama
`picBudgetClient()` ile kendi küçük havuzunda (`PIC_BUDGET_POOL_MAX` = 2, bekleme 5 sn,
`application_name = fonbridge-pic-budget`) ve işlemden bağımsız commit olur. Bütçeye ya da
veritabanına ulaşılamazsa istek `failed` döner (tavan atlanmaz) ve kullanıcının saatlik hakkı geri
verilir (`UserWindowLimiter.refund`). Günlük tavan dolup bir soru geri çevrildiğinde UTC günü başına
tek `SystemAlert` açılır (`source: pic-budget`, `level: warn`, `dedupeKey: pic-budget-spent:<gün>`,
meta yalnız `{ day, ceiling }`; PIC, kiracı ve kullanıcı kimliği yok). Ret satırı tavanına
(`PIC_REFUSAL_ROWS_PER_TENANT_PER_DAY`) ulaşılan gün, kiracı ve sebep başına tek özet satırı
`AuditEvent: tenant.pic.refusal.capped` (`{ reason, cap }`) yazılır; sonraki retler satır
bırakmaz, tavan kalkmaz. Admin → Kiracılar → kiracı detayında ret listesinde görünür.

**RLS.** `Tenant` sistem geneli bir tablodur (`tenantId` sütunu yok), `tenant_isolation`
kapsamı dışındadır; `relrowsecurity = false`, politika 0. Yeni politika gerekmez.

**KVKK.** İl kurum düzeyinde bir veridir; kişisel veri eklenmez.

**Ajans panosu il filtresi.** `public.agency_funnel_counts_by_province(since)` —
`agency_funnel_counts` ile aynı sözleşme (ajans = çağıranın `app.tenant_id`'si, yalnız
tamsayılar), satır başına kurum türü **ve** il. Eski fonksiyon dönüş tipi değişemediği için
yerinde bırakıldı; uygulama artık yenisini çağırır. Küçük hücre kuralı (<5,
`src/lib/agency/funnel.ts`) tür × il tablosunun tamamına uygulanır: her il görünümü tek istekle
alınabildiği için satır (tür toplamı − görünen iller), sütun (il toplamı − görünen türler) ve
iller arası (genel toplam − görünen il toplamları) farklarının hiçbiri 1..4 olamaz. İli
bildirilmemiş kurumlar hiçbir il görünümünde yoktur ve her zaman gizli kütle sayılır.

## 20. Ajans bölge raporu — `AuditEvent` anlık görüntüsü (TASK-MULRR08Y9YI77 · FB KAMU B3)

Şema değişikliği yok. Rapor için ayrı bir tablo açılmadı: şema kilidi var ve leed-fb 29.09'da
**A seçeneğini** onayladı. Aylık rapor, ajansın kendi kiracısında bir `AuditEvent` satırıdır:

| Alan | Değer |
| --- | --- |
| `tenantId` | Ajans kiracısı. Asla NULL değildir, asla kurumun kiracısı değildir |
| `type` | `agency.report.generated` |
| `target` | Dönem, `YYYY-MM` (1 Ekim'deki koşu `2026-09` üretir) |
| `data` | `AgencyReportSnapshotSchema` (`src/lib/agency/report.ts`): `version`, `period`, `generatedAt`, `all`, `byOrgType`, `byProvince` |
| `actorId` | NULL (yazan cron) |

**Neden tasarım ödünü.** `AuditEvent` bir denetim izidir, rapor deposu değildir. Yine de burada
işe yarıyor, çünkü saklanan şey bir dosya değil, panonun **yayımladığı** güvenli çıktının
(`buildAgencyFunnel`: maskeli ve 5'e yuvarlanmış) kopyasıdır. Şema katıdır (`.strict()`):
kiracı id'si, kurum adı, ham sayı ya da il × tür hücresi taşıyan bir `data` doğrulamadan
geçmez. İndirme anında (`/api/agency/reports/[id]`) yazdırılabilir HTML (PDF'e tarayıcı
kaydeder) ve CSV (UTF-8 BOM) bu anlık görüntüden üretilir. R2'ye dosya yazılmaz.

**RLS.** `AuditEvent` `tenant_or_shared` kullanır. Satır `withTenant(ajans)` içinde yazılır
ve okunur; sorguda ayrıca `tenantId = ajans` koşulu vardır. Başka bir ajansın rapor id'si
404 döner.

**Tekrar.** Aynı `(tenantId, type, target)` zaten varsa koşu yeni satır yazmaz. Bunu tekil
indeks değil, uygulama kontrolü sağlar (şema kilidi). `agency-monthly-report` işi graphile-worker'da `queue: agency` ile tek tek koşar (eski Inngest
`concurrency: 1`'in karşılığı; `src/lib/jobs/schedule.ts`).

**Saklama.** `AuditEvent` için süre sınırı ve budama kodu yok (§7); satırlar kalıcıdır.
İleride bir budama işi yazılırsa `agency.report.generated` satırlarını ya dışarıda bırakmalı ya da
rapor geçmişinin o süreyle sınırlı olduğunu ajansa söylemelidir.

**İleride (C seçeneği, ayrı onay):** gerçek PDF (yeni bağımlılık), R2'de saklanan dosya ve
ayrı bir `AgencyReport` tablosu (tekil `(agencyId, period)`).

## 21. `PublicLead` — karne sonuç ekranı iletişim talebi (TASK-MULR765AR5G0C · FB KAMU)

Kayıtsız bir ziyaretçinin `/tr/fon-hazirlik` (`/en/funding-readiness`) sonuç ekranındaki formla, **açık rıza kutusunu işaretleyerek** bıraktığı iletişim talebi.

- **Kiracısız platform verisi, kişisel veri içerir (KVKK).** Ziyaretçinin hesabı yok, dolayısıyla `tenantId` de yok. Tablo `scripts/rls-models.ts` `SYSTEM_WIDE` listesinde ve `SYSTEM_SCOPE_POLICY` kümesinde. Migration: `prisma/migrations/add-public-lead.sql`.
- **DB seviyesi (NG-175 · SEC NG-170 O-1).** RLS **açık + FORCE**, tek politika `system_scope` (`ExpertPreRegistration` ile aynı gövde). Eskiden politikasızdı: kiracı oturumu (`fabrika_app` + `app.tenant_id`) her ziyaretçinin ad, e-posta, kuruluş ve `routedTenantId`'sini okuyabiliyordu (NG-170 S4: 6/6 satır). Şimdi `fabrika_app` kapsam dışında 0 satır görür ve yazamaz (hedef kiracı dahil: kiracıdaki kopya M18 tablolarındadır). `system_scope_open()` tabloyu yalnız üç amaca açar; `tenant-discovery`, `subject-scoped`, `platform-aggregate` mühürlü kapsamla da 0 satır görür. Erişim yolları ve amaçları:

  | Yol | Dosya | Amaç |
  |---|---|---|
  | Form gönderimi `submitPublicLead` | `src/lib/leads/public-lead.ts` | `public-intake` |
  | `/admin/leads` listesi `listPublicLeads` | `src/lib/leads/public-lead.ts` | `platform-admin` |
  | Gece silme `purgeOldPublicLeads` | `src/lib/leads/public-lead.ts` | `cross-tenant-job` |
  | İl → kuruluş aktarımı `forwardPublicLead` (oku, sahiplen, unmatched, geri ver) | `src/lib/leads/public-lead-intake.ts` | `cross-tenant-job` |
  | Eşleşmeyen listesi `listUnmatchedLeads` | `src/lib/leads/province-route.ts` | `platform-admin` |

  Migration: `prisma/migrations/public-lead-rls.sql` (yalnız kurulu `system_scope_open` PublicLead'i tanıyorsa açar; önce `prisma/rls.sql`, yani `pnpm db:rls`). Geri alma: `public-lead-rls.down.sql` (veri kaybı yok; aynı dağıtımda `rls.sql` ve `rls-models.ts` de geri alınmalı, yoksa sonraki `db:rls` politikayı geri koyar). Dağıtım sırası: **önce kod** (sarmalayıcılar eski DB'de de çalışır), sonra `db:rls` + migration. Ölçüm: `rls:verify` (kapsam dışı 0 / INSERT reddi / amaca kapalı) ve `tests/public-lead-rls.live.test.ts`.
- **Alanlar:** `name`, `email` (kırpılmış + küçük harf), `organisation`, `province?` (yalnız `TR_PROVINCES`), `district?`, `readinessCode?` (`<orgType>.<15 cevap>`), `readinessTotal?` / `readinessLevel?` (sunucuda `scoreReadiness` ile yeniden hesaplanır, istemciden alınmaz), `consentVersion` + `consentAt` (`PUBLIC_LEAD_CONSENT.version`, eski sürümle gelen form reddedilir), `transferConsent` (varsayılan `false`) + `transferConsentVersion?` + `transferConsentAt?` (NG-138: danışmanlığa aktarım için AYRI rıza; formun kendi rızası bunu kapsamaz), `transferConsentTenantId?` + `transferConsentOrgName?` (NG-204: rızanın verildiği kuruluşun kiracı id'si ve ziyaretçinin gördüğü ad; ikisi birlikte dolu ya da boş, CHECK `PublicLead_transfer_recipient_check`; FK yok, rıza kanıtı kiracı silinse de kalır), `source` (`fon-hazirlik`), `locale`, `ipHash?` (IP'nin `AUTH_SECRET`'tan türetilen anahtarla HMAC-SHA256'sı; yalnız hız sınırı için, ham IP saklanmaz), `createdAt`.
- **Bot koruması:** honeypot alanı (`website`) doluysa yanıt `ok` olur ama satır yazılmaz. Hız sınırı: e-posta başına 24 saatte 3, IP başına 1 saatte 10. Sayım ve yazma `pg_advisory_xact_lock` altında tek transaction'da yapılır, bu yüzden eşzamanlı istekler sınırı aşamaz.
- **Saklama:** `PUBLIC_LEAD_RETENTION_DAYS = 365` (öneri, karar patronda). Gece `public-lead-cleanup` işi (03:45 UTC) `createdAt < cutoff` tek filtresiyle siler ve silme olduysa `public_lead.purged` AuditEvent'i (`tenantId NULL`, yalnız sayı) yazar. NULL kiracılı denetim satırı yalnız `system_scope` altında yazılabildiği için silme ile denetim `withSystemScope('cross-tenant-job')` içinde tek transaction'dadır.
- **İndeksler:** `createdAt` (silme), `(email, createdAt)` ve `(ipHash, createdAt)` (hız sınırı), `(routeStatus, createdAt)` (eşleşmeyen listesi).
- KVKK: `docs/legal/processing-register.md` §18d.
- **Yönlendirme sonucu (NG-167):** `routeStatus?` (`routed` \| `unmatched`, CHECK), `routeReason?` (`province_missing` \| `province_unmapped` \| `tenant_refused` \| `consent_recipient_mismatch`), `routedTenantId?`, `routedAt?`. Rıza yoksa hiçbiri yazılmaz. Rıza var + il boş/eşlenmemiş → aktarım YOK, `unmatched` (platform admin listesi). Rıza var + il, rızanın verildiği kuruluştan (`transferConsentTenantId`) BAŞKA bir kiracıya eşli (harita sonradan taşındı ya da alıcı kaydı yok) → aktarım YOK, `unmatched/consent_recipient_mismatch` (NG-204). Bkz. §32.

## 22. `ExpertPreRegistration` — uzman ön kaydı (TASK-MVBIXPP33UK1B · FO-19 · FB-UZMAN)

Herkese açık uzman ön kayıt formunun (`POST /api/expert-preregistration`) kaydı. Kayıt hesapsızdır; e-postadaki tek kullanımlık bağlantı doğrular; ilk 100 doğrulanan uzmana "Kurucu Uzman" numarası (`founderNumber`) verilir.

- **Kiracısız platform verisi, kişisel veri içerir (KVKK).** `tenantId` yok. Tablo `scripts/rls-models.ts` `SYSTEM_WIDE` listesinde (ve `SYSTEM_SCOPE_POLICY` kümesinde); RLS **açık**, tek politika `system_scope` (FO-45, TASK-MVC6CTSCLO6LI). Migration: `prisma/migrations/add-expert-pre-registration.sql`, RLS ve kota kolonları: `expert-prereg-rls-mail-quota.sql` (geri alma: `.down.sql`, kayıpçı).
- **RLS kararı.** Canlı uygulama `fabrika_app` ile bağlanır; "deny-all" politika kaydı reddeder. `platform_read USING (true)` deseni (`Plan` tablosundaki gibi) ise tüm uzmanların kişisel verisini her kiracı oturumuna açar; kullanılmaz. Erişim bu yüzden kodda kapatılır: tek yazıcı/okuyucu `src/lib/expert-prereg/server/`, admin okuması `requirePlatformAdminApi()` arkasında.
- **DB seviyesi (FO-45, K-562266 = A).** RLS açık, tek politika `system_scope`. Uygulama rolü (`fabrika_app`) kapsam dışında 0 satır görür ve yazamaz; her okuma/yazma `withSystemScopeOn` içinde, amaçla: `public-intake` (kayıt, doğrulama), `platform-aggregate` (boş koltuk sayısı), `platform-admin` (liste, CSV). `SELECT` yetkisi kaldırılmadı: sistem kapsamı aynı yetkiyi kullanır; kaldırmak kapsamı da kırar. Ölçüm: `rls:verify` tabloyu da ölçer; `prisma/rls.sql` bloğu ve `expert-prereg-rls-mail-quota.sql` aynı politikayı taşır.
- **Bekleyen satıra yazma: token'a bağlı fonksiyonlar (NG-392 · sec-gnd B-2, PR #465).** NG-243 ziyaretçi tablolarını `public-intake` / `cookie-consent` amaçlarında yalnız-ekleme yaptı (RESTRICTIVE `intake_no_update` / `intake_no_delete`). Bu tabloda bekleyen (`pending`, `emailVerifiedAt` NULL) satır istisnaydı; istisna satırın durumuna bağlıydı, sahibine değil: id'yi bilen biri başkasının bekleyen satırını doğrulayabiliyor, yeniden yazabiliyor ya da silebiliyordu (canlı sonda: UPDATE 1, DELETE 1). İstisna kaldırıldı: `public-intake` altında bu tablonun hiçbir satırına UPDATE/DELETE ulaşmaz (0 satır). Formun üç yazımı `SECURITY DEFINER` fonksiyonlardan geçer (`prisma/migrations/expert-prereg-token-writes.sql`, çağıran tek yer `src/lib/expert-prereg/server/token-writes.ts`): `expert_prereg_verify(token, founderNumber)` — ham token'ı DB'de hash'ler, saati DB'nin `now()`'ından alır (çağıran saat geçirmez, NG-398), yalnız o bekleyen ve süresi geçmemiş satırı doğrular; `founderNumber` NULL ya da `ExpertFounderCounter`'ın o anki değeri olmalıdır, başkası hata verir. `expert_prereg_reissue(id, email, token, …)` — id VE e-postası eşleşen bekleyen satırın yalnız altı bağlantı sütununu yazar (profil, rızalar, `createdAt` değişmez). `expert_prereg_rollback(id, token, restore boolean)` — e-postası gidemeyen isteğin kendi yazımını geri alır; yalnız bağlantısı bu isteğin ham token'ı olan bekleyen satır. `restore` false → satırı sil (yeni kayıt). `restore` true → yeniden gönderimin ezdiği bağlantıyı satırın kendi `…Prev` sütunlarından geri koyar (NG-398 K2-1, sec-gnd PR #482 ikinci yeniden doğrulama C9/C10/C11): çağıran hiçbir hash, bitiş ya da IP hash'i geçirmez (eski `jsonb previous` imzası düşürüldü); yalnız şimdiki bağlantı süresi dolmamışsa çalışır, geri yazılan bitiş şimdiki bitişi aşamaz (`LEAST`), `…Prev` sütunları temizlenir (her yeniden gönderim için tek kullanımlık), `…Prev` boşsa hiçbir şey yazılmaz ve 0 döner. NG-398 K1: `lastSubmittedAt` ve posta sayaçları geri yazılmaz, başarısız posta soğumayı ve günlük kotayı tüketmiş kalır. `verifyTokenHashPrev?` / `verifyTokenExpiresAtPrev?` / `ipHashPrev?` (NG-398 K2-1): `expert_prereg_reissue` ezdiği bağlantıyı buraya kopyalar, rollback ve doğrulama temizler; yalnız bu üç fonksiyon okur/yazar, `ExpertDirectoryEntry` görünümünde yoktur. Migration aynı dosya (`ADD COLUMN IF NOT EXISTS`), geri alma `.down.sql` sütunları düşürür. Neden ham token, hash değil: saklı hash `public-intake` SELECT'iyle okunabilir, anahtar olamaz. Hepsi tek satıra dokunur, dokunduğu satır sayısını (0|1) döner; `search_path = public, pg_temp`; EXECUTE PUBLIC/anon/authenticated'dan alındı, yalnız `fabrika_app`. Tablo RLS ENABLE (FORCE değil), sahip doğrudan yazar ve kapsam açmaz. **Uyarı:** tabloya `FORCE ROW LEVEL SECURITY` eklenirse üç fonksiyon 0 satır döner, doğrulama ve yeniden gönderim kapalı başarısız olur (500/`server`). Dağıtım: migration ve kod birlikte (eski kod yeni politikada kapalı başarısız olur). Geri alma: önce kod, sonra `expert-prereg-token-writes.down.sql` (NG-243 istisnasını geri koyar, fonksiyonları düşürür; satır değişmez) ve `rls.sql` geri. Kapsam denetimi (sec-gnd K2-1, PR #468): üç fonksiyon da mühürlü bir `public-intake` kapsamı (`enter_system_scope`, mühür `system_scope_sealed()`) yoksa hiçbir şeye dokunmaz ve 0 döner; başka amaç, kapsamsız oturum ya da `SET LOCAL` ile sahte amaç → 0. **Kalan risk (sec-gnd K1-1, PR #468; patron kabulü 2026-11-28):** token'ı uygulama üretir ve postayı uygulama gönderir, DB değil. Bu yüzden `public-intake` içinde SQL koşturabilen biri (`fabrika_app` adına) bekleyen bir satırın id'sini ve e-postasını SELECT ile okuyup kendi seçtiği token'la `expert_prereg_reissue` çağırabilir, ardından aynı token'la `expert_prereg_verify` ya da `expert_prereg_rollback(restore false)` ile o bekleyen satırı doğrulayabilir ya da silebilir. Yani NG-243 B-2'nin bekleyen satırdaki etkisi iki çağrıyla sürer; DB katmanında tam kapatılamaz. NG-392'nin kapattığı: tek ifadeyle keyfi sütun yazımı, profil ve rıza değişikliği, doğrulanmış/`disabled` satıra erişim. HTTP'den istismar edilemez (token sunucuda üretilir, yalnız posta kutusuna gider); tehdit modeli `fabrika_app` adına SQL koşturan bir hata ya da enjeksiyondur. Kalıntı `tests/public-intake-append-only.live.test.ts` P3/P4'te bilinen değer olarak ölçülür; daraltılırsa test kırmızıya döner ve bu metin onunla birlikte değişir. Ölçüm: `tests/public-intake-append-only.live.test.ts` (yanlış token / saklı hash / bozuk token / süresi geçmiş / başka id ve e-posta → 0; doğru token → 1; katalog; P3/P4 kalıntı zinciri = 1; P5 kapsam dışı → 0), `rls:verify` `probeExpertPreregTokenWrites` + append-only sondası bekleyen satırla, `tests/rls-coverage.test.ts` (blok birebir, fonksiyon gövdeleri, Prisma update/delete yok).
- **Önceki bağlantının ömrü ve salt-okur amaçlar (NG-407 · sec-gnd NG-398 K3-b / K3-d).** K3-b: yeniden gönderimin `…Prev` sütunlarına koyduğu eski bağlantı, posta başarıyla gidince temizlenir: `register.ts` posta sonrası `expert_prereg_settle(id, token)` çağırır (dördüncü `SECURITY DEFINER` fonksiyon, aynı dosya; mühürlü `public-intake` kapsamı + bu isteğin ham token'ı + bekleyen satır; üç `…Prev` sütununu NULL'lar, 0|1 döner). Settle düşerse (süreç ölür, DB hatası) iki emniyet: `expert_prereg_rollback(…, restore true)` yalnız yeniden gönderimden (`lastSubmittedAt`) sonraki 10 dakika içinde geri koyar (`REISSUE_RESTORE_WINDOW_MS`; posta zaman aşımları toplamı bunun altında), gece saklama işi (`retention.ts`, `cross-tenant-job`) `lastSubmittedAt` 10 dakikadan eski satırlarda `…Prev`'i temizler. Önce: başarılı postadan sonra güncel ham token'ı bilen eski bağlantıyı istediği an geri getirebiliyordu (canlı sonda 1), sonra 0. K3-d: `platform-admin` ve `platform-aggregate` bu tabloyu yalnız okur (`admin.ts` liste, `seats.ts` kurucu sayısı); `system_scope` FOR ALL olduğu için her sütunu UPDATE, DELETE ve INSERT edebiliyorlardı (sonda 1). RESTRICTIVE `read_only_no_insert` / `read_only_no_update` / `read_only_no_delete` (`prisma/rls.sql` NG-407 bloğu, migration `expert-prereg-read-only-purposes.sql`, liste `scripts/rls-models.ts` `READ_ONLY_PURPOSE_TABLES`) bu iki amaçta yazımı kapatır: SELECT 1, UPDATE/DELETE 0, INSERT RLS reddi. `cross-tenant-job` (saklama silmesi) ve `public-intake` (form INSERT'i, DEFINER fonksiyonlar) etkilenmez. Admin konsolunda bu tabloya yazan yol yoktur; ileride biri eklenecekse ayrı bir amaç ya da DEFINER fonksiyon gerekir. Ölçüm: `rls:verify` (salt-okur-amaç ve uzman-token-yazımı sondaları), `tests/public-intake-append-only.live.test.ts` (f) ve (h) B1–B3, `tests/rls-coverage.test.ts` (blok birebir, NG-183 istisnası). Geri alma: önce kod, sonra `expert-prereg-read-only-purposes.down.sql` ve `expert-prereg-token-writes.down.sql`, `rls.sql` geri.
- **Alanlar.** `fullName`, `email` (kırpılmış + küçük harf, `@unique`), `emailVerifiedAt?`, `province` (81 il plaka kodu, `options.ts`), `title` (zorunlu "Unvan", FO-25), `organization` (zorunlu "Kurum", FO-25; sütun `String?`, FO-25 öncesi satırlar NULL; migration `add-expert-pre-registration-organization.sql`), `isFreelancer`, `expertiseAreas[]`, `roles[]`, `programmes[]`, `projectCodes?`, `orcid?` (checksum'lu, büyük harf), `linkedinUrl?` (https, linkedin.com), `languages[]` (isteğe bağlı, boş dizi geçerli, FO-25 / K-516717), `referredBy?`, `utmSource?` / `utmMedium?` / `utmCampaign?`, `kvkkAcceptedAt`, `visibilityConsentAt`, `marketingConsentAt?` (FO-144 / K-572235'ten beri yazılmaz: formda pazarlama kutusu yok, eski istemcinin gönderdiği `marketingConsent` şemada atılır; yalnız eski satırlarda dolu, yeniden kayıtta korunur; kolon ileride kutu geri gelirse diye durur), `consentTextVersion` (`kvkk-v4`, sunucu sabiti, FO-332: ürün adı NexaGrant; v3 FO-149; eski satırlar `kvkk-v1` / `kvkk-v2` / `kvkk-v3`, metinleri `content/` altında olduğu gibi durur), `locale` (`tr`/`en`: doğrulama e-postası ve yönlendirme dili), `verifyTokenHash?` (SHA-256; ham token yalnız e-postada), `verifyTokenExpiresAt?` (24 saat), `founderNumber?` (`@unique`), `status` (`pending` | `verified` | `disabled`), `ipHash?` (HMAC-SHA256; anahtar `EXPERT_PREREG_IP_SALT`, o yoksa `AUTH_SECRET`'tan türetilmiş anahtar, FO-23; ikisi de yoksa IP sınırı kapalıdır; düz IP asla saklanmaz), `verifyMailCount` / `verifyMailWindowStart?` (günlük posta kotası, FO-45 F5), `createdAt` (ilk kayıt zamanı; yeniden kayıtta değişmez, FO-26), `lastSubmittedAt?` (son gönderimin yazıya ulaştığı an: yeni satır ya da yeniden düzenlenen bağlantı; soğuma buna göre hesaplanır, FO-26).
- **M8 uzman havuzu (NG-52, K-579696 = A).** Doğrulanmış (`status = 'verified'`) satırlar M8 eşleştirme sayfasında koltuk adayı olarak gösterilir: `src/lib/expert-prereg/server/directory.ts` `listDirectoryExperts()` → `withSystemScopeOn(…, 'expert-directory', …)`. Okunan alanlar yalnız `id, founderNumber, province, isFreelancer, roles, programmes, expertiseAreas, languages` (ad, e-posta, kurum, ORCID, LinkedIn, proje kodları, IP, token YOK); kart takma adlıdır (`Uzman #n`, il, program, rol). Aday `SeatCandidate`'e yazılmaz, davet/iletişim/ücret yok (S2). DB tarafı (NG-188, SEC NG-185 F-1b): okuma `ExpertDirectoryEntry` görünümünden yapılır; `expert-directory` amacı taban tabloda hiçbir satır açmaz (`system_scope_open` false, NG-52'nin `expert_directory` politikası kaldırıldı), bu yüzden ad/e-posta/ORCID/LinkedIn/IP/token sütunları bu amaçla okunamaz. Ayrıntı aşağıda **`ExpertDirectoryEntry` (görünüm)**. Yeni tablo/sütun yok.
- **`ExpertDirectoryEntry` (görünüm, NG-188, SEC NG-185 F-1b).** M8 uzman rehberinin tek okuma yüzeyi; tablo değil, `prisma/rls.sql` + `prisma/migrations/expert-directory-view.sql` ile kurulur (`schema.prisma`'da yok, `prisma db push` görmez). Sütunlar yalnız kart: `id, founderNumber, province, isFreelancer, roles, programmes, expertiseAreas, languages` + `listOrder` (`row_number() OVER (ORDER BY founderNumber NULLS LAST, createdAt, id)`: NG-52 sırası korunur, `createdAt` dışarı çıkmaz). WHERE eski politikanın aynısı: mühürlü kapsam + amaç = `expert-directory` + `status = 'verified'` + `"visibilityConsentAt" IS NOT NULL`. Görünüm sahibinin haklarıyla çalışır (`security_invoker` kapalı); sahip `ExpertPreRegistration`'da RLS'yi atlar (FORCE yok), yani koruma bu WHERE'dir; sahip tablo sahibi değilse taban okuma RLS'ye düşer ve 0 satır döner (kapalı başarısızlık). `security_barrier = true`: çağıranın sızdıran fonksiyonu görünümün WHERE'inden önce satır görmez. Pencere fonksiyonu görünümü güncellenemez yapar (sahip haklarıyla tabloya yazma yolu yok); `fabrika_app` yalnız `SELECT` (rls.sql + `rls-app-role.sql` 3e). `db:rls` görünümü DROP + CREATE ile yeniden kurar (sapmış, fazla sütunlu görünüm OR REPLACE ile daraltılamaz). Alternatif: taban tabloda sütun düzeyi `GRANT` — `public-intake` aynı sütunları `fabrika_app` olarak okuyup yazdığı için kayıt/doğrulamayı kırar; SECURITY DEFINER küme fonksiyonu da aynı işi görürdü ama sütun kümesini katalogda görünür kılmaz ve `rls:verify`'ın sütun yoklaması `pg_attribute` yerine fonksiyon imzasını ayrıştırmak zorunda kalırdı. Ölçüm: `rls:verify` `probeExpertDirectory` (sütun kümesi, security_barrier, güncellenemezlik, kapsam dışı/düz SET/başka amaç 0, taban tablo 0, yalnız verified prob satırı, yazma reddi), `tests/system-scope.live.test.ts`, mutasyonlar `tests/rls-verify-system-scope-policy-set.live.test.ts`.
- **Rıza zamanı sunucu saatidir.** İstemci yalnız `true`/`false` gönderir; damga kayıt anında sunucuda atılır. `kvkkAccepted` ve `visibilityConsent` `true` olmadan kayıt reddedilir (`consent_required`).
- **Kurucu Uzman numarası.** Doğrulama, kayıt ile aynı `pg_advisory_xact_lock` altında tek transaction'da `max(founderNumber)+1` verir; 100'ü geçerse numara `null` kalır, uzman yine doğrulanmış sayılır. `founderNumber` `@unique` olduğu için iki doğrulama aynı numarayı alamaz. Aynı bağlantıya ikinci tıklama numarayı değiştirmez. Boş koltuk: `getRemainingFounderSeats()` = `100 − max(founderNumber)` (en az 0); doğrulamanın sıradaki numarasıyla aynı kaynak (FO-23).
- **Spam ve sınır.** Honeypot `website` doluysa 201 döner, satır yazılmaz. IP başına 1 saatte 5 gönderim (`REGISTRATION_IP_LIMIT`, aynı kilit altında sayılır) → 429. Sayım iki kaynaktan gelir: `ExpertPreRegistration.createdAt` (IP penceresinde açılan satırlar) + `ExpertPreRegAttempt` (aşağıda). Aynı e-posta, **doğrulanmış** (ya da admin'in `disabled` yaptığı) satır → 409 `already_registered`; bu 409 bir `ExpertPreRegAttempt` satırı yazar ve IP sınırını sayar (FO-26: doğrulanmış adrese tekrar tekrar gönderim IP başına sınırlanır). Aynı e-posta, **bekleyen** (`pending`) satır → yeni bağlantı ve 201 (FO-23): satır aynı transaction'da güncellenir (yeni token, yeni 24 saat, `ipHash`, `lastSubmittedAt` ve kota sayaçları bu denemeye çekilir). FO-45 (F6): satırın profili ve rızaları **değişmez** (ad, unvan, kurum, il, alanlar, `kvkkAcceptedAt`/`visibilityConsentAt`/`marketingConsentAt`/`locale`); doğrulama e-postası eski ad ve dille gider. `createdAt` **değişmez** (FO-26: ilk kayıt zamanı); bu deneme bir `ExpertPreRegAttempt` satırı da yazar, böylece IP sınırı sayar. Eski bağlantı geçersiz olur. Son gönderimden (`lastSubmittedAt`) en az 5 dk geçmeden yeniden kayıt → 429 (`RESEND_COOLDOWN_MS`; yoksa tek e-posta adresine sınırsız posta gider). Soğuma içindeki 429 bir deneme satırı yazmaz. **Günlük kota (FO-45 F5):** bir e-posta adresine 24 saatte en fazla 3 doğrulama e-postası (`EXPERT_PREREG_DAILY_MAIL_LIMIT`, `verifyMailCount` + `verifyMailWindowStart`; ilk kayıt da sayılır); aşılınca 429. Pencere, ilk postanın gönderildiği andan 24 saat sürer. Doğrulama e-postası gönderilemezse yeni satır geri silinir (`expert_prereg_rollback`, NG-392); yeniden kayıtta satırın bağlantısı (token, bitiş, IP hash'i) `…Prev` sütunlarından uzmanın elindeki önceki bağlantıya geri döner; `lastSubmittedAt` ve kota sayaçları geri alınmaz (NG-398 K1: başarısız posta soğumayı ve günlük kotayı tüketmiş kalır). Doğrulama e-postası gönderilemezse 503 döner: doğrulanamayan bir kayıt kalmaz.
- **Hata sözleşmesi.** `400 { errors: { alan: kod } }`, kodlar: `required`, `invalid`, `too_short`, `too_long`, `too_many`, `invalid_email`, `unknown_slug`, `invalid_orcid`, `invalid_url`, `consent_required`. `409 { errors: { email: 'already_registered' } }`. `503 { error: 'mail_unavailable' | 'mail_failed' }`.
- **İndeksler.** `createdAt`, `(ipHash, createdAt)` (hız sınırı), `(status, createdAt)` (admin filtresi); `email`, `verifyTokenHash`, `founderNumber` benzersiz.
- **`ExpertPreRegAttempt` (FO-26, TASK-MVBLYRLP9ID93).** IP sınırının deneme sayacı: `id`, `ipHash` (HMAC, aynı anahtar), `createdAt`. 409 ve yeniden kayıt yollarında, bir de e-postası gidemeyen yeni kayıtta yazılır (NG-393: satır geri silinir, deneme kalır; silmeyle aynı transaction'da, böylece başarısız posta IP penceresinde tam bir kez sayılır ve bozuk bir posta sunucusu tek IP'den sınırsız tetiklenemez); e-postası giden yeni satır zaten `ExpertPreRegistration.createdAt` üzerinden sayılır (çift sayım yok). `ATTEMPT_RETENTION_MS >= IP_WINDOW_MS` ve `rls.sql`'deki `'24 hours'` = `ATTEMPT_RETENTION_MS` eşitliği `src/lib/expert-prereg/server/constants.test.ts` ile kilitli. Saklama: her gönderim, `createdAt`'i 24 saatten (`ATTEMPT_RETENTION_MS`) eski satırları aynı transaction'da siler; cron işi yoktur, tablo en fazla 24 saatlik deneme tutar. Migration: `prisma/migrations/add-expert-pre-reg-attempt.sql` (geri alma: `.down.sql`, kayıpçı: sayaç sıfırlanır, `lastSubmittedAt` düşer). RLS **açık**, tek politika `system_scope` (K-562266 = A, `ExpertPreRegistration` ile aynı duruş): IP'nin HMAC'i takma adlı kişisel veridir ve tablo boşalırsa IP sınırı sıfırlanır; `fabrika_app` tabloyu yalnız `withSystemScope('public-intake')` içinde okur/yazar (`register.ts`), dışarıda 0 satır görür ve her yazma reddedilir. `SYSTEM_SCOPE_POLICY` (`scripts/rls-models.ts`), `rls.sql`'de ExpertPreRegistration bloğunun hemen altında. **Bilinçli istisna (m2, patron kararı):** bekleyen (`pending`) bir adrese gelen soğuma (`RESEND_COOLDOWN_MS`) ve günlük kota (`EXPERT_PREREG_DAILY_MAIL_LIMIT`) 429'ları deneme satırı yazmaz (`register.ts`). Bu 429'lar IP penceresine sayılmadığı için tekrarlanabilir, ama sızdırdıkları bilgi yalnız "adres bekleyen ve soğumada" (ya da aynı bekleyen adresin günlük kotası dolmuş) bilgisiyle sınırlıdır: bilinmeyen bir adres ilk denemede satır açar ve sayılır, doğrulanmış (ya da `disabled`) adres sorgusu ise her 409 bir deneme satırı yazdığı için IP sayacıyla (`REGISTRATION_IP_LIMIT`) kapalıdır. Gerekçe KVKK veri azaltımı: zaten reddedilen ve e-posta göndermeyen bir istek için gereksiz bir IP-HMAC satırı (takma adlı kişisel veri) üretilmez.
- **Saklama: karar verildi (patron, 2026-10-17, FO-50 / TASK-MVC91K7JYOWQC): 1 yıl, doğrulanmış ve doğrulanmamış kayıtlar için aynı.** Süre `EXPERT_PREREG_RETENTION_DAYS = 365` (`src/lib/expert-prereg/server/constants.ts`). Gece `expert-prereg-cleanup` işi (03:55 UTC) `createdAt < cutoff` satırlarını siler (`src/lib/expert-prereg/server/retention.ts`); silme olduysa `expert_prereg.purged` AuditEvent'i (`tenantId NULL`, yalnız sayı) aynı transaction'da yazılır, `cross-tenant-job` amacıyla. En yüksek `founderNumber` taşıyan satır da silinir (K-568932 = A); verilen son numara `ExpertFounderCounter` (§22a) içinde korunur, numara yeniden verilmez, koltuk sayısı (`100 − max`) değişmez.
- **Admin.** `listExpertPreRegistrations(filters)` ve `GET /api/admin/expert-preregistrations/export.csv` (filtreler: `province`, `area`, `status`, `q`). Yalnız platform admin; yetkisizde satır okunmaz (401/403). CSV: `ad, e-posta, il, alanlar, roller, programlar, durum, founderNumber, createdAt, lastSubmittedAt`, UTF-8 BOM, CRLF, formül kaçışlı (`= + - @`).

### 22a. `ExpertFounderCounter` — Kurucu Uzman numara sayacı (FO-50 · K-568932 = A)

Verilen son Kurucu Uzman numarası. Tek satır (`id = 1`, `CHECK ("id" = 1)`); `lastNumber` yalnız artar (`CHECK ("lastNumber" >= 0)`). **"Yalnız artar" DB'de zorlanır (crw-fb Ö-1):** `BEFORE UPDATE` trigger'ı `ExpertFounderCounter_no_decrease` (`expert_founder_counter_no_decrease()`) değeri düşüren her UPDATE'i her rol için reddeder (`check_violation`); `fabrika_app`'in tabloda `DELETE`/`TRUNCATE` yetkisi yoktur (migration, `prisma/rls.sql` ve `prisma/rls-app-role.sql` üçü de geri alır, çünkü `db:rls-role` tüm tablolara DELETE verir). Sahip rolü test değerini DELETE + INSERT ile geri koyar (`tests/helpers/expert-prereg-live-lock.ts`). Neden ayrı: numara satırlardan (`max + 1`) türetilseydi 1 yıllık silme en yüksek numaralı satırı silemezdi (numara yeniden verilirdi); sayaç sayesinde satır tamamen silinir, numara ve koltuk yerinde kalır.

- **Alanlar.** `id Int @id @default(1)`, `lastNumber Int @default(0)`, `updatedAt`.
- **Kiracısız platform verisi, kişisel veri YOK.** `SYSTEM_WIDE` ve `SYSTEM_SCOPE_POLICY` listesinde (`scripts/rls-models.ts`); RLS **açık**, tek politika `system_scope` (`ExpertPreRegistration` ile aynı gövde; `prisma/rls.sql` ve migration aynı bloğu taşır). `fabrika_app` kapsam dışında 0 satır görür, yazamaz. Amaçlar: `public-intake` (doğrulama: oku + artır), `platform-aggregate` (boş koltuk: oku), `cross-tenant-job` (gece silme: satırlardaki en yüksek numaraya çek). `rls:verify` bu tabloyu da ölçer (ölçüm rolünde DELETE/TRUNCATE olmadığı dahil).
- **Yazıcılar.** Yalnız `src/lib/expert-prereg/server/founder-counter.ts` (`lastFounderNumberGiven`, `recordFounderNumberGiven`), `EXPERT_PREREG_LOCK_KEY` advisory kilidi altında. `recordFounderNumberGiven` tek SQL'dir (`INSERT … ON CONFLICT DO UPDATE … WHERE EXCLUDED > stored`): değer büyük değilse hiçbir şey yazmaz, `updatedAt` "son numara verilme anı" olarak kalır; gece silme işinin ikinci koşusu satıra dokunmaz (crw-fb Ö-2).
- **Migration.** `prisma/migrations/add-expert-founder-counter.sql`: tabloyu kurar, başlangıç değeri mevcut satırlardaki en yüksek `founderNumber` (`ON CONFLICT … WHERE EXCLUDED > stored`: tekrar koşu ya da geç koşu sayacı asla düşürmez). İdempotent. `prisma db push` ile kurulmuş, satırı olmayan bir DB'de de kod doğru numarayı verir (satırlardaki en yüksek numara sayılır). Geri alma: `.down.sql` (tabloyu düşürür; en yüksek numaralı satır silinmişse kayıpçı — kodla birlikte geri alınmalı).

## 23. `BlogPost` — herkese açık blog yazıları (AKTAR-MURBCJ0A-1 · okuma süresi TASK-MVDSY96TB1EPM · FO-84 · `readTime` kaldırıldı TASK-MVDVCQW3GI94J · FO-87)

`/[locale]/blog`, `/[locale]/blog/<slug>` ve ana sayfadaki blog bölümünün yazıları; tek yazıcı `/admin/blog` (`requirePlatformAdmin`).

- **Kiracısız platform verisi.** `tenantId` yok; `scripts/rls-models.ts` `SYSTEM_WIDE` listesinde, RLS kapalı (politikasız, `add-blog-post.sql` açıkça `DISABLE` eder). Yazma `src/lib/blog.ts` üzerinden, her yazma bir `AuditEvent` ile aynı transaction'da.
- **Okuma süresi = `readMinutes Int` (NOT NULL, dakika, 1–120).** Sınır DB'de `CHECK BlogPost_readMinutes_range`, kodda `BLOG_READ_MINUTES` (`src/lib/blog-read-time.ts`), sunucu doğrulamasında zod (`validateBlogInput` → `invalid_read_time`). Sayfalar metni **okuyucunun** dilinde `t('blog.readMinutes', { min })` ile yazar (tr `"{min} dk okuma"`, en `"{min} min read"`). Admin formu `type="number"`; yeni yazıda içerikten `estimateReadMinutes` ile dolar, admin elle değiştirince tahmin durur.
- **Migration'lar (sırayla):**
  - `prisma/migrations/blog-read-minutes.sql` (FO-84): kolon + CHECK + backfill. Backfill `readTime`'taki ilk tamsayıyı alır, 1–120 ise o; değilse içerikten `estimateReadMinutes` ile aynı sayımı yapar, en az 1. `readTime` artık yoksa backfill ve `DROP NOT NULL` atlanır, böylece dosya her koşuda idempotent kalır. Geri alma: `blog-read-minutes.down.sql` (`readTime`'ı dakikadan Türkçe "N dk okuma" olarak yeniden yazar, NOT NULL'ı geri koyar, kolonu düşürür).
  - `prisma/migrations/drop-blog-read-time.sql` (FO-87): `readMinutes` NOT NULL olur, eski serbest metin `readTime` kolonu düşer. NULL `readMinutes` varsa doldurmaz, `RAISE EXCEPTION` ile durur; tek doldurucu `blog-read-minutes.sql`'dir. Canlı sıra: önce kod, sonra bu dosya. Geri alma: `drop-blog-read-time.down.sql` (`readTime TEXT` döner, "N dk okuma" ile dolar, `readMinutes` yeniden nullable olur); önce down, sonra kod.

## 24. Partner Search ilanları (FO-58 · TASK-MVCH1YZXDOED · PS-K1)

Funding & Tenders Portal "Partner search" ilanları (keşif: `docs/agent-results/TASK-MVCGPI6V3RM1F-be-fb.md`, plan: `…-leed-fb.md`). Bu kart yalnız şemayı ekler; yazıcı K2 ingestor'dur. Migration: `prisma/migrations/add-partner-search.sql` (geri alma: `add-partner-search.down.sql`, `scripts/apply-migrations.sh --down` ile).

- **Kiracısız referans veri (CORDIS gibi).** `PartnerSearchAnnouncement`, `PartnerProfileSnapshot`, `PartnerSearchIngestionRun`, `UnmatchedOrganization`, `PartnerSearchTopicStat`, `PicLookupBudget`, `PlatformSetting` → `tenantId` yok, politika yok, `scripts/rls-models.ts` `SYSTEM_WIDE`'da; migration RLS'i açıkça `DISABLE` eder (Supabase `ensure_rls`, CHECK 4c).
- **Kişi verisi yok (GDPR).** Person Profile ilanları satır olarak hiçbir tabloda tutulmaz; `PartnerSearchTopicStat(topicIdentifier → personAnnouncementCount)` yalnız anonim sayıdır. `raw` alanına allowlist'teki alanlar yazılır, `ecasId` asla.
- **`PartnerSearchAnnouncement`:** `externalId` (portal anahtarı, unique), `topicIdentifier` → `Topic.identifier` (FK, `ON DELETE CASCADE`), `callIdentifier?`, `type` (`EXPERTISE_REQUEST|EXPERTISE_OFFER`), `description VARCHAR(500)`, `publishedAt?`, `lastSeenAt`, `withdrawnAt?`, `organizationPic?` (eşleşince `CordisOrganization.organisationId`), `organizationName`, `organizationType` (`HES|REC|PRC|PUB|OTH`, varsayılan `OTH`) + `isSme`, `country` (ISO2), `city?`, `keywords`/`programmeCodes` (JSON dizi), `source` (`PORTAL_API|TOPIC_HTML`). İndeksler: `topicIdentifier`, `organizationPic`, `country`, `type`, `lastSeenAt`.
- **`PartnerProfileSnapshot`:** PIC başına son portal profili (her çekimde üzerine yazılır): ad, tip, ülke/şehir, açıklama, anahtar kelimeler, `projectCount`, `announcementCount`, `programmes`, `topCollaborators`, `fetchedAt`. FK yok: profil CORDIS'te olmayan bir kuruma ait olabilir.
- **`PartnerSearchIngestionRun`:** koşu kaydı — `trigger` (`FULL|INCREMENTAL|MANUAL`), `status` (`RUNNING|SUCCESS|PARTIAL|FAILED`), `topicsScanned`, `created`, `updated`, `withdrawn`, `personAnnouncementCount`, `error`.
- **`PartnerSearchAnnouncement.missedScans`** (`INT`, varsayılan `0`): portal taramasında art arda kaç kez görülmediği. Portal geri çekilen ilanların kimliğini vermez (yalnız sayı döner), bu yüzden `withdrawnAt` iki ardışık taramada yokluktan (`WITHDRAW_AFTER_MISSED_SCANS = 2`) hesaplanır; satır yeniden görülünce sayaç sıfırlanır. Migration: `prisma/migrations/add-partner-search-missed-scans.sql` (idempotent `ADD COLUMN IF NOT EXISTS`).
- **`PartnerSearchAnnouncement.missedScanAt`** (`TIMESTAMP(3)`, NULL olabilir): son sayılan kaybın UTC günü. Aynı UTC gününde ikinci bir koşu (03:00 gece koşusu + K1 artımlı koşu, ya da düşen koşunun yeniden çalıştırılması) aynı boşluğu ikinci kez saymaz; `withdrawnAt` iki **farklı günde** yokluktan sonra yazılır. Migration: `prisma/migrations/add-partner-search-missed-scan-day.sql` (`ADD COLUMN IF NOT EXISTS`; geri alma `.down.sql`).
- **Partner Search saklama (FO-65 F4):** `partner-search-retention` işi (03:15 UTC, `partner-search` kuyruğu, bayrak kapalıyken no-op) — CLOSED topic'in ilanları `lastSeenAt` + 90 gün, `withdrawnAt` + 30 gün sonra silinir; `source='partner_search'` `RawFetch` satırları CLOSED topic için `fetchedAt` + 90 gün. Kod: `src/modules/m1/server/partner-search/retention.ts`.
- **Partner Search özet maskesi (FO-65 F3):** `summary` metnindeki e-posta ve telefon, `description`'a ve `RawFetch.payload`'a yazılmadan önce `[email]` / `[phone]` olur. Kural tek yerde: `src/modules/m1/server/partner-search/mask.ts` (`maskContact`).
- **`PlatformSetting`:** platform geneli anahtar/değer bayrakları (`key` PK, `value` JSONB, `updatedAt`). Kiracısız, politikasız, `SYSTEM_WIDE`; RLS migration'da açıkça `DISABLE` edilir (CHECK 4c). İlk anahtar: `partner_search_ingestion_enabled` (varsayılan `false`; `isPartnerSearchIngestionEnabled()` yalnız `true` değeriyle açık sayar, okuma hatasında kapalı kalır). Migration: `prisma/migrations/add-platform-setting.sql` (`ON CONFLICT DO NOTHING`, operatörün değiştirdiği değeri ezmez). **Yazma (FO-65 F2):** `fabrika_app` tabloda yalnız `SELECT` hakkına sahip ve yazıcı fonksiyonu da **çağıramaz** (`EXECUTE` yalnız sahipte, PR #163 crw-fb B1). Tek yazma yolu `set_platform_setting(key, value, actor)` (SECURITY DEFINER, yalnız bu anahtar ve boolean değer; `actor` boş/NULL ise ya da silinmemiş bir `isPlatformAdmin` kullanıcısı değilse reddeder) — satırı yazar ve aynı çağrıda `AuditEvent` (`type='platform.setting.changed'`, `actorId` = admin `User.id`, `tenantId` NULL, `system_scope` sahip yolu) üretir. Uygulama tarafı: `setPartnerSearchIngestionFlag(ownerDb, enabled, actorId)` — `ownerDb` sahip bağlantısıdır (uygulamanın `prisma`'sı değil), `actorId` oturumdaki adminin id'si. Migration: `prisma/migrations/platform-setting-write-guard.sql` (+ `.down.sql`); `prisma/rls-app-role.sql` yeniden koşunca da `REVOKE`'u tekrarlar.
- **`PicLookupBudget` (FO-389):** davetsiz hesapların PIC sorguları için günlük **ortak** bütçe sayacı (`day` `'YYYY-MM-DD'` UTC PK, `count`, `updatedAt`). Kiracısız (sayaç tüm davetsiz hesaplar için tek), politikasız, `scripts/rls-models.ts` `SYSTEM_WIDE`'da; migration RLS'i açıkça `DISABLE` eder (CHECK 4c). **Politika gerekçesi:** satırda kiracı ya da kişi verisi yok, yalnız bir gün ve bir sayı; hangi hesabın sorduğu kaydedilmez. Tek yazıcı `src/lib/pic-budget.ts` `spendUnsolicitedPicLookup`: tek atomik `INSERT … ON CONFLICT (day) DO UPDATE … WHERE count < tavan RETURNING` (yarışta tavanı aşamaz, çok süreç/yeniden başlatmada aynı satırı görür). Harcama profil işleminin **dışında**, kendi bağlantısında commit olur (kaydı geri alınan soru da sayılır). Tavan `PIC_UNSOLICITED_LOOKUPS_PER_DAY` (`src/lib/pic.ts`, 2000). `fabrika_app` yalnız `SELECT, INSERT, UPDATE` alır; `DELETE`/`TRUNCATE` geri alınmıştır (`rls-app-role.sql`). Eski günlerin satırları tutulur (günde 1 satır). Migration: `prisma/migrations/add-pic-lookup-budget.sql` (+ `.down.sql`).
- **`UnmatchedOrganization`:** CORDIS'te karşılığı bulunamayan ilan sahibi kurumlar. Tekil anahtar `matchKey` = `pic:<PIC>` ya da `name:<ÜLKE>:<normalize ad>` (`matchKeyFor`; PIC ve ad ikisi de boşsa anahtar yok, satır yazılmaz); `resolvedPic` eşleşme sonradan bulununca doldurulur (admin konsolunda elle eşleme, audit'li: FO-64). Ingestor `matchPic` yine `unmatched` dönerse ilanın `organizationPic`'ini bu satırın `resolvedPic`'inden yazar; elle eşleme sonraki taramada silinmez ve aynı kurumun yeni ilanları da bağlanır (FO-64 inceleme B1). Otomatik eşleşme (`matched`) her zaman önceliklidir.
- **PIC eşleme:** `src/modules/m1/server/partner-search/match-pic.ts` `matchPic` (saf): 1) tam PIC, 2) aynı ülkede ad benzerliği (`normalizeOrgName` + aksan temizliği, Levenshtein oranı, eşik varsayılan `0.9`), 3) aksi halde `unmatched`. Ülkesiz kayıt bulanık eşleşmez. Bulanık eşleşme için üç ek koşul (FO-58 D1 / FO-116): **PIC önceliği**: ilanın PIC'i gelmişse ve CORDIS'te yoksa bulanık eşlemeye düşülmez, `unmatched` + `pic:<PIC>` anahtarı döner (PIC tüzel kişinin kimliğidir); **fark payı** `DEFAULT_PIC_MATCH_MARGIN = 0.05`: birinci ile ikinci en iyi aday (aynı `organisationId` rakip sayılmaz) arasındaki fark bunun altındaysa `unmatched` (eşit iki aday dahil); **token koruması**: ortak olmayan kelimeler birebir eşleşen tek-harf yazım hatası çiftleri olmalı (4+ harf; `MADIRD`/`MADRID` kabul, `PAVIA`/`PADOVA` ve `SURREY`/`SUSSEX` red). Ad normalize olunca boş kalırsa (ör. yalnız `GmbH`) `matchKeyFor` ham adı büyük harfle kullanır. Ham ad da boşsa (`''`, yalnız boşluk) ve PIC yoksa `matchKeyFor` `null` döner (`PicMatch.unmatched.matchKey: string | null`): iki adsız kurumu ayıracak bir şey yoktur, ortak `name:<ÜLKE>:` anahtarı onları birleştirirdi; K2 bu durumda `UnmatchedOrganization` satırı yazmaz. Adım 1 (tam PIC) ülkeden bağımsız tüm kurumlara karşı yapılır (K2 PIC ile ülke filtresi olmadan arar); adım 2 (bulanık) yalnız aynı ülkedeki adayları okur.
- **`CordisOrganization` additive alanlar:** `hasActiveAnnouncements` (varsayılan `false`), `lastAnnouncementAt?`, `portalProfileFetchedAt?`. Sabit varsayılanlı `ADD COLUMN` PG 11+'da yalnız metadata'dır; hiçbir CORDIS değeri değişmez (dev klonunda satır md5'i öncesi/sonrası aynı ölçüldü).
- **Kiracıya özel tek tablo: `PartnerSearchQuotaUsage`** (`tenantId`, `month` `'YYYY-MM'` UTC, `count`; tekil `(tenantId, month)`; FK `Tenant` `ON DELETE CASCADE`). Discover sorgu sayacı; strict `tenant_isolation` hem migration'da hem `prisma/rls.sql`'de, yazımlar `withTenant` içinde. **Yazan (FO-61):** `consumePartnerSearchQuery` (`src/modules/m1/server/partner-search/api.ts`) — tek `INSERT … ON CONFLICT (tenantId, month) DO UPDATE SET count = count + 1 WHERE count < limit RETURNING count`; satır dönmezse ay dolmuştur (429). Eşzamanlı istekler satır kilidinde sıraya girer; limit plan kataloğundan (`PlanGrant.limits.partner_search_queries_monthly`). Sayaç, okuduğu sayfayla aynı `withTenant` işleminde artar: okuma düşerse sayaç geri alınır. Yeni tablo/sütun yok.
- **Seed yok:** tablolar portaldan gelen veriyle dolar; sahte ilan yazmak kanıt disiplinine (CLAUDE.md §7) aykırı olurdu.

## 25. M17 Interreg Ön Değerlendirme (FO-186 · TASK-MVRIV9LCDHYKO)

Plan: `docs/agent-results/FO-185-leed-fb.md` (kartta "M15"; M15 Post-Award'a ait olduğundan modül kimliği **M17**, anahtar `interreg-review`). Çıktı **iç ön değerlendirmedir, resmî puan değildir**. Rubrik kaynağı: FO-187 (`docs/agent-results/TASK-MVRIVI9Y62503-crw2-fb.md` §1.3, §5) — Annex 7 Quality Assessment Grid, 14 alt kriter × 4 = 56, yarım puan, 0 yok, eşik 37, eleme 1.1/1.2/5.1 < 3. **FO-185 taslağı (7 ölçüt / 100 puan / ağırlık) geçersizdir**; ağırlık ve 0..100 ham puan bu modelde yoktur. Migration: `prisma/migrations/add-interreg-review.sql` (geri alma: `.down.sql`). Rubrik tabloları (`InterregRubric`, `InterregRubricCriterion`) **platform referans verisidir** (`Plan` gibi `platform_read` + `platform_no_*`; uygulama rolü okur, yazamaz). Yazma yalnız politikayla değil yetkiyle de kapalıdır: `fabrika_app`'in bu iki tabloda yalnız `SELECT` yetkisi var; `INSERT/UPDATE/DELETE/TRUNCATE` REVOKE edilmiştir (se-fb D3; migration + `prisma/rls-app-role.sql` adım 3c + `prisma/rls.sql`, çünkü `db:rls-role` her koşuda tüm tablolara DML verir). Diğer üç tablo kiracıya özel; strict `tenant_isolation` hem migration'da hem `prisma/rls.sql`'de, tüm erişim `withTenant` içinde ve yükleyen kullanıcıya daraltılmış (`tenantId` + `userId`).

- **`InterregRubric`:** bir programın bir çağrı/proje türü için yayımladığı değerlendirme tablosu, veri olarak. `id` okunur bir anahtar (`interreg-next-bsb.call2.regular`), `programme`, `label`, `isDefault`, `allowedMarks` (JSONB sayı dizisi, BSB: `[1,1.5,…,4]`), `maxRaw`/`passRaw` `Decimal(6,1)` (BSB: 56 / 37; `passRaw` null = toplam eşiği yok), `budgetMinMinor`/`budgetMaxMinor` + `currency` (cent, BSB Regular: 50 000 100 – 150 000 000 EUR), `maxDurationMonths`, `source` (JSONB: tablo/prosedür adı, URL, değerlendirici kılavuzunun durumu), `tieBreak`, `programChecks` (JSONB; kural + kaynak sayfa). **Yayımlanmış bir tablo yerinde değiştirilmez**; revize tablo yeni `id` olur (analizler eski tabloya bağlı kalır).
- **`InterregRubricCriterion`:** tablonun alt kriteri: `criterionKey` (tekil `(rubricId, criterionKey)`), `officialRef` (`1.1`…`7.2`), `section`, `group` (`strategic|operational`), `name`, `position`, `maxMark` `Decimal(4,1)`, `knockoutBelow?` (bu puanın altı = eleme), `subQuestions`/`afSections` (JSONB), `evidenceExpectation?`. FK rubrik `ON DELETE CASCADE`.
- **Puan aritmetiği** (`src/modules/m17/rubric.ts`, saf): `raw = Σ mark`, `score100 = round(raw/maxRaw×100, 1)`, geçer = `raw ≥ passRaw` ∧ hiçbir `mark < knockoutBelow`. Kodda rakam yok; hepsi rubrik satırından.
- **Seed:** `prisma/seed-data/interreg-rubrics.ts` → `prisma/seed-interreg-rubrics.ts` (`pnpm db:seed` içinde; demo değil, her ortamda gerekir). Upsert, iki kez koşması aynı satırları yazar; `rubricProblems` tutarsız tabloyu (Σ maxMark ≠ maxRaw vb.) yazmadan reddeder. `id` zaten varsa puanlama kimliği (`maxRaw`, `passRaw`, `allowedMarks`, kriter anahtarları ve her birinin `maxMark`/`knockoutBelow`'u) veriyle aynı olmalıdır; değilse seed "yeni id kullan" diyerek durur (crw2 B1). Metin düzeltmesi (ad, alt soru, kaynak) yerinde yazılır. Yazımdan sonra rubrik DB'den okunur ve yeniden denetlenir (sütunun yuvarladığı bir değer burada yakalanır); her rubrik tek transaction'dır, reddedilen koşu iz bırakmaz. Test: `tests/m17-interreg-rubric-seed.live.test.ts`; seed verisi FO-187 §5.2 ile alan alan `tests/fixtures/m17/fo187-bsb-call2-regular.json` altın dosyasına karşı sınanır. **Puanlamadan önce:** F2 puan yazıcısı rubriği `loadScorableRubric(tenantId, id)` (`src/modules/m17/server/rubrics.ts`) ile okur; DB'deki hâl `rubricProblems`'ten geçmezse `ScorableRubricError('rubric_inconsistent')` fırlatır (FO-196), `getRubric` ile ham okuyup `scoreMarks`'a vermez. Yalnız tam metni FO-187'de olan BSB 2. çağrı Regular tohumlanır; SSP (12 × 4 = 48, eşik 32) alt soruları çıkarılınca yeni kayıt olarak eklenir.

- **`InterregAnalysis`:** bir çağrı rehberi + bir proje dosyası, bir rubriğe karşı (`rubricId` zorunlu, FK `ON DELETE RESTRICT`; oluştururken verilmezse `isDefault` rubrik). `status` (`InterregAnalysisStatus`): `UPLOADING` → (`call` çıkarıldı) `CALL_READY` → (iki metin de var) `READY` → F2: `ANALYZING` → `DONE` | `FAILED`. `EXTRACTING` asenkron çıkarıcı için ayrılmıştır; F1 rotası istek içinde çıkarır ve bu durumu yazmaz. Her belge için `<slot>FileName`, `<slot>Format` (`InterregDocFormat`: `PDF|DOCX|MD|TXT`), `<slot>Pages` (yalnız PDF), `<slot>Chars`, `<slot>Text`, `<slot>ExtractedAt`, `<slot>TextExpiresAt` (`slot` = `call` | `project`). **Yüklenen dosyanın baytları hiçbir yerde saklanmaz**; yalnız çıkarılan metin, **yuva başına** 30 gün: çağrı rehberi ve proje dosyası ayrı ayrı, kendi yüklemesinden itibaren süre alır (`callTextExpiresAt`, `projectTextExpiresAt`; FO-195 B5, lider kararı 2026-10-28; eski tek `textExpiresAt` kaldırıldı). Bir yuvanın yeniden yüklenmesi yalnız o yuvanın süresini yeniler. CHECK `InterregAnalysis_text_expiry_pair`: bir yuvanın metni varsa süresi de vardır, yoksa ikisi de NULL (süresiz kalan metin DB düzeyinde yazılamaz). Kısmi indeksler `InterregAnalysis_callTextExpiresAt_idx` / `…projectTextExpiresAt_idx` (`WHERE … IS NOT NULL`, temizleme işi için; Prisma şemasında değil migration'da). Migration `add-interreg-slot-retention.sql` (+ `.down.sql`): eski satırlar için süre `COALESCE(<slot>ExtractedAt, updatedAt) + 30 gün`. **Temizleme işi `m17-text-retention`** (her gece 03:35 UTC, `src/lib/jobs/tasks/m17-text-retention.ts` → `purgeExpiredInterregText`, `src/modules/m17/server/retention.ts`): süresi dolan yuvanın **tamamını** (`FileName`, `Format`, `Pages`, `Chars`, `Text`, `ExtractedAt`, `TextExpiresAt`) NULL yapar, etkilenen analizlerin `status`'unu aynı SQL kuralıyla yeniden hesaplar (`STATUS_FROM_TEXTS_SQL`, `src/modules/m17/server/status.ts`: iki metin → `READY`, yalnız çağrı → `CALL_READY`, yoksa `UPLOADING`) ve o analizlerin `InterregAnalysisResult` / `InterregCriterionMark` satırlarını siler (kanıt alıntıları metinden türer, metin gidince alıntı kalamaz). `ANALYZING` durumundaki analizin `status`'u değişmez (metin yine silinir; F2 sözleşmesi: NULL metin = süresi dolmuş, yeniden yükleme iste). İş idempotenttir (her yuva kendi süresiyle filtrelenir, ikinci koşu 0 satır), 500'lük gruplarla çalışır, `withSystemScope('cross-tenant-job', 'm17-text-retention.purge')` ile kiracılar arası okur; hata `SystemAlert` (`error`) yazar ve yeniden denenir. Kullanıcı `DELETE` ile her an siler. FK `Tenant` ve `User` `ON DELETE CASCADE`: kullanıcı ya da kiracı silinince yüklemeler, sonuçlar ve işaretler de gider (canlı test: `tests/m17-text-retention.live.test.ts`, `tests/gdpr-data-subject.live.test.ts`). Dışa aktarma ve KVKK silme kapsamı: ADR-0010 Ek A.4 (76–78). Tekil `(id, tenantId)` ve `(id, tenantId, rubricId)`: alt tabloların bileşik FK hedefleri. Durum kuralı tek yerdedir: `STATUS_FROM_TEXTS_SQL` (`saveDocument` kilitli satırda, temizleme işi toplu UPDATE'te kullanır); gerçek DB testi `tests/m17-interreg-analyses.live.test.ts`. İndeks `(tenantId, userId, createdAt)` liste için.
- **`InterregAnalysisResult`:** F2 LLM çıktısı, analiz başına en çok bir satır (`analysisId` tekil). `rawScore` `Decimal(6,1)` (rubriğin ölçeğinde, BSB: 14..56), `score100` `Decimal(4,1)` (orantılı görünüm, iç tahmin), `passesThresholds`, `knockouts` (JSONB: eşiğin altındaki `criterionKey`'ler), `reportMarkdown`, `redFlags`/`improvements` (JSONB dizi), `rewriteSample` (JSONB), `programChecks` (JSONB `[{key, status: met|missing|unclear, note}]` — tablonun dışındaki program kuralları; FO-188, `add-interreg-f2-result.sql`), `model`, `promptHash`. Rubrik sürümü analizin `rubricId`'sidir. FK `(analysisId, tenantId)` → `InterregAnalysis(id, tenantId)` `CASCADE`: başka kiracının analizine sonuç yazılamaz (FK denetimi RLS'den geçmez, bu yüzden tek kolonlu FK yetmezdi — se-fb D1). F1'de yazan yok. Yeni bir belge yüklenince silinir (eski sonuç yeni metne ait değildir). F2'de yazan: `src/modules/m17/server/evaluate.ts` (`POST /api/interreg-review/analyses/[id]/evaluate`).
- **`InterregCriterionMark`:** alt kriter başına puan (F2): `rubricId` (analizin `rubricId`'sinin kopyası), `criterionId`; iki bileşik FK: `(analysisId, tenantId, rubricId)` → `InterregAnalysis(id, tenantId, rubricId)` `CASCADE` ve `(criterionId, rubricId)` → `InterregRubricCriterion(id, rubricId)` `RESTRICT` (tekil `(id, rubricId)`). Böylece puan yalnız kendi kiracısının analizine ve o analizin rubriğindeki bir kritere bağlanabilir (se-fb D1, crw2 Ö5). `mark` `Decimal(4,1)` (rubriğin `allowedMarks`'ından biri — `scoreMarks` doğrular), `strengths`/`weaknesses` (JSONB), `evidenceQuote?`, `evidenceLocator?` (ilk kanıt), `evidence` (JSONB `[{quote, location}]` — tüm kanıtlar; FO-188); tekil `(analysisId, criterionId)`. Ağırlık yok (Annex 7 ek ağırlık uygulamaz). F2'de `evaluate.ts` yazar.
- **CHECK yok:** puan ölçeği F2 yazıcısında `scoreMarks` ile doğrulanır (`prisma db push` ile kurulmuş bir DB'de `CREATE TABLE IF NOT EXISTS` içindeki CHECK kaybolur — add-blog-post.sql notu).
- **Analiz seed'i yok:** analiz satırları kullanıcı yüklemesiyle oluşur.

## 26. `SeatCandidate.score` tek ölçek 0–100 (FO-147 · TASK-MVO2QV0INUNSW)

Kolonu iki puanlayıcı yazar: konsorsiyum oluşturucunun "Aday Bul"u (`src/lib/scoring/consortium.ts`) ve
koltuk eşleştiricisi (`src/modules/m8/server/matching.ts`). Boyutları farklıdır, saklanan sayı aynı
tabloda kıyaslanır; ikisi de sonucu kendi maksimumuna oranla `normalizeSeatScore()`'a
(`src/lib/scoring/seat-score.ts`) verir ve **0–100**, iki ondalık, kırpılmış (clamp) değer saklar.
Rakip cezası skoru 0'ın altına düşüremez; sıra ham toplamdan kurulur, kırpma sırayı değiştirmez.

| Yazan | `breakdown` anahtarları | Ham aralık | 0–100'e |
|---|---|---|---|
| Aday Bul (FO-63 sonrası) | `topicExperience, networkCentrality, countryDiversity, smeBonus, warmthBonus, liveDemandSignal, liveDemandReason, total` | 0–1 ağırlıklı | `consortiumSeatScore` |
| Aday Bul (FO-63 öncesi, eski satır) | aynı, `liveDemandSignal` yok, `total` 0–10 | 0–10 | `consortiumSeatScore`, sinyal 0 |
| Eşleştirici (K-578751 sonrası) | `topicExperience, geographicBalance, collabHistory, rivalRisk` (ham puan; 34 + 33 + 33, ceza −10) | −10…100 | `matchSeatScore` = toplam / 100 |
| Eşleştirici (K-578751 öncesi, eski satır) | yukarıdakiler + `relationshipWarmth, centrality` | −10…90 | `legacyMatchSeatScore` = toplam / 90 |

**Şema değişikliği yok.** Ölçek sürümü kolonu (ör. `scoreScale`) eklenmedi: her satır kendi
`breakdown`'ını taşıdığı için skor ondan yeniden türetilebilir; ölçek bilgisi breakdown'un biçiminden
okunur ve yeniden hesaplama bu yüzden kendiliğinden idempotenttir. Eşleştiricinin `breakdown`'ı ham
puan olarak kalır (UI dökümü bunları gösterir); Aday Bul satırlarında `breakdown.total` = `score`.

Eski satırlar: `pnpm jobs:seat-rescore -- --all-tenants` (kuru koşu) / `-- --all-tenants --apply` (`scripts/rescore-seat-candidates.ts`). Kapsam bayrağı zorunlu: `--tenant <id>` ya da `--all-tenants`; değersiz `--tenant` hata verir. Yerel olmayan `DATABASE_URL` üzerinde `--apply` ayrıca `--confirm-remote-db` ister (`src/lib/scoring/seat-rescore-args.ts`).
Kiracı başına `withTenant` içinde okur/yazar, koltuğun sıralarını yeni skora göre yeniden kurar,
`breakdown`'ı iki puanlayıcıdan hiçbirine uymayan koltuğu dokunmadan "SKIPPED" diye raporlar. İkinci
koşu 0 satır yazar. Canlı ortamda ayrı onayla koşulur.

## 27. G1'in okuduğu kayıtlar: `OrgReadiness`, `InternalApproval`, `PartnerBudgetShare` (NG-34 · K-577084)

Şartname §12 ve §17.1'in üç kaydı. Yalnız saklar ve okur; kapı kuralı NG-33'ündür, G0 puanlayıcısı bunları okumaz.
Yazan/okuyan tek yer `src/lib/gates/readiness-records.ts`. Migration: `prisma/migrations/add-org-readiness-tables.sql` (geri alma: `.down.sql`).

- **`OrgReadiness`:** bir kuruluşun EU Login ve LEAR cevabı. `null` = cevaplanmadı, `false` = hayır; ikisi ayrı. `subject`: `self`, `cordis:<ConsortiumSeat.organizationId>`, `partner:<PartnerOrg.id>`; tekil `(tenantId, subject)`. Aynı kuruluş iki fırsatın koltuğunda bir kayıttır. Kiracı silinince gider.
- **PIC kolonu yok:** tek kaynak `Tenant.pic` (kendi), `ConsortiumSeat.organizationId` veya `PartnerOrg.pic` (ortak). Okuma yalnız `present`/`missing` döndürür, numarayı döndürmez. Yanıt `subject`'i de taşımaz (CORDIS koltuğunda `subject` PIC'in kendisidir); yalnız `kind: 'self' | 'cordis' | 'partner'` döner. `Tenant.pic` boşsa kayıt `missing: ['pic', …]` der. Girişi ve sahiplik denetimi FO-383'ün profil formundadır.
- **`InternalApproval`:** fırsat başına bir: `approvedAt`/`approvedById`, `cofinancingCommitmentCents`, `currency`, `councilDecisionRef`, `councilDecisionAt`. Onay taahhüde bağlıdır: tutar veya para birimi değişirse yeni onaydır (yeni tarih, yeni onaylayan); karar referansını düzeltmek onayı değiştirmez.
- **`PartnerBudgetShare`:** koltuk başına bir: `minCents`, `maxCents`, `currency`, `agreedAt`/`agreedById`. `agreedAt` boş = önerildi, mutabakat yok. Şartname sayısal aralık vermez; yazıcı yalnız `0 ≤ min ≤ max` denetler.
- **Kiracı sınırı:** RLS satırın kendi `tenantId`'sine bakar, FK denetimi RLS'ten geçmez. Bu yüzden bileşik FK: `(opportunityId, tenantId)` → `Opportunity(id, tenantId)`, `(seatId, tenantId)` → `ConsortiumSeat(id, tenantId)`; iki üst tabloya bu FK'ların istediği tekil indeks eklendi.
- **Silme:** ikisi üst kayıtla CASCADE gider; kullanıcı silinince `approvedById`/`agreedById` NULL olur.
- **Denetim izi:** `org_readiness.saved`, `internal_approval.saved`, `partner_budget_share.saved`. Tutar ve karar metni denetim satırına girmez.
- **CHECK yok:** `prisma db push` ile kurulmuş DB'de `CREATE TABLE IF NOT EXISTS` içindeki CHECK kaybolur; kural yazıcıdadır.
- **API:** `GET/PUT /api/org-readiness[?seatId=]`, `GET/PUT /api/opportunities/[id]/internal-approval`, `GET/PUT /api/opportunities/[id]/budget-shares`. Yazmada modül kapısı (NG-666): `internal-approval` M5, `budget-shares` M8 ister; kapalıysa 403 `{ error: 'forbidden', code, module }`. `org-readiness` modüle bağlı değildir.

## 28. Proje fikri ve karar kaydı: `ProjectIdea`, `DecisionLog` (NG-38 · K-577084, K-577269)

Şartname §4'ün `project_idea` ve `decision_log` tabloları. Migration: `prisma/migrations/add-project-idea-decision-log.sql` (geri alma: `.down.sql`).

- **`ProjectIdea`:** kurumun (kiracının) proje fikri: `title`, `summary`, `keywords[]`, `trl` (1–9), `targetPrograms[]`, `status` (`OPEN` | `APPLIED` | `ARCHIVED`). Yazan/okuyan `src/lib/project-ideas/records.ts`; durum girdiden yazılmaz, oluşturulunca `OPEN`. `APPLIED` "başvur" kararıyla (NG-15) gelir. Fırsata bağ (`project.idea_id`) henüz yok: `Opportunity`'ye kolon demektir, bu kartın dışında.
- **`DecisionLog`:** başvur/vazgeç/yeniden etkinleştir kararları, yalnız eklenir: `kind` (`APPLY` | `WITHDRAW` | `REACTIVATE`), `reason` (zorunlu), `decidedById`, `decidedAt`. Kapı kararları `GateDecision`'da kalır.
- **`WITHDRAWN` yazan tek yer:** `withdrawOpportunity` (`src/lib/k5-pipeline/withdrawal.ts`). Gerekçe boşsa `REASON_REQUIRED` döner, hiçbir şey yazılmaz. Yalnız `ACTIVE` ve `SUBMITTED` fırsattan vazgeçilir; sonuçlu fırsat (`FUNDED`, `REJECTED`, `ABOVE_THRESHOLD`) `ALREADY_DECIDED`, ikinci vazgeçme `ALREADY_WITHDRAWN`. Durum ve kayıt tek işlemde yazılır; durum koşullu güncellenir, eşzamanlı iki istekten biri kazanır. Boru hattındaki "arşivle" (`archived_by_user`) yumuşak silmedir, vazgeçme değildir; değişmedi.
- **Kiracı sınırı:** RLS + bileşik FK `(opportunityId, tenantId)` → `Opportunity(id, tenantId)` (indeks §27'den).
- **Silme:** `ProjectIdea` kiracıyla, `DecisionLog` fırsatıyla CASCADE gider; kullanıcı silinince `createdById`/`decidedById` NULL olur, fikir metni ve gerekçe kalır.
- **Denetim izi:** `opportunity.withdrawn` (veri: karar kimliği, eski durum), `project_idea.created`. Gerekçe ve fikir metni denetim satırına girmez.
- **Yeniden etkinleştirme (NG-241 · K-584158 = A):** Migration `prisma/migrations/add-decision-log-reactivate.sql` (geri alma: `.down.sql`, `REACTIVATE` satırı varken reddeder). `DecisionKind`'e `REACTIVATE`; `DecisionLog`'a `fromStatus` / `toStatus` (`OppStatus`, boş olabilir: kararın öncesi ve sonrası). Vazgeçme `fromStatus` = eski durum, `toStatus` = `WITHDRAWN` yazar. `WITHDRAWN`'dan çıkaran tek yer `reactivateOpportunity` (`src/lib/k5-pipeline/withdrawal.ts`): yalnız `WITHDRAWN` fırsat (`NOT_WITHDRAWN`), gerekçe vazgeçmeyle aynı kural (`REASON_REQUIRED`), hedef son `WITHDRAW` satırının `fromStatus`'u (`ACTIVE` | `SUBMITTED`); NG-241 öncesi satırda boşsa `ACTIVE`. Durum + `REACTIVATE` satırı + `opportunity.reactivated` denetim satırı (veri: karar kimliği, `from`, `to`) tek işlemde. Veri doldurma (backfill) yok.
- **Kim karar verir (NG-241, inceleme Ö-2):** vazgeçme ve yeniden etkinleştirme, rol kuralını (`canArchiveOpportunity`) yazan işlemin içinde okur (`FORBIDDEN`) ve koşullu güncellemenin `where`'ine koyar: `ARCHIVE_ROLES` dışındaki rol yalnız sahibi olduğu satırı değiştirir.
- **CHECK yok:** TRL aralığı, boş olmayan gerekçe ve metin uzunlukları (başlık 200, özet 2000, gerekçe 2000, etiket 100) yazıcıdadır.

## 29. `Tenant.picRegistryStatus` — AB kayıt sitesi doğrulaması (FO-396)

`Tenant.picRegistryStatus` (`FOUND` | `NOT_FOUND` | `UNKNOWN`, boş = hiç kontrol edilmedi) ve
`Tenant.picRegistryCheckedAt`. AB'nin açık kuruluş profili uç noktası (`src/lib/pic-registry.ts`)
kuruluş numarasını sorar; sonuç `src/lib/pic-registry-refresh.ts` ile kiracı satırına yazılır. Kontrol
DB işleminin dışında, 5 sn zaman aşımı ve 256 KB sınırıyla yapılır; hata/zaman aşımı `UNKNOWN`'dur.

**Neden:** Sıfır CORDIS kaydı tek başına "yeni kuruluş" demez. Yanlış ya da kayıtsız bir numara da sıfır
kayıt verir. Geçmişsiz ortak kolaylığı (`isNoHistoryPartner`, payda 75) yalnızca `FOUND` ise verilir.
Kayıtsız numara 77,11 GO → 57,83 NO_GO'ya düşer. `G0_SCORING_VERSION` 2.3.

**Durum kuralları (FO-396 adım 2):**
- PIC formdan değişince ya da kaldırılınca durum `null` olur (eski `FOUND` yeni numaraya taşınmaz). Form
  kaydı yeni PIC'i sorgularsa sonuç yazılır; sorgu hata verirse durum `null` kalır ve `pic-registry`
  uyarısı (`reason: refresh_failed`) üretilir.
- Yazım koşulludur (`updateMany where {id, pic}`): sorgu sürerken PIC değiştiyse sonuç atılır
  (`stored: false`); yeni PIC kendi sorgusuyla karar verir.
- Geçici hata (`timeout`, `network`, `http_error`) `UNKNOWN` olarak yazılır ve `pic-registry-retry` işi
  kuyruğa girer: 10 dk, 40 dk, 2 sa sonra (en fazla 3 yeniden deneme). Sonuç `FOUND`/`NOT_FOUND` olursa
  veya PIC değişirse iş atlanır. Son deneme de yanıt vermezse `retry_exhausted` uyarısı üretilir; durum
  `UNKNOWN` kalır (verilmiş kolaylık yoktur). Yanıt şekli değişirse (`schema_changed`) yeniden denenmez.
- Yeniden deneme anahtarı `pic-registry-retry:<auditEventId>:<attempt>`; tek PIC değişikliği için iş en
  fazla bir kez kuyruğa girer. Kuyruğa yazılamazsa `retry_not_queued` uyarısı üretilir.

**Migration:** `prisma/migrations/tenant-pic-registry-status/` — iki `ADD COLUMN IF NOT EXISTS`,
veri geçişi yok; ikinci çalıştırma no-op (kanıt: FO-396 raporu). Geri alma: `down.sql` (kolonları
ve kontrol sonuçlarını siler; kolon yoksa kolaylık da yoktur). `Tenant` sistem geneli tablo, RLS yok.

## 30. Bildirim kanalı ve sıklık tercihi: `NotificationPreference`, `NotificationEmailItem` (NG-43 · şartname §13)

Şartname §13: "kanal tercihi kullanıcı bazlı; haftalık özet ve anlık uyarı ayrı ayarlanır". Migration: `prisma/migrations/add-notification-preferences.sql` (geri alma: `.down.sql`). `Notification` tablosu ve `NotificationType` değişmedi.

- **Olay listesi (`NotificationEvent`):** §13'ün dokuz olayı, şartname sırasıyla. Kod: `src/lib/notifications/events.ts`. Saklanan türlerin eşlemesi: `SAVED_SEARCH_MATCH` → `NEW_MATCHING_CALL`, `EVIDENCE_EXPIRING` → `OBLIGATION_REMINDER`, `CALL_CHANGED` → `CALL_CHANGED` (NG-48, §36); `CREDIT_GRANTED` / `CREDIT_EXHAUSTED` §13 dışıdır (hesap bildirimi): yalnız panel, kapatılamaz.
- **`NotificationPreference`:** (kiracı, kullanıcı, olay, kanal) başına bir satır, `frequency`. `PANEL`: `INSTANT` | `OFF`. `EMAIL`: `INSTANT` | `WEEKLY` | `OFF`. Satır yoksa varsayılan: panel `INSTANT`, e-posta `OFF` (istenmemiş posta yok). Yazan/okuyan `src/lib/notifications/preferences.ts` (`setPreferenceFor`, Zod; istemciden kullanıcı kimliği alınmaz).
- **`NotificationEmailItem`:** e-posta kuyruğu. `dispatchNotification` tercihe göre panel satırı (`Notification`) ve/veya kuyruk satırı yazar. `sendNotificationEmails` (`src/lib/notifications/email-outbox.ts`) `INSTANT` satırlarını tek tek, `WEEKLY` satırlarını kullanıcı ve kiracı başına tek özet postasıyla gönderir; SMTP kabul edince satırı silmez, `sentAt` ile işaretler: (kiracı, kullanıcı, `dedupeKey`) tekil indeksi e-postanın tek tekrar önleyicisidir, satır kalmazsa aynı anahtarla yeniden koşan üretici aynı postayı yeniden kuyruğa koyardı (NG-43 inceleme B-1). Gönderim sorguları yalnız `sentAt IS NULL` satırları okur. Gönderilmiş satırları `notifications-retention` (`pruneNotificationStores`) `sentAt`'ten itibaren 90 gün sonra siler; gönderilmemiş satır kalır. Gönderim hatasında satır gönderilmemiş kalır, sonraki koşuda yeniden denenir. Gönderim başarılı olup işaretleme düşerse koşu durmaz, `failures` sayılır ve o posta talebin kira süresi (15 dk) dolunca yeniden gider (en az bir kez), sonraki koşuda değil. Kiracıdan ayrılan ya da silme talebi olan alıcının satırı gönderilmeden silinir. Metin saklanmaz; tür + payload gönderimde alıcının dilinde işlenir. **Tek koşu (NG-131):** `claimToken` + `claimedAt` (nullable, `add-notification-email-claim.sql`). Gönderim koşusu alıcının satırlarını SMTP'den önce tek `UPDATE` ile talep eder (yalnız talepsiz ya da talebi 15 dk'dan eski satırlar); çakışan ikinci koşu bunları atlar, alıcı tek posta alır. Gönderim hatasında talep bırakılır, ölen koşunun talebi 15 dk sonra düşer. Her batch'ten önce talep yenilenir (`claimedAt`); yenileme beklenen sayıda satır vermezse (kira kayboldu, başka koşu almış) o batch gönderilmez ve `claimLost` sayılır (NG-164). Zamanlama: `notification-email-instant` (her 5 dk) ve `notification-email-weekly` (Pzt 07:00 UTC), ortak `notification-email` kuyruğu.
- **Kiracı sınırı:** ikisi de RLS (`tenant_isolation`) altında. `userId` FK taşımaz (`Notification.userId` gibi).
- **Silme:** kişi silinince `users-scheduled-deletion` ikisini de `userId` ile siler. Kiracı silinince CASCADE.
- **Henüz bağlı değil:** mevcut üreticiler (`alerts-daily`, `evidence-expiring`) hâlâ `recordNotification` çağırır; `dispatchNotification`'a geçişleri ve `sendNotificationEmails` için zamanlanmış iş (`schedule.ts`) ayrı iştir.


## 31. M18 Müşteri Satış Hattı: `LeadOrganization`, `LeadContact`, `LeadMatch`, `Deal`, `DealActivity`, `DealTask`, `ServicePackage`, `ServiceQuote`, `FunderRule` (NG-143 · M18-F1)

Plan: `docs/agent-results/FO-265-be-fb.md` seçenek B. HibeLead'in (`project_leed`) danışmanlık satış özellikleri FonBridge kurallarıyla **yeniden yazıldı**, Drizzle şeması kopyalanmadı: cuid, `tenantId` + strict RLS, para `Int` cent + `currency`, yumuşak silme `deletedAt`. Migration: `prisma/migrations/add-m18-client-pipeline.sql` (geri alma: `.down.sql`; DDL `prisma migrate diff` çıktısıdır, idempotent sarılmıştır). Manifest: `src/modules/m18/manifest.ts` (`M18`, `client-pipeline`, `statusBadge: 'soon'`). F1 yalnız veri katmanıdır; ekran yok (F3).

- **Kapsam birimi kiracıdır**, çalışma alanı değil (`workspaceId` yok). Lider varsayımı (FO-265 K4); çalışma alanına bölmek gerekirse additive bir `workspaceId?` kolonu eklenir.
- **Adlar bilerek ayrık:** `Deal` danışmanlık sözleşmesine giden satış kartıdır, M5 `Opportunity` (G0–G4) değildir. `ServiceQuote` danışmanın ücret teklifidir, M5 `Proposal` (AB başvurusu) değildir. `LeadOrganization` danışmanın müşterisidir, M1 `PartnerOrg` (ortak) değildir; isteğe bağlı bağlar `partnerOrgId?` ve `cordisPic?` FK taşımaz (başka modülün tablosu).
- **Ortak kolonlar (dokuz tablonun hepsi):** `tenantId` (FK `Tenant` `CASCADE`), `createdAt`, `updatedAt`, `deletedAt?`, `sourceRef?` + tekil `(tenantId, sourceRef)`. `sourceRef` ileride HibeLead içe aktarması (`hibelead:<uuid>`) için: `INSERT … ON CONFLICT ("tenantId","sourceRef") DO NOTHING` iki kez koşunca ikinci koşu 0 satır yazar (canlı ölçüldü). Postgres'te NULL'lar tekil indekste çakışmaz; elle girilen satırlar `sourceRef` taşımaz.
- **Kiracılar arası bağ kapalı:** çocuk → ebeveyn bağları bileşik `(parentId, tenantId)` → `(id, tenantId)` (tekil `(id, tenantId)` hedefleri: `LeadOrganization`, `LeadContact`, `Deal`, `ServicePackage`). FK denetimi RLS'den geçmez; tek kolonlu FK ile A kiracısı B'nin kurumuna deal asabilirdi (canlı ölçüm: bileşik FK reddediyor). İsteğe bağlı bileşik bağlar (`Deal.primaryContactId`, `Deal.servicePackageId`, `ServiceQuote.packageId`) `NO ACTION`'dır: `SET NULL` `tenantId`'yi de boşaltmaya çalışırdı. Paket ve kişi yumuşak silinir; kullanımdaki paketin sert silinmesi reddedilir. Kurum ya da kiracı silinince zincir (kişi, deal, teklif, görev, aktivite, eşleşme) birlikte gider (ölçüldü).
- **`DealStage`:** HibeLead `deal_stage` sırası birebir: `NEW → QUALIFIED → CONTACTED → DISCOVERY_MEETING → ELIGIBILITY_ANALYSIS → PROPOSAL → CONTRACT → APPLICATION_PREP → SUBMITTED → WON | REJECTED` (11 hat aşaması) + her aşamadan çıkış `LOST`. `WON`/`REJECTED` hibe sonucudur (başvuru sonrası), `LOST` satışın kaybıdır.
- **`LeadOrganization`:** `name`, `legalName?`, `orgType?` (HibeLead 18 değerli taksonomisi metin olarak; `OrgType` eşlemesi F2), `provinceCode?` (plaka), `district?`, `nuts2?`, `website?`, `sectorCodes[]`, `themes[]`, `sizeBand?`, `lifecycle` (`LEAD|CLIENT|DISQUALIFIED`), `disqualifyReason?`, `ownerUserId?` (FK yok), `pic?`, `cordisPic?`, `partnerOrgId?`, `dedupeKey?` (tekilleştirme F2; indeks `(tenantId, dedupeKey)`). Embedding yok (HibeLead 1024 boyut; gerekirse 1536 ile yeniden üretilir, F2/F5).
- **`LeadContact`:** `fullName`, `title?`, `email?`, `phone?`, `linkedinUrl?`, `doNotContact`. Kişisel veridir: rıza ve aydınlatma kaydı `Consent`'te tutulur (HibeLead `contact_consents`/`consent_texts` taşınmaz).
- **`LeadMatch`:** müşteri kurumu × paylaşımlı `Call`: `fitScore?` (0–100), `hardFail`, `reasons` (JSONB), `status` (`SUGGESTED|ACCEPTED|REJECTED|CONTACTED`); tekil `(tenantId, organizationId, callId)`. `TopicMatch` kiracının kendisini eşler, bu tablo müşterisini.
- **`Deal`:** `organizationId`, `primaryContactId?`, `callId?` (FK `Call` `SET NULL`), `servicePackageId?`, `title`, `stage`, `stageChangedAt`, `leadScore?`, `scoreBreakdown?`, `estimatedFeeCents?` + `currency`, `winProbability?`, `expectedCloseAt?`, `lostReason?`, `ownerUserId?`.
- **`DealActivity`** (`kind`, `payload`, `note?`, `actorUserId?`, `occurredAt`) ve **`DealTask`** (`title`, `dueAt?`, `doneAt?`, `assigneeUserId?`, `autoGenerated`, `autoRuleKey?`): deal'e bileşik FK, `CASCADE`.
- **`ServicePackage`:** `pricingModel` (`FIXED|FIXED_PLUS_SUCCESS|HOURLY|RETAINER`), `baseFeeCents`, `successFeeBp?` (baz puan, 500 = %5), `successFeeCapCents?`, `currency`, `deliverables[]`, `active`. **Başarı primi danışmanlık ücretidir, hibe bütçesinde uygun maliyet değildir** (`docs/BILLING.md`, CLAUDE.md "Yapma").
- **`ServiceQuote`:** `dealId`, `version` (tekil `(tenantId, dealId, version)`), `packageId?`, `lineItems` (JSONB, kalem fiyatları cent), `totalCents` + `currency`, `status` (`DRAFT|SENT|VIEWED|ACCEPTED|REJECTED`), `validUntil?`. PDF/DOCX ve müşteri linki F7.
- **`FunderRule`:** danışmanın kaydettiği fon veren kuralı (`funderName`, `programmeId?` → paylaşımlı `Programme` `SET NULL`, `title`, `body`, `severity` `INFO|WARNING|BLOCKER`, `sourceUrl?`, `verifiedAt?`, `active`). Bilgi amaçlıdır, tek başına bir şeyi engellemez.
- **`Call`'a additive kolonlar** (paylaşımlı, `tenantId` yok; ikinci çağrı tablosu açılmadı): `eligibleApplicantTypes TEXT[]`, `eligibleRegions TEXT[]` (varsayılan `{}`), `cofinancingRateBp INT?` (7500 = %75), `complexity TEXT?` (`LOW|MEDIUM|HIGH`). Bugün yazan yok; K1/F6 toplayıcıları doldurur.
- **Enum gibi metin kolonlar** (`status`, `kind`, `severity`, `pricingModel`, `lifecycle`) Postgres enum değildir; geçerli değerleri F2 yazıcıları Zod ile doğrular. CHECK yok (`prisma db push` ile kurulan DB'de `CREATE TABLE IF NOT EXISTS` içindeki CHECK kaybolur — add-blog-post.sql notu).
- **Hazırlık karnesi girişi (NG-138 · M18-F4).** Sözleşme `src/core/contracts/lead-intake.ts` (`LeadIntakeRequest` → `LeadIntakeResult`), tüketici `src/modules/m18/server/intake*.ts`. Kabul edilen bir `PublicLead` hedef kiracıda tek transaction'da `LeadOrganization` + `LeadContact` + `Deal` (`NEW`) + `DealTask` (`new.first-contact`, 2 gün) + `DealActivity` (`FORM`, yalnız karne varsa) + `Consent` (`EXPLICIT_CONSENT` / `LEAD_INTAKE`) yazar. **Kişi tek kopya:** platformda `PublicLead` kalır, kiracıda her satır `sourceRef = public-lead:<publicLeadId>` taşır (şema değişmedi; `(tenantId, sourceRef)` tekil indeksi tekrarı engeller, ikinci istek `duplicate` döner). **Onaysız aktarım yok:** `PublicLead`'in kendi rızası (`public-lead-contact`) bir alıcı adlandırmaz, bu yüzden kabul edilmez; sözleşme `documentId = lead-intake-transfer` ve geri çekilmemiş ayrı bir rıza ister (`consent_missing` / `consent_wrong_document` / `consent_withdrawn`). **Hedef kiracı:** `orgType = CONSULTANCY` ya da `kind = AGENCY` ve silinmemiş, ayrıca M18 kiracının kendi kullanıcılarına açık (`isIntakeTarget`; NG-205 · SEC NG-203 D-A2: modül kuralı `state-machine.ts` `isOpenToTenantMembers`, satış dışı beta M18 için bugün yalnız `PILOT`; `ModuleState` satırı yoksa `OFF`). Aksi `tenant_ineligible`. Modül denetimi `duplicate` yanıtından SONRA: kiracı M18'i kapatmadan önce düşmüş kopya doğru raporlanır, yeni satır yazılmaz. **Üretici (tur 2):** `src/lib/leads/public-lead-intake.ts` `forwardPublicLead` bir `PublicLead`'i `LeadIntakeRequest`'e çevirir, M18'e yalnız `LeadIntakePort` ile konuşur; `PublicLead.transferConsent` (+ `transferConsentVersion`, `transferConsentAt`; migration `add-public-lead-transfer-consent.sql`, varsayılan `false`) literal `true` ve sürüm+zaman dolu değilse port hiç çağrılmaz, satır oluşmaz. **Karne formu (NG-179):** ayrı, işaretsiz, isteğe bağlı "danışmanlık kuruluşuna aktarım" kutusu; yalnız seçilen ilin eşlenmiş kuruluşu varsa gösterilir. İşaretliyse ve il eşlenmişse `transferConsent = true`, `transferConsentVersion = transfer-consent-v1-2026-11` (sabit `PUBLIC_LEAD_TRANSFER_CONSENT`, sunucu yazar) ve `transferConsentAt` (sunucu saati) yazılır; il eşlenmemişken işaretli gönderim rıza yazmaz. Metin `docs/legal/drafts/transfer-consent-v1.md` §4/§5/§5c; hukukçu yazılı onayı olmadan canlıya çıkmaz (patron kararı 14.11.2026). Alıcı tarafında `forwardPublicLead` henüz forma bağlı değil (NG-181 kapanmadan bağlanmaz). **Atama yok:** `Deal.ownerUserId` boş düşer; hedef kiracıyı çağıran açıkça verir, danışman atama kuralı açık ürün kararı. **Olay:** oluşan lead için `src/core/events` üzerinden `m18.lead-intake.created` (sözleşme `LeadIntakeCreatedPayload`, yalnız id'ler, kişisel veri yok) commit sonrası yayınlanır; dinleyici hatası lead'i bozmaz.
- **`LeadEligibilityReport` — uygunluk ön raporu (NG-136 · M18-F5).** Müşteri kurumu × paylaşımlı `Call` için YZ taslağı: `organizationId` (bileşik FK `(organizationId, tenantId)` → `LeadOrganization`, kurumla birlikte silinir), `callId` (FK `Call`), `status` (`DRAFT|APPROVED`, varsayılan `DRAFT`; DB `CHECK` kısıtı `LeadEligibilityReport_status_check`), `content` (Markdown; puan/oran yok), `locale`, `model?`, `createdByUserId?`, `approvedByUserId?`, `approvedAt?`, `deletedAt?`. Strict RLS (`tenant_isolation`). Migration `prisma/migrations/add-m18-eligibility-report.sql` (idempotent; geri alma `.down.sql`). **Onaysız M18 dışına çıkmaz:** yalnız deal ile AYNI çağrıya ait `APPROVED` rapor (çağrısız deal'e rapor gitmez) `DealBriefContextPort` (`src/core/contracts/deal-brief-context.ts`) üzerinden M9 brifine "iç ön değerlendirme — resmî değerlendirme değildir" etiketiyle gider; `DRAFT` hiçbir sözleşmeden okunmaz. Her ekranda "İç ön değerlendirme — resmî puan değildir" etiketi. Lead birleştirmede raporlar korunan kuruma taşınır. **Zenginleştirme tablo açmaz:** web sitesinden (robots.txt'ye uyarak, en çok 5 sayfa) üretilen öneri kullanıcı alan alan işaretleyip onaylamadan `LeadOrganization`'a yazılmaz. YZ çağrıları `M18:enrich-organization` ve `M18:eligibility-pre-report` (`docs/BILLING.md`, 1 / 2 kredi, patron onayı 15.11.2026). Kredi M17 deseniyle: fiyat model çağrısından ÖNCE kiracı kredi kilidi altında `CreditLedger` `usage:M18` olarak rezerve edilir, model çağrısı 0 kredilik `-attempt` anahtarıyla `AiUsageLog`'a yazılır; eylem sonuç vermezse (kullanılamaz yanıt, boş rapor, çağrı hatası, TASLAK yazılamaması) aynı `refId` ile `refund:M18` yazılır (`src/modules/m18/server/ai-credits.ts`). Zenginleştirmede bakiye fiyatı karşılamıyorsa site hiç okunmadan reddedilir (salt-okur ön kontrol `assertM18Balance`; bağlayıcı kontrol yine kilit altındaki rezervasyon — NG-202 B2).
- **Seed yok:** M18 satırları kullanıcı girişi ya da içe aktarmayla oluşur. HibeLead DB'sinde göç edilecek gerçek kayıt yok (FO-265 §5; 2026-11-13'te yeniden ölçüldü, NG-143 raporu).

## 32. `ProvinceLeadRoute` — il → danışmanlık kuruluşu eşlemesi (NG-167 · M18)

Patron kararı: karneden gelen lead, karnede yazılan ile göre o bölgeye bakan kuruluşa (kiracıya) gider. Bu tablo o eşlemedir; `forwardPublicLead` hedef kiracıyı yalnız buradan seçer. Varsayılan/rastgele kiracı YOK: eşleme yoksa lead aktarılmaz, `PublicLead.routeStatus = 'unmatched'` olur.

- **Platform verisi, kiracı verisi değil.** Sütun `targetTenantId` (alıcı; bilerek `tenantId` DEĞİL, çünkü sahibi değil). `SYSTEM_WIDE` + `SYSTEM_SCOPE_POLICY`: RLS açık, tek politika `system_scope` (`ExpertFounderCounter` ile aynı). **Kiracılar okuyamaz ve yazamaz** (hedef kiracının kullanıcısı dahil; `tests/province-lead-route.live.test.ts`, gerçek `fabrika_app`). Yalnız `withSystemScope('platform-admin' | 'cross-tenant-job')` içindeki kod erişir; NG-175 (SEC NG-170 D-1) bunu DB'de de daraltır: `system_scope_open()` tabloyu başka amaca açmaz (`tenant-discovery`, `subject-scoped`, `platform-aggregate`, `public-intake` mühürlü kapsamla da 0 satır görür ve yazamaz; `rls:verify`, `tests/public-lead-rls.live.test.ts`).
- **Alanlar:** `province` (`TR_PROVINCES` yazımı; DB CHECK, `src/lib/leads/province-route.test.ts` listeyi eşitler), `targetTenantId` (FK `Tenant`, `ON DELETE CASCADE`), `active`, `updatedBy` (admin kullanıcı id), `createdAt`, `updatedAt`.
- **Kısıt:** bir il en fazla BİR aktif kiracıya (kısmi benzersiz indeks `ProvinceLeadRoute_province_active_key ... WHERE "active"`; Prisma ifade edemez, yalnız migration'da). Bir kiracı birden çok il alabilir. Pasif satırlar geçmiştir, tekrarlanabilir.
- **Yönetim:** yalnız platform admin (`requirePlatformAdmin`), `src/app/[locale]/admin/lead-routes/actions.ts`; sözleşme `src/core/contracts/lead-routing.ts`. Hedef: silinmemiş, danışmanlık/ajans kiracısı ve M18'i kiracıya açık olmalı (`isIntakeTarget`, NG-205); seçici listesi (`listIntakeTenantOptions`) aynı kuralı uygular. Her değişiklik `AuditEvent` (`lead-route.set` / `.moved` / `.deactivated`, `tenantId NULL`, `target = il`, yalnız il + kiracı id'leri). **M18 kapanınca rota da kapanır (NG-215 · SEC NG-205 D-1):** modül konsolunun yazımı (`admin/modules/actions.ts` `updateTenantModuleStatus`) kiracının M18'ini kendi kullanıcılarına kapalı bir duruma çekerse (`isOpenToTenantMembers` false: `OFF`, `DEV`, `ON`; doğrudan ya da `OFF` zinciriyle) aynı transaction'da o kiracının aktif rotalarını `active=false` yapar ve il başına bir `lead-route.deactivated` izi yazar (`data.reason = module_closed`, `moduleId`, `newStatus`; `deactivateRoutesOfClosedTarget`). Bu yazım `platform-admin` sistem kapsamında koşar (rota tablosu yalnız `system_scope`); başka her modül değişikliği düz `withTenant` kalır. Böylece `province_transfer_org_name` ve `province_transfer_org` NULL döner. **Kiracının kendi yazımları da kapatır (NG-222, K-583842 = A):** M18'i kiracının kendi kapsamından kapatan dört yazım şunlardır: ayarlar (`toggleModuleState` OFF dalı; `getDisableCascade` zinciri dahil), iyzico düşürme (`iyzico.ts`), Stripe düşürme ve Stripe iptali (`billing/subscription-sync.ts`). Bunlar `ModuleState` yazımıyla aynı `withTenant` transaction'ında `withOwnRouteCloseOnM18Exit` (`src/lib/leads/province-route.ts`) üzerinden `public.close_own_province_routes(p_actor text, p_actor_id text)` çağırır.
  - Fonksiyon SECURITY DEFINER'dır, `search_path = public, pg_temp` sabittir.
  - **Kiracı argümanı yoktur:** kiracı `app.tenant_id`'dir; o boşsa hata verir.
  - Önce `Tenant` satırını `FOR UPDATE` kilitler. M18 `PILOT` ise hiçbir şey yapmaz (`isOpenToTenantMembers` aynası; bir test ikisini her durum için eşitler).
  - Aksi hâlde yalnız o kiracının aktif rotalarını `active=false` yapar ve `updatedBy` alanına aktörü yazar.
  - Her il için bir `lead-route.deactivated` izi yazar: `tenantId NULL`, `data` = `province`, `fromTenantId`, `toTenantId: null`, `reason: module_closed`, `moduleId`, `newStatus` ve `actor` (`tenant_user` | `billing`). `actorId` kullanıcıdır ya da NULL; e-posta ya da ad yazılmaz.
  - EXECUTE yalnız `fabrika_app`'e açıktır (`rls-app-role.sql` §5, `rls.sql`); PUBLIC, anon ve authenticated'dan geri alındı.
  - Migration: `prisma/migrations/add-close-own-province-routes.sql`. `.down.sql` yalnız fonksiyonu düşürür; önce kodu geri al.
  - `ProvinceLeadRoute.updatedBy` artık bir kiracı kullanıcısı ya da NULL (faturalama) olabilir.
  - Bu yollardan sonra kalan uygunsuz aktif rota (ör. elle yazılmış satır) konsolda yine uyarıyla işaretlenir (`ProvinceLeadRouteRow.targetEligible`).
- Migration: `prisma/migrations/add-province-lead-route.sql` (+ `.down.sql`: tablo ya da `PublicLead` yönlendirme sonucu doluysa reddeder).
- **Ziyaretçiye kuruluş adı: `public.province_transfer_org_name(text)` (NG-179).** Karne formundaki aktarım kutusu, işaretlemeden önce seçilen ilin kuruluş ADINI gösterir. D-1 yüzünden ziyaretçinin `public-intake` kapsamı bu tabloda 0 satır görür; D-1 bilerek GEVŞETİLMEDİ (`public-intake`'e tablo açılsa anonim yoldaki her kod tüm il → `targetTenantId` haritasını okuyabilirdi). Onun yerine dar bir `SECURITY DEFINER` fonksiyon (`lifetime_licence_count()` kalıbı): girdi tek il adı (tam eşleşme), çıktı tek `text` — kiracının adı; kiracı id'si, başka sütun ya da başka il DÖNMEZ (set döndürmez). Yalnız `active` rota + `isIntakeTenant` koşulu (silinmemiş VE `orgType='CONSULTANCY'` ya da `kind='AGENCY'`); aksi hâlde NULL. `search_path = public, pg_temp` sabit; `app.system_scope`'a dokunmaz — tablo sahibi olarak okur (`ProvinceLeadRoute` RLS ENABLE, FORCE değil). EXECUTE: PUBLIC'ten alındı, yalnız `fabrika_app`'e (ayrıca `prisma/rls-app-role.sql` §5). Çağıran tek yer `src/lib/leads/transfer-org.ts` → `transferOrgNameFor`; `LEAD_TRANSFER_CONSENT_ENABLED` kapalıyken hiç çağrılmaz. `isIntakeTenant` değişirse fonksiyonun WHERE'i aynı PR'da değişir (NG-205'in M18 modül şartı `isIntakeTarget`'ta, `isIntakeTenant`'ta DEĞİL: `ModuleState` FORCE RLS altında, sahip rolü kiracı GUC'u olmadan 0 satır okur; kutu M18'i sonradan kapanmış bir kiracının adını gösterebilir, iletim o zaman `tenant_refused` ile listeye düşer); `tests/transfer-org-name.live.test.ts` ikisini aynı satırlarda eşitler. **Uyarı:** tabloya ileride `FORCE ROW LEVEL SECURITY` eklenirse fonksiyon sessizce NULL döner ve kutu kaybolur — o değişiklik bu fonksiyonu da ele almalı. Migration: `prisma/migrations/add-province-transfer-org-name.sql` (+ `.down.sql`: yalnız fonksiyonu düşürür, veri yok).
- **Rıza alıcıya bağlı (NG-204 · SEC NG-203 O-A1).** Ziyaretçi aktarım kutusunu BİR kuruluşun adı altında işaretler. Gönderimde sunucu ilin o anki kuruluşunu `public.province_transfer_org(text)` ile okur (SECURITY DEFINER, `province_transfer_org_name` ile aynı WHERE, girdi tek il, çıktı en çok bir satır `(tenant_id, org_name)`, EXECUTE yalnız `fabrika_app`; yalnız sunucu tarafı, id istemciye dönmez). Rıza ancak form ile gelen ad (`transferOrgName`) o anki adla aynıysa kaydedilir ve `transferConsentTenantId` + `transferConsentOrgName` yazılır; ad eskimiş ya da yoksa rıza yazılmaz (lead yine saklanır). `forwardPublicLead` yalnız haritanın hedefi = `transferConsentTenantId` ise sahiplenir ve iletir; değilse port çağrılmaz, sahiplenme olmaz, lead `unmatched/consent_recipient_mismatch` işaretlenir. İl aynı kuruluşa geri eşlenirse lead iletilebilir. Migration: `prisma/migrations/add-public-lead-transfer-recipient.sql` (+ `.down.sql`: alıcı kaydı dolu satır varsa reddeder; önce kod geri alınır). Ölçüm: `tests/public-lead-consent-recipient.live.test.ts`, `tests/transfer-org-name.live.test.ts`.
- **`PublicLead` yönlendirme alanları (NG-174 · SEC NG-170 Y-1/D-2).** Bir lead EN FAZLA BİR kiracıya aktarılır. `forwardPublicLead` hedefi port çağrılmadan ÖNCE tek koşullu `UPDATE ... WHERE routedTenantId IS NULL AND routeStatus IS DISTINCT FROM 'routed'` ile sahiplenir (kayıp çağrı count 0 görür; paralel çağrılarda tek satır). `routed` lead için tekrar çağrı yalnız AYNI kiracıya gider (M18 `duplicate` döner); eşleme başka kiracıya taşınmış, eşleme kalkmış ya da kiracı silinmişse `skipped/already_routed`, port çağrılmaz. `routed` kaydın üzerine `unmatched` yazılmaz. Kiracı silinince `routedTenantId` olduğu gibi kalır (FK değil; alıcının denetim izi). Yeniden yönlendirme (yeni alıcı) bilerek YOK: yeni rıza gerektirebilir, ürün/hukuk kararı açık. M18 hedefi reddederse (`tenant_not_found`/`tenant_ineligible`) sahiplenme `unmatched/tenant_refused`'a çevrilir; başka bir reddte ya da port hata verirse sahiplenme geri verilir (lead yeniden denenebilir).
- **Tutarlılık CHECK'i** `PublicLead_route_consistency_check`: ya üç alan da NULL; ya `routeStatus='routed'` + `routedTenantId` dolu + `routeReason` NULL; ya `routeStatus='unmatched'` + `routeReason` ∈ {`province_missing`, `province_unmapped`, `tenant_refused`, `consent_recipient_mismatch`} (= `UnmatchedReason`) + `routedTenantId` NULL. Migration: `prisma/migrations/add-public-lead-route-consistency.sql` (+ `.down.sql`: yalnız CHECK'i düşürür, veri kaybı yok). Mevcut satır ihlal ediyorsa migration sayıyı yazıp durur, sessizce düzeltmez.
- **Takılı (kopyasız) lead görünürlüğü (NG-182).** "Takılı" = `routeStatus='routed'` + `routedTenantId` dolu, ama o kiracıda `sourceRef = 'public-lead:<id>'` taşıyan NE `LeadContact` NE `Deal` var (NG-181 port hata verdiğinde sahiplenmeyi kiracıda bırakır; port hep hata verirse ya da eşleme sonra taşınırsa lead hiçbir ekranda görünmez). Kiracının sonradan soft-delete ettiği kopya kopya sayılır (teslim edildi); kiracı hard-delete olursa kopyaları cascade ile gider ve lead `tenantDeleted` ile listede çıkar. **Yalnız görünürlük:** yeniden yönlendirme, kopyalama, sahiplenmeyi bırakma ya da silme YOK; `forwardPublicLead`'e bağlı değil. Okuyucu `src/lib/leads/stuck-leads.ts` → `listStuckRoutedLeads(db, { olderThanMinutes, purpose })`: tek salt-okunur SELECT (`PublicLead` LEFT JOIN `Tenant` + iki `NOT EXISTS`; `(tenantId, sourceRef)` iki tabloda da benzersiz, her sonda tek indeks araması), `withSystemScopeOn('platform-admin' | 'cross-tenant-job')` içinde (iki literal çağrı yeri, `scripts/tenant-bypass-baseline.json` check D). Kiracı oturumu `PublicLead`'de 0 satır görür (NG-175). Eşik: `PUBLIC_LEAD_STUCK_AFTER_MINUTES` (`src/lib/env.ts`, varsayılan 60, 1..10080) — daha genç `routed` lead yolda sayılır. **Ekran:** Admin > Lead yönlendirme, eşleşmeyen listesinin altında "Takılı lead'ler (kopyasız)" (`listStuckRoutedLeadsAction`, `requirePlatformAdmin`, en çok `STUCK_PAGE_MAX`=200 satır + toplam; buton yok). **Alarm:** `public-lead-stuck` işi (`*/15 * * * *`, `src/lib/jobs/tasks/public-lead-stuck.ts`) her takılı lead için TEK açık `warn` `SystemAlert` açar (`source='public-lead-stuck'`, `meta = { publicLeadId, olderThanMinutes, routedAt, tenantDeleted }`, `dedupeKey='public-lead:<id>'`). `SystemAlert` kiracısız ve RLS'sizdir: meta'da kiracı id'si/adı ya da kişi verisi YOK (yalnız lead id; ad ekranda platform-admin kapsamında birleştirilir; `alerts:check` silinmiş kiracıyı gösteren alarmı da bu yüzden yakalamaz). Açık alarmı olan lead atlanır (ikinci koşu satır açmaz, sayaç artırmaz; `recordAlert`'in kendi katlaması yalnız kaynağın son 5 açık satırına baktığı için yetmez). Lead artık takılı değilse (kopya geldi, lead silindi) açık alarmı iş kapatır; operatör alarmı lead hâlâ takılıyken kapatırsa sonraki koşu yenisini açar. İş hata verirse `public-lead-stuck-job` kaynağıyla `error` alarmı yazıp yeniden atar. Canlı test: `tests/public-lead-stuck.live.test.ts`.

## 33. NexaGrant plan kataloğu ve deneme süresi: `NgPlan`, `NgPlanFeature`, `NgPlanPrice`, `NgTrialPolicy`, `NgSubscription` (NG-57)

Kaynak: NG-244 §6.1, `06-Fiyat-Politikasi.md` §1/§4/§7; kararlar K-584182 = A (ayrı plan id'leri), K-584180 = A (14 gün, belediye 30), K-584156 = A (yalnız TL ve avro). Migration `prisma/migrations/add-nexagrant-plan-catalog.sql` (idempotent; geri alma `.down.sql`). Kod: `src/lib/billing/nexagrant/`.

- **Neden Fabrika `Plan`/`Subscription` değil:** `Subscription.planId` `getEntitlements` → `grantsFor` (kod kataloğu) yolundan geçer ve tanımadığı id'de hata fırlatır. `ng-*` id'lerini oraya yazmak Fabrika yollarını kırardı. NexaGrant planı bu yüzden kendi tablolarında durur ve Fabrika yetkisine hiç karışmaz.
- **Katalog (platform verisi, `platform_read`):** Bu tablolar herkesçe okunur. `fabrika_app` bunlara hiç yazamaz; hem `platform_no_*` politikaları hem `REVOKE` (`prisma/rls.sql`, `prisma/rls-app-role.sql` 3c') bunu engeller. Satırları seed yazar (`prisma/seed-nexagrant-catalog.ts` ← `prisma/seed-data/nexagrant-catalog.ts`), sahip rolüyle.
  - `NgPlan`: `id` (`ng-free|ng-basic|ng-pro|ng-enterprise`), `tier`, `sortOrder`, `sellable`, `isFallback`. En fazla bir satırda `isFallback = true` olabilir (kısmi tekil indeks `NgPlan_single_fallback_key`).
  - `NgPlanFeature` (PK `planId, featureKey`): matrisin bir hücresidir. Satır yoksa plan o özelliği vermez. `limitValue` NULL ise sınırsızdır; `CHECK >= 0`. Özellik anahtarları `features.ts` `NG_FEATURE_KEYS` içindekilerdir; bilinmeyen bir anahtar hiçbir şey vermez. Ücretli planların `call_api` satırlarını seed'den önce `add-ng-call-api-feature.sql` de yazar (NG-657): yeni kod bu satır olmadan ücretli müşterinin Dış API çağrı listesini kapatır. Sıra ve geri alma: `docs/RELEASE_CHECKLIST.md` §3.1b.
  - `NgPlanPrice` (PK `planId, currency, interval`): `currency` için `CHECK IN ('TRY','EUR')`, `interval` için `CHECK IN ('year','month')`. `amountMinor Int?` kuruş/sent cinsindendir; NULL ise fiyat girilmemiştir ve satın alınamaz, `CHECK > 0`. **Seed tutar yazmaz:** her hücre NULL olarak eklenir ve seed var olan bir hücreye hiç dokunmaz (insert-only). Böylece sonradan elle girilen fiyat yeniden seed ile silinmez.
  - `NgTrialPolicy` (PK `segment`: `default|municipality`): `days` (`CHECK > 0`), `planId` (denemede verilen plan), `endPlanId` (deneme bitince düşülen plan).
- **`NgSubscription` (kiracı verisi, `tenant_isolation`):** PK `tenantId`, Tenant ile birlikte silinir. Alanlar: `planId` (FK `NgPlan`), `status` (`SubStatus`), `provider` (`ng-trial|manual|…`; ödeme sağlayıcısı henüz kararlaştırılmadı), `trialSegment`, `trialStartedAt`, `trialEndsAt`, `trialEndPlanId`, `trialEndedAt`. Satır yoksa kiracı fallback plandadır (Ücretsiz Kontrol). Deneme alanları başlangıçta politikadan **kopyalanır**; politika sonradan değişirse süren bir denemenin bitişi kaymaz.
- **Deneme akışı:**
  - **Başlangıç:** Kayıt sırasında (`src/lib/auth.ts`, `src/lib/oauth-registration.ts`) aynı transaction içinde `startNgTrialAtRegistration` çağrılır. Bu fonksiyon işlemin o kiracıya bağlı olduğunu kontrol eder ve başka bir kiracıya bağlı işlemi reddeder. Başlatma tek seferliktir (`ON CONFLICT DO NOTHING`).
  - **Bitiş anı:** `pilotEndsAt` ile aynı hesaplanır. Başlangıç günü 1. gün sayılır ve deneme `days` gün sonra İstanbul saatiyle 00:00'da biter. Bitiş anının kendisi "bitti" sayılır.
  - **Okuma:** `readNgBillingState` yalnız okur. Bitmiş bir deneme bellekte bitiş planına düşer, yani karar hiçbir yazmayı beklemez.
  - **Yazma:** `settleNgTrial` düşüşü kaydeder (`status ACTIVE`, `trialEndedAt`). Çağrı koşullu `updateMany` ile yapılır; ikinci ya da eşzamanlı bir çağrı hiçbir satırı değiştirmez.
  - **Etki:** Deneme kiracıyı salt-okur yapmaz. Plan düşer ve özellikler daralır; hiçbir veri silinmez.
- **Yetki:** `can(role, action, { feature, grantedFeatures, moduleOpen? })` (`src/lib/rbac.ts`) yetkinin tek yoludur. NexaGrant için çağıran `canUseNgFeature` (`authz.ts`) olur: önce rol izni, sonra planın o özelliği vermesi, sonra (eşlenmişse) modülün açık olması aranır. İki argümanlı `can()` eskisi gibi çalışır.
- **Dağıtım sırası:** Migration koddan ÖNCE uygulanmalıdır, çünkü kayıt akışı `NgSubscription` tablosuna yazar. Tablo yoksa kayıt düşer.
- **NG-250 eklemeleri:**
  - **CHECK `NgSubscription_trialing_has_end_check`** (`add-ng-subscription-trialing-check.sql`): `status <> 'TRIALING' OR ("trialEndsAt" IS NOT NULL AND "trialEndPlanId" IS NOT NULL)`. Bitişi yazılmamış bir deneme hiç düşmezdi; veritabanı artık böyle bir satırı reddeder. Kuralı bozan eski satır varsa migration sayısını yazıp durur, satırı kendisi düzeltmez. Geri alma: `.down.sql` (yalnız CHECK'i düşürür).
  - **Status koruması:** Planını yalnız `TRIALING` ve `ACTIVE` satırı taşır. `PAST_DUE`, `CANCELED` ve `PAUSED` satırlar fallback plan olarak okunur; satır ve status olduğu gibi kalır (`NG_PLAN_CARRYING_STATUSES`, `repository.ts`).
  - **Kapsam (K-584603 = A):** NexaGrant plan kapısı ve sayaçları yalnız `NgSubscription` satırı olan kiracıya uygulanır. Satırı olmayan kiracı (demo, Fabrika, e2e) mevcut Fabrika kapılarıyla devam eder.
  - **Ürün yolları:** Özellik → yol tablosu `src/lib/billing/nexagrant/bindings.ts`. Modüle bağlı özellikler `NG_FEATURE_MODULE` içinde durur: `partner_search` ve `similar_projects` → M1; `eligibility_check` → M0 (NG-629).
  - **Sayaçlar** (`usage.ts`): koltuk = üyeler + bekleyen davetler. Uygulanması `NG_SEAT_LIMIT_ENFORCED=true` bayrağına bağlıdır, varsayılan kapalı. YZ kotası = bu İstanbul ayındaki `AiUsageLog` satır sayısı; `generateCompletion` içinde kredi kilidi altında uygulanır. Yeni tablo yok.
- **NG-271 eklemesi — `NgAiQuotaHold` (kiracı verisi, `tenant_isolation`; `add-ng-ai-quota-hold.sql`):** uçuştaki bir NexaGrant YZ çağrısı için bir satır. Alanlar: `id` (cuid), `tenantId` (FK `Tenant`, birlikte silinir), `createdAt`, `expiresAt`; indeks `(tenantId, expiresAt)`.
  - **Neden:** Kota kontrolünün kredi kilidi, sağlayıcı çağrılmadan önce commit'te bırakılıyordu. `AiUsageLog` satırı ise yanıttan sonra yazılıyordu. Aynı anda başlayan N çağrı aynı sayımı görüyordu (ölçüm: limit 50, başlangıç 49, 12 paralel çağrının 12'si geçti, ay 61'de bitti).
  - **Akış:** `assertNgAiQuota` kilit altında **`AiUsageLog` satırları + süresi dolmamış hold'ları** sayar. Geçen çağrı için bir hold yazar ve id'sini döner.
    - Teslim edilen, kesilen ya da reddedilen yanıtta `generateCompletion`, `AiUsageLog` satırını yazdığı transaction'da hold'u siler.
    - Sağlayıcı hatası, zaman aşımı, kredi reddi ve kullanım satırı yazılamadığında hold geri verilir (`releaseNgAiHold`).
    - Süreç ölürse hold `expiresAt` anında (`NG_AI_HOLD_TTL_MS` = 15 dk) sayılmaz olur; kiracının bir sonraki kontrolü onu siler. Kiracı kalıcı olarak kilitlenmez.
  - **Kapsam:** Yalnız `NgSubscription` satırı olan ve YZ limiti sonlu olan kiracıda hold alınır. Sınırsız plan ve NexaGrant dışı kiracı hiç satır yazmaz.
  - **Plan ekranı:** `readNgUsage` hold'ları göstermez (yalnız satırlar); hold saniyelik bir ara durumdur.
  - **Kalıcılık:** Satırlar bir çağrı süresince yaşar; tabloda kalıcı veri yoktur. Geri alma: `.down.sql` (tabloyu düşürür; kodla aynı dağıtımda geri alınmalı).
  - **Dağıtım sırası:** Migration koddan ÖNCE uygulanır, yoksa NexaGrant kiracısının her YZ çağrısı düşer.
- **NG-629 eklemesi — `CallFitCheck` (kiracı verisi, `tenant_isolation`; `add-call-fit-check.sql`):** bir kiracının bir ay içinde gerekçeli uygunluk sonucunu açtığı her çağrı için bir satır. Alanlar: `id` (cuid), `tenantId` (FK `Tenant`, birlikte silinir), `monthStart` (İstanbul ay başı, UTC), `topicIdentifier`, `createdAt`; UNIQUE `(tenantId, monthStart, topicIdentifier)`.
  - **Hak:** Ay içinde bir çağrının sonucunu ilk kez açmak bir hak düşürür; aynı çağrı aynı ay yeniden ücretsiz açılır. Sayı katalogdan okunur (`eligibility_check`), karar `ngLimitAllows` ile verilir. Sınırsız planda satır yazılmaz.
  - **Eşzamanlılık:** `takeEligibilityCheck` (`usage.ts`) sayım ile yazmayı kiracı başına `pg_advisory_xact_lock` altında yapar; aynı anda gelen istekler sınırı aşamaz.
  - **`topicIdentifier` FK değildir:** Çağrı silinse de harcanan hak sayılmaya devam eder.
  - **Dağıtım sırası:** Migration koddan ÖNCE uygulanır. Geri alma: `.down.sql` (tabloyu ve ay içi sayımı düşürür).

## 34. `CookieConsentRecord` — çerez rıza kaydı (NG-9 · FE-1.5)

Çerez bandı ve tercih panelinde (`src/components/CookieConsent.tsx`) **sunucuya kaydedilen her seçim** için bir satır (sunucu meşgulken — 503 `busy` — satır yazılmaz; bkz. aşağıdaki Busy yolu). Kayıt kendi veritabanımızdadır; üçüncü taraf rıza platformu yok. Tercih değiştikçe yeni satır düşer, eski satır silinmez ve değişmez (son satır geçerli seçimdir, öncekiler rızanın geçmişidir).

- **Kişisel veri yok.** `tenantId`, kullanıcı id'si, IP, user agent, e-posta tutulmaz; uç nokta bunları okumaz. Ziyaretçi, tarayıcıda ilk seçim anında üretilen rastgele bir UUID ile anılır (`localStorage['fabrika_consent_id']`, `CONSENT_VISITOR_ID_STORAGE_KEY`). Bu id analitik olaylarıyla gitmez; analitik id'si (`fabrika_analytics_anon_id`) ayrıdır ve iki kayıt birleştirilemez. Oturumlu kullanıcıda da aynı anonim id kullanılır (kullanıcıya bağlanmaz).
- **Alanlar.** `id` (cuid), `visitorId` (UUID), `choice` (`accept_all` | `reject_all` | `custom`; "Seçimimi kaydet" her zaman `custom`), `analytics`, `marketing` (Boolean; zorunlu kategori her zaman açık olduğu için sütunu yok), `policyVersion` (`COOKIE_POLICY_VERSION`, `src/lib/cookie-consent.ts`; hukuk onayına kadar `draft-…`; sunucu yalnız `ACCEPTED_COOKIE_POLICY_VERSIONS` listesindeki sürümü kabul eder, bilinmeyen sürüm 400 ve satır yazılmaz — NG-367 Ö-2; sürüm yükseltilince eski değer bir dağıtım penceresi boyunca listede kalır), `locale` (`tr`/`en`), `createdAt` (sunucu saati, UTC).
- **Yazıcı.** Tek yol: `POST /api/cookie-consent` → `recordCookieConsent` (`src/lib/cookie-consent-record.ts`). Zod şeması `.strict()` (fazla alan → 400) ve seçim ile kategorilerin tutarlılığını ister (`accept_all` ikisi de açık, `reject_all` ikisi de kapalı). Yanıtlar: 201 · 400 `invalid` · 429 `rate_limited` · 503 `busy` · 500. İstemci isteği beklemez (`keepalive`, hata sessiz); tarayıcıdaki seçim her durumda geçerlidir ve neyin yükleneceğini o belirler.
- **Busy yolu (NG-614).** Ziyaretçi kilidi ya da DB havuzu sınırlı beklemede (kilit: 1 sn, havuz kuyruğu: `COOKIE_CONSENT_QUEUE_MS`) boşalmazsa yanıt `503 { error: 'busy' }`'dir. Bu durumda **satır yazılmaz**; sunucu yeniden denemez. İstemci (`sendConsentRecord`, `src/lib/cookie-consent.ts`, NG-618) yalnız bu yanıtta, 0,5–1,5 sn rastgele bir beklemeden sonra isteği **en çok bir kez daha** gönderir; 400, 429, 500 ve ağ hatasında göndermez (500 ve ağ hatasında satır yazılmış olabilir). Beklerken aynı sayfada ya da başka bir sekmede yeni bir seçim yapılırsa eski seçim yeniden gönderilmez. **Kalan kayıp:** ikinci deneme de başarısız olursa (503, 429, 500 ya da ağ hatası) ya da sayfa o arada kapanır, yenilenir veya başka sayfaya tam geçiş olursa kayıt yazılmayabilir; bu, geri çekme (`reject_all`) için de geçerlidir. Her busy yanıtı sunucu logunda `error` seviyesinde görünür (`cookie consent not stored: database busy`); alarm ya da metrik yoktur. Bu yüzden yukarıdaki "kaydedilen her seçim için bir satır" ve "son satır geçerli seçimdir" kuralları busy ile kaydedilmemiş seçimler için geçerli değildir: o seçim yalnız tarayıcıdadır. Sunucudaki satır seti, tarayıcıdaki seçimin bir alt kümesi olabilir. Karar: ROADMAP "Açık kararlar" 26 (b).
- **Sınır.** Ziyaretçi id'si başına 1 saatte en çok 30 kayıt (`COOKIE_CONSENT_HOURLY_LIMIT`); sayım ve yazma ziyaretçi başına `pg_advisory_xact_lock` altında, eşzamanlı istekte de aşılmaz (NG-367 Ö-4). Uç noktanın adres ve süreç pencereleri (`ReportLimiter`): kendi adres sınırını aşan istek süreç penceresine sayılmaz, tek adres başkasının kaydını 429'a düşüremez (NG-367 Ö-1). İd istemcide üretildiği için yeni id ile atlatılabilir; tablo kişisel veri taşımadığından risk yalnız hacimdir (bkz. Açık işler).
- **RLS.** `SYSTEM_WIDE` + `SYSTEM_SCOPE_POLICY` (`scripts/rls-models.ts`); RLS **açık**, tek politika `system_scope`. `system_scope_open()` tabloyu yalnız `cookie-consent` (yazma; NG-367 Ö-3'ten beri ayrı amaç, öncesinde `public-intake`), `platform-admin` ve `cross-tenant-job` amaçlarına açar; `cookie-consent` amacı da bu tablodan başka hiçbir tabloyu açmaz (`prisma/rls.sql`). Kiracı oturumu ve diğer amaçlar (`public-intake` dahil) 0 satır görür, yazamaz. Ölçüm: `rls:verify` (`scripts/check-rls-live.ts`: tablo probu, `COOKIE_CONSENT_*`, `PURPOSE_NARROWED`) ve `tests/cookie-consent-record.live.test.ts`.
- **İndeksler.** `(visitorId, createdAt)` (sınır ve geçmiş), `createdAt` (saklama süresi ve gecelik temizlik, aşağıdaki Saklama maddesi).
- **Migration.** `prisma/migrations/add-cookie-consent-record.sql` (idempotent; `system_scope_open` yoksa RLS'yi kapalı bırakıp NOTICE yazar, `db:rls` sonra açar). Geri alma: `.down.sql` (tabloyu düşürür; rıza geçmişi kaybolur — önce kod geri alınmalı).
- **Saklama (NG-366, NG-363 B-1).** Her satır kendi `createdAt`'inden itibaren **1095 gün** (3 yıl) tutulur (`COOKIE_CONSENT_RETENTION_DAYS`, `src/lib/cookie-consent-retention.ts`; patron 26.11.2026'da onayladı, öneri `docs/agent-results/NG-366-pm-gnd.md` seçenek B). Gecelik `cookie-consent-cleanup` işi (03:40 UTC, `src/lib/jobs/schedule.ts`) `DELETE … WHERE "createdAt" < cutoff` çalıştırır; yalnız satır sayısını loglar, satır içeriğini değil. Rıza yenilenince eski satır silinmez (satır başına süre); "sonsuza dek" istisnası yok. Purge `cross-tenant-job` kapsamında çalışır (`system_scope_open` bu tabloyu bu amaca açar).
- **Açık işler.** `policyVersion` değişince ya da 12 ayı geçince bandın yeniden sorulması henüz yok (yalnız kaydedilir); bu NG-371 (fe) işi, birleşmeden saklama PR'ı canlıya çıkmamalı. Metin hukuk onayı bekliyor.

## 35. Konsorsiyum üye aşaması ve niyet mektubu: `ConsortiumSeat.memberStage`, `memberStageAt`, `loiReceivedAt`, `loiDocumentUrl` (NG-364 · K-586296 = B · NG-20 F11)

- **Neden ayrı tablo yok:** K-586296 = B. Aşama koltuğa aittir: bir koltukta bir üye olur, aşaması da onunla birlikte durur. `SeatStatus` değişmedi (`OPEN|CANDIDATE|INVITED|CONFIRMED|DECLINED`); aşama onun yanında, üyeyle konuşmanın nerede olduğunu söyler.
- **Alanlar (hepsi NULL olabilir; migration öncesi koltuklar NULL kalır):**
  - `memberStage MemberStage?`: `INTERESTED → MET → LOI → CONFIRMED` (yeni enum `MemberStage`). NULL = henüz aşama girilmedi.
  - `memberStageAt DateTime?` (UTC): aşamanın son değiştiği an. Aynı aşamada yalnız mektup bilgisi değişirse korunur.
  - `loiReceivedAt DateTime?` (UTC): niyet mektubunun alındığı gün. Tarih-only giriş UTC gece yarısı olarak yazılır; gelecek tarih reddedilir.
  - `loiDocumentUrl String?`: mektubun bağlantısı; yalnız `https` (Zod), en çok 2048 karakter.
- **Geçiş kuralları (tek yer `src/modules/m8/server/member-stage.ts` `planMemberStageChange`, saf, birim testli):** koltukta üye (`organizationId` veya `partnerOrgId`) yoksa ve koltuk `DECLINED` ise aşama yazılmaz. İleri atlama serbesttir, geri dönüş de serbesttir; geri dönüşte mektup verisi silinmez ama sayılmaz. `CONFIRMED` aşaması yalnız `SeatStatus = CONFIRMED` koltukta olur; `CONFIRMED` bir koltuk başka aşamaya alınamaz. LOI alanları `LOI` öncesi aşamada gönderilemez. Yazım `updateMany` ile okunan durum (`status`, üye, `memberStage`) WHERE'de tutularak yapılır; arada değişen koltuk `SEAT_CHANGED` döner, hiçbir şey yazılmaz.
- **Senkron:** `confirmSeatAssignment` koltuğu `CONFIRMED` yaparken `memberStage = CONFIRMED`, `memberStageAt = now` yazar (mektup uydurmaz). `inviteSeatCandidate` koltuğa **başka** bir kurum koyarsa dört alanı temizler; eski üyenin mektubu yeni üyeye sayılmaz.
- **Server action:** `setSeatMemberStage(input)` (`src/modules/m8/server/actions.ts`): `requireTenantAction({ can: 'manage_workspaces' })` → Zod → `withTenant` → `setMemberStage`. Kodlar: `INVALID_INPUT`, `SEAT_NOT_FOUND` (başka kiracının koltuğu RLS altında görünmez), `SEAT_CHANGED`, ve kural kodları `NO_MEMBER|SEAT_DECLINED|SAME_STAGE|SEAT_NOT_CONFIRMED|SEAT_IS_CONFIRMED|LOI_BEFORE_STAGE|LOI_IN_FUTURE`.
- **G1 kuralı (`requireLetterOfIntentForCriticalSeats`, **varsayılan KAPALI**; G1 `ruleVersion` 1.1):** kural açıkken üyesi olan her kritik (`required`) koltukta mektup kayıtlı olmalı: üye var + `memberStage ∈ {LOI, CONFIRMED}` + `loiReceivedAt` dolu. Eksikse ret kodu `G1_NO_LOI` (`{ role }`), `GateDecision.inputs.criticalRolesWithoutLoi`. Üyesi olmayan koltuk zaten "doldurulmadı" diye reddedilir, ikinci kez mektup için reddedilmez. Hesap `src/lib/gates/g1-consortium.ts` `g1ConsortiumFacts` içindedir; kapı ve ekran aynı fonksiyonu kullanır.
- **Varsayılan neden kapalı (patron kararı 25.11.2026):** migration öncesi koltuklarda `memberStage` NULL; kural açık başlasaydı kritik rolü olan her fırsat merge sonrası G1'de `G1_NO_LOI` ile takılırdı. Mektubu girecek ekran (NG-20 Faz 2) gelince `src/lib/scoring/defaults.ts` içinde `true` yapılır. Kapalıyken `G1_NO_LOI` hiç üretilmez ve `GateDecision.inputs` `criticalRolesWithoutLoi` taşımaz; ekran girdisi eksik mektupları yine listeler ama `letterOfIntentRequired: false` der (engel değil, bilgi). Ayarlar → Kapılar ekranı satırı "Aranmaz / Not required" gösterir. Kuralın testleri ayarı açıkça `true` verir (`tests/helpers/gate-rules.ts`).
- **Ekran girdisi:** `loadG1ConsortiumInputs(tx, tenantId, opportunityId)` yalnız okur ve UI için `unfilledCriticalRoles`, `criticalRolesWithoutBackup`, `criticalRolesWithoutLoi`, `letterOfIntentRequired` ve koltuk başına aşama + mektup durumunu döndürür. Fırsat kiracıda değilse `null`.
- **RLS:** yeni tablo yok; alanlar `ConsortiumSeat`'in mevcut `tenant_isolation` politikası altındadır.
- **Migration:** `prisma/migrations/add-consortium-seat-member-stage.sql` (yalnız ekleme; `CREATE TYPE` `duplicate_object` ile, kolonlar `ADD COLUMN IF NOT EXISTS`; iki kez koşmak güvenli). Geri alma: `add-consortium-seat-member-stage.down.sql` (kolonları ve enum'u düşürür; veri kaybı = aşama ve mektup kayıtları).

## 36. Çağrı değişikliği ve G0 yeniden onayı: `Topic.changeLog`, `Opportunity.g0ReapprovalRequiredAt`, `g0ReapprovalChangeId` (NG-48 · BE-07 · şartname §17.3)

- **Neden ayrı tablo yok:** kart kuralı "mevcut tablolara alan ekle". Değişiklik geçmişi çağrıya (sistem çapı `Topic`, RLS'siz) aittir; bayrak fırsata (kiracıya özel `Opportunity`, mevcut `tenant_isolation` altında) aittir.
- **`Topic.changeLog Json @default("[]")`:** en yeni en sonda, en çok 50 kayıt (`CALL_CHANGE_LOG_MAX`; taşan en eski düşer). Kayıt: `{ id, at, tz, actor, fields: [{ field, from, to }] }`. `at` UTC ISO; `tz` çağrının ilk son tarihinin IANA bölgesi (`deadlines[0].tz`), yoksa ya da geçersizse `UTC` — kayıt `tz`'siz yazılmaz, eski `tz`'siz kayıt `UTC` okunur. `actor` = `sync:<kaynak>` (`sync:sedia`, `sync:eurostars`, `sync:tubitak`, TR ajans kaynakları). İzlenen alanlar (`TRACKED_TOPIC_FIELDS`): `title, status, deadlines, budgetPerProjectCents, numProjects, typeOfAction, isLumpSum, isTwoStage, eligibility`. `description`, `keywords`, `sourceUrl`, `rawHash` izlenmez (metin yeniden yazımı fırsatı G0'a geri göndermez). Karşılaştırma kanonik biçimde: anahtar sırası, `Date` ↔ ISO metin, `bigint` ↔ metin ve boş metin ↔ `null` değişiklik sayılmaz; yazılmayan alan (`undefined`) değişiklik değildir.
- **Yazım (NG-417 K3-5):** kayıt, senkronun `Topic` yazımıyla aynı işlemde (`writeTopicWithChange`) SQL içinde eklenir: `"changeLog" || jsonb_build_array($entry)`, son 50'si tutulur. Dizi uygulamada okunup bütün olarak yeniden yazılmaz; K1 ile bir TR ajans kaynağı aynı çağrıya aynı anda yazarsa iki kayıt da kalır (READ COMMITTED satır kilidi ikinci yazımı ilkinin sonucunun üstüne kurar).
- **Ekran okuma şekli:** `toCallChangeEntries(changeLog)` → en yeni önce `{ id, at, tz, actor, change, fields }` (PR #483 `CallChangeEntry` ile aynı; `entry.tz ?? null` okuyan ekran `tz`'yi her zaman dolu bulur).
- **`Opportunity.g0ReapprovalRequiredAt DateTime?` (UTC) + `g0ReapprovalChangeId String?`:** bağlı çağrı değiştiğinde dolar. İlk bekleme anı korunur, `changeId` en son değişikliği gösterir. Bayrak açıkken `runGate` G1–G4'ü `G0_REAPPROVAL_REQUIRED` ile reddeder (`GateDecision.inputs.g0ReapprovalRequiredAt/ChangeId`); G0 geçişi bayrağı yalnız `changeId` hâlâ aynıysa (`updateMany` WHERE'inde) temizler, aradan yeni değişiklik geldiyse bayrak kalır. G0'ı geçmiş fırsatın aşaması (`stage`) G0 yeniden onayında düşürülmez. G0 reddi bayrağı temizlemez.
- **Bağ:** `Opportunity.topicId` FK değildir; ya `Topic.id` ya portal tanımlayıcısı (`identifier`) taşır. Yayılım ikisini de eşler; eşleme büyük-küçük harf duyarsızdır (`topicMatchKey`: `İ` önce `i`ye çevrilir, sonra küçük harfe; sorguya çağrının kırpılmış ham değerleri `mode: 'insensitive'` ile gider, PG iki tarafı da katlar; NG-417 K3-4 / K1-1). Boşluk yalnız çağrı tarafında kırpılır: fırsatın `topicId`'si kırpılmadan karşılaştırılır, baştaki/sondaki boşluklu eski bir kayıt eşleşmez. Pipeline yeni fırsatta `topicId`'yi `canonicalTopicRef` ile çağrının kendi yazımına çevirir (eşleşme yoksa kırpılmış metin kalır); G0 hesabı da konuyu `findTopicByRef` ile aynı kuralla bulur. Yalnız `status ∈ {ACTIVE, ABOVE_THRESHOLD}` ve arşivsiz (`deletedAt IS NULL`) fırsatlar işaretlenir. Yeni indeks `Opportunity(tenantId, topicId)`.
- **Yayılım (`src/lib/calls/call-changes.ts`):** K1 (`syncK1Topics`) ve TR ajans (`tr-agency-calls`) aynı yazımda kaydı ekler, koşu sonunda `carryCallChanges` ile kiracı başına `withTenant` kapsamında `propagateInTenant` çalışır. Alıcı fırsat sahibi (kiracıda canlı üye ise), değilse kiracının tüm `TENANT_OWNER`'ları. Bildirim `dispatchNotification` ile, tür `CALL_CHANGED`, `dedupeKey = call-changed:<opportunityId>:<changeId>` (aynı değişikliğin yeniden koşusu ikinci bildirim yazmaz). Payload yalnız kimlik ve alan kodları: `{ opportunityId, topicIdentifier, changeId, fields }`. Bir kiracının hatası diğerlerini durdurmaz; hata ya da düşen yayılım senkronu kırmaz, tek bir `SystemAlert` (`<kaynak>:call-change-fanout-failed`) yazar. İş çıktısında `callChanges { topics, replayed, opportunitiesFlagged, notificationsDispatched, tenantsFailed, fanoutFailed }`.
- **Yeniden türetme (NG-417 K3-3):** her koşu sonunda `carryCallChanges`, son `CALL_CHANGE_REPLAY_HOURS = 72` saatin `changeLog` kayıtlarından olayları yeniden türetir (`loadReplayEvents`) ve bu koşunun olaylarıyla birlikte yayar; aynı `changeId`'de bu koşununki kazanır. Yayılımı düşen değişiklik, sonraki koşu yeni fark görmese de fırsata ulaşır; `dedupeKey` ikinci bildirimi engeller. 72 saat: K1 günde bir (02:00 UTC, `schedule.ts` `0 2 * * *`) koşar, bir kayıp + iki başarısız ya da atlanmış koşuyu karşılar. Yeniden türetilen olay (`at` taşır) değişiklikten sonra oluşturulmuş fırsatı ya da değişiklikten sonra geçmiş G0 kararı (`GateDecision` gate `G0`, `passed`, `decidedAt >= at`) olan fırsatı yeniden işaretlemez. Migration yok.
- **Kayıp alarmı (NG-418 K3-a/K3-c):** son başarılı yayılımın zamanı `SystemAlert`'te tek bir kalp atışı satırında tutulur: `level='info'`, `source='call-changes'`, `meta.heartbeat='call-change-fanout'`, `meta.lastOkAt` = son başarı (ISO); `resolvedAt` her başarıda aynı anla yeniden yazılır ve satır çözülmüş görünür, ama zamanın kaynağı `resolvedAt` değildir (NG-418 K2-1: yönetici "yeniden aç/çöz" işlemi satırın `resolvedAt`'ini değiştirse de son başarı zamanı susturulmaz). Eski satırda `meta.lastOkAt` yoksa `resolvedAt` bir kez zaman olarak alınır. Satır çözülmüş doğar; açık alarm listesine, `recordAlert` tekilleştirmesine ve `pnpm alerts:check`'e girmez. Başarı: yeniden türetme okundu ve yayılım her kiracıya ulaştı (`tenantsFailed = 0`; taşınacak bir şey olmaması da başarı). Zaman yalnız ileri gider (`meta.lastOkAt` daha yeniyse o korunur). Her koşu başında son başarı `CALL_CHANGE_STALE_HOURS = 36` saatten eskiyse tek bir duran `error` alarmı yazılır (`dedupeKey = call-changes:<kalp-atışı-anahtarı>-stale`; sonraki koşular aynı satırın sayacını artırır). 36 < 72: alarm çıktığında başarısız serinin ilk değişikliği hâlâ yeniden türetme penceresindedir. Günlük K1 koşusu 02:00 UTC'de çalıştığından 36 saat, başarısız serinin 48. saatindeki koşuda alarmı çıkarır (NG-419; 48 saatte eşik `<=` nedeniyle sessiz kalıp alarmı 72. saate kaydırıyordu). Kalp atışı henüz yoksa (hiç başarılı olmamış yayılım) beklenen başlangıç anı `_private_known_crontabs.known_since` (graphile-worker, `identifier = 'k1-daily-calls'`; yalnız o iş bu kalp atışını yazar, `tr_agency_calls`'ın kendi cron'u yok) okunur ve aynı 36 saat kuralıyla, aynı `dedupeKey` ile, `meta.never = true` ve `meta.neverOkSince` taşıyan bir `error` alarmı üretilir (NG-423). `known_since` 36 saatten yeniyse (taze kurulum) alarm yok; satır yoksa alarm yok. `known_since` **worker'ın kendi bağlantısından** (`helpers.withPgClient`, `JOBS_DATABASE_URL`, rol `fabrika_jobs`; `src/lib/jobs/known-since.ts`) okunur, Prisma'dan (`fabrika_app`) değil: `graphile_worker` şemasına `fabrika_app`'in yetkisi yoktur ve Prisma okuması "permission denied" ile düşerdi (NG-423 K1). Okuma hata verirse `source='call-changes'`, `dedupeKey = call-changes:call-change-fanout-scheduled-since-read-failed` (SABİT, çağıran kaynaktan bağımsız; NG-423 K2-A) ile ayrı bir `error` alarmı yazılır (hata metni saklanmaz); okuma düzelince, ya da kalp atışı var olduğunda (sweep veya sync çağırsın) bu alarm kapanır. Alarm yalnız yayılıma aittir: sweep'te açılıp sync'in ilk başarısıyla (`markFanoutOk`) kapanması bu yüzden çalışır. Sync ve sweep bu kontrol yüzünden iş hatası vermez (yazma hatası da yalnız loglanır). Başarılı yayılım bu alarmı da kapatır. `alerts-sweep`, stale kontrolünü sweep'in `finally` bloğunda yapar (NG-423): sweep hata fırlatsa bile kontrol koşar; sweep'in kendi hatası yine iş hatası olarak yayılır, kontrolün hatası yalnız loglanır. Başarılı yayılım, açık bayat alarmı aynı `dedupeKey` ile kapatır (`resolveAlerts`, NG-419). Günlük `alerts-sweep` (04:15 UTC) aynı kalp atışı kontrolünü her koşuda yapar: bir kez başarılı olup duran yayılımı yakalar (NG-419). `ScheduledJob.missedTickAlert` bu kontrolde kullanılmaz; o bayrak `findMissedTicks` (`job-queue-health`) için okunur (NG-423 sinyal kararı: `known_since` kaydı kurulumun ilk kayıt anını tutar ve restart'ta değişmez). Topic eşleşmesi (`Opportunity.topicId` ↔ kimlik) büyük/küçük harf duyarsızdır: SQL tarafı `lower(translate(topicId COLLATE "C", TOPIC_FOLD_FROM, TOPIC_FOLD_TO))` ile, JS tarafı `topicMatchKey` aynı harf eşlemesiyle (`İŞĞÜÖÇ` → `işğüöç`, sonra ASCII küçültme) çalışır; tek kaynak `src/lib/calls/call-changes.ts`. Noktasız `ı` `i`'ye katlanmaz (eski insensitive eşleşme de katlamıyordu). Yeniden türetme okuması hata verirse `<kaynak>:call-change-replay-failed` alarmı yazılır (hata metni saklanmaz, bağlantı adresi taşıyabilir). Yeni tablo/kolon yok, migration yok.
- **Harf çakışması (NG-418 K3-b):** yalnız harfle ayrılan iki konu (`ABC`, `abc`) aynı koşuda değişirse fırsat, `topicId`'si birebir eşleşen konunun olayını alır; birebir eşleşme yoksa küçük harf eşleşmesinde en küçük `identifier`'lı (kod noktası sırası) konu seçilir. Bir konunun changeId'si başka konunun adıyla bildirilmez.
- **`NotificationType.CALL_CHANGED`:** §13 olayı "çağrı değişikliği" (`NotificationEvent.CALL_CHANGED`); kullanıcı tercihi uygulanır.
- **RLS:** yeni tablo yok; `Opportunity` ve `Notification` mevcut `tenant_isolation` altında, `Topic` sistem çapı.
- **Migration:** `prisma/migrations/add-call-change-log.sql` (yalnız ekleme: `ALTER TYPE … ADD VALUE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`; iki kez koşmak güvenli). Geri alma: `add-call-change-log.down.sql` (`scripts/apply-migrations.sh --down`; kayıplı: değişiklik geçmişi, bekleyen yeniden onay bayrakları ve `CALL_CHANGED` bildirimleri silinir; enum yeniden kurulur).

## 37. Çağrı belge arşivi ve YZ özeti: `CallDocument`, `CallAiSummary` (NG-47 · BE-06 · şartname §4 `call_document`, §5)

- **`CallDocument` (paylaşımlı, `tenantId` yok, RLS kapalı; `scripts/rls-models.ts` SYSTEM_WIDE):** bir çağrı konusunun (`Topic`) yayımlanmış belgeleri. Alanlar: `topicId` → `Topic.id` (FK, `ON DELETE CASCADE`), `name`, `kind` (`CALL_TEXT|WORK_PROGRAMME|FAQ|TEMPLATE|ANNEX|GUIDE|OTHER`; liste `src/core/contracts/call-detail.ts` `CALL_DOCUMENT_KINDS`, DB `CHECK`), `sourceUrl` (belgenin alındığı adres; yalnız `https://`, DB `CHECK` + Zod), `storageUrl?` (arşiv kopyası, R2), `contentHash?` (`sha256:<64 hex>`), `retrievedAt` (UTC, alınma anı), `createdAt`, `updatedAt`. Tekil: `(topicId, sourceUrl)`; indeks: `(topicId, retrievedAt)`.
  - **Yazım idempotent:** `recordCallDocuments` (`src/lib/calls/call-documents.ts`) `(topicId, sourceUrl)` üzerinden upsert eder; aynı belge yeniden alınınca satır güncellenir, ikinci satır açılmaz. Bir partide aynı adres iki kez gelirse sonuncusu kalır.
  - **Kim yazar:** `POST /api/topics/[identifier]/documents` yalnız platform yöneticisi (`scope.isPlatformAdmin`); tablo bütün kiracılara açık olduğu için kiracı kullanıcısının satır eklemesi herkese yayın olurdu. `fabrika_app`: `SELECT, INSERT, UPDATE` (DELETE/TRUNCATE yok; satır `Topic` silinince cascade ile gider). K1 toplayıcısının belgeleri buraya yazması sonraki adımdır.
- **`CallAiSummary` (kiracıya özel, RLS `tenant_isolation`):** çağrı detayındaki YZ özeti. Alanlar: `tenantId`, `topicId` (FK, `ON DELETE CASCADE`), `locale` (`tr|en`, `CHECK`), `label` (varsayılan ve tek değer `DRAFT`, `CHECK (label = 'DRAFT')`: özet DB düzeyinde de "taslak / iç ön değerlendirme"dir, resmî değerlendirme diye kaydedilemez), `text`, `source` (konu sayfası adresi ya da `SEDIA <identifier>`), `sourceVersion` (`sha256:<16 hex>`, modele giden verinin parmak izi), `provider`, `model` (sağlayıcının bildirdiği model sürümü), `generatedAt` (UTC), `generatedBy?` (User.id, FK yok). Tekil: `(tenantId, topicId, locale)`; indeks: `(tenantId, generatedAt)`.
  - **Üretim:** `generateCallSummary` (`src/lib/calls/call-summary.ts`) → `separatedPrompt('m0/call-summary', {}, veri, locale)` → `generateCompletion` (`src/lib/llm.ts`; kredi rezervasyonu + `AiUsageLog`, eylem `M0:call-summary`, 1 kredi, patron onayı bekliyor, `docs/BILLING.md`). Boş yanıt saklanmaz.
  - **Bayatlık:** okurken güncel konu metni + belge listesinden parmak izi yeniden hesaplanır; saklanan `sourceVersion` farklıysa görünüm `stale: true` döner. Yeniden üretim aynı satırı günceller.
- **Hazırlık süresi uyarısı (tablo yok, saf hesap):** `computePrepWarning` (`src/lib/calls/prep-warning.ts`) `Topic.deadlines[].at` (UTC) + `tz` ile bir sonraki gelecek aşamayı seçer, günleri o saat diliminin takvim günleri olarak sayar; `tz` yoksa ya da tanınmıyorsa UTC sayar ve `deadlineTz: null` döner (Brüksel varsayılmaz). Eşik `PREP_WARNING_THRESHOLD_DAYS = 60` (şartnamede sayı yok; ajan önerisi, patron kararı bekliyor). Tüm son tarihler geçmişse uyarı yok.
- **API:** `GET /api/topics/[identifier]/documents`, `POST …/documents` (platform yöneticisi), `GET|POST …/summary?locale=tr|en`, `GET …/detail` → `CallDetailData` (`src/core/contracts/call-detail.ts`).
- **Migration:** `prisma/migrations/add-call-document-and-ai-summary.sql` (`IF NOT EXISTS` + korumalı `CHECK`/FK/GRANT; iki kez koşmak güvenli). Geri alma: `add-call-document-and-ai-summary.down.sql` (iki tabloyu düşürür; veri kaybı = belge listesi ve üretilmiş özetler).

## 38. Koltuk daveti takip takvimi: `OutreachStep` (NG-53 · BE-12 · şartname §6)

- **`OutreachStep` (kiracıya özel, RLS `tenant_isolation`):** bir konsorsiyum koltuğu davetinin takip takvimi. Alanlar: `tenantId`, `seatId` → `ConsortiumSeat` (bileşik FK `(seatId, tenantId)` → `(id, tenantId)`, `ON DELETE CASCADE`), `organizationId` (davet edilen kurum; koltuktaki değerin kopyası, kişi verisi değil), `seriesId` (bir davetin dört satırını bağlar), `day` (`1|5|10|14`), `dueAt` (UTC; davet anı + `day-1` gün), `status` (`PENDING|DRAFTED|SENT|CANCELLED|DONE|SENDING|SEND_UNCONFIRMED`), `outcome?` (`ACCEPTED|DECLINED|SUPERSEDED|MISSED|NO_RESPONSE`), `doneAt?`, `sendClaimToken?`, `sendClaimedAt?`, `sendAcceptedAt?` (NG-577, aşağıda), `createdAt`. Tekil: `(seriesId, day)`; indeksler: `(tenantId, status, dueAt)` (iş), `(tenantId, seatId, status)` (yanıtta durdurma).
- **Takvim (`src/modules/m8/server/outreach-schedule.ts`):** gün 1 davet (taslak şablonu `invite`), gün 5 ve gün 10 iki hatırlatma (`followup`; en çok `MAX_OUTREACH_REMINDERS = 2`), gün 14 kapanış (posta yok; yanıtsız seri `DONE` + `NO_RESPONSE` olarak kaydedilir).
- **Açılış:** `inviteSeatCandidate` (m8 `inviteCandidateToSeat` ve konsorsiyum `assignSeat` ortak yolu) koltuğu `INVITED` yaptığı işlemde seriyi açar. Aynı kuruma yinelenen davet çalışan seriyi korur (ikinci seri açılmaz); başka kuruma davet önceki serinin bekleyen satırlarını `CANCELLED` + `SUPERSEDED` yapar ve yenisini açar.
- **Durdurma:** kabul (`confirmSeatAssignment` → `CONFIRMED`) bekleyen satırları aynı işlemde `CANCELLED` + `ACCEPTED` yapar. Ret (`declineSeatInvitation` → `DECLINED`, NG-420, `declineInvitedSeat`) aynı işlemde bekleyen satırları `CANCELLED` + `DECLINED` yapar. Koşu (`m8-outreach-steps`) bir ağ güvencesi olarak kalır: koltuk herhangi bir yoldan `DECLINED` olursa (ya da başka kurum/boş) iş bir sonraki koşuda bekleyenleri `DECLINED` / `SUPERSEDED` ile iptal eder.
- **İş `m8-outreach-steps` (saatlik, `:25`, kendi kuyruğu, `maxAttempts 3`, kaçan tik alarmı yok):** kiracı başına `withTenant` kapsamında vadesi gelen satırları işler. Geç kalan koşu yalnız en son vadeli adımı işler, öncekiler `MISSED` (aynı anda iki hatırlatma çıkmaz). Her yazım `status = 'PENDING'` koşullu: yeniden koşu iki kez yazmaz. Bir kiracının hatası diğerlerini durdurmaz; tek `SystemAlert` (`m8-outreach-steps:failed`).
- **Otomatik gönderim KAPALI:** `OUTREACH_AUTO_SEND_ENABLED` (`src/lib/env.ts`, `outreachAutoSendEnabled()`), yalnız literal `true` açar; varsayılan boş = kapalı. Kapalıyken iş yalnız taslak (`DRAFTED`) üretir, posta gitmez. Açılsa bile koltukta alıcı adresi olmadığından iş göndericiyi bağlamaz; gönderim avukat onayı (şartname §6) ve alıcı adresi kaynağı kararından sonra bağlanır.
- **Gönderim işlemin dışında (NG-577, `src/modules/m8/server/outreach-send.ts`):** plan işlemi posta göndermez; gönderilecek adım `PENDING` kalır, kimliği sıraya girer. Commit'ten sonra her adım tek tek: (1) kısa işlem: koltuk, sonra serinin satırları (artan `id`) `FOR UPDATE`; koltuk hâlâ aynı kuruma `INVITED`, seri açık ve adım `PENDING` ise `SENDING` + rastgele `sendClaimToken` + `sendClaimedAt` (gerçek saat); (2) açık işlem ve kilit yokken gönderim, en çok 60 sn beklenir; (3) kısa işlem: sonuç yalnız aynı jetonla yazılır. Kiracı başına koşuda en çok 100 posta; M8 erişimi her adımdan önce yeniden sorulur.
  - Geçişler: sunucu kabul etti → `SENT` + `sendAcceptedAt` + `AuditEvent` `outreach.step.auto_sent` (`actorId` boş; adres ve metin yok). Kesin gitmedi (SMTP reddi, kimlik doğrulama, DNS, bağlantı reddi) → `DRAFTED`. Diğer her hata ve zaman aşımı → `SEND_UNCONFIRMED`. 15 dakikadan eski `SENDING` (çöken işçi) → sonraki koşuda `SEND_UNCONFIRMED`. Hiçbir adım `PENDING`'e dönmez; uygulama bir adımı en çok bir kez gönderir.
  - Belirsiz adımı kullanıcı kapatır (patron kararı, 16.12.2026): "Gönderdim" → `SENT` (`from: 'SEND_UNCONFIRMED'`, süresi dolmuş ve henüz süpürülmemiş satırda `from: 'SENDING'`) ya da "Taslağa al" → `DRAFTED` (`outreach.step.returned_to_draft`). `SENT` satırında `sendAcceptedAt` doluysa postayı uygulama göndermiştir, boşsa kullanıcı işaretlemiştir.
  - Migration: `prisma/migrations/add-outreach-step-send-claim.sql` (iki enum değeri, üç boş olabilir kolon; iki kez koşmak güvenli). Geri alma: `add-outreach-step-send-claim.down.sql` (`SENDING`/`SEND_UNCONFIRMED` satırı varken durur; enum'u yeniden kurar, üç kolonu düşürür).
- **Taslak görünürlüğü (NG-422 K2-3):** DRAFTED adımlar konsorsiyum koltuk ekranında görünür (`src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/`). Okuma `src/modules/m8/server/outreach-drafts.ts` → `loadDraftedOutreachSteps` (`withTenant` + `tenantId` WHERE + `status='DRAFTED'`); yalnız okur, durum yazmaz. Metin m1 şablonundan (`invite` gün 1, `followup` gün 5/10; mesajlar `PartnerOutreach.templates`) `fillTemplate` ile dolar; `buildMailto` ile `mailto:?subject=…&body=…` bağlantısı üretilir. Alıcı boş: koltukta kurumun e-posta adresi yok ve uygulama posta göndermez; kullanıcı e-postayı kendi istemcisinde açar ve gönderir. Vade UTC, ekranda Brüksel saatiyle ve (bağlamda) kullanıcının kendi saatiyle yazılır. Otomatik gönderim bayrağı kapalı kalır.
- **"Gönderdim" işareti ve denetim izi (NG-19 FE-3.3, NG-539):** kullanıcı taslağı kendi posta programından gönderdikten sonra işaretler; `markOutreachStepSent` (`src/modules/m8/server/outreach-sent.ts`) satırı `DRAFTED → SENT` yapar (`doneAt = now`; yazım okunan duruma koşullu; NG-577 ile `SEND_UNCONFIRMED` ve süresi dolmuş `SENDING` de işaretlenir). Satır gerçekten değiştiyse aynı işlemde bir `AuditEvent` yazılır: `type = 'outreach.step.marked_sent'`, `actorId` = işaretleyen kullanıcı, `target` = adım id, `createdAt` = `doneAt` ile aynı an, `data = { from, to: 'SENT', seatId, day }`, `from` = işaretten önceki durum: `DRAFTED`, `SEND_UNCONFIRMED` ya da süresi dolmuş `SENDING` (NG-577; `from` bu üçünden biri, kilit altında okunur) (alıcı adresi ve metin yazılmaz). Reddedilen ya da yarışta kaybedilen işaret denetim satırı yazmaz; denetim yazımı başarısızsa durum da geri alınır. Yeni alan/tablo yok (mevcut `AuditEvent`, RLS `tenant_isolation` (katı; NULL tenantId satırları hiçbir kiracıya görünmez, rls.sql)). Rol kapısı `canSendFirstMessage` (`send_first_message`), sayfa ve action aynı fonksiyonu çağırır. Kanıt: `src/modules/m8/server/outreach-sent.test.ts`, `tests/m8-outreach-sent-tenant.live.test.ts`.
- **RLS:** `prisma/rls.sql` dizisinde; migration aynı bloğu taşır. `fabrika_app`: `SELECT, INSERT, UPDATE, DELETE`.
- **Migration:** `prisma/migrations/add-outreach-step.sql` (korumalı `CREATE TYPE`, `IF NOT EXISTS` tablo/indeks, `pg_constraint` korumalı FK, DROP-then-CREATE politika; iki kez koşmak güvenli). Geri alma: `add-outreach-step.down.sql` (`scripts/apply-migrations.sh --down`; kayıplı: takip takvimleri silinir, koltukların durumu kalır).

## 39. Koltuk NDA kaydı ve ortak çekilmesi: `ConsortiumSeat.ndaSignedAt`, `ndaSignedById`, `withdrawnAt`, `withdrawalReason`, `withdrawnById`, `withdrawnOrganizationId`, `withdrawnPartnerOrgId`, `SeatStatus.WITHDRAWN` (NG-390 · K-589949 = A · K-589950 = A · K-589952 = A)

- **Yeni alanlar (`ConsortiumSeat`, kiracıya özel, mevcut RLS `tenant_isolation`):** `ndaSignedAt?`, `ndaSignedById?` (→ `User`), `withdrawnAt?`, `withdrawalReason?` (en çok 500 karakter), `withdrawnById?` (→ `User`), `withdrawnOrganizationId?`, `withdrawnPartnerOrgId?`. Hepsi nullable; mevcut satırlar değişmez.
- **`SeatStatus.WITHDRAWN`:** enum değeri eklendi, ancak henüz hiçbir yol yazmaz (rezerv). Çekilme koltuğu `OPEN` yapar.
- **NDA kaydı (`recordSeatNda`, `src/modules/m8/server/seat-member-records.ts`):** yalnız koltuk üyesi varken yazılır; `expectedOrganizationId` verilirse üye değişmişse `changed` döner. Yazım `updateMany` ile `id, opportunityId, tenantId, organizationId` koşuluyla yapılır. Yetki: `manage_approvals` (`canConfirmSeat`).
- **Üye değişince NDA temizlenir:** `inviteSeatCandidate` yeni kuruma geçişte `ndaSignedAt`/`ndaSignedById` alanlarını `null` yapar; aynı kurum yeniden davet edilirse NDA korunur.
- **Çekilme (`withdrawSeatMember`):** koltuğu `OPEN` yapar; `organizationId`, `partnerOrgId`, `memberStage`, `loi*` ve `nda*` temizlenir; `withdrawn*` alanları ve gerekçe (zorunlu, en çok 500 karakter) yazılır; koltuğun bütçe payı anlaşması (`PartnerBudgetShare.agreedAt`/`agreedById`) temizlenir. Çekilmeden sonra G1 kapısı yeniden koşar.
- **G1 kuralı (`requireNdaForCriticalSeats`, varsayılan kapalı):** açıksa kritik rolde üyesi olup NDA'sı olmayan koltuklar G1'i `G1_NO_NDA` ile durdurur. Kural `Tenant.settings.gateRules.G1` içinde kiracı başına okunur (`src/lib/gates/g1-rules.ts`). **Mevcut kiracılar için backfill yoktur:** kural yalnız yeni kiracılarda (`withNewTenantGateRules`) açık gelir, mevcut kiracıların ayarı değişmez.
- **Migration:** `prisma/migrations/add-consortium-seat-nda-withdrawal.sql` (`IF NOT EXISTS` kolon, korumalı enum değeri ve FK; iki kez koşmak güvenli). Geri alma: `add-consortium-seat-nda-withdrawal.down.sql` (kolonları düşürür; kayıp: NDA kayıtları ile çekilme gerekçe/tarih kayıtları silinir, koltuk durumu korunur).

## 40. Uzman rolü ve atamaları: `Role.EXPERT`, `ExpertAssignment`, `TenantProfile.expertEligibilityApprovalEnabled` (NG-61 · K-patron 04.12.2026)

- **`Role.EXPERT`:** `Membership.role` ve `Invitation.role` değeri. Migration `add-role-expert.sql` (`ADD VALUE IF NOT EXISTS`); geri alma `add-role-expert.down.sql` yalnız EXPERT satırı yoksa çalışır. Yetki tablosu (`src/lib/rbac.ts`): `view_assigned`, `approve_call_eligibility`, `contribute_assigned`, `search_calls`. `view_proposal` yok.
- **Koltuk değil (karar 1):** `EXPERT` üyelik ve davetleri plan koltuğu sayılmaz. Tüm sayımlar tek filtreden geçer: `seatMembershipWhere` / `seatInvitationRole` (`src/lib/billing/seat-limit.ts`).
- **`ExpertAssignment` (kiracıya özel, RLS `tenant_isolation`, `prisma/rls.sql` sıkı listede):** `id`, `tenantId`, `userId` (FK `User`), `callId?` (FK `Call`, `ON DELETE RESTRICT`), `opportunityId?` (FK `(opportunityId, tenantId)` → `Opportunity(id, tenantId)`), `assignedById?`, `assignedAt`, `revokedAt?`, `revokedById?`, `eligibilityDecision?` (`APPROVED|REJECTED`), `eligibilityDecidedAt?`, `eligibilityNote?`.
  - CHECK `ExpertAssignment_one_target_check`: tam bir hedef (`callId` XOR `opportunityId`).
  - `Call` FK'si `RESTRICT`: `Call` bütün kiracılarca paylaşılır ve FK aksiyonu RLS'den geçmez. Bu yüzden herhangi bir kiracıda atama ya da uygunluk kararı satırı olan bir çağrı silinemez; önce satırlar dışa aktarılır ve bilerek silinir. Kiracı ve fırsat silinince satırlar yine düşer (`CASCADE`). İlk taslağı (`CASCADE`) uygulamış bir DB'yi migration kısıtı yeniden kurarak `RESTRICT`'e çevirir; satırlara dokunmaz.
  - Panel kapısı (tasarım §2.3): `EXPERT`, panelde `Reviewer` koltuğu olsa da fırsatın canlı `ExpertAssignment(opportunityId)` satırı yoksa panel sayfasını açamaz (404) ve `saveEvaluation` ile puan kaydedemez (`passesExpertOpportunityGate`). Diğer rollerin davranışı değişmez.
  - CHECK `ExpertAssignment_eligibility_check`: karar yalnız çağrı atamasında olabilir.
  - Kısmi tekil indeksler `ExpertAssignment_live_call_key` ve `ExpertAssignment_live_opportunity_key`: aynı kişi aynı hedefe yalnız bir canlı (`revokedAt IS NULL`) satır.
  - Çağrı ataması fırsat açmaz (karar 2): fırsatlar ayrı satırla atanır.
- **Satır yetkisi (karar 4):** Uygulama katmanında `isAssigned` (`src/lib/expert-assignment/server/access.ts`) canlı satır VE kullanıcının şu anki üyelik rolü `EXPERT` ister. Rol değişen (EXPERT → MEMBER) kişinin eski satırı hiçbir şey açmaz.
- **Veritabanı daraltması `expert_self` (NG-432, S2):** `withTenantOn(..., { userId })` `app.tenant_id` ile aynı ifadede `app.user_id`'yi de kurar (verilmezse `''`). `ExpertAssignment`, `Opportunity` ve `Proposal` üzerinde `RESTRICTIVE FOR ALL` `expert_self` politikası: oturumdaki kullanıcı bu kiracıda `Membership.role = 'EXPERT'` ise yalnız kendi atama satırları ile canlı fırsat koltuğu olan fırsatlar ve onların teklifi görünür ve yazılabilir. `app.user_id` boşsa (iş kuyruğu, sistem kapsamı) ya da kullanıcı EXPERT değilse politika hiçbir satırı düşürmez. Restrictive olduğu için `tenant_isolation`'ı gevşetmez. Uzman yolları (`/uzman`, değerlendirme paneli, `saveEvaluation`) `userId` geçirir (`tests/expert-self-rls.test.ts`). Uzman testi satırdan bağımsız alt sorgudur (InitPlan, ifade başına bir kez). Migration `add-expert-self-rls.sql` (`prisma/rls.sql` bloğunun birebir kopyası), geri alma `add-expert-self-rls.down.sql` (yalnız üç politikayı düşürür; satıra dokunmaz).
- **`TenantProfile.expertEligibilityApprovalEnabled` (karar 3):** `Boolean @default(false)`. Kapalıyken çağrı uygunluk onayı reddedilir (`EligibilityNotEnabledError`). Karar `decideCallEligibility` ile yazılır ve `AuditEvent` (`expert.call.eligibility.decided`) düşer.
- Migration'lar: `add-expert-assignment.sql` (idempotent: `CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, korumalı FK'ler) ve `add-expert-assignment.down.sql` (satır varsa durur).

## 41. Fırsat kartı notları: `OpportunityNote` (NG-455 · TASK-MXC1TFRAPIZ3S)
Panodaki (`/[workspace]/pipeline`, `/[workspace]/firsatlar`) fırsat kartına yazılan notlar. Önceden not yalnız süreç belleğindeki tampona (`pipelineStore.ts`) gidiyordu; tampon veritabanından yüklenen kartı hiç tutmadığı hâlde eylem `success: true` dönüyordu, pano da notları okumuyordu: her not sonraki sayfa yüklemesinde kayboluyordu. Formdaki "İlk Not / Stratejiniz" de panonun okumadığı `Opportunity.notes` sütununa yazılıyordu.
- **Alanlar:** `id`, `tenantId`, `opportunityId`, `authorUserId?`, `text`, `createdAt`. Yalnız eklenir (düzenleme/silme yok).
- **Tek okur/yazar:** `src/lib/k5-pipeline/opportunity-notes.ts` (`findBoardOpportunities`, `createOpportunityNote`, `createFirstOpportunityNote`); hepsi çağıranın `withTenant` işleminde çalışır, her `where`'de `tenantId` var. `addOpportunityNote` yalnız işlenmiş satır için `success` döner; fırsat bu kiracının canlı fırsatı değilse `OPPORTUNITY_NOT_FOUND`, yazım hata verirse `NOTE_SAVE_FAILED` döner ve pano hata bildirimi gösterir. `createOpportunity` ilk notu fırsatla aynı işlemde yazar.
- **Yazar:** oturum kullanıcısı (`scope.userId`, NG-450), tarayıcıdan gelen değer değil. Boş olabilir: geri doldurulan not (yazarı hiç kaydedilmedi) ya da hesabı silinen yazar (`ON DELETE SET NULL`); pano çevrilmiş "Yazarı bilinmiyor" gösterir.
- **Kiracı sınırı:** strict `tenant_isolation` (migration + `prisma/rls.sql`). Fırsat bağı bileşik `(opportunityId, tenantId)` → `Opportunity(id, tenantId)`, `ON DELETE CASCADE`: FK denetimi RLS'den geçmez, tek kolonlu FK ile B kiracısı A'nın fırsatına not asabilirdi (`tests/opportunity-note.live.test.ts`).
- **Geri doldurma:** `Opportunity.notes` boş değilse ve fırsatın notu yoksa o metin ilk not olur (id `oppnote-initial-<opportunityId>`, `createdAt` = fırsatın `createdAt`'i, yazarsız). Kiracı kiracı `app.tenant_id` kurularak koşar; `ON CONFLICT DO NOTHING` + `NOT EXISTS` sayesinde tekrar koşuda hiçbir şey eklemez. `Opportunity.notes` sütunu silinmez, oluşturma anındaki metni tutar.
- **Bellek tamponu:** not yazmaz. Veritabanı kesintisinde not eylemi hata döner; tampon yalnız kesintide reddedilen fırsat satırını tutmaya devam eder.
- Migration `prisma/migrations/add-opportunity-note.sql` (yalnız ekler, idempotent), geri alma `add-opportunity-note.down.sql` (kayıplı: geri doldurulmayan notlar gider; dışa aktarma komutu dosyada).

## 42. Fırsat görevleri: `OpportunityTask` (NG-464 · TASK-MXCEPNTKD98LZ)
Fırsat detay sayfasındaki (`/[workspace]/pipeline/[id]`, "Görevler" sekmesi) görevler. Önceden sekme üç sabit şablon satırı (T-6/T-5/T-4) gösteriyordu; kimseye görev atanamıyordu.
- **Alanlar:** `id`, `tenantId`, `opportunityId`, `title`, `assigneeUserId?`, `dueAt?` (UTC), `dueTz?` (son tarihi giren kişinin IANA saat dilimi), `status` (`OpportunityTaskStatus`: `TODO | IN_PROGRESS | DONE`, varsayılan `TODO`), `doneAt?` (DONE olunca damgalanır, yeniden açılınca boşalır), `createdByUserId?`, `createdAt`, `updatedAt`.
- **Tek okur/yazar:** `src/lib/k5-pipeline/opportunity-tasks.ts` (`listOpportunityTasks`, `listTaskAssignees`, `createOpportunityTask`, `updateOpportunityTask`); hepsi çağıranın `withTenant` işleminde çalışır, her `where`'de `tenantId` var. Sunucu eylemleri `pipeline/[id]/task-actions.ts` (`createOpportunityTaskAction`, `updateOpportunityTaskAction`), izin `edit_proposal`; Zod `.strict()` ile doğrular.
- **Atanan kişi (IDOR):** id tarayıcıdan gelir. `User` kiracıya bağlı olmadığından FK kiracı hakkında bir şey kanıtlamaz; yazmadan önce bu kiracıda `Membership` satırı olan, hesabı silinmemiş ve üyeliği kartın çalışma alanını kapsayan (`workspaceIds` boş = hepsi) kişi mi diye bakılır. Değilse `ASSIGNEE_NOT_MEMBER`, satır yazılmaz. Oluşturan oturum kullanıcısıdır (`scope.userId`).
- **Kiracı sınırı:** strict `tenant_isolation` (migration + `prisma/rls.sql`). Fırsat bağı bileşik `(opportunityId, tenantId)` → `Opportunity(id, tenantId)`, `ON DELETE CASCADE`; atanan ve oluşturan `User`'a `ON DELETE SET NULL` (`tests/opportunity-task.live.test.ts`).
- **Saat:** tarayıcı `datetime-local` değerini kendi saat diliminde UTC anına çevirir; sayfa son tarihi `dueTz`'de ve izleyenin saat diliminde (farklıysa) gösterir (`ZonedDateTime`).
- Migration `prisma/migrations/add-opportunity-task.sql` (yalnız ekler, idempotent), geri alma `add-opportunity-task.down.sql` (kayıplı: tüm görevler gider; dışa aktarma komutu dosyada).

## 43. Benzer fonlanmış projeler: `CordisProject.searchVector` (NG-50 · BE-16)

- **Yeni tablo yok.** `GET /api/cordis/similar-projects?topic=<Topic.identifier>&limit=5..25` mevcut CORDIS grafiğinden okur (`src/lib/k2-cordis/similar-projects.ts`). Kapı ve plan özelliği `/api/cordis/projects` ile aynı (`similar_projects`, M1 arkası; `src/lib/billing/nexagrant/bindings.ts`).
- **`CordisProject.searchVector`:** `tsvector` = `to_tsvector('english', title || ' ' || objective)`. Şemada `Unsupported("tsvector")?` + `@@index(type: Gin)` (`CordisProject_searchVector_idx`). Hiçbir içe aktarıcı yazmaz; `CordisProject_searchVector_trg` tetikleyicisi (`BEFORE INSERT OR UPDATE OF title, objective`) doldurur. `GENERATED ALWAYS … STORED` değil: Prisma 7 `db push` üretim ifadesini varsayılan sanıp düşürmeye çalışıyor, Postgres reddediyor ve `pnpm db:setup` ikinci kez koşamıyordu. Migration `add-cordis-project-search-vector.sql` (idempotent: `ADD COLUMN`/`CREATE INDEX IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, tetikleyici düşür-kur, geri doldurma yalnız `NULL` satırlar; ikinci koşu `UPDATE 0`). Geri alma `add-cordis-project-search-vector.down.sql` (kayıpsız: değer başlık ve özetten türetilir). Kiracısız referans veri, RLS değişmez.
- **Benzerlik sinyalleri ve puan:** aynı konu kodu (4), aynı konu başka yıl (`HORIZON-CL5-____-D4-01%`, 2), aynı küme (`HORIZON-CL5-%`, 1, yalnız artırır, tek başına aday yapmaz), konu metniyle anahtar kelime örtüşmesi (`ts_rank_cd`, normalize 32, 0–1). Aday = 1, 2 ya da 4. Sıra: puan ↓, `ecMaxContribution` ↓, `id` ↑. Her satır `similarity.matchedBy` ile neden listelendiğini söyler.
- **"Fonlanmış":** `framework IN ('HORIZON','H2020')`, `status` `TERMINATED` değil, `ecMaxContribution > 0`. keep.eu'nun aynı tabloya yazdığı `INTERREG` satırları dışarıda (kart: kaynak yalnız CORDIS).
- **Para:** CORDIS tam EUR saklar; yanıt her tutarı tam sayı sent olarak verir (`totalCostCents`, `ecMaxContributionCents`, üye `ecContributionCents`; `× 100` kesin, güvenli tamsayı dışı → `null`). Her satır `evidence: { source: 'CORDIS', projectId, importedAt }` taşır.
- **Boş veri:** `status` = `ok` (≥ 5) · `insufficient` (1–4) · `no_match` (bu konu için yok) · `no_data` (hiç fonlanmış CORDIS hibesi yok, ör. DV-06 öncesi canlı). Hepsi `200`; ekran uyarı gösterir. Bilinmeyen konu `404 topic_not_found`, bozuk girdi `400 invalid_query`.

## 44. İletişim kaydı: `ContactLog` (NG-56 · BE-15 · şartname §17.3)

- **`ContactLog` (kiracıya özel, RLS `tenant_isolation`, `FORCE` açık):** bir fırsatta yapılan temasın kaydı. Alanlar: `tenantId`, `opportunityId` → `Opportunity` (bileşik FK `(opportunityId, tenantId)`, `ON DELETE CASCADE`), `channel` (`ContactChannel`: `EMAIL|PHONE|MEETING|OTHER`), `leadContactId?` (temasa geçilen kişi, `LeadContact`; bileşik FK `(leadContactId, tenantId)`, `ON DELETE CASCADE`, NULL ise denetlenmez. NG-563'ten beri `schema.prisma`'da da `ContactLog.leadContact` ilişkisi olarak modelli; önceden yalnız `add-contact-log.sql`'deydi ve `prisma db push` her yeniden koşuda bu FK'yi düşürüyordu), `summary` (kısa not, en çok 1000 karakter), `contactedAt` (UTC), `createdById?` (`User`, `ON DELETE SET NULL`), `createdAt`. İndeksler: `(tenantId, opportunityId, contactedAt)`, `(tenantId, leadContactId)`, `(createdById)`.
- **Tek yazıcı:** `src/lib/contact-log/records.ts` → `recordContactLog` (`withTenant`; kiracı kimliği yoksa önce hata). Satır yalnız eklenir, güncelleme ve silme yolu yok.
- **Kişi dışa aktarması:** `src/actions/user/export-data.ts` `ContactLog` tablosunu `createdById` = kişi ile verir (ADR-0010 satır 87, NG-56 F1); `leadContactId` dışa aktarılmaz. Toplu dışa aktarım yok (`/api/contact-log/export` 403). Test: `tests/contact-log.live.test.ts`.
- **Kişi verisi "başvur"dan sonra (§17.3):** `leadContactId` dolu satır, fırsatta `DecisionLog` `APPLY` kaydı yoksa ve fırsat `WITHDRAWN` ise yazılmaz (`NOT_APPLIED`). Karar, kişi kaydı okunmadan önce verilir. Kişisiz (kurum düzeyi) satır karar gerektirmez. Saf kural: `canProcessPersonData`.
- **İletişim bilgisi özette yok:** e-posta veya telefon içeren özet `CONTACT_DETAILS_IN_SUMMARY` ile reddedilir; kural `maskContact` (partner-search) ile aynıdır.
- **Kişi adı özette yok (avukat görüşü 08.12):** özet kişi adı değil, yalnız kurum ve rol yazar. Ad tespiti kodda güvenilir yapılamaz (ad kontrolü geçerli notları da reddeder), bu yüzden kural kullanıcıya i18n anahtarıyla (`ContactLog.summaryRule`, TR+EN) gösterilir; her red nedeninin mesajı `contactLogRefusalKey` ile bulunur.
- **Silme (avukat görüşü 08.12):** kişi silinince temas satırı silinmez; kurum kaydı olarak kalır, `createdById` `ON DELETE SET NULL` ile boşalır. Silinen kişinin DSAR talebine bu satırlar girmez (ADR-0010 satır 87).
- **Toplu dışa aktarım yok:** `GET /api/contact-log/export` her istekte `403 {error: "bulk_contact_export_refused"}` döner; yanıtta satır yoktur. Kişi bazlı dışa aktarım (`src/actions/user/export-data.ts`) bu bölümün kapsamı dışında ve değişmedi.
- **Silme:** kiracı silinince satırlar gider; fırsat silinince gider; kişi (`LeadContact`) silinince o kişiye ait satırlar gider (`deletedAt` dolu kişi — yönetici gizlediyse NG-516, aşağıdaki maddeler — 180 gün sonra kalıcı silinir; bileşik FK `(leadContactId, tenantId)` → `LeadContact (id, tenantId)`, `ON DELETE CASCADE`). Kişi satırını silmek yerine boşaltmak (`SET NULL`) bu FK ile mümkün değildir: boşalan `tenantId` kiracı sınırını bozar. Kullanıcı silinince `createdById` boşalır, temas kaydı kalır.
- **Tek kişilik dışa aktarma (NG-496, avukat Q3):** `GET /api/lead-contacts/{id}/contact-log/export` — bir `LeadContact`'a bağlı temas satırlarını (`opportunityId`, `channel`, `summary`, `contactedAt`) verir. Yetki: `can(role, 'client_pipeline_admin')` (TENANT_OWNER, TENANT_ADMIN); diğer roller 403. Kimlik `^[A-Za-z0-9_-]{1,64}$` ile doğrulanır, kiracı dışı kişi 404 döner. Sorgu dizgisi okunmaz: tek yanıt tek kişidir. Modül/plan kapısı (`assertModuleAccess('M18')`, `PlanEntitlement`) bilinçli olarak yok: KVKK/GDPR erişim başvurusu kiracı M18'i kapatsa ya da planı düşürse de cevaplanabilmeli; tek kapı roldür. Her başarılı ve reddedilen çağrı değil, her **başarılı** çağrı `AuditEvent` `lead_contact.contact_log_exported` (`target` = kişi id, `data.count`) yazar. Kanıt: `src/lib/lead-contact/single-export.ts`, `tests/lead-contact/single-export.test.ts`, `tests/lead-contact/export-purge.live.test.ts`. Hesabı olmayan kişiye self-servis yol yoktur. Toplu dışa aktarma yasağı (`/api/contact-log/export` 403) korunur.
- **Kalıcı silme (NG-496, avukat Q4):** `deletedAt` alanı dolu olan `LeadContact`, bu tarihten **180 gün** sonra job `lead-contact-purge` (cron `5 4 * * *`) kalıcı siler; `ContactLog` satırları FK cascade ile gider. Süre `env.LEAD_CONTACT_PURGE_DAYS` (varsayılan 180, 1..3650 tam gün; aralık dışı değer uygulama açılırken `env` doğrulamasında hata verir, sessizce düşmez); kodda sabit yok. Silinmeden önce `Deal.primaryContactId` null'lanır (FK `NO ACTION`); fırsat kalır. Kiracı başına tek `AuditEvent` `lead_contact.purged` (yalnız sayılar ve kesim tarihi, ad yok). Yalnız `deletedAt < cutoff` satırları eşleşir; görünür kişi eşleşmez. İş idempotent: ikinci koşu bulamaz. Kiracılar birbirinden bağımsızdır: her kiracı kendi işleminde ve kendi `try/catch`'inde koşar; bir kiracıdaki hata yalnız o kiracıyı geri alır, o kiracı için `meta.tenantId` taşıyan bir `error` `SystemAlert` (`recordAlert`, kaynak `lead-contact-purge`) yazar ve döngü sonraki kiracılarla sürer. Döngü bitince en az bir kiracı düştüyse tek bir `LeadContactPurgeError` (düşen kiracı kimlikleri, sağlam kiracıların silme sayıları) fırlatılır, kuyruk işi yeniden dener; iş bu durumda ikinci bir alarm yazmaz. Kiracı döngüsünden önceki hata (geçersiz süre, kiracı listesi okunamıyor) koşu başına tek alarm yazar. Test: `tests/lead-contact/retention-tenant-isolation.test.ts` (A kiracısı hata verir, B kiracısının kişisi yine silinir). Kanıt: `src/lib/lead-contact/retention.ts`, `src/lib/jobs/tasks/lead-contact-purge.ts`, `tests/lead-contact/retention.test.ts`, `tests/lead-contact/export-purge.live.test.ts` (181 gün silinir, 179 gün kalır).
- **E-posta engel kaydı korunur (NG-54):** "bana yazmayın" kayıtları `AuditEvent` `email.unsubscribed` / `email.declined` satırlarıdır (`src/lib/email/opt-out-store.ts`), `LeadContact`'a bağlı değildir. Kalıcı silme bu satırlara dokunmaz; canlı testte kanıtlanır.
- **Kişi gizleme (NG-516, K-591271 = A):** yönetici (`client_pipeline_admin`: TENANT_OWNER, TENANT_ADMIN) bir `LeadContact`'ı gizleyebilir: `deletedAt = now`, `deletionReason = 'admin_hidden'`. Yazan tek yol `hideLeadContact` (`src/modules/m18/server/lead-contact-hide.ts`) ve onu saran server action `hideLeadContactAction` (`musteri-hatti/actions.ts`); aynı işlemde `AuditEvent` `lead_contact.hidden` (`target` = kişi id, `data` yalnız `{ reason }`; ad, e-posta, telefon yazılmaz). İdempotent: ikinci çağrı `already_hidden` döner, ikinci denetim satırı yazmaz. **Geri alma yok:** gizlemeyi geri alan eylem, rota ya da düğme yoktur; gizli kişi 180 gün sonra `lead-contact-purge` ile kalıcı silinir. Gizli kişi `getLead` çıktısında yer almaz ve yeni `ContactLog` satırı alamaz (`recordContactLog` `PERSON_NOT_FOUND`). Tek kişilik dışa aktarma (DSAR) gizli kişiyi hâlâ verir; kişi satırı o ana kadar durur. `Deal.primaryContactId` gizlemede değişmez; purge silmeden önce null'lar. Kanıt: `src/modules/m18/server/lead-contact-hide.test.ts`, `tests/lead-contact/hide-lead-contact.live.test.ts`.
- **Birleştirme kişi gizlemez (NG-496 düzeltmesi):** `merge-leads.ts` kişiyi gizlemez: kaybeden kurumun kişilerini kazanan kuruma taşır (`organizationId`), `deletedAt`'i yalnız kaybeden `LeadOrganization` için yazar; kişinin `ContactLog` satırları kişiyle birlikte kalır. Birleştirme sonrası kişi "gizlenmiş" sayılmaz ve 180 gün sayacı başlamaz.
- **Bağlı iş:** fırsat-kişi temas akışına (outreach) bağlanma ve kişi verisinin saklama süresi avukat kapısı NG-19 / NG-53 bekler; bu bölüm yalnız elle kayıt ve kuralları kapsar.
- Migration `prisma/migrations/add-contact-log.sql` (yalnız ekler, idempotent; iki kez koşuldu), geri alma `add-contact-log.down.sql` (kayıplı: tüm temas kayıtları gider; dışa aktarma komutu dosyada). `prisma/rls.sql` listesine eklendi.

## 45. İlk mesaj kuralları: `FirstContact`, `ContactBlock`, `PlatformSetting.first_contact_cooldown_days` (NG-54 · BE-13 · avukat 2026-12-08 S5/S6/S7)

- **Kaynak:** `docs/agent-results/AVUKAT-2026-12-08-leed-gnd.md` (S5 kiracılar arası 14 gün, S6 süresiz "bana yazmayın", S7 ilk mesajın 5 zorunlu öğesi). Kural kodu saf: `src/lib/email/first-contact.ts`; DB tarafı `src/lib/email/first-contact-store.ts`; ilk mesajı hazırlayan tek yol `src/lib/email/first-message.ts` (`prepareFirstMessage`).
- **Kişi anahtarı:** `subjectHash` = HMAC-SHA256(normalize edilmiş adres) — anahtar `CONTACT_SUBJECT_HASH_KEY` (`src/lib/env.ts`, ≥32 karakter, `AUTH_SECRET`'a düşmez), etiket `fonbridge:contact-subject:v1`. Adres hiçbir tabloda tutulmaz. **Anahtar döndürülmez:** değişirse eski engeller ve 14 günlük kayıtlar eşleşmez. Anahtar ya da ayar yoksa karar `not-configured` (kapalı başarısız, ilk mesaj gitmez).
- **`FirstContact` (kiracıya özel, RLS `tenant_isolation` + türetilmiş `system_scope`):** bir kiracının bir kişiye attığı her ilk mesaj için bir satır: `id`, `tenantId` → `Tenant` (`ON DELETE CASCADE`), `subjectHash`, `sentAt` (UTC), `createdAt`. İndeksler `(subjectHash, sentAt)` (kural sorgusu), `(tenantId, sentAt)`. `fabrika_app`: yalnız `SELECT, INSERT` (silinen satır başka kiracının süresini açardı; `rls.sql` ve `rls-app-role.sql` de geri alır).
- **`ContactBlock` (kiracısız, `SYSTEM_WIDE` + `SYSTEM_SCOPE_POLICY`):** platform geneli engel listesi: `subjectHash` (PK), `source` (`opt-out-link|manual`), `createdAt`. Süresiz; `LeadContact`'a FK yok, bu yüzden 6 aylık `LeadContact` temizliği engeli silmez (S6). `fabrika_app`: `SELECT, INSERT, DELETE` (engel düzenlenmez, kişinin isteğiyle silinir); kapsam dışında 0 satır görür.
- **Ayar:** `PlatformSetting` `first_contact_cooldown_days` = `14` (migration yalnız yoksa ekler; operatör değişikliği yeniden koşuda korunur). Geçerli değer tam sayı 1..365; başka her şey `not-configured`.
- **Karar (`claimFirstContact` / `checkFirstContact`):** tek `withSystemScope('subject-scoped')` işleminde `pg_advisory_xact_lock(hashtextextended(subjectHash, 54))` → `ContactBlock` varsa `blocked` → son `cooldown` gün içinde BAŞKA kiracının `FirstContact` satırı varsa `wait` → aynı kiracının pencere içinde zaten satırı varsa `ok` (yeni satır YAZILMAZ) → yoksa (claim) kendi satırını ekler, `ok`. **Pencere ilk mesaja sabittir** (avukat S5, NG-54 fix1): aynı kiracının gün 5/10/14 takipleri `ok` alır ama pencereyi uzatmaz; B, A'nın İLK mesajından 14 gün sonra `ok` alır, son takipten değil. Gün 5/10/14 takipleri `claim`/`check` çağırmaz (JSDoc: `claimFirstContact`). Yanıtta öteki kiracının kimliği ya da tarihi yoktur (S5). NG-42'nin eski `AuditEvent` kayıtları da `blocked` sayılır; aynı kilitli işlemde `optedOutIn(tx, …)` ile okunur (NG-97 incelemesi B5, NG-511), kontrol ve defter satırı tek karardır. Gönderim sonradan başarısız olsa da satır kalır (S5'in temkinli yanı).
- **Engelin yazılması:** NG-42 opt-out bağlantısı (`withOptOut`, `subjectHashKey` verilirse) "bana yazmayın" token'ına isteğe bağlı `b` = `subjectHash` ekler; `recordOptOut` bu alanı taşıyan unsubscribe'ı aynı işlemde `ContactBlock`'a da yazar (`src/lib/email/contact-block.ts`, `ON CONFLICT DO NOTHING`). `b` taşımayan eski token'lar geçerli kalır. Engeli kaldırma: `unblockContactBySubject(subjectHash)`; kişiye imzalı bağlantıyla gönderilecek rota sonraki iş.
- **Migration:** `prisma/migrations/add-first-contact-rules.sql` (`IF NOT EXISTS` tablo/indeks, korumalı FK, DROP-then-CREATE politika, korumalı GRANT/REVOKE, `ON CONFLICT DO NOTHING`; iki kez koşmak güvenli). Geri alma: `add-first-contact-rules.down.sql` (**kayıplı**: engel listesi ve ilk mesaj defteri silinir; önce `ContactBlock`'u dışa aktar).

## 46. Kimlik tablolarına yazma: `User`, `Account` yalnız mühürlü sistem kapsamında (NG-126 · R-d)

`User` ve `Account` kiracısızdır (`tenantId` yok, politika yok, RLS kapalı; §1'deki politikasız platform tabloları). NG-126'ya kadar uygulama rolünün herhangi bir oturumu `INSERT INTO "Account"` ile bir Google `sub`'unu başka bir kullanıcıya bağlayabilir ya da `UPDATE "User" SET email` ile hesabı oturum açarak devralabilirdi.

- **Kural:** `prisma/rls.sql` iki tabloya `identity_write_guard` adlı, `BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE … FOR EACH STATEMENT` tetikleyicisi kurar. Geçen iki durum var: (1) çağıran tablo sahibinin yetkisini taşıyor (`system_scope_open()` ile aynı kural; seed, `apply-migrations.sh`, SECURITY DEFINER fonksiyonlar, yereldeki `fabrika`), (2) işlem **mühürlü** bir sistem kapsamında (`enter_system_scope()`, `system_scope_sealed()` ile doğrulanır; çıplak `SET app.system_scope = 'on'` geçmez) ve amaç `subject-scoped`, `cross-tenant-job` ya da `platform-admin`. Okuma ve kayıt formu amaçları (`tenant-discovery`, `platform-aggregate`, `public-intake`, `expert-directory`, `cookie-consent`) yazamaz. Ret: `insufficient_privilege`.
- **Kodda:** her yazma `withSystemScope` ile yapılır (`src/lib/system-scope.ts`). Kullanıcı satırının üyelik/kiracı yazımıyla aynı işlemde kalması gereken üç kayıt (e-posta/demo kaydı `authorize`, davet kabulü `registerInvitedOAuthUser`, kodlu OAuth kaydı `registerOAuthUserWithInvite`) ve operatör betiği `scripts/create-superadmin.ts` ise `createIdentityUserIn(tx, …)` ile geçer. Betikteki yönetici bayrağı ayrı bir `platform-admin` kapsamında yazılır. Bu, açık kiracı işleminin içinde `public.identity_create_user(...)` fonksiyonunu çağırır. Fonksiyon `SECURITY DEFINER`, sahibi `fabrika_system`, yalnız tek bir `"User"` INSERT'i yapar. Çağıran, adresin kanıtını yazmak zorundadır (NG-587, `evidence`): `google-verified` satırın `emailVerified` alanını veritabanı saatiyle doldurur, `operator` ve `demo` NULL bırakır. Google kaydı (davetli, kodlu, düz) Google adresi doğrulanmış bildirmedikçe satır yazmaz: `decideOAuthSignIn` reddeder, adaptörün `createUser`'ı yazmadan önce yeniden bakar. NG-587'den önceki Google kayıtlarında `emailVerified` hep NULL'dır (Auth.js boş geçiyordu); NULL "doğrulanmamış" anlamına gelmez. Mührü yalnız çağrı süresince açar ve ardından üç ayarı geri yükler (ADR-0013 §7, NG-529; eski `withSystemScopeIn` yardımcısı kaldırıldı). Diğer yazma noktaları: Auth.js adaptörü (`createUser`, `linkAccount`, `updateUser`, `deleteUser`, `unlinkAccount`; `src/lib/auth.ts`), silme isteği ve iptali (`src/actions/user/request-deletion.ts`), imha taraması (`purgeDueUsers`), ilişki özeti günlük kilidi (`src/lib/relationships/stale-reminder.ts`). `pnpm rls:bypass-check` CHECK D `withSystemScope` / `withSystemScopeOn` çağrılarını sayar. Kaldırılan `withSystemScopeIn` de geri eklenirse sayılır. CHECK D ayrıca kimlik yazma yolunu sayar (NG-565; REVIEW-NG529-crw5-4 B-1; NG-565 B-1..B-4, kanıt: `docs/agent-results/NG-565-sec-gnd-3.md`): `createIdentityUserIn(` çağrıları (`identity-create:helper`); helper'ın `as` takma adıyla import edilmesi, her zaman bulgu (`identity-create:alias`); helper adının çağrı dışındaki her literal kullanımı, kod ya da string içinde: callback, re-export, `m['createIdentityUserIn']` (`identity-create:reference`; import satırları hariç; yorumlar sayılmaz); `identity_create_user(` SQL çağrısı, satır sonunda kırılsa da, yorumlar konumla silindikten sonra (`identity-create:sql`); ve `identity_create_` önekinin doğrudan çağrı olmayan her geçişi, çalışma anında kurulan ad dahil (`identity-create:sql-dynamic`). String ve şablon içindeki kaçışlar (`\uXXXX`, `\u{…}`, `\xXX`) kimlik taramasında yorumlar silindikten sonra çözülür (NG-565 N-5): `m['\u0063reateIdentityUserIn']` ve `identity_create\u005fuser(` yakalanır; çözüm konum eşlemesiyle yapılır, satır numaraları ve import aralıkları ham metne göre kalır. Aynı çözüm kod içindeki kaçışlı tanımlayıcıları da kapsar (JS `\u` kaçışına tanımlayıcıda izin verir). Hepsi `kind: "system-scope"` altında baseline'da sayılır; her girdinin gerekçesi dosyadan okunur. Helper'ın ev dosyası (`src/lib/system-scope.ts`) yalnız kendi bildirim satırında muaftır; oradaki diğer çağrılar sayılır. Yeni bir çağıran, takma ad veya dinamik ad eklenince `pnpm rls:bypass-check` kırmızı olur (mutasyon kanıtı M3–M6 ve P1–P6, ham çıktı: `docs/agent-results/NG-565-sec-gnd-3.md`). Tarama `scripts/*.ts` ve `prisma/*.ts` dosyalarını da kapsar, ama yalnız CHECK D için (NG-592; `prisma/seed-m6-evaluations.ts` ve `prisma/seed-tenant-workspace.ts` altı `withSystemScope` çağrısıyla girdilere yazılı gerekçeyle baseline'da); operatör betikleri `create-superadmin.ts` (kimlik yazımı + platform-admin bayrağı), `beta-onboarding.ts` ve `m17-calibrate.ts` bu yolla sayılır. Fonksiyonun asıl sınırı yine SQL'dedir: `GRANT EXECUTE … TO fabrika_app` (`prisma/rls.sql`) ve `tests/identity-create-user.live.test.ts`; kapı yalnız çağıranları izler. **Kapının bilinen sınırları (dürüst liste):** (1) Anahtar çağrı bazında (NG-593; NG-565 B-6 kapandı; NG-592 B-1/B-2): anahtar `<dosya>|<konu>` biçimindedir ve konu şu üç biçimden biridir. (a) `system-scope:<amaç>/<helper>@<fonksiyon>#<bağlam>~<özet>`: `<bağlam>`, `withSystemScope` ikinci argümanındaki string literal'dir (örn. `#gdpr-export.accessAudit`); literal yoksa ya da değişken/şablonsa `#<dynamic>`; modül düzeyindeki çağrı `@<module>` ile anahtarlanır. `<özet>` çağrının bütün argüman listesinin (satır içi callback gövdesi dahil; adlandırılmış fonksiyon ve parametre gövdeleri NG-609'dan beri dahildir, aşağıya bakın) 16 haneli SHA-256 özetidir (`callArgsDigest`, `scripts/tenant-bypass-scan.ts`; NG-592 round 2, Bulgu 1; 16 hane round 4, Bulgu 2: 12 haneden 16 haneye, yani 48 bitten 64 bite çıkıldı. Eski 12 hane yeni 16 hanenin önekidir; baseline bu önekle birebir yeniden anahtarlandı, 106/106). Özet karakter değil TypeScript token'ları üzerinden alınır: yorumlar ve boşluklar trivia sayılıp düşer, kapanış parantezinden/köşeli/süslü parantezden önceki sondaki virgül (prettier'ın eklediği) yok sayılır, string literal ise birebir kalır (`'a  b'` ile `'a b'` farklı özettir). Tırnak türü de anlamlıdır: `'a'` ile `"a"` farklı özet verir, çünkü string literal birebir alınır. Bu güvenli yönde bir yanlış alarmdır: gerekçe gereksiz yere bayatlar, kod değişmez (NG-592 round 4, Bulgu 4). Satır kayması, yeniden biçimlendirme, sondaki virgül ve yorum düzenlemesi özeti değiştirmez; adres, sorgu, alan ya da satır içi yazılmış çağrılan fonksiyon gibi **çağrının argüman listesindeki** her anlamlı değişiklik değiştirir. `<dynamic>` bağlamlı çağrılar da aynıdır: aynı fonksiyonda bir dinamik çağrıyı başka bir dinamik çağrıyla değiştirmek kırmızı olur (Bulgu 2). (b) `identity-create:helper@<fonksiyon>~<özet>` ve `identity-create:sql@<fonksiyon>~<özet>`: yalnız bu iki tür fonksiyon adı ve argüman özeti taşır (NG-608). `<özet>`, çağrının argüman listesinin 16 haneli SHA-256 özetidir (`callArgsDigest`, `scripts/tenant-bypass-scan.ts`; system-scope anahtarıyla aynı kurallar: token tabanlı, satır kayması ve biçimlendirme değiştirmez, adres/alan/çağrılan fonksiyon değişikliği değiştirir). SQL çağrısında özet (NG-609) `$queryRaw` şablonunun tamamından alınır: `identity_create_user(…)` parantezinin dışındaki SQL metni (`WITH`, CTE, `SET`, yorum dışı her şey) de anahtarı değiştirir; boşluk ve satır sonu değişikliği değiştirmez (`textDigest`, SQL literali ve tırnaklı ad dışındaki boşluklar tek boşluğa indirilir). Göç: beş mevcut identity girdisi yalnız anahtar sonekiyle yeniden anahtarlandı, gerekçe metinleri değişmedi (`create-superadmin` `helper@main`, `auth.ts` `helper@authorize`, `invitations/accept.ts` `helper@registerInvitedOAuthUser`, `oauth-registration.ts` `helper@registerOAuthUserWithInvite`, `system-scope.ts` `sql@createIdentityUserIn`). Ad düzeyinde karşılaştırma için `subjectBase` yardımcısı kullanılır; digest sınaması `tests/tenant-bypass-identity-digest.test.ts`'tedir. (c) `identity-create:alias`, `identity-create:reference` ve `identity-create:sql-dynamic`: fonksiyon adı taşımaz, dosya düzeyindedir (kodda `@fn` üretilmez). Satır numarası anahtarda yoktur; satır kaymaları baseline'ı bozmaz. Çağrının başka bir fonksiyona taşınması, amacın değişmesi ya da bağlam literal'inin değişmesi anahtarı değiştirir ve kırmızı olur. Aynı fonksiyonda bir çağrıyı, bağlam literal'i farklı olan başka bir çağrıyla değiştirmek de anahtarı değiştirir (NG-592 B-1; O-4 fixture'ı `tests/tenant-bypass-scan.test.ts`). **Gövde değişince ne olur, baseline nasıl güncellenir (NG-592 round 2, Bulgu 3):** Özeti değişen bir çağrının eski girdisi *bayat* (stale) sayılır. Kapı eski anahtarı ve yeni anahtarı birlikte raporlar, eski gerekçeyi yeni anahtara KOPYALAMAZ: gerekçe eski gövde için yazılmıştı. Meşru bir değişiklikte geliştirici: (1) eski girdiyi `scripts/tenant-bypass-baseline.json`'dan siler; (2) yeni anahtar için `kind: "system-scope"` ile, yeni gövdeye göre elle yazılmış yeni bir gerekçe ekler; (3) ikisini değişiklikle birlikte commit eder. Otomatik gerekçe taşıyan bir komut yoktur. `--prune` yalnız sayımı düşürür ya da sayımı sıfıra inen girdiyi siler; yeni girdi üretmez ve gerekçe taşımaz. Gövde değişikliği istenmiyorsa bulgu bir uyarıdır: değişikliği geri almak gerekir. Kapının hata mesajı bu üç adımı aynen yazar. Eski girdi bayatlamadan kalan, gövdesi hiç değişmemiş çağrılar yeşil kalır: kardeş bir çağrının değişmesi onları bayat yapmaz. **Argüman olarak verilen gövdenin sınırı (NG-592 round 4, Bulgu 1):** **NG-609 ile kapanan kısım:** Argüman olarak adlandırılmış bir fonksiyon geçildiğinde (`withSystemScope(p, ctx, fn)`, `withSystemScopeOn(db, p, ctx, fn)` için dördüncü argüman) onun gövdesi aynı dosyada çözülür ve özete eklenir (`callbackRefs`, `resolveRef`, `withRefDigests`). Fonksiyon bildirimi doğrudan çözülür; bir parametre (`adminWrite(context, callback)` içindeki `callback`, `options.systemScope ?? ((cb) => …)` içindeki `cb`) ise aynı dosyadaki çağrıcılarında, aynı parametre konumundaki argümanın gövdesi olarak çözülür (en çok 4 düzey; `MAX_REF_DEPTH`). Ölçüldü ve kırmızı: `alertEnabledSearches` gövdesine bir ifade eklemek (`alerts-daily.ts`), `pendingRecipients` gövdesi (`email-outbox.ts`), `adminWrite` çağrıcılarından birinin gövdesi (`blog.ts`). Satır kayması (boş satır, yorum, üstte ekleme) yeşil kalır. Kanıt: `tests/tenant-bypass-body-digest.test.ts` (eski tarayıcıda 10/15 kırmızı, yenisinde 15/15 yeşil).
**Hâlâ çözülmeyen (açık) referanslar:** (i) Başka dosyadan içe aktarılan bir fonksiyon, aynı dosyada çözülemez; kapı bunu sessizce yeşil geçirmez: `pnpm rls:bypass-check` her çözülemeyen adı dosya:satır ile `⚠` uyarısında listeler ve kapıyı kırmızı yapmaz. Bugünkü örnek: `src/lib/expert-prereg/server/seats.ts:16` (`lastFounderNumberGiven`, `./founder-counter`'dan). Bu girdinin gövdesi değişirse kapı yeşil kalır; gövdeyi bu dosyada görmek için inceleme gerekir. (ii) Çağrıcısı olmayan ya da dışa aktarılmış bir sahibin parametresi de çözülemez ve uyarılır. (iii) Callback bir ad ya da satır içi fonksiyon değilse gövdesi izlenmez: `obj.method`, koşullu ifade (`a ? b : c`), `f.bind(…)` ve sarmalayıcı çağrı (`wrap(f)`). İfadenin metni anahtardadır, gösterdiği gövde değildir; doğrudan verilse de bir sarmalayıcının çağrıcısından gelse de `⚠` ile listelenir (NG-616). (iv) Fonksiyon olmayan bir yerel değere (`const load = options.load`) bağlanan ad da uyarılır.
**Ad çözümü (NG-616):** Callback adı, dosyadaki ilk aynı adlı bildirime değil, TypeScript'in kapsam kurallarına göre gerçekten gösterdiği bildirime bağlanır; aynı adlı başka bir fonksiyon ya da parametreyi gölgeleyen bir bildirim gerçek gövdenin yerine geçmez (`tests/tenant-bypass-name-binding.test.ts`). SQL özetinde boşluk yalnız literal, tırnaklı ad ve yorum dışında indirgenir; `'a  b'` ile `'a b'` farklı anahtardır. `E'\''` kaçışı ve `$$…$$` gövdesi ayrıca tanınmaz.
**Değer akışı (kapsam dışı, bilinen sınır):** Anahtar bir çağrının gövdesini ve argüman listesini izler; bir değerin dolaylı yoldan (ör. `email` değişkeninin `createIdentityUserIn`'e gelmeden önce yeniden atanması) başka bir çağrıya ulaşması izlenmez. `scripts/create-superadmin.ts`'te `email` yerine `email + ""` gibi bir yeniden atama çağrının argümanını değiştirmediği için yeşil kalır. Veri akışı izleme bu kapının kapsamı dışındadır; garanti SQL tarafındaki `identity_write_guard` ve `GRANT EXECUTE`'tir.

**Dar sınır kaldırıldı (NG-593 DoD 3):** Önceki sürümde "aynı literal ile gövde değişimi" kabul edilmiş bir sınırdı; artık kırmızıdır (NG-592 round 2, Bulgu 1; mutasyon A fixture'ı `tests/tenant-bypass-scan.test.ts`). Kapanan sınır (NG-608, NG-592 round 2 Bulgu 3): `identity-create:helper@<fonksiyon>~<özet>` ve `identity-create:sql@<fonksiyon>~<özet>` artık argüman özeti taşır; `createIdentityUserIn` çağrısının argümanı (örn. `email`) değişirse anahtar değişir, eski gerekçe bayatlar ve kapı kırmızı olur (I1: `scripts/create-superadmin.ts:28` değeri `attacker@evil.example` yapılınca `rls:bypass-check` RC=1). SQL tarafındaki `identity_write_guard` ve `GRANT EXECUTE` yine korur.

**Kapının diğer bilinen sınırları (2)–(7):** (2) O-1 uyarısı: kaldırılan bir çağrının girdisi `--prune` ile temizlenmezse sayım eski değerinde kalır ve aynı anahtarla yeni bir çağrı, boşalan yerden sessizce geçer. Çağrı kaldırıldıktan sonra `pnpm rls:bypass-check -- --prune` çalıştırılıp baseline'da sayımın düştüğü görülmelidir; bu bir CI kuralı değildir, bir çalıştırıcı yükümlülüğüdür. (3) `prisma/*.ts` artık CHECK D'de taranır (NG-592; NG-565 B-5 kapandı); CHECK A/B/C/E yalnız `src/**` okur, dolayısıyla prisma içindeki düz sorgular bu kapının kapsamı dışındadır. (4) Sabit yönetici e-postası kapandı (B-7, NG-594 / PR #654): `scripts/create-superadmin.ts` adresi yalnız `SUPERADMIN_EMAIL` ortam değişkeninden okur (`src/lib/superadmin-identity.ts`); betikte sabit adres yoktur. (5) Tarama kaynak metni üzerinde çalışır: `identity_create_` önekini hiç içermeyen kurulum (örn. `'identity_' + 'create_user'`) ve `eval` / `new Function` ile üretilen SQL görünmez. (6) Ad birleştirme (`'createIdentity' + 'UserIn'`, `m['createIdentity' + 'UserIn']`) helper'ı ve `identity_create_` önekini görünmez kılar (NG-565 N-1, P2). (7) Tarayıcı regex literalini tanımaz: `/'/` gibi bir literalin tek tırnağı sonraki kodu string sanıp kör bırakabilir (N-4, ayrı kart); `//` içeren bir regex literali (örn. `/[//]/`) aynı satırdaki çağrıyı yorum sanıp gizleyebilir (Y1, NG-598). Kapı bu yüzden bir ilk uyarı katmanıdır; asıl garanti `GRANT EXECUTE` ve fonksiyonun SQL tarafıdır. Fonksiyonun bıraktığı e-posta sahiplenme ("squatting") riski kabul edilmiş risk değildir (patron kararı 19.12.2026, ADR-0013 §7): kullanıcı satırı e-posta doğrulanmadan yaratılmaz; uygulama NG-587.
- **OAuth belirteçleri saklanmaz:** `linkAccount` sağlayıcının `refresh_token`, `access_token`, `id_token` alanlarını satır yazılmadan düşürür (`src/lib/oauth-account-tokens.ts`). `src/` içinde bu sütunları okuyan kod yok; oturum JWT'dir, GDPR dışa aktarımı onları zaten dışarıda bırakır. Sütunlar şemada kalır (Auth.js adaptör şeması), NG-126 sonrası yeni satırlarda NULL'dır. Takvim eşitlemesinin belirteçleri ayrı rızayla `CalendarConnection`'dadır; bu kural onlara dokunmaz. Mevcut satırlardaki eski belirteçlerin NULL'lanması ayrı, onaylı bir veri işidir.
- **Kanıt:** `tests/identity-write-guard.live.test.ts` (`fabrika_app` ile): kapsamsız INSERT/UPDATE, mühürsüz bayrak ve okuma amacı reddedilir; bütün yazma yolları geçer; bağlama sonrası belirteç sütunları NULL.
- **Tekrar koşulabilir:** `CREATE OR REPLACE FUNCTION` + `DROP TRIGGER IF EXISTS` / `CREATE TRIGGER`; `pnpm db:rls` her koşuda aynı sonucu verir. Geri alma: iki tablodan `DROP TRIGGER identity_write_guard` ve `DROP FUNCTION public.identity_write_guard()`.

## 47. Ortak istek penceresi: `RateLimitWindow` (NG-543 · NG-502 incelemesi crw5 D-4)

Opt-out engelini kaldırma POST'u (`src/app/api/email/resubscribe/route.ts`) adres başına (token'daki adres HMAC'i) dakikada 20 isteği süreç belleğinde sayıyordu (`ReportLimiter`): N instance N × 20'ye izin veriyor, yeniden başlatma sayacı sıfırlıyordu. Sayaç artık veritabanında; bütün süreçler aynı sayıya ekler.

- **`RateLimitWindow` (kiracısız, politikasız, `SYSTEM_WIDE`):** `bucket` (PK, kova adının SHA-256 hex'i; adın kendisi, adres ya da IP **yazılmaz**), `windowStartedAt` (`TIMESTAMP(3)`, UTC), `count`. Migration RLS'i açıkça `DISABLE` eder (Supabase `ensure_rls`, CHECK 4c); `prisma/rls.sql` DISABLE döngüsünde ve `tests/rls-coverage.test.ts` listesinde. **Politika gerekçesi:** satırda kiracı verisi yok; yalnız tek yönlü bir özet, bir zaman ve bir sayı (`PicLookupBudget` ile aynı duruş). **Anonim değildir (NG-556 Ö-1):** kova adres HMAC'inden kurulur; `EMAIL_OPTOUT_SECRET`'e sahip olan, aday bir adresten aynı değeri hesaplayıp satırı bulabilir ve `windowStartedAt` o adresin son lift zamanıdır. Bu takma adlı (pseudonymous) kişisel veridir; bu yüzden satır 1 gün tutulur (aşağıda **Saklama**). Bugünkü tek kova `resubscribe:<adres HMAC'i>`; saklanan değer bunun SHA-256'sıdır.
- **Tek yazıcı:** `src/lib/rate-limit-window.ts` `takeRateLimit(name, limit, windowMs, client?)`: tek atomik `INSERT … ON CONFLICT ("bucket") DO UPDATE SET count = (pencere bittiyse 1, değilse LEAST(count + 1, limit + 1)) … RETURNING count`. Satır kilidi eşzamanlı istekleri sıraya koyar (son yeri iki süreç birden alamaz). Pencere **veritabanı saatiyle** okunur (`clock_timestamp() AT TIME ZONE 'UTC'`), saati kaymış ya da başka `TimeZone`'lu instance'lar da aynı pencereyi görür. Sabit pencere: sınırda en çok 2 × limit (API anahtarı sınırı gibi). Reddedilen istek de sayılır; sayı `limit + 1`'de durur. DB hatası fırlatılır, sınır atlanmaz (fail closed → 500).
- **Rota sırası (değişmedi):** imza → gövde sınırı (1 KB) → Zod formu → `takeResubscribeLift` (`src/lib/email/resubscribe-limit.ts`, adres başına 20/60 sn) → `liftOptOut`. Sahte/eski imzalı token, büyük gövde ya da bozuk form bütçeyi harcamaz.
- **Haklar:** `fabrika_app` yalnız `SELECT, INSERT, UPDATE`; `DELETE`/`TRUNCATE` geri alınmıştır (silinen satır pencereyi sıfırlar; `rls-app-role.sql` yeniden koşunca da `REVOKE` eder). Kova başına bir satır; kova sayısı son 1 günde lift yapan farklı **adres** sayısıyla sınırlıdır (aynı adrese verilen bütün token'lar tek kovayı paylaşır; imzasız istek satır yazamaz).
- **Saklama (NG-556 Ö-1):** `rate_limit_window_purge()` (`prisma/migrations/add-rate-limit-window-purge.sql`, SECURITY DEFINER, argümansız, `search_path` sabit; EXECUTE yalnız `fabrika_app`) `windowStartedAt` değeri veritabanı saatine göre 1 günden eski satırları siler ve silinen sayıyı döner. `fabrika_app` hâlâ `DELETE` tutmaz. Gece `rate-limit-window-cleanup` işi (03:10 UTC, `src/lib/jobs/tasks/rate-limit-window-cleanup.ts`) çağırır; hata `error` SystemAlert yazar ve kuyruk yeniden dener. `takeRateLimit` 1 günden uzun pencereyi reddeder (`RATE_LIMIT_MAX_WINDOW_MS = 86_400_000`), bu yüzden temizlik hiçbir açık pencereyi sıfırlamaz. Aynı sınır `${windowMs}::int` taşmasını da önler (NG-556 Ö-4; 2³¹ ms ve üstü her alımı 500'e çevirirdi). `pnpm rls:verify` fonksiyonun kataloğunu ölçer (argümansız, DEFINER, PUBLIC/anon/authenticated EXECUTE yok).
- **Kanıt:** `tests/resubscribe-rate-limit.live.test.ts` (`fabrika_app`, iki ayrı istemci/iki backend pid): 20 dönüşümlü alım geçer, 21. ikisinde de reddedilir; 30 eşzamanlı alımın tam 20'si geçer; rota 21. istekte 429 `RESUBSCRIBE_RATE_LIMITED` (DB hatasında tarayıcı `status=error` sonuç sayfasına 303 alır, API istemcisi 500 JSON; NG-556 Ö-3); B'de harcanan bütçe A'daki rotayı reddeder; sahte token/büyük gövde/bozuk form satır yazmaz; `fabrika_app` satır silemez. `tests/rate-limit-window-purge.live.test.ts` (`fabrika_app`): 1 günden eski satır silinir, yeni satır ve 1 günün içindeki satır kalır, ikinci koşu bizim satırlardan hiçbirini silmez.
- **Migration:** `prisma/migrations/add-rate-limit-window.sql` (`IF NOT EXISTS`, `DISABLE RLS`, korumalı `GRANT/REVOKE`; iki kez koşmak güvenli). Temizlik: `add-rate-limit-window-purge.sql` (`CREATE OR REPLACE`, korumalı `GRANT`; iki kez koşmak güvenli; geri alma `add-rate-limit-window-purge.down.sql`, yalnız fonksiyonu düşürür). Geri alma: `add-rate-limit-window.down.sql` (`scripts/apply-migrations.sh --down` ile; **kayıplı**: açık pencereler silinir, sınırlar baştan başlar — kodu aynı adımda geri al).

## 40. Bölgesel programlar: `RegionalProgram`, `RegionalProgramProvince` (NG-635 · 1/4)

- **Amaç:** 26 kalkınma ajansı ve 81 ilin eşlemesi koddan (`catalog.ts`) veritabanına taşındı. Ajans = bir TR Düzey 2 bölgesi (`nuts2Code`, `TRxx`, benzersiz); il = en fazla BİR ajansa bağlı (`RegionalProgramProvince.province` UNIQUE).
- **Alanlar (`RegionalProgram`):** `agencyKey` (UNIQUE, slug), `nameTr`, `nameEn`, `abbreviation` (NULL olabilir: kısaltması olmayan ajans, Zafer ve Karacadağ; uydurulmaz), `nuts2Code` (UNIQUE), `officialUrl` (https destekler sayfası, yoksa NULL), `lastVerifiedAt` (son doğrulama, UTC), `verifiedHttpStatus` (yalnız 200 saklanır), `verificationNote`, `published` (varsayılan false), `updatedBy`, `createdAt`, `updatedAt`. İl ekleme/çıkarma da ajansın `updatedBy`/`updatedAt` alanlarını aynı işlemde günceller.
- **Kısıtlar (CHECK, migration'da):** `published = false OR (officialUrl IS NOT NULL AND lastVerifiedAt IS NOT NULL)` — doğrulanmamış bağlantı yayınlanamaz; `nuts2Code ~ '^TR[0-9A-Z]{2}$'`; `RegionalProgramProvince.province` yalnız `TR_PROVINCES` yazımlarından biri. FK `programId → RegionalProgram` ON DELETE RESTRICT.
- **RLS:** yalnız `system_scope` (ProvinceLeadRoute ile aynı duruş; ADR-0009 §7). Kiracı okumaz; `withSystemScopeOn(db, 'platform-admin', …)` içinde erişilir. `scripts/rls-models.ts` (SYSTEM_WIDE, SYSTEM_SCOPE_POLICY) ve `scripts/check-rls-live.ts` (SYSTEM_SCOPE_TABLES, PURPOSE_NARROWED = `platform-admin`) kayıtlıdır.
- **Herkese açık okuma:** `PublishedRegionalProgram` görünümü (aynı migration; `security_barrier`, GROUP BY ile yazılamaz, `fabrika_app` yalnız SELECT; `rls-app-role.sql` 3f yazma hakkını geri alır). Yalnız `published` satırlar ve açık alanlar (`agencyKey`, `nameTr`, `nameEn`, `abbreviation`, `nuts2Code`, `officialUrl`, `lastVerifiedAt`, `provinces`); `updatedBy`, `verificationNote`, `verifiedHttpStatus` ve `id` görünümde yoktur. Okuyan tek işlev `listPublishedRegionalPrograms()`. Karne, panodaki karne kartı ve belediye çağrıları sayfası listeyi `loadPublishedAgencies()` (`src/lib/readiness/published-agencies.ts`) ile her istekte alır; okunamazsa liste boştur ve ajans önerilmez (NG-636). Karne sayfası anonimdir, bu yüzden `platform-admin` kapsamı açılmaz (`ExpertDirectoryEntry` ile aynı desen, NG-188). Görünüm Prisma şemasında modellenmez; bağlı olduğu bir sütunun TİPİ değişecekse migration önce görünümü düşürür.
- **Denetim:** her değişiklik (`regional-program.link.changed`, `…published.changed`, `…province.added`, `…province.removed`; toplu eşlemede `PROVINCE_ROUTE_AUDIT.set/moved`) `AuditEvent` satırıyla AYNI işlemde yazılır; eski/yeni değer dahil. Denetim satırı yalnız ajans, il, kiracı kimliklerini taşır.
- **Toplu yönlendirme:** `bulkRouteRegionalProgram` önizleme (`apply=false`) ve uygulama; varsayılan yalnız aktif yönlendirmesi OLMAYAN illeri doldurur, üzerine yazma açık seçimdir. Hedef kiracı ve mevcut hedefler `lockTenantRows` ile kilitlenir (province-route.ts ile aynı sıra), uygunluk `eligibleTenant` ile.
- **Sözleşme:** `src/core/contracts/regional-programs.ts` (sabit). Saf kurallar: `src/lib/regional-programs/rules.ts`; veritabanı işlevleri: `src/lib/regional-programs/store.ts`.
- **Seed:** `prisma/regional-programs-seed.ts` (`seedRegionalPrograms`); `prisma/seed.ts` platform referansında çağırır. Yalnız eksik ajans eklenir; ajans ve illeri tek işlemde yazılır. Var olan ajansa (`agencyKey`) dokunulmaz: yöneticinin çıkardığı il geri gelmez, taşıdığı il yerinde kalır.
- **Migration:** `prisma/migrations/add-regional-programs.sql` (IF NOT EXISTS, korumalı FK/CHECK/policy/GRANT; iki kez koşmak güvenli). Geri alma: `add-regional-programs.down.sql` — satır varsa reddeder (önce dışa aktarın).
- **Kanıt:** `tests/regional-programs-rules.test.ts` (saf kurallar; seed invariantları: 26 ajans, 81 il her biri bir kez, TR_PROVINCES yazımı) ve `tests/regional-programs.live.test.ts` (izole Postgres, `fabrika_app`: çift il reddi işlevde ve ham SQL'de, eşzamanlı iki ekleme → tek geçer, denetim satırı değişiklikle birlikte, seed yeniden koşumu yönetici değişikliğini korur, sıradan okuma 0 satır).
