#!/bin/sh
# Disable public IPFS discovery and routing in the isolated storage experiment; apply the lab repository limit.

set -eu
ipfs config --json Bootstrap '[]'
ipfs config --json Discovery.MDNS.Enabled false
ipfs config --json AutoConf.Enabled false
ipfs config --json AutoTLS.Enabled false
ipfs config Routing.Type none
ipfs config --json Swarm.DisableNatPortMap true
ipfs config --json Swarm.RelayClient.Enabled false
ipfs config --json Swarm.RelayService.Enabled false
ipfs config Datastore.StorageMax "$LAB_STORAGE_MAX"
