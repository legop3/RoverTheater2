# Sustained operational network acceptance

Run from a checkout matching the application image on a Linux Docker host:

```sh
python3 lab/integrated/operational.py
```

This is the expanded, opt-in acceptance profile, not a replacement for the
existing release gates. It first runs the existing storage runtime gate and
the integrated three-home acceptance scenario. Then it expands normal operation
to four production installations and five theater players in two MRR rooms.
The default sustained period is 1,800 seconds **after** provisioning and the
deterministic acceptance scenarios. Individual bounded recovery checks can
extend the total elapsed time. The host needs rootful Docker Engine with
Compose v2, Python 3.10+, openssl, sufficient free disk and RAM for four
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
upload and publication, seeded concurrent demand, congestion and fault
recovery. Original and published fixture hashes and managed usage are checked
at the end. Per-sample live state and Docker stats capture resource usage,
storage jobs, playback status and discovery. The seed controls workload
choices; actual concurrent scheduling and network timing are not deterministic.

This first extended profile does **not** establish long-term memory or database
growth bounds, exhaustive transfer fairness or absence of starvation, physical
disk exhaustion across different filesystems, all native protocols, realistic
upstream MRR behavior, arbitrary ISP NAT/hole punching, or every publication
crash window under the sustained workload. The pre-existing focused tests
cover additional cases, but those results must not be conflated with sustained
operation. The short operational smoke profile passed Actions run 50160693640 at
commit a4b479d69e34, including the sustained workload and cleanup. This is
not evidence of a longer local run or of later changes passing.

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
