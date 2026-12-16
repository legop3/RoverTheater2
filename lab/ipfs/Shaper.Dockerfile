# Minimal test-only traffic-shaping helper for the early IPFS experiment.
FROM alpine:3.23
RUN apk add --no-cache iproute2
