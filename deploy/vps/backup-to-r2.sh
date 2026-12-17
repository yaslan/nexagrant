#!/usr/bin/env bash
# Günlük Postgres yedeği → R2 (RELEASE_CHECKLIST §4.1). Cron: sunucu saatiyle 01:30 (17.12.2026 ölçümü:
# sunucu saati İstanbul, yani 22:30 UTC; BACKUP-R2-KURULUM §0). Bu betik saat dilimine bağlı değildir.
#
#   deploy/vps/backup-to-r2.sh            yedek al → R2'ye yükle → doğrula → kalp atışı
#   deploy/vps/backup-to-r2.sh --check   KURU KİP (P6 öncesi): hiçbir şey yüklemez, yerel döküm almaz,
#                                        kalp atışı göndermez. Araçlar, DB rolü (süper kullanıcı ya da
#                                        BYPASSRLS), kova erişimi (head-bucket), age ile deneme şifrelemesi
#                                        (yalnız açık anahtar), boş alan. Her madde KONTROL ok|FAIL basar.
#
# Sıra: scripts/backup/pg-backup.sh (pg_dump custom + pg_restore --list + SHA-256)
# → en yeni dökümü ve .sha256 dosyasını R2 yedek kovasına kopyala → uzak boyutu yerel
# boyutla karşılaştır. Herhangi bir adım başarısızsa exit ≠ 0 (cron günlüğüne düşer;
# dış kalp atışı RELEASE_CHECKLIST §5.3).
#
# Sırlar /etc/fonbridge/backup.env içinde (chmod 600, git'te yok). Gerekli adlar:
#   BACKUP_DATABASE_URL   süper kullanıcı (fabrika) — RLS'i atlayabilen rol; fabrika_app ile yedek BOŞ çıkar
#   BACKUP_AGE_RECIPIENT  age açık anahtarı (özel anahtar sunucuda OLMAZ; patron kasasında)
#   R2_ACCOUNT_ID, R2_BACKUP_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
#                         yalnız yedek kovasına YAZMA yetkili ayrı R2 token'ı (uygulama anahtarı DEĞİL)
#   R2_JURISDICTION       "eu" (AB yargı bölgesi kovası; üretimde zorunlu) ya da boş
#   BACKUP_HEARTBEAT_URL  dış kalp atışı adresi (isteğe bağlı; yalnız başarıda GET; sır)
#   BACKUP_DIR            yerel çıktı dizini (varsayılan /var/backups/fonbridge)
#   BACKUP_LOCAL_PRUNE    "on" = yerel temizlik açık; "off" ya da boş = KAPALI, hiçbir yerel yedek silinmez
#                         (patron kararı: AB kovası doğrulanana kadar kapalı; BACKUP-R2-KURULUM G9)
#   BACKUP_KEEP_DAYS      temizlik açıkken yerel saklama günü (varsayılan 7)
#   FONBRIDGE_REPO        depo kökü (varsayılan /opt/fonbridge)
#
# Yerel saklama: temizlik bu betikte, yeni yedek R2'de doğrulandıktan SONRA çalışır ve yalnız R2'de aynı boyutta
# karşılığı bulunan eski .dump.age (ve .sha256) dosyasını siler. pg-backup.sh'in kendi temizliği (yüklemeden
# önce, R2'ye bakmadan siler) bu yolda devre dışıdır; tek başına çağrıldığında eskisi gibi çalışır. R2'de yaşam döngüsü kuralı kovada tanımlanır
# (RELEASE_CHECKLIST §4.1: 4 hafta / 12 ay katmanları bu betikte YOK).
#
# Gereken araçlar: pg_dump/pg_restore/psql 16 (PGDG paketi), age, aws (AWS CLI v2), perl (shasum).
set -euo pipefail

log() { printf '%s [backup-to-r2] %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

ENV_FILE="${BACKUP_ENV_FILE:-/etc/fonbridge/backup.env}"
[ -f "$ENV_FILE" ] || fail "$ENV_FILE yok"
# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a

: "${R2_ACCOUNT_ID:?backup.env: R2_ACCOUNT_ID}"
: "${R2_BACKUP_BUCKET:?backup.env: R2_BACKUP_BUCKET}"
# Şifreleme zorunlu: boşsa pg-backup.sh düz döküm bırakır ve R2'ye şifresiz yedek gider (FO-250 Ö-1).
: "${BACKUP_AGE_RECIPIENT:?backup.env: BACKUP_AGE_RECIPIENT (age açık anahtarı; yedek şifresiz gitmez)}"
command -v aws >/dev/null 2>&1 || fail "aws (AWS CLI v2) yok"

REPO="${FONBRIDGE_REPO:-/opt/fonbridge}"
export BACKUP_DIR="${BACKUP_DIR:-/var/backups/fonbridge}"
export BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-7}"
# Uç nokta. Üretim kovası AB yargı bölgesinde (karar 16.12.2026): R2_JURISDICTION=eu
# → https://<hesap>.eu.r2.cloudflarestorage.com. Bölgesiz varsayılan AB kovasına ulaşmaz; bu yüzden
# backup.env'de R2_JURISDICTION=eu zorunludur (değer boşsa yalnız bölgesiz kovalar için).
# R2_ENDPOINT_URL: YALNIZ test provası (yerel S3 uyumlu depo) için. Üretim backup.env'inde bulunmaz;
# backup-env-setup.sh bu değişkeni yazmaz, kontrol komutu da varlığını raporlar.
R2_JURISDICTION="${R2_JURISDICTION:-}"
case "$R2_JURISDICTION" in
  "") R2_HOST_SUFFIX="" ;;
  eu) R2_HOST_SUFFIX=".eu" ;;
  *) fail "R2_JURISDICTION geçersiz (\"$R2_JURISDICTION\"); yalnız boş ya da eu" ;;
esac
ENDPOINT="${R2_ENDPOINT_URL:-https://${R2_ACCOUNT_ID}${R2_HOST_SUFFIX}.r2.cloudflarestorage.com}"

# KURU KİP (--check): yükleme, yerel döküm, kalp atışı yok. Yalnız okuma ve açık anahtarla deneme şifrelemesi.
if [ "${1:-}" = "--check" ]; then
  export AWS_DEFAULT_REGION=auto
  rc=0
  ok()  { log "KONTROL ok: $*"; }
  bad() { log "KONTROL FAIL: $*"; rc=1; }
  tmpd="$(mktemp -d)"
  trap 'rm -rf "$tmpd"' EXIT

  for t in pg_dump pg_restore psql age aws shasum; do
    if command -v "$t" >/dev/null 2>&1; then ok "araç $t: $(command -v "$t")"; else bad "araç $t yok"; fi
  done

  # Veritabanı rolü: yedek RLS'i atlamalı (süper kullanıcı ya da BYPASSRLS); yoksa döküm boş çıkar.
  if [ -n "${BACKUP_DATABASE_URL:-}" ] && source "$REPO/scripts/backup/pg-url.sh" && pg_url_split BACKUP_DATABASE_URL 2>/dev/null; then
    if role_row="$(PGPASSWORD="$PG_PASS" psql "$PG_CONN" -X -A -t -c "select rolsuper::text || ' ' || rolbypassrls::text from pg_roles where rolname = current_user" 2>/dev/null)"; then
      read -r sup byp <<< "$role_row" || true
      if [ "${sup:-}" = "true" ] || [ "${byp:-}" = "true" ]; then
        ok "DB rolü yedeğe uygun (süper=$sup, bypassrls=$byp); bağlantı dizesi gösterilmez"
      else
        bad "DB rolü RLS'i atlamıyor (süper=$sup, bypassrls=$byp): yedek boş çıkar"
      fi
      db_bytes="$(PGPASSWORD="$PG_PASS" psql "$PG_CONN" -X -A -t -c "select pg_database_size(current_database())" 2>/dev/null || echo 0)"
    else
      bad "veritabanına bağlanılamadı (BACKUP_DATABASE_URL; parola/rol/adres)"
      db_bytes=0
    fi
  else
    bad "BACKUP_DATABASE_URL ayrıştırılamadı (pg-url.sh)"
    db_bytes=0
  fi

  # Boş alan: en az 3 × veritabanı boyutu (RUNBOOK P5).
  mkdir -p "$BACKUP_DIR"
  free_kb="$(df -Pk "$BACKUP_DIR" | awk 'NR==2{print $4}')"
  need=$(( ${db_bytes:-0} * 3 ))
  if [ $(( free_kb * 1024 )) -ge "$need" ]; then
    ok "boş alan yeterli ($BACKUP_DIR: ${free_kb} KB, gereken ≥ $need bayt)"
  else
    bad "boş alan yetersiz ($BACKUP_DIR: ${free_kb} KB; gereken ≥ $need bayt)"
  fi

  # age: yalnız açık anahtarla şifreleme denemesi (özel anahtar gerekmez).
  if printf 'fonbridge-kontrol\n' | age -r "$BACKUP_AGE_RECIPIENT" -o "$tmpd/probe.age" 2>/dev/null && [ -s "$tmpd/probe.age" ]; then
    ok "age açık anahtarı şifreliyor (deneme dosyası üretildi ve silinecek)"
  else
    bad "age açık anahtarıyla şifreleme başarısız (BACKUP_AGE_RECIPIENT biçimi)"
  fi

  # Kova: yalnız erişim denemesi (nesne yüklenmez; kilit 30 gün silinmez). Hata metni bastırılır (hesap kimliği içerir).
  if aws s3api head-bucket --bucket "$R2_BACKUP_BUCKET" --endpoint-url "$ENDPOINT" >/dev/null 2>&1; then
    ok "kova erişilebilir (head-bucket, uç nokta: AB yargı bölgesi=${R2_JURISDICTION:-bölgesiz})"
  else
    bad "kova erişilemiyor (head-bucket): uç nokta, token izni ya da kova adı; ayrıntı bastırıldı"
  fi

  if [ -n "${BACKUP_HEARTBEAT_URL:-}" ]; then
    ok "kalp atışı adresi tanımlı (kuru kipte gönderilmez)"
  else
    log "UYARI: dış kalp atışı kapalı (BACKUP_HEARTBEAT_URL boş)"
  fi

  log "yerel temizlik: ${BACKUP_LOCAL_PRUNE:-off} (BACKUP_LOCAL_PRUNE)"

  if [ "$rc" -eq 0 ]; then log "KONTROL sonucu: HAZIR (P6 kapısı açık; yine de patron onayı)"; else log "KONTROL sonucu: DUR"; fi
  exit "$rc"
fi

# 1) Yerel yedek (şifreleme ve doğrulama pg-backup.sh içinde).
# BACKUP_KEEP_DAYS=36500: pg-backup.sh'in yükleme öncesi temizliği bir şey silmesin (adım 6 siler). Ayrı bir bayrak
# yerine bu değer, çünkü FONBRIDGE_REPO eski bir pg-backup.sh kopyasını gösterse de işler.
BACKUP_KEEP_DAYS=36500 bash "$REPO/scripts/backup/pg-backup.sh"

# 2) En yeni döküm. Yalnız şifreli (.age) kabul edilir; .sha256 dosyaları hariç.
# xargs -r: dosya yoksa `ls` cwd'de koşmaz (boş girdide GNU xargs yine çalıştırır).
latest="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'fonbridge-*.dump.age' -print0 \
  | xargs -0 -r ls -1t 2>/dev/null | head -n 1 || true)"
[ -n "$latest" ] && [ -s "$latest" ] || fail "yerelde şifreli (.age) yeni döküm bulunamadı ($BACKUP_DIR)"
case "$latest" in
  *.age) ;;
  *) fail "şifresiz döküm reddedildi: $latest" ;;
esac
name="$(basename "$latest")"
local_size="$(wc -c < "$latest" | tr -d ' ')"

# 3) R2'ye kopyala: döküm + checksum. Anahtar ön eki ayrı tutulur (db/).
export AWS_DEFAULT_REGION=auto
aws s3 cp "$latest" "s3://${R2_BACKUP_BUCKET}/db/${name}" --endpoint-url "$ENDPOINT" --only-show-errors \
  || fail "R2'ye döküm yüklenemedi (erişim, yetki veya ağ): $name"
aws s3 cp "$latest.sha256" "s3://${R2_BACKUP_BUCKET}/db/${name}.sha256" --endpoint-url "$ENDPOINT" --only-show-errors \
  || fail "R2'ye .sha256 yüklenemedi: $name"

# 4) Uzak boyut yerelle aynı mı? Değilse yedek kopyası yok sayılır.
# head-object s3:GetObject ister: yalnız PutObject yetkili token burada başarısız olur.
remote_size="$(aws s3api head-object --bucket "$R2_BACKUP_BUCKET" --key "db/${name}" \
  --endpoint-url "$ENDPOINT" --query ContentLength --output text)" \
  || fail "R2 üzerinde yüklenen nesne okunamadı (head-object): $name"
[ "$remote_size" = "$local_size" ] || fail "R2 boyutu ($remote_size) yerelle ($local_size) uyuşmuyor: $name"

log "ok: $name ${local_size} bayt R2'de doğrulandı"

# 5) Dış kalp atışı (D7, BACKUP-R2-KURULUM §3). Yalnız BAŞARIDA tek bir GET gider: içinde dosya adı,
# boyut, veritabanı ya da hata metni yoktur. Adres bir sırdır: log'a, çıktıya ya da repoya yazılmaz;
# curl'ün hata metni de (host adı içerebilir) bastırılır. Servis yanıt vermezse yedek başarısız
# sayılmaz; yalnız bu uyarı düşer, dış izleme (ölü adam anahtarı) bunu eksik ping olarak yakalar.
if [ -n "${BACKUP_HEARTBEAT_URL:-}" ]; then
  if curl -fsS -m 15 -o /dev/null "$BACKUP_HEARTBEAT_URL" 2>/dev/null; then
    log "kalp atışı gönderildi"
  else
    log "UYARI: kalp atışı gönderilemedi (yedek başarılı; dış servis yanıt vermedi)"
  fi
else
  log "UYARI: dış kalp atışı kapalı (BACKUP_HEARTBEAT_URL boş)"
fi

# 6) Yerel temizlik. Buraya yalnız yeni yedek R2'de doğrulandıysa gelinir. Hiçbir sonucu yedeği FAIL yapmaz.
remote_matches() { # <yerel dosya>: R2'de aynı adlı ve aynı boyutta nesne var mı?
  local size
  size="$(aws s3api head-object --bucket "$R2_BACKUP_BUCKET" --key "db/$(basename "$1")" \
    --endpoint-url "$ENDPOINT" --query ContentLength --output text 2>/dev/null </dev/null)" || return 1
  [ "$size" = "$(wc -c < "$1" | tr -d ' ')" ]
}
prune_local() {
  local old plain_n
  if ! [[ "$BACKUP_KEEP_DAYS" =~ ^[0-9]+$ ]]; then
    log "UYARI: BACKUP_KEEP_DAYS sayı değil; yerel temizlik yapılmadı"; return 0
  fi
  # Yarıda kesilmiş koşunun şifresiz kalıntısı R2'de karşılığı olmadığı için silinmez; görünür kalsın.
  plain_n="$(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'fonbridge-*.dump' -o -name 'fonbridge-*.partial' \) \
    -mtime +"$BACKUP_KEEP_DAYS" | wc -l | tr -d ' ')"
  [ "$plain_n" = "0" ] || log "UYARI: $plain_n eski şifresiz/yarım döküm var ($BACKUP_DIR); elle inceleyin"
  case "${BACKUP_LOCAL_PRUNE:-off}" in
    on) ;;
    off) log "yerel temizlik kapalı (BACKUP_LOCAL_PRUNE=off); yerel yedek silinmedi"; return 0 ;;
    *) log "UYARI: BACKUP_LOCAL_PRUNE geçersiz (yalnız on ya da off); yerel temizlik yapılmadı"; return 0 ;;
  esac
  while IFS= read -r -d '' old; do
    if ! remote_matches "$old" || { [ -f "$old.sha256" ] && ! remote_matches "$old.sha256"; }; then
      log "UYARI: R2'de doğrulanamadı, yerelde kaldı: $(basename "$old")"
    elif rm -f "$old" "$old.sha256"; then
      log "yerel temizlik: silindi (R2'de doğrulandı): $(basename "$old")"
    else
      log "UYARI: silinemedi: $(basename "$old")"
    fi
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'fonbridge-*.dump.age' ! -name "$name" \
    -mtime +"$BACKUP_KEEP_DAYS" -print0)
}
prune_local || log "UYARI: yerel temizlik tamamlanamadı (yedek başarılı)"
