# NG-61 be-gnd — e2e kanıtı, ek kayıt (-2)

Bu dosya `NG-61-be-gnd-e2e.md` raporunun (commit `b03aafde`) **eki**dir. Ana rapor değiştirilmedi; kanıt dosyasının üzerine yazma kuralı gereği düzeltme ayrı dosyada.

## Temizlik (§6 için gerçek çıktı)

Komut: `docker rm -f ng61e2e-pg`
Çıktı: `ng61e2e-pg`

Doğrulama: `docker ps -a --filter name=ng61e2e-pg --format "{{.Names}}" | grep -c ng61e2e-pg` → `0` (konteyner listede yok).

Başka konteynerlere dokunulmadı.

## Hüküm

Ana raporun hükmü geçerli: **KANITLANDI** (spec 3/3 geçti; atanmamış çağrı 404; listede yalnız atanmış çağrı).
