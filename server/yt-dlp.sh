#!/bin/sh
# The theater and the mpv it starts see the same data volume.
# Resolve on every invocation; a running extractor keeps its old executable.
managed="${RT2_YTDLP_DIR:-/data/tools/yt-dlp}/current"
ytdlp=/opt/yt-dlp/yt-dlp
[ -x "$managed" ] && ytdlp="$managed"
case " $* " in
*" -J "* | *" --dump-single-json "*)
    # YouTube refuses a stream (HTTP 403) until the ad it attached would have
    # played; yt-dlp marks the time in available_at and waits for it when it
    # downloads. mpv opens the streams as soon as it reads this JSON, so wait here.
    out=$(mktemp)
    "$ytdlp" --js-runtimes node "$@" >"$out"
    status=$?
    node -e '
      const fs = require("fs"), s = fs.readFileSync(process.argv[1], "utf8");
      let j = null;
      try { j = JSON.parse(s); } catch {}
      j = j || {};
      const at = Math.max(0, j.available_at || 0, ...(j.requested_formats || []).map((f) => f.available_at || 0));
      setTimeout(() => process.stdout.write(s), Math.min(60000, Math.max(0, at * 1000 - Date.now() + 500)));
    ' "$out"
    rm -f "$out"
    exit $status
    ;;
esac
exec "$ytdlp" --js-runtimes node "$@"
