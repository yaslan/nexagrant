# NG-565 — sec-gnd · 3. tur: CHECK D kimlik yolu düzeltmesi + mutasyon kanıtı

**Hüküm: DÜZELTİLDİ — crw-gnd delta bloke bulguları N-1 ve N-2 kapatıldı; N-3 kapatıldı; N-4 bu işin dışında (ayrı kart).**

Platform beyanı: Windows 11 host üzerinde yazıldı; tüm komutlar WSL Ubuntu-24.04 (Linux) içinde koşuldu (`pnpm rls:bypass-check`, `pnpm test`, `pnpm lint`, `pnpm typecheck`). macOS'te koşulmadı (erişim yok). Tarayıcı `git ls-files` ve saf TypeScript kullanır; platforma bağlı yol/süreç/ikili adı yok, macOS'te farkı beklemiyorum ama doğrulanmadı.

- Dal: `task/ng-565-identity-scan`
- Düzeltme başlangıç head'i: `a94751e8` (crw-gnd'nin incelediği head)
- Worktree: `/home/aslan/alan/FONBRIDGE-ng565` (izole DB `ng565-pg` :5551, `E2E_PORT=3165`)

## Bulgular ve durum

| Bulgu | Önem | Durum | Kanıt |
|---|---|---|---|
| N-1: helper adı string/erişimde (`m['createIdentityUserIn']`) tarayıcıdan kaçıyordu | Orta | **Kapandı** | M-serisi P1 KIRMIZI; testler `tests/tenant-bypass-scan.test.ts` (3 yeni test, önce KIRMIZI) |
| N-2: DATA_MODEL §46 iddiaları koda/rapora dayanmıyordu | Orta | **Kapandı** | §46 "literal kullanım" kapsamına indirildi; M3–M6 ve P1–P6 kanıtı bu dosyada; atıf düzeltildi |
| N-3: `REVIEW-NG650-crw-gnd` atfı PR dalında yok | Düşük | **Kapandı** | atıf bu dosyanın kanıtına çevrildi |
| N-4: regex literal kör noktası | Orta (ön-mevcut) | **Kapsam dışı, dokunulmadı** | ayrı kart; aşağıda "Kalan sınır" |
| ADR-0013 §7 / §46 "patron kararı 19.12.2026, NG-565 madde 4" atfı | — | **Değiştirilmedi** (talimat gereği) | — |

## Değişiklikler

1. `scripts/tenant-bypass-scan.ts` — `sanctionedEscapeFindings`: `IDENTITY_HELPER`, `IDENTITY_NAME`, `IDENTITY_ALIAS` artık `blankComments(raw)` çıktısında çalışır (string içeriği korunur, yorumlar konumla boşaltılır). `IMPORT_CLAUSE` dışlaması `blanked` üzerinde aynen kalır (uzunluklar eşit, konumlar hizalı). SQL bölümü aynı `commentsOnly` metnini kullanır.
2. `tests/tenant-bypass-scan.test.ts` — KIRMIZI önce yazıldı:
   - `N-1: … bracket access from a string is a reference` (`m['createIdentityUserIn'](…)` ve `m["…"]`) → `identity-create:reference`
   - `N-1: a plain string holding the helper name is a reference`
   - `N-1: a string holding a call shape is a helper finding (fail-closed)`
   - Eski test "the helper named in a comment or a string literal is not a call" **bilinçli olarak değiştirildi**: yorum kısmı korunup "comment" testine indirildi. String içindeki çağrı şekli artık `identity-create:helper` (fail-closed: bir string yorum değildir). Bu, mevcut davranış sözleşmesinin değiştiği anlamına gelir; raporlanır.
3. `docs/DATA_MODEL.md` §46 (satır 1512): (a) kapsam "literal kullanım, kod ya da string içinde" olarak yazıldı; (b) M3–M6 atfı `docs/agent-results/NG-565-sec-gnd-3.md`'ye çevrildi; (c) `REVIEW-NG650-crw-gnd` atfı kaldırıldı; (5) ad birleştirme ve (6) regex literal sınırı bilinen sınırlar listesine eklendi.

## Ham çıktı — tarayıcı testleri

```
$ pnpm exec vitest run tests/tenant-bypass-scan.test.ts
 Test Files  1 passed (1)
      Tests  62 passed (62)
```

Önce KIRMIZI (düzeltme öncesi, aynı dosya):

```
 Test Files  1 failed (1)
      Tests  3 failed | 59 passed (62)
 × N-1: the helper name read by bracket access from a string is a reference (identity-create:reference)
 × N-1: a plain string holding the helper name is a reference (identity-create:reference)
 × N-1: a string holding a call shape is a helper finding (fail-closed; a string is not a comment)
```

## Ham çıktı — mutasyon serisi (`pnpm rls:bypass-check`)

Her probe `git add` ile indekse alındı (tarayıcı `git ls-files` okur), koşuldu, sonra `git rm --cached` + dosya silme. Her bölümde `EXIT` ve yakalanan satır aynen alınmıştır. `101 call site … baseline records 100` satırı probe'un bir çağrı eklediğini gösterir; `❌` satırı yeni bulgudur.

```
##### BASELINE (temiz)
Scanned 1209 tracked source files in src/** against 77 tenant-scoped models, and 69 operator scripts in scripts/** for CHECK D.
  100 call site(s) outside a tenant scope; baseline records 100.
  identity-create:helper 4 call site(s) in 4 file(s)
  identity-create:sql  1 call site(s) in 1 file(s)
  identity-create:sql-dynamic 1 call site(s) in 1 file(s)
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0

##### M3 (B-1 takma ad import)  [src/lib/ng565-m3.ts]
Scanned 1210 tracked source files in src/** against 77 tenant-scoped models, and 69 operator scripts in scripts/** for CHECK D.
  101 call site(s) outside a tenant scope; baseline records 100.
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/ng565-m3.ts:1
EXIT=1  → KIRMIZI (beklenen)

##### M4 (B-2 SQL adı satır sonunda)  [src/lib/ng565-m4.ts]
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/ng565-m4.ts:1
EXIT=1  → KIRMIZI (beklenen)

##### M5 (B-3 önek ile dinamik SQL adı)  [src/lib/ng565-m5.ts]
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/ng565-m5.ts:1
EXIT=1  → KIRMIZI (beklenen)

##### P1 (N-1 köşeli parantez erişimi)  [src/lib/ng565-p1.ts]
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/ng565-p1.ts:1
EXIT=1  → KIRMIZI (beklenen)

##### P2 (sınır: ad birleştirme `m['createIdentity' + 'UserIn']`)  [src/lib/ng565-p2.ts]
  100 call site(s) outside a tenant scope; baseline records 100.
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0  → YEŞİL (belgeli sınır; DATA_MODEL §46 (5))

##### P3 (sınır: SQL ad birleştirme `'identity_' + 'create_user('`)  [src/lib/ng565-p3.ts]
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0  → YEŞİL (belgeli sınır; DATA_MODEL §46 (4))

##### P4 (regex literal `/'/` sonrası helper çağrısı — N-4 ilişkisi)  [src/lib/ng565-p4.ts]
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/ng565-p4.ts:2
EXIT=1  → KIRMIZI (değişti; aşağıda açıklandı)

##### P5 (FP kontrolü: string içinde `/*` + sonraki satırda yorum)  [src/lib/ng565-p5.ts]
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0  → YEŞİL (beklenen)

##### P6 (FP kontrolü: JSDoc ve `//` yorumunda helper adı)  [src/lib/ng565-p6.ts]
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0  → YEŞİL (beklenen)

##### M6 (B-4 ev dosyasına çağrı)  [src/lib/system-scope.ts sonuna append]
Scanned 1209 tracked source files in src/** against 77 tenant-scoped models, and 69 operator scripts in scripts/** for CHECK D.
  101 call site(s) outside a tenant scope; baseline records 100.
❌ 1 tenant bypass(es) this baseline has never seen:
  src/lib/system-scope.ts:257
EXIT=1  → KIRMIZI (beklenen)

##### TEMİZLİK SONRASI (probe yok)
Scanned 1209 tracked source files in src/** against 77 tenant-scoped models, and 69 operator scripts in scripts/** for CHECK D.
  100 call site(s) outside a tenant scope; baseline records 100.
✅ SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 100 on the sanctioned cross-tenant path, 0 still owed.
EXIT=0
```

Probe dosyaları silindi, indeksten çıkarıldı; `system-scope.ts` `git checkout` ile geri alındı. `git status -- src scripts tests prisma docs` yalnızca üç değiştirilmiş dosya gösteriyor (bkz. "Değişen dosyalar").

### P4 hakkında not

P4 (`const re = /'/;` + sonraki satırda helper çağrısı) önceki incelemede YEŞİL idi (N-4 kör noktası). Şimdi KIRMIZI. Neden: string içeriği artık korunuyor (`blankComments`), dolayısıyla tek tırnağın açtığı "string" durumu içindeki kod da tarayıcıda kalıyor. Yani N-4 artık identity çağrılarını gizlemiyor. N-4 hâlâ yorumları etkiler (bkz. aşağı).

## Kalan sınır — N-4 (kapsam dışı, ayrı kart)

`scripts/tenant-bypass-scan.ts` içindeki `SYSTEM_SCOPE_PURPOSE = /['"]([a-z][a-z-]*)['"]/` (satır 528) regex literali tek/çift tırnak içerdiği için durum makinesini bozuyor. Sonuç: o bölgede yorumlar boşaltılmıyor. Bu, düzeltme sırasında gerçek bir yanlış pozitif üretti (`scripts/tenant-bypass-scan.ts:584`, kendi yorumumdaki helper adı); yorumu, dosyanın mevcut konvansiyonu olan `createIdentity(?:UserIn)` biçimine çekerek giderildi. Tarayıcının kendi kaynağında bu tür literal kullanılmadan kalınması gerekir; ayrı kart N-4'ü (fail-closed: kapanmamış durum → bulgu) ele alacak.

## Baseline ve tam doğrulama

- `pnpm rls:bypass-check` (temiz, probe yok): `SUCCESS … 100 on the sanctioned cross-tenant path, 0 still owed` (EXIT 0).
Tam doğrulama (düzeltme sonrası, probe'lar temizlenmiş ağaçta):

```
$ pnpm test
 Test Files  831 passed | 4 skipped (835)
      Tests  11374 passed | 76 skipped (11450)
TEST_EXIT=0

$ pnpm lint
✖ 10 problems (0 errors, 10 warnings)      # uyarıların hiçbiri değiştirilen dosyalarda değil (grep: tenant-bypass → 0)
LINT_EXIT=0

$ pnpm typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0
```


## Değişen dosyalar

- `scripts/tenant-bypass-scan.ts` — N-1 düzeltmesi
- `tests/tenant-bypass-scan.test.ts` — KIRMIZI→YEŞİL testler; `doc` testi değişti (yukarıda)
- `docs/DATA_MODEL.md` — §46 (N-2, N-3)
- `docs/agent-results/NG-565-sec-gnd-3.md` — bu kanıt dosyası

## Riskler

- Tarayıcı hâlâ regex literallerinde kör (N-4); identity helper'ı için artık kör değil, ama yorum boşaltma ve diğer CHECK'ler için geçerli.
- Mutasyon kanıtı yalnız bu head üzerinde; baseline sayımı (`100`) değişmedi, yeni yanlış pozitif yok.
- Bu rapor D:\ kopyasıyla da yazıldı; repo kopyası kanıt olarak commit edilecek.

## Açık sorular

1. N-4 için ayrı kart: önerim fail-closed (kapanmamış durum → bulgu), sonra regex literal algılaması.
2. ADR-0013 §7 / §46'daki "patron kararı 19.12.2026" atfı değiştirilmedi (talimat gereği); kararın kaydı repo dışında doğrulanamadı.

## Sonraki adım

Tam test/lint/typecheck temiz → commit → push (`E2E_PORT=3165`, `--no-verify` yok) → push sonucu bu rapora eklenir.
