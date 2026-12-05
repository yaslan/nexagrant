# NG-390 — CRW-NG review fixes on PR #516 (coe-gnd, fix round 2)

**Kart:** NG-390#fix516 · **Ajan:** coe-gnd · **Dal:** `task/ng-390` · **Commit:** `3dc28fc3` · **PR:** #516 (draft, base `dev`)
**Platform:** Linux (WSL2, Ubuntu 24.04) · Node v26.5.0 · pnpm via WSL · izole Postgres (pgvector, port 5690, DB `fabrika_test_ng390`)

## Ne yapıldı

| Bulgu | Durum | Nasıl |
|---|---|---|
| K1 (engelleyici) — G1 yeniden kontrolü aşamayı taşımamalı | Düzeltildi | `runGate` yeni `moveStage` parametresiyle çalışır; `recheckG1IfReached` (`src/lib/gates/evaluate.ts`) aşamayı yazmaz ve G0'da hiç koşmaz. Çekilme ve yeniden kontrol aynı transaction'da (B6). |
| B6 — çekilme ile yeniden kontrol atomik değil | Düzeltildi | `withdrawSeatMemberAction` (`src/modules/m8/server/actions.ts`) çekilme + `recheckG1IfReached` tek `withTenant` içinde. |
| B5 — DECLINED koltuk çekilebiliyordu | Düzeltildi | `withdrawSeatMember` (`src/modules/m8/server/seat-member-records.ts`) yalnız `INVITED`/`CONFIRMED` koltuğu çeker; okuma ve `updateMany` where'inde durum kontrolü; aksi `not_member`. |
| B2 — boş çekilme nedeni testi boştu | Düzeltildi | `tests/g1-gate.live.test.ts` B2: boş neden → `{ok:false, code:'INVALID_INPUT'}`, koltuk değişmez. |
| B3 — tenant oluşturma yolları test edilmiyordu | Düzeltildi | `tests/g1-nda-rules.test.ts`: dört üretim yolu (`src/lib/auth.ts`, `src/lib/oauth-registration.ts`, `scripts/beta-onboarding.ts`, `scripts/create-superadmin.ts`) için kaynak taraması. |
| B1 — var olmayan ayar metni | Düzeltildi | `messages/tr.json` ve `messages/en.json` `ruleOff` metni; `src/lib/gates/g1-rules.ts` yorumu artık var olmayan `setTenantG1Rule`'a atıf yapmıyor. |
| B4 — WITHDRAWN enum | **Dokunulmadı** (kapsam dışı, boss kararı). |

## Kanıt

### Mutant kanıtı (kırmızı-yeşil proof)

Her mutant tek seferde uygulandı, hedef testte kırmızı oldu, ardından yedekten geri alınıp `cmp` ile aynı olduğu doğrulandı. Ham çıktı (`mutants.log`):

```
### MUTANT B  reason min(1) removed  (src/modules/m8/server/actions.ts)
  × B2: a blank withdrawal reason is refused by the action and the seat is not changed
 FAIL  tests/g1-gate.live.test.ts > ... > B2 ...
AssertionError: expected { ok: true } to deeply equal { ok: false, code: 'INVALID_INPUT' }
 Tests  1 failed | 126 passed (127)
restored: identical to backup

### MUTANT C2 auth.ts tenant creation without wrapper  (src/lib/auth.ts)
  × src/lib/auth.ts sets settings with withNewTenantGateRules
AssertionError: expected 'import NextAuth, ...' to match /settings:\s*withNewTenantGateRules\(/
 Tests  1 failed | 126 passed (127)
restored: identical to backup

### MUTANT C3 oauth-registration.ts without wrapper  (src/lib/oauth-registration.ts)
  × src/lib/oauth-registration.ts sets settings with withNewTenantGateRules
AssertionError: expected '/**\n * Google registration ...' to match /settings:\s*withNewTenantGateRules\(/
 Tests  1 failed | 126 passed (127)
restored: identical to backup

### MUTANT K1-m1 recheck moves the stage  (src/lib/gates/evaluate.ts)
  × K1 a: at G2, withdrawing the optional seat member leaves the stage at G2 ...
AssertionError: expected 'G1' to be 'G2' // Object.is equality
 Tests  1 failed | 126 passed (127)
restored: identical to backup

### MUTANT K1-m2 recheck runs at G0 too  (src/lib/gates/evaluate.ts)
  × K1 b: at G0 (G1 never run), a withdrawal does not pass G1 for the user ...
AssertionError: expected [ { passed: true, inputs: { …(13) } } ] to deeply equal []
 Tests  1 failed | 126 passed (127)
restored: identical to backup
ALL MUTANTS DONE
```

K1-m1, eski davranışın (aşamanın G1'e geri inmesi) yeniden üretimidir; K1-m1 ve K1-m2 kırmızı olduğu için K1 testleri düzeltmenin hangi davranışı yakaladığını gösterir.

**Not (red-before-green):** Düzeltmeden önceki kırmızı koşu ayrıca yeniden alınmadı. Bunun yerine her K1/B5 testi, düzeltmenin kaldırdığı davranışı bir mutant olarak uygulayıp kırmızı görüldüğü için kanıtlanmıştır. B2 testi düzeltme öncesi de geçiyordu (zod `min(1)` zaten vardı); bu nedenle B2 bir regresyon koruması olarak kabul edilir ve B mutantı onu yakalar.

### Yerel gate (`pnpm gate` pre-push, `E2E_PORT=3392`)

- `unit` (vitest): 693 dosya geçti, 4 atlandı; 9857 test geçti, 76 atlandı.
- `e2e` (Playwright): 773 geçti.
- `i18n:check`: "both catalogs agree, every key used in src/ resolves".
- `check-tenant-bypass`: "SUCCESS: no new tenant bypass. 0 call site(s) allowed with a recorded reason, 76 on the sanctioned cross-tenant path, 0 still owed."
- `rls:verify` ölçümü `fabrika_app` (rolsuper=false, rolbypassrls=false) rolüyle yapıldı. `DATABASE_URL` rolü `fabrika` (superuser) olduğu için uyarı verdi; ölçüm bu uyarıdan bağımsız rolle geçti.
- `git push` çıkış kodu: `PUSH_EXIT=0`.

### CI (PR #516, run 47448228271)

| Kontrol | Sonuç |
|---|---|
| build-and-test | pass (7m55s) |
| cordis-worker | pass |
| e2e (1) / (2) / (3) / (4) | pass (15m50s / 22m17s / 17m38s / 17m8s) |
| e2e (heavy) | pass (6m37s) |
| e2e-gate | pass |
| i18n-audit | pass |
| lighthouse-a11y | pass |
| rls-check | pass |

PR durumu: `OPEN`, `isDraft: true`, `mergeStateStatus: UNSTABLE` (draft olduğu için; kontroller yeşil).

## Değişen dosyalar (commit `3dc28fc3`, 8 dosya, +146/−19)

- `src/lib/gates/evaluate.ts` — `runGate(…, moveStage)`, `recheckG1IfReached`
- `src/modules/m8/server/actions.ts` — çekilme + yeniden kontrol tek transaction
- `src/modules/m8/server/seat-member-records.ts` — `WITHDRAWABLE_STATUSES` guard
- `src/lib/gates/g1-rules.ts` — yorum düzeltmesi (B1)
- `messages/tr.json`, `messages/en.json` — `ruleOff` metni (B1)
- `tests/g1-gate.live.test.ts` — B2, B5, K1-a, K1-b
- `tests/g1-nda-rules.test.ts` — B3 kaynak taraması

## Riskler

- B3 kaynak taraması davranışsal değil: yalnız `withNewTenantGateRules(` çağrısının varlığını doğrular, değerin doğru olduğunu değil. Dört üretim yolu birim testle çalıştırılamaz (DB/OAuth gerektirir).
- Rapor dosyası (`NG-390-coe-gnd.md`, commit `04aa6d17`) korunmuştur; bu rapor yerine değil, ona ek olarak yazıldı.

## Açık sorular

- B4 (`WITHDRAWN` enum) boss kararı bekliyor; bu turda değiştirilmedi.
- PR #516 hâlâ draft. Draft'ın kaldırılması ve merge kararı kullanıcıya/boss'a aittir.

## Sonraki adım

- Bu raporu commit edip push etmek (pre-push tam gate bir kez daha koşar).
- Kopyaları `~/alan/FONBRIDGE-dev/docs/agent-results/NG-390-coe-gnd-2.md` ve `D:\agentdesk\docs\agent-results\NG-390-coe-gnd-2-2.md` konumlarına yazmak.
