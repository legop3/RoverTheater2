"""Discover and lease only this installation's published libp2p ports.
No external IP lookup service, public listener or router administrator login.
"""

import ipaddress
import json
import socket
import struct
import subprocess
import time
import urllib.request
from pathlib import Path

PORTS = set(range(4001, 4009))
LEASE = 180
DEST = Path("/run/rt-discovery/connectivity.json")
URL = "http://127.0.0.1:8080/api/setup/connectivity-request"


# Only globally routable IPv4 addresses are usable as public endpoint candidates.
def public_ipv4(value):
    try:
        ip = ipaddress.IPv4Address(value)
        return ip.is_global and not ip.is_multicast and not ip.is_reserved
    except ValueError:
        return False


# Read the bounded local management request; only active peer transport ports are permitted.
def request():
    # Never use a configured HTTP proxy to access the local application.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(URL, timeout=3) as response:
        x = json.loads(response.read(4096))
    if not isinstance(x, dict) or x.get("enabled") is not True:
        return []
    ports = x.get("ports")
    if not isinstance(ports, list) or any(
        type(p) is not int or p not in PORTS for p in ports
    ):
        raise ValueError("Invalid connectivity request")
    return sorted(set(ports))


# Find the default IPv4 gateway and source address without contacting a public service.
def route():
    rows = json.loads(
        subprocess.check_output(
            ["ip", "-j", "-4", "route", "get", "1.1.1.1"], timeout=3
        )
    )
    # ip route get is a local route lookup; it sends no network traffic.
    row = rows[0]
    return row.get("gateway"), row.get("prefsrc") or row.get("src")


# Perform a bounded NAT-PMP UDP exchange and validate response opcode, length and status.
def pmp_exchange(gateway, packet, opcode, size, exchange=None):
    if exchange is not None:
        result = exchange(packet)
    else:
        result = None
        # Connected UDP socket checks the source of the response.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect((gateway, 5351))
            for timeout in (0.3, 0.6, 1.2):
                sock.settimeout(timeout)
                sock.send(packet)
                try:
                    result = sock.recv(64)
                    break
                except socket.timeout:
                    pass
        if result is None:
            raise OSError("NAT-PMP unavailable")
    if len(result) != size or result[:2] != bytes((0, opcode + 128)):
        raise ValueError("Invalid NAT-PMP response")
    status = struct.unpack_from("!H", result, 2)[0]
    if status:
        raise OSError("NAT-PMP result " + str(status))
    return result


# Query the gateway's reported external IPv4 address.
def pmp_public(gateway, exchange=None):
    result = pmp_exchange(gateway, b"\0\0", 0, 12, exchange)
    return socket.inet_ntoa(result[8:12])


# Request a short TCP or UDP mapping on the same external port; reject a different port or zero lease.
def pmp_map(gateway, port, exchange=None, lifetime=LEASE, protocol="TCP"):
    opcode = {"TCP": 2, "UDP": 1}[protocol]
    packet = struct.pack("!BBHHHI", 0, opcode, 0, port, port, lifetime)
    result = pmp_exchange(gateway, packet, opcode, 16, exchange)
    internal, external, duration = struct.unpack_from("!HHI", result, 8)
    if internal != port:
        raise ValueError("Unexpected internal port")
    if external != port or duration <= 0:
        raise OSError("Router did not grant the requested port")
    return min(duration, lifetime)


# Map or renew our own port only. Never replace another host's mapping.
def upnp_map(client, host, port, protocol="TCP"):
    desc = "RoverTheater2 automatic media"
    previous = client.getspecificportmapping(port, protocol)
    if previous:
        endpoint = previous[0]
        if not isinstance(endpoint, (tuple, list)) or tuple(endpoint) != (host, port):
            raise OSError("Port is already used by another device")
        # Respect an existing manual mapping. Only renew leases we own.
        if len(previous) < 2 or previous[1] != desc:
            return LEASE
    if not client.addportmapping(port, protocol, host, port, desc, "", LEASE):
        raise OSError("Router refused temporary UPnP mapping")
    current = client.getspecificportmapping(port, protocol)
    if not current or tuple(current[0]) != (host, port):
        raise OSError("UPnP mapping could not be verified")
    return LEASE


# Try UPnP first, then NAT-PMP for missing transports; report partial success and possible double NAT.
def discover_mapping(ports):
    gateway, host = route()
    if host and public_ipv4(host):
        return {
            "method": "Public IPv4",
            "address": host,
            "lanAddress": host,
            "ports": ports,
            "tcpPorts": ports,
            "udpPorts": ports,
            "lifetime": 60,
            "error": None,
        }
    if not gateway or not host:
        raise OSError("No IPv4 default gateway")
    errors, methods, durations = [], [], []
    private_wan = False
    address = None
    mapped = {"TCP": [], "UDP": []}
    try:
        import miniupnpc

        u = miniupnpc.UPnP()
        u.discoverdelay = 500
        u.multicastif = host
        if not u.discover():
            raise OSError("No UPnP gateway found")
        u.selectigd()
        if u.lanaddr != host:
            raise OSError("UPnP gateway does not match default route")
        ip = u.externalipaddress()
        if not public_ipv4(ip):
            private_wan = True
            raise OSError("UPnP gateway has a non-public WAN address")
        address = ip
        methods.append("UPnP")
        for protocol in mapped:
            for port in ports:
                try:
                    durations.append(upnp_map(u, host, port, protocol))
                    mapped[protocol].append(port)
                except Exception as exc:
                    errors.append(str(exc))
    except Exception as exc:
        errors.append(str(exc))
    if any(len(v) < len(ports) for v in mapped.values()):
        try:
            ip = pmp_public(gateway)
            if not public_ipv4(ip):
                private_wan = True
                raise OSError("NAT-PMP gateway has a non-public WAN address")
            if address and address != ip:
                raise OSError("Router public addresses disagree")
            address = ip
            methods.append("NAT-PMP")
            for protocol in mapped:
                for port in ports:
                    if port in mapped[protocol]:
                        continue
                    try:
                        durations.append(pmp_map(gateway, port, protocol=protocol))
                        mapped[protocol].append(port)
                    except Exception as exc:
                        errors.append(str(exc))
        except Exception as exc:
            errors.append(str(exc))
    complete = all(len(v) == len(ports) for v in mapped.values())
    error = (
        None
        if complete
        else (
            "Router has a non-public WAN address (possible CGNAT or double NAT)."
            if private_wan and not address
            else "Some peer ports could not be mapped automatically. Manual forwarding is recommended."
        )
    )
    return {
        "method": " / ".join(methods) or None,
        "address": address,
        "lanAddress": host,
        "ports": sorted(mapped["TCP"]),
        "tcpPorts": sorted(mapped["TCP"]),
        "udpPorts": sorted(mapped["UDP"]),
        "lifetime": min(durations or [30]),
        "privateWAN": private_wan and not address,
        "error": error,
        "detail": "; ".join(errors)[-1000:],
    }


# Atomically publish timestamped mapping observations for the storage process.
def publish(data):
    stamp = int(time.time() * 1000)
    result = dict(data, updated=stamp, expires=stamp + data.get("lifetime", 30) * 1000)
    tmp = DEST.with_suffix(".tmp")
    tmp.write_text(json.dumps(result))
    tmp.replace(DEST)


# Refresh leases before expiry; stop requesting them when the application leaves the shared library.
def run():
    last = None
    retry = 0
    while True:
        try:
            ports = request()
        except Exception:
            ports = []
        now = time.monotonic()
        if ports != last or now >= retry:
            try:
                if ports:
                    result = discover_mapping(ports)
                else:
                    result = {
                        "method": None,
                        "address": None,
                        "ports": [],
                        "lifetime": 30,
                        "error": None,
                    }
                publish(result)
                retry = now + max(5, min(45, result.get("lifetime", 30) / 3))
            except Exception as exc:
                publish(
                    {
                        "method": None,
                        "address": None,
                        "ports": [],
                        "lifetime": 30,
                        "error": str(exc),
                    }
                )
                retry = now + 30
            last = ports
        # Stop refreshing the short leases when sharing stops. Never remove
        # someone else's existing static port forwarding rules.
        time.sleep(5)
