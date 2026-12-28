"""The public page: a folder upload that keeps its structure, cancel and retry."""

import hashlib
import json
import time
from urllib.request import urlopen
import wave
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait
from selenium.common.exceptions import StaleElementReferenceException
from common import PUBLIC, api


def public_uploads(w):
    browser, library, second, work = w.browser, w.library, w.second, w.work
    source = work / "Recordings" / "Live" / "set.wav"
    source.parent.mkdir(parents=True)
    with wave.open(str(source), "wb") as wav:
        wav.setparams((1, 2, 44100, 0, "NONE", ""))
        wav.writeframes(b"\x10\x01" * 12000000)
    expected = hashlib.sha256(source.read_bytes()).hexdigest()
    config = api("config")
    config["roots"] = [{"id": "browser", "path": str(library), "enabled": True}]
    config["roots"].append(
        {"id": "second", "path": str(second), "mount": "Second", "enabled": True}
    )
    api("config", config)
    # A library is writable once its scan has checked that the storage accepts writes.
    deadline = time.time() + 60
    while not all(r.get("writable") for r in api("status")["library"]["roots"]):
        assert time.time() < deadline, api("status")["library"]["roots"]
        time.sleep(0.5)
    # A React re-render can replace an element between finding and reading it.
    wait = WebDriverWait(
        browser, 90, poll_frequency=0.1, ignored_exceptions=[StaleElementReferenceException]
    )
    button = lambda text: (By.XPATH, "//button[normalize-space(.)='" + text + "']")

    def replace_text(field, value):
        field.send_keys(Keys.CONTROL, "a", Keys.NULL, value)
        assert field.get_attribute("value") == value

    def click(text):
        wait.until(lambda d: d.find_element(*button(text)).is_enabled())
        browser.find_element(*button(text)).click()

    browser.get(PUBLIC)
    assert browser.execute_script("return window.isSecureContext") is False
    uploads = "//section[@aria-label='Your uploads']"

    def uploads_text():
        return browser.find_element(By.XPATH, uploads).text

    def choose_folder():
        wait.until(
            lambda d: d.find_element(
                By.XPATH, "//*[@role='toolbar']//button[normalize-space(.)='Upload a folder']"
            ).is_enabled()
        )
        wait.until(
            lambda d: d.find_element(By.CSS_SELECTOR, "input[aria-label='Choose a folder']")
        ).send_keys(str(work / "Recordings"))

    def arriving(name):
        return [x for x in api("activity")["uploads"] if x["name"].endswith(name)]

    def waiting(name):
        return [x for x in api("contributions")["items"] if x["name"].endswith(name)]

    browser.execute_cdp_cmd("Network.enable", {})
    browser.execute_cdp_cmd(
        "Network.emulateNetworkConditions",
        {
            "offline": False,
            "latency": 5,
            "downloadThroughput": 20000000,
            "uploadThroughput": 400000,
        },
    )
    # Choosing a folder starts uploading it at once, keeping its structure.
    choose_folder()
    wait.until(lambda d: "Recordings/Live/set.wav" in uploads_text())
    bar = "//*[@role='progressbar'][@aria-label='Uploaded bytes for Recordings/Live/set.wav']"
    wait.until(
        lambda d: (
            0
            < float(d.find_element(By.XPATH, bar).get_attribute("aria-valuenow"))
            < source.stat().st_size
        )
    )
    wait.until(lambda d: arriving("set.wav") and arriving("set.wav")[0]["received"] > 0)
    # A request cut part way (here by Cancel) fails the file and leaves nothing on the server.
    click("Cancel")
    wait.until(lambda d: "Failed" in uploads_text())
    browser.execute_cdp_cmd(
        "Network.emulateNetworkConditions",
        {"offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1},
    )
    wait.until(lambda d: not arriving("set.wav"))
    assert not (library / "Recordings").exists()
    assert not list(library.rglob("*.part"))
    # Retry sends it again from the start.
    click("Retry")
    wait.until(lambda d: "Waiting for approval" in uploads_text())
    assert "Failed" not in uploads_text()
    wait.until(lambda d: waiting("set.wav"))
    [done] = waiting("set.wav")
    assert done["name"] == "Recordings/Live/set.wav" and done["size"] == source.stat().st_size
    assert (library / "Recordings" / "Live" / "set.wav.rt2-pending").is_file()
    assert not api("library?q=set.wav")["items"]
    with urlopen(PUBLIC + "/catalog", timeout=10) as response:
        assert json.load(response)["total"] == 0
    with urlopen(PUBLIC + "/catalog?path=Recordings/Live", timeout=10) as response:
        assert json.load(response)["items"] == [
            {"name": "set.wav", "size": source.stat().st_size, "pending": True}
        ]
    print(
        "PASS folder upload, a cut upload fails and leaves nothing, retry from the start, file waits in its folder under the marker"
    )
    w.click = click
    w.expected = expected
    w.replace_text = replace_text
    w.source = source
    w.uploads_text = uploads_text
    w.wait = wait
    w.waiting = waiting
