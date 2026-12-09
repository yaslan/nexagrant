hüküm: EKSİK — canlı DeepL kanıtı tamamlanamadı (anahtar okuma izni engeli; kod tarafı bu raporun kapsamı dışında, önceki commit'lerde)
tip: runtime (canlı kanıt)
platform: Linux (WSL Ubuntu-24.04). Dev sunucusu yalnız WSL'de kaldırıldı; Windows tarafında pnpm, node_modules'ü okuyamadığı için (EISDIR) koşulamadı. DeepL/çeviri kodunda platforma bağlı yol yok (src/lib/translation.ts saf HTTP + fetch).

# NG-493 — be-gnd canlı kanıt raporu (DeepL Türkçe çeviri)

Kart: TASK-MXDOZVTCSBB1L · Dal: task/ng-493 · Worktree: `/home/aslan/alan/FONBRIDGE-ng493` (HEAD bf6a7fa7)
Test verisi: yalnız izole DB `fabrika_test_ng493`. Canlı veri yok.

## Ne yapıldı

1. Worktree ve izole DB doğrulandı. `ng493-pg` konteyneri `127.0.0.1:56493` üzerinde, veritabanı `fabrika_test_ng493`.
2. Bağımlılıklar WSL içinde `pnpm install --frozen-lockfile` ile kuruldu (`Lockfile is up to date`). Windows tarafındaki `pnpm dev` `node_modules` symlink'lerinde EISDIR verdi; bu yüzden Next doğrudan `./node_modules/.bin/next dev -p 3593` ile başlatıldı.
3. Dev sunucusu 3593'te kalktı, `/tr` `HTTP 200` döndürdü. Sonra bu oturumun başlattığı sunucu kapatıldı; port 3593 kapalı.
4. İzole DB'de 500+ karakterli çağrı arandı. Sonuç aşağıda. Test verisi eklenmedi.

## Kanıt (ham çıktı)

DB durumu (izole `fabrika_test_ng493`):

```
topics | over500 | empty
  20   |    0    |  20
calls: 20
```

Tüm 20 konunun `description` alanı boş. 500+ karakterli kayıt yok.

Dev sunucu logu (kısa):

```
▲ Next.js 16.4.5 (Turbopack)
- Local:         http://localhost:3593
✓ Ready in 190ms
```

`/tr` → `HTTP 200`.

## Yapılamayanlar (bloke)

- **Anahtar okuma izni:** `.env` dosyası harness izin kuralıyla okumaya kapalı (`grep` engellendi). Bu yüzden anahtarın varlığı doğrulanamadı; anahtar değeri de hiçbir yerde yazdırılmadı. İzin kuralını aşacak yol (node `--env-file`, dolaylı okuma) kullanılmadı.
- **DeepL usage önce/sonra ölçümü (adım 4):** Usage uç noktası anahtar gerektiriyor, anahtar okunamadığı için sayı yok. Karakter sayısı rapora yazılamadı.
- **Sağlayıcı log satırı (anahtarsız):** Çeviri yolu `/api/cagrilar` üzerinden çalışıyor ve oturum + NexaGrant plan kapısı istiyor (`requireTenantApi`, `ngGateResponse`). İzole DB'de demo kullanıcı/oturum yok; demo girişi `DEMO_LOGIN_ENABLED` bayrağı ve `.env`'deki `AUTH_SECRET` gerektiriyor. Bu olmadan DeepL'in çağrıldığını gösteren canlı log satırı alınamadı.
- **Ekran görüntüsü ve `update_task attachments`:** Yukarıdaki nedenlerle ekran görüntüsü alınmadı, kartlara iliştirilmedi.
- **Özet ve "devamı İngilizce" notu:** Çeviri SEDIA'dan canlı gelen liste sonuçları üzerinde çalışıyor (DB konusu değil). 500+ karakterli bir SEDIA çağrısı bulunup `/cagrilar` sayfasında Türkçe görülmedi.

## Değişen dosyalar

- `docs/agent-results/NG-493-be-gnd-evidence.md` (bu rapor). Kod değişikliği yok.

Ayrıca ağaçta bu oturumdan bağımsız `.claude/`, `.gemini/`, `.qwen/` altında mod-only (`Function not implemented`) farkları var. İçerik farkı yok. Ağacın `git status --short` ile tamamen boş olması bu yüzden şu an mümkün değil; bu farklara dokunmadım.

## Riskler

- DeepL kodunun gerçek servis davranışı (456/429/5xx yolları, parçalı çeviri) canlı olarak doğrulanmadı; yalnız birim testleriyle ve kodla. Önceki commit'lerdeki testler bu oturumda yeniden koşulmadı.
- Dev sunucusu Windows'ta değil WSL'de çalışıyor. Windows'ta `node_modules` yeniden kurulmadan koşmaz.

## Açık sorular

1. Anahtarın dolu olduğunu ve usage önce/sonra sayısını kim doğrulayacak? Ben `.env`'i okuyamıyorum. Usage sayılarını lider ya da patron verebilir.
2. Demo oturumu için izole DB'de `DEMO_LOGIN_ENABLED` ve bir demo kullanıcı kurulsun mu, yoksa lider kendi test oturumunu mu kullanacak?
3. Lider, kanıt için SEDIA'dan canlı 500+ karakterli bir çağrı seçmemi mi istiyor, yoksa izole DB'ye test konusu mu eklensin? İkincisi bu çağrı listesine düşmez (liste SEDIA'dan gelir).

## Sonraki adım

- Anahtar izni verilirse (ya da lider usage sayılarını ve bir oturum açmış test kullanıcısını sağlarsa): `pnpm dev -p 3593` (WSL), giriş, `/cagrilar`'da 500+ karakterli çağrı, ekran görüntüsü, log satırı, usage ölçümü, sonra kapatma.
- Kart şu an `review`'da; "Anahtar girildikten sonra Türkçe ekran kanıtı" DoD maddesi işaretlenmedi.
