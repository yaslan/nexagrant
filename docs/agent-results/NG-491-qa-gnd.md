hüküm: ONAY — `deploy/vps/RUNBOOK.md` ve `docs/RELEASE_CHECKLIST.md` artık canlı veritabanını DB-2 (`fonbridge-postgres`) olarak anlatıyor; DB-1 (Supabase) yalnız tarihçe. Açık patron kararları (K5 TLS, K14 yedek) belgede açık bırakıldı.
platform: dokümantasyon (platform-bağımsız). Komutlar Windows ana makinede, izole `pgvector/pgvector:pg16` konteynerine karşı koşturuldu; VPS'e bağlanılmadı, canlıya dokunulmadı.

# NG-491 — DB-2 gerçeğine göre RUNBOOK ve RELEASE_CHECKLIST

**Kart:** TASK-MXDMGPLR8W66S · **Dal:** `task/ng-491` (origin/dev 14bcd8e1 üzerinde) · **Commit:** `e202f495` (yalnız iki dosya, PUSH YOK)

## Ne yapıldı

- RUNBOOK §0, §1, §2, §4-A, §4-C, §5, §6, §8, §10 ve RELEASE_CHECKLIST §0, §1.2, §2.1, §3.1 (adım 1, 2b, 4(i), (iii), 5), §3.3, §4.1, §5.3 DB-2'ye göre güncellendi.
- Eklenenler: worker ve clamav ilk kalkışta cron kapalı (cron açmak ayrı ✋ onay); `/api/health` commit kontrolü (NG-488 öncesi `docker inspect` ile); R2 yokken yerel `pg_dump` + sunucu dışı kopya yolu.
- DB-1 anlatımları silinmedi; "tarihçe" olarak işaretlendi. K13 "kapandı (tarihçe)" oldu; K5 ve K14 DB-2 için açık karar olarak yeniden yazıldı.
- Kod, compose ve `ops.sh` değiştirilmedi.

## Kanıt

**1. Commit kapsamı** (`git show --stat HEAD`):
```
 deploy/vps/RUNBOOK.md     | 147 ++++++++++++++++++++++++++++------------------
 docs/RELEASE_CHECKLIST.md |  27 +++++----
 2 files changed, 106 insertions(+), 68 deletions(-)
```
Worktree'deki diğer `M` işaretleri (betikler, `docs/agent-results/*` alt klasörleri) bu göreve ait değil; commit'e alınmadı.

**2. Gerçek kontrolleri (repo):**
- `docker-compose.prod.yml`: `fonbridge-postgres`, `pgvector/pgvector:pg16`, `profiles: ["db"]`, `127.0.0.1:${PG_HOST_PORT:-5432}:5432`, `POSTGRES_USER/DB: fabrika`, `healthcheck: pg_isready` → dokümandaki `docker ps` ve healthy iddiası doğru.
- `Dockerfile:45,70`: `LABEL org.opencontainers.image.revision=$GIT_REVISION` → dokümandaki `docker inspect ... revision` kontrolü geçerli.
- `src/app/api/health/route.ts`: yalnız `{"status":"ok"}` → commit alanı NG-488 birleşene kadar yok; doküman bunu böyle yazıyor.
- `deploy/vps/backup-to-r2.sh:33-34`: `R2_ACCOUNT_ID` ve `R2_BACKUP_BUCKET` zorunlu (`:?`) → R2 yoksa betik çalışmaz; "R2 yok yolu" bu yüzden belgelendi.

**3. Yedek komutları gerçek Postgres'e karşı (PostgreSQL 16.16, izole konteyner `ng491-pg`, port 56401):**
```
$ pg_dump --format=custom --no-owner --file .../fonbridge.dump "$BACKUP_DATABASE_URL"
ok: dump okunuyor
aeb6fd4dcefa2bb30bd4f46917afe3a69d9c3caafb8dcda65982e7f705c65001  .../fonbridge.dump
215; 1259 16390 TABLE public t_backup_probe fabrika
$ (dump'ın ilk 200 baytı) pg_restore --list
broken dump rejected rc=1
good dump accepted
```
Sonuç: RUNBOOK §8 içindeki "bozuk dökümü yakalar" iddiası kanıtlandı.

**4. Kalan DB-1 ifadeleri:** `grep -i supabase` çıktısındaki her satır artık "tarihçe", "DB-1 döneminde" ya da "DB-2'de yok" ile etiketli (RUNBOOK 10, 48–54, 105, 192–193, 539; RELEASE_CHECKLIST 18, 64, 158, 163, 178, 182). Aktif DB-1 komutu kalmadı.

**5. Hook ve izole DB:**
- `githooks/pre-push` mevcut ve çalıştırılabilir (`-rwxr-xr-x`); `core.hooksPath = githooks` ayarlı → kanca yolu hazır.
- Port: 56400–56499 içinde 56400 başka işte (`ng477-pg`); 56401 seçildi, konteyner `ng491-pg` oluşturuldu ve `docker rm -f` ile kaldırıldı.

## Koşulmayanlar (dürüst kapsam)

- `pnpm install` + `pnpm db:setup` (tam izole DB kurulumu) koşulmadı: değişiklik yalnız doküman; ilgili kod ve şema değişmedi. Gate (`pnpm gate`) koşulmadı.
- VPS'te `docker ps`, `docker inspect`, `ops.sh diff`, `backup-to-r2.sh` **çalıştırılmadı**; bunlar yalnız repo gerçeğiyle ve yerel konteynerle doğrulandı.

## Riskler

- RUNBOOK §8 "R2 yok" yolundaki `/var/backups/fonbridge` dizini ve `sudo grep` satırı yeni önerilerdir; sunucuda denenmedi. Canlı kullanımdan önce küçük bir prova gerekir.
- `deploy/vps/docker-compose.prod.yml:136` yorumu hâlâ "Canlıda (Supabase) profile db açılmaz" diyor. Bu dosya kapsam dışı (kart yalnız iki doküman istedi); yanlış ipucu olmasın diye ayrı bir düzeltme önerilir.
- CORDIS, K5 ve K14 kararları patronda; bu doküman onları kapatmaz.

## Açık sorular (patron)

1. **K5:** DB-2 bağlantısı TLS'siz (compose ağı) mı kalacak, yoksa `sslmode=verify-full` mu? DB-1'deki `supabase-prod-ca-2021.crt` DB-2 için geçerli değil.
2. **K14:** DB-2 yedeği için R2 kovası ve token'ı var mı? Yoksa §8 "R2 yok" yolu ve sunucu dışı hedef (ör. Vulut yedek alanı) hangisi?
3. Compose yorumundaki Supabase ifadesi düzeltilsin mi (ayrı kart)?

## Sonraki adım

Kart `review`'a alınır. Patron K5 ve K14'ü kararlaştırınca bu iki dokümanda yalnız ilgili satırlar güncellenir. Canlı uygulama (cron açma, güncelleme, CORDIS) ayrı ✋ onaylarla yapılır.
