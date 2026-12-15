hüküm: TAMAM — inceleme bulguları (Ö-1, Ö-2, Ö-3) kapatıldı; `pnpm gate:isolated` çıkış 0 (11/11 adım yeşil) — PR #593 için birleştirme kararı insana ait, birleştirme yapılmadı.

**Platform:** Web (Next.js). Koşulan: Linux (WSL Ubuntu 24.04) üzerinde **Chromium headless** (Playwright). Firefox/WebKit **koşulmadı** (kapsam dışı bırakıldı, sessiz atlama değil). Değişen kod yalnızca `href` üretimini değiştiriyor; platforma bağlı bir yol (dosya yolu, süreç, kısayol, ekran/DPI) yok.

> **Düzeltme (Ö-2):** Round-1 raporunun 3. satırındaki "Web (tüm tarayıcılar)" iddiası **yanlıştı**. Yalnızca Chromium headless (Linux/WSL) koşuldu. Round-1 kanıt klasörü `NG-527-screenshots` plan-kilit ekranı gösterdiği için **geçersiz** (aşağıya bakın); yerine `NG-527-screenshots-fix1` konuldu.

## Ne yapıldı

| Bulgu | Yapılan | Durum |
|---|---|---|
| Ö-1 plan yetkisi | e2e seed'ine `Subscription` (`planId: 'ultra'`, `status: 'ACTIVE'`) eklendi; cleanup'a dahil edildi. Her hedef sayfaya, o sayfanın kendi başlığını (tr/en, i18n değerinden) bekleyen assertion eklendi. | Fail→pass gösterildi (aşağı) |
| Ö-3 konsorsiyum linki | `board.tsx` modal'ındaki konsorsiyum `href` → `getWorkspaceRoute('opportunityConsortium', locale, workspace, opp.id)`. Href aynı kaldı. Satır ~997 (diğer kart) ve 989/1421 dokunulmadı. | Yapıldı |
| Ö-2 rapor | Platform ve head bilgisi düzeltildi (yukarıda). | Yapıldı |
| TR+EN ekran | `NG-527-screenshots-fix1/` altında 10 kare (5 link × 2 dil), yeniden alındı. | Yapıldı |

**Plan seçimi (neden `ultra`):** Beş sayfa `M2`, `M6`, `M8`, `M10`, `M11` modüllerine kapılı (kod: `moduleGate('M2'|'M6'|'M8'|'M10'|'M11')`). `src/lib/billing/catalog.ts` içinde `pro` planı M10/M11'i **vermiyor** (`moduleIds: M1,M2,M3,M4,M5,M6,M8,M17`); yalnız `ultra` (`ALL_MODULE_IDS + M17`) hepsini veriyor. Tek bir canlı abonelik ile beş link de açılabiliyor.

**Kanıt — önce/sonra (fail→pass):**

Plan seed'i OLMADAN (ModuleState = ON, Subscription yok), yalnız yeni başlık assertion'ı eklenmişken:

```
Error: concept-note heading
Locator: getByRole('heading', { name: 'Konsept Notu Editörü' }).first()
Error: element(s) not found
```

Hata bağlamı (`error-context.md`), sayfa gerçekte şunu gösteriyor:

```
heading "Bu modül şu anda kullanılamıyor" [level=1]
paragraph: "Konsept Notu Oluşturucu modülü aboneliğinizin kapsamı dışında. Şu planlarda yer alıyor: Basic, Pro, Ultra."
```

Yani round-1 testi "Sayfa Bulunamadı yok" kontrolüyle bu plan-kilit ekranını **geçiriyordu** (yanlış-pozitif). Seed eklenince:

```
✓ 1 [chromium] › pipeline card — İlgili modüller links › all five module links open a real page (tr) (10.4s)
✓ 2 [chromium] › pipeline card — İlgili modüller links › all five module links open a real page (en) (6.1s)
  2 passed (22.8s)
```

**Ekran kanıtı (fix1):** `docs/agent-results/NG-527-screenshots-fix1/` — `tr-concept-note.png` (başlık "Konsept Notu Editörü"), `tr-evaluations.png` (başlık "İç Ön Değerlendirme & Hakem Simülasyonu"), ve diğerleri (`*-documents`, `*-application`, `*-consortium`, EN). Görsel olarak TR konsept notu ve değerlendirme sayfalarının gerçek içeriği gösterdiği doğrulandı.

## Kanıt (ham çıktı) — kalite kapısı

Ortam: izole DB, `pnpm gate:isolated` (`scripts/gate-isolated.sh`: kendi pgvector konteyneri, `db:setup` → `fabrika_gate` @ `127.0.0.1:54213`, MinIO, `pnpm gate`). Head: `e142edeb`.

```
✔ [1/11] db:generate        ✔ [2/11] pnpm lint (26983 ms)     ✔ [3/11] pnpm typecheck
✔ [4/11] pnpm test          Test Files 782 passed | 2 skipped (784)
                            Tests      10910 passed | 68 skipped (10978)
✔ [5/11] i18n:check         ✔ [6/11] rls:check               ✔ [7/11] rls:bypass-check
✔ [8/11] rls:verify --require-db   ✔ [9/11] db:rls-role
✔ [10/11] pnpm test:e2e     845 passed | 18 skipped (38.4m)
✔ [11/11] alerts:check
GATE_EXIT=0
```

Hedef spec (birim + e2e) ayrıca koşuldu:
- `tests/pipeline-related-module-links.test.ts`: 4/4 geçti (konsorsiyum anahtarı artık yardımcı üzerinden doğrulanıyor).
- `tests/e2e/pipeline-related-modules-links.spec.ts`: 2/2 geçti (yukarıda).
- `pnpm lint` ve `pnpm typecheck`: çıkış 0.

**Gate'in ilk denemesi (bilgi):** `pnpm gate`'i doğrudan, DB adı `ng527` ile koşturdum; adım 4 (`pnpm test`) kırıldı: iki canlı test (`jobs-enqueue-force.live`, `admin-cordis-k2-replace-failed.live`) "refusing to write on database ng527" ile durdu. Kod hatası değil: bu testler yalnız `fabrika_test`, `fabrika_test_ng<n>` veya `fabrika_gate` adlı DB'lere yazar. Çözüm, belgelenmiş yol olan `pnpm gate:isolated` ile koşmak oldu; ilk denemenin izole konteyneri silindi.

## Değişen dosyalar

Commit `e142edeb` (13 dosya, +36/−9):
- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx` — konsorsiyum href'i (1 satır).
- `tests/e2e/pipeline-related-modules-links.spec.ts` — Subscription seed + cleanup, sayfa başlığı assertion'ı, `shotsDir('NG-527-screenshots-fix1')`.
- `tests/pipeline-related-module-links.test.ts` — konsorsiyum anahtarı helper üzerinden doğrulanıyor.
- `docs/agent-results/NG-527-screenshots-fix1/*.png` — 10 yeni kare.

Bu rapor: `docs/agent-results/NG-527-dev-gnd-fix1.md` (ayrı commit).

Yerel-only (commit'e girmedi): worktree'nin `.env` dosyası izole DB'ye yönlendirildi (`.env` git-ignore'da); `test-results/` ve `test-artifacts/` çıktıları git-ignore'da.

## Riskler

- **Round-1 kanıtı geçersiz:** `docs/agent-results/NG-527-screenshots/` (round-1) plan-kilit ekranları gösteriyor. Dosyalar yazılır-bir-kez kuralı gereği silinmedi/üzerine yazılmadı; raporda "geçersiz" olarak işaretlendi. Lider isterse bu klasörü kaldırabilir.
- **Seed `ultra` planı:** e2e yalnız bu tenant için; başka e2e'lere etkisi yok (tenant `ng527-e2e-tenant`, cleanup'ta silinir).
- **Canlı davranış değişmedi:** yalnız link üretimi değişti; `getWorkspaceRoute` çıktıları eski `href`'lerle aynı (konsorsiyum için) ya da zaten doğrulanmış rotalar.
- **Pre-push hook gate'i:** push, `gate:isolated` ile yapılacak (aşağı) — hook'un kendi gate'i de tam gate koşar; bu uzun sürer.

## Kapsam dışı (dokunulmadı)

- Satır ~997 (`pipeline/${opp.id}/consortium` — diğer kartın linki), 989 ve 1421 (`pipeline/${opp.id}`): brief gereği değişmedi.
- `evaluations`/`documents`/`application` sayfalarında `deletedAt` filtresi eksikliği: lider ayrı kart açacak (not olarak kaydedildi, kodda değişiklik yok).

## Açık sorular

- Yok. (Ayrıca önceki brief'teki "FONBRIDGE-dev'de 8 commit'lenmemiş dosya" notu yanlıştı: `FONBRIDGE-dev` ayrı bir dal (`local/agent-results`) ve NG-527 ile ilgisiz değişiklikler içeriyor. NG-527 işi `FONBRIDGE-ng527` worktree'sinde, `task/ng-527` dalında duruyordu ve temizdi; işi orada sürdürdüm.)

## Sonraki adım

1. Bu raporu commit'le ve push et: `pnpm gate:isolated git push -u origin task/ng-527` (hook gate'i aynı izole ortamda koşar; `--no-verify` yok).
2. `gh pr checks 593` ile son durumu raporla; PR #593 base `dev`, **birleştirme yok** (lider birleştirir).
3. Kopya: `D:\agentdesk\docs\agent-results\NG-527-dev-gnd-fix1.md`.
