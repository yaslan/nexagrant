#!/usr/bin/env bash
# Canlı kümede tek seferlik veritabanı işleri (RUNBOOK §4). Her biri idempotent.
#
#   deploy/vps/ops.sh bootstrap  # sahip ve jobs rolleri, pgvector (YALNIZ ilk kurulum; postgres süper kullanıcısı)
#   deploy/vps/ops.sh r1         # go-live R-1 TopicMatch kontrolü (RELEASE_CHECKLIST §3.1 adım 0a) — sahip rol, salt okur
#   deploy/vps/ops.sh diff       # prisma migrate diff — sahip rol, salt okur; çıkış 2 = şema farkı (RUNBOOK §4 adım 1)
#   deploy/vps/ops.sh push       # prisma db push — sahip rol; YALNIZ boş veritabanı; canlıda önce RUNBOOK §4 diff kontrolü
#   deploy/vps/ops.sh rls-role   # fabrika_app rolü + grant (scripts/setup-rls-role.ts) — sahip rol
#   deploy/vps/ops.sh rls        # RLS politikaları (scripts/apply-rls.ts) — sahip rol
#   deploy/vps/ops.sh migrate    # prisma/migrations, apply-order.txt sırasıyla (psql, host üzerinde) — sahip rol
#   deploy/vps/ops.sh seed       # prisma/seed.ts — SEED_DEMO=false (RUNBOOK §4 adım 6, K3)
#   deploy/vps/ops.sh seed-regional-programs  # 26 ajans + 81 il, yalnız RegionalProgram* (RELEASE_CHECKLIST §3.1a adım 3) — sahip rol
#   deploy/vps/ops.sh verify     # RLS canlı doğrulama (scripts/check-rls-live.ts --require-db) — uygulama rolü
#   deploy/vps/ops.sh verify-first-install  # aynısı + --allow-empty: YALNIZ ilk kurulum, henüz hiç kiracı yokken (RUNBOOK §4 adım 7)
#
# Sırlar iki dosyada (FO-301 Y-5):
#   .env.prod  → uygulama sırları (web ve worker bunu alır).
#   .env.db    → POSTGRES_PASSWORD ve OWNER_DATABASE_URL (yalnız postgres konteyneri ve bu betik okur).
# Sahip URL'i (OWNER_DATABASE_URL) web/worker konteynerlerinin ortamına girmez: worker_run onu yalnız
# tek seferlik `run` konteynerine, host ortamından `-e` ile geçirir.
#
# Roller: sahip (fabrika_owner) OWNER_DATABASE_URL ile bağlanır; DATABASE_URL o adımlarda
# sahip URL'iyle değiştirilir. verify DATABASE_URL'i (fabrika_app) olduğu gibi kullanır; satır
# beklentisini ise OWNER_DATABASE_URL'den (BYPASSRLS sahip) ölçer — uygulama rolü 0 satır görür.
# worker imajı compose ağında koşar: servis adı `postgres` çözülür, --network host ve URL
# dönüşümü yok. Host psql'i (migrate, bootstrap) 127.0.0.1:$OPS_PG_HOST_PORT (varsayılan 5432,
# loopback'e yayınlı) kullanır. Varsayılan: OPS_PG_HOST_PORT → PG_HOST_PORT → 5432 (FO-308 D-12); canlıda ikisi de 5432.
# Her worker komutu önce imajın revision etiketini HEAD ile karşılaştırır (FO-308 R-1): uyuşmazsa durur.
# Parolalar komut satırına GİRMEZ: konteyner ortamında (env_file / -e) ya da stdin üzerinden gider.
set -euo pipefail

cd "$(dirname "$0")/../.."
COMPOSE=(docker compose -f deploy/vps/docker-compose.prod.yml)
ENV_FILE=deploy/vps/.env.prod
DB_ENV_FILE=deploy/vps/.env.db
OPS_PG_HOST_PORT="${OPS_PG_HOST_PORT:-${PG_HOST_PORT:-5432}}"
[ -f "$ENV_FILE" ] || { echo "ops: $ENV_FILE yok" >&2; exit 1; }
[ -f "$DB_ENV_FILE" ] || { echo "ops: $DB_ENV_FILE yok" >&2; exit 1; }

die() { echo "ops: $*" >&2; exit 1; }

# .env.prod'dan tek bir değer okur (dosya source edilmez; değer ekrana basılmaz).
env_value() { grep -E "^$1=" "$ENV_FILE" | head -n 1 | cut -d= -f2- || true; }
# .env.db'den tek bir değer okur (aynı kurallar).
db_value() { grep -E "^$1=" "$DB_ENV_FILE" | head -n 1 | cut -d= -f2- || true; }

# postgresql://user:parola@host/... içinden parolayı çıkarır, yüzde-kodunu çözer (yalnız çekirdek perl).
pw_from_url() {
  local rest="${1#*://}"
  rest="${rest#*:}"
  rest="${rest%%@*}"
  printf %s "$rest" | perl -pe 's/%([0-9A-Fa-f]{2})/chr(hex($1))/ge'
}

# worker konteyneri (compose ağında, --no-deps, tek seferlik). $1 = owner | app; kalanı komut.
# owner: DATABASE_URL, konteynerdeki OWNER_DATABASE_URL ile değiştirilir.
# app:   DATABASE_URL olduğu gibi kalır (fabrika_app). verify yine de OWNER_DATABASE_URL'i ister (satır beklentisi).
# OWNER_DATABASE_URL yalnız bu tek seferlik konteynere, `-e` ile host ortamından geçer; kalıcı servislere girmez.
# FO-308 R-1: imajın revision etiketi (Dockerfile ARG GIT_REVISION → LABEL) checkout'taki HEAD ile aynı olmalı.
# Operatör derlemeyi atlarsa ya da eski imajı yeniden etiketlerse eski schema/rls dosyalarıyla koşmasın.
check_worker_revision() {
  local want built
  want="$(git rev-parse HEAD 2>/dev/null)" || die "git HEAD okunamadı (depo kökünde değil)"
  built="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' fonbridge-worker:local 2>/dev/null)" \
    || die "fonbridge-worker:local imajı yok; önce derleyin (RUNBOOK §6 adım 3)"
  [ "$built" = "$want" ] || die "imaj revision uyuşmuyor (imaj=${built:-yok}, HEAD=$want). GIT_REVISION=\$(git rev-parse HEAD) ile yeniden derleyin (RUNBOOK §6 adım 3)"
}

worker_run() {
  local role="$1"
  shift
  check_worker_revision
  local owner_url
  owner_url="$(db_value OWNER_DATABASE_URL)"
  [ -n "$owner_url" ] || die "OWNER_DATABASE_URL $DB_ENV_FILE içinde boş"
  OWNER_DATABASE_URL="$owner_url" "${COMPOSE[@]}" run --rm --no-deps -e OWNER_DATABASE_URL worker sh -c \
    'export SEED_DEMO=false; if [ "$1" = owner ]; then export DATABASE_URL="$OWNER_DATABASE_URL"; fi; shift; exec "$@"' \
    sh "$role" "$@"
}

case "${1:-}" in
  bootstrap)
    owner_pw="$(pw_from_url "$(db_value OWNER_DATABASE_URL)")"
    jobs_pw="$(pw_from_url "$(env_value JOBS_DATABASE_URL)")"
    [ -n "$owner_pw" ] && [ -n "$jobs_pw" ] || die "OWNER_DATABASE_URL ($DB_ENV_FILE) / JOBS_DATABASE_URL ($ENV_FILE) içinde parola yok"
    case "$owner_pw$jobs_pw" in *\'*|*\\*) die "parolada tek tırnak ya da ters eğik çizgi olamaz (psql \\set)";; esac
    # Parolalar stdin'den gider; süper kullanıcı soket üzerinden (konteyner içi, parola gerekmez).
    { printf "\\set owner_pw '%s'\n" "$owner_pw"
      printf "\\set jobs_pw '%s'\n" "$jobs_pw"
      cat deploy/vps/bootstrap-roles.sql; } \
      | "${COMPOSE[@]}" exec -T postgres psql -U fabrika -d fabrika -X -q -v ON_ERROR_STOP=1 -f -
    ;;
  diff)     worker_run owner node_modules/.bin/prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code ;;
  push)     worker_run owner node_modules/.bin/prisma db push ;;
  rls-role)
    [ -n "$(env_value DATABASE_URL_RLS_TEST)" ] || die "DATABASE_URL_RLS_TEST boş (scripts/setup-rls-role.ts parolayı oradan alır)"
    # NG-581 (B3): fabrika_system'in parolası da .env.prod'dan gelir. Boşsa setup-rls-role.ts parola üretip
    # tek seferlik run konteynerinin .env'ine yazar ve parola kaybolur; bu yüzden burada durur.
    [ -n "$(env_value DATABASE_URL_SYSTEM)" ] || die "DATABASE_URL_SYSTEM boş (fabrika_system parolası bu anahtardan gelir; rls-role'dan önce doldurun)"
    worker_run owner node_modules/.bin/tsx scripts/setup-rls-role.ts ;;
  rls)      worker_run owner node_modules/.bin/tsx scripts/apply-rls.ts ;;
  seed)
    # Demo ayrımı (SEED_DEMO) kapısı İMAJIN İÇİNDE denetlenir (FO-301 D-9): host checkout'u değil,
    # koşan imajdaki prisma/seed.ts. Eski imajda SEED_DEMO yoksa seed başlamadan durur.
    worker_run owner sh -c 'grep -q SEED_DEMO prisma/seed.ts || { echo "ops: imajdaki prisma/seed.ts SEED_DEMO desteklemiyor (FO-251 birleşmeden canlıda seed çalıştırılmaz)" >&2; exit 1; }; exec node_modules/.bin/tsx prisma/seed.ts' ;;
  seed-regional-programs)
    # NG-646 (N-4): yalnız bölgesel program tabloları; tam seed plan fiyatlarını ve şablonları sıfırlar. Sahip rolle
    # koşar: bu tablolarda FORCE RLS yok, sahip RLS'ten muaf (scripts/seed-regional-programs.ts başlığı, N-3).
    worker_run owner node_modules/.bin/tsx scripts/seed-regional-programs.ts ;;
  r1)
    # R-1 (RELEASE_CHECKLIST §3.1 adım 0a): sahip rolle salt okur betik. Parola ne URL'de ne argv'de: PGPASSWORD ortamda.
    raw="$(db_value OWNER_DATABASE_URL)"
    [ -n "$raw" ] || die "OWNER_DATABASE_URL boş ($DB_ENV_FILE)"
    url="$(printf %s "$raw" | sed -E "s#@postgres:[0-9]+/#@127.0.0.1:${OPS_PG_HOST_PORT}/#; s/([?&])schema=[^&]*&?/\1/; s/[?&]$//; s#sslrootcert=/app/certs/#sslrootcert=${PWD}/certs/#; s#^(postgresql://[^:/@]+):[^@]*@#\1@#")"
    out="$(PGPASSWORD="$(pw_from_url "$raw")" psql "$url" -X -v ON_ERROR_STOP=1 -f scripts/golive/r1-topicmatch-check.sql 2>&1)" \
      || { printf '%s\n' "$out" >&2; die "R-1 betiği hata verdi"; }
    printf '%s\n' "$out"
    # Karar R1_SONUC satırında. DUR_MUKERRER ve RLS_KOR durdurur; diğerleri (TEMIZ, DB_PUSH_ONCESI, ANAHTAR_YOK, NULLS_DISTINCT) devam.
    printf '%s\n' "$out" | grep -qE 'R1_SONUC[[:space:]]*\|[[:space:]]*(TEMIZ|DB_PUSH_ONCESI|ANAHTAR_YOK|NULLS_DISTINCT)[[:space:]]*$' \
      || die "R-1 DUR: TopicMatch kontrolü devam ettirmiyor (bkz. R1_SONUC satırı yukarıda)"
    ;;
  verify)   worker_run app node_modules/.bin/tsx scripts/check-rls-live.ts --require-db ;;
  verify-first-install)
    # NG-528: boş kurulumda okuma ölçülemez; verify bunu başarısız sayar. Bu komut yalnız o durumu kabul eder.
    worker_run app node_modules/.bin/tsx scripts/check-rls-live.ts --require-db --allow-empty ;;
  migrate)
    # Host psql: sahip URL'i (.env.db'deki OWNER_DATABASE_URL) okur; dosyayı source etmez, şifreyi ekrana basmaz.
    # DB-1 (Supabase): URL'deki sertifika yolu konteyner yoludur (/app/certs/...); host'ta aynı dosya depo
    # kökündeki certs/ altındadır (Dockerfile bunu /app/certs'e kopyalar). Yol host'a çevrilir.
    url="$(db_value OWNER_DATABASE_URL)"
    url="$(printf %s "$url" | sed -E "s#@postgres:[0-9]+/#@127.0.0.1:${OPS_PG_HOST_PORT}/#; s/([?&])schema=[^&]*&?/\1/; s/[?&]$//; s#sslrootcert=/app/certs/#sslrootcert=${PWD}/certs/#")"
    [ -n "$url" ] || die "OWNER_DATABASE_URL boş ($DB_ENV_FILE)"
    DATABASE_URL="$url" scripts/apply-migrations.sh
    ;;
  *)
    echo "kullanım: $0 {bootstrap|r1|diff|push|rls-role|rls|migrate|seed|seed-regional-programs|verify|verify-first-install}" >&2
    exit 2
    ;;
esac
