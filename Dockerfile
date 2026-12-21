# Three stages: compile the pinned Kubo plugin, build/test the two web bundles, then assemble the unprivileged runtime image.
# Build the native libp2p extension into Kubo itself.
FROM golang:1.26-trixie AS ipfs-build
RUN git clone --depth 1 --branch v0.40.0 https://github.com/ipfs/kubo.git /src
WORKDIR /src
COPY server/relay_plugin.go plugin/loader/rt2_network.go
RUN CGO_ENABLED=0 go build -trimpath -o /out/ipfs ./cmd/ipfs

# Install pinned dependencies and upstream UI sources, then run unit tests.
FROM node:22-trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates gcc libc6-dev libnfs-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json upstream-revision.txt ./
COPY scripts/upstream.mjs scripts/
RUN npm install --no-audit --no-fund && npm run upstream
RUN apt-get update && apt-get install -y --no-install-recommends python3 ffmpeg libssl-dev && rm -rf /var/lib/apt/lists/*
COPY index.html upload.html vite.config.js ./
COPY web web
COPY server server
COPY test test
RUN cc -O2 -Wall -o /tmp/rt2-nfs server/nfs-client.c -lnfs -lcrypto
RUN npm test && npm run build && npm prune --omit=dev
# Runtime includes mpv, rclone, ffmpeg, networking and discovery tools.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends mpv ffmpeg rclone libnfs-utils curl python3 python3-zeroconf python3-miniupnpc fonts-dejavu-core iproute2 wayland-utils x11-xserver-utils ca-certificates libgl1-mesa-dri mesa-va-drivers intel-media-va-driver i965-va-driver libpulse0 iproute2 && rm -rf /var/lib/apt/lists/*
# A pinned official Unix release provides the immutable fallback, including EJS.
# The application updates a separate copy on its writable data volume.
ARG YTDLP_VERSION=2026.12.12
RUN mkdir -p /opt/yt-dlp \
    && cd /opt/yt-dlp \
    && curl --fail --silent --show-error --location --retry 3 "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp" -o yt-dlp \
    && curl --fail --silent --show-error --location --retry 3 "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/SHA2-256SUMS" -o SHA2-256SUMS \
    && grep -E ' [ *]?yt-dlp$' SHA2-256SUMS | sha256sum -c - \
    && chmod 755 yt-dlp \
    && ./yt-dlp --version \
    && rm SHA2-256SUMS
COPY server/yt-dlp.sh /usr/local/bin/yt-dlp
RUN chmod 755 /usr/local/bin/yt-dlp
WORKDIR /app
COPY --from=ipfs-build /out/ipfs /usr/local/bin/ipfs
COPY --from=build /tmp/rt2-nfs /usr/local/bin/rt2-nfs
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3-samba && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/server server
# Bundled silent background for mpv's optional intermission overlay.
RUN ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=black:s=1280x720 -frames:v 1 -threads 1 -y /app/server/intermission.png
COPY --from=build /app/dist dist
COPY --from=build /app/dist-upload dist-upload
RUN mkdir -p /data /media/replicas /run/rt-session /run/rt-discovery /run/rt-storage /run/rt-update /tmp/.X11-unix && chown node:node /data /media /media/replicas /run/rt-session /run/rt-discovery /run/rt-storage && chmod 1777 /tmp/.X11-unix /run/rt-update
ENV NODE_ENV=production
# Default UID/GID 1000; only the Compose bandwidth helper gets network privileges.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node","server/main.mjs"]
