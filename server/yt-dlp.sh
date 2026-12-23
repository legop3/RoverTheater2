#!/bin/sh
# The theater and the mpv it starts see the same data volume.
# Resolve on every invocation; a running extractor keeps its old executable.
managed="${RT2_YTDLP_DIR:-/data/tools/yt-dlp}/current"
if [ -x "$managed" ]; then
    exec "$managed" --js-runtimes node "$@"
fi
exec /opt/yt-dlp/yt-dlp --js-runtimes node "$@"
