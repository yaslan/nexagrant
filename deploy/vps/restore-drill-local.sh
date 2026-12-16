#!/usr/bin/env bash
# NG-579 · P8 — R2'deki yedekten geri yükleme provası, TEK KOMUT (patron; WSL Ubuntu + Docker). CANLI DEĞİL.
#
#   bash restore-drill-local.sh
#
# Sorar: R2 Account ID, kova adı, Access Key ID ve Secret (gizli, ekranda görünmez), age özel anahtar dosyasının yolu.
# Akış:
#   1. R2'de en yeni db/*.dump.age nesnesi seçilir ve indirilir (yalnız okuma).
#   2. sha256, age ÇÖZMEDEN ÖNCE doğrulanır.
#   3. age -d ile geçici dizinde çözülür (özel anahtar yalnız bu dosyayı okur; kopyalanmaz).
#   4. İzole konteyner (pgvector/pgvector:pg16, rastgele parola, ağa yayımlanmaz) kalkar; roller
#      fabrika_app ve fabrika_system oluşturulur; pg_restore koşar.
#   5. Tablo başına satır sayısı, RLS durumu ve süre basılır. Hiçbir sır ya da satır içeriği basılmaz.
#   6. ÇIKIŞTA (başarı ya da hata) konteyner ve geçici dizin silinir; silindiği kontrol edilip basılır.
#
# Ortam (yalnız test provası; patron ayarlamaz): R2_ENDPOINT_URL (yerel S3 uyumlu depo), RESTORE_IMAGE.
set -euo pipefail

IMAGE="${RESTORE_IMAGE:-pgvector/pgvector:pg16}"
DEFAULT_BUCKET="fonbridge-db-yedek"
TIMEOUT_READY=60

log()  { printf '%s [restore-drill] %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

for t in aws age shasum docker openssl awk; do
  command -v "$t" >/dev/null 2>&1 || fail "$t yok (WSL'e kurun; bkz. BACKUP-R2-KURULUM §2 P0)"
done
docker info >/dev/null 2>&1 || fail "Docker çalışmıyor (Docker Desktop WSL entegrasyonunu açın)"

workdir=""
cname="fb-restore-drill-$$"
cleanup() {
  local rc=$?
  docker rm -f "$cname" >/dev/null 2>&1 || true
  if [ -n "$workdir" ]; then rm -rf "$workdir"; fi
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION 2>/dev/null || true
  local left_c left_d
  left_c="$(docker ps -a --filter "name=^${cname}$" -q 2>/dev/null | wc -l | tr -d ' ')"
  left_d="no"; if [ -n "$workdir" ] && [ -e "$workdir" ]; then left_d="yes"; fi
  log "temizlik: konteyner kalan=$left_c, geçici dizin kalan=$left_d"
  exit "$rc"
}
trap cleanup EXIT

ask() {
  local var="$1" label="$2" re="$3" mode="${4:-}" val=""
  while :; do
    if [[ "$mode" == *secret* ]]; then
      read -r -s -p "$label (ekranda görünmez): " val || fail "girdi kesildi"
      printf '\n'
    else
      read -r -p "$label: " val || fail "girdi kesildi"
    fi
    if [[ "$val" =~ $re ]]; then break; fi
    printf '  biçim uymuyor, tekrar deneyin\n'
  done
  if [[ "$mode" == *secret* ]]; then printf '  alındı (ekrana yazılmadı)\n'; fi
  printf -v "$var" '%s' "$val"
}

printf '== Geri yükleme provası (R2 AB kovası, izole konteyner; canlı DEĞİL) ==\n'
ask R2_ACCOUNT_ID "R2 Account ID (32 küçük harf/rakam)" '^[0-9a-f]{32}$'
ask BUCKET "Yedek kova adı (Enter = $DEFAULT_BUCKET)" '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$|^$'
BUCKET="${BUCKET:-$DEFAULT_BUCKET}"
ask KEY_ID "R2 Access Key ID (yalnız okuma iznli ayrı token)" '^[0-9a-f]{32}$' secret
ask KEY_SECRET "R2 Secret Access Key" '^[^[:space:]]{32,256}$' secret
ask AGE_KEY_FILE "age özel anahtar dosyasının tam yolu (örn. /home/<kullanici>/fonbridge-yedek-ozel.txt)" '^/.+'
[ -f "$AGE_KEY_FILE" ] || fail "özel anahtar dosyası bulunamadı (yol kontrol edin)"

ENDPOINT="${R2_ENDPOINT_URL:-https://${R2_ACCOUNT_ID}.eu.r2.cloudflarestorage.com}"
export AWS_ACCESS_KEY_ID="$KEY_ID" AWS_SECRET_ACCESS_KEY="$KEY_SECRET" AWS_DEFAULT_REGION=auto
unset KEY_ID KEY_SECRET

# Geçici dizin WSL içinde (Windows yolunda değil), yalnız bu kullanıcıya açık.
workdir="$(mktemp -d "$HOME/.fonbridge-restore-drill.XXXXXX")"
chmod 700 "$workdir"

start="$(date +%s)"

log "en yeni yedek aranıyor (kova: $BUCKET)"
latest="$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix 'db/' --endpoint-url "$ENDPOINT" \
  --query "sort_by(Contents[?ends_with(Key, '.dump.age')], &LastModified)[-1].Key" --output text 2>/dev/null)" \
  || fail "kova listelenemedi (uç nokta, token ya da kova adı)"
[ -n "$latest" ] && [ "$latest" != "None" ] || fail "kovada db/*.dump.age yedeği yok"
name="$(basename "$latest")"
log "seçildi: $name"

aws s3 cp "s3://$BUCKET/$latest" "$workdir/$name" --endpoint-url "$ENDPOINT" --only-show-errors \
  || fail "yedek indirilemedi"
aws s3 cp "s3://$BUCKET/$latest.sha256" "$workdir/$name.sha256" --endpoint-url "$ENDPOINT" --only-show-errors \
  || fail ".sha256 indirilemedi"

# Çözmeden ÖNCE bütünlük (sha256 dosyası yedekle aynı ada bakar; bu yüzden ad korundu).
( cd "$workdir" && shasum -a 256 -c "$name.sha256" ) >/dev/null 2>&1 \
  || fail "sha256 uyuşmuyor: yedek bozuk ya da eksik; çözülmedi"
log "sha256 OK (çözmeden önce)"

dump="${name%.age}"
age -d -i "$AGE_KEY_FILE" -o "$workdir/$dump" "$workdir/$name" 2>/dev/null \
  || fail "age çözümü başarısız (özel anahtar bu yedeğe ait değil ya da dosya bozuk)"
[ -s "$workdir/$dump" ] || fail "çözülmüş döküm boş"
rm -f "$workdir/$name"   # şifreli kopya artık gerekmiyor
log "çözüldü: $dump ($(wc -c < "$workdir/$dump" | tr -d ' ') bayt)"

log "izole konteyner kalkıyor ($IMAGE)"
pw="$(openssl rand -hex 24)"
docker run -d --name "$cname" -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=fabrika "$IMAGE" >/dev/null
unset pw

ready=0
for _ in $(seq 1 "$TIMEOUT_READY"); do
  if docker exec "$cname" pg_isready -U postgres -q 2>/dev/null; then ready=1; break; fi
  sleep 1
done
[ "$ready" -eq 1 ] || fail "konteyner $TIMEOUT_READY sn içinde hazır olmadı"

# Yedek rolleri (dump GRANT'leri bunlara bağlı; ADR-0013). Parola ve login yok.
docker exec "$cname" psql -U postgres -d fabrika -v ON_ERROR_STOP=1 -q -c "
do \$\$ begin
  if not exists (select from pg_roles where rolname='fabrika_app') then create role fabrika_app nologin nobypassrls; end if;
  if not exists (select from pg_roles where rolname='fabrika_system') then create role fabrika_system nologin nobypassrls; end if;
end \$\$;" >/dev/null || fail "roller oluşturulamadı"

docker cp "$workdir/$dump" "$cname:/tmp/restore.dump" >/dev/null || fail "döküm konteynere kopyalanamadı"
log "pg_restore koşuyor"
docker exec "$cname" pg_restore --no-owner --exit-on-error -U postgres -d fabrika /tmp/restore.dump \
  || fail "pg_restore başarısız"
log "pg_restore bitti"

# Satır sayıları (tablo adı ve sayı; satır içeriği yok).
count_sql="$(docker exec "$cname" psql -U postgres -d fabrika -At -c "select string_agg(format('select %L as t, count(*) as n from %I.%I', schemaname||'.'||tablename, schemaname, tablename), ' union all ') from pg_tables where schemaname in ('public','graphile_worker')")"
[ -n "$count_sql" ] || fail "tablo listesi boş: döküm beklenen şemaları içermiyor"
counts="$(docker exec "$cname" psql -U postgres -d fabrika -At -F ' ' -c "$count_sql")" || fail "satır sayımı başarısız"
log "tablo satır sayıları:"
printf '%s\n' "$counts" | sed 's/^/  /'
total_rows="$(printf '%s\n' "$counts" | awk '{s+=$2} END{print s+0}')"
table_n="$(printf '%s\n' "$counts" | awk 'NF{n++} END{print n+0}')"
log "toplam: $table_n tablo, $total_rows satır"
[ "$table_n" -gt 0 ] || fail "hiç tablo geri yüklenmedi"

rls="$(docker exec "$cname" psql -U postgres -d fabrika -At -F ' ' -c "select count(*) filter (where c.relrowsecurity), count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'")"
policies="$(docker exec "$cname" psql -U postgres -d fabrika -At -c "select count(*) from pg_policies where schemaname='public'")"
log "RLS (public şeması, RLS açık / tablo): $rls; politika sayısı: $policies"

end="$(date +%s)"
log "süre: $((end - start)) sn"
log "PROVA: ok (yedek indirildi, sha256 doğrulandı, çözüldü, geri yüklendi; canlıya dokunulmadı)"
