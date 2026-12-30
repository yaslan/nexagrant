# NG-667 yeniden ölçüm (coe-gnd-2)

## Hüküm

**Hedefler TUTTU** (yalnız Linux/WSL'de, derlenmiş üretim sunucusunda, izole DB'de ölçüldü):

- 50 eşzamanlı, 3 tur: 0 hata (150/150 × 200), ortanca 614–883 ms → hedef "0 hata ve ortanca < 2 sn" **karşılandı**.
- 300 eşzamanlı, 3 tur: 0 adet 500 / 401 / socket hatası (900/900 × 200) → hedef **karşılandı**.
- 450 eşzamanlı, 1 tur: 400 × 200 + 50 × 503 (tamamı `Retry-After` ile). 503 ayrı sayıldı; 500/401/socket = 0.

Eski ölçümde (29.12) bu hedefler tutmamıştı. Kod değiştirilmedi; ölçüm sırasında kod optimize edilmedi.

## Eski ölçümle yan yana (29.12 → bu tur)

| Ölçüt | 29.12 (eski) | Bu tur (coe-gnd-2) |
|---|---|---|
| 50 eş. | 44 × 500 + 6 × 200 | 50 × 200 (3 tur, 0 hata) |
| 50 eş. ortanca (200'ler) | 3270 ms | 883 / 614 / 638 ms |
| 300 eş. | 262–296 × 401 hata | 300 × 200 (3 tur, 0 hata) |
| 300 eş. ortanca | — | 3219 / 3090 / 2980 ms |
| 450 eş. | socket hatası, sunucu düştü | 400 × 200 + 50 × 503 (Retry-After var), socket 0, sunucu ayakta |
| 503 sayısı | 0 | 50 (yalnız 450 turunda) |
| pg bağlantısı (uygulama başına en yüksek) | max_connections=100'e dayandı | fabrika-system 10, (none) 10, psql 1 → toplam ≤ 21 |
| `/api/health` gecikmesi (en yüksek) | — | 69 ms |
| RSS | 341 → 2273 MB | 264 → 1418 MB (3 × 300 turu boyunca büyüdü, 450 turunda 1300 MB'a indi) |

Eski raporun kök nedeni (max_connections=100 + süreç başına birden çok pool) bu koşuda **yeniden üretilmedi**: bağlantı sayısı 21'de kaldı.

## Ham çıktı yolları (WSL)

Hepsi `/home/aslan/ng667-olcum-run/` altında:

- `out-main/c50-r1.json`, `c50-r2.json`, `c50-r3.json`, `c300-r1.json`, `c300-r2.json`, `c300-r3.json`, `c450-r1.json` — tur başına özet + istek sonuçları
- `measure.log` — sürücü çıktısı (`MEASURE_RC=0`)
- `run-context.txt` — sunucu PID'i, başlangıç/bitiş yük ortalaması (loadavg), çalışan süreç sayısı
- `out-abort/abort-probe.json`, `abort-probe.log` — istemci kopma (Ö-3) denemesi (`ABORT_RC=0`)
- `server.log`, `server-start3.log` — sunucu günlüğü (8 satır; hata/çökme satırı yok)
- `build2.log` — yeniden derleme (`BUILD2_RC=0`)
- `summarize.py` — yukarıdaki özeti üreten betik

## Kanıt: ham özet satırları (out-main, `summarize.py` çıktısı)

```
c300-r1 c=300 200=300 503=0(ra=0) 401=0 500=0 socket=0 med=3219 max=4304 rss 462->832 health_med=3 max=58 pg={"fabrika-system": 10, "(none)": 10, "psql": 1}
c300-r2 c=300 200=300 503=0(ra=0) 401=0 500=0 socket=0 med=3090 max=4219 rss 832->956 health_med=4 max=26 pg={"(none)": 10, "psql": 1, "fabrika-system": 10}
c300-r3 c=300 200=300 503=0(ra=0) 401=0 500=0 socket=0 med=2980 max=4102 rss 956->1418 health_med=4 max=20 pg={"(none)": 10, "psql": 1, "fabrika-system": 10}
c450-r1 c=450 200=400 503=50(ra=50) 401=0 500=0 socket=0 med=4499 max=6195 rss 1418->1300 health_med=3 max=62 pg={"(none)": 10, "psql": 1, "fabrika-system": 10}
c50-r1  c=50  200=50  503=0(ra=0) 401=0 500=0 socket=0 med=883 max=1113 rss 264->453 health_med=7 max=69 pg={"(none)": 10, "psql": 1, "fabrika-system": 10}
c50-r2  c=50  200=50  503=0(ra=0) 401=0 500=0 socket=0 med=614 max=854 rss 453->457 health_med=4 max=6 pg={"fabrika-system": 10, "(none)": 10, "psql": 1}
c50-r3  c=50  200=50  503=0(ra=0) 401=0 500=0 socket=0 med=638 max=858 rss 457->462 health_med=3 max=7 pg={"fabrika-system": 10, "(none)": 10, "psql": 1}
server.log lines=8 error-like=0
abort A: probe 200 2263 ms | B: probe 200 1375 ms | B outcomes: 200 × ABORTED_OR_ERR
```

## Ö-6 ve diğer kontroller (dürüst durum)

- **Tek kuyruk örneği (Ö-6):** Davranışsal kanıt var: 450 eşzamanlı istekte tam 400 kabul, 50 reddi (503 + `Retry-After`); bu, tek bir `MAX_PENDING = 400` kuyruğu ile tutarlı. **Statik kanıt yok:** derlenmiş parçalarda `>=400` sabiti aramak 0 eşleşme verdi (minify edildiği için aramanın kendisi yetersiz); bu yüzden "statik olarak doğrulandı" denmiyor.
- **İstemci kopması (Ö-3):** Tek örnek: 200 isteğin hepsi kopartıldı, sonda 1375 ms; kopartma yokken sonda 2263 ms. Fark yönü skip'i düşündürüyor ama **tek deneme**, gürültülü; kesin kanıt sayılmaz. Tekrar ölçüm gerekir.
- **Bellek payı (memo):** Yapılmadı. Yalnızca RSS eğrisi var (yukarıdaki tablo).

## Ne yapılmadı

- mac ve Windows ölçülmedi (yalnız Linux/WSL).
- Ö-3 kopma testi tek örnek; üç tekrar yapılmadı.
- Ö-6 statik doğrulama başarılı değil (yukarıda).
- Memo bellek payı ölçülmedi.
- `results:index` çalıştırılmadı (bu depoda yok).
- Push, PR, merge, gate yapılmadı.
- Canlı, main ve paylaşılan `fabrika` DB (5433) dokunulmadı.

## Sapmalar ve ilk koşunun kaybı

1. **Geçici manifest değişikliği:** `src/modules/m0/manifest.ts` satır 25 `statusBadge: 'soon'` → `'beta'` (`soon` → 403 `COMING_SOON` veriyordu). Ölçüm sonrası `git checkout -- src/modules/m0/manifest.ts` ile geri alındı; geri alma sonrası satır `'soon'`'a döndü (doğrulandı). **Üretimde M0 hâlâ "Yakında"; ölçüm bu kapı açılmış bir build ile yapıldı.**
2. **Fikstür:** 1064 OPEN teklif kuruldu; `db:seed` 20 demo teklif daha ekledi. Puanlanan açık çağrı = 1064 (`openCalls=1064`, `total=1064`) olacak şekilde 20 demo teklif geçici olarak kapatılıp tekrar açıldı. Toplam OPEN satır sayısı 1084; 20 demo teklifin teslim tarihi geçmiş olduğu için puanlanmıyor.
3. **İlk tam koşunun ham dosyaları kayboldu:** 12:05'teki ilk koşunun ham JSON dosyalarını benim `run-all.sh` betiğim (`rm -rf out-main`) sildi. Bu koşunun tur satırları ortamda görüldü ve son koşuyla aynı çıktı; raporda sayılan sayılar **12:10 koşusundan** (`run-context.txt`: `server_pid=3798257`).
4. Sunucu `node server.js` ile (standalone) başlatıldı, `next start` `output: standalone` nedeniyle reddetti.
5. Başlangıçta `NEXT_PUBLIC_APP_URL` loopback uyarısı çıktı (`[app-url] ... loopback (localhost) address in production`). Ölçümü etkilemedi, ama üretim yapılandırmasında düzeltilmesi gerekir.
6. Giriş için JWT çerezleri üretildi (`cookies.json`, chmod 600); çerez değerleri bu rapora yazılmadı.

## Platform beyanı

Ölçüm yalnız **Linux (WSL2, Ubuntu-24.04)** üzerinde yapıldı. mac ve Windows koşulmadı; bu raporun sonuçları yalnız Linux/WSL için geçerlidir.

## Açık sorular / riskler

- **Bellek büyümesi:** RSS 264 MB'dan 1418 MB'a çıktı (3 × 300 turu), turlar arasında tam geri dönmedi. 450 turundan sonra 1300 MB. Tutmayan bir bellek sızıntısı olabilir; ayrı incelenmeli.
- **M0 hâlâ "Yakında":** ürün kapısı açılmadan üretim trafiğine bu koşullar uygulanamaz.
- Ö-3 ve Ö-6 için tekrarlı ölçüm gerekiyor.

## Sonraki adım (öneri)

1. Kodu değiştirmeden Ö-3 kopma testini 3 kez tekrarlayın (fark tutarlıysa skip kanıtlanır).
2. Bellek eğrisini uzun süreli (ör. 10 tur 300 eşzamanlı) koşuda izleyin; büyüme doğrusal ise sızıntı incelemesi açın.
3. M0 kapısının açılması bir ürün kararıdır; bu rapor onu önermiyor, yalnızca ölçümü belgeliyor.

## Sonuç

Hedefler tutuldu. Kod değişmedi. Geçici manifest değişikliği geri alındı, kendi sunucum durduruldu. İzole konteyner `ng667olcum-pg` (5768) bırakıldı; eski `ng667-pg` (5767) dokunulmadı.

DONE:st1
