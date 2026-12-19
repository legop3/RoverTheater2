# Test-only userspace NFSv3 server. Nothing is added to the production image.
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential flex bison pkg-config libtirpc-dev rpcsvc-proto curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL --retry 3 https://github.com/unfs3/unfs3/releases/download/unfs3-0.11.0/unfs3-0.11.0.tar.gz | tar xz --strip-components=1 && ./configure && make -j2
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends libtirpc3t64 && rm -rf /var/lib/apt/lists/* && mkdir -p /tmp/fixture/Movies /tmp/fixture/Cache && printf test-media-bytes >/tmp/fixture/Movies/test.mp4 && chown -R 1000:1000 /tmp/fixture && printf '/tmp/fixture 127.0.0.1(rw)\n' >/tmp/exports
COPY --from=build /src/unfsd /usr/local/bin/unfsd
USER 1000:1000
CMD ["unfsd","-d","-s","-p","-t","-l","127.0.0.1","-n","18882","-m","18882","-e","/tmp/exports","-i","/tmp/unfsd.pid"]
