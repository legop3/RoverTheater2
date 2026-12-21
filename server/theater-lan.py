"""Link-local rendezvous for the storage swarm, using the host discovery worker.

The operator API supplies only running repository identities and published swarm
ports. DNS-SD stays on the LAN; private addresses never travel through MRR.
The application still requires live MRR presence and libp2p authenticates the
peer ID when dialing. No new listener, router mapping or application settings.
"""

import hashlib
import ipaddress
import json
import re
import socket
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

from zeroconf import IPVersion, ServiceBrowser, ServiceInfo, ServiceListener, Zeroconf

TYPE = "_rt2-storage._tcp.local."
DEST = Path("/run/rt-discovery/theater-peers.json")
URL = "http://127.0.0.1:8080/api/setup/lan-request"
PEER = re.compile(r"^(12D3KooW|Qm)[a-zA-Z0-9]{30,65}$")
PORTS = (4001,)
MAX_PEERS = 256
LAN_RANGES = tuple(map(ipaddress.IPv4Network, (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
    "169.254.0.0/16",
)))


def valid_peer(value):
    return isinstance(value, str) and PEER.fullmatch(value) is not None


def lan_ip(value):
    try:
        ip = ipaddress.IPv4Address(value)
        return ip if any(ip in block for block in LAN_RANGES) else None
    except (ValueError, TypeError):
        return None


def interfaces():
    # No default route is necessary for two machines on an isolated LAN.
    rows = json.loads(subprocess.check_output(
        ["ip", "-j", "-4", "addr", "show", "up"], timeout=3))
    result = set()
    for iface in rows:
        if iface["ifname"] == "lo" or "MULTICAST" not in iface.get("flags", []):
            continue
        for addr in iface.get("addr_info", []):
            if lan_ip(addr.get("local")):
                result.add(ipaddress.IPv4Interface(
                    f'{addr["local"]}/{addr["prefixlen"]}'))
    return sorted(result, key=str)


def request():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(URL, timeout=3) as response:
        data = json.loads(response.read(4096))
    if data.get("lanEnabled") is not True:
        return False, {}
    peers = data.get("lanPeers")
    if not isinstance(peers, list) or len(peers) > len(PORTS):
        raise ValueError("Invalid LAN repository request")
    result = {}
    for entry in peers:
        peer, port = entry.get("peer"), entry.get("port")
        if not valid_peer(peer) or type(port) is not int or port not in PORTS:
            raise ValueError("Invalid LAN repository identity")
        result[peer] = port
    return True, result


class Listener(ServiceListener):
    def __init__(self):
        self.names = set()
        self.lock = threading.Lock()

    def add_service(self, z, kind, name):
        with self.lock:
            if len(self.names) < MAX_PEERS:
                self.names.add(name)

    update_service = add_service

    def remove_service(self, z, kind, name):
        with self.lock:
            self.names.discard(name)

    def snapshot(self, z, own, links):
        with self.lock:
            names = sorted(self.names)
        local = {i.ip for i in links}
        result = []
        for name in names:
            # Resolve from the current DNS-SD cache, not a persistent stale
            # address table. The browser withdraws expired service records.
            info = z.get_service_info(TYPE, name, timeout=100)
            if not info or info.port not in PORTS:
                continue
            raw_peer = info.properties.get(b"peer")
            if not isinstance(raw_peer, bytes):
                continue
            try:
                peer = raw_peer.decode("ascii")
            except UnicodeError:
                continue
            if not valid_peer(peer) or peer in own:
                continue
            addresses = []
            for value in info.parsed_addresses(IPVersion.V4Only):
                ip = lan_ip(value)
                if ip is not None and ip not in local and any(
                    ip in i.network and
                    (i.network.prefixlen >= 31 or ip not in
                     (i.network.network_address, i.network.broadcast_address))
                    for i in links
                ):
                    addresses.append(str(ip))
            for address in sorted(set(addresses))[:4]:
                result.append(dict(peer=peer, address=address, port=info.port))
        return result[:MAX_PEERS]


# The address of the default route's interface: what the operator forwards
# the port to. Docker bridges are LAN ranges too, so the route decides.
def lan_address(links):
    try:
        route = json.loads(subprocess.check_output(["ip", "-j", "route", "get", "1.1.1.1"], timeout=3))
        source = route[0].get("prefsrc")
        if any(str(i.ip) == source for i in links):
            return source
    except (subprocess.SubprocessError, OSError, ValueError, IndexError):
        pass
    return str(links[0].ip) if links else None


def publish(entries, error=None, links=()):
    tmp = DEST.with_suffix(".tmp")
    tmp.write_text(json.dumps(dict(updated=int(time.time() * 1000), peers=entries, error=error,
                                   lanAddress=lan_address(links))))
    tmp.replace(DEST)


class Rendezvous:
    def __init__(self, links):
        self.links = links
        self.services = {}
        self.listener = Listener()
        self.z = Zeroconf(interfaces=sorted({str(i.ip) for i in links}),
                          ip_version=IPVersion.V4Only)
        self.browser = ServiceBrowser(self.z, TYPE, self.listener)

    def reconcile(self, peers):
        for peer, info in list(self.services.items()):
            if peers.get(peer) != info.port:
                self.z.unregister_service(info)
                del self.services[peer]
        for peer, port in peers.items():
            if peer in self.services:
                continue
            # DNS labels are case-insensitive but peer IDs are not. Keep the
            # exact identity in TXT and use a stable DNS-safe name.
            label = "rt2-" + hashlib.sha256(peer.encode()).hexdigest()[:40]
            info = ServiceInfo(
                TYPE, label + "." + TYPE,
                addresses=[socket.inet_aton(str(i.ip)) for i in self.links],
                port=port, properties={b"peer": peer.encode("ascii")},
                server=label + ".local.", host_ttl=30, other_ttl=30,
            )
            self.z.register_service(info)
            self.services[peer] = info

    def close(self):
        try:
            self.browser.cancel()
            self.z.unregister_all_services()
        finally:
            self.z.close()


def run():
    session = None
    while True:
        try:
            enabled, peers = request()
            links = interfaces() if enabled else []
            if session and session.links != links:
                session.close()
                session = None
            if links:
                if not session:
                    session = Rendezvous(links)
                session.reconcile(peers)
                publish(session.listener.snapshot(session.z, peers, links), links=links)
            else:
                publish([])
        except Exception as exc:
            # A broken helper or expired snapshot must not affect WAN
            # discovery, storage or playback. Withdraw until recovered.
            if session:
                try:
                    session.close()
                except Exception:
                    pass
                session = None
            try:
                publish([], str(exc))
            except OSError:
                pass
        time.sleep(5)
