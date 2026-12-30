<p align="center"><img src="logo.png" alt="NexaGrant" width="160"></p>

# NexaGrant — AB Proje Kapısı SaaS

KOBİ'ler, danışmanlık firmaları ve üniversite proje ofisleri için Avrupa fonlarına (Ufuk Avrupa, EIC,
Eurostars, Erasmus+, Digital Europe, EIT, Interreg…) **sürekli** başvuru pipeline'ı: çağrı tarama, ortak
istihbaratı, konsorsiyum eşleştirme, teklif üretimi, sahte değerlendirme ve G0→G4 karar kapıları tek
platformda.

- **Çok kiracılı:** kiracı ayrımı uygulama katmanında (`withTenant()`); RLS politikaları CI'da ayrı bir
  NOBYPASSRLS rolüyle sınanır.
- **Modüler:** modüller yönetici tarafından plana/eklentiye göre açılıp kapatılır. Güncel liste ve sayı:
  `src/lib/modules/registry.ts` → `getModuleCounts()`.
- **Gelir modeli:** abonelik + modül eklentileri + hizmet paketleri + veri/API lisansı (pazar yeri
  kaldırıldı, ADR-0005).
- **Diller:** arayüz Türkçe (varsayılan) ve İngilizce (`next-intl`, `messages/`).
- **Alan adı:** `nexagrant.com`.

> Ürün adı tek yerde tutulur: `src/lib/brand.ts` → `PRODUCT_NAME`. Kodda ya da metin kataloğunda adı
> elle yazma; katalogda `{brand}` yer tutucusunu kullan. Ad geçmişi (Fabrika → FonBridge → NexaGrant,
> 31.10.2026) o dosyanın başında anlatılır. Konteyner, volume, veritabanı ve rol adları (`fabrika-*`,
> `fabrika_app`…) **kalıcı kimliklerdir** ve bilerek değiştirilmedi.

## Teknoloji

| Katman | Seçim |
|---|---|
| Web | Next.js 16 (App Router, RSC, Server Actions) · React 19 · TypeScript (strict) |
| Arayüz | Tailwind CSS 4 · shadcn/ui · react-hook-form + zod |
| Veri | PostgreSQL 16 + pgvector · Prisma 7 |
| Zamanlanmış işler | graphile-worker (Postgres üzerinde kendi kuyruğumuz, ADR-0008) |
| Veri işçisi | Python / FastAPI (`workers/cordis`, CORDIS içe aktarma) |
| E-posta | kendi SMTP'miz (nodemailer, `src/lib/email/mailer.ts`) |
| Ödeme | Stripe · iyzico |
| Test | Vitest · Playwright · Lighthouse a11y kapısı |
| Paket yöneticisi | pnpm 11 |

## Belgeler (önce bunları oku)

1. [`PROJECT.md`](PROJECT.md) — tek doğruluk kaynağı (hedefler, roller, katmanlar, modüller, kapılar, kabul kriterleri)
2. [`CLAUDE.md`](CLAUDE.md) — çalışma kuralları, komutlar, tuzaklar (insanlar ve ajanlar için)
3. [`docs/BUSINESS_MODEL.md`](docs/BUSINESS_MODEL.md) — iş ve gelir modeli
4. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md) · `prisma/schema.prisma`
5. [`docs/MODULES.md`](docs/MODULES.md) · [`docs/BILLING.md`](docs/BILLING.md) · [`docs/API.md`](docs/API.md) · [`docs/SECURITY_COMPLIANCE.md`](docs/SECURITY_COMPLIANCE.md) · [`docs/UI_GUIDE.md`](docs/UI_GUIDE.md)
6. [`docs/ROADMAP.md`](docs/ROADMAP.md) — epikler, sprintler ve açık kararlar
7. [`docs/adr/`](docs/adr) — mimari kararlar · [`docs/GATE.md`](docs/GATE.md) — kalite kapısı · [`docs/E2E_TESTING.md`](docs/E2E_TESTING.md)
8. Canlıya geçiş: [`deploy/vps/RUNBOOK.md`](deploy/vps/RUNBOOK.md) (Hostinger VPS, FO-244) · [`docs/RELEASE_CHECKLIST.md`](docs/RELEASE_CHECKLIST.md)

Claude Code komutları (`.claude/commands/`): `/new-module`, `/add-table`, `/review-rls`, `/gate-rule`, `/i18n-check`.

## Depo yapısı

```
src/app/          Next.js rotaları: [locale]/(public) · (app)/[workspaceSlug] · admin · api
src/modules/      iş modülleri (m0…), her biri manifest + server + ui
src/lib/          auth, billing, jobs, email, modules, rls, brand…
prisma/           schema.prisma, rls.sql, migrations/ (ek SQL dosyaları), seed
workers/cordis/   Python veri işçisi (FastAPI)
messages/         tr.json, en.json
scripts/          db kurulumu, RLS denetimleri, iş tetikleyicileri, gate
tests/            vitest (canlı DB testleri dahil) ve tests/e2e (Playwright)
deploy/           vps/ (canlı yığın), cpanel/ (eski hazırlık)
docs/             belgeler, ADR'ler, hukuk metinleri
```

## Yerel çalıştırma

Gerekenler: Node.js 22+, pnpm 11 (`corepack enable`), Docker, host'ta `psql` (macOS: `brew install libpq`).

```bash
git clone https://github.com/yaslan/nexagrant.git && cd nexagrant
cp .env.example .env           # prisma, vitest ve docker compose .env'i okur (.env.local'ı değil)
perl -pi -e "s|^AUTH_SECRET=\$|AUTH_SECRET=$(openssl rand -base64 32)|" .env   # boş AUTH_SECRET'i doldurur
docker compose config -q       # rc=0 olmalı; AUTH_SECRET boşsa burada düşer
docker compose up -d --wait    # postgres+pgvector (:5433), redis (:6379), mailpit (smtp :1025, arayüz :8025)
pnpm install
pnpm hooks:install             # pre-commit + pre-push kancaları
pnpm db:setup                  # boş DB'yi CI sırasıyla kurar (scripts/db-setup.sh); tekrar koşulabilir
pnpm dev                       # Next.js :3000
pnpm test                      # .env'i vitest.config.mts kendisi yükler; `source .env` gerekmez
```

Sık kullanılan komutlar:

| Komut | İş |
|---|---|
| `pnpm lint && pnpm typecheck` | statik denetim |
| `pnpm test` / `pnpm test:e2e` | birim + canlı DB testleri / Playwright |
| `pnpm i18n:check` | tr/en katalog eşitliği |
| `pnpm rls:check` · `pnpm rls:verify` | RLS politikası denetimi / canlı ölçüm |
| `pnpm gate` | tam kalite kapısı (pre-push bunu koşar; ayrıntı `docs/GATE.md`) |
| `pnpm jobs:worker` | zamanlanmış iş işçisi (aşağıya bak) |

### Notlar

- **Kurulum sırası CI ile aynı.** CI "Prepare database" adımı da `pnpm db:setup` çağırır. `pnpm db:migrate`
  (`prisma migrate dev`) ve `prisma migrate deploy` bu depoda **kullanılmaz**; `prisma.config.ts` onları
  hiçbir şey uygulamadan durdurur. Neden: `prisma/migrations` temel tabloları kurmaz, `db push` üstüne
  yazılmış ek dosyalardır. `db:rls-role` `db:rls`'ten önce gelmeli. `apply-migrations.sh` host'ta `psql`
  ister; `PSQL=` ile başka ikili verilebilir.
- **AUTH_SECRET.** En az 32 karakter; yoksa sunucu açılmaz (`src/lib/auth-secret.ts`). `docker compose`
  da boş `AUTH_SECRET` ile **her** komutta düşer (yalnız DB'yi başlatırken bile): compose değişkenleri
  profil süzgecinden önce bütün dosya için çözer ve `fabrika-web` bunu zorunlu tutar.
- **Portlar.** Postgres host'ta **5433**'tedir (5432 çoğu makinede başka bir Postgres'te). Portlar env ile
  değişir: `FABRIKA_PG_PORT`, `FABRIKA_REDIS_PORT`, `FABRIKA_SMTP_PORT`, `FABRIKA_MAILPIT_PORT`,
  `FABRIKA_WEB_PORT`. Portu değiştirirsen `.env`'deki 3 URL'yi (`DATABASE_URL`, `DATABASE_URL_MIGRATE`,
  `DATABASE_URL_RLS_TEST`) de çevir.
- **E-posta.** Kendi SMTP'mizden gider (Resend 29.09.2026'da kaldırıldı). Ayarlar `SMTP_*` env'inde.
  Yerelde Mailpit'e göndermek için `SMTP_HOST=localhost`, `SMTP_PORT=1025` (arayüz :8025). `SMTP_HOST`
  boşsa e-posta gönderilmez ve üretimde `SystemAlert` yazılır. Canlı kurulum: `docs/SMTP-SUNUCU.md`.
- **Redis.** Compose kaldırır ama uygulama bugün kullanmıyor (`src/` `REDIS_URL` okumuyor); canlı yığında
  Redis yok.
- **Yerel görsel yükleme (blog kapağı).** `pnpm storage:up` MinIO'yu `storage` profilinde kaldırır (API
  :9000, konsol :9001) ve iki bucket kurar: `fabrika` (özel) ve `fabrika-public` (anonim okuma). Uygulamanın
  görmesi için `.env.local`'a `R2_ENDPOINT=http://localhost:9000`, `R2_REGION=us-east-1`,
  `R2_ACCESS_KEY_ID=minioadmin`, `R2_SECRET_ACCESS_KEY=minioadmin`, `R2_BUCKET=fabrika`,
  `R2_PUBLIC_BUCKET=fabrika-public`, `R2_PUBLIC_HOST=http://localhost:9000/fabrika-public` ekleyip
  `pnpm dev`'i yeniden başlat. Yalnız geliştirme için; canlıda Cloudflare R2 kullanılır.
- **Sabit adlar.** Konteyner (`fabrika-postgres`…) ve volume adları (`fabrika_pgdata`, `fabrika_redisdata`)
  sabit; `-p` ile başka proje adı vermek bunları **değiştirmez**. İkinci, izole bir yığın için adları da
  değiştiren ek bir `-f` dosyası kullan.
- **Testler ve env.** Kabukta tanımlı bir değişken `.env`'i ezer (CI'da `.env` yok). `NODE_ENV` `.env`'den
  alınmaz. Canlı DB isteyen testler DB yoksa ya da yanlış DB cevap verirse **hata verir**, atlanmaz.
- **Paylaşılan dev sunucusu.** Aynı makinede birden çok kişi/ajan çalışıyorsa :3000'deki `pnpm dev` ortak
  sunucudur; ikincisini açma. Bir commit'i izole denemek için ayrı worktree + boş port + ayrı DB kullan
  (`CLAUDE.md` → "Worktree'de gate").
- **Şema değişince.** `prisma/schema.prisma` ya da migration değiştiren iş `pnpm prisma generate` koşar
  ve dev sunucusunu yeniden başlatır; ayaktaki süreç eski Prisma istemcisini tutar.
- **Uygulama konteynerleri.** `fabrika-web` ve `fabrika-worker` `app` profilindedir:
  `docker compose --profile app up -d`. Varsayılan `up` onları başlatmaz.

### Zamanlanmış işler (graphile-worker)

Cron'lar ve arka plan işleri Inngest'ten kendi kuyruğumuza taşındı (ADR-0008). İş listesi ve zamanlama:
`src/lib/jobs/schedule.ts`. İşçi web uygulamasının yanında ayrı bir süreç olarak koşar:

```bash
pnpm jobs:worker                                              # crontab'ı kaydeder ve kuyruktaki işleri koşar
pnpm jobs:enqueue -- agency-monthly-report --period 2026-11   # bir işi elle kuyruğa ekler (işçi ayaktayken alır)
```

- `JOBS_CRON_ENABLED` boşsa üretim dışında açıktır; `false` cron'ları kapatır, elle eklenenler yine koşar.
- Aynı veritabanına birden çok işçi bağlanabilir; her cron tıkı yine bir kez koşar.
- Bazı işlerin doğrudan betiği de var: `pnpm jobs:k1`, `pnpm jobs:k2 -- --month 2026-09`, `pnpm jobs:partner-search`.
- Eurostars kaynağı engelli olduğunda (NG-652) çağrılar elle girilir: resmî duyurudan `callNumber`, `deadlineAt` (saat ve Brüksel'in o günkü ofsetiyle, örn. kışın `2027-03-04T14:00:00+01:00`), isteğe bağlı `opensAt` (açılış; verilmezse açılış tarihi uydurulmaz ve durum açık sayılır) ve `sourceUrl` (https) ile bir JSON dizisi hazırlayın.
  - Varsayılan koşu deneme koşusudur: `pnpm jobs:eurostars-manual -- --file scripts/eurostars-manual.example.json`. Hedef `host:port/db` olarak basılır (parola ve kullanıcı adı basılmaz), kayıtlar UTC ve Brüksel saatiyle gösterilir, hiçbir şey yazılmaz.
  - Yazmak için `--apply` eklenir. Her hedefte `--confirm-db` ekrana basılan tam `host:port/db` değeri olmalıdır (örn. `--confirm-db 127.0.0.1:5432/fabrika`); eksik ya da yanlışsa yazmadan çıkış 2. Tek istisna veritabanı adı `fabrika_test` ile başlayan test veritabanıdır. `127.0.0.1` / `localhost` hedefi "loopback" olarak etiketlenir: bu bir SSH tüneli ya da sunucunun kendisi olabilir, yerel makine olduğu anlamına gelmez.
  - Bilinmeyen bayrak (örn. `--dryrun`) hiçbir şey yazmadan çıkış kodu 2 ile durur.
  - Doğrulama aşamasında bir hata varsa (hatalı alan, takvimde olmayan gün, Brüksel'le uyuşmayan ofset, aynı `callNumber` iki kez) dosyanın tamamı reddedilir ve hiçbir şey yazılmaz (çıkış 1).
  - Veritabanına yazma kayıt kayıt yapılır, tek işlem değildir: yazma sırasında hata olursa önce yazılan kayıtlar kalır, betik çıkış 1 ile hangi çağrıların yazılamadığını (`yazılamadı / kısmen yazıldı`) basar. Aynı dosyayı yeniden koşmak güvenlidir (idempotent).
  - Elle giriş, süren Eurostars 403 uyarılarını kapatmaz; kaynak yanıt verene kadar uyarılar açık kalır.
  - Kaynak kazıyıcısı yalnız günü bilir ve saati 17:00Z yazar. Elle girilmiş bir son tarih korunur: kazıma aynı Brüksel gününü veriyorsa elle kayıt ve resmî bağlantı kalır; farklı bir gün ya da tarih çözülemezse (ay adı tanınmıyorsa) kayıt ezilmez, `k1:eurostars-manual-conflict` uyarısı açılır. Uyarının mesajı ne yapılacağını söyler: resmî duyuruyu kontrol edin; elle kayıt yanlışsa betiği düzeltilmiş dosyayla yeniden koşun. Tarihler uyuştuğunda uyarı kendiliğinden kapanır.
  - Durum açılış ve son tarihten yeniden hesaplanır: açılış geçince `OPEN`, son tarih geçince `CLOSED`. Açılış günü ile kazıma arasında bir gecikme olursa, açılış günü betiği ya da `pnpm jobs:k1` bir kez daha koşmak durumu günceller.
  - Bilinen sınır (NG-652 Ö-1b): elle girilen saat tam `17:00Z` ise (kışın `18:00`, yazın `19:00` Brüksel) betik bunu uyarır; bu saat kazıma değerinden ayırt edilemez. Kaynak geri gelirse böyle bir kayıt ezilebilir; gerçek saati resmî duyuruda doğrulayın.
  - Betik çıktısında (kendi satırları, yazıcı ve Prisma hata dökümleri dahil) veritabanı kullanıcı adı ve parola `***` ile değiştirilir. Parolası kodlanmamış bir adres (`/ ? #` içeren) reddedilir; parolayı yüzde-kodlayın.

### Elle kurulmuş fabrika-postgres'i compose'a devretme

Compose'suz, elle kurulmuş bir `fabrika-postgres` konteyneri varsa (aynı imaj, host :5433, volume
`fabrika_pgdata`) compose onu sahiplenmez ve `docker compose up` "container name already in use" der.
Veri volume'dadır; konteyner ya da volume **silinmez**. Adımlar (kimse DB'yi kullanmıyorken):

```bash
docker compose config --volumes                      # pgdata → fabrika_pgdata olmalı
docker stop fabrika-postgres                         # iki konteyner aynı volume'a aynı anda yazmasın
docker rename fabrika-postgres fabrika-postgres-manual
docker compose up -d postgres-vector                 # aynı volume ile yeni fabrika-postgres
docker compose ps                                    # postgres-vector: healthy
docker exec fabrika-postgres psql -U fabrika -d fabrika -Atc 'select count(*) from "Tenant"'
pnpm test                                            # yeşil
```

Geri alma: `docker compose stop postgres-vector && docker compose rm -f postgres-vector`, sonra
`docker rename fabrika-postgres-manual fabrika-postgres && docker start fabrika-postgres`. Devir
doğrulandıktan sonra `fabrika-postgres-manual` konteyneri (volume değil) `docker rm` ile kaldırılabilir.

### İkinci yerel veritabanı: `fabrika_head`

Bu makinede iki geliştirme veritabanı var (NG-337):

| | `fabrika` | `fabrika_head` |
|---|---|---|
| Konteyner / volume | `fabrika-postgres` / `fabrika_pgdata` | `fabrika-head-pg` / `fabrika_head_pgdata` |
| URL | `127.0.0.1:5433/fabrika` | `127.0.0.1:5590/fabrika_head` |
| İçerik | Paylaşılan, uzun ömürlü veri (CORDIS dahil) | `origin/dev` + `pnpm db:setup` (seed verisi) |

- **`fabrika`**: ana checkout ve günlük geliştirme. Birçok çalışan aynı anda kullanır. Bu
  veritabanında `db push`, migration veya toplu silme yalnız onaylı bir kartla yapılır.
- **`fabrika_head`** (konteyner içindeki HEAD şemalı kaynak kopya): dalın şeması paylaşılan `fabrika`'dan
  farklıysa kullanılır. Canlı testler (`jobs-enqueue-force.live` vb.) yazma yapacaksa veritabanı adı
  throwaway kuralına uymalıdır: `fabrika_gate`, `fabrika_test` ya da `fabrika_test_ng<n>` (kural:
  `tests/helpers/live-db-role.ts` `isThrowawayDbName`). `fabrika_head` adı bu kuralda YOK; onunla
  pre-push gate'i "refusing to write on database" hatasıyla düşer.
- Gate ve canlı testler için: aynı konteynerde kurallı adla bir kopya aç (paylaşılan `fabrika`'ya dokunmaz):
  `docker exec fabrika-head-pg psql -U fabrika -d postgres -c "CREATE DATABASE fabrika_test_ng<n> TEMPLATE fabrika_head OWNER fabrika"`.
  Atılabilir: `pnpm db:setup` her zaman sıfırdan kurar ve tekrar koşulabilir. Gate için yine
  `pnpm gate:isolated` ya da kendi konteynerin ("Worktree'de gate", `CLAUDE.md`) kullanılır.

`fabrika_test_ng<n>`'i yalnız kendi worktree'nin `.env`'inde kullan; ana checkout'un `.env`'i `fabrika`'da kalır:

```bash
cp .env.example .env
perl -pi -e 's#\@localhost:5433/fabrika#\@127.0.0.1:5590/fabrika_test_ng<n>#g' .env
perl -pi -e "s|^AUTH_SECRET=\$|AUTH_SECRET=$(openssl rand -base64 32)|" .env
pnpm db:setup        # db:rls-role, DATABASE_URL_RLS_TEST'i 127.0.0.1:5590 ile bu .env'e ekler
```

Konteyner yoksa: `docker volume create fabrika_head_pgdata && docker run -d --name fabrika-head-pg
--restart unless-stopped -e POSTGRES_DB=fabrika_head -e POSTGRES_USER=fabrika -e POSTGRES_PASSWORD=fabrika
-v fabrika_head_pgdata:/var/lib/postgresql/data -p 127.0.0.1:5590:5432 pgvector/pgvector:pg16`.
Host her yerde `127.0.0.1` (FO-203). `localhost` yazma: `-p` yalnız IPv4'ü yayımlar.

## Katkı

- Dallar `dev`'den açılır, PR `dev`'e gider; `main`'e sürüm PR'ı ile geçer.
- Kod, şema ve commit mesajları İngilizce; kullanıcıya görünen her metin `messages/tr.json` ve `en.json`'da.
- Push'tan önce `pnpm gate` yeşil olmalı (pre-push kancası koşar; `--no-verify` kullanılmaz).
- Ayrıntılı kurallar: [`CLAUDE.md`](CLAUDE.md).
