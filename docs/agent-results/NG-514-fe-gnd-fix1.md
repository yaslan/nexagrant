Hüküm: İNCELEMEYE HAZIR — PR #571 inceleme bulguları B1 ve B2 kapatıldı; kod değişmedi, birleştirme yapılmadı.

# NG-514 #fix1 — PR #571 inceleme düzeltmesi

Kart: TASK-MXEUPVUYJTJVK · Dal: `task/ng-514` · İnceleme: `REVIEW-NG514-crw-gnd.md` (hüküm: DEĞİŞİKLİK İSTE)
Ayrıntılı kanıt (ham çıktılar, tam `Location` satırı, lint/typecheck): `docs/agent-results/NG-514-fe-gnd.md`

## Bulgular ve kapanış

| Bulgu | Sonuç | Kanıt |
|---|---|---|
| B1 — yazar raporu PR dalında yok | Kapandı. `docs/agent-results/NG-514-fe-gnd.md` dal üzerine commit'lendi; en üstte `Hüküm:` var. | `NG-514-fe-gnd.md` |
| B2 — `prompt` eklenince varsayılan Google parametreleri düşüyor mu | Kapandı. Gerçek 302 `Location`: `response_type=code`, `scope=openid+profile+email`, `code_challenge` + `S256` `prompt=select_account` ile birlikte. `access_type` yok (Auth.js Google için göndermiyor; eklenmedi). | `NG-514-fe-gnd.md` §2 |
| O1 — test 2 koruma testi | Not: fail→pass kanıtı test 1'dir. Test 1 eski kodda gerçekten kırmızı (`expected undefined to be 'select_account'`). | `NG-514-fe-gnd.md` §1 |
| O2 — `prompt=consent` → `select_account` | Bilgi: refresh token kullanımı yok, bugün etki yok. Gelecekte dikkat. | Risk bölümü |
| O3 — davet kabulü `email_mismatch` | Bilgi: beklenen güvenlik davranışı; mesaj UX'i ayrı iş. | Risk bölümü |

## Doğrulama özeti

- Fail→pass: test 1 eski `auth.ts` ile `rc=1`, düzeltmeyle 41/41 yeşil (`rc=0`).
- Yerel gerçek sunucu `Location` ölçümü: `prompt=select_account` VAR, ana OAuth parametreleri korunmuş.
- `pnpm lint` rc=0, `pnpm typecheck` rc=0.
- `auth.ts` HEAD ile aynı (`git diff HEAD --stat` boş); kod değişikliği yok.

## Değişen dosyalar

- `docs/agent-results/NG-514-fe-gnd.md` (üzerine yazıldı)
- `docs/agent-results/NG-514-fe-gnd-fix1.md` (bu dosya)

## Platform beyanı

- Web (tarayıcıdan bağımsız). Doğrulama Windows ana makinede WSL2 Ubuntu 24.04 içinde. macOS koşulamadı (makine yok); platforma bağlı kod yolu yok.
