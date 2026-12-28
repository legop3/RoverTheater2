"""The Compose project: two MRR servers, routers, three installations and a viewer."""

import json
from pathlib import Path
from common import ADMIN, DIRECTORY, LAB, MRR, MRR_IMAGE, NODES, ROOMS, ROUTERS, VIEWER


def topology(args, directory):
    services, volumes = {}, {}

    def volume(name):
        volumes[name] = {}
        return name

    def mount(name, target, ro=False):
        return {"type": "volume", "source": name, "target": target, "read_only": ro}

    listing = json.dumps([{"url": url} for url in ROOMS.values()])
    services["directory"] = {
        "image": args.image,
        "networks": {"wan": {"ipv4_address": DIRECTORY}},
        # The inter-instance directory; a POST is an internet host that counts what it receives.
        "entrypoint": [
            "node",
            "-e",
            "require('http').createServer((q,s)=>{let n=0;q.on('data',c=>n+=c.length);"
            "q.on('end',()=>s.writeHead(200,{'Content-Type':'application/json'})"
            ".end(q.method==='POST'?String(n):process.env.LISTING))}).listen(8080)",
        ],
        "command": [],
        "environment": {"LISTING": listing},
        "healthcheck": {"disable": True},
    }
    for k, (ip, _) in MRR.items():
        services["mrr-" + k] = {
            "image": MRR_IMAGE,
            "networks": {"wan": {"ipv4_address": ip}},
            "volumes": [mount(volume("mrr-data-" + k), "/data")],
        }
    rooms = [
        {"url": ROOMS[k], "nickname": "Viewer " + k.upper(), "user": ADMIN[0], "password": ADMIN[1]}
        for k in ("a", "b")
    ]
    script = (LAB / "viewer.mjs").read_text().replace("$", "$$")
    services["viewer"] = {
        "image": args.image,
        "networks": {"wan": {"ipv4_address": VIEWER}},
        "entrypoint": ["node", "--input-type=module", "-e", script],
        "command": [],
        "environment": {"LAB_ROOMS": json.dumps(rooms)},
        "healthcheck": {"disable": True},
    }
    for k, (wan, lan, gateway, forward) in ROUTERS.items():
        services["router-" + k] = {
            "build": str(LAB / "router"),
            "cap_add": ["NET_ADMIN"],
            "sysctls": {"net.ipv4.ip_forward": "1"},
            "command": ["sh", "/lab/router.sh", k, lan, forward, wan],
            "networks": {"wan": {"ipv4_address": wan}, "lan-" + k: {"ipv4_address": gateway}},
        }
    for n, (k, address, _) in NODES.items():
        gateway = ROUTERS[k][2]
        services["home-" + n] = {
            "build": str(LAB / "router"),
            "cap_add": ["NET_ADMIN"],
            "depends_on": ["router-" + k],
            "command": [
                "sh",
                "-ec",
                "ip route replace 11.77.0.0/24 via " + gateway + "; exec sleep infinity",
            ],
            "networks": {"lan-" + k: {"ipv4_address": address}},
        }
        discovery = volume("discovery-" + n)
        theater = {
            "image": args.image,
            "init": True,
            "network_mode": "service:home-" + n,
            "depends_on": ["home-" + n],
            "command": ["node", "server/main.mjs"],
            "volumes": [
                mount(volume("data-" + n), "/data"),
                mount(volume("media-" + n), "/media"),
                mount(discovery, "/run/rt-discovery", True),
            ],
        }
        if args.desktop:
            # The real desktop, exactly as the shipping stack mounts it.
            theater["volumes"].append(
                {
                    "type": "bind",
                    "source": "/run/user",
                    "target": "/run/rt-host-users",
                    "read_only": True,
                }
            )
            theater["security_opt"] = ["label=disable"]
            if Path("/dev/dri").exists():
                theater["devices"] = ["/dev/dri:/dev/dri"]
                theater["device_cgroup_rules"] = ["c 226:* rmw"]
        else:
            x11, session = volume("x11-" + n), volume("session-" + n)
            services["display-" + n] = {
                "build": str(LAB / "virtual-desktop"),
                "network_mode": "none",
                "init": True,
                "volumes": [mount(x11, "/tmp/.X11-unix"), mount(session, "/session")],
            }
            theater["depends_on"].append("display-" + n)
            theater["volumes"] += [
                mount(x11, "/tmp/.X11-unix", True),
                mount(session, "/run/rt-session", True),
            ]
        services["theater-" + n] = theater
        services["discovery-" + n] = {
            "image": args.image,
            "network_mode": "service:home-" + n,
            "depends_on": ["home-" + n],
            "cap_drop": ["ALL"],
            "read_only": True,
            "healthcheck": {"disable": True},
            "entrypoint": ["python3", "/app/server/lan-discovery.py"],
            "command": [],
            "volumes": [mount(discovery, "/run/rt-discovery")],
        }
        # The upload cap; the storage network waits for it.
        services["bandwidth-" + n] = {
            "image": args.image,
            "user": "0:0",
            "cap_drop": ["ALL"],
            "cap_add": ["NET_ADMIN", "DAC_OVERRIDE"],
            "network_mode": "service:home-" + n,
            "depends_on": ["theater-" + n],
            "entrypoint": ["/bin/sh", "/app/server/shaper.sh"],
            "command": [],
            "healthcheck": {"disable": True},
            "volumes": [mount("data-" + n, "/data")],
        }
    networks = {
        "wan": {
            "internal": True,
            "ipam": {"config": [{"subnet": "11.77.0.0/24", "gateway": "11.77.0.254"}]},
        }
    }
    for k, net in (("a", "10.77.1"), ("b", "10.77.2")):
        networks["lan-" + k] = {
            "internal": True,
            "ipam": {"config": [{"subnet": net + ".0/24", "gateway": net + ".254"}]},
        }
    path = directory / "compose.json"
    path.write_text(
        json.dumps(
            {
                "name": directory.name,
                "services": services,
                "networks": networks,
                "volumes": volumes,
            },
            indent=2,
        )
    )
    return path
