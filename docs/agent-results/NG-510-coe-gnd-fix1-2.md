# NG-510 fix1 kapanış (fix1-2)

**Hüküm:** Kapanış tamam. PR #580 tüm check'leri yeşil (ham çıktı aşağıda). Yetim süreç kapatıldı. Birleştirme yapılmadı; delta incelemeye bırakıldı.

## Ne yapıldı

1. **PR #580 check'leri izlendi.** Tüm check'ler `pass`. Kırmızı/flake yoktu, yeniden koşuya gerek kalmadı.
2. **Yetim süreç kapatıldı.** `.ng510-sim/reserve-then-hang.ts` (tsx) süreçleri bulundu ve `kill` ile durduruldu.
3. **Bu rapor yazıldı.** Birleştirme yapılmadı (lider delta incelemesi bekleniyor).

## Kanıt (ham çıktı)

### 1. PR #580 check tablosu (`gh pr checks 580`)

```
build-and-test	pass	8m56s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148507663842
cordis-worker	pass	43s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148507664451
e2e (1)	pass	14m7s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148514217205
e2e (2)	pass	22m9s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148514217189
e2e (3)	pass	20m35s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148514217036
e2e (4)	pass	22m48s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148514216966
e2e (heavy)	pass	6m36s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148514217191
e2e-gate	pass	9s	https://github.com/yaslan/nexagrant/actions/runs/48361132755/job/148530705747
i18n-audit	pass	36s	https://github.com/yaslan/nexagrant/actions/runs/48361132725/job/148507664364
lighthouse-a11y	pass	2m46s	https://github.com/yaslan/nexagrant/actions/runs/48361132822/job/148507664016
```

PR durumu (`gh pr view 580`):

```
{"headRefName":"task/ng-510","headRefOid":"975bef77e8f2f657fc678ef7bd72ab26075d0ff1","mergeable":"MERGEABLE","number":580,"state":"OPEN"}
```

### 2. Son commit

```
975bef77 Merge remote-tracking branch 'origin/dev' into task/ng-510
f1aec527 feat(email): NG-502 HMAC opt-out target and FirstContact purge (dev sync) (#583)
994a1184 docs(agent-results): NG-510 fix1 result (B-1, O-1, O-3, O-5 closed; O-2/O-4 out of scope)
```

PR başı `975bef77`, dal `task/ng-510` ile aynı.

### 3. Yetim süreç kapatıldı

Kapatmadan önce (`ps -eo pid,etimes,args`, çalışma süresi ~34819 sn ≈ 9,7 saat):

```
363653   34819 sh -c 'tsx' .ng510-sim/reserve-then-hang.ts
363654   34819 node .../node_modules/.bin/../tsx/dist/cli.mjs .ng510-sim/reserve-then-hang.ts
363671   34818 node --require .../tsx/dist/preflight.cjs --import file:///.../tsx/dist/loader.mjs .ng510-sim/reserve-then-hang.ts
```

Kill: `kill 363653 363654 363671`. Sonrası (`ps -eo pid,etimes,args | grep -E "reserve-then-hang|tsx"`):

```
yetim süreç yok
```

Not: Kill komutundan önceki `ps -o ... -p <pid>` denemesi sözdizimi hatası verdi (üç hata satırı). Süreçlerin öldüğü, ikinci `ps` taramasında boş dönmesiyle doğrulandı.

### 4. `.ng510-sim/` commit durumu

- `ls -la .ng510-sim` → `No such file or directory`. Dizin worktree'de yok.
- `git ls-files .ng510-sim | wc -l` → `0`. Hiçbir dosya izlenmiyor.
- `git check-ignore` boş döndü. Dizin olmadığı için ignore kuralı gerekmedi.
- Süreç, silinmiş bir dosyanın çalıştırılmasından kalmış olabilir. Kökü araştırılmadı.

## Değişen dosyalar

Bu kapanışta kod değişmedi. Yalnız bu rapor dosyası eklendi:

- `docs/agent-results/NG-510-coe-gnd-fix1-2.md` (yeni)

## Platform beyanı

- Koşulan platform: **Linux (WSL2, `6.18.58.1-microsoft-standard-WSL2`)**.
- Süreç öldürme ve `ps` kontrolü Linux'ta yapıldı. Mac/Windows'ta koşulmadı, koşulamadı: süreç yönetimi bu iş için platforma bağlı değil, rapor yalnız gh/ps çıktısına dayanıyor.
- Kodda platforma bağlı yol yok (sunucu kodu).

## Riskler

- Yetim sürecin **kökü** (hangi oturumdan başlatıldığı, neden 9,7 saat asılı kaldığı) doğrulanmadı. Dizin artık yok.
- PR #580 henüz birleştirilmedi. Check'ler yeşil ama delta incelemesi sonrası değişiklik gelirse check'ler yeniden koşulmalı.

## Açık sorular

- Sonuç dosyası yolu iki farklı yazıldı: görev gövdesi `docs/agent-results/NG-510-coe-gnd-fix1-2.md` (proje reposu), kart köprüsü ise `D:\agentdesk\docs\agent-results\NG-510-coe-gnd-fix1.md` diyor. Mevcut `fix1.md` dalda zaten var (994a1184) ve kanıt dosyaları bir kez yazıldığı için `-2` ile ayrı dosya açıldı. Yanlışsa lider yönlendirsin.

## Sonraki adım

- Lider PR #580 delta incelemesini yapsın; birleştirme lider kararı.
