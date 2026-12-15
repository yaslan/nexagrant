---
görev: NG-553#fix1 — PR #616 düzeltme turu (REVIEW-NG553-crw-gnd, DÜZELTME GEREKLİ)
kod: NG-553
ajan: fe-gnd
hüküm: B1–B4 düzeltildi. Tek kilit sırası (koltuk → serinin adımları, artan id) iş, iki koltuk yolu ve "Gönderdim" için kalıcı canlı testlerle kanıtlandı. Her düzeltmenin mutantı kırmızı (40P01/P2034), sabit kod 8/8 turda yeşil. Lint, typecheck ve tam test temiz.
tip: bug
platform: Windows 11 host + WSL Ubuntu-24.04 + docker (pgvector/pg16, izole DB ng553-pg 127.0.0.1:55300). Kod platformdan bağımsız (yalnız Postgres satır kilitleri); mac/Linux/Windows'ta aynı davranır.
---

# NG-553#fix1 — OutreachStep kilit sırası (B1–B4)

## Ne yapıldı

0. **dev ile eşitleme:** `git fetch origin && git merge origin/dev` → `3b361840` (NG-542, NG-549 geldi). `prisma/` değişmedi, `db:setup` gerekmedi.

1. **Kilit sırası kuralı** (`outreach-schedule.ts` 1. satır):
   `// Lock order (NG-553): ConsortiumSeat first, then the series' OutreachStep rows by ascending id — every writer of steps follows it.`

2. **B1, zamanlanmış iş (`runTenantOutreachSteps`):** Aynı tx'te, herhangi bir adım yazılmadan ve `pending`/`seats` okunmadan önce `lockSeriesSteps` çağrılıyor:
   `SELECT "id" FROM "OutreachStep" WHERE "tenantId"=… AND "seriesId" = ANY(…) ORDER BY "id" FOR UPDATE`.
   `pending` sorgusu artık `orderBy: { id: 'asc' }`, yani `pendingIds` id sırasında.
   - **Yorumdan sapma (gerekçeli):** Brief "her seri için" diyor. Ben sayfadaki tüm serileri **tek ifadede** kilitledim. Seri başına döngü, kilitleri seri sırasıyla alır. Bir koltuk yolu ise koltuğun iki serisine yayılabilir: eski kurumun serisi ve yenisi. Bu durumda iki ayrı sıra çakışabilir. Tek ifade, sayfanın tüm satırlarını **seriler arasında da** artan id ile kilitliyor ve koltuk yollarının sırasıyla birebir aynı. `tenantId` filtresi ve id sıralaması `outreach-sent.ts:46` kalıbıyla aynı.

3. **B2, koltuk yolları:** `startOutreachSeries` ve `stopOutreachForSeat`, adım yazmadan önce `lockPendingSeatSteps` alıyor (`… "seatId"=… AND "status"='PENDING' ORDER BY "id" FOR UPDATE`). Koltuk satırı bu noktada zaten kilitli: iki yol da koltuğun UPDATE'inden sonra, aynı tx'te çalışıyor. `m8/server/actions.ts:178`'deki onay yolu `stopOutreachForSeat`'i çağırdığı için o da kapsamda. Kilit yalnız yolun yazacağı satırları (koltuğun PENDING adımları) alıyor. READ COMMITTED'da bekleyen bir satır işlendikten sonra `status` yeniden değerlendiriliyor. Başkası satırı kapattıysa kilit onu atlıyor; updateMany zaten atlıyordu.

4. **B3, `outreach-sent.ts`:** İlk `findFirst` artık yalnız değişmeyen alanları okuyor (`id, seatId, seriesId, organizationId, day, dueAt`). `status`, kilitten **sonra** okunan seri satırlarından alınıyor (`current = seriesRows.find(r => r.id === stepId)`). Hem `visibleDraftedSteps` hem `DRAFTED` kontrolü bu taze değeri kullanıyor. updateMany'deki `status: 'DRAFTED'` koşulu ikinci savunma olarak duruyor.

5. **B4, yarış testi:** `HOLD_MS` kalktı. Yeni yardımcı `tests/helpers/lock-wait.ts`:
   - `backendPid()` B'nin `pg_backend_pid()` değerini alıyor.
   - `waitForLockWaitOrSettle()` pg_stat_activity'yi 25 ms'de bir yokluyor ve B'de `wait_event_type='Lock'` görünce dönüyor. A ondan sonra commit ediyor.
   - B kilide hiç girmeden biterse sonuç `'settled'` olur ve test bunu `lock_wait` beklentisiyle kırmızıya çeviriyor: kilit yoksa test geçemez.
   - Yarış testi ~3,2 sn'den ~0,4 sn'ye indi.
   - B3 için yeni test: "a step drafted by another transaction mid-mark is read after the lock: marked".

6. **Kalıcı deadlock testi** (`tests/m8-outreach-lock-order.live.test.ts`, crw-gnd'nin probu):
   - Bir seri, id sırasıyla üç satır: LO (gün 14, kapanış, PENDING), D (gün 5, DRAFTED), HI (gün 10, hatırlatma, PENDING). İşin planı "HI'yi MISSED iptal et, sonra LO'yu kapat".
   - C bağlantısı bir satırı tutuyor. İş (A) başlıyor ve `Lock` beklemesi görülüyor. Ardından öteki yazar (B) başlıyor ve onun da `Lock` beklemesi görülüyor. Sonra C bırakılıyor. Sabit uyku yok.
   - 5 senaryo:

     | Senaryo | Tutulan satır | Fiziksel sıra |
     |---|---|---|
     | "Gönderdim" | HI | — |
     | decline (`stopOutreachForSeat`), job order | HI | id |
     | decline (`stopOutreachForSeat`), seat order | LO | ters |
     | reinvite (`startOutreachSeries`), job order | HI | id |
     | reinvite (`startOutreachSeries`), seat order | LO | ters |

   - "seat order" senaryosu koltuk yolunun kendi kilidini sınıyor. Sabit kilit olmadan düz bir `UPDATE … WHERE seatId` satırları fiziksel sırayla (ctid) ziyaret eder. Fikstür satırları ters ctid sırasıyla yerleştiriyor, bu sıra kontrol ediliyor ve varsayılmıyor. Böylece kilitsiz bir koltuk yolu HI'yi LO'dan önce ister, iş ise artan id ile kilitler.

7. **Mevcut NG-422 araya-girme testleri** (`tests/outreach-schedule.live.test.ts`): Proxy, araya giren yazımı `consortiumSeat.findMany` yerine işin `$queryRaw` kilidinden **hemen önce** yapıyor. Eskisi işin kendi kilidinden sonra tetiklenip işi kendine kilitliyordu (5 sn zaman aşımı). Hâlâ "plan okumasıyla yazım arasında" araya giriyor; M5 mutantı onları hâlâ kırmızıya çeviriyor.

8. **Birim test sahteleri:** Sahte `tx`'lere `$queryRaw` eklendi (`seat-transitions`, `outreach-schedule-tenant-filter`, `outreach-followup-no-claim`). `outreach-sent.test.ts` seri satırları adımın kendi satırını içeriyor, çünkü status artık oradan okunuyor.

### İnceleme maddesi 3'ün eksik gerekçesi
Koltuk kilidi tek başına yetmez. `m8-outreach-steps` işi bir seriyi (kapanış ve iptal adımları) **koltuğa dokunmadan** kapatıyor. Yalnız koltuğu kilitleyen bir "Gönderdim", işin kapattığı seriyi görmeden SENT yazabilirdi. Bu yüzden serinin satırları da kilitleniyor. İş koltuğu hiç kilitlemediği için kural "koltuk → adımlar"ı bozmaz: iş yalnız adımları, artan id ile alır. Bu gerekçe `outreach-sent.ts`'teki kilit yorumuna da yazıldı.

## Kanıt (ham çıktı)

**Sabit kod (M0), mutasyon betiğinin ilk koşusu:**
```
################ M0 fixed code (no mutation)
      Tests  18 passed (18)
```

**Kararlılık, sabit kod 8 tur** (lock-order + sent-race + outreach-schedule.live):
```
 Test Files  5 passed (5)          ← önce: düzeltilen 5 birim test dosyası, 40 test
run 1 exit=0
run 2 exit=0
run 3 exit=0
run 4 exit=0
run 5 exit=0
run 6 exit=0
run 7 exit=0
run 8 exit=0
```

**M1, iş seri kilidi almıyor (B1 öncesi): 40P01**
```
################ M1 job takes no series lock (B1)
     × job closing a series while "Gönderdim" marks its draft: no deadlock, the mark is refused 1150ms
     × job closing a series while the seat is declined (stopOutreachForSeat), 'job order': no deadlock 1090ms
     × job closing a series while another organisation is invited (startOutreachSeries), 'job order': no deadlock 1096ms
AssertionError: expected [ 'ok', …(1) ] to deeply equal [ 'ok', 'ok' ]
+ Raw query failed. Code: `40P01`. Message: `deadlock detected`",
AssertionError: expected [ 'job order', 'ok', …(1) ] to deeply equal [ 'job order', 'ok', 'ok' ]
+ Raw query failed. Code: `40P01`. Message: `deadlock detected`",
AssertionError: expected [ 'job order', 'ok', …(1) ] to deeply equal [ 'job order', 'ok', 'ok' ]
+ Raw query failed. Code: `40P01`. Message: `deadlock detected`",
      Tests  3 failed | 2 passed (5)
```

**M2a, `stopOutreachForSeat` kilitsiz (B2 öncesi): 40P01**
```
################ M2a stopOutreachForSeat takes no step lock (B2)
     × job closing a series while the seat is declined (stopOutreachForSeat), 'seat order': no deadlock 1095ms
AssertionError: expected [ 'seat order', …(2) ] to deeply equal [ 'seat order', 'ok', 'ok' ]
+ Raw query failed. Code: `40P01`. Message: `deadlock detected`",
      Tests  1 failed | 4 passed (5)
```

**M2b, `startOutreachSeries` kilitsiz (B2 öncesi): Prisma P2034 (deadlock)**
```
 FAIL  … > job closing a series while another organisation is invited (startOutreachSeries), 'seat order': no deadlock
AssertionError: expected [ 'seat order', 'ok', …(1) ] to deeply equal [ 'seat order', 'ok', 'ok' ]
+ Invalid `tx.outreachStep.updateMany()` invocation in
+ …/src/modules/m8/server/outreach-schedule.ts:167:25
+ → 167 await tx.outreachStep.updateMany(
+ Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
```

**M3, status kilitten önce okunuyor (B3 öncesi):**
```
     × a step drafted by another transaction mid-mark is read after the lock: marked 62ms
AssertionError: expected 'not_markable' to be 'marked' // Object.is equality
      Tests  1 failed | 2 passed (3)
```

**M4, "Gönderdim" seri kilidi almıyor (ilk NG-553 düzeltmesi; B4'ün lock_wait iddiası da kırmızı):**
```
     × control: a concurrent write that does not close the series leaves the mark marked 105ms
     × a series closed by another transaction mid-mark is not marked: not_markable, the row stays DRAFTED 55ms
     × a step drafted by another transaction mid-mark is read after the lock: marked 55ms
AssertionError: expected 'settled' to be 'lock_wait' // Object.is equality
AssertionError: expected 'marked' to be 'not_markable' // Object.is equality
      Tests  3 failed (3)
```

**M5, işin PENDING koşulu düşürülüyor (NG-422 testleri yeni araya-girme noktasında hâlâ bekçi):**
```
     × a step answered between the plan and its write is not drafted over (status PENDING guard) 41ms
     × a step cancelled between the plan and its draft write stays CANCELLED, drafted 0 26ms
AssertionError: expected 1 to be +0 // Object.is equality
      Tests  2 failed | 8 passed (10)
################ restored
RESTORED_IDENTICAL
```

**Kapılar:**
```
TYPECHECK_EXIT=0   ($ tsc --noEmit)
LINT_EXIT=0        ($ eslint)
TEST_EXIT=0
 Test Files  799 passed | 4 skipped (803)
      Tests  11069 passed | 76 skipped (11145)
```
İlk tam koşu (düzeltmeden önce) 27 kırmızı verdi; ikisi dışında hepsi sahte `tx`'te `$queryRaw` eksikliğiydi. Öteki ikisi `teardown-where-guard`'ın yeni testteki çıplak `f.seatId`/`f.tenantId` `where`'ını yakalamasıydı; `requireId` ile düzeltildi.

## Değişen dosyalar
- `src/modules/m8/server/outreach-schedule.ts`: kilit kuralı yorumu, `lockSeriesSteps`, `lockPendingSeatSteps`, işte sayfa kilidi ve `pending` için `orderBy id`
- `src/modules/m8/server/outreach-sent.ts`: B3 (status kilitten sonra) ve madde-3 gerekçesi
- `src/modules/m8/server/outreach-sent.test.ts`, `seat-transitions.test.ts`, `outreach-schedule-tenant-filter.test.ts`, `outreach-followup-no-claim.test.ts`: sahte tx uyumu
- `tests/helpers/lock-wait.ts` (yeni): pg_stat_activity `Lock` bekleme yardımcısı
- `tests/m8-outreach-lock-order.live.test.ts` (yeni): kalıcı deadlock testi, 5 senaryo
- `tests/m8-outreach-sent-race.live.test.ts`: B4 (HOLD_MS yok) ve B3 testi
- `tests/outreach-schedule.live.test.ts`: NG-422 araya-girme noktası kilitten önceye alındı
- `docs/agent-results/NG-553-fe-gnd-fix1.md`: bu rapor

## Riskler
- **Kilit kapsamı:** İş artık sayfadaki serilerin tüm satırlarını (DONE ve CANCELLED dahil) kilitliyor. Seri başına 4 satır, sayfa sınırlı; bekleme yalnız aynı serinin eşzamanlı yazarına yansır. Karşılığında deadlock yok.
- **Fiziksel sıra fikstürü:** Postgres yeni satır sürümünü boş yeri olan önceki bir sayfaya koyabilir. İlk fikstür, sırayı UPDATE'lerle kuruyordu ve 8 turun 3'ünde "heap order is not …" verdi. Kök neden buydu; UPDATE ile yeniden yazma, sayfanın boş yuvaları en düşükten yeniden kullanması yüzünden döngüye de girebiliyor. Şimdi satırlar son değerleri ve açık id'leriyle (`…-1 < …-2 < …-3`) istenen sırada **ekleniyor**. Sıra tutmazsa deneme silinip yeni id'lerle yeniden ekleniyor (en çok 10). id ve ctid sırası her koşuda doğrulanıyor; testin iddiaları gevşemedi.
- Diğer `OutreachStep` yazarları (oluşturma `createMany`, NG-538 yanıt yazımı) mevcut satırları toplu güncellemiyor; kural yorumu yeni yazarlar için uyarı görevi görüyor.

## Açık sorular
- Yok. Tek ifadeli sayfa kilidi (madde 2) brief'in "her seri için" ifadesinden bilinçli bir sapma. Gerekçesi yukarıda; seri başına döngü istenirse kolayca çevrilir ama koltuk yollarıyla çakışma riski doğar.

## Sonraki adım
- Push: `task/ng-553`, `E2E_PORT=3153`, arka planda (`~/ng553-push2.log`). `pgrep` çıktısı ve push durumu kartın raporunda ve `D:\agentdesk\docs\agent-results\NG-553-fe-gnd-fix1.md` kopyasında.
- crw-gnd delta incelemesi; ardından PR #616 draft'tan çıkarılabilir.
