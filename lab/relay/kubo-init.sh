#!/bin/sh
# Initialize the isolated relay experiment with public discovery disabled and explicit relay control delegated to the lab plugin.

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
  ipfs config --json Addresses.Announce "[\"/ip4/$LAB_WAN_IP/tcp/4001\"]"
fi
# Native auto-relay is deliberately disabled; the lab plugin exercises
# the same libp2p host directly, without waiting on AutoNAT.
