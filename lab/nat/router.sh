#!/bin/sh
set -eu
role="$1"
lan="$2"
host="$3"
wan="$4"
# Use actual interface addresses rather than assuming eth0/eth1 order.
wanif=$(ip -o -4 addr show | awk -v ip="$wan/" 'index($4,ip)==1 {print $2}')
lanif=$(ip -o -4 addr show | awk -v ip="$(echo "$host" | sed 's/2$/1/')/" 'index($4,ip)==1 {print $2}')
test -n "$wanif" && test -n "$lanif"
iptables -P FORWARD DROP
iptables -F FORWARD
iptables -t nat -F
iptables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A FORWARD -i "$lanif" -o "$wanif" -s "$lan" -j ACCEPT
iptables -t nat -A POSTROUTING -s "$lan" -o "$wanif" -j MASQUERADE
# Only home A is reachable from the synthetic internet.
if [ "$role" = a ]; then
 for port in 4001 9096; do
  iptables -t nat -A PREROUTING -i "$wanif" -d "$wan" -p tcp --dport "$port" -j DNAT --to-destination "$host:$port"
  iptables -A FORWARD -i "$wanif" -o "$lanif" -d "$host" -p tcp --dport "$port" -j ACCEPT
 done
 iptables -t nat -A PREROUTING -i "$wanif" -d "$wan" -p udp --dport 4001 -j DNAT --to-destination "$host:4001"
 iptables -A FORWARD -i "$wanif" -o "$lanif" -d "$host" -p udp --dport 4001 -j ACCEPT
fi
touch /tmp/ready
exec sleep infinity
