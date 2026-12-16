#!/bin/sh
# Configure the historical NAT lab: only household A advertises a forwarded address, and other nodes enable relay/hole punching only when the harness requests them.

set -eu
ipfs config --json Bootstrap '[]'
ipfs config --json Discovery.MDNS.Enabled false
ipfs config --json AutoConf.Enabled false
ipfs config --json DNS.Resolvers '{}'
ipfs config --json Routing.DelegatedRouters '[]'
ipfs config --json Ipns.DelegatedPublishers '[]'
ipfs config --json Bitswap.Libp2pEnabled true
ipfs config --json Bitswap.ServerEnabled true
ipfs config --json AutoTLS.Enabled false
ipfs config Routing.Type none
ipfs config Addresses.API /ip4/127.0.0.1/tcp/5001
ipfs config Addresses.Gateway /ip4/127.0.0.1/tcp/8080
ipfs config --json Swarm.DisableNatPortMap true
ipfs config --json Swarm.RelayClient.Enabled false
ipfs config --json Swarm.RelayService.Enabled false
ipfs config --json Swarm.EnableHolePunching false
if [ "$LAB_ROLE" = a ]; then
  ipfs config --json Addresses.Announce "[\"/ip4/$LAB_WAN_IP/tcp/4001\",\"/ip4/$LAB_WAN_IP/udp/4001/quic-v1\"]"
  ipfs config --json Swarm.RelayService.Enabled true
  ipfs config --json Swarm.RelayService.ConnectionDataLimit 33554432
  ipfs config Swarm.RelayService.ConnectionDurationLimit 10m
elif [ -s /data/ipfs/lab-relay.json ]; then
  ipfs config --json Swarm.RelayClient.Enabled true
  ipfs config --json Swarm.RelayClient.StaticRelays "$(cat /data/ipfs/lab-relay.json)"
  if [ -f /data/ipfs/lab-hole-punch ]; then
    ipfs config --json Swarm.EnableHolePunching true
  fi
fi
