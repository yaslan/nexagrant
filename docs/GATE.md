# Kalite kapısı (`pnpm gate`) — yeni bir makinede yeşil koşturma tarifi

Kapı = `gate:core` (`package.json`): `db:generate → lint → typecheck → test → i18n:check → rls:check → rls:bypass-check → rls:verify --require-db → db:rls-role → test:e2e → alerts:check`. `pnpm gate` bunu makine çapındaki kilitle (`scripts/gate-lock.mjs`, aynı anda tek gate) koşar. `githooks/pre-push` da aynısını koşar (`pnpm hooks:install`).

## Sonuç önbelleği, sıra ve belge-yalnız yol (FO-339)

Aynı kodu üç kez tam koşmamak için (yazar gate'i, pre-push kancası, inceleyici) `pnpm gate` üç kademeli karar verir (`scripts/gate-lock.mjs` + `scripts/gate-cache.mjs`):

1. **Önbellek hit:** `git rev-parse HEAD^{tree}` + `pnpm-lock.yaml` hash'i için `~/.cache/fonbridge-gate-pass/<tree>` kaydı varsa `önbellek: <tree> <tarih>` basılır ve tam gate atlanır. Kayıt yalnız `gate:core` exit 0 iken, çalışma ağacı baştan sona temizken (`git status` boş, untracked dahil) ve koşu boyunca tree değişmediyse yazılır. Kırmızı koşu yazmaz. **Kirli ağaçta kayıt ne yazılır ne okunur** (FO-348 K3): yerel kirli kod yeşil sayılmaz. Kilit alındıktan sonra kayıt yeniden okunur (FO-348 K4): kuyrukta beklerken aynı tree için yeşil kayıt yazıldıysa ikinci kez koşmadan çıkılır. Tree ve lock hash'i kilit alındıktan sonra alınır (FO-348 K6).
2. **Belge-yalnız kısa yol (allowlist, FO-348 K2):** `origin/dev...HEAD` farkının **her** dosyası `docs/**/*.md` ise tam gate yerine `lint` + `i18n:check` koşar. Tek bir dosya bile bu dışındaysa tam gate koşar. Dışarıda kalanlar:
   - kök dosyalar (`README.md` dahil), `.github/**`, `content/**`, `messages/**`, `src/**`, `tests/**`, `prisma/**`, `scripts/**`, `githooks/**`, `config/**`;
   - `docs/` altındaki `.md` olmayan her dosya (`.csv`, `.txt`, `.json`, görseller…) ve büyük harfli `.MD`;
   - istisna listesi (`FULL_GATE_DOCS` in `scripts/gate-cache.mjs`, büyük/küçük harf duyarsız): `docs/BILLING.md` (`src/lib/billing/catalog.test.ts` okur), `docs/legal/**` (`compliance/dpa` sayfası render eder), `docs/BETA_DATA/**` (`scripts/beta-pricing-survey.ts` girdisi okur).

   Fark `--no-renames` ile alınır: `git mv src/x.ts docs/x.ts` kaynak yolu da farkta gösterir ve tam gate tetikler (FO-348 K1). Kirli ağaç ya da boş fark tam gate'e düşer. Kısa yol kayda yazılmaz; tam gate yerine geçmez.
3. **Tam gate:** diğer her durum. `gate:core` adımları değişmedi.

Yeni bir belge bir istisnaya ihtiyaç duyarsa (ör. bir test ya da sayfa onu okuyorsa) `FULL_GATE_DOCS`'a yorumuyla ekle ve `tests/gate-cache.test.ts` içindeki istisna vakasına bak.

Kilit sırası: bekleyenler `~/.cache/fonbridge-gate.lock.queue/` altında bilet bırakır; kilidi yalnız en eski canlı bilet alır. Bekleme satırı sıra no'sunu, önündeki iş sayısını ve tahmini başlama saatini basar (tahmin: `~/.cache/fonbridge-gate.lock.history.jsonl` medyanı; geçmiş yoksa 30 dk). Eski sürümle kilidi alan bir bekleyen bilet bırakmadığı için araya girebilir; kilit dizininin biçimi (`owner.json`) değişmedi.

Bilinen kalan risk (FO-348 K6): kayıt yazımı yalnız koşu sonunda tree'yi karşılaştırır; koşu sırasında bir dosya değiştirilip geri alınırsa bu yakalanmaz. Tam kapama için koşunun tree'sinin ayrı bir worktree'de koşması gerekir (yapılmadı).

Önbelleği bilerek atlamak: `FONBRIDGE_GATE_NO_CACHE=1 pnpm gate`. Aynı değişken `pnpm gate:isolated` (argümansız) için de geçerlidir: önbellek ve belge-yalnız kısa yolu kapanır, izole DB'li tam gate koşar. Önbelleği temizlemek: `~/.cache/fonbridge-gate-pass/` dizinini silmek güvenlidir.

`pnpm gate:isolated` (argümansız) aynı kararı önce verir; önbellek ya da belge-yalnız ise konteyner kurmadan doğrudan `pnpm gate`'e geçer.

## Çıkış kodu ve pre-push kancası (NG-331)

Kapının çıkış kodu **gerçek alt süreçten** gelir: `scripts/gate-lock.mjs` alt sürecin kodunu aynen yayar (kırmızı 3 → 3), sinyalle ölürse `128+n` (SIGKILL → 137). Kodda sabit `GATE_EXIT:0` yoktur. Yeşil bir kapıyı kırmızı gösteren üç bilinen yol vardı, üçü de kapatıldı ya da belgelendi:

1. **Boru ile `tee` (kabuk tuzağı, koddan değil kullanımdan gelir).** `pnpm gate | tee log; echo GATE_EXIT=$?` yazdırdığı kod `tee`'nin kodudur: kırmızı koşuda bile `0`. Doğrulandı: `sh -c "exit 3" | tee log; echo $?` → `0`; `set -o pipefail` ile aynı komut → `3`. Kural: log için **yönlendirme** kullan (`pnpm gate > log 2>&1; echo GATE_EXIT=$?`), ya da boru varsa `set -o pipefail`. Kodu bir kez alıp sakla: `rc=$?` boruyla hemen ardından değil, komuttan hemen sonra okunur.
2. **Kanca kurulu değilse push hiç kapılanmaz.** `githooks/pre-push` yalnız `core.hooksPath=githooks` ayarlıyken çalışır. Ayar yoksa git `.git/hooks/` (boş) arar ve push sessizce geçer. Her klonda bir kez: `pnpm hooks:install` (`git config core.hooksPath githooks`; ortak `.git/config` üzerinden tüm worktree'lere etki eder). Kontrol: `git config --get core.hooksPath` → `githooks`.
3. **Sonuç önbelleği (FO-339) `önbellek: …` basıp 0 döner.** Aynı tree + aynı `pnpm-lock.yaml` için yeşil kayıt varsa tam gate koşmaz; bu kasıtlı, kaydı yalnız yeşil ve temiz ağaçta yazılır. Yeni bir kod değişikliğinde tree değişeceği için kayıt geçersizdir. Kanıt olarak "gerçek koşu" istenirse `FONBRIDGE_GATE_NO_CACHE=1 pnpm gate`.

**Pre-push kancası:** `githooks/pre-push` tam kapıyı (`pnpm gate`) koşar; kapı kırmızıysa push durur, hook `KAPI KIRMIZI (çıkış <n>)` yazıp o kodla çıkar. Hiçbir ortam değişkeni hook'taki kapıyı atlatmaz (`FONBRIDGE_GATE_LOCK_HELD` yalnız kilidi atlar, kapıyı değil). Tek atlatma yolu git'in `--no-verify`'ıdır; **kullanma**.

**Push edilen ref kontrolü (NG-331 B1).** Kapı `HEAD`'i sınar. Kanca git'in stdin satırlarını (`<yerel-ref> <yerel-sha> <uzak-ref> <uzak-sha>`) okur; silme-olmayan her satırda `yerel-sha` ≠ `git rev-parse HEAD` ise kapı koşmadan fail-closed çıkar (`push edilen commit HEAD değil`). Yoksa yeşil `HEAD` kırmızı bir commit'in push'unu geçirirdi. Düzeltme: önce ilgili commit'i checkout edin, sonra push edin.
**Silme muafiyeti (lider kararı):** `yerel-sha` tümü `0` olan (uzak dal silme) push'u kod taşımadığı için kapı kontrolüne girmez.
**Paylaşılan DB reddi (K-585866 = A, NG-331):** DB adı tam olarak `fabrika` ise (`127.0.0.1:5433/fabrika` gibi; paylaşılan DB) ve push kod taşıyorsa kanca kapıyı koşmadan `exit 1` verir: `pre-push: bu checkout'un DATABASE_URL'i paylaşılan fabrika DB'si gösteriyor; push durduruldu.` Ad eşleşmesi tam addır: `fabrika_test_ng331` gibi izole adlar geçer. Silme push'u (yerel-sha 0…0) kod taşımadığı için muaftır. Worktree'de izole DB kur (CLAUDE.md "Worktree'de gate").
**Sorguda DB adı değiştirme reddi (NG-331 #fix4):** Yukarıdaki ad URL'nin path'inden okunur. libpq ise sorgudaki `dbname=` değerini (ya da `service=` kaydındaki dbname'i) path'in üstüne yazar: `…/fabrika_test_ng331?dbname=fabrika` kancaya izole ad gösterir ama kapıyı `fabrika`'ya bağlar. Bu yüzden kod taşıyan push'ta `DATABASE_URL` sorgusunda `dbname=`, `service=` ya da `%` kodlu bir anahtar varsa kanca kapıyı koşmadan `exit 1` verir (`scripts/db-target.sh` `db_name_overridable`; anahtar adı büyük-küçük harf duyarsız). DB adını yalnız path'te yaz. Silme push'u yine muaftır.

**Test koşu çıkış kodları (NG-331 O1/O2).** Belge-yalnız dalındaki `lint` + `i18n:check` adımının çıkış kodu da gerçek alt süreçten gelir: kırmızı 3 → 3, sinyalle ölüm → `128+n` (O2 öncesinde 1'e iniyordu). Önbellek isabeti 0 döner ve pnpm çağrılmaz.

Doğrulama (NG-331): `tests/gate-exit-code.test.ts` (yeşil 0, kırmızı 3, SIGKILL 137, kilit bırakma), `tests/gate-cache-exit-code.test.ts` (belge-yalnız yolu 0/3/137, önbellek 0), `tests/pre-push-hook.test.ts` (kırmızı pnpm → hook 4 ve `KAPI KIRMIZI`; yeşil → 0; HEAD'den farklı push → fail-closed; silme → 0; HEAD push'u → normal kapı). Düzeltmeler (kanca B1 + `gate-lock.mjs` O2) eski sürümle geri alındığında 2 test kırmızıya döndü (B1 fail-closed, O2 137).

## Kısa yol: `pnpm gate:isolated` (önerilen)

```bash
pnpm install --frozen-lockfile
pnpm storage:up                 # MinIO :9000 (yoksa); mailpit :1025/:8025 docker-compose'tan
pnpm gate:isolated
# push: kancanın gate'i de aynı izole ortamda koşar (--no-verify yok)
pnpm gate:isolated git push -u origin <dal>
```

`scripts/gate-isolated.sh` şunları yapar, sonra **değiştirilmemiş** `pnpm gate`'i koşar:

1. Boş bir port üzerinde yeni `pgvector/pgvector:pg16` konteyneri (CI'ın imajı), DB adı `fabrika_gate` — `fabrika` değil: `tests/expert-prereg-retention.live.test.ts` o adda kendini atlar. Paylaşılan `:5433` veritabanına ve oradaki `fabrika_app` parolasına dokunmaz.
2. `pnpm db:setup` (CI'ın kullandığı yol: ensure_rls → db push → db:rls-role → db:rls → migrations → db:rls → seed).
3. `pnpm storage:setup` ile `test-evidence` + `test-public` (anonim okuma) bucket'ları.
4. CI'ın test değerleri: `DATABASE_URL`, `DATABASE_URL_RLS_TEST` (`fabrika_app_ci`), `AUTH_SECRET` + `KEEP_EU_LIVE=1` (vitest), `R2_*` → MinIO (e2e); `E2E_PORT` (3400'den başlar; kilit alındıktan sonra `gate-lock.mjs` seçer, FO-388).
5. Çıkışta konteyneri siler (`GATE_KEEP=1` tutar). `tsconfig.json`'a yalnız parçalı e2e orkestratörü yazar ve yalnız kendi eklediği satırları geri alır (bkz. "Yerel parçalı e2e", tsconfig tek yazıcı).

Buradaki değerler `./.env`'den önce gelir (vitest ve playwright süreç ortamını öncelikli okur); checkout'un kendi `.env`'i karışmaz. Tüm kimlik bilgileri atılabilir yerel değerlerdir (ci.yml'deki ile aynı); sır değildir.

**Tek bir `*.live` testini koşarken (NG-281):** çıplak `pnpm vitest run <dosya>` ile değil, `pnpm gate:isolated pnpm vitest run <dosya>` ile koş. Gerekçe: canlı testler yukarıdaki 4. maddenin ortamını bekler (izole DB, `fabrika_app_ci` parolası, `AUTH_SECRET`). `.env`'siz bir worktree'de çıplak koşuda `AUTH_SECRET` yoktur. `requireTestEnv` kullanan süitler (`oauth-registration`, `invitation-accept`, `auth-jwt-membership-*`) bu durumda yerelde `WARNING ... skipped` yazıp atlar: bu "yeşil" değildir. Kendi anahtarını sabitlemeyen bir süit ise anlamsız kırmızı verir (NG-280: `invitation-mail-limit.live` 13 `emailSent` kırmızısı, `opt_out_secret_unset`; NG-281 bu süitte anahtarı sabitledi). Çıplak koşuda kırmızı ya da atlama görürsen, "tabanda da kırmızı" demeden önce aynı dosyayı `gate:isolated` ile koş.

## Elle koşarken düşülen 6 tuzak — FO-161

`.env`'li elle tarif (worktree başına kalıcı izole DB): `CLAUDE.md` "Worktree'de gate".

`pnpm gate`'i doğrudan, paylaşılan `fabrika-postgres :5433` üzerinde koşacaksan:

| # | Belirti | Sebep | Çözüm |
|---|---------|-------|-------|
| 1 | `28P01 password authentication failed for user "fabrika_app"`, ~31 canlı test kırmızı | `fabrika_app` küme genelinde tek; parolası başka bir checkout'un `.env`'indeki `DATABASE_URL_RLS_TEST` ile kurulmuş | O checkout'un `DATABASE_URL_RLS_TEST`'ini kopyala; ya da `pnpm db:rls-role:rollback` + `pnpm db:rls-role` (diğer checkout'ları kırar — ya da izole yol) |
| 2 | `rls:verify --require-db` → `ExpertFounderCounter` permission denied | `DATABASE_URL_RLS_TEST` tanımsız / rol `db:rls`'ten sonra kuruldu | `pnpm db:rls-role && pnpm db:rls`, `DATABASE_URL_RLS_TEST` export |
| 3 | e2e `admin-blog-image-upload` kırmızı / atlandı | MinIO'da `test-public` yok, `R2_*` boş | `R2_BUCKET=test-evidence R2_PUBLIC_BUCKET=test-public pnpm storage:setup` + ci.yml E2E adımındaki `R2_*` |
| 4 | Davet/posta testleri 500 ya da SMTP hatası | `.env.example`'daki boş anahtarlar rastgele doldurulmuş | SMTP'yi `playwright.config.ts`'e bırak (mailpit :1025); vitest SMTP'siz koşmalı |
| 5 | e2e `EADDRINUSE :3000` | Başka bir `next dev` 3000'de | `E2E_PORT=<boş port>` |
| 6 | Sonraki koşuda `server-action-rbac-guard` B-1 kırmızı | e2e'nin `next dev`'i `tsconfig.json`'ı yeniden yazdı (eski kod parça `distDir`'ine göre tsconfig'e yazıyordu) | Parçalı e2e artık `tsconfig.json`'a tek yazıcı olarak orkestratörden yazar, parçalar yazmaz; koşu bitince yalnız kendi eklediği satırları siler. Elle kalıntı varsa `git diff -- tsconfig.json` ile bak; `git checkout -- tsconfig.json` yalnız kendi değişikliğin değilse kullanılır (kullanıcı düzenlemesini siler) |
| 7 | e2e'nin çoğu (FO-254 koşusunda 342 test) 0 ms'de kırmızı, `browserType.launch: Executable doesn't exist ... chrome-headless-shell` | Playwright chromium binary'si `~/Library/Caches/ms-playwright` altında yok (yeni makine ya da Playwright sürümü değişti); birim testler yeşil kalır | `pnpm exec playwright install chromium`, sonra koşuyu yeniden başlat |
| 8 | `rls:verify --require-db` → `<Tablo>: politika kümesi {…}, beklenen tam {system_scope} — fazla: <ad> (<komut>)` | Bir `system_scope` tablosunda (`PublicLead`, `ExpertPreRegistration` …) elle ya da başka bir araçla eklenmiş ikinci bir politika var; permissive olduğu için `system_scope`'u deler (NG-183) | `pnpm db:rls` (NG-183 bloğu yabancı politikayı düşürür); bilerek eklendiyse ADR-0009 §8.e bak. İstisna yok (NG-188): NG-52'nin `ExpertPreRegistration` · `expert_directory (SELECT)` politikası `ExpertDirectoryEntry` görünümüyle değişti; geri gelirse bu satır onu da gösterir → `pnpm db:rls` |

Uzun koşular (`pnpm gate` ~10 dk; kilit bekleyen koşu daha uzun sürer) foreground Bash'te 600 sn sınırına takılabilir: `run_in_background` ile koş, logu dosyaya yaz (`… > log 2>&1; echo GATE_EXIT=$? >> log`).

Ek: `CI=true` verirsen `keep-eu-sync.live` `KEEP_EU_LIVE` tanımsızsa "CI'da atlanamaz" diye düşer; ya ikisini birlikte ver (CI gibi) ya da hiçbirini.

## CI karşılığı

`.github/workflows/ci.yml` aynı kontrolleri ayrı adımlarda koşar: `pnpm db:setup` (iki kez, idempotans), `rls:verify --require-db` (DB'siz exit 1), `rls:bypass-check`, `alerts:check`, lint, typecheck, vitest + canlı-atlama kapısı (`scripts/check-live-skips.ts`), e2e. YAML doğrulaması: `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest -no-color`.

## Platform

Betikler bash (macOS 3.2 ve Linux bash ile uyumlu; `/dev/tcp` port yoklaması bash yerleşiği). Docker ve pnpm gerekir. Windows'ta yalnız WSL/Git Bash içinde çalışır; denenmedi.

## e2e sunucusu koşu ortasında kapanırsa (FO-385)

Belirti: testler bir noktadan sonra `ERR_CONNECTION_REFUSED` veya `ERR_EMPTY_RESPONSE` ile düşer. Önce kodu değil, logun sonundaki `[e2e-server-diag]` satırlarını oku. `pnpm gate:isolated` bu satırları çıkışta bir kez daha basar. Düz `pnpm test:e2e`te yalnız `[WebServer]` önekiyle koşu sırasında görünürler.

| Olay | Anlamı | Bakılacak yer |
|---|---|---|
| `signal-received` + `server-exit` | Sunucu dışarıdan sinyal aldı. `next dev` `SIGTERM`te 0 ile çıkar, yani `code:0` temiz bitiş demek değildir; kanıt `signal-received` satırıdır. | Aşağıdaki gönderen araması |
| Yalnız `server-exit` (`signal-received` yok) | Sinyal yakalanamadı (`SIGKILL`: `code` boş, `signal` dolu) ya da sunucu kendi düştü (`code` sıfırdan farklı). | `freeMemMb`, `load`, logdaki son `[WebServer]` hatası |
| `server-port-closed` | Süreç duruyor, port 30 saniyedir kapalı. | `processes` listesi |
| `wall-clock-jump` | Süreç `gapSec` saniye çalışamadı: makine uyudu veya donduruldu. `lastSleep` macOS'ta uykunun nedenini yazar (`Clamshell Sleep` = kapak kapandı). Bu aralıkta `net::ERR_NETWORK_IO_SUSPENDED` ve `ENOTFOUND` beklenir; kod hatası değildir. | `pmset -g log` |
| `runner-gone` | Runner sunucuyu kapatmadan bitti; denetleyici yetim sunucu bırakmamak için sunucuyu kapattı. | Runner için `signal-received` |

Sunucu hazır olduktan sonra ölürse denetleyici (`tests/e2e/support/server-supervisor.mjs`) runner'a `SIGINT` yollar. Koşu kırmızı biter, kalan testler dakikalarca boşa düşmez. Yeniden başlatma ve yeniden deneme yoktur.

**Gönderen araması.** macOS ve Node sinyali kimin yolladığını söylemez. O yüzden gönderen, zaman eşleşmesiyle bulunur: `~/.claude/projects/*/*.jsonl` içinde olayın zamanından hemen önceki `pkill`, `killall`, `kill` komutlarına bak. FO-385'te incelenen dört sonlanmanın zamanı ve süreç listesi, başka projedeki bir oturumun makine geneli `pkill -f` komutlarıyla zaman olarak uyuşuyor. Bu bir eşleşmedir, kanıt değildir: gönderen kaydı yok, yani `pkill` komutunun sunucuya gittiği gösterilmedi. Teşhisin canlı yakaladığı olaylarda paralel koşan sunucular aynı anda `SIGTERM` aldı; bu da zaman uyumudur, gönderen kanıtı değildir.

**Kural.** Bu makinede `pkill -f` ile `next dev`, `next-server` veya `@playwright/test` hedefleme: desen, başka ajanın sunucusuna da uyar. Kendi sürecini `kill <pid>` ile durdur.

`uncaughtException: Error: aborted` (`ECONNRESET`) satırları ölüm nedeni değildir: yeşil koşularda da onlarca kez görünür ve sunucu ayakta kalır.

Bilinen açık (e2e portu, FO-388 ile düzeltildi): Eskiden `gate-isolated` e2e portunu kilitten önce, "ilk boş" diye seçiyordu. Kuyrukta bekleyen koşu sırası gelene kadar bu portun başkası tarafından alındığını göremiyordu (FO-386: 27 dk bekledikten sonra `http://localhost:3400 is already used`). Şimdi e2e portu `scripts/gate-lock.mjs` kilidi alındıktan sonra, birim ve i18n adımlarından önce, 3400'den ilk boş port olarak seçilir ve koşunun ortamına (`E2E_PORT`) yazılır. Elle verilen `E2E_PORT` değiştirilmez: kilit alındığında doluysa koşu hemen `E2E_PORT <p> dolu` hatasıyla düşer, komut çalışmaz. Kanıt: `tests/gate-lock.test.ts` (kuyrukta bekleyen koşu, taban port dolu olduğunda başka port seçer; düzeltme öncesi bu test kırmızıydı).

Konteyner portu (`GATE_PG_PORT`) aynı sınıf hatadan etkilenmez: konteyner `docker run -d` ile portu hemen bağlar ve kilit beklerken de tutar; ön kontrol bu portu dolu görür (bash ile ölçüldü, FO-388). İki başlatma aynı boş portu aynı anda seçerse ikincisi `Bind for 127.0.0.1:<port> failed: port is already allocated` ile çıkış 125 verir; bu açık bir hatadır, sessiz değildir. Yeniden denemeye gerek yok, yeniden çalıştır.

Port yoklaması (FO-388, üçüncü inceleme): bir port boş sayılması için dört adreste de boş olmalı: `127.0.0.1`, `0.0.0.0`, `::1`, `::`. macOS'ta ölçüldü (Node): her dinleyici türü yalnız kendi adresinde görünür; tek adres yoklaması wildcard ve loopback dinleyicilerini kaçırır. `next dev --port` (Next 16.4.3) `::` dinler; yalnız `127.0.0.1` yoklayan eski sürüm bunu boş sayıp koşuyu `already used` ile kırmızı bitiriyordu. Yalnız `EADDRINUSE` meşgul demektir; IPv6 yoksa ilgili adres atlanır. Vaka başına testler: `tests/gate-lock.test.ts`.

Betiğin kendi ön seçimi (kilidi almayan `gate-isolated.sh <komut>` yolu, ör. `git push`): betik portu `E2E_PORT`'a yazar ve aynı değeri `FONBRIDGE_E2E_PORT_PREPICK` ile işaretler. `gate-lock.mjs` AUTO modunda bu işaretli değeri sessizce yok sayar ve kilitten sonra yeniden seçer. İşaretsiz bir `E2E_PORT` elle verilmiştir: yok sayılır ve stderr'de `⚠ E2E_PORT=<p> elle verilmiş ama FONBRIDGE_E2E_PORT_AUTO=1; yok sayıldı` uyarısı çıkar. Hata vermez, push'u kırmaz. Karar testleri: `tests/gate-isolated-e2e-port.test.ts` (`GATE_ISOLATED_DRY_RUN=1` karar satırını basar).

Bayat kilit temizliği (`clearIfStale`): sahip okunup kilit taşınana kadar başka bir süreç kilidi alabilir. Bu yüzden önce taşınır, sonra taşınanın sahibine bakılır; hâlâ aynı ölü sahipse silinir, değilse geri adlandırılır. Okuma-taşıma arası yarış test edilemez (araya girmek için üretim koduna kanca gerekir); test yalnız normal yolu doğrular.

Hâlâ geçerli: kilidi almayan bir komutu `gate-isolated.sh <komut>` ile verirsen (ör. `pnpm gate:isolated pnpm test:e2e`), e2e portu bu yolda kilitten önce seçilir. Paralel koşuda orada `E2E_PORT` ver.

## Founder-number kırmızısı (FO-380)

`tests/expert-prereg.live.test.ts` "founder number race" testinin FO-250 döneminde (2026-10-30) görülen kırmızısı yeniden üretilemedi. Ölçüm: tam gate, 36 `yes` yükü altında (load1 ~23 → ~84), izole DB'de yeşil (6357 birim, 489 e2e); founder testi üç ayrı izole koşumda geçti. Ham çıktı ve yük kaydı: `docs/agent-results/TASK-MW2MMHM0Q18US-devop-fb.md`.

Eşzamanlılık garantisi kodda: atama `pg_advisory_xact_lock` altında (`src/lib/expert-prereg/server/verify.ts`), sayaç yalnız yükselir (`founder-counter.ts`), `founderNumber` `@unique` ve tek satırlık sayaç `CHECK (id = 1)`.

Kırmızı yeniden görülürse:
1. Gate logunu sakla (`gate-isolated` çıktısının tamamı; `GATE_KEEP=1` ile konteyneri de tut). Yük kaydı (`uptime`) ve koşunun `E2E_PORT` / `GATE_PG_PORT` değerleri logda kalsın.
2. Hatanın tam süitte mi, tek dosyada mı olduğuna bak. Tek dosyada geçiyorsa yarış değil, koşu sırası (`expert-prereg-reissue.live.test.ts` aynı tabloyu kullanır; `tests/helpers/expert-prereg-live-lock` ile seri tutulur) ya da zaman aşımıdır. `DB_CONNECT_TIMEOUT_MS=10000` gate-isolated'ta ayarlıdır. `DB_TX_MAX_WAIT_MS=10000` (NG-273; tenant ve sistem kapsamı işlemleri, NG-274) da orada ayarlıdır; `Unable to start a transaction` (P2028) hatası görülürse bu değişkenin koşuda 10000 olduğunu logda doğrula.
3. Hata numara çakışması ya da boşluk gösteriyorsa gerçek eşzamanlılık hatasıdır: `verify.ts` kilidini ve unique kısıtı kontrol et, testi gevşetme. Sayaç ile `max(founderNumber)` farkı, kilit dışından yazım olduğunu gösterir.
4. Kırmızı yalnız bağlantı zaman aşımıysa (`DB_CONNECT_TIMEOUT_MS`) ve koşu paylaşımlı `:5433` DB'ye karşıysa, koşu izole değildi: `pnpm gate:isolated` ile yeniden koş.
5. Üç koşu da yeşilse kırmızıyı kaydet ve kartı kapatma; ham log olmadan kök neden yazma.


## ExpertDirectoryEntry mutasyon testleri ve eski `rls.sql` (NG-206)

`tests/rls-verify-system-scope-policy-set.live.test.ts` içindeki iki NG-188 mutasyon testi (görünümü bozulmuş haliyle commit edip `finally`'de geri yükler) `fabrika` adlı paylaşılan geliştirme veritabanında **atlanır**; atlama `WARNING ... skipped` satırıyla nedenini yazar. Yalnız izole bir veritabanında (ör. `pnpm gate:isolated` ya da kendi Docker Postgres'in) ya da GitHub Actions'ta koşar. İzole veritabanında koşmak için `RLS_MUTATION_DB` ortam değişkeni o veritabanının adına (`current_database()`) birebir eşit olmalıdır; `pnpm gate:isolated` bunu kendi açtığı veritabanı için (`fabrika_gate`) otomatik ayarlar. GitHub Actions dışında `fabrika` adı `RLS_MUTATION_DB` ile onaylanmaz (NG-206 D-B1); GitHub Actions'ta (`ci.yml` servis konteyneri `fabrika`) testler bu adda koşar. Süreç kesilirse görünüm mutasyonlu kalabildiği için bu ayrım bilerek yapıldı (NG-203 D-B1).

D-B2 uyarısı (NG-206): NG-188 (`e511961d`) zaten `origin/dev`'de. NG-52'nin `expert_directory` politikasını taşıyan eski `prisma/rls.sql` ile (NG-188 öncesi bir dal ya da worktree) `pnpm db:rls` ya da `pnpm db:setup` koşulursa, görünümün uygulandığı bir veritabanında politika geri gelir ve sealed `expert-directory` kapsamı `fullName`, `email`, ORCID'i yeniden okuyabilir (NG-185 F-1). Bu bir hatadır: politikanın geri gelmesi ancak NG-188'i bilerek geri alırken (eski `rls.sql` ile birlikte) kabul edilebilir. Eski tabanlı worktree'ler paylaşılan veritabanına `db:rls` koşmamalı. Paylaşılan veritabanı güncel `prisma/rls.sql` ile en az bir kez `pnpm db:rls` görmediyse bir kez koşulmalı (NG-183 bloğu yabancı `expert_directory` politikasını düşürür).

`E2E_SHOTS_ROOT=docs/agent-results` e2e kanıtını (ör. `lead-transfer-consent` → `NG-179-evidence/`) bilerek git'te izlenen klasöre yazar; varsayılan koşu yalnız git-ignored `test-artifacts/` altına yazar (NG-217).

## Yerel parçalı e2e (NG-688)

`pnpm gate:core` içindeki e2e adımı artık `pnpm test:e2e:parts` (`scripts/gate-e2e-parts.mjs`). CI'deki `e2e` işinin yerel karşılığı: `E2E_PARTS` (istenen, varsayılan 4; sunucu sınırı 4 olduğu için tam koşuda en çok 3) shard + ağır spec (`tests/e2e/guest-partner-direct-url.spec.ts`) ayrı parça. Her parça:

- kendi Postgres (`pgvector/pgvector:pg16`, `-c max_connections=300`), mailpit (SMTP ve HTTP portu dinamik) ve MinIO konteynerini açar; portlar `docker port` ile okunur (çakışma yok);
- kendi `next dev` sunucusunu alır: `E2E_PORT` boş port olarak (sırayla) seçilir;
- kendi veritabanını alır: `pnpm db:setup`, sonra `pnpm storage:setup`. `DATABASE_URL_RLS_TEST` ve `DATABASE_URL_SYSTEM` parça başına verilir: `db:rls-role` parolayı checkout'un `.env`'inden okuyup yoksa oraya yazar, parçalar bunu paylaşırsa bir parçanın rol parolası ötekine sızar (NG-688'de shard-2 bu yüzden `db:setup`'ta düştü). Bu yüzden orkestratör `.env`'e dokunmaz;
- kendi `distDir`'ini (`.e2e-parts/<parça>/next`, `next.config.ts` `E2E_DIST_DIR`) ve çıktı dizinini (`.e2e-parts/<parça>/results`, `playwright.config.ts` `E2E_OUTPUT_DIR`) kullanır; posta SMTP portu `E2E_SMTP_PORT` ile gelir.

Yük sınırı (`capShards`): eşzamanlı sunucu sayısı üç sınırın en küçüğüdür: sabit üst sınır `MAX_CONCURRENT_SERVERS = 4` (3 parça + ağır spec; koşulmuş en yüksek düzen), bellek (`MemAvailable`, parça başına 7000 MiB, 6144 MiB pay) ve çekirdek (`CORES_PER_SERVER = 4`, yani 24 çekirdekte 6). Ağır spec bu sayıya dahildir. Değer FAZ 2 koşu 2'den (3 parça + ağır spec; tüm testler koştu, biri test hatası yüzünden kırmızıydı): tepe bellek 28,2 GiB, en az boş bellek 34,6 GiB, tepe yük 17,8 / 24 çekirdek. 5 ve üstü hiç ölçülmedi; ölçülmeden artırılmaz. Karar öncesi (S-4) yük çekirdek başına 0,8'i aşıyorsa en çok 2 dk, 10 sn aralıkla bekler ve her adımda yeniden ölçer; bekleme `karar:` satırlarıyla loglanır. Yük hâlâ yüksekse, docker yoksa ya da sınır 2'nin altındaysa **sıralı koşuya düşer**: tek `playwright test` (bugünkü davranış). Karar çıktıda `karar:` satırıdır; sınırı hangi değerin bağladığı (sabit, bellek ya da çekirdek) satırda yazar.

tsconfig tek yazıcı (B-A): `next dev`, `distDir` parça dizinine (`.e2e-parts/<parça>/next`) ayarlanınca `tsconfig.json`'ın `include` dizisinde o dizinin `types` glob'larını arar; yoksa dosyayı yeniden yazar. Paralel parçalar bunu eşzamanlı yapıp kirli ağaç bırakırdı. Çözüm: koşu başında orkestratör, parçaların ihtiyaç duyduğu glob'ları (`<distDir>/types/**/*.ts` ve `<distDir>/dev/types/**/*.ts`) `include` dizisine tek seferde ekler; parçalar `tsconfig.json`'a yazmaz. Eklenen satırlar önce `owner.json`'a kaydedilir, sonra dosya yazılır. Koşu bitince (ya da SIGINT/SIGTERM, ya da sonraki koşuda ölmüş kayıttan kurtarmada) yalnız kayıtlı satırlar silinir; kullanıcının eklediği satırlar ve CRLF korunur. Koşu sırasında elle eklenen bir satır bitişte kalır. Elle silinmiş bir kayıtlı satır varsa uyarı yazılır (`satır bulunamadı (yazılmadan önce koşu öldü ya da elle silindi)`), dosyaya başka bir şey yapılmaz. Geri almadan sonra koşunun glob'u hâlâ duruyorsa (satırın biçimi değişmiş, tam eşleşme tutmamıştır) koşu **kırmızıdır** ve glob listelenir (N-2); kullanıcının kendi satırları bunu tek başına yapmaz.

Ölü koşu kurtarma ve yarış (Ö-1): `owner.json` atomik yazılır (geçici dosya + rename) ve sahip kaydı `link` ile özel oluşturulur; iki orkestratör aynı anda başlarsa ikincisi `EEXIST` ile durur ve hiçbir şeye dokunmaz. Okunamayan ya da bozuk kayıt "kayıt yok" sayılmaz: koşu durur ve elle kontrol ister. Ölü sahibin kaydı önce `owner.json.stale-<pid>` adına taşınarak sahiplenilir (K-1). Kurtarma kendi ortasında ölürse (SIGKILL, SIGINT, güç kesintisi) kalıntı bu adla kalır; sonraki koşu `owner.json` ile birlikte tüm `owner.json.stale-<pid>` kayıtlarını pid sırasıyla bulup işler. Kayıt sahibi ya da onu sahiplenen kurtarma koşusu yaşıyorsa koşu hiçbir şeye dokunmadan durur. Kurtarma tekrar çalıştırılabilir: yarıda kalan temizlik ikinci kez güvenle koşar.

Sayım denetimi (B-2): sıralı yol da parçalı yol da aynı `auditPart`/`auditRun` denetiminden geçer. Kırmızı durumlar: rapor okunamadı (JSON yok ya da bozuk); listelenen 0; koşan sayısı listelenenden farklı. Sıralı yol koşudan önce `--list` ile sayımı alır. Parça düzeninde listelenen 0 olan parça düşürülür (`karar: boş parça`), toplam değişmez. Düşen test, sinyalle ölen parça ya da çıkış kodu sıfır olmayan parça kırmızıdır; çıkış kodu ilk kırmızı parçanınkidir. Saf fonksiyonlar `scripts/gate-e2e-parts-lib.mjs`, birim testleri `tests/gate-e2e-parts.test.ts`, `tests/gate-e2e-parts-guards.test.ts` ve `tests/gate-e2e-parts-recover.test.ts` (kurtarma kalıntısı, canlı sahip, glob kalıntısı, sıralı yol adları).

Ortam (S-1): parçalara çağıran kabuktan gelen `E2E_*` değişkenleri **geçmez** (`E2E_BASE_URL`, `E2E_SHOTS_ROOT`, `E2E_OUTPUT_DIR`, `E2E_SERVER_DIAG_FILE`, `E2E_MAILPIT_URL`, `E2E_DATABASE_URL`, `E2E_PORT`, `E2E_RUNNER_PID`, `E2E_PARTS` gibi adres ya da çıktı gösteren değerler; paylaşılan bir adresi ya da çıktı dizinini parçaya taşırlardı). Meşru davranış bayrakları korunur: `E2E_WEB_SERVER`, `E2E_AUTH_SECRET`, `E2E_LIVE_EMBED`, `E2E_LIVE_SEDIA`, `E2E_KEEP_CHAIN_ROWS`, `E2E_KEEP_TRANSFER_ROWS`, `E2E_DIAG_JUMP_MS`. Her parçanın kanıt kökü kendi `.e2e-parts/<parça>/shots` dizinidir.

Sıralı yol bu süzmeyi **uygulamaz** (B-B): tek `playwright test` çağıranın `E2E_*` değerlerini (`E2E_MAILPIT_URL`, `E2E_SMTP_*`, `E2E_BASE_URL` dahil) aynen alır; sıralı koşuda paylaşılan adres zaten tek koşuya aittir. Parçalı yolda düşen değişkenlerin **adları** `karar:` satırında loglanır (`E2E_* değişkenleri parçalara geçmedi (yalnız ad)`); değerler loglanmaz. Sıralı yolda geçen `E2E_*` değişkenlerinin **adları** loglanır (`sıralı yol: … geçti (yalnız ad)`); `E2E_BASE_URL` ya da `E2E_DATABASE_URL` geçiyorsa ayrıca `UYARI` satırı yazılır (N-1). Değerler loglanmaz.

Sahiplik ve ölü kalıntı (S-3, B-1): koşu `.e2e-parts/owner.json` dosyasına kendi pid'ini yazar; her parça süreci ve konteyner `E2E_PARTS_OWNER=<pid>` ile etiketlenir, konteyner adı `fabrika-e2e-<parça>-<servis>-<pid>`. İkinci bir orkestratör aynı worktree'de, ilki yaşarken **hata verip durur** ve ilkinin `.e2e-parts/` dizinine dokunmaz. Sahibi ölmüş (ya da pid'i başka bir sürece geçmiş) bir kalıntı engel olmaz: yalnız o pid'in etiketli konteynerleri, süreçleri ve (sahip temiz başladıysa) `tsconfig.json` geri alınır. Etiket tespiti Linux `/proc` gerektirir; mac ve Windows'ta kalıntıyı otomatik temizlemez, durur ve elle temizleme komutunu yazar.

Durdurma (B-1): SIGINT ve SIGTERM koşunun tüm süreç ağacını (her parçanın süreç grubu, alt süreçler, etiketli süreçler) öldürür, konteynerleri siler, `tsconfig.json`'u (yalnız koşu öncesi temizse) geri alır ve çıkış kodu sıfır olmayan kodla (130 / 143) çıkar. SIGKILL yakalanamaz; sonraki koşu bu kalıntıyı yukarıdaki gibi tanıyıp temizler.

Süreç grubu kimlikleri (Ö-2): bir çocuk çıkınca grubu takip tablosundan düşer, ama yalnız tabloda hiç yaşayan üyesi kalmadığında. Lideri çıkmış ama torunu yaşayan bir grup tabloda kalır; temizlik o torunu hâlâ öldürür.

Sayım sabiti (Ö-3): eşzamanlı sunucu sayısının tek sabiti `MAX_CONCURRENT_SERVERS` (`scripts/gate-e2e-parts-lib.mjs`); son değer 4 (3 parça + ağır spec), FAZ 2 koşu 2 ölçümüne göre (bkz. yukarıdaki yük sınırı paragrafı).

Temizlik: her parçanın konteynerleri koşu sonunda ve SIGINT/SIGTERM'de silinir (`E2E_PARTS_KEEP=1` hariç). Kullanılmış log ve raporlar `.e2e-parts/` altında (git-ignored). Makine çapı gate kilidi (`gate-lock.mjs`) değişmedi.

Geçiş önbelleği (`~/.cache/fonbridge-gate-pass`): kayıt anahtarı ağacın tree hash'i ve `pnpm-lock.yaml`'ın sha256'sıdır. Kayıt yalnız `gate:core` (birim, lint, tip vb.; e2e içermez) yeşilken yazılır ve yalnız onu atlatır; e2e adımı kayıttan bağımsız her zaman koşar. Bu nedenle eski sıralı yolun 0 testle yeşil dönebildiği dönemin kayıtları e2e kararını etkilemez. Düzeltme turunda (2d7f4630 ve sonrası, tüm dallar) bu ağaçlar için kayıt denetlendi (salt okuma): 14 commit'in hiçbirinde kayıt yok, dizindeki 488 kayıt silinmedi ve değiştirilmedi. Tarihi 2d7f4630'dan sonra olan tek kayıt `gate:core` kaydı (`77cde55a`) e2e ile ilgisizdir.

Platform: yalnız Linux (WSL) ölçülmüştür. Ölçümler bu makinede (Windows + WSL Ubuntu 24.04, Node 26.5.0) yapıldı: 2 parçalı koşular, tsconfig'in koşu öncesi/sonrası hash eşitliği, sıralı yolun `E2E_MAILPIT_URL`'i aldığı, bozuk ve canlı sahip kayıtlarında reddin çıkış kodu 1 ile durduğu, SIGINT'in çıkış 130 ile tüm kalıntıyı temizlediği. mac ve Windows yolu kod okumasıyla doğrulanmıştır, koşulmamıştır.

Sınırlar: parçalı düzen Playwright'a `--shard` ile verir, testlere dokunmaz; atlanan test sayısı yalnız koşulla atlanan testlerdir. Ağır spec ayrı sunucuda koştuğu için tek sunucu RSS'i CI ile aynı kalır.

## CI e2e: bellek eşiği ve kırmızı artefaktı (NG-288)

Yapı (3. tur, `ci.yml` `e2e` işi; parça sayısı bugün 4 + heavy, aşağıya bakın): E2E adımı `build-and-test`'ten ayrı bir matrix işi. Her shard kendi `next dev` sunucusunu, kendi Postgres/mailpit/MinIO servislerini ve kendi `pnpm db:setup`'ını alır; hiçbir shard başka shard'ın sunucusunu ya da veritabanını paylaşmaz. Her shard `pnpm test:e2e --shard=<n>/<toplam>` ile koşar; tüm testler koşar, hiçbiri atlanmaz. `e2e-gate` işi tüm shard sonuçlarını toplar; shard sayısı değişse de required check adı `e2e-gate` kalır. Shard sayısı yalnız matrix'te (`strategy.matrix.shard`) tutulur.

Ağır spec ayrı ve 4 parça (NG-289 düzeltme turu): matrix `shard: [1, 2, 3, 4, heavy]`. Suite 4 parçaya bölünür (`E2E_SHARD_TOTAL: '4'`); 1–4 numaralı işler `pnpm test:e2e --shard=<n>/4 --grep-invert 'guest-partner-direct-url\.spec\.ts'` koşar, `heavy` işi yalnız `tests/e2e/guest-partner-direct-url.spec.ts`'i (4 test, `describe.serial`) kendi taze `next dev` sunucusu ve veritabanıyla koşar. Dosya tam bir kez koşar; hiçbir test düşmez. Sayım (`CI=true playwright test --list`, düzen başına, bu dal): tam suite **735 test / 154 dosya**; 4 parça: 192 + 174 + 200 + 165 = 731, artı `heavy` 4 = **735**. (Önceki 3 parça düzeni: 244 + 245 + 242 + 4 = 735.) Eski "727" ve "729" sayıları eski ağaçtan; 729 → 735 farkı dev'den gelen NG-276 testidir (`role-gate.spec.ts`, `PARTNER_PAGES` döngüsünde 2 tanım × 3 = 6).

Neden 4 parça: `next-server` RSS'i bir shard süresince doğrusal büyür (koşu 44913458118, 3 parçalı düzen, shard 2: 14:34'te 2046 MiB → 14:45'te 6250 MiB, dakikada ~+300–400 MiB). Yani zirve, bir sunucunun kaç testte kaç sayfa derlediğine bağlı; 3 parçalı düzende en çok test (245) düşen shard 2 hedefi (≤6140) aştı. 4 parçada hiçbir parça 200 testi geçmez. Parça başına RSS ölçümü: aşağıdaki "Kanıt" satırı (CI koşusu kimliğiyle).

`heavy` aynı `e2e` matrix işinin bir girişidir, bu yüzden `e2e-gate` onu da bekler; required check adı değişmez. Ağır spec değişirse ya da başka bir dosya ayrılacaksa yalnız `E2E_HEAVY_SPEC` değişir. Yerel `pnpm gate` bu ayrımı yapmaz; tüm suite tek sunucuda koşar.

Örnekleyici (NG-289 Ö3): her shard adımı sonunda örnekleyici durdurulur ve günlüğe `[e2e-mem] sampler stopped; orphan 'sleep 60' left: <n>` yazılır; `<n>` = 0 olmalı. Sayım `pgrep -fxc 'sleep 60'` ile (önceden `ps | grep`; actionlint SC2009 uyarısı bu değişiklikle kalktı). EXIT trap'i yedek olarak kalır.

Heap izi yok: `--trace-gc` bayrağı Node'un `NODE_OPTIONS` içinde kabul ettiği bir bayrak değildir (`node: --trace-gc is not allowed in NODE_OPTIONS`, Node 26.5.0). Bu yüzden CI'da yalnız `NODE_OPTIONS=--max-old-space-size=6144` kullanılır; `playwright.config.ts` bunu web sunucusuna `WEB_SERVER_NODE_OPTIONS` üzerinden geçirir. Bu bir tampondur, sızıntı düzeltmesi değildir. Yerel `pnpm gate` ve `pnpm gate:isolated` bu değişkeni kendi koymaz; davranışları değişmez.

Ölçüm: her shard, 60 saniyede bir her `next` sürecinin RSS'ini (`pid`, `rss`, komut) `[e2e-mem]` önekiyle job logunda basar; başta runner'ın CPU/RAM'i ve Node'un varsayılan heap sınırı basılır. Okuma: `gh run view <id> --job <job-id> --log | grep '\[e2e-mem\]'`. Heap ayrı ölçülmez; RSS sürekli artıyorsa sızıntı ya da önbellek şüphesi, düz kalıyorsa eşik birikmiş derlemeden. Hedef: `approaching the used memory threshold` satırı 0.

Kanıt (NG-289, koşu `45435079166`, PR #409 head `a357ef45`, `e2e-gate` yeşil; job günlükleri `gh run view --job <id> --log` ile okundu): en yüksek `next-server` RSS parça başına — 1: 4350 MiB, 2: 5796 MiB, 3: 5040 MiB, 4: 5457 MiB, heavy: 3202 MiB; hepsi ≤ 6140 MiB (%25 pay). Her parçada `approaching the used memory threshold` = 0 ve `sampler stopped; orphan 'sleep 60' left: 0`. Sonuçlar: 1 = 189 geçti + 3 atlandı (192 koşuldu); 2 = 165 + 9 (174); 3 = 199 + 1 (200); 4 = 165 (165); heavy = 4 (4); toplam koşan 735, geçen 722, atlanan 13. Atlananlar koşulla atlanan testler (LIVE, clamd, bayrağı kapalı). Önceki kanıt (koşu `45056104610`, head `1549458e`, aynı düzen, 3955 / 5995 / 5653 / 5109 / 3228 MiB) geçmiş olarak kalır. Önceki düzende (3 parça) 2. parça 6250 MiB'ye çıkmıştı (koşu `44913458118`).

CI dakika maliyeti (NG-289 Ö2): e2e işleri, `gh run view <id> --json jobs` başlangıç/bitiş zamanlarından; her iş dakikaya yukarı yuvarlanır (GitHub faturalaması iş başına).

| Düzen | İş | İş süresi (dk) | `E2E Test` adımı (dk) | Kurulum ≈ (dk) |
|---|---|---|---|---|
| 3 parça + heavy (koşu `44913458118`) | shard 1 / 2 / 3 | 23 / 16 / 19 | 19.9 / 12.5 / 15.7 | ≈ 3.1 / 3.5 / 3.3 |
| | heavy | 6 | 3.3 | ≈ 2.7 |
| | **toplam** | **64** (+ `e2e-gate` 1 = 65) | | ≈ 12.6 (4 iş) |
| 4 parça + heavy (koşu `45435079166`) | shard 1 / 2 / 3 / 4 | 16 / 13 / 15 / 13 | 12.8 / 9.9 / 12.6 / 10.2 | ≈ 3.2 / 3.1 / 2.4 / 2.8 |
| | heavy | 6 | 3.3 | ≈ 2.7 |
| | **toplam** | **63** (+ `e2e-gate` 1 = 64) | | ≈ 14.2 (5 iş) |

Fark: toplam faturalanan dakika 65 → 64 (−1); en uzun e2e işi 23 → 16 dk (−7); kurulum yükü 4 → 5 iş ile ≈ +1.6 dk. "Kurulum ≈" = iş süresi − `E2E Test` adımı; dakika yuvarlamasından ±1 dk sapar. Sonuç: dakika maliyeti neredeyse aynı; en uzun e2e işi belirgin kısaldı.

Kanıt geçmişi: 1. tur (tek sunucu, koşu 44854901140) eşik yeniden başlatmasını önlemedi. 2. tur (iki shard, koşu 44864261313, head e0b9fe63): 353+361 geçti, 12+1 atlandı (toplam 727), eşik uyarısı 0; shard 1'in `next-server` RSS'i yine doğrusal büyüdü (1.5 → 7.8 GiB, 32 dk). Suite büyürse shard sayısı artırılır.

Kırmızı artefakt: `Upload E2E traces and report` adımı (`if: failure()`) her shard için `e2e-results-<run_id>-<attempt>-shard-<n>` adıyla `test-results/` ve `playwright-report/` yükler, 14 gün saklar. Artefakt indirmek: `gh run download <run_id> -R yaslan/nexagrant -n e2e-results-<run_id>-<attempt>-shard-<n>`. Sır kontrolü: dosya adları, anahtar adları ve `.env|secret|token|DATABASE_URL|password|Bearer|sk-` taraması; değer yazılmaz. Sonuç `docs/agent-results/NG-288-dev-gnd-5.md`.

Yeni adlı artefaktın kanıtı (NG-289 Ö4, mevcut koşulardan; yeni kırmızı deneme koşusu yapılmadı): `gh api repos/yaslan/nexagrant/actions/artifacts` içinde `e2e-results-45586661024-1-shard-1` (6,6 MB, koşu `45586661024`, 2026-11-25) ve `e2e-results-45494878779-1-shard-3`, `e2e-results-45244385137-1-shard-4` gibi yeni adlı kayıtlar var. Biri (`shard-1`, koşu `45586661024`) taze boş dizine indirildi (`gh run download -n`, 25 dosya). `trace.zip` içindeki ağ kayıtları yalnız `localhost:3000` (e2e sunucusu); çerezler `authjs.session-token` / `authjs.csrf-token` (yerel test oturumu, şifreli JWE, alg `dir`); `sk-…`, `Bearer …`, `AUTH_SECRET`, `DATABASE_URL` eşleşmesi = 0. `password` alanı, test fixture alan adı `kurum.com` (`tests/e2e/team-members-ui.spec.ts`) için gönderilen test hesabı şifresi; değer belgelenmedi. Sonuç: gerçek üretim sırrı bulunmadı; kalan risk, e2e test hesap şifresinin artefakt içinde bulunması (14 gün saklanır). Kapatılamayan kısım: deliberate kırmızı deneme koşusu (NG-289 kartındaki "tek testi bilerek düşüren deneme dalı") yapılmadı; `shard-2` ve `shard-4` yeni-ad artefaktı bu taramada indirilmedi.

Zorunlu kontroller: `dev` dal korumasında (NG-288 okuması, 2026-11-21) `required_status_checks` YOK; hiçbir CI işi merge'ü engellemez. Merge öncesi `gh pr checks <pr>` tüm satırlarda `pass` olmalı, `e2e-gate` dahil.
