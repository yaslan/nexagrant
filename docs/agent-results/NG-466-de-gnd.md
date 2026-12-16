---
tip: test-düzeltme
hüküm: ONAY (madde 1 tamam; PR #535 dev'e birleşti; madde 2–3 bekliyor)
platform: Linux (WSL2 Ubuntu 24.04); mac/Windows koşulmadı — test saf TS + vitest, platforma bağlı kod yolu yok
kod: NG-466
ajan: de-gnd
pr: https://github.com/yaslan/nexagrant/pull/535 (task/ng-466, squash → dev af4f3b35)
---

# NG-466 — NG-446 test açıklarının kapatılması (madde 1)

## Ne yapıldı

Yalnız madde 1 yapıldı: `tests/expert-tenant-userid.test.ts` içindeki üç açık kapatıldı.

1. **Alias import** — `import { withTenant as wt }` artık taranıyor (`tenantImportAliases`, `calleeName`). Önce kırmızı (test "an aliased import of withTenant is still checked" `calls: 0` verdi), sonra yeşil.
2. **`userId: void 0`** — `ts.isVoidExpression` ile ihlal sayılıyor.
3. **`userId: null as any`** — `unwrapExpression` ile `as`, `<T>`, `!` ve parantezler soyuluyor; `null`, `undefined`, `''` ihlal, gerçek `u as string` / `scope.userId!` geçiyor.

Sonuç: kapsam taraması 8/8 test geçiyor; ihlal kümesi yalnız gerçekten `userId`'siz/boş çağrılar.

Dal: `task/ng-466` (`origin/dev` üstüne rebase; commit `abca8316`). PR #535 squash ile `dev`'e birleşti (`af4f3b35`).

## Kanıt (ham çıktı)

Hedefli test (rebase sonrası):
```
✓ tests/expert-tenant-userid.test.ts (8 tests) 55ms
Tests  8 passed (8)
EXIT=0
```

Tip ve lint (rebase sonrası):
```
TC=0   (pnpm typecheck)
LINT=0 (pnpm lint)
```

İzole DB `fabrika_test_ng466` (127.0.0.1:55466), `pnpm db:setup` yeniden koşuldu (NG-455 `OpportunityNote` şeması için):
```
DBSETUP_EXIT=0
Test Files  2 passed (2)   [opportunity-note.live, gate-cache]
Tests  33 passed (33)
```

Pre-push gate (ilk deneme, şema yenilenmeden): kırmızı — 2 dosya (`opportunity-note.live`: `OpportunityNote` tablosu yok; `gate-cache.test.ts`: 5 test). Şema yenilenip push yeniden koşulunca:
```
Test Files  706 passed | 4 skipped (710)
Tests  10068 passed | 76 skipped (10144)
PUSH_EXIT=0
[new branch] task/ng-466 -> task/ng-466
```

CI (PR #535, `gh pr checks 535`):
```
build-and-test  pass  9m43s
cordis-worker   pass  43s
e2e (1)         pass  12m19s
e2e (2)         pass  19m26s
e2e (3)         pass  15m22s
e2e (4)         pass  20m52s
e2e (heavy)     pass  6m51s
e2e-gate        pass  2s
mergeStateStatus: CLEAN → squash merge, mergedAt 2026-12-07T00:26:53Z
```

NG-449 dal durumu (`git ls-remote origin refs/heads/task/ng-449`):
```
ca6fd3627788abd40d856259f9aecc8423841b1e	refs/heads/task/ng-449
```
NG-449'a bu işte dokunulmadı; onun kendi gate'i `tests/expert-assignment-admin.live.test.ts:264` (teardown-where-guard) yüzünden kırmızıydı.

## Değişen dosyalar

- `tests/expert-tenant-userid.test.ts` (PR #535, +58/−4).
- `docs/agent-results/NG-466-de-gnd.md` (bu rapor).

## Riskler

- **Gate kuyruğu ve paralel bağlantı tükenmesi:** tam `pnpm test` koşusunda `llm-credit-reservation.live` ve `migration-owner-chain.live` SQLSTATE 53300 (bağlantı yuvası) ile düştü; izole koşuda geçtiler. Ortam kaynaklı, bu değişiklikle ilgisi yok.
- **Şema eşitsizliği:** rebase sonrası eski DB şeması testleri kırdı; `db:setup` ile giderildi. Dal ilerledikçe aynı tuzak tekrarlanabilir.
- **Gate bağımlılığı:** pre-push gate makine çapı kilidi yüzünden ~30 dk kuyrukta bekledi.

## Açık sorular

- NG-446 raporundaki bulgu 4 (`settings/experts/*` kapsam dışı) hâlâ lider kararı bekliyor; bu işte kapsam değiştirilmedi.

## Sonraki adım

1. Madde 2 (NG-454, SEDIA geçersiz tarih mesajı ve önbellek) — NG-454 PR'ı `dev`'e girdikten sonra.
2. Madde 3 (NG-456, Ö1/Ö3 kısmi sonuç kaydı ve boş taslak koruması) — NG-456 PR'ı `dev`'e girdikten sonra. NG-456 pre-push'u bu turda başka bir süreç olarak çalışıyordu; ona dokunulmadı.

## Definition of Done

- [x] Madde 1: üç açık kapatıldı, kırmızı→yeşil kanıtı var (8/8).
- [x] `pnpm lint` ve `pnpm typecheck` yeşil.
- [x] Tam pre-push gate yeşil (`PUSH_EXIT=0`, 10068 passed).
- [x] PR #535 CI yeşil, `dev`'e birleşti.
- [x] NG-449 push durumu raporlandı (`ca6fd362…`, dokunulmadı).
- [ ] Madde 2 (NG-454) — bekliyor.
- [ ] Madde 3 (NG-456) — bekliyor.
- [x] Platform beyanı: Linux (WSL2); mac/Windows koşulmadı.

DONE:st1 (madde 1 için; madde 2–3 kapsam dışı bırakıldı, NG-454/NG-456 dev'e girince yapılacak)
