#!/bin/sh
# School Test on this server. Every command touches only School Test's own container and data.
cd "$(dirname "$0")" || exit 1
say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "Docker is not installed on this server. The guide says how to go on."
docker info >/dev/null 2>&1 || die "Docker can't be used. Try again with sudo in front. If that fails too, Docker is not running."
docker compose version >/dev/null 2>&1 || die "Docker Compose is missing. It is the package docker-compose-plugin (or docker-compose-v2)."

get() { [ -f .env ] && sed -n "s/^$1=[\"']\{0,1\}\([^\"'#]*\).*/\1/p" .env | tail -n 1 | tr -d ' \r'; }
domain=$(get SCHOOL_TEST_DOMAIN); port=$(get SCHOOL_TEST_PORT); port=${port:-4747}; network=$(get SCHOOL_TEST_NETWORK)
dc() { if [ -n "$network" ]; then docker compose -f compose.yaml -f compose.proxy.yaml "$@"; else docker compose -f compose.yaml "$@"; fi; }
running() { [ "$(docker inspect -f '{{.State.Running}}' school-test 2>/dev/null)" = true ]; }
needs_settings() {
  [ -f .env ] || die "First copy env.example to .env and put your web address in it."
  case "$domain" in ''|*example.com|http*|*/*|*[!a-zA-Z0-9.-]*) die "Put your web address in .env as SCHOOL_TEST_DOMAIN, without https://";; esac
  case "$port" in ''|*[!0-9]*) die "SCHOOL_TEST_PORT in .env must be a number.";; esac
}
wait_ready() {
  i=0
  while [ $i -lt 40 ]; do
    [ "$(docker inspect -f '{{.State.Health.Status}}' school-test 2>/dev/null)" = healthy ] && return 0
    docker exec school-test node -e "fetch('http://127.0.0.1:4747/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1 && return 0
    i=$((i + 1)); sleep 1
  done
  return 1
}
up() {
  dc up -d --no-build || die "The container did not start. Nothing else on this server was changed."
  wait_ready || die "School Test started but does not answer. See: ./school-test.sh logs"
}
backup_to() {
  running || die "School Test is not running. Start it first."
  umask 077; mkdir -p backups
  docker exec school-test node server/backup.js > "$1.part" && [ -s "$1.part" ] && mv "$1.part" "$1" || { rm -f "$1.part"; die "The backup failed."; }
}

case "$1" in
  start)
    needs_settings
    if ! running && command -v ss >/dev/null 2>&1 && [ -n "$(ss -Hltn "sport = :$port" 2>/dev/null)" ]; then
      die "Port $port is already used by something else on this server. Put another number in .env as SCHOOL_TEST_PORT."
    fi
    dc build || die "The container could not be built. Nothing was changed."
    up; say "School Test is running, for this server only, on 127.0.0.1:$port."
    say "Next: add $domain to your web server. The guide has the steps.";;
  stop) dc stop && say "School Test is stopped. Its data stays.";;
  status)
    docker ps -a --filter name='^school-test$' --format 'School Test: {{.Status}}'
    if [ -n "$domain" ] && command -v curl >/dev/null 2>&1; then
      if curl -fsS --max-time 10 "https://$domain/api/hello" 2>/dev/null | grep -q school-test; then say "https://$domain works."; else say "https://$domain does not answer yet."; fi
    fi;;
  logs) dc logs --tail 100;;
  setup-code)
    running || die "School Test is not running. Start it first."
    docker exec school-test cat /data/setup-code.txt 2>/dev/null || say "There is no setup code, because the teacher password is already set.";;
  reset-password)
    printf 'Clear the teacher password? Tests, students and results stay. Type yes: '; read -r a; [ "$a" = yes ] || die "Nothing was changed."
    dc stop && dc run --rm --no-deps -T school-test node server/reset-pin.js || { up; die "The password was not cleared."; }
    up
    say "Open https://$domain, choose Teacher and use this new setup code:"; docker exec school-test cat /data/setup-code.txt;;
  backup)
    f="backups/school-test-$(date +%Y-%m-%d-%H%M%S).json"; backup_to "$f"
    ls -1t backups/school-test-*.json | tail -n +61 | while read -r old; do rm -f "$old"; done # keeps the newest 60
    say "Saved $f. Copy it to another computer too, and keep it private.";;
  restore)
    [ -n "$2" ] && [ -r "$2" ] || die "Name the backup file: ./school-test.sh restore backups/NAME.json"
    printf 'Replace all tests, students and results with the ones in %s? Type yes: ' "$2"; read -r a </dev/tty; [ "$a" = yes ] || die "Nothing was changed."
    dc stop && dc run --rm --no-deps -T school-test node server/restore.js < "$2"; done=$?; up; [ $done = 0 ] || exit 1; say "School Test is running again.";;
  update)
    needs_settings
    if running; then f="backups/before-update-$(date +%Y-%m-%d-%H%M%S).json"; backup_to "$f"; say "Saved $f."; else say "School Test is stopped, so no backup is made first."; fi
    dc build --pull || die "The new version could not be built. The old one keeps running."
    up; say "School Test is updated.";;
  site)
    needs_settings
    case "$2" in nginx|apache|caddy) sed "s/DOMAIN/$domain/g; s/PORT/$port/g" "web-server/$2.conf";; *) die "Say which: ./school-test.sh site nginx, apache or caddy. It only prints the text.";; esac;;
  remove)
    printf 'Remove the School Test container? Its data stays. Type yes: '; read -r a; [ "$a" = yes ] || die "Nothing was changed."
    dc down --rmi local && say "Removed. The data is still in the Docker volume school-test-data. To delete that for good as well: docker volume rm school-test-data";;
  *) say "Use: ./school-test.sh start | stop | status | logs | setup-code | reset-password | backup | restore FILE | update | site nginx|apache|caddy | remove";;
esac
