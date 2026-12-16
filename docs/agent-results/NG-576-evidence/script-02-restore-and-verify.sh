#!/usr/bin/env bash
# NG-576: geri yukleme (bos hedef) + dolu hedef reddi + db:rls + rls:verify. Yalniz izole DB (127.0.0.1:5576).
set -u
REPO=/home/aslan/alan/.agentspace/worktrees/nexagrant/ng-576
OUT=/home/aslan/ng576-proof
ADM=postgresql://fabrika:fabrika@127.0.0.1:5576/postgres
TGT_DB=fabrika_restored_ng576
TGT=postgresql://fabrika:fabrika@127.0.0.1:5576/$TGT_DB
DUMP=$(ls -1t "$OUT"/backups/fonbridge-*.dump | head -n 1)
cd "$REPO" || exit 1

ms() { echo $(( ($2 - $1) / 1000000 )); }

echo "== A. bos hedef olustur"
psql "$ADM" -X -q -c "drop database if exists $TGT_DB with (force)" -c "create database $TGT_DB owner fabrika" || exit 1

echo "== B. gercek geri yukleme (scripts/backup/pg-restore.sh), bos hedefe"
t_restore0=$(date +%s%N)
RESTORE_DATABASE_URL="$TGT" bash scripts/backup/pg-restore.sh "$DUMP"
rc=$?
t_restore1=$(date +%s%N)
echo "RESTORE_EXIT=$rc ms=$(ms $t_restore0 $t_restore1)"

echo "== C. dolu hedefe ikinci yukleme (reddedilmeli, exit 1 bekleniyor)"
RESTORE_DATABASE_URL="$TGT" bash scripts/backup/pg-restore.sh "$DUMP"
echo "REFUSE_NONEMPTY_EXIT=$?"

echo "== D. db:rls (geri yuklenmis DB'ye)"
t_rls0=$(date +%s%N)
DATABASE_URL="$TGT" pnpm db:rls
rc=$?
t_rls1=$(date +%s%N)
echo "DB_RLS_EXIT=$rc ms=$(ms $t_rls0 $t_rls1)"

echo "== E. rls:verify --require-db (uygulama rolu, geri yuklenmis DB)"
# Uygulama rolunun parolasi .env'den okunur, ciktiya yazilmaz; yalniz hedef DB'ye yonlendirilir.
APP_PW=$(grep '^DATABASE_URL_RLS_TEST=' .env | sed -E 's#^DATABASE_URL_RLS_TEST=postgresql://fabrika_app:([^@]+)@.*#\1#')
export DATABASE_URL="$TGT"
export DATABASE_URL_RLS_TEST="postgresql://fabrika_app:${APP_PW}@127.0.0.1:5576/$TGT_DB"
t_v0=$(date +%s%N)
pnpm rls:verify --require-db
rc=$?
t_v1=$(date +%s%N)
echo "RLS_VERIFY_EXIT=$rc ms=$(ms $t_v0 $t_v1)"
unset DATABASE_URL DATABASE_URL_RLS_TEST APP_PW

echo "== F. toplam kurtarma (B+D+E; A'daki createdb haric): ms"
echo "TOTAL_RECOVERY_MS=$(( $(ms $t_restore0 $t_restore1) + $(ms $t_rls0 $t_rls1) + $(ms $t_v0 $t_v1) ))"

echo "== G. hedef tablo sayisi (geri yuklenmis)"
psql "$TGT" -X -At -c "select count(*) from information_schema.tables where table_type='BASE TABLE' and table_schema in ('public','graphile_worker')"
