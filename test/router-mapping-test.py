# Unit tests for automatic router mapping. Fake UPnP and NAT-PMP exchanges avoid changing a real router during CI.

import importlib.util
import pathlib
import struct
import unittest

spec = importlib.util.spec_from_file_location(
    "router", pathlib.Path(__file__).resolve().parents[1] / "server/router-mapping.py"
)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


# In-memory test double for existing port mappings and requested leases.
class FakeUPnP:
    def __init__(self, prior=None):
        self.prior = prior
        self.calls = []

    def getspecificportmapping(self, port, protocol):
        return self.prior

    def addportmapping(self, port, protocol, host, internal, desc, remote, lifetime):
        self.calls.append((port, protocol, host, internal, lifetime))
        self.prior = ((host, internal), desc, "1", str(lifetime))
        return True


class TestMapping(unittest.TestCase):
    # Check that mappings owned by other devices are preserved.
    def test_mapping_never_overwrites_other_devices(self):
        u = FakeUPnP((("192.168.1.5", 4001), "Other", "1", "0"))
        with self.assertRaises(OSError):
            m.upnp_map(u, "192.168.1.4", 4001)
        self.assertEqual(u.calls, [])
        u = FakeUPnP((("192.168.1.4", 4001), "Manual", "1", "0"))
        m.upnp_map(u, "192.168.1.4", 4001)
        self.assertEqual(u.calls, [])
        u = FakeUPnP()
        m.upnp_map(u, "192.168.1.4", 4001)
        self.assertEqual(u.calls, [(4001, "TCP", "192.168.1.4", 4001, m.LEASE)])

    # Verify binary NAT-PMP request and response fields.
    def test_nat_pmp_packets(self):
        def exchange(packet):
            if packet == b"\0\0":
                return struct.pack("!BBHI4B", 0, 128, 0, 1, 8, 8, 8, 8)
            self.assertEqual(
                struct.unpack("!BBHHHI", packet), (0, 2, 0, 4001, 4001, m.LEASE)
            )
            return struct.pack("!BBHIHHI", 0, 130, 0, 1, 4001, 4001, 120)

        self.assertEqual(m.pmp_public("192.168.1.1", exchange), "8.8.8.8")
        self.assertEqual(m.pmp_map("192.168.1.1", 4001, exchange), 120)
        with self.assertRaises(OSError):
            m.pmp_map(
                "192.168.1.1",
                4001,
                lambda _: struct.pack("!BBHIHHI", 0, 130, 0, 1, 4001, 4999, 120),
            )

    # Exercise UDP mapping independently of TCP.
    def test_udp_mapping(self):
        def exchange(packet):
            self.assertEqual(
                struct.unpack("!BBHHHI", packet), (0, 1, 0, 4001, 4001, m.LEASE)
            )
            return struct.pack("!BBHIHHI", 0, 129, 0, 1, 4001, 4001, 90)

        self.assertEqual(m.pmp_map("192.168.1.1", 4001, exchange, protocol="UDP"), 90)
        u = FakeUPnP()
        m.upnp_map(u, "192.168.1.4", 4001, "UDP")
        self.assertEqual(u.calls, [(4001, "UDP", "192.168.1.4", 4001, m.LEASE)])
        u = FakeUPnP((("192.168.1.5", 4001), "Other", "1", "0"))
        with self.assertRaises(OSError):
            m.upnp_map(u, "192.168.1.4", 4001, "UDP")
        self.assertEqual(u.calls, [])

    # Reject private and special-use addresses as public endpoints.
    def test_public_addresses(self):
        for ip in [
            "100.64.1.1",
            "192.168.1.1",
            "127.0.0.1",
            "203.0.113.1",
            "224.0.0.1",
        ]:
            self.assertFalse(m.public_ipv4(ip))
        self.assertTrue(m.public_ipv4("8.8.8.8"))


if __name__ == "__main__":
    unittest.main()
