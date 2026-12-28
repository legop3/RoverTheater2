"""Every stage by name, and a test script run in the built image."""

import subprocess
import sys
from acceptance.common import ROOT


class Stages:
    def container(self, run, command, network="none", env=(), tmpfs=None):
        # /media belongs to root in the image; runtimes attach plain folders in it.
        args = ["docker", "create", "--network", network, "--tmpfs", tmpfs or "/media:rw,mode=1777"]
        for value in env:
            args.extend(["--env", value])
        container = run(*args, self.image, *command, capture=True)
        try:
            run("docker", "cp", "test", container + ":/app/test")
            run("docker", "start", "-a", container)
            code = int(
                run("docker", "inspect", "--format", "{{.State.ExitCode}}", container, capture=True)
            )
            if code:
                raise subprocess.CalledProcessError(code, command)
        finally:
            run("docker", "rm", "-fv", container)

    def stages(self, args):
        def runtime(name, **options):
            return lambda run: self.container(
                run, ["node", "/app/test/runtime/" + name + ".mjs"], **options
            )

        tests = sorted(
            "/app/" + str(p.relative_to(ROOT)) for p in (ROOT / "test/unit").rglob("*.test.mjs")
        )
        households = ["--desktop"] if args.desktop else []
        if args.hold:
            households += ["--hold", str(args.hold)]
        return {
            "node-tests": lambda run: self.container(run, ["node", "--test", *tests]),
            "runtime": runtime("runtime"),
            "large-library-runtime": runtime("large-library-runtime"),
            "groups-runtime": runtime("groups-runtime"),
            "full-disk-runtime": runtime(
                "full-disk-runtime",
                env=["RT2_DISPOSABLE_FULL_DISK=1"],
                tmpfs="/media:rw,size=8m,mode=1777",
            ),
            "storage-runtime": runtime("storage-runtime", env=["RT2_DISPOSABLE_STORAGE_TEST=1"]),
            "youtube-live": runtime("youtube-live-runtime", network="bridge"),
            "compose-persistence": self.compose,
            "self-update": self.self_update,
            "browser": self.browser,
            "mounts": self.mounts,
            # Two real MRR servers and three installations (lab/households/run.py).
            "households": lambda run: run(
                sys.executable,
                "lab/households/run.py",
                "--image",
                self.image,
                "--results",
                str(self.directory / "households"),
                *households,
            ),
        }
