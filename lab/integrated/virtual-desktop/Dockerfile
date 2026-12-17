# Test-only X11 and PulseAudio sinks. Never mount a real host desktop.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends xvfb x11-utils pulseaudio pulseaudio-utils passwd util-linux && rm -rf /var/lib/apt/lists/* && useradd -u 1000 -m lab
COPY start.sh /usr/local/bin/lab-desktop
CMD ["/bin/sh", "/usr/local/bin/lab-desktop"]
