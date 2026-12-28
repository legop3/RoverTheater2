"""The file manager's helpers: rows, selection, menus, keys, dialogs and drags."""

import json
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from common import shot


def file_manager(w):
    browser, replace_text, wait = w.browser, w.replace_text, w.wait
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
    w.chosen = chosen
    w.drag = drag
    w.files = files
    w.fill = fill
    w.grid = grid
    w.in_dialog = in_dialog
    w.keys = keys
    w.menu_item = menu_item
    w.open_folder = open_folder
    w.row = row
    w.select_rows = select_rows
    w.toolbar = toolbar
