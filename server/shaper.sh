#!/bin/sh
# Runs in the theater's network namespace, not the host namespace.
# Only this helper needs NET_ADMIN. The application stays unprivileged.
set -eu
# The limit applies to the home internet upload: traffic to private, link-local
# and loopback addresses (the LAN, its NAS, theaters and nearby installations)
# is not limited.
install() {
  tc qdisc del dev "$1" root 2>/dev/null || true
  tc qdisc add dev "$1" root handle 1: htb default 20 || return 1
  tc class add dev "$1" parent 1: classid 1:10 htb rate 10gbit || return 1
  tc class add dev "$1" parent 1: classid 1:20 htb rate "$2"kbit ceil "$2"kbit burst 16kb || return 1
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 127.0.0.0/8; do
    tc filter add dev "$1" parent 1: protocol ip prio 1 u32 match ip dst "$net" flowid 1:10 || return 1
  done
  for net in fc00::/7 fe80::/10; do
    tc filter add dev "$1" parent 1: protocol ipv6 prio 2 u32 match ip6 dst "$net" flowid 1:10 || return 1
  done
}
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
      # Install or restore the limiter: internet-bound traffic shares class 1:20.
      if [ "$last" != "$rate:$devs" ] || ! tc qdisc show dev "$dev" | grep -q 'qdisc htb 1:'; then
        install "$dev" "$rate" || ok=0
      fi
    done
  fi
  if [ "$ok" = 1 ]; then
    last="$rate:$devs"
    # The bytes sent to the internet since the limiter was installed.
    sent=$(tc -s class show dev "$devs" classid 1:20 | awk '/Sent/ {print $2; exit}')
    printf '%s %s %s\n' "$rate" "$(date +%s)" "${sent:-0}" >/data/bandwidth-applied.tmp
    mv /data/bandwidth-applied.tmp /data/bandwidth-applied
  else
    last=''
    rm -f /data/bandwidth-applied
  fi
  sleep 2
done
