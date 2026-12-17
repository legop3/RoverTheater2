# Phase 5: progressive playback feasibility and decision

## Decision

**Gate completed: do not enable stock Kubo progressive fetching in production.** Real range reads, early decoded playback, seeks and EOF work. However, generic remote block serving bypasses the source authorization and lease boundary. Do not undo the Phase 2/3 storage safety fixes for faster startup. Continue with the verified complete-file acquisition contract for remote media and direct, seekable reads of attached originals and verified native objects.

This is a no-go for the stock gateway/Bitswap integration under the existing architecture, not a claim that progressive IPFS playback is impossible. A future implementation would need source-scoped proof-bearing block/range transport on the same private network, provider and receiver session leases, bounded admission and partial-DAG lifecycle, priority-aware range work, coalescing of screen readers, provider-loss fallback, and promotion to the same committed inventory after complete CID/SHA-256 verification. Do not introduce a second persistent cache. No such transport was implemented or verified here.

## Reproduction and evidence

The mandatory CI experiment uses the exact production Kubo 0.40.0 binary and mpv. Run it against the built image:

```sh
docker run --rm --network none -e RT2_DISPOSABLE_PROGRESSIVE_TEST=1 \
  -v "$PWD/test/progressive-runtime.mjs:/app/test/progressive-runtime.mjs:ro" \
  rovertheater2:test node /app/test/progressive-runtime.mjs
```

The fixture refuses nonempty /data and requires the explicit disposable flag. No real theater mounts or public ports are exposed. Two separate Kubo repositories use loopback libp2p connections through an aggregate TCP pacing relay (1 MiB/s, or about 8.39 Mbit/s). The experiment uses actual CID-addressed UnixFS fixtures, byte-exact head/tail comparisons, mpv IPC playback-restart, time-position advance, seek and EOF. It observes actual Bitswap received bytes, relay bytes and MediaStorage measurements. Candidate-only config changes are applied to disposable repositories after running the production no-fetch negative control; production config remains unchanged.

Initial [CI #106](https://github.com/legop3/RoverTheater2/actions/runs/50030411353), commit `e231f0fef657cf8bf80634c89364f9d8d5c66035`, passed the full build, progressive experiment, storage/native/playback/group and multi-installation gates and published. The expanded [CI #108](https://github.com/legop3/RoverTheater2/actions/runs/50031915481), commit `59012b348f0394f0a8e695488aea2d6f2c1bc181`, passed the progressive experiment and all storage/native/playback/group gates; see its report artifact [17105881047](https://github.com/legop3/RoverTheater2/actions/runs/50031915481/artifacts/17105881047). These are synthetic media and a controlled local link, not a promise of Internet latency. In both runs the fixture size deliberately exceeds the 2 MB allocation to test whether direct fetching bypasses admission; playing a file larger than available allocation is not a product requirement.

### Measured expanded experiment

Decimal MB below; bytes are exact in the archived log. Read amplification is Bitswap payload bytes divided by the two requested 64 KiB ranges, not only unique bytes on disk.

| Fixture | Full bytes | First decoded playback (s) | Received by startup (bytes) | Seek (s) | Range payload bytes | Amplification | Managed bytes after playback |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| MP4 fast start | 12,395,189 | 2.666 | 2,623,850 | 5.030 | 2,698,271 | 20.59x | 8,809,459 |
| MP4 tail metadata | 12,395,189 | 2.850 | 2,698,271 | 4.980 | 2,436,127 | 18.59x | 8,809,459 |
| MKV (two screens) | 12,398,304 | 2.672 / 2.673 | 2,623,850 aggregate | 7.744 | 2,701,386 | 20.61x | 11,696,159 |
| WAV audio | 11,520,078 | 2.701 | 2,623,650 | 5.033 | 2,871,536 | 21.91x | 8,458,436 |

All eight requested ranges returned HTTP 206, matched the provider bytes and had the correct Content-Range. All four cases advanced decoded playback before full acquisition, sought successfully and reached EOF on the measured screen; both MKV screens started. No recursive pins were created and there were zero reservations in these deliberately unadmitted cases. All four exceeded the configured 2,000,000-byte allocation. The production no-fetch control returned HTTP 404 and measured managed bytes stayed at 340,944.

### Accounting, protection, provider behavior

- **Admitted range:** with a 25,000,000-byte allocation, the actual MediaStorage coordinator reserved 15,303,044 bytes for the full expected object plus overhead. After a byte-exact 65,536-byte range, measured managed bytes were 870,718 and remaining reservation 14,776,346; available quota 9,352,936. Reclamation made zero GC calls while the repository mutation reservation was active. This demonstrates receiver admission/exclusion can work for an admitted partial read; it does not establish a complete progressive playback session, multi-job scheduling or pin promotion.
- **Provider authorization:** the actual source-v4 transport rejected an unadvertised source token (HTTP 502) against a source service with no eligible sources. The known CID was nevertheless served by generic Bitswap with zero application source leases. Enabling the server globally cannot restrict the read to a currently authorized source or protect its pin for the duration of the transfer. A client-side reservation cannot fix this.
- **Partial GC:** a cold prefix read left 1,919,094 managed bytes, and deliberate direct Kubo GC reduced that to 344,554 bytes (1,574,540 reclaimed) even while an application path lease existed. The committed sentinel pin survived. This bypassed the coordinator intentionally to test Kubo's own protection, not a claim that normal coordinated GC ignores committed-copy leases. The admitted experiment separately proved coordinated GC respects the mutation reservation.
- **Provider loss:** after a successful 65,536-byte prefix and removal of the only provider, a cold tail range timed out at the explicit 4-second client deadline. GC reclaimed partial blocks, leaving 344,554 managed bytes and no recursive pin. This demonstrates bounded test cancellation and cleanup, not automatic playback recovery/failover.

### Source-specific outcome

| Source | Result | Production decision |
| --- | --- | --- |
| Committed local Kubo DAG | Existing loopback no-fetch gateway, verified pin and lease; existing actual playback gates pass | Direct seekable playback |
| Remote Kubo DAG | Early range/seek/EOF works experimentally; fails source authorization/lease and unadmitted accounting; no safe complete session integrated | Complete verified acquisition |
| Provisional peer original | Actual source-v4 libp2p test requested 65,536 bytes; returned 200 and 1,200,000 bytes, no CID before import. Subsequent real acquisition creates verified local pin and valid group fingerprint, zero file cache | Complete verified acquisition |
| Native WebDAV/NFS replica | Real native object returned exact 128-byte range and mpv seek/decode succeeded; Kubo control repo has no recursive pin or available DAG block range | Direct local native read; complete acquisition when remote |
| Attached WebDAV/NFS original | Actual native private range gateway and mpv seek/decode passed without permanent file cache | Direct attached read; remote source still whole-file |
| Host/local attached originals, SMB | Existing local/host/native Samba tests retain direct read and verified byte integrity | Direct attached read; remote source still whole-file |

Synchronized playback continues to prepare a verified complete source. `mediaFingerprint` now requires a matching committed local repository URL and verified inventory row for an IPFS gateway fingerprint; a remote catalog SHA-256 alone is rejected. The regression test covers advertised-only, unverified rows, wrong repository and malformed URLs; the real peer original acquisition also checks the fingerprint against the acquired bytes. No changes to synchronization barriers, parser, status screen or visualizer. No production fetching flag, public CID gateway, new operator control, new service or incompatible storage protocol.

## CI history and limitations

The first full build (#106) succeeded and published. Follow-up #107 failed because an added WebDAV test wrote a new fixture behind rclone's existing directory cache. #108 populates the fixture before the server starts and passes both native destination tests, the expanded progressive gate and the storage suite (35/35). Final integrated-network/image publication for #108 is separately tracked by its workflow; the feature decision is supported by the already passed gates. No production deployment on the operator's machine has been verified. Partial playback is deliberately not enabled; no new manual operator testing is required for this decision gate.
