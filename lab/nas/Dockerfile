# Real Samba fixture for native SMB integration tests; the sample file contains fixed test bytes, not encoded video.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends samba && rm -rf /var/lib/apt/lists/* && mkdir -p /share/Movies && printf 'test-media-bytes' >/share/Movies/test.mp4 && chmod -R a+rX /share && mkdir -p /writable /submissions && chmod 0777 /writable /submissions
# The guest share is read-only and serves only the fixture directory.
COPY smb.conf /etc/samba/smb.conf
CMD ["smbd","--foreground","--no-process-group","--configfile=/etc/samba/smb.conf"]
