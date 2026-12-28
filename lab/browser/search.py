"""Large folders, fuzzy search and opening a result's folder."""

from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from common import shot


def search_results(w):
    browser, chosen, files, grid, keys, row, search, wait = (
        w.browser,
        w.chosen,
        w.files,
        w.grid,
        w.keys,
        w.row,
        w.search,
        w.wait,
    )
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
