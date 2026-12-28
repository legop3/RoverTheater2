"""Review against the library, and duplicates sharing a CID."""

from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import Select
from common import api


def review(w):
    batch, browser, click, identical, library, wait = (
        w.batch,
        w.browser,
        w.click,
        w.identical,
        w.library,
        w.wait,
    )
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
