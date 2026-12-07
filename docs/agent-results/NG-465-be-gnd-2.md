tip: feature
hüküm: Bitti (adım 2, seçenek B) — kanıt ekranında konu-bazlı TopicStat oranları kurum tipine göre filtrelenip gruplanıyor; varsayılan filtre kiracının kurum tipi; birim, e2e, typecheck ve lint yeşil. Push ve PR durumu bu raporun sonundaki "Push" bölümünde.
platform: Linux (WSL Ubuntu-24.04). Kod yolu platforma bağlı değil (saf TS + Next.js sayfası). Windows ve mac'te koşulmadı; Next.js/Playwright dosya yolu davranışı ortak kabul edildi.
kod: NG-465

# NG-465 · Kanıtlarda kurum tipi, adım 2 (B: TopicStat filtre ve gruplama)

**Kart:** TASK-MXCEPR4ZB8S39 · **Dal:** task/ng-465 · **Worktree:** `/home/aslan/alan/.agentspace/worktrees/nexagrant/be-gnd-ng465` · **Karar:** K-590603 = AB, yalnız B. A (Evidence'a kurum tipi alanı) NG-468'e ayrıldı; `Evidence` şemasına dokunulmadı.

## Ne yapıldı

- **Eşleme (saf fonksiyon):** `src/modules/m3/server/topic-stat-org.ts` → `topicStatOrgTypeFor(tenantOrgType)`. Kiracı `OrgType` → TopicStat kodu (HES/REC/PRC/PUB/OTH). Bilinmeyen/boş değer `null` döner; uydurma kod atanmaz. M1 `orgTypeFor` import edilmedi (kural 2); sözlük burada yeniden tanımlandı ve testle sabitlendi.
- **Dökümü kuran saf fonksiyon:** `src/modules/m3/server/topic-stat-breakdown.ts` → `buildTopicStatBreakdown(rows, filter, preferred)`. Oranı olmayan (null/NaN) kayıt gösterilmez. Her satır `topicStatId`, konu öneki, ülke, kaynak ve başarılı/başvuru sayısını taşır (kural 7). Tercih edilen grup en üste ve `highlighted` olarak gelir.
- **Veri okuma:** `src/modules/m3/server/topic-stat-data.ts` → `loadTenantOrgType`, `loadTopicStatRows` (en fazla 500, `successRate` dolu, `withTenant` ile).
- **Ekran:** `src/app/[locale]/(app)/[workspace]/evidence/topic-stat-panel.tsx` (istemci bileşeni, filtre `<select>`, varsayılan = kiracının kodu). `page.tsx` kanıt listesinin altına ekledi. Okuma hatasında yalnız panel boş kalır; kanıt listesi etkilenmez.
- **i18n:** `messages/tr.json` ve `messages/en.json` içinde `evidence.topicStat.*` (aynı anahtarlar iki dilde). `pnpm i18n:check` geçti.
- **Dokunulmayanlar:** çağrı listesi/detay, pipeline, `Evidence` şeması, migration, `docs/DATA_MODEL.md` (yeni tablo yok).

## Eşleme tablosu (yargı kararı, lider onayına açık)

| Tenant `OrgType` | TopicStat kodu | Gerekçe |
|---|---|---|
| SME, LARGE, CONSULTANCY | PRC | özel sektör |
| UNIVERSITY | HES | yükseköğretim |
| RESEARCH | REC | araştırma kuruluşu |
| PUBLIC, MUNICIPALITY | PUB | kamu |
| NGO, CLUSTER | OTH | diğer |

Horizon'un `orgType` kodlarının resmî tanımı repoda yok; kodlar M1 `orgTypeFor` sözlüğünden ve Horizon içe aktarımından alındı. Yanlış bir eşleme varsa tek yerden (`TENANT_TO_TOPIC_STAT`) düzelir ve test kırılır.

## Kanıt

Birim test (`npx vitest run src/modules/m3`):

```
 ✓ src/modules/m3/server/topic-stat-org.test.ts (17 tests)
 Test Files  1 passed (1)
      Tests  17 passed (17)
```

E2E (`E2E_PORT=3465 pnpm exec playwright test tests/e2e/evidence-topic-stat-org.spec.ts`, izole DB `ng465` @ 127.0.0.1:55465):

```
[1/1] [chromium] › tests/e2e/evidence-topic-stat-org.spec.ts:57:5 › kurum tipi varsayılan filtre olur; Tümü seçilince tüm gruplar görünür
  1 passed (10.0s)
```

Ekran görüntüleri (test-artifacts, git'te yok): `test-artifacts/NG-465-topic-stat-org/tr-hes-default.png`, `tr-all.png`.

Typecheck: `pnpm typecheck` → exit 0 (önce `npx prisma generate` gerekti; worktree'de Prisma client üretilmemişti).
Lint: `npx eslint src/modules/m3 'src/app/[locale]/(app)/[workspace]/evidence' tests/e2e/evidence-topic-stat-org.spec.ts` → exit 0.
i18n: `pnpm i18n:check` → "✅ i18n check passed".
Commit kancası (staged lint + tsc): "✓ Kapı temiz (staged kapsamı)".

## Değişen dosyalar

- `src/modules/m3/server/topic-stat-org.ts` (yeni)
- `src/modules/m3/server/topic-stat-org.test.ts` (yeni)
- `src/modules/m3/server/topic-stat-breakdown.ts` (yeni)
- `src/modules/m3/server/topic-stat-data.ts` (yeni)
- `src/app/[locale]/(app)/[workspace]/evidence/topic-stat-panel.tsx` (yeni)
- `src/app/[locale]/(app)/[workspace]/evidence/page.tsx`
- `messages/tr.json`, `messages/en.json`
- `tests/e2e/evidence-topic-stat-org.spec.ts` (yeni)
- `docs/agent-results/NG-465-be-gnd-2.md` (bu rapor)

Commit: `d2a496637 feat(m3): evidence topic-stat success rates filterable by organisation type (NG-465)`.

## Riskler

- **Kural 1 (tenantId):** `TopicStat` paylaşılan referans verisidir (schema'da "shared", `tenantId` yok). Okuma `withTenant` içinde yapılıyor ama satırlar kiracıya ait değil. Kart kapsamında bu bir şema değişikliği gerektirmedi; yine de lider görmeli.
- **Eşleme kararı** (yukarıdaki tablo) bir yargıdır; onay bekliyor.
- **Ölçek:** en fazla 500 kayıt, sıralama `importedAt` desc. Horizon verisi büyürse sayfalama gerekir.
- **Gösterim:** oranlar iç istatistiktir ("Bu oranlar sizin kanıtınız değildir" metni). Resmî puan gibi sunulmuyor.
- **Platform:** yalnız Linux'ta koşuldu.

## Açık sorular

1. Eşleme tablosu onaylanacak mı (özellikle SME → PRC ve NGO/CLUSTER → OTH)?
2. Rapor yolu: kart ve görev metni iki farklı yol söylüyor (`docs/agent-results/NG-465-be-gnd-2.md` ve `D:\agentdesk/docs/agent-results/NG-465-be-gnd.md`). Bu rapor worktree'deki `NG-465-be-gnd-2.md` dosyasına yazıldı (açık yazılmış "Rapor:" yolu). Keşif raporu `NG-465-be-gnd.md` değiştirilmedi.

## Sonraki adım

Push (pre-push kancası tam gate'i koşar) ve PR (base `dev`). PR açılınca DUR; birleştirme yok.
