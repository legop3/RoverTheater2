# Build the historical relay instrumentation into the exact Kubo revision tested by the lab.
FROM golang:1.26-trixie AS build
RUN git clone --depth 1 --branch v0.40.0 https://github.com/ipfs/kubo.git /src
WORKDIR /src
COPY relay_plugin.go plugin/loader/rt2_lab_relay.go
RUN CGO_ENABLED=0 go build -trimpath -o /out/ipfs ./cmd/ipfs
FROM ipfs/kubo:v0.40.0
COPY --from=build /out/ipfs /usr/local/bin/ipfs
COPY --chmod=755 kubo-init.sh /container-init.d/10-lab.sh
