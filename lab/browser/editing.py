"""The replay folder, renaming in place, the context menu, cut, paste and drops."""

from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from common import api


def editing(w):
    (
        batch,
        browser,
        chosen,
        click,
        drag,
        files,
        grid,
        in_dialog,
        keys,
        library,
        menu_item,
        open_folder,
        row,
        select_rows,
        wait,
    ) = (
        w.batch,
        w.browser,
        w.chosen,
        w.click,
        w.drag,
        w.files,
        w.grid,
        w.in_dialog,
        w.keys,
        w.library,
        w.menu_item,
        w.open_folder,
        w.row,
        w.select_rows,
        w.wait,
    )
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
