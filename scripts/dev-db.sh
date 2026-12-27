#!/usr/bin/env bash
# A local PostgreSQL for development and tests, with its own lifecycle: it is started detached (its own session), so closing a shell or
# restarting a worker does not take it down, and every start waits, within a limit, until it answers. Data lives in CINEMIND_PG_DIR
# and is kept between starts; nothing here touches any other database.
#   scripts/dev-db.sh start | stop | status | health | log
# Settings (all optional): CINEMIND_PG_DIR, CINEMIND_PG_PORT, CINEMIND_PG_SOCKET, PG_BIN.
set -u
DIR="${CINEMIND_PG_DIR:-/var/tmp/cinemind-pg}"; PORT="${CINEMIND_PG_PORT:-54329}"; SOCK="${CINEMIND_PG_SOCKET:-/tmp}"
BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
DATA="$DIR/data"; LOG="$DIR/log"
say() { echo "dev-db: $*" >&2; }
[ -x "$BIN/pg_ctl" ] || { say "PostgreSQL programs not found (looked in '${BIN:-nowhere}'). Install PostgreSQL 16 or set PG_BIN."; exit 3; }
as_pg() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else bash -c "$*"; fi; }
up() { "$BIN/pg_isready" -h "$SOCK" -p "$PORT" >/dev/null 2>&1; }
init() {
  [ -f "$DATA/PG_VERSION" ] && return 0
  say "first start: creating a new database cluster in $DATA"
  mkdir -p "$DIR"; [ "$(id -u)" = 0 ] && chown postgres:postgres "$DIR"
  as_pg "'$BIN/initdb' -D '$DATA' -A trust -U postgres >/dev/null" || { say "initdb failed"; exit 4; }
}
start() {
  if up; then say "already running"; return 0; fi
  init
  # A leftover pid file from a killed server is stale only if that process is gone.
  if [ -f "$DATA/postmaster.pid" ]; then
    pid="$(head -1 "$DATA/postmaster.pid" 2>/dev/null)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then say "process $pid holds the data folder but does not answer yet; waiting"; else rm -f "$DATA/postmaster.pid"; fi
  fi
  # setsid: its own session, so it outlives the shell and worker that started it. Crash recovery on start is PostgreSQL's own.
  as_pg "setsid '$BIN/pg_ctl' -D '$DATA' -o '-p $PORT -k $SOCK' -l '$LOG' -w -t 60 start" >/dev/null 2>&1
  for _ in $(seq 1 30); do up && break; sleep 1; done
  if ! up; then say "did not start within the limit. Last lines of its log:"; tail -n 15 "$LOG" >&2 2>/dev/null; exit 5; fi
  # The two roles and the test database the suites expect; every step is safe to repeat.
  P() { "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d postgres -qAt -c "$1" >/dev/null; }
  "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d postgres -qAt -c "SELECT 1 FROM pg_roles WHERE rolname='cinemind_app'" | grep -q 1 || P "CREATE ROLE cinemind_app LOGIN NOSUPERUSER NOBYPASSRLS"
  "$BIN/psql" -h "$SOCK" -p "$PORT" -U postgres -d postgres -qAt -c "SELECT 1 FROM pg_database WHERE datname='cinemind_test'" | grep -q 1 || P "CREATE DATABASE cinemind_test"
  say "running on port $PORT"
}
case "${1:-}" in
  start) start ;;
  stop) as_pg "'$BIN/pg_ctl' -D '$DATA' -m fast -w stop" ;;
  status|health) if up; then say "answering on port $PORT"; else say "not answering on port $PORT"; exit 1; fi ;;
  log) tail -n 40 "$LOG" ;;
  *) echo "usage: scripts/dev-db.sh start|stop|status|health|log" >&2; exit 2 ;;
esac
