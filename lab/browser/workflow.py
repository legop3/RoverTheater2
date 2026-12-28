"""Headless Chromium acceptance against both production HTTP listeners."""

from pathlib import Path
import subprocess
import tempfile
import time
from types import SimpleNamespace
from urllib.error import URLError

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from public_uploads import public_uploads
from approval import approval
from review import review
from file_manager import file_manager
from navigation import navigation
from editing import editing
from operator_uploads import operator_uploads
from search import search_results
from pages import pages
from common import api, shot


def workflow(browser, work, library, second):
    w = SimpleNamespace(browser=browser, work=work, library=library, second=second)
    for step in (
        public_uploads,
        approval,
        review,
        file_manager,
        navigation,
        editing,
        operator_uploads,
        search_results,
        pages,
    ):
        step(w)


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
