#!/usr/bin/env bash
# NG-579 · Yedek ayar dosyasını patron adına, güvenle yazar (BACKUP-R2-KURULUM.md §1 Adım 6).
#
#   sudo bash /opt/fonbridge-backup/deploy/vps/backup-env-setup.sh
#
# Patron bu betiği KENDİ SSH oturumunda çalıştırır; ajan değerleri görmez.
# - Değerleri tek tek sorar; biçimi kontrol eder, yanlışsa yeniden sorar.
# - Gizli değerleri (R2 anahtar sırrı) read -s ile alır: ekranda görünmez, yalnız "alındı" yazılır.
# - Veritabanı bağlantısı, kaynak dosyadan (varsayılan /opt/fonbridge/.env, anahtar DATABASE_URL_MIGRATE)
#   ekrana basılmadan kopyalanır. Kullanıcı adı fabrika_app ise reddedilir (yedek boş çıkar: RUNBOOK).
# - Sonuç 600 izinli geçici dosyaya yazılır, sonra atomik olarak backup.env'in yerine geçer.
# - Yalnız "dolu" / "BOS" kontrolü ekrana basılır; hiçbir değer basılmaz.
# - Yolun varlığı (/etc/fonbridge) P2 ile oluşturulmuş olmalı; yoksa durur.
#
# Ortam (test ve farklı yol için): BACKUP_ENV_FILE, BACKUP_DB_SOURCE_FILE.
set -euo pipefail

ENV_FILE="${BACKUP_ENV_FILE:-/etc/fonbridge/backup.env}"
SOURCE_FILE="${BACKUP_DB_SOURCE_FILE:-/opt/fonbridge/.env}"
DB_SOURCE_KEY="DATABASE_URL_MIGRATE"
APP_ROLE="fabrika_app"
ENV_DIR="$(dirname "$ENV_FILE")"

say() { printf '%s\n' "$*"; }
fail() { printf 'DUR: %s\n' "$*" >&2; exit 1; }

[ -d "$ENV_DIR" ] || fail "$ENV_DIR yok. Önce BACKUP-R2-KURULUM §2 P2 adımını (dizin ve izinler) yapın."

if [ -e "$ENV_FILE" ]; then
  read -r -p "$ENV_FILE zaten var. Üzerine yazılsın mı? Yazmak için tam olarak 'evet' yazın: " ans || fail "girdi kesildi"
  [ "$ans" = "evet" ] || fail "iptal edildi; mevcut dosya değişmedi"
fi

# ask VAR "etiket" REGEX [secret|optional]
ask() {
  local var="$1" label="$2" re="$3" mode="${4:-}" val=""
  while :; do
    if [ "$mode" = "secret" ]; then
      read -r -s -p "$label (ekranda görünmez): " val || fail "girdi kesildi"
      say ""
    else
      read -r -p "$label: " val || fail "girdi kesildi"
    fi
    if [ -z "$val" ] && [ "$mode" = "optional" ]; then break; fi
    if [[ "$val" =~ $re ]]; then break; fi
    say "  biçim uymuyor, tekrar deneyin"
  done
  if [ "$mode" = "secret" ]; then say "  alındı (ekrana yazılmadı)"; fi
  printf -v "$var" '%s' "$val"
}

say "== Yedek ayarları (R2 AB kovası) =="
ask R2_ACCOUNT_ID "R2 Account ID (32 küçük harf/rakam, Cloudflare panelinde)" '^[0-9a-f]{32}$'
ask R2_BACKUP_BUCKET "Yedek kova adı (örn. fonbridge-db-yedek)" '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'
ask BACKUP_AGE_RECIPIENT "age açık anahtarı (age1 ile başlar)" '^age1[a-z0-9]{58}$'
ask AWS_ACCESS_KEY_ID "R2 Access Key ID" '^[0-9a-f]{32}$' secret
ask AWS_SECRET_ACCESS_KEY "R2 Secret Access Key" '^[^[:space:]]{32,256}$' secret
ask BACKUP_HEARTBEAT_URL "Dış kalp atışı adresi (boş bırakılabilir)" '^https://[^[:space:]]+$' optional

say "== Veritabanı bağlantısı (kaynak: $SOURCE_FILE, ekrana basılmaz) =="
[ -f "$SOURCE_FILE" ] || fail "kaynak dosya yok: $SOURCE_FILE"
db_url="$(grep -E "^${DB_SOURCE_KEY}=" "$SOURCE_FILE" | tail -n 1 | cut -d= -f2- || true)"
db_url="${db_url#\'}"; db_url="${db_url%\'}"; db_url="${db_url#\"}"; db_url="${db_url%\"}"
[ -n "$db_url" ] || fail "$SOURCE_FILE içinde $DB_SOURCE_KEY boş ya da yok"
db_user="$(printf '%s' "$db_url" | sed -E 's#^postgres(ql)?://([^:/@]+).*#\2#')"
[ "$db_user" != "$db_url" ] || fail "$DB_SOURCE_KEY biçimi tanınmadı (postgresql://...)"
if [ "$db_user" = "$APP_ROLE" ]; then
  fail "$DB_SOURCE_KEY uygulama rolü ($APP_ROLE) kullanıyor: yedek boş çıkar. Yedek için süper kullanıcı rolü gerekir (BACKUP-R2-KURULUM §2 P3)."
fi
say "  kullanıcı rolü: $db_user (bağlantı dizesi alındı, ekrana yazılmadı)"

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
  if [ -n "$BACKUP_HEARTBEAT_URL" ]; then
    printf 'BACKUP_HEARTBEAT_URL=%s\n' "$(quote "$BACKUP_HEARTBEAT_URL")"
  fi
} > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$ENV_FILE"
trap - EXIT

say "== Kontrol (değer gösterilmez) =="
for v in BACKUP_DATABASE_URL BACKUP_AGE_RECIPIENT R2_ACCOUNT_ID R2_BACKUP_BUCKET R2_JURISDICTION AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
  val="$(set -a; . "$ENV_FILE"; set +a; eval "printf '%s' \"\${$v:-}\"")"
  if [ -n "$val" ]; then say "$v: dolu"; else say "$v: BOS"; fi
done
if grep -q '^R2_ENDPOINT_URL=' "$ENV_FILE"; then say "UYARI: R2_ENDPOINT_URL bulundu (yalnız test içindir)"; fi
say "Tamam: $ENV_FILE yazıldı (izin: $(stat -c %a "$ENV_FILE" 2>/dev/null || echo ?))."
say "Sonraki: 'sudo bash -c ...' kontrolünde 7 satır dolu olmalı; sonra yalnız 'değerler girildi' yazın."
