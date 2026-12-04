---
görev: TASK-MWSWJWFAYNC6G
kod: NG-342
ajan: pm-gnd
motor: claude
tip: belge
okur: ekip
hüküm: "Kısmen bitti: HUKUK-SORULARI-2026-09.md sürüm 1.17'de NG-339 ölçümü (4-6/900) işlendi ve KVKK md.4/2-d ile md.28/1 metinleri mevzuat .doc dosyasıyla karşılaştırıldı; pre-push gate KIRMIZI (base kodundaki gdpr-data-subject.live testi, 6 test; koda dokunulmadı), push yapılamadı, --no-verify kullanılmadı."
platform: "Windows 11 + WSL2 Ubuntu-24.04: worktree ~/alan/wt/ng-342 (task/ng-342), izole DB (pgvector pg16, fabrika_test_ng342, 127.0.0.1:5521, db:setup koşuldu). Belge değişikliği; platforma bağlı kod yok."
tarih: 2026-12-03
pr: https://github.com/yaslan/nexagrant/pull/420
dal: task/ng-342
baz: se-fb/fo392-invite-code-limits
---

# NG-342 — HUKUK-5 belgesi (veri sorumlusu kararı, 23.11.2026)

Veri sorumlusu kararı, hukukçu görüşü değil.

## Ne yapıldı

1. **Karar bölümü** (`docs/legal/HUKUK-SORULARI-2026-09.md` §3.1, "Karar (23.11.2026)"): 5a–5e, saklama ve imha (12 ay, 6 ayda bir periyodik imha, silme kaydı ≥ 3 yıl, süresiz saklama kaldırıldı), pilot koşulu. Önceki koşudan (sürüm 1.15) gelen bölüm değişmedi ve doğrulandı.
2. **Sürüm notu:** Kart "1.12" yazıyor; belge zaten 1.14–1.16'daydı. Bu koşu **sürüm 1.17** ekledi (eski numara yeniden kullanılmadı).
3. **Tutarsızlık (a):** 5a "10'a yuvarlama" (önceki koşuda yapılmış, korundu).
4. **Tutarsızlık (b):** kanıt satırlarındaki sabit satır numaraları sembol adlarıyla değiştirildi (`SMALL_CELL_THRESHOLD`, `FUNNEL_ROUND_STEP`, `roundForDisplay`, `suppressedCells`, `buildAgencyFunnel`). Önceki koşuda yapılmış, korundu.
5. **Tutarsızlık (c) — NG-339 ölçümü geldi.** Kaynak: `docs/agent-results/NG-339-sec-gnd.md` (dal `origin/task/ng-339-v2`), step 10, seed 31, 900 tablo:
   - `spread` + `D = 0`: kendi-yakma **6/900**, ucuz doldurma **4/900**
   - `single` ve `D ≥ 0`: **0/900**
   - Aynı dosyanın hükmü: **HEDEF TUTMADI** (0/900 hedefi karşılanmadı; kapılar %2 toleransla yeşil).
   - Belgedeki "900 tablonun 4-6'sı" ifadesi bu ölçümle tutarlı; belge tarafı kapandı.
   - **Kod tarafı açık:** `src/lib/agency/funnel.ts:167-169` yorumu hâlâ "At 10 all three ways read 0 of 900" diyor. Bu yanlış; kod bu karttan değiştirilmedi (kart kuralı). NG-339 sahibine bildirilmeli.
6. **KVKK atfı (md.28):** md.28/1-ç → **md.28/1-b** (anonimleştirme bendi). Ayrıca `docs/legal/agency-channel-notice-addendum.md:30` içindeki aynı atıf düzeltildi (yalnız o satır; kart "md.28 geçen öteki docs satırları" kapsamına alıyor). Ek metnin başka cümlesi değişmedi.
7. **Ek metin önerisi (değişiklik yok, NG-344'e):** Aşağıdaki "Öneriler" bölümü.

## Kaynak doğrulaması (bu koşuda)

- **KVKK md.4/2-d** — `https://www.mevzuat.gov.tr/MevzuatMetin/1.5.6698.doc` dosyasından aynen: "d) İlgili mevzuatta öngörülen veya işlendikleri amaç için gerekli olan süre kadar muhafaza edilme."
- **KVKK md.28/1-b** — aynı kaynaktan aynen: "b) Kişisel verilerin resmi istatistik ile anonim hâle getirilmek suretiyle araştırma, planlama ve istatistik gibi amaçlarla işlenmesi."
- **KVKK md.28/1-a** — aynı kaynaktan: "a) Kişisel verilerin, üçüncü kişilere verilmemek ve veri güvenliğine ilişkin yükümlülüklere uyulmak kaydıyla gerçek kişiler tarafından tamamen kendisiyle veya aynı konutta yaşayan aile fertleriyle ilgili faaliyetler kapsamında işlenmesi."
- **KVKK md.28/1-ç** — önceki sürümdeki atıf yanlıştı; bu bent anonimleştirme ile ilgili değil.
- **Yönetmelik md.7/3** ve **md.11/2** — Resmî Gazete 28.10.2017, sayı 30224 (`https://www.resmigazete.gov.tr/eskiler/2017/10/20171028-10.htm`) özet getirmesinden: "en az üç yıl süreyle saklanır"; "Bu süre her halde altı ayı geçemez." **Birebir PDF karşılaştırması yapılmadı.** md.11/1 tam metni okunamadı (yalnız "ilk periyodik imha işleminde…" alıntısı).
- Doğrulama yöntemi: `mevzuat .doc` dosyası indirildi ve UTF-16LE akışından metin çıkarıldı (`python -I`). Ham sonuç: `"b) Kişisel verilerin resmi istatistik ile anonim hâle getirilmek suretiyle araştırma, planlama ve istatistik gibi ama[ç]larla işlenmesi."` (Türkçe karakter bozulması ham çıktıdan kaynaklanır; yukarıdaki metin düzeltilmiş hâldir.)
- Mevzuat PDF'i (`1.5.6698.pdf`) ve HTML sayfası bu ortamda okunamadı; `.doc` yeterli bulundu.

## Doğrulama (ham çıktı)

- `git diff --stat` (bu koşu): `docs/legal/HUKUK-SORULARI-2026-09.md | 6 +++---` (3 satır değişti; commit `c977c73c1`).
- Kod farkı (`src tests prisma`, base'e göre): **boş** (kod değişmedi).
- `pnpm db:setup`: `db-setup: done (127.0.0.1:5521/fabrika_test_ng342)` (exit 0).
- `pnpm exec vitest run`: `Test Files 1 failed | 613 passed | 4 skipped`, `Tests 6 failed | 8689 passed | 75 skipped`. Hepsi `tests/gdpr-data-subject.live.test.ts` ("GDPR purge — live"; `calendarConnection`, `CreditLedger` RLS, `user.erased` beklentileri). Bu dosya koddan değil base kodundan geliyor (kod farkı boş).
- `git push origin task/ng-342`: **reddedildi** (pre-push tam gate, yukarıdaki vitest kırmızısı). `--no-verify` kullanılmadı.

## Riskler

- **Push engelli.** Pre-push kancası base kodundaki `gdpr-data-subject.live` testi yüzünden durur. Bu belge değişikliğinden bağımsız; base dalın kendisi kırmızı. Alt PR #420 (taslak) güncellenemedi. `gh pr checks` yeşil olamaz.
- **Kod yorumu yanlış** (`funnel.ts:167-169`, "0 of 900"); NG-339 ölçümü 6/900 ve 4/900 diyor.
- **Ölçüm "HEDEF TUTMADI":** kalan 4-6/900 risk 5e'de kabul/red kararı istiyor; belge bunu karar olarak yazmıyor.
- **Mevzuat tam metinleri** md.11/1 ve md.7/3 için birebir doğrulanmadı.

## Açık sorular (hukukçuya / veri sorumlusuna)

1. md.28/1-b kapsamı: FonBridge'in kendi anonimleştirmesi "resmi istatistik ile" bendine girer mi? (hukukçu sorusu, açık)
2. 5e'deki 4-6/900 kalan riski pilotta kabul edilebilir mi? (ürün kararı, NG-339 hükmü "HEDEF TUTMADI")
3. 5a HAYIR sonrasında ajans panosunun pilottaki durumu (ayrı soru, belgede açık)

## Öneriler (ek metin, NG-344'te uygulanacak; bu kartta değiştirilmedi)

- `agency-channel-notice-addendum.md` içinde "anonim" geçen cümleler: karar "anonim sayılmaz" dediği için "anonim" ifadesi "anonimleştirilmiş toplu sayı" yerine "kişisel veri içermeyen toplu sayı (anonimlik iddiası yok)" biçiminde değişmeli.
- "<5" ifadesi (eşik artık 10): "<10" olmalı; ek sürümü artmalı.
- "indirilebilir rapor" cümleleri: 5d kararı gereği "yalnız ekranda gösterilir" olmalı.

## Değişen dosyalar

- `docs/legal/HUKUK-SORULARI-2026-09.md` (commit `c977c73c1`): sürüm 1.17, NG-339 durumu, doğrulama durumu.
- `docs/legal/agency-channel-notice-addendum.md` (önceki koşu, commit `1e2b10e9e`): md.28/1-ç → md.28/1-b (tek satır).
- `docs/agent-results/NG-342-pm-gnd.md` (bu rapor).

## Sonraki adım

1. NG-339 sahibi: `funnel.ts:167-169` yorumunu 4-6/900 (spread, D=0) ile eşitlemeli (kart: kod yorumunu PM düzeltmez).
2. Base `se-fb/fo392-invite-code-limits` üzerindeki `gdpr-data-subject.live` kırmızısı çözülünce `git push origin task/ng-342` yeniden denenmeli.
3. Hukukçuya Açık sorular 1–3 iletilmeli.
