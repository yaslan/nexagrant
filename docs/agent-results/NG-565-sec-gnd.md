# NG-565 — CHECK D: identity yolu ve scripts/ kapsamı (sec-gnd)

**Platform beyanı:** Windows 11 host üzerinde, WSL Ubuntu-24.04 (Linux) içinde koşuldu. macOS'te koşulmadı.
**Dal:** `task/ng-565-identity-scan` · **Commit:** `926c8f42` · **Taban:** `origin/dev` (eb83436a)

## Ne yapıldı
- CHECK D (`scripts/tenant-bypass-scan.ts`) artık iki ek çağrı biçimini sayıyor:
  - `createIdentityUserIn(` → subject `identity-create:helper`
  - `identity_create_user(` (ham SQL satırı) → subject `identity-create:sql`
  - Yorum satırları ve `createIdentityUserIn`'in kendi evi (`src/lib/system-scope.ts`) çağrı sayılmıyor.
- `scripts/**/*.ts` yalnız CHECK D için taranıyor (A/B/C/E `src/**` kapsamında kaldı).
- `withSystemScope` sayımı korundu.
- Baseline: 9 yeni CHECK D girdisi (`kind: system-scope`), nedenleri dosya okunarak yazıldı.
- `docs/DATA_MODEL.md` §46 güncellendi.
- Item 4 (ADR-0013 squatting artığı) **yapılmadı** (aşağıya bakın).

## Kanıt
- `pnpm rls:bypass-check` (değişiklik sonrası): yeşil — "98 on the sanctioned cross-tenant path, 0 still owed" (önce 89 + 9 yeni girdi).
- Mutasyon kanıtı: `src/lib/ng565-mutation-probe.ts` içinde yeni `createIdentityUserIn` çağrısı → **kırmızı**: `1 tenant bypass(es) this baseline has never seen: src/lib/ng565-mutation-probe.ts:6` (CHECK D). Probe silinince yeşil. Probe dosyaları commit'te yok.
- `pnpm exec vitest run tests/tenant-bypass-scan.test.ts` → 53/53 geçti (6 yeni CHECK D testi).
- `pnpm typecheck` → temiz. `eslint` (3 değişen TS dosyası) → temiz.
- Kapı (`pre-push`, izole DB `fabrika_test_ng565` @127.0.0.1:5551, E2E_PORT=3551):
  - 1. koşu: `pnpm test` adımı 1 test düştü — `tests/rls-verify-tenant-race.live.test.ts:100` ("could not serialize access due to concurrent update", ExpertFounderCounter). Diğer 11364 test geçti.
  - Aynı testi tek başına yeniden koşturma: **yeşil** (1/1). Hata eşzamanlı yük altında flaky görünüyor; değişikliğim (tarama betiği/test/doküman) bu tabloya dokunmuyor.
  - 2. koşu (kapı yeniden başlatıldı): `max_connections: 100 (< 300)` uyarısı; tam gate yükünde canlı testler bağlantı zaman aşımına uğrayabilir. Sonuç beklemede (kuyrukta #2).

## Değişen dosyalar
- `scripts/tenant-bypass-scan.ts`
- `scripts/check-tenant-bypass.ts`
- `scripts/tenant-bypass-baseline.json`
- `tests/tenant-bypass-scan.test.ts`
- `docs/DATA_MODEL.md`
- `docs/agent-results/NG-565-sec-gnd.md` (bu dosya)

## Bulgular (ek)
- **PII kaynak kodunda:** `scripts/create-superadmin.ts` gerçek görünümlü bir yönetici e-posta adresi ve ad içeriyor. Maskeli kayıt: `admin@…`. Öneri: değerleri env'e taşı (`process.env` yerine `src/lib/env.ts`).
- Kozmetik: `HOW_TO_FIX` D metni yalnız `withSystemScope`'u anıyor; güncellenmeli.

## Riskler
- Yeni identity çağrıları baseline'a eklenmeden kapıdan geçmez; bu bilinçli bir ratchet.
- SQL GRANT sınırı (`prisma/rls.sql`, `tests/identity-create-user.live.test.ts`) bu değişiklikle değişmedi; tarama yalnız kaynak düzeyinde.
- Kapı flaky `rls-verify-tenant-race` testi nedeniyle kırılabilir (bkz. Kanıt).

## Açık sorular / karar bekleyenler
- **Item 4 — karar açılamadı.** ADR-0013 squatting artığı: (A) riski kabul edip ADR altında belgele (önerilen) veya (B) User satırını yalnız e-posta doğrulamasından sonra oluştur. `karar_sor` üç denemede de `decisions_code_idx` (duplicate key) sunucu hatasıyla düştü. Kod yazılmadı; patron kararı bekleniyor.

## Sonraki adım
1. Kapı (`pre-push`) yeşil olunca push ve PR (base `dev`, merge yok).
2. Item 4 kararı açılınca (karar sunucu hatası çözülünce) uygulanacak.
3. `create-superadmin.ts` PII temizliği ayrı kart olarak açılmalı.
