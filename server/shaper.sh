#!/bin/sh
# Runs in the theater's network namespace, not the host namespace.
# Only this helper needs NET_ADMIN. The application stays unprivileged.
set -eu
last=''
trap 'rm -f /data/bandwidth-applied' EXIT
while :; do
 rate=$(cat /data/bandwidth-request 2>/dev/null || echo 2000)
 case "$rate" in ''|*[!0-9]*) rate=2000;; esac
 if [ "$rate" -lt 64 ] || [ "$rate" -gt 1000000 ]; then rate=2000; fi
 devs=$(ip -o link show | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -v '^lo$' || true)
 ok=1
 [ "$(printf '%s\n' "$devs" | grep -c .)" = 1 ] || ok=0
 if [ "$ok" = 1 ]; then
 for dev in $devs; do
  if [ "$last" != "$rate:$devs" ] || ! tc qdisc show dev "$dev" | grep -q 'qdisc tbf'; then
   tc qdisc replace dev "$dev" root tbf rate "$rate"kbit burst 16kb latency 500ms || ok=0
  fi
 done
 fi
 if [ "$ok" = 1 ]; then
  last="$rate:$devs"
  printf '%s %s\n' "$rate" "$(date +%s)" > /data/bandwidth-applied.tmp
  mv /data/bandwidth-applied.tmp /data/bandwidth-applied
 else
  last=''
  rm -f /data/bandwidth-applied
 fi
 sleep 2
done
