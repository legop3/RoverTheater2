"""Headless Chromium acceptance against both production HTTP listeners."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen
import wave

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import Select, WebDriverWait

ADMIN = "http://127.0.0.1:8080"
PUBLIC = "http://127.0.0.1:8081"


def api(resource, config=None):
    request = Request(ADMIN + "/api/" + resource,
                      data=None if config is None else json.dumps(config).encode(),
                      headers={"Content-Type": "application/json"},
                      method="GET" if config is None else "PUT")
    with urlopen(request, timeout=10) as response:
        return json.load(response)


def workflow(browser, work, library, second):
    source = work / "Recordings" / "Live" / "set.wav"
    source.parent.mkdir(parents=True)
    with wave.open(str(source), "wb") as wav:
        wav.setparams((1, 2, 44100, 0, "NONE", ""))
        wav.writeframes(b"\x10\x01" * 12000000)
    expected = hashlib.sha256(source.read_bytes()).hexdigest()
    config = api("config")
    config["roots"] = [{"id": "browser", "path": str(library), "enabled": True, "writable": True}]
    config["roots"].append({"id":"second","path":str(second),"mount":"Second","enabled":True,"writable":True})
    config["folders"] = [{"path": "", "contributions": "folders", "publicList": True},
                         {"path": "Second", "publicList": False}]
    api("config", config)
    wait = WebDriverWait(browser, 90, poll_frequency=0.1)
    button = lambda text: (By.XPATH, "//button[normalize-space(.)='" + text + "']")
    def replace_text(field, value):
        field.send_keys(Keys.CONTROL, "a", Keys.NULL, value)
        assert field.get_attribute("value") == value

    def click(text):
        wait.until(lambda d: d.find_element(*button(text)).is_enabled())
        browser.find_element(*button(text)).click()

    browser.get(PUBLIC)
    def choose():
        wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[webkitdirectory]")).send_keys(
            str(work / "Recordings"))
    choose()
    proposed = wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[value$='set.wav']"))
    assert proposed.get_attribute("value") == "Recordings/Live/set.wav"
    browser.execute_cdp_cmd("Network.enable", {})
    browser.execute_cdp_cmd("Network.emulateNetworkConditions", {
        "offline": False, "latency": 5, "downloadThroughput": 20000000, "uploadThroughput": 800000})
    click("Submit files")
    wait.until(lambda d: 0 < float(d.find_element(By.TAG_NAME, "progress").get_attribute("value")) < source.stat().st_size)
    print("Pausing after", api("contributions")["items"][0]["received"], "bytes")
    click("Pause")
    wait.until(lambda d: "Paused" in d.find_element(By.CSS_SELECTOR, "form [role=status]").text)
    partial = api("contributions")["items"][0]
    assert partial["state"] == "uploading" and 0 < partial["received"] < source.stat().st_size
    assert not (library / "Recordings").exists()
    browser.execute_cdp_cmd("Network.emulateNetworkConditions", {
        "offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
    # Same name and size must not be sufficient to append to a partial file.
    with source.open("r+b") as stream:
        first=stream.read(1)
        stream.seek(0)
        stream.write(bytes([first[0]^1]))
    browser.refresh()
    choose()
    click("Resume submission")
    wait.until(lambda d: "differs from the uploaded bytes" in d.find_element(By.TAG_NAME,"body").text)
    assert api("contributions")["items"][0]["received"] == partial["received"]
    with source.open("r+b") as stream:
        stream.write(first)
    print("PASS rejected same-size replacement before appending any data")
    browser.refresh()
    choose()
    click("Resume submission")
    wait.until(lambda d: "Submitted for review" in d.find_element(By.CSS_SELECTOR, "form [role=status]").text)
    assert not api("library?q=set.wav")["items"]
    with urlopen(PUBLIC + "/catalog", timeout=10) as response:
        assert json.load(response)["total"] == 0
    print("PASS folder picker, partial upload, pause, page reload, reselect, resume, private pending file")

    target = library / "Recordings" / "Live" / "set.wav"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"original")
    browser.get(ADMIN)
    click("Library")
    click("Preview")
    wait.until(lambda d: d.execute_script("return document.querySelector('video')?.duration > 0"))
    click("Close preview")
    click("Approve")
    wait.until(lambda d: bool(api("contributions")["items"][0]["review_error"]))
    assert target.read_bytes() == b"original"
    rename = wait.until(lambda d: d.find_element(By.XPATH, "//label[.//span[normalize-space()='Publish as']]//input"))
    replace_text(rename, "Approved/Live/set.wav")
    click("Approve")
    wait.until(lambda d: api("contributions")["items"][0]["state"] == "published")
    final = library / "Approved" / "Live" / "set.wav"
    assert hashlib.sha256(final.read_bytes()).hexdigest() == expected
    wait.until(lambda d: not list((library / ".rovertheater2-pending").iterdir()))
    assert target.read_bytes() == b"original"
    wait.until(lambda d: any("Approved/Live/set.wav" in row["name"] for row in api("library?q=set.wav")["items"]))
    record = next(row for row in api("library?q=set.wav")["items"] if row["name"] == "Approved/Live/set.wav")
    preview = Request(ADMIN + "/api/library/preview?id=" + record["id"], headers={"Range":"bytes=123-456"})
    with urlopen(preview, timeout=10) as response:
        assert response.status == 206 and response.read() == source.read_bytes()[123:457]
    print("PASS operator preview, collision, edited destination, publication, hash, cleanup and library discovery")

    browser.get(PUBLIC)
    search = wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[type=search]"))
    search.send_keys("Approved")
    wait.until(lambda d: "Approved/Live/set.wav" in d.find_element(By.TAG_NAME, "ul").text)
    assert not browser.find_elements(By.CSS_SELECTOR, "a[href^='/download/']")
    config = api("config")
    config["folders"][0]["publicDownload"] = True
    api("config", config)
    wait.until(lambda d: api("status")["network"]["shaped"])
    downloads = work / "downloads"
    downloads.mkdir()
    browser.execute_cdp_cmd("Browser.setDownloadBehavior", {
        "behavior": "allow", "downloadPath": str(downloads)})
    browser.refresh()
    wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[type=search]")).send_keys("Approved")
    link = wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "a[aria-label='Download Approved/Live/set.wav']"))
    url = link.get_attribute("href")
    link.click()
    saved = downloads / "set.wav"
    wait.until(lambda d: saved.is_file() and saved.stat().st_size == source.stat().st_size)
    assert hashlib.sha256(saved.read_bytes()).hexdigest() == expected
    config["folders"][0]["publicList"] = False
    api("config", config)
    assert browser.execute_async_script(
        "const done=arguments[1]; fetch(arguments[0]).then(r=>done(r.status))", url) == 404
    print("PASS public search, opt-in download, verified bytes, revoked URL and active bandwidth helper")

    browser.execute_cdp_cmd("Emulation.setDeviceMetricsOverride",
                            {"width":360,"height":780,"deviceScaleFactor":2,"mobile":True})
    browser.get(PUBLIC)
    batch = [work / "short.wav", work / "long.wav"]
    for n, file in enumerate(batch):
        with wave.open(str(file), "wb") as wav:
            wav.setparams((1, 2, 44100, 0, "NONE", ""))
            wav.writeframes(b"\x10\x01" * (44100 * (n + 1)))
    picker = wait.until(lambda d: d.find_element(By.CSS_SELECTOR, "input[type=file]:not([webkitdirectory])"))
    picker.send_keys("\n".join(map(str, batch)))
    picker.send_keys(str(batch[0]))
    wait.until(lambda d: "Already selected" in d.find_element(By.CSS_SELECTOR, "form [role=status]").text)
    assert len(browser.find_elements(*button("Remove"))) == 2
    assert "Files" in picker.accessible_name
    for element in browser.find_elements(By.CSS_SELECTOR, "form input,form select,form button"):
        assert element.accessible_name.strip(), element.get_attribute("outerHTML")
    viewport = browser.execute_script("return [document.documentElement.clientWidth,document.documentElement.scrollWidth]")
    assert viewport == [360, 360], viewport
    click("Submit files")
    wait.until(lambda d: "Submitted for review" in d.find_element(By.CSS_SELECTOR, "form [role=status]").text)
    assert api("contributions")["stats"]["pending"] == 2
    browser.execute_cdp_cmd("Emulation.clearDeviceMetricsOverride", {})
    print("PASS narrow viewport, accessible control names and basic multiple-file picker")
    browser.get(ADMIN)
    identical = library / "another.wav"
    identical.write_bytes(batch[0].read_bytes())
    (library / "same-size.wav").write_bytes(b"x" * identical.stat().st_size)
    click("Library")
    click("Search")
    click("Rescan folders")
    wait.until(lambda d: api("library?q=another.wav")["total"] == 1)
    click("Folders")
    click("Compare pending files with libraries")
    wait.until(lambda d: "Same bytes as another.wav" in d.find_element(By.TAG_NAME, "body").text)
    print("PASS pending duplicate detection against attached originals")
    click("Select all pending")
    parent = browser.find_element(By.XPATH, "//label[.//span[normalize-space()='Parent folder for selected paths']]//input")
    parent.send_keys("Batch")
    click("Group in folder")
    fields = browser.find_elements(By.XPATH, "//label[.//span[normalize-space()='Publish as']]//input")
    assert {field.get_attribute("value") for field in fields} == {"Batch/short.wav","Batch/long.wav"}
    click("Save selected paths")
    wait.until(lambda d: all(item["name"].startswith("Batch/") for item in
                             api("contributions")["items"] if item["state"] == "pending"))
    click("Select all pending")
    click("Approve selected (2)")
    wait.until(lambda d: api("contributions")["stats"]["published"] == 3)
    for file in batch:
        assert (library / "Batch" / file.name).read_bytes() == file.read_bytes()
    print("PASS multiple files, duplicate selection, persisted batch renames and batch approval")

    click("Search")
    click("Find duplicates")
    wait.until(lambda d: "Duplicate scan complete" in d.find_element(By.TAG_NAME, "body").text)
    rows = api("library?filter=duplicates")["items"]
    expected_digest = hashlib.sha256(batch[0].read_bytes()).hexdigest()
    assert {r["name"] for r in rows if r["duplicate"] == expected_digest} == {"Batch/short.wav", "another.wav"}
    assert all(r["name"] != "same-size.wav" for r in rows)
    assert identical.read_bytes() == batch[0].read_bytes()
    print("PASS verified duplicate discovery across folders and same-size mismatch exclusion")
    click("Folders")
    click("Batch/")
    for file in batch:
        wait.until(lambda d: d.find_element(By.CSS_SELECTOR, f'input[aria-label="Select {file.name}"]')).click()
    browser.find_element(By.XPATH, "//label[.//span[normalize-space()='Add prefix']]//input").send_keys("Verified-")
    assert "→ Verified-short.wav" in browser.find_element(By.TAG_NAME, "body").text
    click("Rename selected (2)")
    wait.until(lambda d: "Verified-short.wav · Renamed" in d.find_element(By.TAG_NAME, "body").text)
    for file in batch:
        assert (library / "Batch" / ("Verified-" + file.name)).read_bytes() == file.read_bytes()
        assert not (library / "Batch" / file.name).exists()
    print("PASS attached file selection, rename preview, batch execution and byte preservation")
    def action(label):
        wait.until(lambda d: d.find_element(By.CSS_SELECTOR, f'button[aria-label="{label}"]')).click()
    def fill(label, value):
        field = browser.find_element(By.XPATH, f"//label[.//span[normalize-space()='{label}']]//input")
        replace_text(field, value)
    action("Move Verified-short.wav")
    Select(browser.find_element(By.XPATH, "//label[.//span[normalize-space()='Destination library']]//select")).select_by_value("second")
    fill("New relative path, including the name", "Moved.wav")
    click("Confirm move")
    wait.until(lambda d: (second / "Moved.wav").is_file() and not (library / "Batch/Verified-short.wav").exists())
    assert (second / "Moved.wav").read_bytes() == batch[0].read_bytes()
    wait.until(lambda d: not d.find_elements(By.CSS_SELECTOR, 'button[aria-label="Move Verified-short.wav"]') and not d.find_elements(*button("Confirm move")))
    action("Delete Verified-long.wav")
    assert not wait.until(lambda d: d.find_element(*button("Move to trash"))).is_enabled()
    fill("Type the full relative path to confirm", "Batch/Verified-long.wav")
    click("Move to trash")
    wait.until(lambda d: not (library / "Batch/Verified-long.wav").exists())
    click("Activity")
    restore = (By.XPATH, "//li[.//strong[normalize-space()='Delete Batch/Verified-long.wav']]//button[normalize-space()='Restore']")
    wait.until(lambda d: d.find_element(*restore)).click()
    wait.until(lambda d: (library / "Batch/Verified-long.wav").is_file())
    assert (library / "Batch/Verified-long.wav").read_bytes() == batch[1].read_bytes()
    print("PASS verified library transfer, confirmation, private trash and restore from Activity")
    click("Library")
    click("Attached libraries")
    assert "Allow library writes" in browser.find_element(By.TAG_NAME, "body").text
    click("Folders")
    assert "Folder settings" in browser.find_element(By.TAG_NAME, "body").text
    click("Network")
    before = api("config")["roots"]
    click("Join shared library")
    wait.until(lambda d: api("config")["network"]["enabled"])
    joined = api("config")
    assert joined["roots"] == before and joined["folders"] == config["folders"]
    click("Leave shared library")
    wait.until(lambda d: not api("config")["network"]["enabled"])
    print("PASS cache-only join preserves library and folder settings")

    # Real directory entries exercise the scanner and page boundaries. These
    # small fixtures are for navigation only, separate from playback media.
    for shelf in range(200):
        folder = second / "Scale" / f"Shelf-{shelf:03}"
        folder.mkdir(parents=True)
        for title in range(100):
            (folder / f"Fixture-{shelf:03}-{title:03}.wav").write_bytes(b"fixture")
    browser.get(ADMIN)
    click("Library")
    click("Search")
    click("Rescan folders")
    wait.until(lambda d: api("library?q=Fixture-")["total"] == 20000)
    search = browser.find_element(By.CSS_SELECTOR, 'input[placeholder="Find a movie, video or stream"]')
    search.send_keys("Fixture-")
    wait.until(lambda d: "1–100 of 20000" in d.find_element(By.TAG_NAME, "body").text)
    assert len(browser.find_elements(*button("Preview"))) == 100
    click("Next")
    wait.until(lambda d: "101–200 of 20000" in d.find_element(By.TAG_NAME, "body").text)
    search.send_keys("199-099")
    wait.until(lambda d: "Scale/Shelf-199/Fixture-199-099.wav" in d.find_element(By.TAG_NAME, "body").text)
    # Fuzzy search retains similar names. The exact title must rank first.
    wait.until(lambda d: "Scale/Shelf-199/Fixture-199-099.wav" in
               d.find_element(*button("Preview")).find_element(By.XPATH, "..").text)
    assert len(browser.find_elements(*button("Preview"))) <= 100
    click("Folders")
    click("Second/")
    click("Scale/")
    click("More from " + str(second))
    wait.until(lambda d: d.find_elements(*button("Shelf-199/")))
    click("Shelf-000/")
    click("Select files on this page")
    wait.until(lambda d: d.find_elements(*button("Rename selected (100)")))
    assert len(browser.find_elements(By.CSS_SELECTOR, 'input[aria-label^="Select Fixture-"]:checked')) == 100
    click("Clear selection")
    print("PASS attached directory cursor navigation and 100-file selection")
    print("PASS nested 20000-entry library, bounded browser pages and recursive search")

    # Streams through the shared add-stream form on both sides. The operator's
    # link is checked once by the theater; any reachable media URL will do.
    click("Top level")
    record = next(x for x in api("library?q=Verified-long.wav")["items"] if x["name"] == "Batch/Verified-long.wav")
    link = ADMIN + "/api/library/preview?id=" + record["id"]
    fill("Stream link", link)
    fill("Name (optional)", "Operator stream")
    click("Add stream")
    wait.until(lambda d: (library / "Operator stream.m3u").is_file())
    assert (library / "Operator stream.m3u").read_text() == "#EXTM3U\n#EXTINF:-1,Operator stream\n" + link + "\n"
    wait.until(lambda d: "Operator stream.m3u" in d.find_element(By.TAG_NAME, "body").text)
    browser.get(PUBLIC)
    fill("Stream link", "https://radio.example/live.mp3")
    fill("Name", "Contributed radio")
    click("Add stream")
    wait.until(lambda d: d.find_elements(By.CSS_SELECTOR, "input[value='Contributed radio.m3u']"))
    click("Submit files")
    wait.until(lambda d: "Submitted for review" in d.find_element(By.CSS_SELECTOR, "form [role=status]").text)
    pending = next(x for x in api("contributions")["items"] if x["name"] == "Contributed radio.m3u")
    assert pending["state"] == "pending", pending
    print("PASS operator and contributor streams through the shared add-stream form")


def main():
    with (tempfile.TemporaryDirectory() as temp, tempfile.TemporaryDirectory(dir="/media") as library,
          tempfile.TemporaryDirectory(dir="/media") as second):
        app = subprocess.Popen(["node", "server/main.mjs", "--data", "/data"])
        try:
            for _ in range(120):
                if app.poll() is not None:
                    raise RuntimeError("Production application exited during startup")
                try:
                    api("health")
                    break
                except URLError:
                    time.sleep(0.5)
            else:
                raise RuntimeError("Production application did not become ready")
            options = webdriver.ChromeOptions()
            options.binary_location = "/usr/bin/chromium"
            for arg in ("--headless", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=1280,960"):
                options.add_argument(arg)
            with webdriver.Chrome(service=Service("/usr/bin/chromedriver"), options=options) as browser:
                try:
                    workflow(browser, Path(temp), Path(library), Path(second))
                except Exception:
                    print("Page", browser.current_url, browser.find_element(By.TAG_NAME, "body").text[:4000])
                    print("Console", browser.get_log("browser")[-10:])
                    print("Submissions", api("contributions"))
                    raise
        finally:
            app.terminate()
            try:
                app.wait(timeout=15)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()


if __name__ == "__main__":
    main()
