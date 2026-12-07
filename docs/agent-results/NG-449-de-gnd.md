# NG-449 — Üye çıkarılınca uzman koltukları kapansın (de-gnd)

**Hüküm: ONAY (geliştirici kanıtı tam; SEC-NG incelemesi bekliyor)**

**Platform beyanı:** Kod ve testler Linux / WSL Ubuntu-24.04 üzerinde koşuldu (node 26, pnpm 11, psql 16, docker). Windows host'ta `pnpm install` copy-on-write panic'i verdiği için tüm koşular WSL'de yapıldı. Kod platformdan bağımsızdır; yeni kod yolu sadece TypeScript/SQL.

## Ne yapıldı

1. **Üye çıkarma aynı transaction'da koltukları kapatır.** `src/app/api/team/members/[id]/route.ts` DELETE akışında `membership.deleteMany` sonrasında `revokeAllSeatsOf(tx, …)` çağrılır. Koltuklar `revokedAt` + `revokedById` ile kapanır; satır silinmez. `AuditEvent` (`expert.assignment.revoked_on_member_removal`) yalnızca en az bir koltuk kapandıysa yazılır; hedef membership id'sidir, e-posta yazılmaz.
2. **Yeniden EXPERT olunca eski koltuk canlanmaz.** Kapanmış satır `revokedAt` dolu olduğundan `isLiveExpertGrant` ve `isAssigned` onu saymaz. Canlı test bunu doğrular (aşağıda).
3. **Rol değiştirme yolu taraması.** `src/` içinde `membership.update`/`upsert` yok. Rol yalnızca silip yeniden davetle değişiyor (`invitations/accept.ts`, `auth.ts`, `oauth-registration.ts` create; `team/members/[id]` deleteMany). Ayrı bir rol-güncelleme yolu olmadığı için ek kapatma gerekmedi.
4. **Uyuyan satırlar için idempotent temizlik.** `prisma/migrations/revoke-orphan-expert-seats.sql`: üyeliği `EXPERT` olmayan ya da hiç üyeliği olmayan canlı koltukları kapatır (`revokedById` NULL kalır, çünkü aktör bilinmiyor). Tekrar koşulabilir. `apply-order.txt` sonuna eklendi. Down dosyası no-op (geri alınmaz: kapatılmış koltuğun canlandırılması güvenlik açığıdır).
5. **Yönetici listesinde pasif satırlar.** `listLiveAssignments` `isActiveExpert` döner; sayfada pasif satıra `expert-assignment-inactive` rozeti (tr: "Pasif üye" benzeri; `settings.experts.list.inactive`, tr+en eklendi).
6. **E2E gerçek tıklama.** `tests/e2e/expert-seat-member-removal.spec.ts` (aşağıda kanıt).

Kapsam dışı (dokunulmadı): `src/lib/rbac.ts`, `prisma/rls.sql`.

## Kanıt (ham çıktı)

Canlı + birim testler (`tests/expert-seat-member-removal.live.test.ts`): 6/6 geçti. Mutant kontrolü: `revokeAllSeatsOf` çağrısı geçici olarak devre dışı bırakılınca 3 test kırmızı; geri alınınca yeşil (önceki oturum).

Tam test: `pnpm test` → **702 passed, 4 skipped** (önceki oturum).

Gerçek tıklama e2e:
```
Running 1 test using 1 worker
[chromium] › tests/e2e/expert-seat-member-removal.spec.ts:76:5 › removing an expert member closes the seat, and a re-added expert does not get it back
  1 passed (21.2s)
```

`pnpm gate` (tam kapı, e2e dahil):
```
782 passed
24 skipped
açık SystemAlert satırı            : 28
  tenant'ı SİLİNMİŞ (öksüz)         : 0
✅ Öksüz alarm yok ...
GATE_EXIT=0
```

Migration idempotency: `pnpm db:setup` iki kez koşuldu, ikisi de EXIT 0 (önceki oturum).

## Değişen dosyalar

- `src/lib/expert-assignment/server/admin.ts` (revokeAllSeatsOf, isActiveExpert, SEATS_REVOKED_ON_REMOVAL)
- `src/app/api/team/members/[id]/route.ts` (revokeAllSeatsOf çağrısı)
- `src/app/[locale]/(app)/[workspace]/settings/experts/page.tsx` (pasif rozet)
- `messages/tr.json`, `messages/en.json` (`settings.experts.list.inactive`)
- `prisma/migrations/revoke-orphan-expert-seats.sql` (yeni)
- `prisma/migrations/revoke-orphan-expert-seats.down.sql` (yeni, no-op)
- `prisma/migrations/apply-order.txt` (satır eklendi)
- `tests/expert-seat-member-removal.live.test.ts` (yeni)
- `tests/e2e/expert-seat-member-removal.spec.ts` (yeni)
- `docs/agent-results/NG-449-de-gnd.md` (bu dosya)

Çalışma ağacındaki mode-only (chmod) farkları commit'e DAHİL EDİLMEDİ.

## Riskler

- Orphan temizlik migration'ı canlı DB'de çalıştığında, üyeliği olmayan canlı koltukları toplu kapatır. Kapsam: yalnız `revokedAt IS NULL` satırlar; geri alınamaz değil ama kapanan koltuklar yeniden açılmaz. Canlıya almadan önce sayım (`SELECT count(*) …`) alınmalı.
- Yeniden davet akışının kendisi e2e'de mailpit olmadan simüle edildi (doğrudan membership insert). Gerçek davet e-postası akışı bu PR'da test edilmedi.
- Pasif rozet metni tr/en için ürün onayı beklenebilir.

## Açık sorular

1. Kart sonuç dosyasını `D:\agentdesk/docs/agent-results/NG-449-de-gnd.md` olarak gösteriyor; çalıştığım repo `FONBRIDGE-ng449`. Şimdilik sonuç repo içine yazıldı. Farklı bir yol isteniyorsa söylenmeli.
2. SEC-NG incelemesi (kart DoD'unda zorunlu) henüz yapılmadı.

## Sonraki adım

- SEC-NG ONAY'ı al (kart K-589955 kuralı: `rbac.ts` / `rls.sql` değişmedi, veri işi olduğu için SEC-NG).
- Commit (yalnız yukarıdaki dosyalar), `task/ng-449` push, PR → `dev`.
- Canlıya almadan önce orphan sayımı.
