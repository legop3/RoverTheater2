"""Generated clips and the three installations, started and configured."""

from common import NODES, ROOMS, ROUTERS, api, check, compose, node, theater, wait

CAP = 1000  # kbps, each installation's internet upload cap
CLIPS = {"Harbor.mp4": (90, 300), "Garden.mp4": (60, 450)}


# Each installation's library: a folder on its media volume.
LIBRARY = "/media/library"


def media(n, name, seconds, frequency, quality=5):
    # /media belongs to root in the image; the lab's library is a plain folder in it.
    compose(
        "exec",
        "-T",
        "-u",
        "0",
        "theater-" + n,
        "install",
        "-d",
        "-o",
        "node",
        "-g",
        "node",
        LIBRARY,
    )
    node(
        "theater-" + n,
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=24",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=" + str(frequency) + ":sample_rate=48000",
        "-t",
        str(seconds),
        "-c:v",
        "mpeg4",
        "-q:v",
        str(quality),
        "-threads",
        "1",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-fflags",
        "+bitexact",
        "-flags:v",
        "+bitexact",
        "-flags:a",
        "+bitexact",
        "-map_metadata",
        "-1",
        LIBRARY + "/" + name,
        timeout=150,
    )
    return node("theater-" + n, "sha256sum", LIBRARY + "/" + name).decode().split()[0]


def start_installations(args):
    for k in ROUTERS:
        compose("up", "-d", "--build", "router-" + k, timeout=600)
        wait("router " + k, lambda k=k: node("router-" + k, "test", "-f", "/tmp/ready") == b"")
    compose("up", "-d", *["home-" + n for n in NODES], timeout=300)
    if not args.desktop:
        compose("up", "-d", "--build", *["display-" + n for n in NODES], timeout=600)
    compose(
        "up",
        "-d",
        "--no-build",
        "--pull",
        "never",
        *[s + "-" + n for n in NODES for s in ("theater", "discovery", "bandwidth")],
        timeout=300,
    )
    for n in NODES:
        wait("operator API " + n, lambda n=n: api(n, "health"), timeout=120)
    hashes = {}
    for n in NODES:
        for name, (seconds, frequency) in CLIPS.items():
            hashes.setdefault(name, set()).add(media(n, name, seconds, frequency))
    media("a1", "Only-A1.mp4", 20, 600)
    check(
        "same_clip_bytes_in_every_household",
        all(len(v) == 1 for v in hashes.values()),
        {k: sorted(v) for k, v in hashes.items()},
    )
    for n, (k, _, name) in NODES.items():
        c = api(n, "config")
        c["mrrUrl"] = ROOMS[k]
        c["roots"] = [{"id": "library", "path": LIBRARY, "mount": "", "enabled": True}]
        c["network"].update(
            enabled=True,
            name=n.upper(),
            uploadKbps=CAP,
            publicAddress=ROUTERS["a"][0] + ":4100" if n == "a1" else "",
        )
        c["cache"]["maxBytes"] = 500_000_000
        c["theaters"] = [
            {
                "id": "lab-" + n,
                "name": name,
                "autoplay": False,
                "autoplayAudio": False,
                "autoplayModes": ["open", "turns"],
                "requestModes": ["open", "turns"],
                "screenName": "",
                "screen": 0,
                "fullscreen": False,
                # On a real desktop the test tones stay silent.
                "audioDevice": "" if args.desktop else "pulse/lab",
                "volume": 0 if args.desktop else 100,
            }
        ]
        api(n, "config", c)
    for n in NODES:
        wait(
            "theater " + n + " in an open room",
            lambda n=n: (t := theater(n))["mrr"]["connected"] and t["mrr"]["mode"] == "open" and t,
            timeout=180,
        )
        wait(
            "library " + n,
            lambda n=n: all(api(n, "library?q=" + name.split(".")[0])["items"] for name in CLIPS),
            timeout=120,
        )
