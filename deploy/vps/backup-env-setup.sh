#!/usr/bin/env bash
# NG-579 · Yedek ayar dosyasını patron adına, güvenle yazar (BACKUP-R2-KURULUM.md §2.1, adım P3).
#
#   sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh
#
# Patron bu betiği KENDİ SSH oturumunda çalıştırır; ajan değerleri görmez.
# - Değerleri tek tek sorar; biçimi kontrol eder, yanlışsa yeniden sorar.
# - Gizli değerleri (R2 anahtar sırrı, kalp atışı adresi) read -s ile alır: ekranda görünmez, yalnız "alındı" yazılır.
# - Veritabanı bağlantısı, canlı DB kaynağından (varsayılan /opt/fonbridge/deploy/vps/.env.db, anahtar
#   POSTGRES_PASSWORD) ekrana basılmadan kurulur: kullanıcı fabrika (compose POSTGRES_USER, süper kullanıcı),
#   sunucu 127.0.0.1 (compose yalnız loopback'e yayımlar). Parola yüzde-kodlanır. Kaynak dosyada
#   DATABASE_URL_MIGRATE aranmaz: o satır canlıda yoktur (RELEASE_CHECKLIST: kullanılmayanlar).
# - Sonuç 600 izinli geçici dosyaya yazılır, sonra atomik olarak backup.env'in yerine geçer.
# - Dosya zaten varsa ve 'evet' denirse, yazmadan önce aynı dizine 600 izinli kopyası alınır
#   (<dosya>.bak-<UTC damga>.<rastgele>); kopya alınamazsa durur. Kopya da sır taşır.
# - Yedek betiğinin yerel temizliği KAPALI yazılır (BACKUP_LOCAL_PRUNE=off; açılışı BACKUP-R2-KURULUM G9).
# - Yalnız "dolu" / "BOS" kontrolü ekrana basılır; hiçbir değer basılmaz.
# - Yolun varlığı (/etc/fonbridge) P2 ile oluşturulmuş olmalı; yoksa durur.
#
# Ortam (test ve farklı yol için): BACKUP_ENV_FILE, BACKUP_DB_SOURCE_FILE.
set -euo pipefail

ENV_FILE="${BACKUP_ENV_FILE:-/etc/fonbridge/backup.env}"
DB_SOURCE_FILE="${BACKUP_DB_SOURCE_FILE:-/opt/fonbridge/deploy/vps/.env.db}"
DB_PASSWORD_KEY="POSTGRES_PASSWORD"
DB_USER="fabrika"   # compose: POSTGRES_USER (süper kullanıcı; yedek için gerekli, RLS'i atlar)
DB_NAME="fabrika"
DB_HOST="127.0.0.1" # compose: "127.0.0.1:${PG_HOST_PORT:-5432}:5432"
ENV_DIR="$(dirname "$ENV_FILE")"

say() { printf '%s\n' "$*"; }
fail() { printf 'DUR: %s\n' "$*" >&2; exit 1; }

[ -d "$ENV_DIR" ] || fail "$ENV_DIR yok. Önce BACKUP-R2-KURULUM §2 P2 adımını (dizin ve izinler) yapın."

if [ -e "$ENV_FILE" ]; then
  read -r -p "$ENV_FILE zaten var. Üzerine yazılsın mı? Yazmak için tam olarak 'evet' yazın: " ans || fail "girdi kesildi"
  [ "$ans" = "evet" ] || fail "iptal edildi; mevcut dosya değişmedi"
fi

# ask VAR "etiket" REGEX [secret] [optional]
ask() {
  local var="$1" label="$2" re="$3" mode="${4:-}" val=""
  while :; do
    if [[ "$mode" == *secret* ]]; then
      read -r -s -p "$label (ekranda görünmez): " val || fail "girdi kesildi"
      say ""
    else
      read -r -p "$label: " val || fail "girdi kesildi"
    fi
    if [ -z "$val" ] && [[ "$mode" == *optional* ]]; then break; fi
    if [[ "$val" =~ $re ]]; then break; fi
    say "  biçim uymuyor, tekrar deneyin"
  done
  if [[ "$mode" == *secret* ]]; then
    if [ -n "$val" ]; then say "  alındı (ekrana yazılmadı)"; else say "  boş bırakıldı"; fi
  fi
  printf -v "$var" '%s' "$val"
}

say "== Yedek ayarları (R2 AB kovası) =="
ask R2_ACCOUNT_ID "R2 Account ID (32 küçük harf/rakam, Cloudflare panelinde)" '^[0-9a-f]{32}$'
ask R2_BACKUP_BUCKET "Yedek kova adı (örn. fonbridge-db-yedek)" '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'
ask BACKUP_AGE_RECIPIENT "age açık anahtarı (age1 ile başlar)" '^age1[a-z0-9]{58}$'
ask AWS_ACCESS_KEY_ID "R2 Access Key ID" '^[0-9a-f]{32}$' secret
ask AWS_SECRET_ACCESS_KEY "R2 Secret Access Key" '^[^[:space:]]{32,256}$' secret
ask BACKUP_HEARTBEAT_URL "Dış kalp atışı adresi (boş bırakılabilir)" '^https://[^[:space:]]+$' "secret optional"

say "== Veritabanı bağlantısı (kaynak: $DB_SOURCE_FILE, ekrana basılmaz) =="
[ -f "$DB_SOURCE_FILE" ] || fail "kaynak dosya yok: $DB_SOURCE_FILE (canlıda deploy/vps/.env.db; RUNBOOK §2)"

# Değer okuma: son eşleşen satır, satır sonu CR ve tek/çift tırnak soyulur (compose .env.db tırnaksız yazılır).
read_env_value() {
  local key="$1" file="$2" v
  v="$(grep -E "^${key}=" "$file" | tail -n 1 | cut -d= -f2- || true)"
  v="${v%$'\r'}"
  v="${v#\"}"; v="${v%\"}"
  printf '%s' "$v"
}

db_pass="$(read_env_value "$DB_PASSWORD_KEY" "$DB_SOURCE_FILE")"
[ -n "$db_pass" ] || fail "$DB_SOURCE_FILE içinde $DB_PASSWORD_KEY boş ya da yok"
db_port="$(read_env_value PG_HOST_PORT "$DB_SOURCE_FILE")"
db_port="${db_port:-5432}"
[[ "$db_port" =~ ^[0-9]{2,5}$ ]] || fail "PG_HOST_PORT sayı değil"

# Parola yüzde-kodlanır (URL içinde güvenli). Yalnız ASCII kabul edilir: çok baytlı karakter yanlış kodlanır.
pct_encode() {
  local LC_ALL=C s="$1" out="" i c hex
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9._~-]) out+="$c" ;;
      *) printf -v hex '%%%02X' "'$c"; out+="$hex" ;;
    esac
  done
  printf '%s' "$out"
}
if LC_ALL=C grep -q '[^ -~]' <<< "$db_pass"; then
  fail "$DB_PASSWORD_KEY yalnız ASCII olmalı (yüzde-kodlama için); değer gösterilmez"
fi
db_url="postgresql://${DB_USER}:$(pct_encode "$db_pass")@${DB_HOST}:${db_port}/${DB_NAME}"
unset db_pass
say "  kullanıcı rolü: $DB_USER, adres: $DB_HOST:$db_port (bağlantı dizesi hazır, ekrana yazılmadı)"

# Değerleri sourcing'e güvenli biçimde yaz: tek tırnak içinde, içerideki ' kaçışlı.
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

tmp="$(mktemp "$ENV_DIR/.backup.env.XXXXXX")"   # mktemp: 600
trap 'rm -f "$tmp"' EXIT
{
  printf 'BACKUP_DATABASE_URL=%s\n' "$(quote "$db_url")"
  printf 'BACKUP_AGE_RECIPIENT=%s\n' "$(quote "$BACKUP_AGE_RECIPIENT")"
  printf 'R2_ACCOUNT_ID=%s\n' "$(quote "$R2_ACCOUNT_ID")"
  printf 'R2_BACKUP_BUCKET=%s\n' "$(quote "$R2_BACKUP_BUCKET")"
  printf 'R2_JURISDICTION=%s\n' "$(quote eu)"
  printf 'AWS_ACCESS_KEY_ID=%s\n' "$(quote "$AWS_ACCESS_KEY_ID")"
  printf 'AWS_SECRET_ACCESS_KEY=%s\n' "$(quote "$AWS_SECRET_ACCESS_KEY")"
  printf 'FONBRIDGE_REPO=%s\n' "$(quote /opt/fonbridge-backup)"
  printf 'BACKUP_DIR=%s\n' "$(quote /var/backups/fonbridge)"
  printf 'BACKUP_LOCAL_PRUNE=%s\n' "$(quote off)"
  if [ -n "$BACKUP_HEARTBEAT_URL" ]; then
    printf 'BACKUP_HEARTBEAT_URL=%s\n' "$(quote "$BACKUP_HEARTBEAT_URL")"
  fi
} > "$tmp"
chmod 600 "$tmp"
# Üzerine yazmadan önce kopya. mktemp adı benzersiz ve 600 açar: aynı saniyedeki ikinci koşu öncekini ezmez.
if [ -e "$ENV_FILE" ]; then
  bak="$(mktemp "$ENV_FILE.bak-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")" \
    || fail "mevcut dosyanın kopyası alınamadı; mevcut dosya değişmedi"
  if ! cat "$ENV_FILE" > "$bak" || ! cmp -s "$ENV_FILE" "$bak"; then
    rm -f "$bak"
    fail "mevcut dosyanın kopyası alınamadı; mevcut dosya değişmedi"
  fi
  say "Önceki dosyanın kopyası: $bak (izin 600; sır taşır)"
fi
mv -f "$tmp" "$ENV_FILE"
trap - EXIT

say "== Kontrol (değer gösterilmez) =="
for v in BACKUP_DATABASE_URL BACKUP_AGE_RECIPIENT R2_ACCOUNT_ID R2_BACKUP_BUCKET R2_JURISDICTION AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
  val="$(set -a; . "$ENV_FILE"; set +a; eval "printf '%s' \"\${$v:-}\"")"
  if [ -n "$val" ]; then say "$v: dolu"; else say "$v: BOS"; fi
done
if grep -q '^BACKUP_HEARTBEAT_URL=' "$ENV_FILE"; then say "BACKUP_HEARTBEAT_URL: dolu"; else say "BACKUP_HEARTBEAT_URL: boş (dış kalp atışı kapalı; yedek yine çalışır, uyarı düşer)"; fi
if grep -q '^R2_ENDPOINT_URL=' "$ENV_FILE"; then say "UYARI: R2_ENDPOINT_URL bulundu (yalnız test içindir)"; fi
say "Tamam: $ENV_FILE yazıldı (izin: $(stat -c %a "$ENV_FILE" 2>/dev/null || echo ?))."
say "Sonraki: yukarıdaki 7 zorunlu satır 'dolu' olmalı; sonra 'değerler girildi' yazın."
