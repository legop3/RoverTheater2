"""Streams added from both pages, and one theater's page."""

from selenium.webdriver.common.by import By
from common import ADMIN, PUBLIC, api


def pages(w):
    browser, click, fill, in_dialog, library, toolbar, uploads_text, wait, waiting = (
        w.browser,
        w.click,
        w.fill,
        w.in_dialog,
        w.library,
        w.toolbar,
        w.uploads_text,
        w.wait,
        w.waiting,
    )
    # Streams through the shared add-stream form on both sides. The operator's
    # link is checked once by the theater; any reachable media URL will do.
    browser.find_element(
        By.XPATH, "//nav[@aria-label='Folder path']//button[normalize-space()='Top level']"
    ).click()
    record = next(
        x
        for x in api("library?q=Verified-long.wav")["items"]
        if x["name"] == "Batch/Archive/Verified-long.wav"
    )
    link = ADMIN + "/api/library/preview?id=" + record["id"]
    toolbar("Add stream")
    fill("Stream link", link)
    fill("Name (optional)", "Operator stream")
    in_dialog("Add stream")
    wait.until(lambda d: (library / "Operator stream.m3u").is_file())
    assert (
        library / "Operator stream.m3u"
    ).read_text() == "#EXTM3U\n#EXTINF:-1,Operator stream\n" + link + "\n"
    wait.until(lambda d: "Operator stream.m3u" in d.find_element(By.TAG_NAME, "body").text)
    browser.get(PUBLIC)
    click("Add a stream link")
    fill("Stream link", "https://radio.example/live.mp3")
    fill("Name", "Contributed radio")
    click("Add stream")
    wait.until(
        lambda d: (
            "Waiting for approval" in uploads_text() and "Contributed radio.m3u" in uploads_text()
        )
    )
    wait.until(lambda d: waiting("Contributed radio.m3u"))
    print("PASS operator and contributor streams through the shared add-stream form")
    browser.get(ADMIN + "/status")
    name = api("config")["network"]["name"]
    wait.until(lambda d: name in d.find_element(By.TAG_NAME, "body").text)
    body = browser.find_element(By.TAG_NAME, "body").text
    assert "NO HOUSEHOLD" in body.upper() and "Theater network" not in body, body
    print("PASS network status page draws this installation with no household")
    # One theater's page, opened from its card on the Theaters page.
    config = api("config")
    config["theaters"] = [
        {
            "id": "lab-theater",
            "name": "Lab theater",
            "autoplay": False,
            "autoplayModes": [],
            "requestModes": [],
            "autoplayAudio": False,
            "screenName": "",
            "screen": 0,
            "fullscreen": True,
            "audioDevice": "",
            "volume": 80,
        }
    ]
    api("config", config)
    browser.get(ADMIN + "/#Theaters")
    link = wait.until(lambda d: d.find_element(By.XPATH, "//a[normalize-space(.)='Status page ↗']"))
    assert link.get_attribute("href").endswith("/status/lab-theater"), link.get_attribute("href")
    browser.get(link.get_attribute("href"))
    wait.until(lambda d: "Lab theater" in d.find_element(By.TAG_NAME, "body").text)
    body = browser.find_element(By.TAG_NAME, "body").text
    # Idle says so once: no state label, no empty queue.
    assert body.count("Nothing playing") == 1 and "Next" not in body and "Idle" not in body, body
    browser.get(ADMIN + "/status/missing")
    wait.until(
        lambda d: (
            "No theater missing on this installation" in d.find_element(By.TAG_NAME, "body").text
        )
    )
    print(
        "PASS one theater's status page from its button on the Theaters page, and an unknown theater"
    )
