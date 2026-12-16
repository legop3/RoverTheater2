# Three stages: compile the pinned Kubo plugin, build/test the two web bundles, then assemble the unprivileged runtime image.
# Build the native libp2p extension into Kubo itself.
FROM golang:1.26-trixie AS ipfs-build
RUN git clone --depth 1 --branch v0.40.0 https://github.com/ipfs/kubo.git /src
WORKDIR /src
COPY server/relay_plugin.go plugin/loader/rt2_network.go
RUN CGO_ENABLED=0 go build -trimpath -o /out/ipfs ./cmd/ipfs

# Install pinned dependencies and upstream UI sources, then run unit tests.
FROM node:22-trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json upstream-revision.txt ./
COPY scripts/upstream.mjs scripts/
RUN npm install --no-audit --no-fund && npm run upstream
COPY index.html upload.html vite.config.js ./
COPY web web
COPY server server
COPY test test
RUN npm test && npm run build && npm prune --omit=dev
# Runtime includes mpv, rclone, ffmpeg, networking and discovery tools.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends mpv ffmpeg rclone python3 python3-venv python3-zeroconf python3-miniupnpc fonts-dejavu-core iproute2 wayland-utils x11-xserver-utils ca-certificates libgl1-mesa-dri mesa-va-drivers libpulse0 iproute2 && rm -rf /var/lib/apt/lists/*
# YouTube changes independently of Debian's release cycle. Use the upstream
# release and matching EJS solver package, with the Node 22 runtime already
# present in this image. Both mpv and the group resolver use this executable.
ARG YTDLP_VERSION=2026.12.12
RUN python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YTDLP_VERSION}" \
    && printf '%s\n' '#!/bin/sh' 'exec /opt/yt-dlp/bin/yt-dlp --js-runtimes node "$@"' > /usr/local/bin/yt-dlp \
    && chmod 755 /usr/local/bin/yt-dlp \
    && yt-dlp --version \
    && /opt/yt-dlp/bin/python -c 'import yt_dlp_ejs'
WORKDIR /app
COPY --from=ipfs-build /out/ipfs /usr/local/bin/ipfs
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/server server
# Bundled silent background for mpv's optional intermission overlay.
RUN ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=black:s=1280x720 -frames:v 1 -threads 1 -y /app/server/intermission.png
COPY --from=build /app/dist dist
COPY --from=build /app/dist-upload dist-upload
RUN mkdir -p /data /media/replicas /run/rt-session /run/rt-discovery /tmp/.X11-unix && chown node:node /data /media /media/replicas /run/rt-session /run/rt-discovery && chmod 1777 /tmp/.X11-unix
ENV NODE_ENV=production
# Default UID/GID 1000; only the Compose bandwidth helper gets network privileges.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node","server/main.mjs"]
