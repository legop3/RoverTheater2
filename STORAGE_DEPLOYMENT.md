# Storage deployment and clean cutover

## Normal installation or coordinated v4 update

The production deployment remains the single [Compose file](compose.yaml). No setup script, environment file, migration tool, external storage service or separate IPFS daemon is required.

For a new installation, paste the supplied Compose stack, or save it as compose.yaml and run:

```sh
docker compose pull
docker compose up -d
```

For an existing protocol-v4 installation, stop the stack before backing up **the complete data volume** and any external managed locations that hold contributions. Preserve the media volume and every attached original folder. Keep the same Compose project name and volume mappings. Then use the same pull/up commands. A normal recreation retains the SQLite configuration, requests, shuffle history, contributions, and verified inventory. Do not run a volume-removal command. All participants should use a tested v4 build; mixed storage protocol versions are not supported. The GitHub Actions build publishes `latest` and a revision tag `sha-<first 12 commit characters>` only after mandatory acceptance gates pass.

Open http://localhost:8080:

1. **Storage:** attach existing folders (This computer or supported native shares). Add dedicated writable locations and set their managed allocation and minimum physical free space. Do not use the same directory as both an attached original folder and a writable managed location.
2. **Library:** join the shared library. Select whether to share attached originals; private roots stay private. No upfront import is required. A headless installation may join and contribute storage without enabling a theater.
3. **Theaters:** select the MRR instance, display and audio output, then enable the theater. Playback requests remain in MRR chat.
4. **Settings:** optionally enable public contributions and select one supported approved-contribution destination. Without a destination, approved originals stay protected in managed storage. Keep operator port 8080 private; only expose 8081 through an explicitly configured HTTPS upload proxy.
5. **Network:** check actual connected installations and inbound reachability. TCP and UDP 4001–4008 forwarding is recommended if automatic mapping does not establish incoming connections. At least one reachable participant is needed when peers cannot connect directly. No outside relay service is required.

An unavailable writable location is excluded from new allocations. Do not manually delete pins, application objects, contribution files or caches to address capacity pressure. Check the coordinator's storage and allocation diagnostics.

## Non-destructive clean storage reset for pre-v4 development installations

The old storage schema and protocols are intentionally not migrated. A fresh namespace is the supported clean cutover. Do not reset an already working v4 deployment just to apply an image update.

1. Stop the old project using its own Compose file and project name: `docker compose stop`. Keep the complete old volume set, Compose configuration, and the prior image revision/digest; back up original and contribution media separately. In particular, the old data and media volumes are **not necessarily disposable**, because uploads and actual original files may live there.
2. Start the supplied Compose file under a new, unused project name, for example:

   ```sh
   docker compose -p rt2-storage-v4 pull
   docker compose -p rt2-storage-v4 up -d
   ```

   Ensure the old project's ports are no longer bound. These are fresh named volumes, not an in-place deletion. If using explicit volume names, bind mounts or external volumes, ensure the new stack really uses fresh application-data and managed-storage namespaces. Never run both stacks with the same application data.
3. Reattach existing original libraries through the Storage UI. For custom writable locations use new dedicated empty folders/locations rather than the old managed directories. The original media stays exactly where it was. If an old media volume holds originals, preserve it and deliberately expose those originals through an attached folder; do not silently replace or discard it.
4. Re-enter theater and network settings in the UI as needed for this clean install. Old development database queues/history are not imported across the clean break. Preserve and recover old pending/approved contribution originals independently before retiring anything. No automatic legacy-storage or upload conversion is provided.
5. Join the network after other participating installations are on v4. Verify the new library and playback. If rollback is required, stop the new stack, then start the preserved old stack using its original image and volumes, not a newly pulled incompatible image. Never delete a volume or external directory until its contents and ownership are independently confirmed.

This is a **reset by isolation**, not a deletion command. It deliberately leaves all prior bytes untouched. There is no general-purpose destructive reset command.

## Operational verification

The mandatory CI suite runs real production-image components, an exact clean Compose stack/recreation, actual mpv decoding, native storage servers, and an isolated multi-installation NAT/relay network. These are not proof of real monitor mapping, actual speakers, router/ISP forwarding, live MRR permissions or WAN stability on a particular operator's hardware.

For real acceptance, use normal operation: verify the expected screens/audio in Theaters, browse an existing original and a remote title in Library, play through MRR chat, and confirm the Storage page reports the configured location and measured allocation. Verify peer connectivity across the actual installations and approve a disposable contribution into the chosen destination if contributions are enabled. Do not intentionally fill a production disk or disconnect other users' theaters for testing. The optional disposable acceptance runner is `python3 lab/storage/run.py` from a checkout matching the published image. It never uses your real theater data or media.

See [Phase 7 evidence](STORAGE_PHASE_SEVEN.md) for exactly what has been verified.
