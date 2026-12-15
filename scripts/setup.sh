#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-auto}"
if [[ "$mode" == auto ]]; then
 if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then mode=wayland
 elif [[ -n "${DISPLAY:-}" ]]; then mode=x11
 else mode=headless; fi
fi
[[ "$mode" == wayland || "$mode" == x11 || "$mode" == headless ]] || { echo 'Usage: bash scripts/setup.sh [wayland|x11|headless]'; exit 1; }
mkdir -p data media
runtime="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
pulse="$runtime/pulse/native"
tmp=$(mktemp .env.XXXXXX)
trap 'rm -f "$tmp"' EXIT
printf 'RT_UID=%s\nRT_GID=%s\n' "$(id -u)" "$(id -g)" >"$tmp"
if [[ "$mode" != headless ]]; then
 [[ -S "$pulse" ]] || { echo "Missing audio socket: $pulse"; exit 1; }
 printf 'RT_PULSE_SOCKET=%s\n' "$pulse" >>"$tmp"
fi
if [[ "$mode" == wayland ]]; then
 socket="${WAYLAND_DISPLAY:?Run from Wayland session}"
 [[ "$socket" == /* ]] || socket="$runtime/$socket"
 [[ -S "$socket" ]] || { echo "Missing Wayland socket: $socket"; exit 1; }
 printf 'RT_WAYLAND_SOCKET=%s\n' "$socket" >>"$tmp"
elif [[ "$mode" == x11 ]]; then
 auth="${XAUTHORITY:-$HOME/.Xauthority}"
 [[ -f "$auth" ]] || { echo "Missing Xauthority: $auth"; exit 1; }
 printf 'RT_DISPLAY=%s\nRT_XAUTHORITY=%s\n' "${DISPLAY:?Run from X11 session}" "$auth" >>"$tmp"
fi
if [[ -e /dev/dri/renderD128 ]]; then printf 'RT_RENDER_DEVICE=/dev/dri/renderD128\nRT_RENDER_GID=%s\n' "$(stat -c %g /dev/dri/renderD128)" >>"$tmp"; fi
if [[ -e .env ]]; then echo 'Existing .env preserved; detected settings:';cat "$tmp";else mv "$tmp" .env;fi
echo 'Set RT_MEDIA_DIR in .env to the existing mounted media directory, if desired.'
if [[ "$mode" == headless ]]; then echo 'docker compose up -d';else echo "docker compose -f compose.yaml -f compose.$mode.yaml up -d";fi
