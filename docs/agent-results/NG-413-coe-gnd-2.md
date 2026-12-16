# NG-413 (teslim adımı) — push ve taslak PR: BLOKE

**Hüküm:** FAIL — push tamamlanamadı; pre-push kapısı kırmızı (kararsız, benim değişikliğimle ilgisiz bir test). Taslak PR açılmadı, GitHub CI koşmadı. DONE yazılmadı.
**Tip:** düzeltme (teslim adımı; kod işi `22abab59`'da tamam, `NG-413-coe-gnd.md`)
**Platform:** Linux (WSL2 Ubuntu-24.04, sunucu tarafı). Windows'ta koşulmadı (copy-on-write paniği).

## Durum (DoD)

- [ ] Dal origin'de, PR açık (taslak, base dev) — **yapılamadı**: `git ls-remote --heads origin task/ng-413` boş; push reddedildi.
- [ ] Pre-push gate PUSH_RC=0 — **kırmızı** (aşağıda).
- [ ] GitHub CI checks tümü pass — **koşulamadı**: branch origin'de yok.
- [x] Platform beyanı (Linux/WSL)

## Ne yapıldı

1. Commit doğrulandı: `git show --name-only 22abab59` → `docs/agent-results/NG-413-coe-gnd.md`, `src/lib/k2-cordis/importer.ts`, `tests/cordis-csv.test.ts`, `tests/cordis-import-catch-guard.live.test.ts`, `tests/live-suite-shared-db-guard.test.ts`. CRLF gürültüsü commit'e girmedi, `git add -A` kullanılmadı.
2. İlk push denemesi `E2E_PORT` verilmeden başlatılmıştı; bu hatayı fark edince süreci durdurdum (yalnız kendi süreçlerim, cwd `wt/ng-413`).
3. `git fetch origin && git merge --no-edit origin/dev`: ilk denemede yerel CR-only değişiklikler merge'ü durdurdu. 26 dosyanın içerik farkı olmadığını (`git diff --ignore-cr-at-eol` yalnız 3 gerçek dosyayı gösteriyordu) doğruladıktan sonra bu dosyaları index'e geri aldım; ardından merge temiz geçti: `b40d4404` (origin/dev = `87441f5a`, PR #491 dahil).
4. `E2E_PORT=3113 git push -u origin task/ng-413` (pre-push gate, `--no-verify` YOK). Kilit ng-48 tarafından tutuldu, kuyruk ~28 dk.

## Kanıt (ham çıktı) — pre-push gate, ikinci deneme

Log: `/home/aslan/ng413-push2.log` (WSL), temiz kopya `/tmp/ng413-push2-clean.log`.

```
 Test Files  1 failed | 667 passed | 4 skipped (672)
      Tests  1 failed | 9495 passed | 76 skipped (9572)
 FAIL  tests/decision-log.live.test.ts > declaration and withdrawal racing (NG-282, NG-241 inceleme Ö-4 / Ö-2) > the action maps it: WITHDRAW_CONFLICT
AssertionError: expected { success: true } to deeply equal { success: false, …(1) }
[ELIFECYCLE] Test failed. See above for more details.
pre-push: KAPI KIRMIZI (çıkış 1); push durduruldu. Ayrıntı yukarıda; --no-verify kullanma.
error: failed to push some refs to 'https://github.com/yaslan/nexagrant.git'
```

**Düzeltme notu:** Bu bölümün önceki sürümünde ve sohbette `PUSH_RC=0` yazmıştım; bu yanlıştı. Betiğin çıktısı `PUSH_RC=0` gösterse de push reddedildi (`error: failed to push`, `KAPI KIRMIZI`). Gerçek durum yukarıdaki satırlardır; betiğin çıkış kodu okuması güvenilir değildi.

## Kırmızı testin analizi

- `tests/decision-log.live.test.ts` (625. satır): iki eşzamanlı geri çekme, birinin `WITHDRAW_CONFLICT` almasını bekliyor; ikisi de `success: true` döndü. Test, NG-282/NG-241 (`11fa393b4`, `22b709289`, `a09bdd19a`) dev kodunda; NG-413 değişikliği withdraw yoluna dokunmuyor.
- Aynı dosya izole DB'de **tek başına 3/3 geçti** (`29 passed` ×3). Yani test, tam suite'in yük altındaki zamanlamasında kararsız (yarış testi).
- Önceki tam koşu (merge öncesi, `pnpm gate`, `GATE_EXIT=0`) bu testi geçmişti; kararsızlık merge ile gelen koddan veya yük zamanlamasından kaynaklanıyor olabilir. Kesin nedeni ayırmadım.

Ayrıca bu koşuda başka bir hata seti (gdpr-data-subject, evidence-scan, rls-verify-system-scope-policy-set) görüldü. Bunlar ilk denemede tam görünüyordu ama kirli DB'den kaynaklanıyordu: önceki öldürülmüş koşulardan kalan satırlar (`u-subj-…`, `expert_directory`). İzole DB sıfırlanıp (`DROP/CREATE` + `db:setup`, `DBSETUP_RC=0`) bu 4 dosya tekrar koşulduğunda **4 dosya geçti (72 passed, 17 skipped)**.

## Sonuç ve seçenekler (karar sizin)

Push için iki yol var; ikisini de sizin onayınızla yapacağım:

1. **Testi kararlı hale getirmek** (önerim): `decision-log.live.test.ts` yarış testinin zamanlamasını/izolasyonunu düzeltmek. Bu, NG-282/NG-241 sahibinin (dev) alanı; NG-413 kapsamı dışında. Ayrı bir kart açılması uygun.
2. **Tekrar denemek:** Test kararsız olduğu için aynı push'u yeniden koşturmak (~1 saat kilit + koşu). Bu, kapının kırmızısını gizlemeden yeşil geçme şansı; ama kökü çözmez.

`--no-verify` kullanmadım; kapıyı atlamadım.

## Değişen dosyalar (bu adım)

- `docs/agent-results/NG-413-coe-gnd-2.md` (bu dosya)
- merge commit `b40d4404` (origin/dev'i task/ng-413'e getirdi; içerik değişikliği yok, yalnız dev'in NG-411 ve NG-404 eklemeleri)

## Riskler

- Dal origin'de olmadığı için PR ve CI henüz yok; origin/dev ilerledikçe merge gerekebilir.
- Kararsız test, dev'de başka PR'ları da kırabilir; bu, gate'in genel güvenilirliği için risk.

## Açık sorular

- Yukarıdaki (1) veya (2) seçeneğinden hangisi? Kararsız testin sahibi (NG-282/NG-241 ekibi) bilgilendirilmeli mi?

## Sonraki adım

- Karar gelince push (`E2E_PORT=3113`, `--no-verify` yok) → taslak PR (base dev, merge yok) → `gh pr checks --watch` ham çıktısı bu dosyaya eklenecek.

FAIL:st1 pre-push kapısı kırmızı (decision-log.live.test.ts yarış testi, kararsız, NG-413 dışı); push ve taslak PR yapılamadı.
