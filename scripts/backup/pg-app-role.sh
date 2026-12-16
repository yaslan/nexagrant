# Shared by pg-restore.sh and pg-restore-drill.sh. Sourced, never run.
#
# The dumps GRANT to two cluster roles: the application role fabrika_app and the
# system-scope role fabrika_system (ADR-0013, prisma/rls-system-role.sql). pg_restore
# runs with --exit-on-error, so a cluster missing either role stops on the first GRANT
# to it with a bare "role does not exist" and leaves a half-restored database.
# (Measured: a cluster with only fabrika_app failed on "role fabrika_system".)
# Roles are cluster-wide, so any database of the target cluster answers this question.
#
# pg_app_role_exists CONN PASS
#   returns 0 when BOTH roles exist, 1 when one is missing, 2 when the query fails.
#   CONN is a connection string without password; PASS goes to PGPASSWORD only.

pg_app_role_exists() {
  local out
  out="$(PGPASSWORD="$2" psql "$1" -X -At -v ON_ERROR_STOP=1 -c \
    "select count(*) from pg_roles where rolname in ('fabrika_app', 'fabrika_system')")" || return 2
  [ "$out" = 2 ]
}
