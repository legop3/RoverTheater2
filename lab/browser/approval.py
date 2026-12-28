"""Approval never replaces a file; uploads listed once scanned."""

import hashlib
from urllib.request import Request, urlopen
import wave
from selenium.webdriver.common.by import By
from common import ADMIN, PUBLIC, api, shot


def approval(w):
    browser, click, expected, library, replace_text, source, uploads_text, wait, waiting, work = (
        w.browser,
        w.click,
        w.expected,
        w.library,
        w.replace_text,
        w.source,
        w.uploads_text,
        w.wait,
        w.waiting,
        w.work,
    )
    # Approval never replaces a file: the operator moves the original away, then approves.
    target = library / "Recordings" / "Live" / "set.wav"
    target.write_bytes(b"original")
    browser.get(ADMIN)
    click("Library")
    click("Preview")
    wait.until(lambda d: d.execute_script("return document.querySelector('video')?.duration > 0"))
    click("Close preview")
    click("Approve")
    wait.until(lambda d: "already has that name" in d.find_element(By.TAG_NAME, "body").text)
    assert target.read_bytes() == b"original"
    approved = library / "Approved" / "Live"
    approved.mkdir(parents=True)
    target.rename(approved / "set.wav")
    click("Approve")
    wait.until(lambda d: not waiting("set.wav"))
    assert hashlib.sha256(target.read_bytes()).hexdigest() == expected
    assert not (library / "Recordings" / "Live" / "set.wav.rt2-pending").exists()
    assert (approved / "set.wav").read_bytes() == b"original"
    (approved / "set.wav").unlink()
    target.rename(approved / "set.wav")
    click("Rescan folders")
    wait.until(
        lambda d: any(
            row["name"] == "Approved/Live/set.wav" and row["size"] == source.stat().st_size
            for row in api("library?q=set.wav")["items"]
        )
    )
    record = next(
        row for row in api("library?q=set.wav")["items"] if row["name"] == "Approved/Live/set.wav"
    )
    preview = Request(
        ADMIN + "/api/library/preview?id=" + record["id"], headers={"Range": "bytes=123-456"}
    )
    with urlopen(preview, timeout=10) as response:
        assert response.status == 206 and response.read() == source.read_bytes()[123:457]
    print(
        "PASS operator preview, no-replace approval, approval in place, hash and library discovery"
    )

    browser.get(PUBLIC)
    search = wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[type=search]"))
    search.send_keys("Approved")
    listed = (
        "//*[@role='grid'][@aria-label='Files']//*[@role='row'][@data-name='Approved/Live/set.wav']"
    )
    wait.until(lambda d: d.find_element(By.XPATH, listed)).click()
    wait.until(lambda d: "Approved/Live/set.wav" in d.find_element(By.TAG_NAME, "dl").text)
    browser.get(PUBLIC)
    wait.until(lambda d: api("status")["network"]["shaped"])
    downloads = work / "downloads"
    downloads.mkdir()
    browser.execute_cdp_cmd(
        "Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": str(downloads)}
    )
    wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[type=search]")).send_keys(
        "Approved"
    )
    wait.until(lambda d: d.find_element(By.XPATH, listed)).click()
    click("Preview")
    wait.until(lambda d: d.execute_script("return document.querySelector('video')?.duration > 0"))
    link = wait.until(
        lambda d: d.find_element(By.CSS_SELECTOR, "a[aria-label='Download Approved/Live/set.wav']")
    )
    link.click()
    saved = downloads / "set.wav"
    wait.until(lambda d: saved.is_file() and saved.stat().st_size == source.stat().st_size)
    assert hashlib.sha256(saved.read_bytes()).hexdigest() == expected
    print(
        "PASS public browser search, details, preview, download, verified bytes and active bandwidth helper"
    )
    shot(browser, "public-page")

    browser.execute_cdp_cmd(
        "Emulation.setDeviceMetricsOverride",
        {"width": 360, "height": 780, "deviceScaleFactor": 2, "mobile": True},
    )
    browser.get(PUBLIC)
    batch = [work / "short.wav", work / "long.wav"]
    for n, file in enumerate(batch):
        with wave.open(str(file), "wb") as wav:
            wav.setparams((1, 2, 44100, 0, "NONE", ""))
            wav.writeframes(b"\x10\x01" * (44100 * (n + 1)))
    replace_text(
        wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[aria-label='Your name']")),
        "Bweeble",
    )
    picker = wait.until(
        lambda d: d.find_element(By.CSS_SELECTOR, "input[aria-label='Choose files']")
    )
    picker.send_keys("\n".join(map(str, batch)))
    wait.until(lambda d: uploads_text().count("Waiting for approval") == 2)
    # Checked once the uploads stop changing the page.
    for element in browser.find_elements(By.CSS_SELECTOR, "main input,main select,main button"):
        assert not element.is_displayed() or element.accessible_name.strip(), element.get_attribute(
            "outerHTML"
        )
    viewport = browser.execute_script(
        "return [document.documentElement.clientWidth,document.documentElement.scrollWidth]"
    )
    assert viewport == [360, 360], viewport
    # The server lists an upload once the scan after it has finished.
    wait.until(lambda d: api("contributions")["stats"]["pending"] == 2)
    browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
    print(
        "PASS narrow viewport, accessible control names, contributor name and multiple-file upload"
    )
    browser.get(ADMIN)
    identical = library / "another.wav"
    identical.write_bytes(batch[0].read_bytes())
    (library / "same-size.wav").write_bytes(b"x" * identical.stat().st_size)
    click("Library")
    click("Rescan folders")
    wait.until(lambda d: api("library?q=another.wav")["total"] == 1)
    w.batch = batch
    w.identical = identical
    w.search = search
