"""The operator and public pages driven in Chromium."""

from contextlib import ExitStack


class BrowserStage:
    def browser(self, run):
        tag = self.image + "-browser"
        run("docker", "build", "--build-arg", "APP_IMAGE=" + self.image, "-t", tag, "lab/browser")
        with ExitStack() as cleanup:
            cleanup.callback(run, "docker", "image", "rm", tag)
            net = self.prefix + "-browser"
            run("docker", "network", "create", "--internal", net)
            cleanup.callback(run, "docker", "network", "rm", net)
            volume = run("docker", "volume", "create", capture=True)
            cleanup.callback(run, "docker", "volume", "rm", volume)
            shaper = run(
                "docker",
                "run",
                "-d",
                "--network",
                net,
                "--user",
                "root",
                "--cap-add",
                "NET_ADMIN",
                "-v",
                volume + ":/data",
                self.image,
                "/bin/sh",
                "/app/server/shaper.sh",
                capture=True,
            )
            cleanup.callback(run, "docker", "rm", "-fv", shaper)
            cleanup.callback(run, "docker", "logs", shaper)
            screens = self.directory / "screens"
            screens.mkdir(exist_ok=True)
            screens.chmod(0o777)
            run(
                "docker",
                "run",
                "--rm",
                "--network",
                "container:" + shaper,
                "-v",
                volume + ":/data",
                "-v",
                str(screens) + ":/screens:z",
                tag,
            )
