# Test-only userspace NFSv3, FTP and SFTP servers for the mounts lab stage.
# Nothing is added to the production image.
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential flex bison pkg-config libtirpc-dev rpcsvc-proto curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL --retry 3 https://github.com/unfs3/unfs3/releases/download/unfs3-0.11.0/unfs3-0.11.0.tar.gz | tar xz --strip-components=1 && ./configure && make -j2
FROM debian:trixie-slim
# unfsd runs as root so it can act as the client's user; the kernel client
# writes as the theater's user, 1000, who owns the export.
RUN apt-get update && apt-get install -y --no-install-recommends libtirpc3t64 python3-pyftpdlib openssh-server rpcbind && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /tmp/fixture/Movies /tmp/ftp/Movies /run/sshd \
 && printf test-media-bytes >/tmp/fixture/Movies/test.mp4 && printf test-media-bytes >/tmp/ftp/Movies/test.mp4 \
 && chown -R 1000:1000 /tmp/fixture /tmp/ftp \
 && printf '/tmp/fixture 0.0.0.0/0(rw,no_root_squash,insecure)\n' >/tmp/exports \
 && useradd -m -u 1001 test && echo test:secret | chpasswd && mkdir -p /home/test/Movies \
 && printf test-media-bytes >/home/test/Movies/test.mp4 && chown -R test /home/test \
 && ssh-keygen -A && printf 'Port 2222\nPasswordAuthentication yes\nSubsystem sftp internal-sftp\n' >/etc/ssh/sshd_config.d/lab.conf
COPY --from=build /src/unfsd /usr/local/bin/unfsd
# rpcbind lets the picker list exports and the client find the ports.
CMD ["sh","-c","rpcbind -w; /usr/sbin/sshd; python3 -m pyftpdlib -i 0.0.0.0 -p 18884 -w -d /tmp/ftp -u test -P secret -r 18890-18899 & exec unfsd -d -t -n 2049 -m 2049 -e /tmp/exports"]
