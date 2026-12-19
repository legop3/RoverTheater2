# RoverTheater2

RoverTheater2 plays media on theater screens in response to MultiRoombaRover chat. An installation can run multiple theaters, share attached libraries, and contribute space to a distributed IPFS cache.

The project is pre-release. [PLAN.md](PLAN.md) describes the finished product, its architecture and the remaining work.

## Set up an installation

On a Linux Docker host, paste [compose.yaml](compose.yaml) into a stack manager or run:

```sh
docker compose up -d
```

Open the operator interface at `http://localhost:8080`. Choose the theater’s MRR instance, screen and audio device, then enable the theater. The default desktop worker discovers a Wayland session and PulseAudio or PipeWire-Pulse for UID 1000. For X11 or a different desktop account, see the display and socket mappings in the Compose file.

Under Libraries → Attached libraries, attach an existing folder or supported network share and choose where it appears in the library tree. Libraries mounted at the same location appear as one folder. Libraries start read-only. Under Libraries → Folders, set sharing, public access, contributions and replays per folder. Under Distributed cache, assign dedicated cache locations with an allocation and a minimum free-space reserve. A headless installation can participate without a screen or a library.

The management listener on port 8080 has no operator login. Keep it on loopback and use an SSH tunnel for remote administration. To accept public contributions, reverse proxy the separate upload listener on port 8081 over HTTPS. The desktop worker has access to the selected desktop session, and the host storage worker has access to host files permitted to its account. Use a trusted image and a dedicated theater account.

## Use a theater

Type `play Ocean on Bravo` to target one theater or `play Ocean on all theaters` to synchronize screens in the same room. Use `theater help`, `show theaters`, `now playing`, or `show queue on Bravo`. Use `find title Ocean` to search. If several titles match equally well, include the folder in the title. For identical paths, copy the suggested title including its bracketed code. Requests to another room follow the destination’s consent policy.

The request `play folder catboy/replays` selects Replays from installations discovered in a room such as `rover.catboy.city`. Use `queue folders replays and movies` to append a shuffled selection including subfolders. An individual theater queue holds 200 files. A synchronized group selection is limited to 100 files. If the selection exceeds the remaining space, the existing queue stays intact.

Each theater has separate MRR mode selections for viewer requests and autoplay. Both default to Open and Turns. When requests are disabled in the current mode, pending requests wait in the queue. Autoplay may continue if enabled for that mode.

## Manage attached files

Under Libraries → Browse, search the catalog, sort by name or size and preview attached originals. **Find duplicates** reads equal-size candidates and groups matches by SHA-256. It skips unreadable files and leaves every copy in place. Repeat the scan after changing files.

In **Attached folders**, writable mounted, host, SMB and NFS libraries support folder creation. Mounted and host libraries also support batch renaming. Select individual files or select a full page of up to 100 files, edit individual names or add a prefix, then review the proposed names before applying them. Conflicts leave the affected files unchanged. The results show which renames succeeded. Wait for active playback or transfers to finish before renaming an in-use file.

Use **Move** on mounted, host or SMB libraries to rename a file or folder or move it within the library. To transfer a file to another writable library, select the destination library and enter a path inside an existing folder. RoverTheater2 verifies the published copy before moving the source to private trash. A failed transfer can leave both copies in place. Check **Trash and operation history** for the result and retry options. A retry continues copying from the last recorded block and rereads the original to verify the whole file.

If a transfer fails, open **Trash and operation history**. Retry resumes from the recorded checkpoint. Before publication is confirmed, **Discard staged copy** abandons the transfer and removes only the private file recorded for that operation. It keeps the original and any published destination. If cleanup fails, restore the same writable destination and retry the discard.

**Delete** requires the full relative path. It moves the item and any contents into private trash on the same storage. This keeps the bytes on disk, including after a transfer. To recover an item, open **Trash and operation history** in the source library and choose **Restore**. Restore requires the original parent folder and a vacant name.

## Contributions and public browsing

Under Libraries → Folders, turn on contributions for each folder contributors may choose, and whether they may propose subfolders. Each contribution folder needs exactly one writable mounted, host, SMB or NFS library at or above it. Visitors can select files or a folder on port 8081, edit proposed paths and pause an upload. To resume after a reload, reselect the original files in the same tab. The page checks already transferred bytes before continuing. Each file has its own result. Resume retries unfinished files. **Forget resume link** clears the local session only. The operator can discard partial uploads from the review screen. The operator can preview pending files, save path changes and approve or reject a selection. A name collision leaves that file pending. **Compare pending files with libraries** checks for matching bytes among pending submissions and indexed originals. Repeat the comparison after new uploads. Matching files stay pending until you decide.

Under Libraries → Folders, set **Listed publicly** on folders visitors may browse. This exposes tree paths and file sizes even if uploads are off. **Public download** is a separate folder setting. Subfolders inherit both unless they set their own. Downloads require a working bandwidth helper. Sharing with peers does not expose a folder on the public page.

Approved uploads become ordinary files in the selected library. The distributed cache holds verified, disposable copies. Keep permanent media in attached libraries.

## Distributed cache

Join the network and set the storage allocation, free-space reserve and upload limit in **Distributed cache**. A cache-only installation can participate without running a screen. Folders are shared with peers by default; turn sharing off per folder under Libraries → Folders. Leave the network to stop serving copies. Keep the original library available if a title must remain playable after all cached copies expire.

**Transfer activity** shows active jobs and the last 32 outcomes since startup. Progress counts media bytes. The network rate also includes protocol overhead and retries. When a peer disconnects during a transfer with a known content identifier (CID), the receiver can resume twice at the last received byte, preferring another provider. The receiver verifies the complete file before publishing a copy. An original without a known CID requires a fresh transfer after interruption. Partial downloads do not survive an application restart.

Relay counters show circuits and bytes forwarded during the current Kubo session. The relay can pass traffic between households without keeping a copy.

## Replay capture

Under Libraries → Folders, mark one folder as the replay folder. It needs exactly one writable mounted, host, SMB or NFS library at or above it. Capture listens to enabled theater rooms. MRR must grant the directory spectator permission to receive replay media. Completed videos go to `<replay folder>/<room>/<UTC date>/`. The folder's sharing and public settings apply to replays.

Pending jobs retry after an outage or restart. Restore the same folder if a drive goes offline. An interrupted download restarts from the source, so recovery depends on the hosted replay or Discord attachment still being available.

## Build the checkout

Use Node.js 22.13 or later and Git. Local tests also need Linux, Python 3, FFmpeg and ffprobe. The frontend imports components from the upstream revision recorded in [upstream-revision.txt](upstream-revision.txt).

```sh
npm install
npm run upstream
npm run build
```

Compose uses the published image. The acceptance runner builds the working checkout into a separate local image.

## Run acceptance

On a Linux machine with Python 3, Docker and Docker Compose, run:

```sh
python3 lab/acceptance.py
```

The runner prints its report directory under `operational-test-results/`. Open `summary.md` for stage results and links to evidence. The machine-readable `summary.json` includes the source revision, worktree fingerprint, image ID, seed and timings. If the working files change during the run, the runner records both fingerprints and withholds a passing result. The suite includes browser, filesystem, playback, storage and simulated household scenarios across two MRR instances. By default it runs the 4-installation household profile with five minutes of workload after its deterministic scenarios. Add `--sustained` for the multi-hour run: the 4-, 10- and 20-installation profiles with two hours of workload each. The larger profiles add cache-only installations. Use `--seconds N` to set the workload length or `--seed NUMBER` to repeat a seed.

The terminal shows each stage result and the latest household activity every 30 seconds. If you interrupt the household lab, allow the runner to finish removing its containers and volumes. Check the nested household summaries for failed assertions, transfer rates, memory and disk peaks, and replica locations.

The default suite uses simulated MRR rooms and isolated desktops. It exercises the YouTube integration locally. Add `--live-youtube` to also contact the public updater and YouTube and play a short test clip through mpv. Real MRR replay delivery, physical display and audio routing, and real household Internet connections require separate external checks. No stage deploys or publishes the application.

The browser scenario creates 20,000 small synthetic directory entries. A separate playback scenario streams a sparse 3 GiB audio file, seeks near the end with mpv and renames 100 other files during the transfer.

The Compose persistence scenario derives its services from `compose.yaml`, uses temporary volumes in place of host mounts and removes external ports. It checks state and file contents after recreating all five containers. CI can run that stage alone with `python3 lab/acceptance.py --compose-smoke-image rovertheater2:test`.

A stage is verified for a checkout only when its report passes on that worktree and image. For topology details, see the [operational lab guide](lab/integrated/OPERATIONAL.md).
