# NG-61 be-gnd — uzman rolü e2e kanıtı

**Hüküm: KANITLANDI** (önceki rapor `NG-61-be-gnd-ekran.md` "KISMEN KANITLI" idi; iki eksik kanıt bu raporla kapandı.)

**Platform beyanı:** WSL2 Linux (Ubuntu 24.04, Node v26.5.0, pnpm 11.25.0, Docker konteyner Postgres pgvector/pg16). Doğrulama Windows/macOS'ta yapılmadı; kod yolu platforma bağlı değil (sadece Playwright + Postgres + Next dev sunucusu).

**Görev:** NG-61 uzman rolü — atanmış çağrının listede görünmesi, atanmamış çağrının 404 dönmesi, atanmamış çağrının listede olmaması.

**Kod değişikliği:** YOK. Dal `task/ng-61`, HEAD `0e6cc34a`. Push yapılmadı.

---

## 1. İzole veritabanı

| Öğe | Değer |
|---|---|
| Worktree | `~/alan/.agentspace/worktrees/nexagrant/be-gnd-ng61` |
| Konteyner | `ng61e2e-pg` (`pgvector/pgvector:pg16`) |
| Port | `127.0.0.1:5601` (5561 ve 5571 Docker tarafında dolu olduğu için seçilmedi) |
| DB | `fabrika_test_ng61` |
| Ortak DB (5433) / 3000 | Kullanılmadı |

**Not:** İlk denemede Bash aracı `$P` değişkenini boşalttığı için konteyner rastgele porta (49484) bağlandı. Konteyner silinip sabit `5601` ile yeniden kuruldu; `.env` içindeki `DATABASE_URL` / `DATABASE_URL_MIGRATE` `127.0.0.1:5601/fabrika_test_ng61` olarak doğrulandı.

`pnpm install --frozen-lockfile` → `Done in 264ms` (zaten güncel).

`pnpm db:setup` → son satırlar:

```
apply-migrations: 96 files applied as fabrika
db-setup: [6/7] db:rls
✅ prisma/rls.sql applied. Policies in public: 205 → 205
db-setup: [7/7] db:seed
db-setup: done (127.0.0.1:5601/fabrika_test_ng61)
```

## 2. Spec koşusu — `tests/e2e/expert-assignment.spec.ts`

Komut: `E2E_PORT=3101 pnpm exec playwright test tests/e2e/expert-assignment.spec.ts --reporter=list` (çıkış kodu 0)

**Sapma:** Brief'te istenen süre duvarlı (`perl … 900 …`) sarmalayıcı ile koşmadım. İlk denemede sarmalayıcı boş çıktı verdi; spec doğrudan koşturuldu ve 10.7 sn'de bitti. Süre duvarı olmadan koştuğum için takılma riski yoktu ama kuralı tam uygulamadım.

Ham çıktı (`~/ng61-e2e-st1.log`, WSL):

```
[WebServer] [e2e-server-diag] started supervisor=3266814 server=3266821 runner=3266760 port=3101
[WebServer] $ next dev --port 3101
[WebServer] [WARN] BILLING_ACTIVE_TIER is unset; selling at list price with no campaign discount ...
[e2e-gate] Dev server info: PID=3012955
[e2e-gate] Test data: INVOICE_SUPPLIER_NAME loaded

Running 3 tests using 1 worker

[DEBUG] cross-tenant read {"purpose":"platform-admin","context":"e2e.session.seed"}
[DEBUG] cross-tenant read {"purpose":"platform-admin","context":"ng61.e2e.seed"}
  ✓  1 [chromium] › tests/e2e/expert-assignment.spec.ts:77:5 › an expert sees the call assigned to it, and only that one (2.2s)
  ✓  2 [chromium] › tests/e2e/expert-assignment.spec.ts:84:5 › an unassigned call answers 404, as a missing call does (1.4s)
[DEBUG] cross-tenant read {"purpose":"platform-admin","context":"ng61.e2e.cleanup"}
[DEBUG] cross-tenant read {"purpose":"platform-admin","context":"e2e.session.cleanup"}
  ✓  3 [chromium] › tests/e2e/expert-assignment.spec.ts:91:5 › the assigned call opens and shows the internal pre-assessment note (903ms)

  3 passed (10.7s)
```

Sonuç: **3/3 geçti.**

## 3. Kanıt ekran görüntüleri

Geçici spec (`tests/e2e/ng61-evidence-tmp.spec.ts`, commit edilmedi, koşudan sonra silindi) aynı seed'i (`NG61-E2E-A` atanmış, `NG61-E2E-B` atanmamış, uzman `ng61-expert.e2e@e2e.fabrika.test`, rol `EXPERT`) kullanarak iki ekran aldı.

Koşu logu (`~/ng61-evidence-st1.log`):

```
[EVIDENCE] list url=http://localhost:3101/tr/ng61-uzman-ws/uzman/atamalar status=200 user=ng61-expert.e2e@e2e.fabrika.test role=EXPERT B_count=0 A_visible=true
[EVIDENCE] detail url=http://localhost:3101/tr/ng61-uzman-ws/uzman/cagri/cmx9bly6o000298fsio9gns3d status=404 user=ng61-expert.e2e@e2e.fabrika.test role=EXPERT B_id=cmx9bly6o000298fsio9gns3d B_title_count=0
  ✓  1 … kanit: atanmis liste (B listede olmamali) (2.2s)
  ✓  2 … kanit: atanmamis B cagrisi 404 (1.6s)
  2 passed (9.6s)
```

| Dosya | URL | Kullanıcı | Oturum durumu | Beklenen | Gözlenen |
|---|---|---|---|---|---|
| `docs/agent-results/NG-61-evidence/e2e-a-atanmis-liste.png` | `/tr/ng61-uzman-ws/uzman/atamalar` | ng61-expert.e2e@e2e.fabrika.test (EXPERT) | Giriş yapılmış: kullanıcı menüsünde `ng61-expert.e2e`, sol menüde Çağrılar/Ayarlar | Yalnız A listede | HTTP 200; "NG61-E2E-A · NG61 atanmış çağrı" görünür; B yok (`B_count=0`) |
| `docs/agent-results/NG-61-evidence/e2e-b-atanmamis-404.png` | `/tr/ng61-uzman-ws/uzman/cagri/cmx9bly6o000298fsio9gns3d` (B'nin id'si) | aynı | Oturum çerezi verildi; sayfa **genel (kamu) başlıklı** "Sayfa Bulunamadı" ekranı gösteriyor, oturum kabuğu yok | 404 | HTTP 404; "NG61 atanmamış çağrı" metni yok |

**Açık nokta:** 404 ekranı genel (kamu) düzende; giriş yapılmış kabuk görünmüyor. Bu, global not-found sayfasının davranışı. Atanmamış çağrının 404'ünün, var olmayan bir çağrının 404'ü ile **birebir aynı** olduğu (aynı gövde) bu koşuda karşılaştırılmadı; spec sadece durum kodunu (404) ve başlığın yokluğunu sınıyor.

### Eski görüntüler — kaynağı belirsiz

Aşağıdaki iki dosya elle çekilmiş olup kaynağı (hangi seed, hangi URL, hangi oturum) belirsizdir. Silinmedi; bu kanıtın yerine **kullanılmamalı**, yerine yukarıdaki iki e2e görüntüsü geçer:

- `docs/agent-results/NG-61-evidence/a-atanmis-cagri-listesi.png` — kaynağı belirsiz
- `docs/agent-results/NG-61-evidence/b-atanmamis-cagri-erisim-reddi.png` — kaynağı belirsiz

## 4. Riskler / Açık sorular

- Spec, atanmış çağrının detay sayfasını ve "İç ön değerlendirme" notunu da sınıyor (3. test); geçti.
- Süre duvarı kullanılmadı (bkz. §2).
- 404 gövdesinin "var olmayan çağrı" ile birebir eşitliği ölçülmedi.
- Davet akışı (tenant admin daveti + kabul) bu spec'in kapsamında değil (spec'in kendi notu).

## 5. Değişen dosyalar

- `docs/agent-results/NG-61-be-gnd-e2e.md` (yeni)
- `docs/agent-results/NG-61-evidence/e2e-a-atanmis-liste.png` (yeni)
- `docs/agent-results/NG-61-evidence/e2e-b-atanmamis-404.png` (yeni)
- Worktree `.env` yeniden yazıldı (gitignore'lu, commit edilmez).

## 6. Temizlik

Konteyner kaldırma çıktısı: bkz. aşağıdaki "Temizlik" satırı (koşu sonunda eklendi).

## Sonraki adım

Commit (yalnız kanıt ve rapor yolları) ve bu raporun ana ajan/ofis tarafından incelenmesi. Push yapılmadı.
