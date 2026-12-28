"""Watchtower and the Docker socket against a local registry."""

from contextlib import ExitStack
import json
import socket
from pathlib import Path
import subprocess
import time


class SelfUpdateStage:
    def self_update(self, run):
        # Watchtower and the Docker socket against a local registry, asked by the
        # theater's own update module: a check with nothing new changes nothing,
        # an update with nothing new restarts nothing, a new image is found by a
        # check without restarting anything, and an update moves every container
        # of the stack to it. The registry runs in the updater's network namespace
        # on one port, so Docker and Watchtower both reach it at localhost.
        project = self.prefix + "-update"
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        repo = "localhost:" + str(port) + "/rt2-update-test:latest"
        with ExitStack() as cleanup:
            built = []

            def publish(lines):
                folder = self.directory / ("update-image-" + str(len(built)))
                folder.mkdir(exist_ok=True)
                (folder / "Dockerfile").write_text(
                    "FROM " + self.image + "\n" + "\n".join(lines) + "\n"
                )
                run("docker", "build", "-t", repo, str(folder))
                for _ in range(10):
                    try:
                        run("docker", "push", repo)
                        break
                    except subprocess.CalledProcessError:
                        time.sleep(1)
                else:
                    raise RuntimeError("Could not push to the local registry")
                # Containers run pulled images, as in production.
                run("docker", "image", "rm", repo)
                run("docker", "pull", repo)
                built.append(
                    run("docker", "image", "inspect", "--format", "{{.Id}}", repo, capture=True)
                )
                cleanup.callback(
                    lambda i=built[-1]: subprocess.run(
                        ["docker", "image", "rm", "-f", i], capture_output=True
                    )
                )
                return built[-1]

            def containers():
                ids = run(
                    "docker",
                    "ps",
                    "-aq",
                    "--filter",
                    "label=com.docker.compose.project=" + project,
                    capture=True,
                ).split()
                return {
                    c["Name"]: c for c in json.loads(run("docker", "inspect", *ids, capture=True))
                }

            def ours():
                return {n: c for n, c in containers().items() if "-updater-" not in n}

            def ask(action):
                script = (
                    "const {Updates}=await import('/app/server/app/update.mjs');"
                    "const u=new Updates({config:()=>({updates:{daily:false,hour:4}})},{sleep:async()=>{}});"
                    "const r="
                    + ("await u.check()" if action == "check" else "await u.apply()")
                    + ";"
                    "console.log(JSON.stringify({r,last:u.last}))"
                )
                try:
                    out = run(
                        *compose,
                        "exec",
                        "-T",
                        "theater",
                        "node",
                        "--input-type=module",
                        "-e",
                        script,
                        capture=True,
                    )
                except subprocess.CalledProcessError:
                    # An update stops the theater the command runs in.
                    if action == "check":
                        raise
                    return None
                return json.loads(out.strip().splitlines()[-1])

            def settled(image):
                deadline = time.time() + 240
                while time.time() < deadline:
                    now = ours()
                    if (
                        len(now) == 4
                        and all(c["Image"] == image and c["State"]["Running"] for c in now.values())
                        and now["/" + project + "-theater-1"]["State"]["Health"]["Status"]
                        == "healthy"
                    ):
                        return now
                    time.sleep(3)
                raise RuntimeError(
                    "Containers did not settle on "
                    + image
                    + ": "
                    + json.dumps(
                        {n: [c["Image"], c["State"]["Status"]] for n, c in containers().items()}
                    )
                )

            model = self.model(project, repo, keep=("/var/run/docker.sock",))
            plan = json.loads(Path(model[-1]).read_text())
            updater = plan["services"]["updater"]
            updater["command"] += ["--registry-tls-skip"]
            updater["networks"] = {"default": {}, "registry": {}}
            updater["ports"] = ["127.0.0.1:%d:%d" % (port, port)]
            plan["networks"]["registry"] = {}
            Path(model[-1]).write_text(json.dumps(plan, indent=2))
            compose = model
            # The first image exists before the stack; the registry joins it after.
            run("docker", "tag", self.image, repo)
            cleanup.callback(
                lambda: subprocess.run(["docker", "image", "rm", repo], capture_output=True)
            )
            cleanup.callback(self.forget, run, project)
            cleanup.callback(run, *compose, "down", "--volumes", "--remove-orphans")
            cleanup.callback(run, *compose, "logs", "--no-color")
            run(*compose, "up", "-d", "--pull", "never", "--wait", "--wait-timeout", "120")
            registry = run(
                "docker",
                "run",
                "-d",
                "--network",
                "container:" + project + "-updater-1",
                "-e",
                "REGISTRY_HTTP_ADDR=0.0.0.0:%d" % port,
                "registry:2",
                capture=True,
            )
            cleanup.callback(run, "docker", "rm", "-fv", registry)
            v1 = publish([])
            run(
                *compose,
                "up",
                "-d",
                "--pull",
                "never",
                "--force-recreate",
                "--wait",
                "--wait-timeout",
                "120",
                "theater",
                "mounts",
                "bandwidth",
                "lan-discovery",
            )
            before = {n: c["Id"] for n, c in settled(v1).items()}
            first = ask("check")
            assert first["r"] is False and first["last"]["state"] == "current", first
            assert first["last"]["running"]["digest"], first
            ask("apply")
            assert {n: c["Id"] for n, c in ours().items()} == before, (
                "nothing new must not restart anything"
            )
            v2 = publish(["LABEL rt2.update-test=v2"])
            found = ask("check")
            assert found["r"] is True and found["last"]["state"] == "available", found
            assert {n: c["Id"] for n, c in ours().items()} == before, (
                "a check must not restart anything"
            )
            ask("apply")
            after = settled(v2)
            assert all(after[n]["Id"] != before[n] for n in before), (
                "every container of the stack is new"
            )
            again = ask("check")
            assert (
                again["r"] is False
                and again["last"]["running"]["digest"] != first["last"]["running"]["digest"]
            ), again
