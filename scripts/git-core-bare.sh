# Shared by githooks/pre-commit and githooks/pre-push (FO-114).
# POSIX sh, sourced, not run.
#
# core.bare lives in the SHARED .git/config. When it flips to true the main
# checkout stops working ("fatal: this operation must be run in a work tree")
# while linked worktrees keep committing, so nobody notices until an agent's
# commit or report step dies there. One way to write it, reproduced in a
# throwaway repo: a `git init` that inherits a linked worktree's GIT_DIR
# (FO-111). Whether that wrote it in the main checkout is a hypothesis
# (docs/RELEASE_CHECKLIST.md §9.1). The guard only reports: flipping the
# setting back silently would hide whatever wrote it.
#
# Where the value is read (NG-546, NG-546-fix1):
#   - The path comes from `git rev-parse --git-common-dir`, which exists in
#     every git we run (no --path-format, so no Git >= 2.31 requirement).
#     The result is made absolute so it does not depend on the hook's cwd.
#   - The value comes from that shared file with `--includes`, so a
#     core.bare set through an [include] is seen too.
#   - FAIL-CLOSED: if the common dir or its config file cannot be read, the
#     guard refuses. It does not pass, because it could not check.
#   - An absent key passes: git's default is core.bare=false.
#   - DELIBERATELY NOT READ: the global and system config layers. Git lets the
#     repository value win over them, and the check is about the shared
#     repository file only. A core.bare=true that exists only in a global or
#     system file is therefore not reported here.

# Exit status 1 and a fix-it message on stderr when core.bare=true, or when the
# shared config cannot be read. $1 names the caller in the message.
core_bare_guard() {
  _gcd="$(git rev-parse --git-common-dir 2>/dev/null)" || _gcd=""
  [ -n "$_gcd" ] && _gcd="$(cd "$_gcd" 2>/dev/null && pwd)" || _gcd=""
  if [ -z "$_gcd" ] || [ ! -f "$_gcd/config" ]; then
    {
      echo
      echo "✗ $1: git ortak dizini ya da onun config dosyası okunamadı (${_gcd:-boş yol})."
      echo "  core.bare kontrol edilemedi; bu kanca devam etmiyor (fail-closed)."
      echo "  Git sürümünü ve bu dizinde \"git rev-parse --git-common-dir\" çıktısını kontrol et."
    } >&2
    return 1
  fi
  _cfg="$_gcd/config"
  # --includes: a core.bare=true that arrives through an [include] also counts.
  # The config is read from the file, not the effective value, so an inherited
  # GIT_CONFIG_* or `git -c core.bare=false` cannot hide it (NG-546).
  [ "$(git config --file "$_cfg" --includes --get core.bare 2>/dev/null)" = "true" ] || return 0
  {
    echo
    echo "✗ $1: paylaşılan git yapılandırmasında core.bare=true ($_cfg)."
    echo "  Ana checkout bu durumda çalışmaz (\"must be run in a work tree\"); bu kanca devam etmiyor."
    echo "  Kontrol:   git config --file \"$_cfg\" --includes --get core.bare"
    echo "  Düzeltme:  git config --file \"$_cfg\" core.bare false"
    echo "  Sonra kim yazdığını bul: GIT_DIR set iken başka dizinde git init/config koşan"
    echo "  bir kanca, betik ya da test (docs/RELEASE_CHECKLIST.md §9.1)."
  } >&2
  return 1
}
