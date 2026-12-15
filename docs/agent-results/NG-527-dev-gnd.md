**Hüküm:** GEÇTİ — "İlgili modüller" kartındaki dört link (konsept notu, değerlendirmeler, belgeler, başvuru) artık gerçek `opportunities/<id>/...` sayfalarına gidiyor; TR ve EN'de gerçek tıklamayla 404 yok. PR #593 (base `dev`) tüm 10 CI kontrolünde yeşil, birleştirilmedi.

**Platform:** Web (tüm tarayıcılar). Testler Linux/WSL Ubuntu 24.04 üzerinde koşuldu.

## Ne yapıldı
- Kök neden: `board.tsx` bloğu dört linki `pipeline/<id>/<sayfa>` yoluna yazıyordu; bu rotalar yok, her tıklama "Sayfa Bulunamadı" veriyordu.
- Düzeltme: dört link `getWorkspaceRoute(...)` ile üretiliyor (detay sayfasının modül sekmeleriyle aynı tek kaynak). Konsorsiyum linki (`pipeline/<id>/consortium`) zaten çalışıyordu, değiştirilmedi.
- Kimlik doğrulaması: `opp.id` = `Opportunity.id`. `opportunities/[id]/*` ve `pipeline/[id]` sayfaları aynı kimliği `findFirst({ id, tenantId })` ile arıyor.
- Önkoşul: PR #589 (NG-481) `747410db` ile dev'de birleşik (state MERGED, mergeCommit eşleşiyor).

## Href değişiklik tablosu
| Link | Eski | Yeni |
|---|---|---|
| Konsept notu | `pipeline/<id>/concept-note` (404) | `opportunities/<id>/m2` |
| Değerlendirmeler | `pipeline/<id>/evaluations` (404) | `opportunities/<id>/evaluations` |
| Belgeler | `pipeline/<id>/documents` (404) | `opportunities/<id>/documents` |
| Başvuru | `pipeline/<id>/application` (404) | `opportunities/<id>/application` |
| Konsorsiyum | `pipeline/<id>/consortium` (çalışıyor) | değişmedi |

## Kanıt
- Birim testi `tests/pipeline-related-module-links.test.ts`: 4/4 geçti. Eski `board.tsx` ile çalıştırıldığında "uses the route helper" testi kırıldı (1 failed).
- İzole gate (DB `fabrika_test_ng527`, 127.0.0.1:5527, E2E_PORT=3527), son koşu `GATE_EXIT=0`:
  - Vitest: 780 dosya geçti / 4 atlandı; 10902 test geçti / 76 atlandı.
  - e2e: `pipeline-related-modules-links.spec.ts` "all five module links open a real page" TR ✓ ve EN ✓.
- Pre-push gate push sırasında da geçti (10902 test, e2e tamam), `PUSH_EXIT=0`.
- Push: `git ls-remote origin refs/heads/task/ng-527` → `79b67da70c44d63a22612d7676ec47df7950b63c` (kod commit'i `0f1e0e5b`, ekran görüntüsü commit'i `79b67da7`).
- PR #593: base `dev`, head `79b67da70c44d63a22612d7676ec47df7950b63c`, `mergeStateStatus: CLEAN`, birleştirilmedi.

Son `gh pr checks 593` çıktısı (head `79b67da7`):
```
build-and-test    pass  9m26s
cordis-worker     pass  38s
e2e (1)           pass  11m11s
e2e (2)           pass  21m54s
e2e (3)           pass  21m21s
e2e (4)           pass  17m37s
e2e (heavy)       pass  7m53s
e2e-gate          pass  3s
i18n-audit        pass  38s
lighthouse-a11y   pass  2m17s
```

Ekran görüntüleri (gerçek tıklama, headless Chromium, TR ve EN, beş link):
- `docs/agent-results/NG-527-screenshots/tr-{concept-note,evaluations,documents,application,consortium}.png`
- `docs/agent-results/NG-527-screenshots/en-{concept-note,evaluations,documents,application,consortium}.png`

## Değişen dosyalar
- `src/app/[locale]/(app)/[workspace]/pipeline/board.tsx` (import + dört href)
- `tests/pipeline-related-module-links.test.ts` (yeni, birim)
- `tests/e2e/pipeline-related-modules-links.spec.ts` (yeni, e2e)
- `docs/agent-results/NG-527-screenshots/*.png` (10 dosya)
- `docs/agent-results/NG-527-dev-gnd.md` (bu rapor)

## Riskler
- Worktree'de Windows checkout'un çalıştırma izinleri (100755) kaybolmuştu; yerelde `chmod +x` ile düzeltildi, commit'e girmedi. `core-bare-guard` ve `db:setup` bu yüzden başarısız oluyordu. Aynı sorun başka Windows worktree'lerinde de çıkabilir.
- E2E shard'ları uzun sürdü (en uzun 21m54s); CI süresi bu PR'a özgü değil.
- `expectedTargets` içinde kullanılmayan bir `path` alanı kaldı (zararsız, temizlenebilir).

## Açık sorular
- Rapor dosyası bu commit'e girdiği için dal başı değişir; son head'in yeniden CI'dan geçmesi gerekebilir (aşağıda not).

## Sonraki adım
- Bu rapor commit'i push edildikten sonra son head SHA ile CI yeniden izlenir; PR birleştirme kararı insana aittir.
- İzole konteyner `ng527-pg` (5527) ancak son push bittikten sonra kaldırılacak.
