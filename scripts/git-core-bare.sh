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
# --path-format needs Git >= 2.31; on older git only the path in the message
# breaks (it prints "/config"), the check itself still works.

# Exit status 1 and a fix-it message on stderr when core.bare=true. $1 names
# the caller in the message.
core_bare_guard() {
  # Read the SHARED config file itself. `git config --get` returns the
  # effective value, which GIT_CONFIG_PARAMETERS / GIT_CONFIG_COUNT (or
  # `git -c core.bare=false`) can override, so a shared core.bare=true was
  # reported as false and the guard let the commit through (NG-546).
  _cfg="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/config"
  [ "$(git config --file "$_cfg" --get core.bare 2>/dev/null)" = "true" ] || return 0
  {
    echo
    echo "✗ $1: paylaşılan git yapılandırmasında core.bare=true ($_cfg)."
    echo "  Ana checkout bu durumda çalışmaz (\"must be run in a work tree\"); bu kanca devam etmiyor."
    echo "  Kontrol:   git config --file \"$_cfg\" --get core.bare"
    echo "  Düzeltme:  git config --file \"$_cfg\" core.bare false"
    echo "  Sonra kim yazdığını bul: GIT_DIR set iken başka dizinde git init/config koşan"
    echo "  bir kanca, betik ya da test (docs/RELEASE_CHECKLIST.md §9.1)."
  } >&2
  return 1
}
