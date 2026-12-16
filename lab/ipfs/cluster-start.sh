#!/bin/sh
# Start each isolated Cluster node with its generated identity. A discovered bootstrap address is optional.

set -eu
# Each node starts with a unique generated identity. The harness supplies
# a discovered peer address only after the independent startup checks.
bootstrap=/data/ipfs-cluster/lab-bootstrap
if [ -s "$bootstrap" ]; then
  exec /usr/local/bin/entrypoint.sh daemon --bootstrap "$(cat "$bootstrap")"
fi
exec /usr/local/bin/entrypoint.sh daemon
