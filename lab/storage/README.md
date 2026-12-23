# Single-computer storage acceptance

From the repository root on a Linux Docker/Compose host:

    python3 lab/storage/run.py

No application setup, test media, MRR server, port forwarding, second computer,
or real theater data is needed. The runner pulls the published image, copies
the checked-out tests into a disposable container with networking disabled.
It does not mount the host's media or application data, bind host ports, or
modify an existing deployment.

The storage runtime gate runs a scaled 45 MB full-cache scenario against actual
Kubo, SQLite and disk usage; generates disposable valid PCM media and decodes
the requested file with mpv; checks that copies playing now are not unpinned,
original preservation, a deliberately injected GC failure, transfer progress,
coalescing and cancellation cleanup. The additional unit tests cover catalog and
adapter behavior. The household lab (lab/households) exercises
discovery and sharing between real installations.

The runtime gate uses controlled slow sources and two real Kubo peers to check original-before-import acquisition, pin recovery, no redundant persistent cache and cancellation. The existing native service CI gate additionally verifies canonical CID publication on WebDAV and NFS. No external YouTube calls or physical display are required.

For a locally built image (or CI):

    python3 lab/storage/run.py --image rovertheater2:test --no-pull

A failed test exits nonzero. Send the files in storage-test-results/ when
reporting a failure: storage-runtime.log and storage-runtime.json. Containers and volumes are removed after
success or failure. A host-level interruption or Docker failure can prevent
cleanup; the reports identify the disposable container/project.
