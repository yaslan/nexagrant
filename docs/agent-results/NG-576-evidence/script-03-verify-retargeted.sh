#!/usr/bin/env bash
# NG-576: rls:verify, geri yuklenmis DB'ye karsi. DATABASE_URL_SYSTEM de hedefe yonlendirilir
# (script .env'deki DATABASE_URL_SYSTEM'i okuyor; o da izole ana DB'yi gosteriyordu).
set -u
cd /home/aslan/alan/.agentspace/worktrees/nexagrant/ng-576 || exit 1
TGT_DB=fabrika_restored_ng576
APP_PW=$(grep '^DATABASE_URL_RLS_TEST=' .env | sed -E 's#^DATABASE_URL_RLS_TEST=postgresql://fabrika_app:([^@]+)@.*#\1#')
SYS_LINE=$(grep '^DATABASE_URL_SYSTEM=' .env || true)
echo "DATABASE_URL_SYSTEM in .env: $([ -n "$SYS_LINE" ] && echo yes || echo no)"
SYS_PW=$(echo "$SYS_LINE" | sed -E 's#^DATABASE_URL_SYSTEM=postgresql://fabrika_system:([^@]+)@.*#\1#')
export DATABASE_URL="postgresql://fabrika:fabrika@127.0.0.1:5576/$TGT_DB"
export DATABASE_URL_RLS_TEST="postgresql://fabrika_app:${APP_PW}@127.0.0.1:5576/$TGT_DB"
export DATABASE_URL_SYSTEM="postgresql://fabrika_system:${SYS_PW}@127.0.0.1:5576/$TGT_DB"
s=$(date +%s%N)
pnpm rls:verify --require-db
rc=$?
e=$(date +%s%N)
echo "RLS_VERIFY_EXIT=$rc ms=$(( (e - s) / 1000000 ))"
