"""Operator uploads, drops from the computer, and adding a library."""

import base64
import wave
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import Select
from common import ADMIN, api


def operator_uploads(w):
    browser, click, library, row, second, wait, work = (
        w.browser,
        w.click,
        w.library,
        w.row,
        w.second,
        w.wait,
        w.work,
    )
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
    w.search = search
