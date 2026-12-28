"""The address, keyboard selection, type-to-find and rectangle selection."""

from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys


def navigation(w):
    (
        batch,
        browser,
        chosen,
        drag,
        files,
        fill,
        grid,
        in_dialog,
        keys,
        library,
        menu_item,
        row,
        second,
        select_rows,
        toolbar,
        wait,
    ) = (
        w.batch,
        w.browser,
        w.chosen,
        w.drag,
        w.files,
        w.fill,
        w.grid,
        w.in_dialog,
        w.keys,
        w.library,
        w.menu_item,
        w.row,
        w.second,
        w.select_rows,
        w.toolbar,
        w.wait,
    )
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
