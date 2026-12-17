"""Unprivileged LAN-only WS-Discovery + DNS-SD client. No public listener."""

import ipaddress
import json
import socket
import subprocess
import time
import uuid
import threading
from importlib import import_module
from pathlib import Path
from zeroconf import Zeroconf, ServiceBrowser, ServiceListener, IPVersion

DEST = Path("/run/rt-discovery/servers.json")


# Track advertised file services by DNS-SD identity and IPv4 address.
PROTOCOLS = {
    '_smb._tcp.local.': 'SMB', '_nfs._tcp.local.': 'NFS',
    '_sftp-ssh._tcp.local.': 'SFTP', '_ssh._tcp.local.': 'SFTP',
    '_webdav._tcp.local.': 'WebDAV', '_webdavs._tcp.local.': 'WebDAVS',
    '_ftp._tcp.local.': 'FTP', '_ftps._tcp.local.': 'FTPS',
    '_s3._tcp.local.': 'S3',
}
class Listener(ServiceListener):
    def __init__(self):
        self.hosts = {}

    # Resolve an advertised service and retain its current address and protocol.
    def add_service(self, z, kind, name):
        info = z.get_service_info(kind, name, timeout=1000)
        if info:
            for a in info.parsed_addresses(IPVersion.V4Only):
                self.hosts[(kind, name, a)] = {
                    "host": a,
                    "name": info.server.rstrip("."),
                    "protocol": PROTOCOLS[kind],
                    "port": info.port,
                    "path": info.properties.get(b'path', b'').decode('utf-8', 'replace'),
                }

    update_service = add_service

    # Remove all cached addresses for a withdrawn service.
    def remove_service(self, z, kind, name):
        for k in list(self.hosts):
            if k[:2] == (kind, name):
                self.hosts.pop(k, None)


# Send one hop WS-Discovery probes from each multicast-capable IPv4 interface and accept matching replies.
def probe():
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
    interfaces = json.loads(
        subprocess.check_output(["ip", "-j", "-4", "addr", "show", "up"])
    )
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
                                "protocol": "SMB",
                            }
            except OSError:
                continue
    return found


# Run router lease maintenance independently of the NAS discovery loop.
threading.Thread(target=import_module("router-mapping").run, daemon=True).start()
# Storage peer discovery uses the host LAN rather than the application's
# bridged namespace, where multicast cannot reach other physical computers.
threading.Thread(target=import_module("theater-lan").run, daemon=True).start()

# Combine continuous DNS-SD announcements with periodic WS-Discovery results.
listener = Listener()
z = Zeroconf(ip_version=IPVersion.V4Only)
browsers = [
    ServiceBrowser(z, kind, listener)
    for kind in PROTOCOLS
]
# Publish a bounded list of discovered servers, keeping errors visible to the operator.
while True:
    try:
        hosts = {(x["host"], x["protocol"], 445): x for x in probe().values()}
        hosts.update(
            {(x["host"], x["protocol"], x.get("port")): x for x in list(listener.hosts.values())}
        )
        # Only advertise SMB candidates that actually accept TCP/445.
        servers = []
        for x in list(hosts.values())[:128]:
            if x["protocol"] == "SMB":
                try:
                    with socket.create_connection((x["host"], 445), timeout=0.4):
                        pass
                except OSError:
                    continue
            servers.append(x)
        result = {
            "updated": int(time.time() * 1000),
            "servers": sorted(servers, key=lambda x: x["name"]),
            "error": None,
        }
    except Exception as e:
        result = {"updated": int(time.time() * 1000), "servers": [], "error": str(e)}
    tmp = DEST.with_suffix(".tmp")
    tmp.write_text(json.dumps(result))
    tmp.replace(DEST)
    time.sleep(20)
