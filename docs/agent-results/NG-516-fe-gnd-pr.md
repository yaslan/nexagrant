# NG-516 — PR birleştirme (sunucu dalı + UI dalı + dev)

**Hüküm:** Kısmen tamam — birleştirme ve yerel doğrulama yapıldı; push sonucu ve PR numarası aşağıda, son durum ayrı kayıtta.

**Platform beyanı:** Linux (WSL Ubuntu 24.04). Kod platforma bağlı değil.

## Ne yapıldı
1. Ön kontrol: `/home/aslan/alan/FONBRIDGE-ng516` HEAD 3c12189c, çalışma ağacı temiz, `next` süreci yoktu.
2. `git merge --no-ff task/ng-516-ui` → `8d2d7659`. Çakışma YOK (otomatik birleşti: messages/en.json, messages/tr.json).
3. `git merge --no-ff origin/dev` (dev = 5741aa24) → `f3ec23d8`. Çakışma YOK (otomatik birleşti: docs/DATA_MODEL.md, messages/*.json).
4. `pnpm db:generate` (dev şema değişikliği sonrası Prisma client yenilendi; typecheck bu olmadan kırmızıydı).

## Doğrulama (yerel)
- `pnpm lint` → rc=0
- `pnpm typecheck` → rc=0 (db:generate sonrası)
- Vitest hedefli (11 dosya, 85 test, rc=0): `src/modules/m18/server/lead-contact-hide.test.ts`, `tests/lead-contact/` (canlı DB testleri dahil), `tests/jobs-schedule.test.ts`, `tests/modules/m18/intake.test.ts`, `tests/where-guard-src.test.ts`
- Playwright `tests/e2e/ng-516-hide-lead-contact.spec.ts` (E2E_PORT=3516, kendi başlattığım sunucu): 3/3 geçti
  - tenant owner: onay diyaloğuyla gizleme
  - tenant admin: düğme görünür, gizleyebilir
  - pipeline manager: düğme görünmez

## Açık / kayda değer
- Pnpm e2e betiği dosya filtresini yok saydı; tam paket başladı ve 550 sn sonra kesildi. Gerçek NG-516 koşusu yalnız spec ile yapıldı.
- Dev birleşmesi ile gelen yeni dosyaların bir kısmı kip `100755` (çalıştırılabilir) olarak eklendi (ör. `src/lib/email/first-contact.ts`). Kod işlevini etkilemez; ayrıca temizlenebilir.

## Bekleyen
- Push (tam gate, izole DB `fabrika_test_ng516`), PR, CI — aşağıdaki güncellemede.
