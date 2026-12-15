#!/bin/sh
# NG-573: githooks/* ve scripts/*.sh git indeksinde 100755 olarak kayıtlı, ama
# worktree diskinde çalıştırma biti yoksa (core.fileMode=false + Windows/UNC ya da
# bit kaybeden kopya) git hook'u SESSİZCE atlar: pre-push "hook not set as
# executable" ipucunu basıp exit 0 döner ve push kapısız geçer. Bu betik o durumu
# açık hataya çevirir; --fix ile eksik biti tekrar verir.
#
# Usage:
#   sh scripts/hooks-exec.sh          # kontrol: eksik varsa exit 1
#   sh scripts/hooks-exec.sh --fix    # eksik biti chmod +x ile verir, sonra yine kontrol eder
#
# Sınır: git, çalıştırılamayan bir pre-push'u durduramaz (exit 0). Koruma bu yüzden
# kurulum adımlarında: pnpm hooks:install (--fix), db:setup ve push'tan önce
# pnpm hooks:check. Ayrıntı: CLAUDE.md "Worktree'de gate".
#
# Boşluk içeren yol desteklenmez (git ls-files çıktısı boşlukla ayrılır).

fix=0
case "${1:-}" in
  --fix) fix=1 ;;
  "") ;;
  *) echo "hooks-exec: bilinmeyen argüman: $1 (kullanım: sh scripts/hooks-exec.sh [--fix])" >&2; exit 2 ;;
esac

listing=$(git ls-files -s -- githooks 'scripts/*.sh' 2>/dev/null) || {
  echo "✗ hooks-exec: git indeksi okunamadı (bu bir git worktree/çalışma kopyası mı?)." >&2
  exit 1
}
targets=$(printf '%s\n' "$listing" | awk '$1 == "100755" { print $4 }')

missing=""
count=0
for f in $targets; do
  count=$((count + 1))
  if [ ! -x "$f" ] && [ "$fix" -eq 1 ]; then
    chmod +x "$f" 2>/dev/null || true
  fi
  if [ ! -x "$f" ]; then
    missing="$missing $f"
  fi
done

if [ -n "$missing" ]; then
  echo "✗ hooks-exec: çalıştırma izni eksik (git indeksinde 100755, diskte değil):$missing" >&2
  if [ "$fix" -eq 0 ]; then
    echo "  Düzeltme: sh scripts/hooks-exec.sh --fix   (ya da pnpm hooks:install)" >&2
  else
    echo "  --fix denendi ama bit verilemedi (dosya sahibi ya da bağlama sorunu olabilir)." >&2
  fi
  echo "  Bu olmadan git pre-push kancasını sessizce atlar ve push kapısız geçer (NG-567/NG-573)." >&2
  exit 1
fi

echo "✓ hooks-exec: $count dosya çalıştırılabilir (githooks/*, scripts/*.sh)"
exit 0
