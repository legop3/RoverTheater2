# Single-computer storage acceptance

From the repository root on a Linux Docker/Compose host:

    python3 lab/storage/run.py

No application setup, test media, MRR server, port forwarding, second computer,
or real theater data is needed. The runner pulls the published image, copies
the checked-out tests into a disposable container with networking disabled,
then runs the existing three-installation NAT/relay lab in its own unique
Compose project. It does not mount the host's media or application data, bind
host ports, or modify an existing deployment. The network lab builds its
small router fixture and needs Docker network administration support. Run only
one integrated lab at a time because the existing topology uses fixed private
Docker subnets. Rootless Docker may not support that topology.

The storage runtime gate runs the scaled 45 MB pressure scenario against actual
Kubo, SQLite, and disk usage; generates disposable valid PCM media and decodes
the requested file with mpv; checks reference-counted preparation leases,
unknown and contribution retention, original preservation, a deliberately
injected pre-mutation GC failure, physical staging progress, foreground
preemption, transfer promotion, coalescing and cancellation cleanup. The
additional unit tests cover concurrent reservations, shared physical capacity,
catalog and adapter behavior. The existing integrated network gate exercises
real discovery, NAT, relay, original transfer, replication and restart.

The runtime gate uses controlled slow sources and two real Kubo peers to check original-before-import acquisition, pin recovery, no redundant persistent cache and cancellation. The existing native service CI gate additionally verifies canonical CID publication on WebDAV and NFS. No external YouTube calls or physical display are required.

For quick storage-only debugging:

    python3 lab/storage/run.py --storage-only

For a locally built image (or CI):

    python3 lab/storage/run.py --image rovertheater2:test --no-pull

A failed test exits nonzero. Send the files in storage-test-results/ when
reporting a failure: storage-runtime.log, storage-runtime.json,
integrated-network.json and integrated-network-docker.log. Both gates are
attempted independently by default. Containers and volumes are removed after
success or failure. A host-level interruption or Docker failure can prevent
cleanup; the reports identify the disposable container/project.
