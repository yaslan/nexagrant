#!/usr/bin/env bash
# NG-579 · P8 — R2'deki yedekten geri yükleme provası, TEK KOMUT (patron; WSL Ubuntu + Docker). CANLI DEĞİL.
#
#   bash restore-drill-local.sh
#
# Sorar: R2 Account ID, kova adı, R2 yargı bölgesi (eu = AB kovası; boş = bölgesiz), Access Key ID ve Secret
# (gizli, ekranda görünmez), age özel anahtar dosyasının yolu.
# Bölge, backup-to-r2.sh'deki R2_JURISDICTION ile aynı değerleri kullanır; başka bir değerde betik hemen durur.
# Mevcut kova fonbridge-backups'ın bölgesi Cloudflare panelinden okunana kadar bilinmiyor (BACKUP-R2-KURULUM §0):
# yanlış bölge girilirse kova listelenemez ve betik indirme yapmadan FAIL ile durur.
# Akış:
#   1. R2'de en yeni db/*.dump.age nesnesi seçilir ve indirilir (yalnız okuma).
#   2. sha256, age ÇÖZMEDEN ÖNCE doğrulanır.
#   3. age -d ile geçici dizinde çözülür (özel anahtar yalnız bu dosyayı okur; kopyalanmaz).
#   4. İzole konteyner (pgvector/pgvector:pg16, rastgele parola, ağa yayımlanmaz) canlıdaki süper kullanıcı
#      adıyla (fabrika) kalkar; canlı rol modelinin adları oluşturulur (ROLLER); pg_restore koşar.
#      Dökümdeki her rol bu listede olmalı: eksik rol pg_restore --exit-on-error ile durdurur.
#   5. Dökümün kendi envanteri (pg_restore --list) ile geri yüklenen tablo, RLS ve politika sayıları karşılaştırılır;
#      uyuşmazlık FAIL. Satır sayıları basılır; satır içeriği ya da sır basılmaz.
#      Boş yedek FAIL: toplam satır 0 ise ya da CEKIRDEK tablolarından biri boş/eksikse prova geçmez.
#   6. ÇIKIŞTA (başarı ya da hata) konteyner ve geçici dizin silinir; silindiği kontrol edilip basılır.
#
# Ortam (yalnız test provası; patron ayarlamaz): R2_ENDPOINT_URL (yerel S3 uyumlu depo), RESTORE_IMAGE.
set -euo pipefail

IMAGE="${RESTORE_IMAGE:-pgvector/pgvector:pg16}"
DEFAULT_BUCKET="fonbridge-db-yedek"
TIMEOUT_READY=60
# Canlı süper kullanıcı (.env.db: POSTGRES_USER=fabrika). Döküm bu rolün varsayılan ACL'lerini taşır.
SUP="fabrika"
# ROLLER: canlı rol modeli (deploy/vps/bootstrap-roles.sql ve prisma/rls-app-role.sql, satır 136 listesi).
# Parola ve login yok; yalnız adları gerekir (--no-owner; ACL ve ALTER DEFAULT PRIVILEGES FOR ROLE bunlara bağlı).
ROLLER="fabrika_owner fabrika_jobs fabrika_app fabrika_system fabrika_migrate"
# CEKIRDEK: çalışan bir canlıda boş olamayacak tablolar (public şeması). Toplam satır > 0 tek başına yetmez.
#   ModuleCatalog, Plan, Programme: seed'in referans verisi; üretimde de yazılır (prisma/seed.ts seedReferenceData).
#   Tenant, User, Membership: ilk kayıtla birlikte oluşur; Membership FORCE RLS altındadır, yani RLS'i atlamayan
#   bir rolle alınmış yarım dökümü (katalog dolu, kiracı verisi boş) bu satır yakalar.
CEKIRDEK="ModuleCatalog Plan Programme Tenant User Membership"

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

printf '== Geri yükleme provası (R2 kovası, izole konteyner; canlı DEĞİL) ==\n'
ask R2_ACCOUNT_ID "R2 Account ID (32 küçük harf/rakam)" '^[0-9a-f]{32}$'
ask BUCKET "Yedek kova adı (Enter = $DEFAULT_BUCKET)" '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$|^$'
BUCKET="${BUCKET:-$DEFAULT_BUCKET}"
# Yargı bölgesi: backup-to-r2.sh'deki R2_JURISDICTION ile aynı değerler. Geçersiz değerde sır istenmeden durur.
printf 'R2 yargı bölgesi: "eu" = AB kovası; boş (Enter) = bölgesiz kova: '
IFS= read -r JURISDICTION || fail "girdi kesildi"
case "$JURISDICTION" in
  "") R2_HOST_SUFFIX=""; log "yargı bölgesi=bölgesiz" ;;
  eu) R2_HOST_SUFFIX=".eu"; log "yargı bölgesi=AB (R2_JURISDICTION=eu)" ;;
  *) fail "R2_JURISDICTION geçersiz (\"$JURISDICTION\"); yalnız boş ya da eu" ;;
esac
ask KEY_ID "R2 Access Key ID (yedek kovasının anahtarı; betik yalnız okur)" '^[0-9a-f]{32}$' secret
ask KEY_SECRET "R2 Secret Access Key" '^[^[:space:]]{32,256}$' secret
ask AGE_KEY_FILE "age özel anahtar dosyasının tam yolu (örn. /home/<kullanici>/fonbridge-yedek-ozel.txt)" '^/.+'
[ -f "$AGE_KEY_FILE" ] || fail "özel anahtar dosyası bulunamadı (yol kontrol edin)"

ENDPOINT="${R2_ENDPOINT_URL:-https://${R2_ACCOUNT_ID}${R2_HOST_SUFFIX}.r2.cloudflarestorage.com}"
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

log "izole konteyner kalkıyor ($IMAGE, süper kullanıcı: $SUP)"
pw="$(openssl rand -hex 24)"
docker run -d --name "$cname" -e POSTGRES_USER="$SUP" -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=fabrika "$IMAGE" >/dev/null
unset pw

# Hazır olma: resmî imaj kurulumda geçici bir sunucuyu kapatıp yeniden açar; soket üzerinden tek başarı
# yanıltır. TCP (127.0.0.1) üzerinden ARDIŞIK İKİ başarılı sorgu beklenir.
ready=0; streak=0
for _ in $(seq 1 "$TIMEOUT_READY"); do
  if docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -Atqc "select 1" >/dev/null 2>&1; then
    streak=$((streak + 1))
    if [ "$streak" -ge 2 ]; then ready=1; break; fi
  else
    streak=0
  fi
  sleep 1
done
[ "$ready" -eq 1 ] || fail "konteyner $TIMEOUT_READY sn içinde hazır olmadı (TCP)"

# Canlı rol modelinin adları (login ve parola yok). Eksik rol pg_restore'da açıkça düşer.
for r in $ROLLER; do
  docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -v ON_ERROR_STOP=1 -q -c "
do \$\$ begin
  if not exists (select from pg_roles where rolname='$r') then create role $r nologin nosuperuser nobypassrls; end if;
end \$\$;" >/dev/null || fail "rol oluşturulamadı: $r"
done
log "roller hazır: $ROLLER"

docker cp "$workdir/$dump" "$cname:/tmp/restore.dump" >/dev/null || fail "döküm konteynere kopyalanamadı"

# Döküm envanteri (kaynak tarafı): TOC girdilerinden beklenen sayılar.
toc="$(docker exec "$cname" pg_restore --list /tmp/restore.dump)" || fail "döküm envanteri okunamadı (pg_restore --list)"
exp_tables="$(printf '%s\n' "$toc" | awk '$4=="TABLE" && ($5=="public"||$5=="graphile_worker"){n++} END{print n+0}')"
exp_rls="$(printf '%s\n' "$toc" | awk '$4=="ROW" && $5=="SECURITY" && $6=="public"{n++} END{print n+0}')"
exp_pol="$(printf '%s\n' "$toc" | awk '$4=="POLICY" && $5=="public"{n++} END{print n+0}')"
log "döküm envanteri: tablo=$exp_tables, RLS açık=$exp_rls, politika=$exp_pol"

log "pg_restore koşuyor"
docker exec "$cname" pg_restore --no-owner --exit-on-error -U "$SUP" -d fabrika /tmp/restore.dump \
  || fail "pg_restore başarısız (dökümdeki bir rol ya da şema nesnesi konteynerde yok; yukarıdaki pg_restore satırına bakın)"
log "pg_restore bitti"

# Satır sayıları (tablo adı ve sayı; satır içeriği yok).
count_sql="$(docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -At -c "select string_agg(format('select %L as t, count(*) as n from %I.%I', schemaname||'.'||tablename, schemaname, tablename), ' union all ') from pg_tables where schemaname in ('public','graphile_worker')")"
[ -n "$count_sql" ] || fail "tablo listesi boş: döküm beklenen şemaları içermiyor"
counts="$(docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -At -F ' ' -c "$count_sql")" || fail "satır sayımı başarısız"
log "tablo satır sayıları:"
printf '%s\n' "$counts" | sed 's/^/  /'
total_rows="$(printf '%s\n' "$counts" | awk '{s+=$2} END{print s+0}')"
table_n="$(printf '%s\n' "$counts" | awk 'NF{n++} END{print n+0}')"
log "toplam: $table_n tablo, $total_rows satır"
[ "$table_n" -gt 0 ] || fail "hiç tablo geri yüklenmedi"
[ "$total_rows" -gt 0 ] || fail "yedek boş: $table_n tablo geri yüklendi, toplam 0 satır"
empty_core=""
for t in $CEKIRDEK; do
  n="$(printf '%s\n' "$counts" | awk -v t="public.$t" '$1==t{print $2}')"
  if [ -z "$n" ]; then empty_core="$empty_core $t(tablo yok)"
  elif [ "$n" -eq 0 ]; then empty_core="$empty_core $t(0 satır)"; fi
done
[ -z "$empty_core" ] || fail "çekirdek tablo boş ya da eksik:$empty_core; bu yedek canlıyı geri getirmez"
log "çekirdek tablolar dolu: $CEKIRDEK"

rls="$(docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -At -F ' ' -c "select count(*) filter (where c.relrowsecurity), count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'")"
policies="$(docker exec "$cname" psql -h 127.0.0.1 -U "$SUP" -d fabrika -At -c "select count(*) from pg_policies where schemaname='public'")"
rls_on="${rls% *}"
log "RLS (public şeması, RLS açık / tablo): $rls; politika sayısı: $policies"

# Döküm envanteriyle karşılaştırma: sayılar tutmuyorsa geri yükleme eksik sayılır.
[ "$table_n" -eq "$exp_tables" ] || fail "tablo sayısı dökümle uyuşmuyor: geri yüklenen $table_n, dökümde $exp_tables"
[ "$rls_on" -eq "$exp_rls" ] || fail "RLS açık tablo sayısı dökümle uyuşmuyor: $rls_on, dökümde $exp_rls"
[ "$policies" -eq "$exp_pol" ] || fail "politika sayısı dökümle uyuşmuyor: $policies, dökümde $exp_pol"
log "döküm envanteriyle uyuşuyor: tablo $table_n, RLS açık $rls_on, politika $policies"

end="$(date +%s)"
log "süre: $((end - start)) sn"
log "PROVA: ok (yedek indirildi, sha256 doğrulandı, çözüldü, geri yüklendi, döküm envanteriyle uyuşuyor; canlıya dokunulmadı)"
