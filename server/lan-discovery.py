"""Unprivileged LAN-only WS-Discovery + DNS-SD client and the host's LAN
addresses. No public listener."""

import ipaddress
import json
import socket
import subprocess
import time
import urllib.request
import uuid
from pathlib import Path
from zeroconf import Zeroconf, ServiceBrowser, ServiceListener, IPVersion

DEST = Path("/run/rt-discovery/servers.json")


URL = "http://127.0.0.1:8080/api/setup/lan-request"


# The storage adapters say which DNS-SD service types to browse for and which
# kind of storage each is; WS-Discovery answers belong to one adapter.
def adapters():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(URL, timeout=3) as response:
        data = json.loads(response.read(65536))["services"]
    services, ws = data["services"], data["wsDiscovery"]
    if (
        not isinstance(services, dict)
        or len(services) > 64
        or not all(
            isinstance(k, str) and k.endswith("._tcp.local.") and isinstance(v, str)
            for k, v in services.items()
        )
    ):
        raise ValueError("Invalid discovery service list")
    if not isinstance(ws, list) or len(ws) > 1 or not all(isinstance(v, str) for v in ws):
        raise ValueError("Invalid WS-Discovery adapter")
    return services, (ws[0] if ws else None)


# Track advertised file services by DNS-SD identity and IPv4 address.
class Listener(ServiceListener):
    def __init__(self, services):
        self.hosts = {}
        self.services = services

    # Resolve an advertised service and retain its current address and protocol.
    def add_service(self, z, kind, name):
        info = z.get_service_info(kind, name, timeout=1000)
        if info:
            for a in info.parsed_addresses(IPVersion.V4Only):
                self.hosts[(kind, name, a)] = {
                    "host": a,
                    "name": info.server.rstrip("."),
                    "protocol": self.services[kind],
                    "service": kind,
                    "port": info.port,
                    "path": info.properties.get(b"path", b"").decode("utf-8", "replace"),
                }

    update_service = add_service

    # Remove all cached addresses for a withdrawn service.
    def remove_service(self, z, kind, name):
        for k in list(self.hosts):
            if k[:2] == (kind, name):
                self.hosts.pop(k, None)


# Send one hop WS-Discovery probes from each multicast-capable IPv4 interface and accept matching replies.
def probe(protocol):
    probe_id = str(uuid.uuid4())
    message = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" '
        'xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" '
        'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" '
        'xmlns:dp0="http://schemas.xmlsoap.org/ws/2006/02/devprof">'
        "<s:Header><a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>"
        "<a:MessageID>urn:uuid:" + probe_id + "</a:MessageID>"
        "<a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To></s:Header>"
        "<s:Body><d:Probe><d:Types>dp0:Device</d:Types></d:Probe></s:Body></s:Envelope>"
    ).encode()
    found = {}
    interfaces = json.loads(subprocess.check_output(["ip", "-j", "-4", "addr", "show", "up"]))
    for iface in interfaces:
        if iface["ifname"] == "lo" or "MULTICAST" not in iface.get("flags", []):
            continue
        for addr in iface.get("addr_info", []):
            if addr.get("family") != "inet":
                continue
            local = addr["local"]
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                    s.bind((local, 0))
                    s.setsockopt(
                        socket.IPPROTO_IP,
                        socket.IP_MULTICAST_IF,
                        socket.inet_aton(local),
                    )
                    s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
                    s.settimeout(0.3)
                    s.sendto(message, ("239.255.255.250", 3702))
                    end = time.monotonic() + 1.5
                    while time.monotonic() < end:
                        try:
                            data, peer = s.recvfrom(65535)
                        except socket.timeout:
                            continue
                        if (
                            b"ProbeMatch" in data
                            and probe_id.encode() in data
                            and ipaddress.ip_address(peer[0]).version == 4
                        ):
                            found[peer[0]] = {
                                "host": peer[0],
                                "name": peer[0],
                                "protocol": protocol,
                            }
            except OSError:
                continue
    return found


# The host's LAN IPv4 addresses, which other installations on this LAN dial
# first (PLAN.md 1.4 Sharing item 4). This container sees the host network;
# the theater's bridged namespace does not. Container bridges are skipped. The
# default route's address comes first.
LAN = tuple(
    map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"))
)
BRIDGES = ("docker", "br-", "veth", "virbr", "cni", "podman")


def lan_addresses():
    found = []
    for iface in json.loads(
        subprocess.check_output(["ip", "-j", "-4", "addr", "show", "up"], timeout=3)
    ):
        if iface["ifname"] == "lo" or iface["ifname"].startswith(BRIDGES):
            continue
        for addr in iface.get("addr_info", []):
            ip = ipaddress.IPv4Address(addr["local"])
            if any(ip in net for net in LAN):
                found.append(str(ip))
    try:
        route = json.loads(
            subprocess.check_output(["ip", "-j", "route", "get", "1.1.1.1"], timeout=3)
        )
        source = route[0].get("prefsrc")
        if source in found:
            found.remove(source)
            found.insert(0, source)
    except (subprocess.SubprocessError, OSError, ValueError, IndexError):
        pass
    return found[:4]


# Combine continuous DNS-SD announcements with periodic WS-Discovery results.
z = Zeroconf(ip_version=IPVersion.V4Only)
listener, browsers, browsing = None, [], None
# Publish a bounded list of discovered servers, keeping errors visible to the operator.
while True:
    try:
        services, ws_protocol = adapters()
        if services != browsing:
            for b in browsers:
                b.cancel()
            listener = Listener(services)
            browsers = [ServiceBrowser(z, kind, listener) for kind in services]
            browsing = services
        hosts = {}
        if ws_protocol:
            # WS-Discovery finds every Windows device; keep those sharing
            # files, which accept TCP 445.
            for x in list(probe(ws_protocol).values())[:128]:
                try:
                    with socket.create_connection((x["host"], 445), timeout=0.4):
                        hosts[(x["host"], x["protocol"], 445)] = x
                except OSError:
                    continue
        hosts.update(
            {(x["host"], x["protocol"], x.get("port")): x for x in list(listener.hosts.values())}
        )
        result = {
            "updated": int(time.time() * 1000),
            "servers": sorted(list(hosts.values())[:128], key=lambda x: x["name"]),
            "error": None,
        }
    except Exception as e:
        result = {"updated": int(time.time() * 1000), "servers": [], "error": str(e)}
    try:
        result["addresses"] = lan_addresses()
    except (subprocess.SubprocessError, OSError, ValueError) as e:
        result["addresses"], result["error"] = [], result["error"] or str(e)
    tmp = DEST.with_suffix(".tmp")
    tmp.write_text(json.dumps(result))
    tmp.replace(DEST)
    time.sleep(20)
