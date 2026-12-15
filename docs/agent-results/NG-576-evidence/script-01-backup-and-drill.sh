#!/usr/bin/env bash
# NG-576: yedek + geri yukleme provasi, izole DB (127.0.0.1:5576). Canli DB'ye dokunmaz.
set -u
REPO=/home/aslan/alan/.agentspace/worktrees/nexagrant/ng-576
OUT=/home/aslan/ng576-proof
SRC=postgresql://fabrika:fabrika@127.0.0.1:5576/fabrika_test_ng576
ADM=postgresql://fabrika:fabrika@127.0.0.1:5576/postgres
rm -rf "$OUT"
mkdir -p "$OUT/backups"
cd "$REPO" || exit 1

echo "== 1. yedek (scripts/backup/pg-backup.sh)"
s=$(date +%s%N)
BACKUP_DATABASE_URL="$SRC" BACKUP_DIR="$OUT/backups" bash scripts/backup/pg-backup.sh
rc=$?
e=$(date +%s%N)
echo "BACKUP_EXIT=$rc ms=$(( (e - s) / 1000000 ))"
ls -la "$OUT/backups"

DUMP=$(ls -1t "$OUT"/backups/fonbridge-*.dump | head -n 1)
echo "DUMP=$DUMP"

echo "== 2. prova (scripts/backup/pg-restore-drill.sh)"
s=$(date +%s%N)
RESTORE_ADMIN_URL="$ADM" BACKUP_DATABASE_URL="$SRC" BACKUP_DIR="$OUT/backups" \
  RESTORE_DRILL_LOG="$OUT/restore-drill.log" bash scripts/backup/pg-restore-drill.sh "$DUMP"
rc=$?
e=$(date +%s%N)
echo "DRILL_EXIT=$rc ms=$(( (e - s) / 1000000 ))"
echo "== drill log"
cat "$OUT/restore-drill.log"
