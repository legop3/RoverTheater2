#!/bin/sh
# Runs in the theater's network namespace, not the host namespace.
# Only this helper needs NET_ADMIN. The application stays unprivileged.
set -eu
# Remember the installed rate/interface; refresh acknowledgement even if the qdisc does not need replacement.
last=''
trap 'rm -f /data/bandwidth-applied' EXIT
# Continuously read the application's requested rate and verify the limiter is actually installed.
while :; do
  rate=$(cat /data/bandwidth-request 2>/dev/null || echo 2000)
  case "$rate" in '' | *[!0-9]*) rate=2000 ;; esac
  if [ "$rate" -lt 64 ] || [ "$rate" -gt 1000000 ]; then rate=2000; fi
  # Only one non-loopback interface is supported; ambiguous topology fails closed.
  devs=$(ip -o link show | awk -F': ' '{print $2}' | cut -d@ -f1 | grep -v '^lo$' || true)
  ok=1
  [ "$(printf '%s\n' "$devs" | grep -c .)" = 1 ] || ok=0
  # Only publish an acknowledgement for a validated single-interface configuration.
  if [ "$ok" = 1 ]; then
    for dev in $devs; do
      # Install or restore the aggregate egress token-bucket limiter.
      if [ "$last" != "$rate:$devs" ] || ! tc qdisc show dev "$dev" | grep -q 'qdisc tbf'; then
        tc qdisc replace dev "$dev" root tbf rate "$rate"kbit burst 16kb latency 500ms || ok=0
      fi
    done
  fi
  if [ "$ok" = 1 ]; then
    last="$rate:$devs"
    printf '%s %s\n' "$rate" "$(date +%s)" >/data/bandwidth-applied.tmp
    mv /data/bandwidth-applied.tmp /data/bandwidth-applied
  else
    last=''
    rm -f /data/bandwidth-applied
  fi
  sleep 2
done
