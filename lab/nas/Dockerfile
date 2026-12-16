FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends samba && rm -rf /var/lib/apt/lists/* && mkdir -p /share/Movies && printf 'test-media-bytes' >/share/Movies/test.mp4 && chmod -R a+rX /share
COPY smb.conf /etc/samba/smb.conf
CMD ["smbd","--foreground","--no-process-group","--configfile=/etc/samba/smb.conf"]
