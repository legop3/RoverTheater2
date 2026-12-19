# Sustained operational network acceptance

Run from a checkout matching the application image on a Linux Docker host:

```sh
python3 lab/integrated/operational.py
```

The full local runner, `python3 lab/acceptance.py`, includes this profile at
4, 10 and 20 installations. Each profile starts with the storage runtime gate and
the integrated three-home acceptance scenario. Then it expands normal operation
to four production installations and five theater players in two MRR rooms.
Use `--installations 10` or `--installations 20` to add cache-only installations
distributed across the same three households. Each must join the network and
discover the published contribution. The player count stays at five.
The default sustained period is 1,800 seconds **after** provisioning and the
deterministic acceptance scenarios. Individual bounded recovery checks can
extend the total elapsed time. The host needs rootful Docker Engine with
Compose v2, Python 3.10+, openssl, sufficient free disk and RAM for the selected number of
production installations and the virtual desktops, and access to the image
registries during provisioning. No physical display, NAS, MRR server, port
forwarding, or existing theater data is required.

For local development, build the current checkout and run exactly the same
acceptance profile with one command:

```sh
python3 lab/integrated/operational.py --local --seconds 60
```

Use `--local` without a duration override for the default 30-minute sustained
workload. Docker reuses build layers; only generated MP4/MKV fixture bytes
are cached under `$XDG_CACHE_HOME/rovertheater2/operational-media` (default
`~/.cache`). Each entry is verified against its recipe, encoder version,
size and SHA-256, and invalid entries are regenerated. No prior databases,
replicas, network state, queues or application configuration are reused.
The local image has a disposable tag and is removed after normal cleanup;
Docker's build cache is retained. The build log is saved with the report.
CI continues to generate fresh fixtures.

For a shorter engineering smoke or a repeatable longer run:

```sh
python3 lab/integrated/operational.py --seconds 60
python3 lab/integrated/operational.py --seconds 7200 --seed 42
```

For a matching locally built application image:

```sh
python3 lab/integrated/operational.py --image rovertheater2:test --no-pull
```

## Topology and boundaries

- Home A: forwarded IPv4 TCP/UDP installation A and a second computer D
  on the same LAN. Two players on A and one on D participate in one MRR room.
- Home B: non-forwarded NAT, constrained uplink, a real Samba server and
  one theater. Home C: two independent NAT layers, including a simulated
  100.64/10 carrier address, no attached originals and one theater. Both
  participate in the other room. Home A does not implement NAT loopback:
  the test requires A and D to connect using their actual LAN addresses via
  the production DNS-SD helper, and D to reach B and C through the media
  network without relying on its own router's external address. Private LAN
  endpoints remain local; MRR announcements retain only public routes.
- A common internal WAN bridge carries real routed and translated traffic.
  Per-router netem queues impose aggregate upload/download rates, jitter,
  delay and loss; the production per-installation bandwidth limiter remains
  active. Router and process restarts, temporary forwarding drops and a
  translated public IPv4 address change exercise recovery.
- Production application, bandwidth, LAN discovery, desktop and host-storage
  worker code is used. Xvfb and a real PulseAudio null sink replace physical
  displays and speakers; media is loaded and decoded by production mpv
  processes. The production desktop proxy remains in the path.
- Local files, an isolated synthetic host-filesystem volume, actual Samba
  native reads/writes and independent managed quotas participate together.
  Playable MP4/MKV fixtures include distinct video and audio tracks.
- MRR is a test-only Socket.IO fixture with two independent rooms, spectator
  handshake, session rosters, server-assigned chat metadata, and persistent
  viewer clients. The normal HTTPS instance directory URL resolves to a
  certificate-trusted endpoint **only inside these containers**. Production
  clients use their normal discovery and chat protocols. The fixture is not
  the upstream MRR server; permissions, moderation, server-specific rate
  limiting, full session state, live external MRR and real ISP behavior are
  not established by this simulation.

## What acceptance checks

Existing runtime and network tests retain their storage admission, leases,
offline-origin reclamation, verified replica, integrity, pagination and
restart gates. The expanded profile adds normal chat requests on independent
players, measured advancing playback clocks, virtual display and audio
evidence, synchronized playback across computers with measured drift, group
pause/queue/skip/shuffle, destination consent and denial, real contribution
folder upload, resume, batch review, publication, remote playback, concurrent demand and fault
recovery. Original and published fixture hashes and managed usage are checked
at the end. Per-sample live state and Docker stats capture resource usage,
storage jobs, playback status and discovery. The seed controls workload
choices; actual concurrent scheduling and network timing are not deterministic.

The report includes sampled interface egress and scheduler records for the
four playback installations. Logical byte counts describe application progress.
Wire counts include protocol overhead and other traffic. The scheduler retains
32 recent jobs per installation, so samples can miss jobs across restarts or
during bursts. The mixed public and peer download check measures one shared
upload budget and compares both payloads with the original.

A short run cannot establish long-term memory growth or fairness under every
workload. Physical disk exhaustion, provider-specific NAT behavior and external
MRR permissions require separate verification. Use the image ID and source
revision in the report when comparing runs.

## Isolation and reports

The runner creates a unique Compose project, named volumes and internal
bridges. It uses the existing fixed lab address plan plus the carrier subnet
and refuses overlaps with existing Docker networks. No host ports, host
network mode, real desktop sockets, host root, or production media/data
volumes are used. The synthetic WAN subnet is public-shaped so production
address classification can be exercised; do not run it if the host requires
access to that exact address range. Docker must allow network administration
inside disposable router/shaper namespaces. The MRR fixture script, private TLS key and public trust certificate are
provisioned through stdin into disposable Docker-managed volumes, avoiding
host bind-mount permission differences. Only the fixture receives the key.
The runner checks fixture readiness and HTTPS certificate validation before
the network acceptance phase. Remaining router-script bind mounts use shared
SELinux labels on test-only files. Normal exit and handled interruption remove
only this project's resources. An abrupt host/daemon failure can prevent
cleanup. Use `--keep` only to investigate this disposable environment.

A unique directory under `operational-test-results/` contains:

- `summary.md`: human-readable assertion outcomes and failure information.
- `report.json`: seed, actual topology, media hashes, assertions, event
  timestamps, link conditions, per-player and storage samples, resource
  statistics, failure traceback and cleanup information.
- `docker.log`: complete captured Compose service logs and container list.
- `storage-runtime.json` and `storage-runtime.log`: the existing storage gate.
- `compose.json`: resolved isolated test topology.

The command exits nonzero on failure, including a failed acceptance assertion
or failed cleanup. Send the report directory when diagnosing a failure.
The generated TLS private key is deleted after normal cleanup; if the stack
is kept for debugging, do not distribute that key.

## CI

The separate operational smoke workflow runs syntax validation and the short
profile against the checkout's built production image. It does not replace
or weaken any existing release gate. Until actual results are available this
new profile is not a mandatory publication gate. The default local duration
is independent of CI runner limits.

## Profile limits and coverage

Every cache-only participant has a private discovery volume and its own
DNS-SD worker. In particular, nodes behind the relay's router need a local
address because NAT loopback is disabled. Store readiness and catalog
visibility share a 540-second deadline across all added members. The report
retains the last network state of each missing participant. For 10 and 20
installations, a cache node must also leave and rejoin twice and return
bytes matching a fixture.

Each theater container (including cache participants) must have at least two
running Docker samples, with at most 640 MiB memory and 256 tasks per sample.
For each primary installation the peak combined /data and /media growth
above its first post-setup sample must stay within 384 MiB, allowing for
managed storage, staging and database activity. At least two disk samples
are required. These sampled bounds supplement the final managed quota checks.
See resource_limits and resource_metrics in report.json for coverage and peaks.

After shaping, each primary household sends 512 KiB to the disposable MRR
fixture. The receiver must count every byte and the transfer must reach
100 kbps. The independent autoplay timeout uses the slowest measured rate,
bounded between half and all of the configured upload rate on each link.
The budget allows 1.5 times the time to transfer the largest fixture to
all simultaneous readers plus 180 seconds for verification and startup.
The relay byte counter covers forwarded circuit payload before the relay
restart. The replication inventory counts each CID once per installation.
