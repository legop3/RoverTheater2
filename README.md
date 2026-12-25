# RoverTheater2

## Requirements

- Linux with Docker and Compose v2.
- A desktop session (Wayland please) logged in as UID 1000, with PulseAudio or PipeWire.
- An Intel or AMD GPU for video decoding

## Install

Paste [compose.yaml](compose.yaml) into a stack manager, or run `docker compose up` from a clone of this repo

Open `http://<computer-ip>:8080`.

## Set up

1. **Theaters:** add a theater, then pick its MRR room, screen and audio device.
2. **Library → Attached libraries:** attach a folder on this computer or a NAS share (SMB, NFS, WebDAV, SFTP, FTP). NAS devices on the LAN are listed automatically.
3. **Network:** join the shared library and set the upload limit. Installations find each other through the MRR rooms their theaters use and connect directly on the LAN. Across the internet, one reachable installation is enough: forward TCP and UDP port 4001 on its router and enter the router's public address under **Public address**. Installations nobody can reach connect through it.
4. **Library → Folders:** mark a folder as the replay folder to save MRR replays.

`/status` is a page for an always-on screen showing every theater and installation.

## Ports

| Port | What | Exposure |
|---|---|---|
| 8080 | Operator UI, no login | Only expose to the internet with your own layer of security |
| 8081 | Public page for uploads | Forward or reverse proxy it to accept media upload contributions from the public |
| 4001 | Media sharing between installations | Forward it for IPFS inbound to work across the internet |