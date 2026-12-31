# Canlı çıkış kontrol listesi (fonbridge.com)

Kaynak: TASK-MTTOUDNQ97X83 / F-1 (ilk sürüm, 09.09.2026) → **TASK-MUN66WDHX224 (30.09.2026, tamamen yenilendi)**.
Ölçülen ağaç: `dev` @ `4bfc20a5` (yerel), `origin/dev` @ `c5aa48d7`. Ölçüm anı: 29.09.2026 21:43 UTC (30.09 00:43 TRT).

Bu liste tek soruya cevap verir: **bugün canlıya çıkmak için ne hazır, ne eksik, ne patronun elinde?**
Her maddenin yanında onu üreten komut ya da dosya var. Canlıdan önce komutları yeniden koşun; sayı değiştiyse liste eskimiştir.
**Bu listeyi yazan kart canlıya hiçbir şey yazmadı** (yalnız salt-okur `dig`, yerel dosya okuma).

Durum etiketleri: **HAZIR** = repoda var ve kanıtlı · **EKSİK** = bizim (ajan) işimiz, henüz yok · **PATRON** = yalnız patronun yapabileceği iş ya da karar.

## 0. Bugünkü kararlar (bu listenin dayanağı)

| Konu | Karar | Kaynak |
|---|---|---|
| Alan adı | `https://fonbridge.com` kanonik; `www` → kök **301** (tek sıçrama) | patron 29.09, `docs/SMTP-SUNUCU.md` §10 |
| Barındırma | Vulut; cPanel sunucusu `srv.iyisunucu.com.tr` = `77.92.144.187`; DNS `ns1/ns2.iyisunucu.com.tr` | `docs/SMTP-SUNUCU.md` §1.1 |
| Uygulama barındırma (NexaGrant) | Eski hedef: Hostinger Cloud Economy (`docs/DEPLOY-NEXAGRANT-HOSTINGER.md`). **Karar 19.11.2026: uygulama VPS'e; patron Hostinger KVM 4 VPS'ini aldı (`191.96.1.252`, Ubuntu 24.04 + CloudPanel; ilk seçilen KVM 2 değildi). **Canlı veritabanı VPS'teki `fonbridge-postgres` konteyneri (`pgvector/pgvector:pg16`), Supabase değil** (DB-2, patron kararı 06.12.2026, NG-444; kaynak: `deploy/vps/RUNBOOK.md` §0 ve §4-D, `deploy/vps/docker-compose.prod.yml`). Supabase (DB-1) kayıtları tarihseldir. Uygulama yayın durumu (NG-261 CloudPanel sitesi, DNS) bu belgede ölçülmedi.** (DNS: kök A 19.11.2026 akşam `191.96.1.252`'ye çevrildi.) K-574987 = A'nın yerini alır | K-584192 = C, K-584515 = A, `docs/adr/ADR-0012-hosting-hostinger-cloud-to-vps.md` |
| E-posta | Seçenek A: Vulut cPanel/Exim, `mail.fonbridge.com`, gönderici `info@fonbridge.com` | `docs/SMTP-SUNUCU.md` |
| İş kuyruğu | graphile-worker (Postgres); web ve worker **ayrı imaj/süreç**; `JOBS_CRON_ENABLED` üretimde zorunlu | `docs/adr/ADR-0008-own-job-queue-graphile-worker.md` §9 |
| Kaldırılanlar | Sentry, Resend, Inngest, Microsoft Entra, Outlook, SAML SSO | patron 29.09 |
| LLM | Anthropic `claude-sonnet-5` (varsayılan) + OpenAI embedding `text-embedding-3-large` | `src/lib/llm.ts:43`, `:613` |
| Giriş | Google OAuth — yeni istemci `fonbridges` GCP projesinde (bugünkü istemci `cevreportal` projesine ait) | patron 29.09 |
| Ücret | Pilot ücretsiz (90 gün Ekip planı); Stripe/iyzico/e-Fatura pilotta **yok** | `docs/adr/ADR-0007-ilkadim-free-pilot.md` |
| Ziyaretçi formu | 12 ay saklama | `src/lib/leads/public-lead-policy.ts:19` (`PUBLIC_LEAD_RETENTION_DAYS = 365`), iş `public-lead-cleanup` 03:45 UTC |

## 1. Özet tablo

| # | Madde | Durum | Kanıt (kısa) |
|---|---|---|---|
| 1.1 | DNS bölgesi `fonbridge.com` | **PATRON** | `dig +norec SOA fonbridge.com @ns1/ns2.iyisunucu.com.tr` → `REFUSED` (29.09 21:43 UTC); aynı NS'de `usfinbridge.com` → `NOERROR`; `@8.8.8.8` A/AAAA/MX/TXT → `SERVFAIL` |
| 1.2 | Uygulama sunucusu (web + worker) nerede koşacak; veritabanı VPS'te `fonbridge-postgres` (PG 16, DB-2; "PG 17.11 / Supabase'te kalır" eski DB-1 kaydıdır) | **PATRON** (sunucuyu alır) | Karar: **Hostinger VPS** (ilk K-573894'te KVM 2 Frankfurt; 01.11'de K-574987 = A ile bırakılmıştı, 19.11.2026'da K-584192 = C ve K-584515 = A ile yeniden kabul edildi, `docs/adr/ADR-0012-hosting-hostinger-cloud-to-vps.md`; **19.11.2026 akşam patron KVM 4'ü kendisi aldı** (4 vCPU / 16 GB / 200 GB, `191.96.1.252`, Ubuntu 24.04 + CloudPanel); **VPS var ama taşıma yapılmadı, planlı**, NG-261; uygulama CloudPanel'de Reverse Proxy sitesi olacak, Caddy 80/443'e bağlanmaz (planlı); `clamav` servisi paketten henüz yok, planlı). Paket hazır: `deploy/vps/` (compose, Caddyfile, `.env.prod.example`, yedek, `RUNBOOK.md`, FO-244). `77.92.144.187` cPanel'i artık yalnız posta sunucusu; uygulama oraya kurulmayacak. Sunucu kurulumu ve IP bilgisi patronda |
| 1.3 | Ters vekil + TLS + `www`→kök 301 | **HAZIR** (paket) / **PATRON** (DNS + kurulum) | `deploy/vps/Caddyfile` (nexagrant.com; HSTS yorumda). Kurulum için DNS A kaydı ve onay: `deploy/vps/RUNBOOK.md` §3 |
| 1.4 | SMTP (`mail.fonbridge.com`) | **PATRON** | 1.1'e bağlı; kutular, DKIM, AutoSSL `docs/SMTP-SUNUCU.md` §8 |
| 2 | Üretim ortam değişkenleri | **EKSİK** (liste hazır, değerler PATRON) | §2 |
| 3 | Migration sırası + geri dönüş | **HAZIR** (2 not) | §3 |
| 4 | Yedekleme / felaket kurtarma | **KISMEN** (günlük R2 yedeği canlıda çalışıyor, 17.12.2026 ölçümü; geri yükleme kovadan denenmedi, kova bölgesi/saklama ölçülmedi) | `pnpm backup:db`, `backup:restore-drill`, `backup:restore` repoda; izole DB provası FO-165'te yeşil. Cron ve R2 kopyası canlıda (§4 durum notu). Saklama katmanları ve AB kovası geçişi ayrı patron onayı (§4) |
| 5 | İzleme / alarm | **EKSİK** (kısmi) | `SystemAlert` yalnız `/[locale]/admin/alerts` ekranında; e-posta/push yok; dış kalp atışı yok (§5) |
| 6 | GitHub push + CI | **PATRON** (push) / **EKSİK** (yerel kanca) | `dev` origin'den **223 commit** ileride; `core.hooksPath` var olmayan dizini gösteriyor (§6) |
| 7 | Anahtar yenileme (OpenAI) | **PATRON** | anahtar sohbette açığa çıktı → yenile + harcama limiti (§2.3) |
| 8 | Dosya depolama (R2) | **PATRON** (karar) | R2 yoksa production'da her kanıt yüklemesi `object_store_unconfigured` ile reddedilir (kullanıcıya "dosya deposu yapılandırılmamış" der, sunucu log'una `console.error`); dosya yüklenemez (§2.2, TASK-MUSFO7ELD7WYF) |

---

## 2. Üretim ortam değişkenleri

Karşılaştırma: `src/lib/env.ts` (zod şeması, 46 anahtar) ↔ `.env.example` (76 anahtar) ↔ koddaki `process.env.*` okumaları.
Komut (yeniden üretmek için):

```sh
grep -oE '^  [A-Z_0-9]+:' src/lib/env.ts | tr -d ' :' | sort > /tmp/schema.txt
grep -oE '^#?[[:space:]]*[A-Z_0-9]+=' .env.example | sed -E 's/^#?[[:space:]]*//; s/=//' | sort -u > /tmp/example.txt
comm -23 /tmp/schema.txt /tmp/example.txt      # şemada olup örnekte olmayan → boş (30.09)
```

Sonuç: **şemadaki her anahtar `.env.example`'da var.** Fark ters yönde ve şemanın dışında (aşağıda).

### 2.1 Zorunlu — boşsa üretim çalışmaz ya da çekirdek işlev düşer

| Değişken | Nerede | Değer / not | Durum |
|---|---|---|---|
| `NODE_ENV=production` | env.ts | imajda `Dockerfile` ayarlar | HAZIR |
| `DATABASE_URL` | env.ts, `src/lib/db.ts` | uygulama rolü **`fabrika_app`** (BYPASSRLS yok) — `pnpm rls:verify` | PATRON (sunucu) |
| DB TLS: `DATABASE_URL`, `JOBS_DATABASE_URL` ve migration/`rls.sql` URL'inin sonu | `certs/supabase-prod-ca-2021.crt`, `certs/README.md` (TASK-MUOG51GJ3PUOG R-S7) | **`?sslmode=verify-full&sslrootcert=/app/certs/supabase-prod-ca-2021.crt`** (imaj dışında: `certs/`'in mutlak yolu). node-pg (web, worker, tsx betikleri) ve psql bunu URL'den okur, sunucuyu CA'ya ve ana bilgisayar adına karşı doğrular. **Prisma CLI** (`db push`, `migrate diff --from-config-datasource`) bu iki parametreyi tanımaz (`verify-full`'u `prefer` sayar, yanlış CA ile de bağlanır; crw2-fb Y-1). Aynı URL'i verin, elle değiştirmeyin: `prisma.config.ts` (`prisma/cli-url.ts`) CLI'ya `sslmode=require&sslaccept=strict&sslcert=<CA mutlak yolu>` biçimini kendisi verir; CA dosyası yoksa komut bağlanmadan durur. Dönüşmüş biçimi node-pg'ye **vermeyin** (`sslcert`'i istemci sertifikası sayar, bağlanamaz). `--from-url`/`--to-url` ile URL'i doğrudan Prisma'ya vermek bu dönüşümü atlar: kullanmayın. **Yasak:** `sslmode=require`'ı CA'sız bırakmak (node-pg `SELF_SIGNED_CERT_IN_CHAIN` ile bağlanamaz), `uselibpqcompat=true`, `rejectUnauthorized:false`. Kanıt: `DATABASE_URL=<app URL> pnpm rls:verify --require-db` → exit 0 (TLS kurulamazsa exit 1, eskisi gibi "ATLANDI" + exit 0 değil); worker URL'i: `psql "<jobs URL>" -c 'select current_user'` | (b) **DB-2'de TLS YOK** (ölçüldü 13.12.2026: `SHOW ssl` = `off`; DB-2 yalnız compose iç ağında, port `127.0.0.1`'e yayımlı). Yukarıdaki Supabase CA / `verify-full` maddesi yalnız Supabase'e (DB-1) dönülürse geçerlidir. DB-2 için TLS kararı AÇIK (aşağıda). `.env.prod.example` hâlâ DB-1 URL biçimini taşır |
| `AUTH_SECRET` | `src/lib/auth-secret.ts` | ≥32 karakter, `openssl rand -base64 32`; eksik/kısa/eski anahtar → sunucu **başlamaz** (`src/instrumentation.ts`) | PATRON |
| `EMAIL_OPTOUT_SECRET` | env.ts, `src/lib/email/opt-out.ts` | ≥32 karakter, `openssl rand -base64 32`, `AUTH_SECRET`'tan farklı; **ilk e-postadan önce** girilir ve **bir daha değişmez** (çıkış bağlantıları süresiz); üretimde (`NODE_ENV=production`) boşsa sunucu **başlamaz** (NG-502 Ö-3); `AUTH_SECRET`'a düşüş yalnız geliştirme/test içindir (NG-42, NG-87) | PATRON |
| `NEXT_PUBLIC_APP_URL=https://fonbridge.com` | env.ts, `.env.example:6` | davet/e-posta bağlantıları; yanlışsa yalnız uyarı (instrumentation) | PATRON |
| `TRUSTED_PROXY_HOPS` | `src/lib/leads/public-lead.ts` `trustedProxyHops` (env.ts şemasında yok), `.env.example` | canlı topoloji (planlı): VPS'te CloudPanel nginx ters vekili önde; **değer CloudPanel nginx zincirinde ölçülecek (NG-261 Faz A)**; bu belgede sayı yazılmaz. Yanlış değer → ön kayıt IP sınırı sahte `X-Forwarded-For` ile aşılır. Değer `deploy/vps/.env.prod` içinde (sunucuda, chmod 600) | PATRON (sunucuda değer girilir) |
| `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` | `src/lib/auth.ts:331` | **yeni `fonbridges` GCP istemcisi**; yönlendirme URI'si `https://fonbridge.com/api/auth/callback/google` (`basePath: "/api/auth"`, `trustHost: true`). `GOOGLE_CLIENT_*` yalnız eski ad | PATRON |
| `DEMO_LOGIN_ENABLED` | env.ts, `src/lib/demo-login.ts` | **boş ya da `false`**; üretimde `true` → sunucu başlamaz | HAZIR (kodla korunuyor) |
| `E2E_FAKE_AI` | env.ts, `src/lib/llm.ts` (`assertFakeAiAllowed`) | **boş ya da `false`**; yalnız e2e sunucusu içindir (sahte YZ sağlayıcısı yalnız M18'in iki `-attempt` çağrısına yanıt verir, başka her YZ çağrısı gerçek yoldan gider; + M18 sahte site, NG-209). Varsayılan-ret: `true` yalnız üretim olmayan derlemede ve `NODE_ENV` açıkça `development` ya da `test` iken çalışır; başka her durumda (üretim derlemesi, `production`, `staging`, boş, tanımsız) `true` → sunucu başlamaz (`FakeAiNotAllowedError`) | HAZIR (kodla korunuyor) |
| `JOBS_CRON_ENABLED` (yalnız worker) | env.ts `jobsCronEnabled` | `false` → sonra `true` (§3.3 sırası); boşsa üretim worker'ı **başlamaz** | HAZIR (kodla korunuyor) |
| `SMTP_HOST=mail.fonbridge.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM="FonBridge <info@fonbridge.com>"` | env.ts, `src/lib/email/mailer.ts` | boşsa hiç posta gitmez ve üretimde `SystemAlert` yazılır; `SMTP_USER` kararı S-1 bekliyor (`info@` mi, ayrı `bildirim@` mi — `docs/SMTP-SUNUCU.md` §8 madde 4) | PATRON |
| `ANTHROPIC_API_KEY` | env.ts, `src/lib/llm.ts` | `.env`'de var (patron) | PATRON (üretime taşı) |
| `OPENAI_API_KEY` | env.ts | **açığa çıktı → yenile**, eskisini iptal et, OpenAI panelinde aylık harcama limiti | PATRON |

### 2.2 İşlevsel — boşsa uygulama açılır ama bir özellik sessizce ya da alarmla düşer

| Değişken | Boşsa ne olur | Durum |
|---|---|---|
| `R2_ACCOUNT_ID` (yalnız bu değişken; `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` boşsa istemci kurulur ve yükleme imza hatasıyla düşer), `R2_BUCKET`, `R2_PUBLIC_HOST` | `R2_ACCOUNT_ID` boşsa `src/lib/storage.ts` istemci `null` (`hasObjectStore=false`). Production'da presign erken reddeder (`object_store_unconfigured`, i18n'li mesaj + `[getPresignedUploadUrlAction] no object store configured in production` hata log'u); dev'e özel `/api/evidence/mock-upload` production'da hiç dağıtılmaz (TASK-MUSFO7ELD7WYF). Yani yükleme **kapalıdır**, sessizce kaybolmaz. Ayrıca `.env.example:109` `R2_BUCKET=fabrika`, kodun varsayılanı `fonbridge-evidence` (`storage.ts`) — biri seçilmeli | **PATRON** (R2 hesabı mı, başka depolama mı). Go-live kontrolü: canlıda bir PDF yükle → satır oluşmalı; "dosya deposu yapılandırılmamış" görülürse R2_* eksik |
| `WORKER_URL`, `WORKER_TOKEN` | `k2-monthly-cordis` (ayda bir, 1'i 04:00 UTC) `http://localhost:8000`'e gider → Python CORDIS servisi (`workers/cordis`) yoksa iş düşer, `job-queue` alarmı | PATRON (pilotta CORDIS aylık yenileme gerekli mi?) |
| `FEEDBACK_DIGEST_TO` | haftalık geri bildirim özeti hesaplanır, gönderilmez | PATRON (adres) |
| `JOBS_DATABASE_URL` | boş = `DATABASE_URL`. Worker ilk açılışta `graphile_worker` şemasını **kurar** → bu rolün şema oluşturma yetkisi olmalı; `fabrika_app`'in yoksa ayrı rol gerekir (ADR-0008 §6.6) | EKSİK (rol yetkisi canlı DB'de ölçülecek) |
| `NEXT_PUBLIC_POSTHOG_KEY/HOST` | analitik yok (zararsız) | isteğe bağlı |
| `BETA_SUPPORT_EMAIL`, `BETA_FEEDBACK_EMAIL` | varsayılan `info@fonbridge.com` (`src/lib/beta/constants.ts:49-50`; 01.10.2026'ya dek `support@`/`feedback@fabrika.dev` idi, TASK-MUPIR7Y1P7AH4) → davet e-postası, takvim ORGANIZER'ı ve beta rehberi bu adresi gösterir. Kutunun gerçekten posta alması Vulut panelinde kurulur | HAZIR (kod) / **PATRON** (info@fonbridge.com kutusu + MX/SPF/DKIM) |
| `docs/BETA_DATA/generated/` (git dışı) | 06.09.2026 çıktıları eski adresi (`support@fabrika.dev`), eski takvim UID'sini ve "Fabrika" adını taşıyor. `pricing-survey/` 01.10.2026'da yeniden üretildi. `invites/`, `calendar/`, `onboarding-summary.json`, `esr-calibration/` **gönderimden hemen önce** gerçek DB'ye karşı `pnpm tsx scripts/beta-onboarding.ts --apply` ve `pnpm tsx scripts/esr-calibration.ts --apply` ile yeniden üretilmeli. Dry-run çıktısı `DRY-RUN-TOKEN` ve localhost bağlantısı taşır, gönderilemez. P-7 (gün/saat) kararı da bundan önce verilmeli | **EKSİK** (gönderim öncesi adım) |
| `NEXT_PUBLIC_SMTP_FROM_ADDRESS` | varsayılan `info@fonbridge.com` (doğru) | HAZIR |
| `ORPHAN_SWEEP_SINCE` (NG-387) | ISO-8601 UTC (sonu `Z`). `ai-reservation-orphans` işi yalnız bu andan sonra oluşan `usage:M18` öksüzlerini iade eder. **Boşsa iş hiçbir şey iade etmez** ve tek uyarı loglar (öksüzler birikir, sessiz kayıp olmaz). **Deploy anında**: web ve worker'a aynı değer verilerek ilk dağıtımın saati yazılır (`date -u +%Y-%m-%dT%H:%M:%SZ`); kesim deploy'dan önceye düşerse teslim edilmiş geçmiş işlemler iade edilir, bu yüzden tahmini değer yazılmaz. Kesim, rolling deploy BİTİŞİNDEN (eski sürecin son M18 isteği bittikten) sonra olmalı, deploy başlangıcı değil. | **Deploy adımı** (dağıtım saatini operatör yazar; boş bırakmak güvenli ama iade yapmaz) |

### 2.3 Pilotta boş kalmalı (ADR-0007)

`STRIPE_*`, `IYZICO_*`, `BILLING_ACTIVE_TIER`, `EFATURA_INTEGRATOR_*`, `INVOICE_SUPPLIER_*` → **boş bırakın**. iyzico boşken webhook her teslimi reddeder (env.ts yorumu), demo anahtara düşmez. `IYZICO_BASE_URL` sandbox varsayılanı pilotta önemsiz.

`DEEPL_API_KEY` → isteğe bağlı (NG-493). Boşken çağrı metni çevirisi yalnız MyMemory ücretsiz servisini kullanır (kota dolunca İngilizce kalır). Dolu ise önce DeepL çağrılır; `:fx` ile biten Free anahtar `api-free.deepl.com`'a, diğerleri `api.deepl.com`'a gider. DeepL 456 (aylık kota) veya 403 (anahtar reddi) dönerse 10 dakika, 429 (anlık hız sınırı) dönerse 30 saniye, 5xx/zaman aşımı/ağ hatasında 60 saniye boyunca yalnız MyMemory'ye gidilir; 403 için tek bir uyarı log'u yazılır (anahtar içermez). Anahtar değeri log'a ya da hata mesajına yazılmaz.

### 2.4 `.env.example`'da olup kodda hiç okunmayan (ölü) anahtarlar

Komut: her anahtar için `grep -rqsw KEY src scripts prisma next.config.* prisma.config.* package.json Dockerfile docker-compose.yml .github`.

`AI_PROVIDER`, `APIFY_TOKEN`, `CORDIS_H2020_ZIP_URL`, `CORDIS_HE_ZIP_URL`, `DATABASE_URL_MIGRATE`, `DEFAULT_LOCALE`, `EMBEDDING_DIM`, `EMBEDDING_MODEL`, `EMBEDDING_PROVIDER`, `SEDIA_API_KEY`, `SEDIA_SEARCH_URL`, `SEDIA_TOPIC_DETAILS_URL`, `UPSTASH_REDIS_REST_TOKEN`, `UPSTASH_REDIS_REST_URL`.

Bunları üretimde doldurmak **hiçbir şeyi değiştirmez** (ör. `EMBEDDING_MODEL` değiştirilse de kod `text-embedding-3-large` kullanır, `src/lib/llm.ts:613`). Ayrıca `REDIS_URL` yalnız `docker-compose.yml`'de geçiyor, kodda okunmuyor. Temizlik ayrı kart (EKSİK, bloklayıcı değil).

Kaldırılan servislerin (Sentry, Resend, Inngest, Entra, Outlook, SAML) hiçbir anahtarı `.env.example` ya da `src/lib/env.ts`'de **yok** (`grep -iE 'inngest|resend|sentry|entra|azure|outlook|saml|microsoft'` → boş). HAZIR.

---

### 2.5 R2 anahtarları (kanıt yükleme) — NG-487

Kanıt dosyaları Cloudflare R2'ye (ya da R2 uyumlu bir depoya) yazılır. Bu değişkenler **sunucu ortamında** ayarlanır; değerleri bu dosyaya, repoya, sohbete ya da log'a yazma. `src/lib/env.ts` doğrular, `src/lib/storage.ts` okur.

Adlar (değer yok):

- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET`
- `R2_ENDPOINT` (yalnız R2 dışı, S3 uyumlu depo için; R2'de boş)
- `R2_REGION` (boş = `auto`)

Kontrol: üretimde `R2_ACCOUNT_ID` boşsa sunucu açılır ama uyarı log'lanır (`[R2 Storage] Object store is not configured: R2_ACCOUNT_ID is unset …`) ve kanıt yüklemesi `object_store_unconfigured` ile reddedilir; kullanıcıya "dosya deposu yapılandırılmamış" görünür. Yalnız bu durumda çıkar.

### 2.x Platform yöneticisi hesabı (`create-superadmin`, NG-594)

Yönetici adresi ve adı kodda yoktur; yalnız ortam değişkenlerinden okunur: `SUPERADMIN_EMAIL` (geçerli e-posta) ve `SUPERADMIN_NAME`. İkisi de **zorunludur**, varsayılan yoktur. Biri boşsa betik veritabanına dokunmadan durur ve eksik anahtarı adıyla söyler (`✗ Superadmin kimliği eksik: SUPERADMIN_EMAIL …`), çıkış kodu 1.

Çağrı (ortam başına bir kez; `.env` ya da ortam değişkeni olarak `SUPERADMIN_*` verilmiş olmalı):

```bash
SUPERADMIN_EMAIL=<yönetici e-postası> SUPERADMIN_NAME="<yönetici adı>" pnpm exec tsx scripts/create-superadmin.ts
```

Kontrol: çıktıda `✓ Superadmin user successfully created …` ya da `✓ Existing user updated to Superadmin …` görünmeli; betiği tekrar koşmak güvenlidir (var olan kullanıcıyı yükseltir ve adını `SUPERADMIN_NAME` ile değiştirir; yanlış bir ad verirseniz tekrar koşumda düzelir). `R2_ACCOUNT_ID` doluyken `R2_ACCESS_KEY_ID` ya da `R2_SECRET_ACCESS_KEY` boşsa uyarı çıkmaz: istemci kurulur ve yükleme imza hatasıyla düşer (bu hata "dosya deposu yapılandırılmamış" metni değildir). Go-live kontrolü: canlıda bir PDF yükle, satır oluşmalı; "dosya deposu yapılandırılmamış" görülürse `R2_ACCOUNT_ID` eksiktir, imza hatası görülürse `R2_ACCESS_KEY_ID` ya da `R2_SECRET_ACCESS_KEY` eksiktir veya yanlıştır.

## 3. Şema: migration sırası ve geri dönüş

### 3.1 Uygulama sırası — HAZIR

`prisma migrate deploy` düz `.sql` dosyalarını görmez; tek yol `scripts/apply-migrations.sh` (sıra: `prisma/migrations/apply-order.txt`, `psql -v ON_ERROR_STOP=1`). Liste ile disk uyuşmazsa betik koşmaz. `prisma migrate deploy|dev|reset` artık `prisma.config.ts` tarafından hiçbir şey uygulanmadan reddedilir (TASK-MVBFDSUSE5QCY; klasörlü 6 migration'ı görür, boş DB'de `add-m10` `FollowupDoc` yüzünden yarıda kalırdı). `pnpm db:setup` (`scripts/db-setup.sh`) aynı zincirin yerel/CI kopyasıdır ve localhost dışındaki bir hedefi reddeder; canlıda aşağıdaki adımlar tek tek koşulur.

NG-560: başarılı bir ileri koşunun sonunda betik uyguladığı listeyi `public.fabrika_applied_migrations()` (yalnız sahip çağırabilir; PUBLIC, `anon`, `authenticated` EXECUTE almaz) olarak yazar; `--down` bu kaydı siler. Uygulama bunu okumaz; gate ön koşul kontrolü (`scripts/gate-preflight.mjs`) izole DB'nin `apply-order.txt`'in gerisinde kalıp kalmadığını buradan anlar. Kayıt yazılamazsa betik yalnız not düşer, çıkış kodu değişmez. Canlıda hangi listenin uygulandığını görmek için: `SELECT public.fabrika_applied_migrations();`. Geri alma: `DROP FUNCTION IF EXISTS public.fabrika_applied_migrations();`.

NG-681 (faturalama): önce şema, sonra kod; geri dönüşte önce kod. Yeni kod eski şemada kırılır (`AddOn.cancelAt`, `StripeEventLog.eventCreatedAt` yok); eski kod yeni şemada çalışır.

**Dosya sayısı sabit değildir (NG-563):** her yeni migration `apply-order.txt`'e bir satır ekler. Bu belgede sayı yazılmaz; yayınlanacak commit'te şu komutla alınır ve aşağıda **N** diye geçer:

```
$ bash scripts/apply-migrations.sh --list | wc -l
109                                   # örnek: origin/dev 7dd4f354, 13.12.2026 (belgedeki eski "44", cf62e2c10'dan beri geçersizdi)
$ bash scripts/apply-migrations.sh --list | tail -6
add-contact-log.sql
add-first-contact-rules.sql
add-first-contact-purge.sql
add-audit-event-target-index.sql
add-rate-limit-window.sql
add-rate-limit-window-purge.sql
```

**Canlının bugünkü durumu (ölçüldü 13.12.2026, salt okuma):** canlı DB, VPS'teki `fonbridge-postgres` konteyneridir (`pgvector/pgvector:pg16`, PostgreSQL 16.16; DB-2, patron kararı 06.12.2026, NG-444; kaynak `deploy/vps/RUNBOOK.md` §0 ve §4-D, `deploy/vps/docker-compose.prod.yml`), Supabase değil. Canlı worker imajı 8 Aralık 2026 (`fonbridge-worker:local`, revision `370afb8a`). O imajın commit'inden sonra eklenen migration'lar canlıda henüz koşmamış olabilir; hangilerinin bekleyeceğini görmek için canlı imajın commit'iyle yayın commit'i arasında `git diff <canlı commit>..<yayın commit> -- prisma/migrations/apply-order.txt` bakın. Aşağıdaki Supabase notlarının (`ensure_rls`, `supabase_admin`, TLS, roller) VPS karşılığı 13.12.2026'da ölçüldü; ham çıktılar sonuç dosyasında. VPS adımları için `deploy/vps/RUNBOOK.md`.

Canlı DB'de sıra (CI'daki `Prepare database` adımıyla aynı, `.github/workflows/ci.yml:99`):

- [ ] 0. **Önce yedek** (§4.1) — geri dönüşün tek güvenli yolu.
- [ ] 0b. **Yetim AI rezervasyonu (NG-510 B-1):** bütün modüllerin tabanı canlı deploy zamanına ayarlandı (2026-12-16T21:15:00Z; genel modüller NG-532, M17/M18 NG-621). `pnpm jobs:ai-reserve-reconcile -- --apply` canlıda ancak bu tabanı içeren sürüm yayındayken, dry-run çıktısı incelendikten ve ayrı onay alındıktan sonra koşulur (`docs/INNGEST_SETUP.md`, "Yetim AI kredi rezervasyonları").
- [ ] 0c. **`AuditEvent(target, createdAt)` indeksi, `db push`'tan önce (NG-544).** 1. adımdan **önce**, sahip rolüyle:
  ```bash
  psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f prisma/migrations/add-audit-event-target-index.sql
  ```
  Sıra önemli. Bu adım atlanırsa 1. adımdaki `db push` aynı indeksi CONCURRENTLY olmadan kurar ve kurulum boyunca `AuditEvent`'e her yazma (uygulamadaki bütün denetim izleri) bekler. Dosya CONCURRENTLY kurar: yazmalar sürer (ölçüldü, kurulum sırasında INSERT 30 ms). Bu yüzden `-1`/`--single-transaction` ile koşmayın. `CONCURRENTLY cannot run inside a transaction block` hatası alırsanız bağlantı bir işlem içindedir. Düz psql burada güvenlidir: dosya satır okumaz ve yazmaz, indeks kurulumu RLS'ten etkilenmez. Açık kalmış eski bir işlem varsa kurulum `waiting for old snapshots` aşamasında bekler (`SELECT pid, state, xact_start FROM pg_stat_activity WHERE state LIKE 'idle in transaction%';`). Yarıda kesilirse dosyayı yeniden koşun: geride kalan INVALID indeksi düşürüp yeniden kurar. Son satır `DO` ise indeks geçerlidir. 3. adım dosyayı yeniden koşar ve `already exists, skipping` yazar.
- [ ] 0d. **`SystemAlert` tekilleştirme anahtarı kısmi indeksi (NG-551).** Canlıya uygulama ayrı onay ister. Dosya 3. adımın listesinde (`apply-order.txt`) olduğundan bu onay gelmeden bu sürüm canlıya alınmaz. Sahip rolüyle:
  ```bash
  psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f prisma/migrations/add-systemalert-dedupe-key-index.sql
  ```
  0c'den farkı: indeks `schema.prisma`'da yok (Prisma ifade/kısmi indeksi yazamaz), yani 1. adımdaki `db push` onu ne kurar ne düşürür. Sıra bu yüzden zorunlu değil; ayrı koşmak, kurulumu sürümün geri kalanından ayırmak içindir. Koşulmazsa 3. adım aynı dosyayı aynı biçimde kurar. Dosya CONCURRENTLY kurar: `SystemAlert` yazmaları (`recordAlert`, bütün uyarılar) sürer (100 bin satırda ölçüldü: kurulum sırasında INSERT 3 ms). Bu yüzden `-1`/`--single-transaction` ile koşmayın; `CONCURRENTLY cannot run inside a transaction block` hatası bağlantının bir işlem içinde olduğunu gösterir. Açık kalmış eski bir işlem varsa kurulum `waiting for old snapshots` aşamasında bekler (0c'deki sorgu). Yarıda kesilirse dosyayı yeniden koşun: geride kalan INVALID indeksi düşürüp yeniden kurar. Aynı adda ama başka tanımlı bir indeks varsa dosya `has another definition` ile durur: o indeksi `DROP INDEX CONCURRENTLY` ile düşürüp yeniden koşun. Son satır `DO` ise indeks geçerlidir. Geri alma: `scripts/apply-migrations.sh --down add-systemalert-dedupe-key-index.down.sql` (yalnız indeks; veri değişmez).
- [ ] 0e. **`Evidence.category` varsayılanı kalkar, onay `db push`'tan önce (NG-605, `drop-evidence-category-default.sql`).** Canlıya uygulama ayrı onay ister. Dosya 3. adımın listesindedir (`apply-order.txt`), ama 1. adımdaki `db push` de aynı varsayılanı düşürür; onay ve aşağıdaki sayım bu yüzden **1. adımdan önce** gelir, onay yoksa 1. adıma geçilmez. Satır değişmez, sütun NOT NULL kalır, tekrar koşmak güvenlidir. Eski web sürümleri de (NG-589 öncesi dahil) kategoriyi her zaman yazar; bu yüzden web'den önce uygulanabilir. Önce salt okuma sayım (sahip rolüyle):
  ```sql
  BEGIN READ ONLY;
  SET LOCAL app.system_scope = 'on';
  SELECT category, kind, count(*) FROM "Evidence" GROUP BY 1, 2 ORDER BY 1, 2;
  ROLLBACK;
  ```
  22.12.2026 ölçümü: 5 satır, `category = 'certificate'` olan **0**; bu yüzden eşleme SQL'i yok. Sayım artık 0 değilse migration yine uygulanabilir (okuyucu o satırları `kind` üzerinden eşler), satırların düzeltilmesi ayrı karardır. 3. adımdan sonra kontrol: `SELECT column_default, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Evidence' AND column_name = 'category';` → `NULL`, `NO`. Geri dönüş: `drop-evidence-category-default.down.sql` (§3.2).
- [ ] 0a. **Go-live ön kontrolü R-1** (TASK-MUOG51GJ3PUOG; kaynak `docs/agent-results/TASK-MUOEY2GBFHY7U-crw2-fb.md` §Riskler R-1). 1. adımdan (`db push`) **önce**, sahip rolüyle:
  ```bash
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/golive/r1-topicmatch-check.sql
  ```
  Betik yalnız okur (`BEGIN READ ONLY` … `ROLLBACK`; yazma denemesi `cannot execute … in a read-only transaction` verir). K1 anahtarının NULLS NOT DISTINCT olup olmadığına ve aynı (tenantId, topicId) için birden fazla K1 satırı (`opportunityId IS NULL`) bulunup bulunmadığına bakar. Çıkış kodu her durumda 0'dır; kararı son satır verir:
  - `R1_SONUC | TEMIZ` (anahtar `t`, mükerrer 0) → devam.
  - `R1_SONUC | DB_PUSH_ONCESI` (boş DB, `TopicMatch` yok) → devam. Kontrolü 1. adımdan sonra, 3. adımdan önce bir kez daha koşun.
  - `R1_SONUC | NULLS_DISTINCT` (anahtar `f`, mükerrer 0) ya da `ANAHTAR_YOK` → devam. 3. adımdaki `topicmatch-per-opportunity` anahtarı tek komutta NULLS NOT DISTINCT'e çevirir.
  - `R1_SONUC | DUR_MUKERRER` (mükerrer çiftler üstte listelenir) → **DUR.** Temizlik kararı patronundur (K1 türetilmiş veridir, yeniden hesaplanır). Bu durumda 3. adım `topicmatch-per-opportunity/migration.sql` içinde `could not create unique index … is duplicated` ile durur (exit 3). Veri silmez, eski anahtar yerinde kalır (ölçüldü: satır sayısı ve içerik md5'i önce ve sonra aynı; `docs/agent-results/TASK-MUOG51GJ3PUOG-devop-fb-ekler/B2-migration-durur.txt`). Mükerrerleri elle silmeyin.
  - `R1_SONUC | RLS_KOR` → sayım güvenilmez: rol FORCE RLS altında satırları göremiyor (`system_scope` politikası yok ve rol süper kullanıcı değil). Süper kullanıcıyla ya da `pnpm db:rls` sonrası yeniden koşun.
  Betik `SET LOCAL app.system_scope = 'on'` ile yalnız kendi işlemi için RLS kapsamını açar. Bu satırı çıkarmayın: `TopicMatch` FORCE RLS altındadır ve süper kullanıcı olmayan rol kapsam olmadan 0 satır görür; mükerrer varken `NULLS_DISTINCT` diye yanlış "devam" sonucu çıkar (ölçüldü, aynı ekler `B3-rls-kapsam.txt`).
- [ ] 1. `pnpm exec prisma db push` — **`--accept-data-loss` VERMEYİN**. Veri kaybı gerektiren bir fark varsa komut durur; o durumda dur ve incele. `DATABASE_URL` §2.1'deki `verify-full&sslrootcert` sonekini taşır; Prisma CLI'nın TLS doğrulamasını `prisma.config.ts` kurar (TASK-MUOG51GJ3PUOG Y-1). Önce salt-okuma kontrol: `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code > /dev/null; echo $?` → `0` (fark yok) ya da `2` (fark var) bağlandı demektir; `P1011 … certificate was not trusted` → CA ya da ana bilgisayar adı yanlış, **dur** (doğrulamasız bağlanmaz). `sslrootcert not found` → CA yolu yanlış.
- [ ] 2. `pnpm db:rls-role` — `fabrika_app` rolü (sonraki adımların `GRANT … TO fabrika_app` satırları bunu arar) ve ADR-0013 ile `fabrika_system` rolü (`DATABASE_URL_SYSTEM`, sistem kapsamının ikinci havuzu; `enter_system_scope` yalnız bu role açık). Canlıda bu rol ve env anahtarı ayrı onayla geçer; `fabrika_system` olmadan `withSystemScope` kapalı kalır (fail-closed).
  - Dolu DB güncelleme yolu (NG-581; tablolar zaten varken `db push` koşulmadıysa): sıra `migrate → rls-role → rls → migrate → rls → verify` (RUNBOOK §4-C). Ayrı bir kurulum sırası değil, yalnız bu yol için geçerli; ilk kurulumda yukarıdaki sıra (1 → 2 → 2b → 3 → 4) geçerlidir. `rls-role` sahip rolle iki kez koşulabilir; `DATABASE_URL_SYSTEM` `.env.prod`'da dolu olmalı (`ops.sh rls-role` bunu denetler). `scripts/setup-rls-role.ts` yalnız `localhost`, `127.0.0.1` ve `postgres` hostlarını kabul eder.
- [ ] 2a. **Eski worker'ı durdur. ZORUNLU, atlanamaz.** Yeni sürümün `legacyClaims` koruması bu adımın yerini tutmaz; yalnız bir sırayı kapatır (gerekçe ve ölçüm aşağıda, **Claim taşıma penceresi**). Yeni worker §3.3'te kalkana kadar bu DB'de hiçbir worker koşmaz.
  - **İlk canlı kurulumda** eski worker yoktur. 2a o zaman yalnız "bu DB'ye bağlı koşan bir worker yok" kontrolüdür: aşağıdaki (b) ve (c) adımları.
  - (a) Durdur: SIGTERM gönder. Worker elindeki işi bitirir ve `graceful shutdown complete` yazar. Konteynerdeyse `docker stop -t 300 <eski-worker>` kullanın; bu repodaki compose ile `docker compose --profile app stop -t 300 fabrika-worker`. Docker varsayılan olarak 10 sn sonra SIGKILL gönderir; `-t` değerini bir M4 koşusundan uzun tutun (koşu süresi ölçülmedi, 300 bir varsayımdır). Compose servisinde `stop_grace_period` yok, yani `docker compose up` konteyneri yeniden oluştururken eskisini 10 sn sonra öldürür: önce `stop -t 300`, sonra `up`.
  - (b) Durduğunu kontrol et: logun son satırlarında `graceful shutdown complete` görünmeli. Sonra sahip rolüyle (worker ayrı bir `JOBS_DATABASE_URL` rolüyle bağlanıyorsa `graphile_worker` şemasını o rol kurmuştur; sahip rolü okuyamazsa o rolle) `SELECT count(*) FROM graphile_worker.jobs WHERE locked_at IS NOT NULL;` → **0** olmalı. 0 değilse ve hiçbir worker koşmuyorsa, iş yarıda öldürülmüştür (ör. SIGKILL). Kilit 4 saat sonra düşer ve iş yeni worker'da yeniden koşar; M4 için bu zararsızdır (yeni kod eski claim'i okur). Ama 0 değilse ve bir worker hâlâ bağlıysa, **devam etmeyin**: o worker'ı bulun ve durdurun.
  - (c) Bugünkü eski claim'lerin listesini al (3. adımdan **önce**). Bu liste aşağıdaki tespit kontrolünün tabanıdır:
    ```bash
    cat > m4-claims.sql <<'SQL'
    BEGIN;
    SELECT enter_system_scope('platform-aggregate') \g /dev/null
    SELECT DISTINCT "userId" COLLATE "C" FROM "Membership"
     WHERE "staleDigestOn" >= (now() AT TIME ZONE 'UTC')::date ORDER BY 1;
    COMMIT;
    SQL
    psql -Atq "$DATABASE_URL" -f m4-claims.sql > m4-claims-before.txt   # DATABASE_URL = sahip rol
    wc -l < m4-claims-before.txt                                         # sayıyı not edin (N0)
    ```
    `enter_system_scope` satırını çıkarmayın. `Membership` FORCE RLS altındadır ve süper kullanıcı olmayan sahip rolü kiracı bağlamı olmadan **0 satır** okur, yani yanlışlıkla "temiz" görünür (ölçüldü: 3 claim varken düz sorgu 0 döndü). `COLLATE "C"` ve aşağıdaki `LC_ALL=C comm` aynı bayt sırasını kullanır; DB collation'ı ile kabuk yerel ayarı farklıysa `comm` yanlış satır bildirmez.
- [ ] 2b. `pnpm db:rls` — 3. adımdan **önce** de (TASK-MUWU4ZZDJR783; CI `Prepare database` sırası). `ensure_rls` olay tetikleyicisi 1. adımda `db push`'un açtığı her yeni tabloyu kilitler. **Canlı DB-2'de tetikleyici KURULU** (ölçüldü 13.12.2026: `pg_event_trigger` → `ensure_rls`, `ddl_command_end`, fonksiyon `public.rls_auto_enable()`, sahibi `fabrika`; NG-444'te `.github/ci/supabase-ensure-rls.sql` elle uygulandı, kaynak RUNBOOK §4-D). Bu, RUNBOOK K4 kararının "kurulmaz" demesiyle ÇELİŞİYOR; karar açık. Migration dosyası olmayan `tenantId`'siz bir model (Programme gibi) bu yüzden RLS açık ve politikasız kalır. Bu adım olmadan 3. adımın son kontrolü exit 1 verir; düzeltme 4. adımdır. Bu adım `prisma/rls.sql` DISABLE döngüsüyle bu tabloların kilidini açar. Aynı zamanda kiracı tablolarının `system_scope` politikasını kurar; böylece (ii)'deki iki durma (politikasız FORCE tablo, veri içeren DB'de koşu ortasında FORCE) baştan oluşmaz. 4. adım yerinde kalır: migration'ların değiştirdiklerini yeniden uygular. İki kez koşmak güvenlidir (CI her push'ta iki kez koşar).
- [ ] 3. `DATABASE_URL=<sahip rol> scripts/apply-migrations.sh` — N dosya (§3.1'deki `--list | wc -l`); iki kez koşmak güvenli (CI her push'ta iki kez koşuyor). Son satır `apply-migrations: N files applied as <sahip rol>` olmalı; buradaki N, aynı commit'te `--list | wc -l` çıktısıyla aynı sayıdır.
  - **NG-605 (`drop-evidence-category-default.sql`):** onay ve ön sayım 0e adımındadır, 1. adımdan önce yapılır.
  - **NG-398 (K3-4) — migration ve kod aynı pencerede:** `expert-prereg-token-writes.sql` ile `src/lib/expert-prereg/server/*` birlikte yayınlanır. Yeni imzalar (`expert_prereg_verify(text, integer)`, `expert_prereg_reissue(text, text, text, timestamp, text)`) eski kodla çalışmaz, eski imzalar migration'da DROP edilir. Adım 3 ile web'in yeni sürümü aynı pencerede kaldırılır (adım 6); arada eski web yeni şemaya çağrı yapamaz, bu yüzden yalnız eski web + yeni şema ya da yeni web + eski şema arası bırakılmaz. Geri dönüş: `expert-prereg-token-writes.down.sql` (yeni imzaları düşürüp eskisini geri koyar) ve kodun önceki sürümü birlikte.
  - **NG-398 (K3-2, sec-gnd K3-a) — ham token ve log:** verify/reissue/rollback ham token'ı bağlı parametre olarak alır (Prisma tagged template; SQL metninde literal token yok). Ölçüm (2026-11-29, izole DB `fabrika_test_ng398`, PostgreSQL 16.16): `log_parameter_max_length_on_error` = `0`, `log_parameter_max_length` = `-1`, `log_statement` = `none`, `log_min_error_statement` = `error`, `log_min_duration_statement` = `-1`. Hata veren bağlı parametreli bir çağrıda log `ERROR` ve `STATEMENT: select $1::text, …` yazdı; `parameters:` satırı çıkmadı, ham token logda 0 kez geçti. Hata logunda parametre yazımını `log_parameter_max_length_on_error` belirler (`0` = hiç yazma, PG varsayılanı); `log_parameter_max_length` yalnız `log_statement` / `log_min_duration_statement` ile loglanan başarılı ifadelere uygulanır, o ikisi kapalı olduğu için şu an etkisizdir. Canlıda kontrol: `SHOW log_parameter_max_length_on_error;` → `0` olmalı; ayrıca `log_statement` `none` ve `log_min_duration_statement` `-1` kalmalı (biri açılırsa `log_parameter_max_length` `0` yapılmalı, yoksa başarılı çağrıların parametreleri, ham token dahil, loglanır). Literal SQL ile elle çağrı (psql) metniyle loglanır; token'ı elle yazmayın.
  - **Hangi rolle (İNCELEME-106 I-1, TASK-MUOEGWSV8I7H0):** şemanın ve tabloların **sahibi** olan rolle. Süper kullanıcı değil, BYPASSRLS değil, **asla `fabrika_app` değil**. CI süper kullanıcıyla koşar, canlı koşmaz; aradaki iki farkı betik kendisi kapatır ya da koşmadan önce durur:
    - (i) **Parametre yetkisi GEREKMEZ (TASK-MUOG51GJ3PUOG, 01.10.2026).** Eskiden 23. dosyadan itibaren 4 fonksiyon tanımında `SET app.system_scope = 'on'` taşıyordu; PostgreSQL bunu yalnız süper kullanıcıya ya da `SET ON PARAMETER` yetkisi olan role yazdırır ve o yetkiyi yalnız süper kullanıcı verebilir. Supabase'de süper kullanıcı (`supabase_admin`) bize kapalıydı, `postgres` bu yetkiyi veremezdi (DB-1 tarihçesi; ölçüldü: `permission denied for parameter app.system_scope`). **DB-2'de (canlı, ölçüldü 13.12.2026):** `fabrika` süper kullanıcıdır (`rolsuper=t`, `rolbypassrls=t`); `fabrika_owner` `rolbypassrls=t` ama süper değildir; `fabrika_app` ne süper ne BYPASSRLS'tir (`rolsuper=f`, `rolbypassrls=f`). Fonksiyonlar artık bayrağı gövdede `set_config(..., true)` ile açıp her RETURN'den önce çağıranın değerine döndürür; hata işlemi (ya da çağıranın savepoint'ini) geri alınca bayrak da geri alınır. Sızan bir `on` bile `fabrika_app`'e bir şey açmaz (`system_scope_open()` sahip yetkisi ya da mühür ister). Betik, süper kullanıcı ya da yetkili olmayan bir rolle koşarken fonksiyon başlığında `SET app.system_scope` taşıyan bir dosya görürse **hiçbir dosyayı uygulamadan** durur ve dosyayı adıyla söyler. `prisma/migration-owner-grant.sql` kaldırıldı; daha önce verilmiş bir yetki varsa `prisma/migration-owner-grant-rollback.sql` ile geri alın.
    - (ii) **Backfill'ler FORCE RLS altında:** kiracı tabloları `FORCE ROW LEVEL SECURITY`'dir. Sahip rolü kiracı bağlamı olmadan bu tablolarda 0 satır okur ve günceller. Betik bu yüzden her dosyayı `app.system_scope = 'on'` oturumuyla koşar. Bu, `prisma/rls.sql`'in mevcut `system_scope` politikasını açar; politika değişmez, hiçbir rol BYPASSRLS almaz. Bu olmadan 8 backfill dosyası sessizce 0 satır güncelliyordu. `retire-eur-plan-ladder.sql` ise emekli planı silip abonelikleri silinmiş plana işaret eder bırakıyordu (ölçüldü, TASK-MUOEGWSV8I7H0 §2.2). `system_scope` politikası olmayan bir FORCE tablo varsa betik **koşmadan önce** durur ve tabloları listeler. Çözüm: önce `pnpm db:rls`, sonra betiği yeniden koşun. Taze bir DB'de ilk koşudan sonra `db:rls`'ten önce yapılan ikinci koşu bu yüzden durur. Beklenen davranış budur. Ön-kontrolün göremediği durum (İNCELEME-115 Ö-4, TASK-MUOGMUUAWFEQX): `db:rls` hiç koşmamış ama **veri içeren** bir DB'de tablolar koşu başında henüz FORCE değildir; bir dosya (ör. `add-feedback.sql`) tabloyu koşu sırasında FORCE yapar ve sonraki backfill onu 0 satırla geçer. Betik bunu dosyalardan **sonra** yakalar: `system_scope` politikası olmayan bir FORCE tabloda satır varsa (`pg_stat_user_tables.n_live_tup > 0`) `these FORCE RLS tables hold rows but have no system_scope policy` der ve exit 1 verir. Bu durumda uygulamayı başlatmayın ve betiği **yalnızca yeniden koşmayın**: yeniden koşu atlanan her adımı yapmaz (ölçüldü: `rename-feedback-alert-columns.sql` ikinci koşuda eski olay kimliklerini arşivlemeden siler). Koşudan önce alınan yedeği geri yükleyin, `pnpm db:rls`, sonra betik.
    - (iii) **Kalıcı varsayılan yasak:** `SET` yetkisi olan bir rol (süper kullanıcı, ya da eski (i) yetkisini almış sahip) `ALTER DATABASE … SET app.system_scope = 'on'` da yazabilir (ölçüldü). Bu, `fabrika_app` dahil her yeni oturumda kiracı yalıtımını kapatır. Betik böyle bir varsayılan görürse, koşudan önce ya da sonra, exit 1 verir. Sahip rolü zaten kendi tablolarında RLS'yi kapatabilir, yani bu yeni bir güç değildir. Ama sessiz bir yoldur. **Asla elle yazmayın.**
  - **Doğrulama sorgusu** (sahip rolüyle, 3. adımdan sonra; beklenen tek satır `<sahip rol>|f|f|f|0|0`):
    ```sql
    SELECT current_user,
           r.rolsuper, r.rolbypassrls,
           has_parameter_privilege('app.system_scope', 'SET')                  AS can_set,
           has_parameter_privilege('fabrika_app', 'app.system_scope', 'SET')::int AS app_can_set,
           (SELECT count(*) FROM pg_db_role_setting s, unnest(s.setconfig) c
             WHERE c LIKE 'app.system\_scope=%')                                AS stored_defaults
      FROM pg_roles r WHERE r.rolname = current_user;
    ```
    Ardından 5. adımdaki `pnpm rls:verify` (`fabrika_app` ile) kiracı yalıtımının sürdüğünü ölçer.
  - **Zincir `m4-stale-digest-user-claim.sql`'de `deadlock detected` ile durursa** (R-2 Ö-1, TASK-MUPBP1QYZ9993; kaynak `docs/agent-results/TASK-MUPBP1QYZ9993-crw-fb.md` §3 Ö-1): sorun yok, **aynı komutu yeniden koşun**. Bu durumda psql exit 3 verir, `ON_ERROR_STOP` ile zincir durur ve son satır `N files applied` olmaz. Neden: dosyanın DO bloğu önce `Membership` üzerinde ACCESS EXCLUSIVE kilit alır, sonra `User` satırlarını günceller. Aynı anda bir backfill hedefi `User` satırını kilitleyip `Membership`'e dokunan bir uygulama işlemi (ör. hesap silme cascade'i) kilitleri ters sırada ister. DO bütünüyle geri alınır: `Membership` FORCE RLS `true` kalır, veri kaybı olmaz (ölçüldü 3/3). Dosya idempotenttir, listede ondan önceki ve sonraki dosyalar da öyledir (yukarıda: iki kez koşmak güvenli). Bu yüzden yeniden koşu yeterlidir; son satır `N files applied` olmalı. Olasılık düşüktür: yalnız ilk yayında, eski sürümün `Membership` claim'i yazdığı kullanıcılarda ve tek ifadelik bir kullanıcı silmenin kısa penceresinde. Bu not **yalnız** `deadlock detected` içindir. Betik `these FORCE RLS tables hold rows but have no system_scope policy` ile durursa yeniden koşmayın, yukarıdaki (ii)'yi uygulayın.
  - (iii) **Supabase `ensure_rls` (TASK-MUWDA86A7U4LK):** canlı projedeki olay tetikleyicisi `public`'te açılan her yeni tabloda RLS'i açar. `tenantId`'siz, politikasız bir tabloda (SYSTEM_WIDE) bu, `fabrika_app` için tam ret demektir: 0 satır görür, her INSERT reddedilir (BlogPost, 06.10.2026). Kural: böyle bir tabloyu açan migration, `CREATE TABLE`'dan hemen sonra `ALTER TABLE "<T>" DISABLE ROW LEVEL SECURITY;` satırını taşır ve tablo `scripts/rls-models.ts` SYSTEM_WIDE listesine ve `prisma/rls.sql` DISABLE döngüsüne eklenir (`prisma/migrations/apply-order.txt` başlığı). Betiğin son kontrolü, RLS'i açık ama hiç politikası olmayan `tenantId`'siz bir tablo görürse exit 1 verir; o durumda uygulamayı başlatmayın. Kiracı tablosu için yalnız "`pnpm db:rls` koşun" hatırlatması yazar. 2b atlandıysa ve son kontrolün adını verdiği tablo `prisma/rls.sql` DISABLE döngüsündeyse: `pnpm db:rls`, sonra 3. adımı yeniden koşun. Döngüde değilse yukarıdaki kural geçerlidir (migration'a DISABLE satırı + listelere ekleme); `db:rls` bunu çözmez. `pnpm rls:verify` aynı durumu her tablo için yakalar. Tetikleyiciye dokunmayın. Supabase'de platformun nesnesidir; DB-2'de NG-444'te elle kurulmuştur (RUNBOOK §4-D) ve 13.12.2026 ölçümünde kuruludur. K4 ile çelişkisi (kurulsun mu, kaldırılsın mı) karar bekliyor.
  - Down dosyaları (§3.2) da aynı betikle ve aynı sahip rolüyle koşulur: `DATABASE_URL=<sahip rol> scripts/apply-migrations.sh --down <dosya>.down.sql`. Düz `psql -f` ile koşulan down dosyası ilk satırında durur (İNCELEME-115 Ö-2, §3.2).
- [ ] 4. `pnpm db:rls` — kiracı politikaları + sistem kapsamı fonksiyonları.
  - `system_scope` politikası imzalıdır (TASK-MUOGMQK3JAH4Y, ADR-0009): `fabrika_app` için yalnız `enter_system_scope()` açar; düz `SET app.system_scope` yalnız tablonun sahibi rolde işe yarar (apply-migrations oturumu, SECURITY DEFINER fonksiyonlar). `rls.sql` sırrı `fabrika_private.system_scope_key` tablosunda tutar ve ilk koşuda `CREATE SCHEMA fabrika_private` yapar. Bu yüzden onu koşan rolün veritabanında şema oluşturma yetkisi olmalı (DB sahibi olan migration rolünde var). NG-529 (ADR-0013 C): `public.identity_create_user` ve `fabrika_private.system_scope_seal` sahibi `fabrika_system` olarak atanır; bunun için `db:rls`'i koşan rol `fabrika_system` rolünün üyesi (ya da süper kullanıcı) olmalı, yoksa `ALTER FUNCTION … OWNER TO` hata verir ve `prisma/rls.sql` yarıda durur (sessizce geçmez; `db:rls` sıfırdan olmayan çıkış kodu döner). Üyeliği 2. adım (`pnpm db:rls-role`, `prisma/rls-system-role.sql` 4. adım) verir: `public."Tenant"` tablosunun süper kullanıcı olmayan sahibine `GRANT fabrika_system TO <sahip>` (tek yön; `fabrika_system` sahibin üyesi olmaz). `fabrika_system`'e `public` şemasında CREATE kalıcı verilmez; `rls.sql` sahiplik devri için onu aynı DO bloğunda verip geri alır. Canlıda bu adımdan sonra kontrol: `select pg_has_role('<sahip>', 'fabrika_system', 'MEMBER')` → `t` (henüz canlıda koşulmadı; `tests/migration-owner-chain.live.test.ts` süper kullanıcı olmayan sahip yolunu ölçer). Sır yenileme: `TRUNCATE fabrika_private.system_scope_key` + `pnpm db:rls`. O anda açık işlemlerde kapsam, işlem bitene kadar kapalı kalır.
- [ ] 5. `pnpm rls:verify --require-db` gerçek `fabrika_app` ile exit 0 (`--require-db`: DB'ye ulaşılamazsa exit 1; bayraksız sürüm ATLANDI deyip exit 0 verir). Supabase'de ayrıca `anon`/`authenticated`'ın şema sahibinin hiçbir fonksiyonunu çağıramadığını denetler (R-S2). DB-2'de bu roller YOK (ölçüldü 13.12.2026: `pg_roles`'ta `anon`/`authenticated` yok). NG-571: bu yüzden denetim role bağlı değildir; `public` ve `fabrika_private`'taki, uzantıya ait olmayan hiçbir fonksiyonda `PUBLIC` EXECUTE olamaz (exit 1; onarım `pnpm db:rls`). NG-567'nin saydığı 118 sayısı izole kurulumda birebir pgvector'un kendi fonksiyonlarıdır (SECURITY INVOKER, tablo okumaz); onlardan `PUBLIC` geri ALINMAZ, yoksa `fabrika_app` `<=>` ve `::vector` kullanamaz. Kiracı tablolarında `FORCE ROW LEVEL SECURITY` da denetlenir (bir migration FORCE'u kapatıp geri koymazsa exit 1). **Kiracı satırı yokken (henüz hiç kiracı yok) exit 1 beklenir** (kısmi ölçüm, NG-528): ilk kurulumda `deploy/vps/ops.sh verify-first-install` (`deploy/vps/RUNBOOK.md` §4-B adım 7), ilk kiracıdan sonra `deploy/vps/ops.sh verify` ile `✅` görülür. Bu belgedeki öteki `rls:verify … exit 0` beklentileri de (§2.1 `DATABASE_URL` satırı, 2c(ii), cookie-consent sıra notu, §4.2 adım 3) en az bir kiracı satırı varsayar.
  - **Eşzamanlılık (NG-617): `pnpm rls:verify` migration (3. adım) ya da başka bir DDL ile aynı anda koşulmaz.** Ölçüm, snapshot'ı açık tutarken okuduğu tablolara ACCESS SHARE kilidi tutar; araya giren DDL bu kilidin arkasında bekler. Koşu artık sonsuza dek asılı kalmaz (her kilit beklemesi `SNAPSHOT_LOCK_TIMEOUT` = 2 sn ile sınırlı, denemeler arasında 2 sn kilitsiz durur, 10 denemeden sonra kırmızı biter; NG-620), ama migration'ı ve o tabloya gelen istekleri o süre bekletebilir. Sıra: önce migration, sonra `rls:verify`.
- [ ] 6. **Web**'i yeni sürümle kaldır, sonra worker (§3.3).

**Claim taşıma penceresi (İNCELEME-95 B-1, İNCELEME-102 Y-1; TASK-MUOADTEOQVL4Z, TASK-MUOBQUZJGRYV9):** `m4-stale-digest-user-claim.sql` M4 özetinin günlük claim'ini `Membership.staleDigestOn`'dan `User.staleDigestOn`'a taşır. O ana kadarki claim'leri de bir kez `Membership` → `User` yönünde kopyalar (backfill). İki sürüm artık claim'i iki ayrı yerde tutar:

- **Eski** sürüm (f7a6dcf5 öncesi) yalnız `Membership.staleDigestOn`'u okur ve yazar. Yeni sürümün claim'ini **göremez**.
- **Yeni** sürüm `User.staleDigestOn`'a yazar. Ayrıca bugünkü eski claim'i de okur (`stale-reminder.ts` `legacyClaims`).

Bu yüzden koruma **tek yönlüdür**. İkinci özet, bir kullanıcının o UTC gününde her iki sürümden de özet alması demektir. İzole ortamda gerçek eski/yeni worker ve mailpit ile ölçüldü (İNCELEME-102, `docs/agent-results/TASK-MUOB16SD93PD9-crw-fb.md` §2.1):

| 3. adımdan sonra aynı UTC gününde sıra | Sonuç | Neden |
|---|---|---|
| 2a uygulandı: eski worker 3. adımdan önce durdu | **1 özet** | Eski claim backfill ile `User`'a kopyalandı |
| 2a atlandı: önce **eski** worker iş aldı, sonra yeni | **1 özet** | Yeni sürüm `legacyClaims` ile eski claim'i gördü |
| 2a atlandı: önce **yeni** worker iş aldı, sonra eski | **2 özet** | Eski sürüm `User` claim'ini okuyamaz |

Son satırda eski worker'ın iş alması için 07:00 cron tiki gerekmez. graphile-worker kaçan tiki `_private_known_crontabs.last_execution`'dan başlayarak doldurur ve iki sürüm aynı cron kimliğini (`m4-stale-relationships`) paylaşır. Yani bir tiki hangi worker koştuysa öbürü onu yeniden doldurmaz. İkinci işi getiren şey bir yeniden deneme ya da elle eklenen bir iştir (`pnpm jobs:enqueue`). Eski worker günlerce ayakta kalırsa bu risk her gün yeniden açılır. Bu yüzden 2a zorunludur. `legacyClaims` yalnız 2a'nın gözden kaçırdığı durumda ikinci savunmadır.

`scripts/apply-migrations.sh`'i yeniden koşmak ters yönü **kapatmaz**. Backfill yalnız `Membership` → `User` yönünde kopyalar; eski worker `User`'ı hiç okumaz.

Kaçan tik: eski worker durduğu sırada kaçan 07:00 tikini yeni worker açılışta `fill=6h` ile koşar. Yeni worker 13:00 UTC'den sonra açılırsa o günün özeti ertesi sabaha kalır. Bu bir gecikmedir, e-posta kaybı değildir.

**Tespit — eski worker 3. adımdan sonra da koştu mu?** Yeni sürüm `Membership.staleDigestOn`'a bugünü yazmaz: kodu o kolona hiç yazmaz, 3. adım yeniden koşulunca da yazmaz. `m4-stale-reminder-idempotency.sql`'in backfill'i NULL üyeliklere son damga gününü yazar, ama `User.staleDigestOn`'u o günü zaten kapsayan kullanıcıyı atlar. Yeni sürüm damgayı claim'le aynı anda (aynı `now`) attığı için kendi gönderdiği her özet bu koşula girer. Bu atlama olmadan, yeni worker özet gönderdikten sonra zinciri aynı gün yeniden koşmak (ikinci yayın, hotfix) tespiti eski worker olmadan da tetikliyordu (İNCELEME-106 Y-1, ölçüldü; düzeltme TASK-MUOBQUZJGRYV9). Bu yüzden 3. adımdan sonra o kolona düşen yeni bir claim, eski bir worker'ın hâlâ koştuğunu gösterir. İstisna (dar): aynı gün başka bir kullanıcıya özetle bildirilmiş bir ilişkinin sahibi değişir ve yeni sahip o gün özet almamışsa, zincirin yeniden koşusu yeni sahibe bu claim'i yazar. Bu yüzden aşağıdaki 1. adımda önce log ile doğrulayın.

- [ ] Yeni worker kalktıktan sonra ve **aynı UTC gününün sonundan önce** (23:59 UTC; en iyisi 13:00 UTC'den sonra, telafi penceresi kapanınca) 2a (c)'deki dosyayı yeniden koşun:
  ```bash
  psql -Atq "$DATABASE_URL" -f m4-claims.sql > m4-claims-after.txt
  LC_ALL=C comm -13 m4-claims-before.txt m4-claims-after.txt     # boş olmalı
  ```
  Sonuç boşsa pencere kapalıdır. Başka bir şey yapmayın.
- [ ] Ertesi UTC günü aynı dosyayı bir kez daha koşun. Çıktı **tamamen boş** olmalıdır: yayından sonraki hiçbir günde `Membership` claim'i olmaz.

Bu iki kontrolden birinin çıktısı boş değilse:

1. **Eski worker hâlâ bir yerde koşuyor.** Onu hemen bulun ve 2a (a)–(b) ile durdurun. Önce aşağıdaki log satırıyla ya da bağlantıyla doğrulayın; ikisi de yoksa yukarıdaki dar istisnayı (aynı gün sahip değişikliği + zincirin yeniden koşusu) düşünün. Bağlı istemcileri görmek için sahip rolüyle: `SELECT usename, client_addr, application_name, backend_start FROM pg_stat_activity WHERE datname = current_database();` Bilinen web ve yeni worker dışındaki bağlantı eski worker adayıdır. graphile-worker ve Prisma bağlantılarında `application_name` boştur (yalnız kilit havuzu ayarlar, `src/lib/db.ts`), yani aynı rolle bağlanan iki worker yalnız `client_addr` ve `backend_start` ile ayrılır: `backend_start`'ı yeni worker'ın açılış saatinden **eski** olan bağlantılar eski worker adayıdır. Worker kuyruğa `JOBS_DATABASE_URL` ile (yoksa `DATABASE_URL`) bağlanır; bu genelde sahip roldür. Süper kullanıcı olmayan bir rol, başka rollerin satırlarında `client_addr`'ı boş görür (`pg_read_all_stats` rolü bunu açar). Konteyner ortamında logdan da görülür: `docker logs --timestamps --since <3. adımın saati> <eski-worker> 2>&1 | grep '\[m4-stale-relationships\] DONE'`. Satırdaki `"digestsSent":N`, o koşunun gönderdiği özet sayısıdır.
2. **Kaç kişiye ikinci özet gitti?** İki sürümün de bugün claim yazdığı kullanıcılar, 2a (c) listesinde olanlar hariç:
   ```bash
   cat > m4-double.sql <<'SQL'
   BEGIN;
   SELECT enter_system_scope('platform-aggregate') \g /dev/null
   SELECT DISTINCT m."userId" COLLATE "C" FROM "Membership" m JOIN "User" u ON u.id = m."userId"
    WHERE m."staleDigestOn" >= (now() AT TIME ZONE 'UTC')::date
      AND u."staleDigestOn" >= (now() AT TIME ZONE 'UTC')::date ORDER BY 1;
   COMMIT;
   SQL
   psql -Atq "$DATABASE_URL" -f m4-double.sql | LC_ALL=C comm -23 - m4-claims-before.txt | wc -l
   ```
   Bu, tablonun üçüncü satırıdır (ölçülen durumda doğru kullanıcıyı buldu). Tespit çıktısı boş değil ama bu sayı 0 ise, eski worker yeni worker'dan **önce** koşmuş ve `legacyClaims` ikinci özeti engellemiştir. **Sayıyı zinciri yeniden koşmadan önce alın.** Zincir, eski worker'ın claim'inden sonra yeniden koşulursa `m4-stale-digest-user-claim.sql` backfill'i o claim'i `User`'a da kopyalar. Bu kopya korumanın parçasıdır. Ama bundan sonra sayı, eski worker'ın önce koştuğu ve **tek** özet alan kullanıcıları da içerir, yani yalnız üst sınırdır (TASK-MUOBQUZJGRYV9 ölçümü: eski worker önce, yeni sonra: 1 e-posta; sayı yeniden koşudan önce 0, sonra 1). Yine de 1. adım gereklidir: eski worker ayakta kaldıkça her gün bir yeniden deneme ya da elle eklenen iş ikinci özeti gönderebilir.
3. **Veriyi elle düzeltmeyin.** Claim'ler gün bazlıdır; eski worker durunca ertesi gün kendiliğinden düzelir. `Membership.staleDigestOn`'u silmek ya da `apply-migrations.sh`'i yeniden koşmak ikinci özeti geri almaz. Giden e-posta geri alınamaz. Olayı yayın notuna **yalnız sayı** olarak yazın, adres ya da ad yazmayın.

**`legacyClaims` ne zaman kaldırılır (İNCELEME-102 Ö-4):** Okuma yalnız `>= bugün` claim'lerine bakar. Eski worker tamamen durduktan sonraki UTC gününden itibaren işlevsizdir. `Membership.staleDigestOn` kolonuyla **aynı yayında** kaldırılır, ancak şu üç koşulun hepsi sağlanınca:
- Her ortamda (canlı, staging, varsa demo) yayından sonraki bir günde `m4-claims.sql` boş döner. Yani hiçbir yerde f7a6dcf5 öncesi bir worker yok. (Zincirin o gün yeniden koşulması bu sonucu bozmaz; yukarıdaki backfill atlaması.)
- f7a6dcf5 öncesine geri dönüş planı yok.
- Kaldıran kart, kolonu şemadan çıkarınca `tsc`'nin verdiği hataların hepsini kapatır: `legacyClaims` ve çağrısı, ayrıca `tests/stale-relationship-reminder.live.test.ts`'deki B-1, T-3 ve eski üyelik claim'i testleri (İNCELEME-102 ölçümü: 10 hata). Aynı kart, veri içeren bir kolonun `prisma db push` (`--accept-data-loss` yasak) ile nasıl düşürüleceğini de yazmalıdır: düşürme dosyası push'tan önce mi koşacak, yoksa kolon önce NULL'lanacak mı?

Yalnız `legacyClaims`'i kaldırıp kolonu bırakmak, eski worker kalmışsa tablonun ikinci satırını da 2 özete çevirir. Kolon düşürüldükten sonra hâlâ koşan bir eski worker ise hata verir (`tenantsFailed`) ve özet göndermez.

**Bilinen pencere (İNCELEME-12 K-6):** zincir koşarken 23. dosya (`add-agency-invite-code.sql`) ile 30. dosya (`agency-invite-no-max-uses.sql`) arasında `redeem_agency_invite()` eski gövdededir: `maxUses = NULL` olan davet kodları reddedilir (ölçüm: 23.–30. dosyalar 1,2 sn). Düşük trafik saatinde koşun; zincir yarıda kalırsa pencere açık kalır. Kontrol: `SELECT prosrc LIKE '%maxUses%' FROM pg_proc WHERE proname = 'redeem_agency_invite';` → `false` olmalı. İlk canlı kurulumda (boş DB, kullanıcı yok) bu pencere etkisizdir.

**Seed notu (NG-529 Ö-2):** `pnpm db:seed`, `pnpm db:rls` uygulanmış bir DB ister (`enter_system_scope`); sıra `db:rls` → `db:seed`.

**Cookie-consent sıra notu (NG-367, SEC NG-367 N-2):** `db:rls` ile uygulama dağıtımı aynı pencerede yapılır: önce migration'lar ve `pnpm db:rls`, sonra uygulama. Yeni kod `enter_system_scope('cookie-consent')` çağırır; `rls.sql` eskiyken bu amaç bilinmez ve `/api/cookie-consent` 500 döner, rıza kaydı yazılmaz (izole DB'de ölçüldü: POST 500, DB'de 0 satır). Ters yönde de bir pencere var: yeni `rls.sql` uygulandıktan sonra eski kod `public-intake` ile yazmayı dener ve `CookieConsentRecord` politikası bunu reddeder (ölçülmedi, politikadan çıkarım). Bu yüzden iki adım arasını kısa tutun. Dağıtımdan sonra `pnpm rls:verify --require-db` exit 0 ve `POST /api/cookie-consent` 201 görülmeden adımı kapatmayın.

### 3.1a NG-635 bölgesel programlar — canlıda KOŞULMADI (yayın kararı bekliyor)

Bu adım yalnız dev/izole DB'de doğrulandı. Canlıya ancak patron onayıyla, sırayla:

1. `prisma/migrations/add-regional-programs.sql` — `apply-migrations.sh` zincirinde (apply-order.txt). Eklemeli; yeni iki tablo ve bir salt okunur görünüm (`PublishedRegionalProgram`), mevcut veriye dokunmaz.
2. `prisma/rls.sql` (`pnpm db:rls`) — iki tablonun `system_scope` politikası.
3. Bölgesel program yükleme (yalnız 26 ajans + 81 il; eklemeli, yönetici değişikliğini ezmez). Komut, sahip rolüyle (`DATABASE_URL` = tablonun sahibi; uygulama rolü `fabrika_app` değil). Gerekçe (NG-646 N-3): iki tabloda `FORCE ROW LEVEL SECURITY` yok, sahip RLS'ten muaf; betik `system_scope` açmadığı için `system_scope` politikası (`prisma/rls.sql` predicate'inin `pg_has_role(... relowner ...)` dalı, yani sahip dalı, dâhil) burada hiç devreye girmez. Politika sahibi kabul etmiyor diye değil. `fabrika_app` politikaya tabidir ve satır göremez/yazamaz. Canlıda:
   ```bash
   deploy/vps/ops.sh seed-regional-programs
   ```
   İzole/geliştirme veritabanında aynı betik: `DATABASE_URL=<sahip rol> pnpm db:seed-regional-programs`.
   Beklenen son satır: `Regional programs seeded (26 agencies added, 81 provinces added, 0 kept as the admin set them).` İlk kurulumda; sonra koşulursa `0 agencies added`. Bu betik `prisma/seed.ts` (`pnpm db:seed`, `ops.sh seed`) DEĞİL: tam seed plan fiyatlarını, şablon adını ve blog yazılarını varsayılana çevirir. Canlıda tam seed yerine yalnız bu komut koşulur. Betik yalnız `RegionalProgram` ve `RegionalProgramProvince` yazar (NG-638 E-1 ölçümü: Plan, PlanVersion, ConceptTemplate ve blog satırları aynı kalır).
4. Doğrulama (salt okuma): `SELECT count(*) FROM "RegionalProgram";` → 26; `SELECT count(*) FROM "RegionalProgramProvince";` → 81; `SELECT count(*) FROM "RegionalProgram" WHERE published;` → 26; `SELECT count(*) FROM "PublishedRegionalProgram";` → 26 (ilk kurulumda; yönetici yayından kaldırdıysa daha az).

Geri alma: `add-regional-programs.down.sql` yalnız satır yokken çalışır; canlıda ajans satırları girildiyse önce dışa aktarılır.

### 3.1b NG-657 ücretsiz plan çağrı listesi — canlıda KOŞULMADI (patron onayı bekliyor)

Değişiklik: `ng-free` planına `call_search` (sınırsız) eklendi; Dış API'nin çağrı listesi (`/api/v1/calls`) ayrı `call_api` özelliğine taşındı (Temel ve üstü). İki satır grubunun yönü terstir, bu yüzden veri iki parçada gider: **ücretli planların `call_api` satırları koddan ÖNCE (migration), ücretsizin `call_search` satırı koddan SONRA (katalog seed'i).**

| Katalog | Eski kod | Yeni kod |
|---|---|---|
| Eski (`call_api` yok) | bugünkü durum | **ücretli ve denemedeki kiracı `/api/v1/calls`'ta 403 alır (kesinti)** |
| Ara (migration koştu) | bugünkü durumla aynı; bilinmeyen `call_api` satırı yok sayılır | ücretli ve deneme 200; ücretsiz kapalı |
| Yeni (seed koştu) | **ücretsize API açılır** | hedef durum |

Kalın iki birleşim hiçbir adımda oluşmamalıdır (üretim derlemesi ve izole DB'de HTTP ile ölçüldü, NG-657). Sıra:

1. **Koddan önce:** `prisma/migrations/add-ng-call-api-feature.sql`, §3.1 adım 3'teki `apply-migrations.sh` zincirinde koşar; ayrı komut gerekmez. Tekrar koşulabilir (`ON CONFLICT DO NOTHING`). Doğrulama (salt okuma): `SELECT "planId", "featureKey" FROM "NgPlanFeature" WHERE "featureKey" IN ('call_search','call_api') ORDER BY 1,2;` → `ng-basic`, `ng-enterprise` ve `ng-pro` için ikişer satır; `ng-free` satırı YOK. Üç `call_api` satırı görülmeden kod yayınlanmaz.
2. **Kod yayını** (§3.1 adım 6). Eski web süreci tamamen durmadan 3. adıma geçilmez: eski kod Dış API'yi `call_search` ile açar. Doğrulama: ücretli bir kiracının API anahtarıyla `GET /api/v1/calls` 200.
3. **Koddan sonra:** canlı veritabanı sahip rolüyle (uygulama rolü `fabrika_app` değil):
   ```bash
   DATABASE_URL=<sahip rol> pnpm db:seed-nexagrant-catalog
   ```
   Beklenen son satır: `NexaGrant catalogue seeded (4 plans, 36 matrix cells, 16 price cells, 2 trial policies).` Hücre sayısı 32 → 35 (migration) → 36 (seed). Tekrar koşulabilir; var olan fiyatlara dokunmaz. Tam `db:seed` / `ops.sh seed` bu adım için KOŞULMAZ: `Plan` fiyatlarını varsayılana çevirir (bkz. 3.1a).
4. Doğrulama: 1. adımdaki sorgu artık bir satır fazla döner (`ng-free|call_search`); `ng-free|call_api` OLMAMALI. Denemesi bitmiş ücretsiz bir kiracıyla `GET /api/cagrilar` 200; aynı kiracının API anahtarıyla `GET /api/v1/calls` 403 (`NG_FEATURE_NOT_IN_PLAN`, `call_api`).

**Geri alma** (izole DB'de ölçüldü). Eski kataloğu seed ETMEYİN: seed veride olmayan hücreleri siler, yani yeni kod çalışırken `call_api`'yi de siler ve ücretli müşteriyi keser.

1. Yeni kod hâlâ canlıyken yalnız ücretsizin satırını silin (sahip rolüyle): `DELETE FROM "NgPlanFeature" WHERE "planId" = 'ng-free' AND "featureKey" = 'call_search';` → `DELETE 1`. Ücretsizin ekranı kapanır, ücretli etkilenmez.
2. Eski kodu yayınlayın. `call_api` satırları kalabilir; eski kod onları yok sayar.
3. İsteğe bağlı, yalnız yeni kod tamamen durduktan sonra: `DATABASE_URL=<sahip rol> scripts/apply-migrations.sh --down add-ng-call-api-feature.down.sql`. 1. adım atlandıysa dosya hata verip durur. Dosya hangi kodun canlı olduğunu bilemez; yeni kod canlıyken koşulursa ücretli müşteriyi keser.

Yeniden ileri alma 1. adımdan başlar.

### 3.2 Geri dönüş — HAZIR (2 not)

- Her düz dosyanın yanında `<ad>.down.sql`, klasörlünün yanında `down.sql` vardır; **ters sırayla, her dosya için bir çağrı** uygulanır. Komut (sahip rolüyle, §3.1 adım 3 ile aynı rol):
  ```bash
  DATABASE_URL=<sahip rol> scripts/apply-migrations.sh --down <ad>.down.sql        # ya da <klasör>/down.sql
  ```
  Başarıda son satır `apply-migrations: rolled back with <dosya> as <sahip rol>` olur. Betik ileri dosyalardaki kontrollerin aynısını yapar (yetki, politikasız FORCE tablo, kalıcı `app.system_scope` varsayılanı) ve dosyayı `app.system_scope = 'on'` oturumuyla koşar. **Düz `psql -f <dosya>.down.sql` kullanmayın; koşmaz da.** Her down dosyası `prisma/migration-down-guard.sql`'i içerir ve betik dışında `rollback files run with scripts/apply-migrations.sh --down <file>, not plain psql` diyerek hiçbir satırı çalıştırmadan durur (exit 3). Neden (İNCELEME-115 Ö-2, TASK-MUOGMUUAWFEQX, ölçüldü): sahip rolü bu oturum olmadan FORCE RLS tablolarında hiçbir kiracı satırı görmez. `rename-feedback-alert-columns.down.sql` o durumda **0 satırı geri yükleyip arşivi siliyor ve exit 0 veriyordu**, yani eski olay kimlikleri kalıcı olarak kayboluyordu. Aynı DB kopyasında `--down` ile bütün arşivlenmiş satırlar geri geldi (süper kullanıcıyla aynı sonuç).
- **Not 1 — down dosyası olmayan 3 migration** (ölçüm: listedeki her dosya için `.down.sql`/`down.sql` arandı):
  - `credit-ledger-grant-period.sql` — geri dönüş dosyanın **başlık yorumunda**: `DROP INDEX IF EXISTS "CreditLedger_tenantId_grantPeriod_key"; ALTER TABLE "CreditLedger" DROP COLUMN IF EXISTS "grantPeriod";`. Kredi miktarı değişmez. Yeniden ileri alındığında dosya kendi damgalarını `refId`'den (`monthly_grant:YYYY-MM`) geri üretir ve eski-iş satırlarını ayıyla işaretler; yani geri-ileri güvenli. **Ama:** geri dönüş penceresinde `credits-monthly-grant` koşarsa (ayın 1'i 06:00 UTC) tekrar koruması yoktur → geri dönüşte worker'ı `JOBS_CRON_ENABLED=false` ile tutun.
  - `add-calendar-connections/migration.sql`, `add-m9-meeting-schedule/migration.sql` — klasörlü, `down.sql` yok. İkisi de yeni tablo kurar; geri dönüş `DROP TABLE` (veri gider). Canlının ilk kurulumunda geri dönüş zaten "yedekten geri yükle"dir.
- **Not 2 — pratik kural:** şema geri dönüşü yerine **yedekten geri yükleme** (§4.2) tercih edilir; down dosyaları yalnız tek bir migration'ı geri almak içindir.
- **Not 3 — NG-577 (`add-outreach-step-send-claim`, belirsiz gönderim):** `.down.sql` `SENDING` ya da `SEND_UNCONFIRMED` satırı varken durur (exit 3, hiçbir şey değişmez). Arayüz bu satırı her zaman kapatamaz: "Taslağa al" yalnız `SEND_UNCONFIRMED` satırında çıkar, `SENDING` bayatken çıkmaz; kapalı bir seride (reddedilmiş koltuk ya da kapanmış seri) ya da yetkisiz kullanıcıda iki düğme de yoktur. Geri almadan önce her belirsiz satırı elle çözün: postanın gidip gitmediğini gönderici kutusundan doğrulayın, gittiyse `SENT` (`doneAt` dolu), gitmediyse `DRAFTED` yapın ve her değişiklik için `AuditEvent`'i elle yazın. Sıra: önce kodun önceki sürümünü yayınlayın (eski kod yeni enum değerlerini okuyamaz), sonra `--down` çalıştırın. Bu notu `send` bağlandıktan sonra yeniden gözden geçirin; o noktada belirsiz satır üretimi başlar.

### 3.3 Web ve worker dağıtım sırası (ADR-0008 §9.2) — HAZIR

İmajlar: `docker build --target runner .` (web, varsayılan son aşama) ve `docker build --target worker .` (`Dockerfile:36`). Not: hedefin adı `runner`dır, `web` değil.

İlk canlı kurulumda eski Inngest zamanlayıcısı canlıda hiç koşmadığı için 2. adım yalnız "Inngest hesabında bu uygulama kayıtlı değil" kontrolüdür:

- [ ] 1. Web'i kaldır.
- [ ] 2. Inngest panosunda FonBridge uygulaması yok ya da "Functions" boş (eski zamanlayıcı tik atmıyor).
- [ ] 3. Worker'ı `JOBS_CRON_ENABLED=false` ile kaldır (şemayı kurar; `job-queue:cron-disabled` uyarısı beklenir). Eski worker §3.1 2a'da durdurulmuş ve (b) kontrolünden geçmiş olmalı (**zorunlu**). Eski ve yeni sürümün worker'ı aynı anda koşmaz: `legacyClaims` yalnız eski → yeni sırasını korur (claim taşıma penceresi, §3.1).
- [ ] 4. Worker'ı `JOBS_CRON_ENABLED=true` ile yeniden başlat. **Tek bir** cron'lu worker yeter; iki worker aynı DB'de güvenlidir (her tik bir kez koşar).
- [ ] 5. İlk günlük tikten sonra (en geç 02:00 UTC `k1-daily-calls`) `/[locale]/admin/alerts`'te `job-queue` kaynağı ve worker logu kontrol.

Geri dönüşte sıra ters: önce worker'ı durdur, sonra web'i geri al. `m4-stale-digest-user-claim.down.sql` yeni sürümün o günkü claim'lerini üyeliklere geri kopyalamaz: geri dönüş günü yeni sürümün özet gönderdiği bir kullanıcı eski sürümden ikinci özeti alabilir. Bu, §3.1 tablosunun üçüncü satırıyla aynı durumdur. Geri dönüşü 07:00–13:00 UTC dışında yapın ya da eski worker'ı ertesi UTC gününe kadar `JOBS_CRON_ENABLED=false` ile tutun. `m4-double.sql` (§3.1) geri dönüşten sonra **koşmaz**: down dosyası `User.staleDigestOn`'u düşürür. İkinci özeti saymak için down dosyasından **önce** yeni sürümün bugünkü claim'lerini kaydedin (`User` tablosunda RLS yok):
```bash
psql -Atq "$DATABASE_URL" -c "SELECT id FROM \"User\" WHERE \"staleDigestOn\" >= (now() AT TIME ZONE 'UTC')::date ORDER BY 1" > m4-user-today.txt
```
Aynı UTC gününün sonunda `psql -Atq "$DATABASE_URL" -f m4-claims.sql | comm -12 m4-user-today.txt - | wc -l` iki özet alan kullanıcı sayısını verir (izole DB'de denendi: doğru kullanıcıyı buldu). İleri yayın aynı gün yapıldıysa 2a (c) listesindekileri çıkarın.

### 3.4 Yayın sonrası kimlik kontrolü (NG-488)

- [ ] Yayından sonra `curl -s https://nexagrant.com/api/health` çıktısındaki `commit` alanı, yayınlanan commit'in kısa hâliyle aynı mı (`git rev-parse --short=8 <commit>`)? `builtAt` de yayın saatine yakın olmalı. `commit: "unknown"` ise build'e `FB_BUILD_COMMIT` (cPanel: `build-package.sh` → `SRC_COMMIT`; VPS: `GIT_REVISION=$(git rev-parse HEAD)`) verilmemiş demektir; yayını geri almadan önce düzeltin.

---

## 4. Yedekleme ve felaket kurtarma — betik var; canlıda günlük R2 yedeği çalışıyor (17.12.2026 ölçümü)

Yerel yedek ve geri yükleme provası repoda: `pnpm backup:db` (`scripts/backup/pg-backup.sh`, `pg_dump --format=custom`, dökümü `pg_restore --list` ile okuyup SHA-256 yazar) ve `pnpm backup:restore-drill` (`scripts/backup/pg-restore-drill.sh`, ayrı bir DB'ye geri yükler, tablo başına satır sayısını iki tarafta karşılaştırır) ve `pnpm backup:restore` (`scripts/backup/pg-restore.sh`, gerçek geri yükleme: önceden oluşturulmuş **boş** bir DB'ye yükler, dolu hedefi reddeder; §4.4). Zamanlayıcı, dış kopya ve saklama katmanları (4 haftalık / 12 aylık) **henüz yok**; sunucu belli olunca kurulur.

**Durum (17.12.2026, NG-579 belge turu; lider salt-okur ölçümü):** Canlıda günlük otomatik yedek **çalışıyor**: `/etc/cron.d/fonbridge-backup` sunucu saatiyle 01:30 (İstanbul, 22:30 UTC); son otomatik yedek 2026-12-16T22:30Z (`fonbridge-20261216T223001Z.dump.age`, 9 047 840 bayt, "R2'de doğrulandı"). Ölçülmeyenler: R2 kovasının bölgesi, kovadaki saklama kuralı, bu kovadan geri yükleme. Önceki "kurulu değil" ifadesi (16.12.2026) yanlıştı; düzeltildi. AB kovasına geçiş patron kararıyla, sonra ve ayrı onayla yapılır (`deploy/vps/BACKUP-R2-KURULUM.md`).
>
> Önceki durum (2026-12-16, NG-576; canlıda doğrulanmadı; "canlıda günlük yedek ve R2 kopyası kurulu değil" iddiası 17.12'de çürütüldü): Canlı veritabanı DB-2 (VPS Postgres). DB-2 geri dönüş planı, dört senaryo ve patron kararları: `docs/DR-DB2-ROLLBACK-PLAN.md`. İzole DB'de geri yükleme provası (küçük veri): yedek 191 ms, geri yükleme 6,3 s, dolu hedef reddi exit 1, `db:rls` ve `rls:verify --require-db` yeşil. Canlı büyüklükte süre bilinmiyor; RPO/RTO ve yedek sıklığı patron kararıdır. Uygulama sunucusu belli olmadan (madde 1.2) bu bölümün 4.1 zamanlayıcısı kurulamaz; plan aşağıda.

### 4.1 Günlük yedek (canlıda çalışıyor; 17.12.2026 ölçümü)

- Yönetilen Postgres seçilirse: sağlayıcının otomatik günlük yedeği + PITR (en az 7 gün). Aşağıdaki mantıksal yedek yine de alınır (sağlayıcı dışı kopya).
- Kendi sunucumuzda (canlı): cron 01:30 sunucu saatiyle (17.12.2026 ölçümü: sunucu saati İstanbul, yani 22:30 UTC). Karar (17.12.2026, patron): cron sunucu saatinde kalır; saat dilimi değişmez, cron satırı (`30 1 * * *`) değiştirilmez. Repo dosyası (`fonbridge-backup.cron`) artık "01:30 UTC" demez; yorumu sunucu saatini ve 22:30 UTC karşılığını yazar. k1-daily-calls 02:00 UTC'de koşar; yedek 22:30 UTC'de başlar. Yedeğin süresi ölçülmedi; "02:00 UTC'den önce biter" varsayımı doğrulanmadı (BACKUP-R2-KURULUM.md §0, §6).
  `pg_dump --format=custom --no-owner --file=fonbridge-$(date -u +%F).dump "$BACKUP_DATABASE_URL"`
  - `BACKUP_DATABASE_URL`: salt okur ama RLS'i atlayabilen ayrı rol (`fabrika_app` RLS yüzünden kiracı satırlarını **göremez**; onunla alınan yedek boş çıkar).
  - `graphile_worker` şeması dahil (kuyruk durumu); `pgvector` uzantısı hedefte kurulu olmalı.
  - Saklama (karar 2026-12-16, patron): yerelde **7 gün** (`BACKUP_KEEP_DAYS`; AB geçişi boyunca yerel temizlik kapalıdır, yerel süre 7 günü aşar: `deploy/vps/BACKUP-R2-KURULUM.md` §2.5); **R2'de 30 gün** (kova yaşam döngüsü kuralı, önek `db/`, + Bucket Lock 30 gün, önek boş; betik bunları uygulamaz, Cloudflare'de tanımlanır). **Sunucu dışına** kopya, `age` ile şifreli; özel anahtar sunucuda değil, patronun kasasında (iki ayrı kopya). Kurulum adımları ve çakışma analizi: `deploy/vps/BACKUP-R2-KURULUM.md`.
  - R2 token'ı: yalnız bu kovaya sınırlı `Object Read & Write` (Cloudflare'de "yalnız yazma" izni yok; `head-object` okuma ister).
  - Ön koşul: geri yükleme ve drill için hedef kümede `fabrika_app` **ve** `fabrika_system` (ADR-0013); yedek alımı için gerekmez.
  - Başarısızlık: betik çıkış kodu ≠ 0 ve `FAIL:` satırı yerel log'a yazılır. **`SystemAlert(source='db-backup')` bugün kodda YOK** (bağlantı yazılmadı); DB çökerse de yazılamaz. Dış kalp atışı (§5.3) kurulana kadar yedek "izlenmiyor" sayılır.
- **KVKK notu:** kişisel verinin imhası (`users-scheduled-deletion`, `public-lead-cleanup` 12 ay) yedeklerde saklama süresi kadar gecikir → yedek saklama süresi (R2 30 gün, yerel 7 gün) `docs/legal/processing-register.md` §15'te yazılı; hukuk onayı bekliyor. Geri yüklemeden sonra imha işleri bir kez elle koşulur (`pnpm jobs:enqueue -- users-scheduled-deletion`, `-- public-lead-cleanup`) ki geri gelen silinmiş kayıtlar yeniden silinsin.

### 4.2 Geri yükleme testi planı (canlıdan önce bir kez, sonra ayda bir)

1. Boş bir Postgres 16 + pgvector (yerelde `docker compose up -d postgres-vector` ayrı bir veri hacmiyle ya da geçici VM).
2. `pnpm backup:restore-drill <dump>` (aynı sunucuda `fabrika_restore_drill`'i silip yeniden kurar, satır sayılarını karşılaştırır) ya da gerçek hedefe `pnpm backup:restore <dump>` (§4.4).
3. `pnpm db:rls-role && pnpm db:rls && pnpm rls:verify --require-db` → exit 0 (yedekte hiç kiracı satırı yoksa exit 1 beklenir, §3.1 adım 5).
   - **Yarıda kalan ölçüm rolleri (NG-597):** `rls:verify` (ve NG-547 dosyası) her koşuda başta `rls_verify_probe*` rollerini süpürür: oturumu açık olmayan ve sahip kilidi (`scripts/probe-role-sweep.ts`) alınabilen rolü düşürür. Canlı bir koşunun rolüne dokunmaz. Elle `DROP ROLE` gerekmez. Süpürme bir rolü "düşürülemedi" diye bildirirse (ör. başka veritabanında yetkisi var) önce o rolün `pg_stat_activity` oturumlarının kapandığını doğrulayın, sonra rolün yetkilerini o veritabanında `REVOKE` edin; rolü ancak bundan sonra düşürün.
     Süpürme bir hata verirse (ör. geçici bağlantı hatası) `rls:verify` çökmez: `⚠ süpürme atlandı: <neden>` yazar ve ölçüme devam eder (NG-611). Süpürme sırasında yalnız kilit oturumu koparsa aynısı olur: süpürme atlanır, ölçüm sürer (NG-611 N-1). Sunucu ya da ağ kesintisi öteki bağlantıları da koparırsa `rls:verify` exit 1 ile biter ve ölçüm yapılmamış sayılır: bağlantı düzelince yeniden koşun; geride kalan ölçüm rolünü o koşu süpürür. Ölçümün kendi bağlantı ya da izolasyon hatası yine kırmızı kalır.
     **Geçiş notu (NG-611):** Sabit adlı `rls_verify_probe` rolünü (NG-547 öncesi sürüm) kullanan eski `rls:verify` sürümü, yeni sürümle aynı anda koşarsa süpürme o rolü düşürmeye çalışabilir. Ölçüm sırasında iki sürümü aynı veritabanında çalıştırmayın; eski sürüm bittikten sonra çalıştırın.
4. Satır sayıları karşılaştır: `Tenant`, `User`, `CreditLedger`, `AuditEvent` (kaynak ile ± o günün yazımları).
5. Uygulamayı bu DB'ye bağla, giriş + bir kiracı sayfası açılıyor.
6. Süreyi yaz (RTO ölçümü). Hedef öneri: **RPO ≤ 24 saat, RTO ≤ 4 saat** (pilot için; patron onaylar).

### 4.4 Runbook — yedek al, geri yükle (FO-165)

Sırlar yalnız ortam değişkeninde; betikler parolayı ne argv'ye ne log'a yazar (`PGPASSWORD`, `scripts/backup/pg-url.sh`). Hepsi bash; Linux sunucuda `pg_dump`/`pg_restore`/`psql` **sunucu sürümüyle aynı ya da yeni** olmalı (pg16), `shasum` yoksa `perl` paketinden gelir.

```bash
# 1) Yedek (BYPASSRLS ya da süper kullanıcı rolü; fabrika_app ile boş/eksik çıkar)
BACKUP_DATABASE_URL=postgresql://<yedek-rolü>@<host>:5432/fabrika \
BACKUP_DIR=/var/backups/fonbridge pnpm backup:db
#   → fonbridge-<UTC damga>.dump + .sha256; pg_restore --list ile okunur; 7 gün saklama

# 2) Prova (ayda bir; kaynak sessizken)
RESTORE_ADMIN_URL=postgresql://<süper>@<host>:5432/postgres \
BACKUP_DATABASE_URL=postgresql://<yedek-rolü>@<host>:5432/fabrika \
BACKUP_DIR=/var/backups/fonbridge pnpm backup:restore-drill
#   → tablo başına satır sayısı ya da örnek kayıt md5'i iki tarafta eşit değilse exit 1
#   → her koşu $BACKUP_DIR/restore-drill.log'a bir satır ekler (tarih, süre, ok|fail, döküm, neden; NG-36)

# 3) Gerçek geri yükleme (felaket): geri yüklemenin yapıldığı sunucuda, localhost üzerinden
#    (ssh ile sunucuya gir; uzak host'a karşı çalışmaz — db:rls ve db:rls-role yalnız localhost|127.0.0.1 kabul eder)
#    önce BOŞ hedef DB, sonra yükle
createdb -O <sahip-rol> fabrika_restored            # fabrika_app rolü kümede olmalı
RESTORE_DATABASE_URL=postgresql://<sahip-rol>@localhost:5432/fabrika_restored \
pnpm backup:restore /var/backups/fonbridge/fonbridge-<damga>.dump
DATABASE_URL=postgresql://<sahip-rol>@localhost:5432/fabrika_restored pnpm db:rls && \
DATABASE_URL=postgresql://<sahip-rol>@localhost:5432/fabrika_restored pnpm rls:verify --require-db
#   → rls:verify uygulama rolüyle (DATABASE_URL_RLS_TEST) koşulur; süperkullanıcıyla anlamsız (FO-225 Bulgu 2)
#   → NG-576 bulgusu: rls:verify sistem kapsamı bağlantısını DATABASE_URL_SYSTEM'den (yoksa .env'den) okur. Geri yüklenen
#     DB .env'dekinden farklıysa üç URL de hedefe çevrilmeli: DATABASE_URL, DATABASE_URL_RLS_TEST, DATABASE_URL_SYSTEM.
#     Yalnız ilk ikisi çevrilirse: "cannot import a snapshot from a different database", exit 1 (ölçüldü).
#   → uygulamanın DATABASE_URL'ini yeni DB'ye çevir; eski DB'yi hemen silme
#   → db:rls, prisma/rls.sql'i uygular (aşağıdaki DISABLE döngüsü dahil).
#   → rls:verify --require-db (scripts/check-rls-live.ts): localhost kısıtı YOK; DATABASE_URL erişilemezse exit 1.
#     Tam salt-okur DEĞİL: DATABASE_URL rolü SUPERUSER/CREATEROLE ise geçici NOBYPASSRLS rol açıp siler (yan etki);
#     DATABASE_URL_RLS_TEST tanımlıysa yalnız bağlanır (ölçüm yazması geri alınır). Uzak host'tan koşulacaksa bu farkı göz önüne al.
#   → prisma/rls.sql:121 DISABLE ROW LEVEL SECURITY döngüsü (23 tablo: Account, User, Session, Tenant, SystemAlert, RawFetch, … ) — geri yüklenmiş DB'de bu döngünün RLS durumunu kaynakla aynı bıraktığı ölçülmedi.
```

Geri alma: `backup:restore` yalnız boş bir DB'ye yazar; başarısız ya da yanlış yüklemede hedef DB silinip adım 3 baştan koşulur. Mevcut (dolu) DB'ye asla yazmaz — `public`/`graphile_worker`'da tek bir tablo bile varsa reddeder.

Kanıt (FO-165, izole pgvector:pg16 konteyner, `pnpm db:setup` tohumlu): yedek 815 TOC girdisi → drill 86 tablo eşit → `backup:restore` boş DB'ye 86 tablo / 200 satır birebir → geri yüklenen DB'de `rls:verify --require-db` 48 tabloda yeşil, `alerts:check` 0. Ret senaryoları (dolu hedef, kaynak DB, yol yok, bozuk checksum) exit 1. Ayrıntı: `docs/agent-results/TASK-MVPOENZ2BX26O-devop-fb.md`.

### 4.3 Felaket kurtarma (sunucu kaybı)

- Kod: GitHub (`origin`) — push edilmemiş commit felakette kaybolur (§6).
- İmaj: yeniden `docker build` (dış kayıt defteri yok).
- Sırlar: üretim `.env`'i sunucudan başka **bir yerde de** (patronun parola kasası) tutulmalı; aksi hâlde `AUTH_SECRET` kaybı tüm oturumları, `CALENDAR_ENCRYPTION_KEY` kaybı şifreli takvim bağlantılarını geri dönülmez kılar.
- DNS: TTL'ler canlı öncesi kısa (300 sn) tutulursa yeni IP'ye geçiş dakikalar sürer.

---

## 5. İzleme — `SystemAlert` kime, nasıl ulaşıyor? — EKSİK (kısmi)

### 5.1 Bugünkü durum (koddan)

- Tek yazıcı `recordAlert()` (`src/lib/observability/system-alert.ts`): satır `SystemAlert` tablosuna yazılır. **Hiçbir şey dışarı gönderilmez** — dosya başlığı: "Alerts now land in the `SystemAlert` table and are read by platform admins at /[locale]/admin/alerts. Nothing leaves the deployment." (Sentry kaldırıldı, yerine bu geldi.)
- Yani alarm **çekme** (pull) usulü: biri `/[locale]/admin/alerts` ekranını açmadıkça kimse görmez. E-posta, SMS, push **yok**.
- Tekrar eden hata yeni satır açmaz, `alertRepeatCount` artar (TASK-MTS80DUAF39Z8) — tek satır ≠ az sorun.
- Worker sağlığı: `job-queue-health` her saat :05 UTC kaçırılmış tik / tükenmiş / takılmış işi `SystemAlert`'e yazar (ADR-0008 §9.3). **Sınır:** cron'lu hiç worker yoksa bu alarm da yazılmaz — sessiz kalır.
- `pnpm alerts:check`: açık alarmların silinmiş kiracıyı göstermediğini ölçer (kapıda).

### 5.2 Canlıdan önce kapatılması gerekenler

- [ ] **KOD HAZIR, alıcı PATRON — alarm e-postası (FO-246):** saatlik (:20 UTC) graphile işi `alerts-ops-digest` (`src/lib/observability/alerts-ops-digest.ts`), yeni ya da sayacı 10 artan `error` `SystemAlert`'leri tek özet e-postada `smtpMailer` ile gönderir; satır `meta`'sına damga yazar (tekrar göndermez), kaynak/seviye/sayı/ilk-son görülme taşır, `message`/`meta` taşımaz. **Kapanması için:** PATRON adresi verir (öneri: `info@nexagrant.com` ya da ayrı `ops@`) → sunucu `.env`'ine `ALERTS_OPS_EMAIL=<adres>` (+ `SMTP_HOST`); boşsa iş atlar ve worker logunda bir kez `warn` yazar. İlk koşuda açık tüm `error` alarmlar tek e-postada gider.
- [ ] **EKSİK — dış kalp atışı (ADR-0008 §9.3 "henüz yok"):** harici uptime izleyici (ör. UptimeRobot/Better Stack ücretsiz katman — **PATRON** hesap açar):
  - `https://fonbridge.com/` (ya da bir sağlık ucu) 5 dk'da bir, 200 bekler.
  - Worker: `graphile_worker._private_known_crontabs` içinde `job-queue-health` `last_execution` 70 dk'dan eskiyse alarm — bunun için web'de yetki gerektiren küçük bir sağlık ucu gerekir (EKSİK kartı).
  - Yedek betiği (§4.1) bitince bir "check-in" URL'ine ping.
- [ ] Log toplama: web ve worker stdout'u — Docker `json-file` sürücüsü ile `max-size=50m, max-file=5` (disk dolmasın). Sunucu belli olunca.

### 5.3 Yayından sonraki ilk 24 saat

- [ ] `/[locale]/admin/alerts` → `source='users-scheduled-deletion'` alarmı **yok** (iş 03:00 UTC). Varsa ve `failureKinds` `P2011` ise §3.1 adım 3 atlanmıştır.
- [ ] `source` `job-queue` ile başlayan `error` alarmı yok; `job-queue:cron-disabled` yok (yani 3.3 adım 4 yapıldı).
- [ ] SMTP yoksa her gönderim denemesi `SystemAlert` yazar → e-posta ile ilgili alarm yok.

### 5.4 HSTS ramp-up (ilk hafta → sonra)

Strict-Transport-Security başlığı Caddy tarafından gönderilir (uygulama eklemez). Kurulum sırası:

1. **Gün 1 (yayından sonra):** Caddyfile'da `header Strict-Transport-Security "max-age=300"` ile başla.
   ```bash
   curl -sI https://fonbridge.com/ | grep -i strict-transport
   # Beklenen: strict-transport-security: max-age=300
   ```

2. **Gün 8 (toplam 7 gün geçtikten sonra):** Caddyfile güncellemesi:
   ```caddy
   header Strict-Transport-Security "max-age=31536000"  # 1 yıl
   ```
   Caddy reload sonra doğrula:
   ```bash
   curl -sI https://fonbridge.com/ | grep -i strict-transport
   # Beklenen: strict-transport-security: max-age=31536000
   ```

3. **Gün 366 (opsiyonel):** `includeSubDomains` eklenebilir (cPanel subdomains kalıcı olarak kilitlenmeyecekse).

---

## 6. GitHub push (1 Ekim) ve CI

Ölçüm (30.09 00:43 TRT, yerel referanslar; `git fetch` koşulmadı):

```
$ git rev-list --count origin/dev..dev
223
$ git log -1 --format='%h %aI' origin/dev
c5aa48d7 2026-09-29T07:26:22+03:00
$ git remote -v
origin  https://github.com/yaslan/fonbridge.git
```

- **PATRON — push:** patron kararı push 1 Ekim. 223 commit (en eski 29.09 07:27, en yeni 30.09 00:42). Push, kodun makineden çıktığı an; o güne kadar tek kopya bu makine (felaket riski §4.3).
- **CI — HAZIR:** `.github/workflows/ci.yml` `push`/`pull_request` → `main`, `dev`. Postgres 16 + pgvector servis konteyneri; DB-2 canlısındaki `ensure_rls` tetikleyicisinin (ölçüldü 13.12.2026; K4 ile çelişkili, bkz. §3.1 2b) CI yansıması (`.github/ci/supabase-ensure-rls.sql`) → `db push` → `db:rls-role` → `db:rls` → `apply-migrations.sh` **iki kez** (idempotensi kapısı) → `db:rls` → `db:seed` → lint, typecheck, test, `next build`, e2e. **GitHub sırrı gerektirmez** (`grep secrets\. .github/workflows/*.yml` boş), yani push'tan sonra ek ayar olmadan koşar. Ayrıca `check-rls.yml`, `i18n-check.yml`, `a11y-check.yml`.
- **EKSİK — yerel pre-push kapısı devre dışı:** `git config core.hooksPath` → `<repo-kökü>/githooks` — bu dizin **yok** (`ls` → No such file or directory). Repodaki `githooks/pre-push` (`pnpm gate`) bu yüzden push'ta **koşmaz**. Düzeltme (yerel, geri alınabilir): `git config core.hooksPath githooks` — geri alma: eski değeri geri yaz. Push'u yapan makinede ayarlanmalı; bu kart ayarı değiştirmedi (paylaşımlı ağaç, diğer ajanların commit'lerini etkiler — patron/lider onayı).
- Push öncesi öneri (PATRON ya da lider): temiz bir worktree'de `pnpm gate` bir kez (fe-fb 30.09 ölçümü: install/tsc/lint/i18n/rls/build 0; vitest 2814/2822, 2 bilinen kararsız test — `docs/agent-results/TASK-MUN66PFFWT9MA-fe-fb.md`).
- İlk push'ta CI kırmızı çıkarsa: `docs/agent-results/` altındaki son kapı ölçümleriyle karşılaştır; kararsız testi yeniden koş (rerun), gerçek kırmızıyı düzelt.
- **Yığılı PR (NG-353):** taban `task/**`, `se-fb/**` ya da `be-fb/**` olan PR'larda da tam `build-and-test` ve e2e otomatik koşar (`ci.yml` `pull_request.branches`). `push` tetikleyicisi yalnız `main`/`dev`: görev dalına commit atmak CI'ı ikinci kez koşturmaz.

---

## 7. Diğer notlar (bloklayıcı değil, bilinmeli)

- `src/lib/llm.ts:85` `'M6:evaluation': 'claude-opus-5'` — varsayılan `claude-sonnet-5`, ama M6 değerlendirme görevi Opus'a gidiyor. Karar "claude-sonnet-5" ise bu satır bilinçli bir istisna mı, maliyet açısından patron teyit etmeli (**PATRON**, soru).
- `src/components/PublicFooter.tsx` ve bazı hukuk belgeleri hâlâ `info@usfinbridge.com` diyor (`docs/SMTP-SUNUCU.md` §9) — fe/cs işi.
- HSTS Caddyfile'da `max-age=300` ile başlıyor (`docs/SMTP-SUNUCU.md` §10.1); bir hafta sorunsuzsa büyütülür.

---

## 8. Patronun yapacakları — tek sıralı liste

Sıra bağımlılığa göre; her adım bir öncekini bekler (paralel yapılabilenler aynı numarada harfle).

1. **Uygulama sunucusu:** karar verildi — Hostinger VPS (K-573894'te KVM 2; 19.11.2026'da K-584192 = C ve K-584515 = A ile yeniden kabul, ADR-0012). **Patron KVM 4'ü aldı (19.11.2026 akşam, `191.96.1.252`, CloudPanel); taşıma planlı, yapılmadı** (NG-261); DNS YAPILDI (kök A 19.11.2026 akşam `191.96.1.252`; önceki değer park sayfası `2.57.91.91`) ama VPS'te `nexagrant.com` sitesi yok, uygulama yayında değil. Kurulum ve değerler `deploy/vps/RUNBOOK.md` §1–§5'e göre, hiçbir şey onaysız canlıya yazılmaz.
2. **DNS:** `nexagrant.com` ve `www` A kaydı → VPS IPv4 (`deploy/vps/RUNBOOK.md` §3). Eski `fonbridge.com` cPanel DNS adımı bu pakette yok; alan adı tutarlılığı ayrı iş (RUNBOOK §10 K11).
3. Zone Editor: kök `A` → `<APP_IP>`, `www` → kök, `mail A 77.92.144.187`, MX, SPF, DMARC, DKIM (2048 bit) — tam liste `docs/SMTP-SUNUCU.md` §3.0/§8 madde 3. TTL 300.
4. Posta kutuları `info@` + `dmarc@`; **S-1 kararı** (uygulama `info@` ile mi, ayrı `bildirim@` ile mi göndersin — öneri ayrı kutu). AutoSSL çalıştır.
5. Vulut'a tek bilet (`docs/SMTP-SUNUCU.md` §8 madde 7 a–g) + 1. maddedeki sunucu sorusu aynı bilette.
6. **Google OAuth:** `fonbridges` GCP projesinde OAuth istemcisi (Web). Yetkili yönlendirme URI'si **`https://fonbridge.com/api/auth/callback/google`**, JavaScript kaynağı `https://fonbridge.com`. OAuth izin ekranı: uygulama adı FonBridge, destek e-postası `info@fonbridge.com`, yayın durumu "Üretim" (test modunda yalnız eklenen test kullanıcıları girebilir). `cevreportal` istemcisini üretimde kullanma.
7. **OpenAI anahtarını yenile:** yeni anahtar üret, açığa çıkanı **iptal et**, projeye aylık harcama limiti koy. Anthropic konsolunda da aylık limit.
8. **Dosya depolama kararı:** Cloudflare R2 hesabı + bucket (`fonbridge-evidence`) + erişim anahtarı ve public host — ya da pilotta dosya yükleme kapalı. (Karar yoksa yüklemeler sessizce kaybolur, §2.2.)
9. **Üretim `.env`'ini sunucuda bizzat doldur** (repoya/sohbete yazma): §2.1'in tamamı, §2.2'de seçtiklerin; `AUTH_SECRET` yeni üret (`openssl rand -base64 32`); `DEMO_LOGIN_ENABLED` boş; `JOBS_CRON_ENABLED=false` (worker için). Bir kopyasını parola kasana koy (§4.3).
10. **Alarm alıcı adresi** (`SystemAlert` özeti için) ve **uptime izleyici hesabı** (§5.2).
11. **RPO/RTO hedefini onayla** (öneri RPO ≤ 24 sa, RTO ≤ 4 sa) ve yedeğin sunucu dışı konumunu seç (§4.1).
12. **1 Ekim: GitHub push** (`git push origin dev`) — öncesinde push yapılacak makinede `git config core.hooksPath githooks` (§6). CI yeşilini gör.
13. 1–11 bitince haber ver → biz (onayla): sunucuya Caddy + Docker kurulumu, §3.1 şema sırası, §3.3 web→worker sırası, §4.2 geri yükleme testi, `docs/SMTP-SUNUCU.md` §7 posta ölçümleri, `docs/SMTP-SUNUCU.md` §10.3 yönlendirme ölçümleri.
14. **Canlıya geçiş onayı** (açık, yazılı). Onaysız hiçbir adım canlıya yazılmaz.

## 9. Dev entegrasyon prosedürü (TASK-MUOFCOKBQBUSQ)

1. İşçi ajan yalnız kendi worktree'sinde ve kendi dalında çalışır. Ana checkout'ta (`<repo-kökü>`, dal `dev`) tracked dosya değiştirmez, `dev` ref'ini de ilerletmez. Merge'ü yalnız entegratör (devop-fb) yapar.
2. Entegratör başlamadan önce `git status --short --untracked-files=no` çıktısını ≥20 sn arayla iki kez alır. Çıktıda başka birinin tracked değişikliği varsa durur. Değişikliğin sahibi kapandıysa değişiklik kaybolmasın diye önce kurtarılır: `git diff -- <dosya> > x.patch`, ardından `git worktree add <wt> -b <sahip>/<iş>-wip dev`, `git -C <wt> apply x.patch`, `git -C <wt> commit -- <dosya>` ve `git diff dev <dal> | cmp - x.patch`. Ancak bu kanıttan sonra ana checkout'ta `git checkout -- <dosya>` koşulur.
3. Yalnız inceleme raporu TAMAM/ONAY olan ve görev metninde adı geçen dal merge edilir: `git merge --no-ff <dal>`. Çakışma olursa entegratör durur ve raporlar, çakışmayı çözmez. Merge'den önce `git merge-tree --write-tree HEAD <dal>` ile çakışma olup olmadığına bakılır.
4. Her merge'den sonra kapılar CI sırasıyla koşulur. DB, izole ve sıfırdan kurulmuş bir Postgres'tir (ör. `devopfb-int-pg`, 127.0.0.1:55223; :5433 yasak, `.env`'e dokunulmaz). DB hazırlığı `prisma db push → db:rls-role → apply-migrations ×2 → db:rls → db:seed` sırasıyla yapılır. Kapılar: `lint`, `typecheck`, tam `vitest run` + `check-live-skips`, `build`. Şema veya RLS değiştiyse bunlara `rls:check`, `rls:bypass-check` ve `rls:verify` eklenir. `DATABASE_URL`, `DATABASE_URL_RLS_TEST` ve `CI=true` komut satırında verilir ve çıktıya basılır.
5. Ham çıktılar `docs/agent-results/<TASK>-devop-fb-ekler/` altına yazılır. Bir kapı 0'dan farklı biterse sonraki dala geçilmez.
6. Her adımdan önce ve sonra `git reflog -3 dev` kontrol edilir. Entegratörün yapmadığı bir `dev` hareketi görülürse raporda "eşzamanlı yazıcı" olarak kaydedilir. Kapılar o hareketi de kapsayacak biçimde yeniden koşulur.
7. Commit'ler `git commit -- <yollar>` ile atılır; geniş `git add -A` kullanılmaz. İş bitince `git merge-base --is-ancestor <sha> dev` ile her dalın dev'de olduğu kanıtlanır. Push yalnız ayrı ve açık onayla yapılır.

### 9.1 Paylaşımlı ağaç: `core.bare=true` (FO-114)

`core.bare` bütün worktree'lerin ortak kullandığı `.git/config`'te durur.

- **Belirti:** Ana checkout'ta `git status`, `git commit` ya da `git check-ignore` komutu `fatal: this operation must be run in a work tree` hatası verir ve `git worktree list` ana satırda `(bare)` yazar. Linked worktree'lerde commit geçmeye devam eder; bu yüzden sorun genelde geç fark edilir. pre-commit ve pre-push kancaları bu durumda `core.bare=true` mesajıyla durur, ayarı kendileri düzeltmez.
- **Kontrol:** `git -C <repo-kökü> config --get core.bare` → `false` olmalı.
- **Düzeltme:** `git -C <repo-kökü> config core.bare false`. Ardından yazanı bul: ayarın yeniden dönmesi bir yazıcının hâlâ çalıştığını gösterir.
- **Kural:** `GIT_DIR`, `GIT_WORK_TREE` ya da `GIT_INDEX_FILE` set iken başka bir dizinde `git init` ya da `git config` koşma. Bu kural kancanın içinden çağrılan her şey için de geçerlidir (gate, testler, betikler). Linked worktree'nin `GIT_DIR`'i (`.git/worktrees/<ad>`) ile çalışan bir `git init`, paylaşılan config'e `core.bare=true` yazabilir. Bu olası bir yazıcıdır; ana checkout'taki olaylarda yazanın bu olduğu kanıtlanmadı (aşağıda "Kök neden"). pre-push bu değişkenleri gate'ten önce temizler (FO-111). pre-commit temizlemez; koruması yalnız `git config --get` okuduğu için bu sorun yaratmaz. Test ya da betik başka bir cwd'de git çağırıyorsa `gitEnvFor` (`scripts/tenant-bypass-scan.ts`) kullanılır. Gate bir şekilde yine de ayarı çevirirse pre-push, gate yeşil olsa bile push'u durdurur.
- **Kök neden (hipotez, FO-114):**
  - *Mekanizma geçici repoda yeniden üretildi* (git 2.54.0, mac; ana repoda değil). Linked worktree'si olan yeni bir repoda `core.bare` önce `false` idi. `GIT_DIR=<repo>/.git/worktrees/wt git -C <boş dizin> init` sonrası ortak config'te `core.bare=true` oldu. Aynı sonuç `init --bare` ile de alındı. Boş dizine hiçbir şey yazılmadı. Karşılaştırma: `GIT_DIR=<repo>/.git` ile düz `init` değeri `false` bıraktı, `init --bare` ise `true` yaptı. Linked worktree'den push edildiğinde pre-push'un `GIT_DIR=.git/worktrees/<ad>` ile koştuğu, ana checkout'tan push'ta ise GIT_DIR almadığı ayrıca ölçüldü. FO-111 öncesindeki `tests/tenant-bypass-scan.test.ts` `fixtureRepo`'su `git init`'i bu ortamla çağırıyordu.
  - *Olaylar:* 21.10 22:17'de görülen ikinci çevrilmeden 4 dakika önce (22:13) a7ce5d4c'yi içermeyen bir linked worktree dalından (`be-fb/fo112-keep-eu-sync`, rebase öncesi) push yapıldı. Gate, FO-111 imzasıyla düştü: tenant-bypass'ta 34 test hatası ve fixture dosyaları push eden worktree'nin index'ine eklendi. Bu güçlü bir dolaylı kanıttır, doğrudan kanıt değildir (config'in yazılma anı kayıtlı değil). 18:48'den önce olan ilk çevrilme için yazıcı bulunamadı. Taranan kaynaklar: `~/.claude/projects/-Users-macbook-alan-FONBRIDGE/*.jsonl` (18:00–18:48) ve öteki 12 `*alan*` oturum dizini (18:20–18:48). Bu kayıtlarda FONBRIDGE'e karşı `git push`, `git init` ya da `core.bare` yazan bir komut yok. Claude Code dışında çalışan araçların kayıtlarına bakılmadı.
- **Not:** FO-111 düzeltmesini içermeyen bir daldan push etmek, ayarı bugün de çevirebilir. Push'tan önce dalı `origin/dev` üzerine al: `git merge-base --is-ancestor a7ce5d4c HEAD` sonucu doğru dönmeli.

### 9.2 Yerel canlı testler: Postgres auth ve DB saat dilimi (NG-427)

- **`pg_hba.conf` scram olmalı.** `setup-rls-role` "mismatching password" testi yanlış şifrenin reddedilmesini ister. Loopback `trust` (Homebrew/initdb varsayılanı) her şifreyi kabul eder; test bu durumda `password does not match` beklemeden önce açık bir mesajla kırmızı düşer. Docker'da `POSTGRES_HOST_AUTH_METHOD=scram-sha-256` ver; yerel Postgres'te host satırlarını `scram-sha-256` yap. Test atlanmaz.
- **DB saat dilimi: m17 B4 artık bağımsız (NG-427).** Fikstür `projectTextExpiresAt` alanını `(now() AT TIME ZONE 'UTC') - interval '1 second'` ile yazar; DB TimeZone'u (ör. Europe/Istanbul) sonucu değiştirmez. Uyarı yalnız ham `now()` fikstürleri için geçerlidir: `timestamp(3)` (saat dilimsiz) sütuna oturum TimeZone'undaki `now()` yazan yeni bir test ters yönde kayar. Böyle bir fikstür yazacaksan `AT TIME ZONE 'UTC'` ekle ya da zamanı Prisma/JS `new Date(...)` ile yaz; `Date.now()` kullanan Prisma yazımı `@updatedAt`'i de değiştirir, bunun farkında ol.
