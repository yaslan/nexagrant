#!/usr/bin/env bash
# Logical Postgres backup (docs/RELEASE_CHECKLIST.md §4.1).
#
#   BACKUP_DATABASE_URL=postgresql://... pnpm backup:db
#
# Writes one custom-format dump per run, then reads its table of contents back
# with `pg_restore --list`, so a dump that cannot be read is a failed backup,
# not a silent one. Exit code is non-zero on any failure; the caller (cron, CI)
# is responsible for turning that into an alert (checklist §5.3).
#
# Required: BACKUP_DATABASE_URL. Use a role that BYPASSRLS (or is superuser).
# A NOBYPASSRLS role such as fabrika_app makes pg_dump fail loudly (permission
# denied on the private schema, measured: exit 1, no file written). The script
# does not check the role's BYPASSRLS flag itself. This script refuses to run
# without the variable; it never falls back to DATABASE_URL.
#
# Optional:
#   BACKUP_DIR            output directory          (default: ./backups)
#   BACKUP_KEEP_DAYS      delete dumps older than N days in BACKUP_DIR (default: 7)
#                         Only this single rule is implemented; the 4-week and
#                         12-month tiers of §4.1 are NOT implemented here.
#   BACKUP_AGE_RECIPIENT  age public key; when set and `age` is installed, the
#                         dump is encrypted to <file>.age and the plain file is
#                         removed. The private key stays out of this repo.
#
# The connection string and password are never printed, and the password never
# reaches a command line (ps shows argv to every local user): it travels in the
# PGPASSWORD environment variable of each pg_dump call. No password file is
# written. Logs carry the file name and sizes only. URL parsing: pg-url.sh.

set -euo pipefail

log() { printf '%s [pg-backup] %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

command -v pg_dump >/dev/null 2>&1 || fail "pg_dump not found on PATH"
command -v pg_restore >/dev/null 2>&1 || fail "pg_restore not found on PATH"

: "${BACKUP_DATABASE_URL:?BACKUP_DATABASE_URL is not set (use a BYPASSRLS role; see header)}"

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-7}"
mkdir -p "$BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump="$BACKUP_DIR/fonbridge-$stamp.dump"
tmp="$dump.partial"

# A half-written file must never be mistaken for a backup. The EXIT trap removes
# .partial on normal exit and on TERM and HUP (measured with a .partial present:
# both left none behind). INT was not measured. If the script is killed and
# pg_dump keeps running, pg_dump can write the .partial after the trap has run;
# retention below removes such leftovers.
# With BACKUP_AGE_RECIPIENT set, the plain dump is also removed on any exit that has
# no finished .age file (encryption failed or the process was killed mid-way).
cleanup() {
  rm -f "$tmp" "$dump.age.partial"
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ] && [ ! -s "$dump.age" ]; then rm -f "$dump"; fi
}
trap cleanup EXIT

# Split BACKUP_DATABASE_URL (pg-url.sh). The password goes to PGPASSWORD per
# call; the URL pg_dump receives has none. Errors name the variable, not its value.
# shellcheck source=pg-url.sh
source "$(dirname "$0")/pg-url.sh"
pg_url_split BACKUP_DATABASE_URL || fail "BACKUP_DATABASE_URL could not be parsed (see above)"

log "dumping to $(basename "$dump")"
# --no-owner: ownership is not restored, so the dump loads under any owner role.
# GRANTs are KEPT on purpose: fabrika_app's grants and the RLS policies are part
# of what the restored database must enforce. Restore needs the roles the dump
# grants to (fabrika_app) to exist on the target cluster (see pg-restore-drill.sh).
# graphile_worker and pgvector objects are included (checklist §4.1).
# Failure is logged here, not left to set -e: a full disk (ulimit -f in tests) or a lost
# connection must print a FAIL line the cron log can alert on. The partial file goes via trap.
PGPASSWORD="$PG_PASS" pg_dump --dbname="$PG_CONN" \
  --format=custom --no-owner \
  --file="$tmp" || fail "pg_dump failed (disk full, connection or role?); partial file removed"

[ -s "$tmp" ] || fail "dump is empty"

# Readability check: the TOC must parse. This does not prove the data restores;
# scripts/backup/pg-restore-drill.sh does that.
# The TOC is read into a variable first: a failing pg_restore must fail the backup,
# not hide behind `| grep ... || true` (pipefail would be masked there).
toc="$(pg_restore --list "$tmp")" || fail "pg_restore --list failed: the dump is unreadable"
toc_entries="$(printf '%s\n' "$toc" | grep -c -v '^;' || true)"
[ "$toc_entries" -gt 0 ] || fail "pg_restore --list shows no entries"

mv "$tmp" "$dump"

final="$dump"
if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
  # Encryption failure must never leave the PLAIN dump on disk (retention keeps it 7 days).
  # Remove the plain dump and any partial .age before every failure exit below.
  if ! command -v age >/dev/null 2>&1; then
    rm -f "$dump"
    fail "BACKUP_AGE_RECIPIENT is set but 'age' is not installed; plain dump removed"
  fi
  if ! age -r "$BACKUP_AGE_RECIPIENT" -o "$dump.age.partial" "$dump"; then
    rm -f "$dump" "$dump.age.partial"
    fail "age encryption failed (disk full or bad recipient?); plain dump and partial removed"
  fi
  mv "$dump.age.partial" "$dump.age"
  rm -f "$dump"
  final="$dump.age"
  log "encrypted with age"
fi

# Checksum next to the file so a copy made off-server can be verified.
( cd "$BACKUP_DIR" && shasum -a 256 "$(basename "$final")" > "$(basename "$final").sha256" )

log "ok: $(basename "$final") $(du -h "$final" | cut -f1) toc_entries=$toc_entries"

# Retention: delete only files this script names, so unrelated files stay.
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'fonbridge-*.dump' -o -name 'fonbridge-*.dump.age' -o -name 'fonbridge-*.dump.partial' -o -name 'fonbridge-*.sha256' \) \
  -mtime +"$BACKUP_KEEP_DAYS" -print -delete | sed 's/^/[pg-backup] pruned /' || true
