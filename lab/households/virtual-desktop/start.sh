#!/bin/sh
set -eu
# X11's Unix socket is confined to a disposable named volume. TCP is disabled.
mkdir -p /tmp/.X11-unix /session /tmp/pulse-lab
chmod 1777 /tmp/.X11-unix
chown 1000:1000 /session /tmp/pulse-lab
chmod 700 /tmp/pulse-lab
touch /session/Xauthority
chmod 644 /session/Xauthority
# The X server and player have independent IPC namespaces. MIT-SHM cannot
# share SysV segments across them; use the ordinary X11 socket transport.
# Keep the server state stable even when the last client disconnects.
Xvfb :0 -screen 0 1024x576x24 -nolisten tcp -ac -extension MIT-SHM -noreset &
xpid=$!
# Use a real PulseAudio daemon with a null sink, rather than suppressing mpv audio.
runuser -u lab -- env XDG_RUNTIME_DIR=/tmp/pulse-lab pulseaudio -n --daemonize=no --exit-idle-time=-1 --load="module-null-sink sink_name=lab" --load="module-native-protocol-unix socket=/session/pulse auth-anonymous=1" &
apid=$!
trap 'kill "$xpid" "$apid" 2>/dev/null || true; exit 0' TERM INT
while kill -0 "$xpid" && kill -0 "$apid"; do sleep 1; done
exit 1
