# Disposable router image for synthetic NAT networks; never used as a production router.
FROM alpine:3.23
RUN apk add --no-cache iproute2 iptables conntrack-tools curl
COPY router.sh /lab/router.sh
