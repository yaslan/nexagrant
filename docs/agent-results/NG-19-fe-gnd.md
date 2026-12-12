# NG-19 (FE-3.3) — Outreach taslak modu: "Gönderdim" + Gün 1/5/10/14 takvimi

- **Ajan:** FE--NG (fe-gnd)
- **Dal:** `task/ng-19` (origin/dev `af314143` üstüne)
- **Commit'ler:** `d5965f68` (özellik), `96c63c9f` (RBAC guard düzeltmesi) — HEAD `96c63c9f`
- **PR:** dev'e karşı açıldı, birleştirilmedi (lider birleştirir)
- **Bağımlılıklar:** NG-524 (`3186f6be`) ve NG-525 (`af314143`) `origin/dev`'de doğrulandı (`merge-base --is-ancestor` ✔)
- **Platform beyanı:** Platform bağımsız web değişikliği; doğrulama WSL/Linux üzerinde yapıldı. macOS ve canlı (live) ortamda koşulmadı.

## Ne yapıldı

1. **"Gönderdim" işareti** (`src/modules/m8/server/outreach-sent.ts`): DRAFTED adımı SENT'e çevirir (`doneAt` = şimdi). Tenant kapısı (`tenantId` zorunlu), koltuk hâlâ aynı kuruluşa INVITED ise ve adım o kuruluşun görünür taslağıysa çalışır. Koşullu `updateMany({ where: { id, tenantId, status: 'DRAFTED' } })` ile yarışa karşı korunur. Zamanlayıcı yalnız PENDING'e dokunduğu için çifte gönderim olmaz; otomatik gönderim yok.
2. **Server action** (`consortium/actions.ts`, `markOutreachStepSentAction`): `requireTenantAction()` + `can(asRole(role), 'send_first_message')` (ilk mesaj gönderme ile aynı kapı) → `withTenant` → `revalidatePath`.
3. **Takvim** (`src/modules/m8/server/outreach-calendar.ts`): koltuk başına en son seri, günler 1/5/10/14, satır durumları: PLANNED, DRAFT_READY, MARKED_SENT, ACCEPTED, DECLINED, SUPERSEDED, MISSED, NO_RESPONSE. Yalnız okunur türetilmiş görünüm; "Gönderdim" yalnız DRAFT_READY ve görünür koltukta gösterilir. Reddet düğmesi zaten var (NG-420), tekrarlanmadı.
4. **UI** (`consortium/manager.tsx`, `consortium/page.tsx`): koltuk kartında takvim, Brüksel ve yerel saat, `data-testid` ile düğme; hata `role="alert"`.
5. **i18n** (`messages/tr.json`, `messages/en.json`): yalnız `Consortium.outreach.calendar.*` anahtarları, iki dilde.

Değişmeyen: `board.tsx` (NG-481/NG-527 kapsamı dışında tutuldu).

## Doğrulama — ham çıktı

**Tam gate (`E2E_PORT=3101 pnpm gate`, izole DB `fabrika_test_ng19`, HEAD `96c63c9f`, log `~/ng19-gate4.log`):**

```
✔ [1/11] pnpm db:generate: 1497 ms, çıkış 0
✔ [2/11] pnpm lint: 24888 ms, çıkış 0
✔ [3/11] pnpm typecheck: 3975 ms, çıkış 0
 Test Files  777 passed | 4 skipped (781)
      Tests  10886 passed | 76 skipped (10962)
✔ [4/11] pnpm test: 72713 ms, çıkış 0
✔ [5/11] pnpm i18n:check: 1675 ms, çıkış 0
✔ [6/11] pnpm rls:check: 436 ms, çıkış 0
✔ [7/11] pnpm rls:bypass-check: 701 ms, çıkış 0
✔ [8/11] pnpm rls:verify --require-db: 1040 ms, çıkış 0
✔ [9/11] pnpm db:rls-role: 381 ms, çıkış 0
  ✓ tests/e2e/ng19-outreach-calendar.spec.ts:89 › NG-19 FE-3.3: the calendar shows day 1 ready; "Gönderdim" marks it SENT and the line changes
  ✓ tests/e2e/ng19-outreach-calendar.spec.ts:136 › NG-19 FE-3.3 (EN): the same calendar in English
  ✓ tests/e2e/ng19-outreach-calendar.spec.ts:151 › NG-19 FE-3.3 (mobile 390px): the calendar stays readable and the mark is reachable
  830 passed (36.4m)
✔ [10/11] pnpm test:e2e: 2183767 ms, çıkış 0
✔ [11/11] pnpm alerts:check: 5592 ms, çıkış 0
GATE_EXIT=0   (sarmalayıcının kodu; asıl sonuç yukarıdaki adım satırları)
```

**Kapı kırmızıya düştüğü ilk koşu (`~/ng19-gate3.log`, HEAD `d5965f68`):** `tests/server-action-rbac-guard.test.ts` — `markOutreachStepSentAction: write action without a role check`. Neden: guard yalnız bilinen modüllerden import edilen rol kontrollerini sayar; `canSendFirstMessage` bu listede değil. Düzeltme `96c63c9f`: `can(asRole(role), 'send_first_message')` doğrudan (davranış aynı). Düzeltme sonrası guard 65/65.

**Pre-push (`git push`, `d5965f68..96c63c9f`):** `önbellek: 2abbc432… yeşil kayıt; tam gate atlandı` — aynı tree + pnpm-lock için önceden yeşil kayıt. `PUSH_EXIT=0`. Not: bu push'tan önceki tam gate'in aynı HEAD üzerindeki sonucu yukarıdaki kanıttır.

**Mutasyon (işaret yazımı `status: 'SENT'` → `'DRAFTED'`):**
- Birim: "moves a visible DRAFTED step to SENT…" testi başarısız (`expected "vi.fn()" to be called with arguments`); diğer 5 test geçti.
- E2E: test 1 başarısız (DB'de SENT beklenirken DRAFTED kaldı).
- Geri alındı (`status: 'SENT'`), e2e yeniden 3/3 geçti.

**Birim/diğer:** `outreach-sent.test.ts` 6/6, `outreach-calendar.test.ts` 6/6; `pnpm lint`, `pnpm typecheck`, `pnpm i18n:check` temiz.

**Gate kilidi:** Kapı makine çapı kilidi (`~/.cache/fonbridge-gate.lock`) için kuyrukta bekledi; diğer işlerin gate'lerine dokunulmadı.

## Ekran görüntüleri (`docs/agent-results/NG-19/`)

- `NG-19-takvim-once-tr.png` — TR masaüstü: Gün 1 "Taslak hazır" + "Gönderdim" düğmesi, Brüksel ve yerel saat.
- `NG-19-takvim-sonra-tr.png` — "Gönderdim" sonrası: Gün 1 "Gönderildi" (MARKED_SENT), 5/10/14 PENDING.
- `NG-19-calendar-en.png` — EN takvim.
- `NG-19-takvim-mobil-tr.png` — 390px: yatay taşma yok, düğme ≥24px.

**Açık:** Gerçek "önce" (takvimsiz durum) ekran görüntüsü alınmadı; önce durum yalnız kod farkıyla (origin/dev taslak listesi) temsil ediliyor.

## Değişen dosyalar

- `src/modules/m8/server/outreach-sent.ts` (+ `.test.ts`)
- `src/modules/m8/server/outreach-calendar.ts` (+ `.test.ts`)
- `src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/actions.ts`, `manager.tsx`, `page.tsx`
- `messages/tr.json`, `messages/en.json` (yalnız kendi anahtarlarım)
- `tests/e2e/ng19-outreach-calendar.spec.ts`
- `docs/agent-results/NG-19-fe-gnd.md`, `docs/agent-results/NG-19/*.png`

## Riskler

- Pre-push tam kapıyı önbellekten geçirdi; kanıt yukarıdaki tam gate koşusudur (aynı HEAD).
- "Gönderdim" yalnız işaretler, e-posta göndermez; gerçek gönderim (mailto Q7 kapısı) NG-525 kapsamında, bu iş kapsamında değil.
- Taslak konusunda görülen önceden var olan sorun (konu satırında kod yokken `{callCode}` yer tutucusu) bu işin kapsamı dışında; ayrı kayda alınmalı.

## Açık sorular

- Takvimde reddedilen (DECLINED) koltuk ve yanıtsız (NO_RESPONSE) satırları yalnız gösteriliyor; ek bir işlem gerekip gerekmediği ürün kararı.

## Sonraki adım

Lider inceleyip birleştirir. Birleştirme benim tarafımda yapılmadı.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
