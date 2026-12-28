"""The two listeners, the operator API and screenshots."""

import json
from pathlib import Path
import socket
import time
from urllib.request import Request, urlopen

# A LAN address, not loopback: browsers treat loopback as a secure context, and
# both pages must work over plain HTTP.
HOST = socket.gethostbyname(socket.gethostname())
ADMIN = "http://" + HOST + ":8080"
PUBLIC = "http://" + HOST + ":8081"


def api(resource, config=None, method="PUT"):
    request = Request(
        ADMIN + "/api/" + resource,
        data=None if config is None else json.dumps(config).encode(),
        headers={"Content-Type": "application/json"},
        method="GET" if config is None else method,
    )
    with urlopen(request, timeout=10) as response:
        return json.load(response)


SCREENS = Path("/screens")


# Screenshots for looking at by eye, in the stage's results when it mounts them.
def shot(browser, name, sizes=((1920, 1080), (1280, 720), (390, 844))):
    if not SCREENS.is_dir():
        return
    for width, height in sizes:
        browser.set_window_size(width, height)
        time.sleep(0.5)
        browser.save_screenshot(str(SCREENS / f"{name}-{width}.png"))
    browser.set_window_size(1280, 960)
