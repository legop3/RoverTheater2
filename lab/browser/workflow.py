"""Headless Chromium acceptance against both production HTTP listeners."""

import base64
import hashlib
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen
import wave

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import Select, WebDriverWait
from selenium.common.exceptions import StaleElementReferenceException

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


def workflow(browser, work, library, second):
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
    # Review compares waiting uploads with the library's files on its own.
    wait.until(lambda d: "Same bytes as another.wav" in d.find_element(By.TAG_NAME, "body").text)
    print("PASS pending duplicate detection against attached originals")
    click("Select all")
    click("Approve selected (2)")
    wait.until(lambda d: api("contributions")["stats"]["pending"] == 0)
    wait.until(lambda d: api("library?q=short.wav")["total"] == 1)
    for file in batch:
        assert (library / file.name).read_bytes() == file.read_bytes()
    print("PASS multiple files and batch approval")
    # The file manager steps below work in a folder.
    (library / "Batch").mkdir()
    for file in batch:
        (library / file.name).rename(library / "Batch" / file.name)
    click("Rescan folders")
    wait.until(
        lambda d: [r["name"] for r in api("library?q=short.wav")["items"]] == ["Batch/short.wav"]
    )

    click("Find duplicates")
    # Duplicates appear once both files are added to Kubo.
    wait.until(lambda d: len(api("library?filter=duplicates")["items"]) >= 2)
    rows = api("library?filter=duplicates")["items"]
    # Rows with the same content share its CID.
    cid = next(r["duplicate"] for r in rows if r["name"] == "another.wav")
    assert cid.startswith("b") and {r["name"] for r in rows if r["duplicate"] == cid} == {
        "Batch/short.wav",
        "another.wav",
    }, rows
    assert all(r["name"] != "same-size.wav" for r in rows)
    assert identical.read_bytes() == batch[0].read_bytes()
    Select(browser.find_element(By.CSS_SELECTOR, "select[aria-label='Show']")).select_by_value(
        "all"
    )
    print("PASS verified duplicate discovery across folders and same-size mismatch exclusion")

    # The file manager: rows are selected with clicks, actions come from the
    # toolbar, a right-click menu or dialogs, and drops move or upload.
    files = "//*[@role='grid'][@aria-label='Files']"

    def row(name):
        return wait.until(
            lambda d: d.find_element(
                By.XPATH,
                files + "//*[@role='row'][@data-name=" + json.dumps(name, ensure_ascii=False) + "]",
            )
        )

    def chosen():
        return {
            e.get_attribute("data-name")
            for e in browser.find_elements(
                By.XPATH, files + "//*[@role='row'][@aria-selected='true']"
            )
        }

    def menu_item(label):
        wait.until(
            lambda d: d.find_element(
                By.XPATH,
                "//*[@role='menu']//*[@role='menuitem'][span[1][normalize-space()="
                + json.dumps(label, ensure_ascii=False)
                + "]]",
            )
        ).click()

    def keys(*sequence):
        # A leading modifier is held for the rest of the sequence.
        if len(sequence) > 1 and sequence[0] in (Keys.SHIFT, Keys.CONTROL):
            ActionChains(browser).key_down(sequence[0]).send_keys(*sequence[1:]).key_up(
                sequence[0]
            ).perform()
        else:
            ActionChains(browser).send_keys(*sequence).perform()

    def grid():
        element = browser.find_element(By.XPATH, files)
        browser.execute_script("arguments[0].focus()", element)
        return element

    def select_rows(*names, add=False):
        for n, name in enumerate(names):
            element = row(name)
            if n or add:
                ActionChains(browser).key_down(Keys.CONTROL).click(element).key_up(
                    Keys.CONTROL
                ).perform()
            else:
                element.click()
        wait.until(lambda d: chosen() >= set(names))

    def open_folder(name):
        ActionChains(browser).double_click(row(name)).perform()
        wait.until(
            lambda d: (
                d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.split()[-1]
                == name
            )
        )

    def in_dialog(text):
        locator = (
            By.XPATH,
            "//div[@role='dialog']//button[normalize-space(.)="
            + json.dumps(text, ensure_ascii=False)
            + "]",
        )
        wait.until(lambda d: d.find_element(*locator).is_enabled())
        browser.find_element(*locator).click()

    def fill(label, value):
        field = wait.until(
            lambda d: d.find_element(
                By.XPATH, f"//label[.//span[normalize-space()='{label}']]//input"
            )
        )
        replace_text(field, value)

    def toolbar(text):
        locator = (
            By.XPATH,
            "//*[@role='toolbar']//button[normalize-space(.)="
            + json.dumps(text, ensure_ascii=False)
            + "]",
        )
        wait.until(lambda d: d.find_element(*locator).is_enabled())
        browser.find_element(*locator).click()

    def drag(source, target):
        # Found by XPath at the moment of the drag, since a rescan may draw the rows again.
        wait.until(lambda d: d.find_element(By.XPATH, source) and d.find_element(By.XPATH, target))
        browser.execute_script(
            """
            const find = (x) => document.evaluate(x, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            const [source, target] = [find(arguments[0]), find(arguments[1])], data = new DataTransfer();
            source.dispatchEvent(new DragEvent('dragstart', {bubbles: true, dataTransfer: data}));
            target.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: data}));
            target.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: data}));
            source.dispatchEvent(new DragEvent('dragend', {bubbles: true, dataTransfer: data}));""",
            source,
            target,
        )

    browser.find_element(
        By.XPATH, "//nav[@aria-label='Folder path']//button[normalize-space()='Top level']"
    ).click()
    open_folder("Batch")
    shot(browser, "operator-files")
    # The open folder is in the address: back and forward return to it.
    assert "folder=Batch" in browser.current_url, browser.current_url
    browser.back()
    wait.until(
        lambda d: d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.endswith(
            "Top level"
        )
    )
    browser.forward()
    wait.until(
        lambda d: (
            d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.split()[-1] == "Batch"
        )
    )
    # Keyboard: arrows move, Shift extends, Ctrl+A selects all, Escape clears, Backspace opens the parent.
    row("short.wav")
    grid()
    keys(Keys.HOME)
    keys(Keys.SHIFT, Keys.END)
    wait.until(lambda d: chosen() == {"short.wav", "long.wav"})
    keys(Keys.ESCAPE)
    wait.until(lambda d: not chosen())
    keys(Keys.CONTROL, "a")
    wait.until(lambda d: chosen() == {"short.wav", "long.wav"})
    keys(Keys.ESCAPE)
    # Typing a name's first letters moves to it.
    keys("s")
    wait.until(lambda d: chosen() == {"short.wav"})
    keys(Keys.BACKSPACE)
    wait.until(
        lambda d: d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.endswith(
            "Top level"
        )
    )
    row("Batch").click()
    keys(Keys.ENTER)
    wait.until(
        lambda d: (
            d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.split()[-1] == "Batch"
        )
    )
    # A rectangle dragged from empty space selects the rows it touches.
    empty = browser.find_element(By.XPATH, "//section[@aria-label='Contents']")
    height = empty.size["height"]
    ActionChains(browser).move_to_element_with_offset(
        empty, 0, height // 2 - 5
    ).click_and_hold().move_to_element_with_offset(empty, 40, -height // 2 + 40).release().perform()
    wait.until(lambda d: chosen() == {"short.wav", "long.wav"})
    print(
        "PASS folder in the address with back and forward, keyboard navigation, type-ahead and rectangle selection"
    )
    toolbar("Rename 2 files")
    fill("Add prefix", "Verified-")
    assert "→ Verified-short.wav" in browser.find_element(By.XPATH, "//div[@role='dialog']").text
    in_dialog("Rename")
    for file in batch:
        wait.until(lambda d: (library / "Batch" / ("Verified-" + file.name)).is_file())
        assert (library / "Batch" / ("Verified-" + file.name)).read_bytes() == file.read_bytes()
        assert not (library / "Batch" / file.name).exists()
    print("PASS multi-select, batch rename preview, execution and byte preservation")

    select_rows("Verified-short.wav")
    ActionChains(browser).context_click(row("Verified-short.wav")).perform()
    menu_item("Move to…")
    wait.until(lambda d: d.find_element(By.XPATH, "//button[@aria-label='Parent folder']")).click()
    wait.until(
        lambda d: d.find_element(
            By.XPATH, "//nav[@aria-label='Destination folder']//button[normalize-space()='Second']"
        )
    ).click()
    in_dialog("Move here")
    wait.until(
        lambda d: (
            (second / "Verified-short.wav").is_file()
            and not (library / "Batch/Verified-short.wav").exists()
        )
    )
    assert (second / "Verified-short.wav").read_bytes() == batch[0].read_bytes()
    print("PASS right-click menu, folder picker and verified transfer to another library")

    toolbar("New folder")
    fill("Folder name", "Archive")
    in_dialog("Create folder")
    drag(files + "//*[@data-name='Verified-long.wav']", files + "//*[@data-name='Archive']")
    wait.until(
        lambda d: (
            (library / "Batch/Archive/Verified-long.wav").is_file()
            and not (library / "Batch/Verified-long.wav").exists()
        )
    )
    assert (library / "Batch/Archive/Verified-long.wav").read_bytes() == batch[1].read_bytes()
    # The replay folder is one setting, picked from a folder's right-click menu.
    ActionChains(browser).context_click(row("Archive")).perform()
    menu_item("Save MRR replays here")
    wait.until(lambda d: api("config")["replayFolder"] == "Batch/Archive")
    wait.until(lambda d: "replays" in row("Archive").text)
    assert not list(library.rglob(".rovertheater2-folder-*")), "nothing is written into the folder"
    print("PASS replay folder picked from the right-click menu and kept in the configuration")
    print("PASS new folder and drag and drop move")

    open_folder("Archive")
    select_rows("Verified-long.wav")
    # F2 renames in place, with the name selected without its extension.
    keys(Keys.F2)
    field = wait.until(
        lambda d: d.find_element(
            By.CSS_SELECTOR, "input[aria-label='New name for Verified-long.wav']"
        )
    )
    assert browser.execute_script(
        "return [arguments[0].selectionStart, arguments[0].selectionEnd]", field
    ) == [0, len("Verified-long")]
    field.send_keys("Kept", Keys.ENTER)
    wait.until(
        lambda d: (
            (library / "Batch/Archive/Kept.wav").is_file()
            and not (library / "Batch/Archive/Verified-long.wav").exists()
        )
    )
    wait.until(lambda d: chosen() == {"Kept.wav"})
    keys(Keys.F2)
    wait.until(
        lambda d: d.find_element(By.CSS_SELECTOR, "input[aria-label='New name for Kept.wav']")
    ).send_keys("Verified-long", Keys.ENTER)
    wait.until(lambda d: (library / "Batch/Archive/Verified-long.wav").is_file())
    print("PASS in-place rename with F2")
    # Shift+F10 opens the context menu for the focused selection.
    select_rows("Verified-long.wav")
    keys(Keys.SHIFT, Keys.F10)
    wait.until(
        lambda d: d.find_element(
            By.XPATH,
            "//*[@role='menu']//*[@role='menuitem'][span[1][normalize-space()='Move to…']]",
        )
    )
    keys(Keys.ESCAPE)
    wait.until(lambda d: not d.find_elements(By.XPATH, "//*[@role='menu']"))
    # Ctrl+X then Ctrl+V in the parent moves; a drop on the tree moves back.
    select_rows("Verified-long.wav")
    grid()
    keys(Keys.CONTROL, "x")
    wait.until(
        lambda d: d.find_element(
            By.XPATH, "//*[@role='toolbar']//button[normalize-space(.)='Paste']"
        ).is_enabled()
    )
    keys(Keys.BACKSPACE)
    wait.until(
        lambda d: (
            d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.split()[-1] == "Batch"
        )
    )
    row("Archive")
    grid()
    keys(Keys.CONTROL, "v")
    wait.until(
        lambda d: (
            (library / "Batch/Verified-long.wav").is_file()
            and not (library / "Batch/Archive/Verified-long.wav").exists()
        )
    )
    drag(
        files + "//*[@data-name='Verified-long.wav']",
        "//*[@role='treeitem']//*[@data-folder='Batch/Archive']",
    )
    wait.until(lambda d: (library / "Batch/Archive/Verified-long.wav").is_file())
    print("PASS Shift+F10 menu, cut and paste, and a drop onto the folder tree")
    open_folder("Archive")
    select_rows("Verified-long.wav")
    keys(Keys.DELETE)
    in_dialog("Move to trash")
    wait.until(lambda d: not (library / "Batch/Archive/Verified-long.wav").exists())
    click("Activity")
    restore = (
        By.XPATH,
        "//li[.//strong[normalize-space()='Delete Batch/Archive/Verified-long.wav']]//button[normalize-space()='Restore']",
    )
    wait.until(lambda d: d.find_element(*restore)).click()
    wait.until(lambda d: (library / "Batch/Archive/Verified-long.wav").is_file())
    assert (library / "Batch/Archive/Verified-long.wav").read_bytes() == batch[1].read_bytes()
    print("PASS delete to private trash with one confirmation and restore from Activity")

    # Operator uploads publish without review: through the picker, and by
    # dropping a file from the computer onto a folder.
    upload = work / "operator.wav"
    with wave.open(str(upload), "wb") as wav:
        wav.setparams((1, 2, 44100, 0, "NONE", ""))
        wav.writeframes(b"\x20\x02" * 44100)
    click("Library")
    browser.find_element(
        By.XPATH, "//nav[@aria-label='Folder path']//button[normalize-space()='Top level']"
    ).click()
    wait.until(
        lambda d: d.find_element(By.XPATH, "//nav[@aria-label='Folder path']").text.endswith(
            "Top level"
        )
    )
    browser.find_element(By.CSS_SELECTOR, "input[aria-label='Upload files']").send_keys(str(upload))
    wait.until(lambda d: (library / "operator.wav").is_file())
    assert (library / "operator.wav").read_bytes() == upload.read_bytes()
    wait.until(
        lambda d: "Added" in d.find_element(By.XPATH, "//section[@aria-label='Your uploads']").text
    )
    # Files dragged over the window name the folder under the pointer.
    browser.execute_script(
        """
        const [target, b64] = arguments, bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        window.rt2Drop = new DataTransfer();
        rt2Drop.items.add(new File([bytes], 'dropped.wav', {type: 'audio/wav'}));
        target.dispatchEvent(new DragEvent('dragenter', {bubbles: true, cancelable: true, dataTransfer: rt2Drop}));
        target.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: rt2Drop}));""",
        row("Batch"),
        base64.b64encode(upload.read_bytes()).decode(),
    )
    wait.until(lambda d: "Upload to Batch" in d.find_element(By.TAG_NAME, "body").text)
    browser.execute_script(
        """
        arguments[0].dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: rt2Drop}));""",
        row("Batch"),
    )
    assert "Upload to Batch" not in browser.find_element(By.TAG_NAME, "body").text
    wait.until(lambda d: (library / "Batch/dropped.wav").is_file())
    assert (library / "Batch/dropped.wav").read_bytes() == upload.read_bytes()
    assert not api("contributions")["items"]
    print(
        "PASS operator upload by file picker and by drop onto a folder with its overlay, published without review"
    )

    click("Libraries")
    # There is no write switch: a library is writable when its storage accepts writes.
    body = browser.find_element(By.TAG_NAME, "body").text
    assert "Writable" in body and "Allow writes" not in body, body
    # The add-library form is built from the storage adapters' declarations.
    click("Add library")
    click("Network storage")
    kind = Select(browser.find_element(By.XPATH, "//label[span='Kind']/select"))
    assert [o.text for o in kind.options] == ["SMB", "NFS", "WebDAV", "SFTP", "FTP"], [
        o.text for o in kind.options
    ]
    kind.select_by_visible_text("FTP")
    wait.until(
        lambda d: "FTP libraries are read-only here" in d.find_element(By.TAG_NAME, "body").text
    )
    assert browser.find_elements(By.XPATH, "//label[span='Port']/input")
    click("Cancel")
    print("PASS add-library form built from the storage adapters")
    click("Network")
    before = api("config")["roots"]
    click("Join shared library")
    wait.until(lambda d: api("config")["network"]["enabled"])
    assert api("config")["roots"] == before
    click("Leave shared library")
    wait.until(lambda d: not api("config")["network"]["enabled"])
    print("PASS cache-only join preserves the libraries")

    # Real directory entries exercise the scanner and page boundaries. These
    # small fixtures are for navigation only, separate from playback media.
    folder = second / "Scale"
    folder.mkdir()
    for shelf in range(250):
        for title in range(80):
            (folder / f"Fixture-{shelf:03}-{title:03}.wav").write_bytes(b"fixture")
    browser.get(ADMIN)
    click("Library")
    click("Rescan folders")
    wait.until(lambda d: api("library?q=Fixture-")["total"] == 20000)
    search = browser.find_element(By.CSS_SELECTOR, "input[type=search]")
    search.send_keys("Fixture-")
    # Every result is listed, with only the rows on screen in the page.
    wait.until(
        lambda d: (
            "20000 found"
            in d.find_element(By.XPATH, "//*[@role='toolbar']//*[@role='status']").text
        )
    )
    assert len(browser.find_elements(By.XPATH, files + "//*[@role='row'][@data-name]")) < 200
    search.send_keys("249-079")
    # Fuzzy search retains similar names. The exact title must rank first.
    first = files + "//*[@role='row'][@aria-rowindex='2']"
    wait.until(
        lambda d: (
            d.find_element(By.XPATH, first).get_attribute("data-name")
            == "Second/Scale/Fixture-249-079.wav"
        )
    )
    browser.find_element(By.XPATH, first).click()
    keys(Keys.ENTER)
    # Its folder opens, scrolled to the file and with it selected.
    wait.until(lambda d: chosen() == {"Fixture-249-079.wav"})
    assert "folder=Second%2FScale" in browser.current_url, browser.current_url
    print(
        "PASS 20000 search results in one list, search below a folder and open its folder at the file"
    )
    wait.until(
        lambda d: (
            "20000 items"
            in d.find_element(By.XPATH, "//*[@role='toolbar']//*[@role='status']").text
        )
    )
    assert len(browser.find_elements(By.XPATH, files + "//*[@role='row'][@data-name]")) < 200
    grid()
    keys(Keys.HOME)
    wait.until(lambda d: chosen() == {"Fixture-000-000.wav"})
    keys(Keys.END)
    wait.until(lambda d: chosen() == {"Fixture-249-079.wav"})
    keys(Keys.SHIFT, *[Keys.ARROW_UP] * 79)
    wait.until(
        lambda d: (
            "80 items selected" in d.find_element(By.XPATH, "//aside[@aria-label='Details']").text
        )
    )
    keys(Keys.END)
    row("Fixture-249-075.wav").click()
    ActionChains(browser).key_down(Keys.SHIFT).click(row("Fixture-249-079.wav")).key_up(
        Keys.SHIFT
    ).perform()
    wait.until(
        lambda d: (
            "5 items selected" in d.find_element(By.XPATH, "//aside[@aria-label='Details']").text
        )
    )
    print(
        "PASS a folder of 20000 files in one scrolling list, Home and End, and an 80-file range selection"
    )
    shot(browser, "operator-20000")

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
    wait.until(lambda d: "Theater network" in d.find_element(By.TAG_NAME, "body").text)
    body = browser.find_element(By.TAG_NAME, "body").text
    assert "No theaters are connected to MRR rooms yet" in body and "(this one)" in body, body
    assert "Cache network" in body and "Shared titles" in body, body
    print("PASS network status page without connected theaters")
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
            "externalRequests": "ask",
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
    assert "Nothing playing" in body and "Up next" in body and "Nothing queued" in body, body
    browser.get(ADMIN + "/status/missing")
    wait.until(
        lambda d: (
            "No theater missing on this installation" in d.find_element(By.TAG_NAME, "body").text
        )
    )
    print(
        "PASS one theater's status page from its button on the Theaters page, and an unknown theater"
    )


def main():
    with (
        tempfile.TemporaryDirectory() as temp,
        tempfile.TemporaryDirectory(dir="/media") as library,
        tempfile.TemporaryDirectory(dir="/media") as second,
    ):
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
            for arg in (
                "--headless",
                "--no-sandbox",
                "--disable-dev-shm-usage",
                "--window-size=1280,960",
            ):
                options.add_argument(arg)
            with webdriver.Chrome(
                service=Service("/usr/bin/chromedriver"), options=options
            ) as browser:
                try:
                    workflow(browser, Path(temp), Path(library), Path(second))
                except Exception:
                    shot(browser, "failure", ((1280, 960),))
                    print(
                        "Page",
                        browser.current_url,
                        browser.find_element(By.TAG_NAME, "body").text[:4000],
                    )
                    print("Console", browser.get_log("browser")[-10:])
                    print("Waiting uploads", api("contributions"))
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
