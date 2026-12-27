#!/bin/sh
# School Test: looks at this server and changes nothing.
# It prints no passwords, keys, addresses or site names. Run: sudo sh check-vps.sh
export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin:/usr/local/sbin:/usr/local/bin"
have() { command -v "$1" >/dev/null 2>&1; }
line() { printf '%-22s %s\n' "$1" "$2"; }

echo "=== School Test server check ==="
[ "$(id -u)" = 0 ] || echo "(Run it with sudo to also see which program holds each port.)"

os=$( [ -r /etc/os-release ] && . /etc/os-release && echo "$PRETTY_NAME"); line "System:" "${os:-unknown} ($(uname -m))"
line "Processors:" "$(getconf _NPROCESSORS_ONLN 2>/dev/null)"
line "Memory:" "$(awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} END{printf "%d MB in all, %d MB free to use", t/1024, a/1024}' /proc/meminfo)"
dir=/var/lib/docker; [ -d "$dir" ] || dir=/var; [ -d "$dir" ] || dir=/
line "Disk:" "$(df -Pk "$dir" | awk 'NR==2{printf "%.1f GB free of %.1f GB (%s used)", $4/1048576, $2/1048576, $5}')"
have getenforce && line "SELinux:" "$(getenforce)"

echo; echo "--- Containers"
if have docker; then
  line "Docker:" "$(docker --version 2>/dev/null)"
  if docker info >/dev/null 2>&1; then line "Docker is running:" "yes"; else line "Docker is running:" "no, or this user may not use it"; fi
  v=$(docker compose version --short 2>/dev/null) && line "Docker Compose:" "$v" || { have docker-compose && line "Docker Compose:" "old separate program"; } || line "Docker Compose:" "not found"
else line "Docker:" "not installed"; fi
have podman && line "Podman:" "$(podman --version)"

echo; echo "--- Who answers on the web ports"
for port in 80 443; do
  if have ss; then
    found=$(ss -Hltnp "sport = :$port" 2>/dev/null)
  else found=$(netstat -ltnp 2>/dev/null | awk -v p=":$port\$" '$4 ~ p'); fi
  if [ -z "$found" ]; then line "Port $port:" "nothing"; else
    who=$(printf '%s\n' "$found" | grep -oE '\(\("[^"]+"|[0-9]+/[^ ]+' | sed 's/(("//;s/"//;s/^[0-9]*\///' | sort -u | tr '\n' ' ')
    line "Port $port:" "in use by ${who:-a program (run with sudo to see which)}"
  fi
done
if have docker && docker info >/dev/null 2>&1; then
  for port in 80 443; do
    docker ps --filter "publish=$port" --format '{{.Image}}' 2>/dev/null | while read -r image; do
      # Image names can hold a site's name, so only well-known ones are printed.
      known=another; for n in nginx-proxy-manager jwilder/nginx-proxy nginxproxy caddy traefik haproxy httpd openresty nginx; do case "$image" in *"$n"*) known=$n; break;; esac; done
      echo "$known"
    done | sort -u | while read -r known; do line "Port $port container:" "$known"; done
  done
  line "Running containers:" "$(docker ps -q | wc -l | tr -d ' ')"
fi

echo; echo "--- Web servers and panels found"
any=
for p in nginx apache2 httpd caddy lshttpd traefik haproxy; do
  if have "$p" || pgrep -x "$p" >/dev/null 2>&1; then
    if pgrep -x "$p" >/dev/null 2>&1; then state="running"; else state="installed, not running"; fi
    line "$p:" "$state"; any=1
  fi
done
for x in "Plesk:/usr/local/psa" "cPanel:/usr/local/cpanel" "CyberPanel:/usr/local/CyberCP" "aaPanel:/www/server/panel" "HestiaCP:/usr/local/hestia" "VestaCP:/usr/local/vesta" "DirectAdmin:/usr/local/directadmin" "CloudPanel:/home/clp" "Webmin:/etc/webmin" "Coolify:/data/coolify" "CapRover:/captain" "ISPConfig:/usr/local/ispconfig" "Dokploy:/etc/dokploy" "EasyPanel:/etc/easypanel"; do
  [ -d "${x#*:}" ] && { line "${x%%:*}:" "found"; any=1; }
done
[ -n "$any" ] || echo "none"
for d in /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/apache2/sites-enabled /etc/httpd/conf.d /etc/caddy; do [ -d "$d" ] && line "Folder:" "$d"; done
have certbot && line "certbot:" "installed" || line "certbot:" "not found"

echo; echo "--- Room for School Test"
used() { if have ss; then [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]; else netstat -ltn 2>/dev/null | grep -q ":$1 "; fi; }
if have ss || have netstat; then
  free=; for port in 4747 4748 4749 4750 14747 24747; do used "$port" || { free=$port; break; }; done
  line "Free port to use:" "${free:-none of the usual ones}"
else line "Free port to use:" "could not check"; fi
if have docker && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx school-test; then line "School Test:" "already on this server"; fi
echo; echo "Nothing was changed. Copy everything from the === line and send it back."
