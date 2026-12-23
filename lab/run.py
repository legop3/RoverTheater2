"""Build this checkout and run the RoverTheater2 labs: unit tests and build, one installation
with real mpv, each storage adapter, the browser lab, two households on two real MRR servers,
Compose persistence and self-update. --fast runs only the build and unit
stages. --publish pushes the tested image when every stage passes."""

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
import socket
from pathlib import Path
import subprocess
import sys
import time
import traceback
import uuid

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = "ghcr.io/legop3/rovertheater2"


def output(*command):
    return subprocess.check_output(command, cwd=ROOT)


def run_lab(command, log):
    # subprocess.run kills the child on Ctrl-C, interrupting its Compose
    # teardown. Forward one interrupt and wait for the lab's finally block.
    with subprocess.Popen(
        command, cwd=ROOT, stdout=log, stderr=log, start_new_session=True
    ) as child:
        try:
            started = time.monotonic()
            while True:
                try:
                    code = child.wait(timeout=30)
                    break
                except subprocess.TimeoutExpired:
                    with open(log.name, "rb") as snapshot:
                        snapshot.seek(max(0, os.fstat(snapshot.fileno()).st_size - 32768))
                        tail = snapshot.read().decode(errors="replace").splitlines()
                    message = next(
                        (line for line in reversed(tail) if line.strip()), "Waiting for output"
                    )
                    print(
                        f"  {Path(log.name).stem} · {int(time.monotonic() - started)} s · {message[:150]}",
                        flush=True,
                    )
        except KeyboardInterrupt:
            if child.poll() is None:
                child.terminate()
            print("Waiting for disposable lab cleanup...", flush=True)
            child.wait()
            raise
        if code:
            raise subprocess.CalledProcessError(code, command)


def source_identity():
    paths = output("git", "ls-files", "-co", "--exclude-standard", "-z").split(b"\0")
    digest = hashlib.sha256()
    # Documentation does not affect what is tested; editing it mid-run is fine.
    for raw in sorted(p for p in paths if p and not p.endswith(b".md")):
        path = ROOT / raw.decode("utf-8", "surrogateescape")
        if path.is_symlink():
            content = hashlib.sha256(os.fsencode(os.readlink(path))).digest()
            kind = b"link"
        elif path.is_file():
            hasher = hashlib.sha256()
            with path.open("rb") as file:
                while chunk := file.read(1024 * 1024):
                    hasher.update(chunk)
            content = hasher.digest()
            kind = b"file"
        else:
            continue
        digest.update(raw + b"\0" + kind + content)
    return {
        "revision": output("git", "rev-parse", "HEAD").decode().strip(),
        "worktree_sha256": digest.hexdigest(),
        "changes": output("git", "status", "--short").decode().splitlines(),
    }


class Acceptance:
    def __init__(self, args):
        self.prefix = "rt2-accept-" + uuid.uuid4().hex[:12]
        self.directory = ROOT / "operational-test-results" / self.prefix
        self.directory.mkdir(parents=True)
        self.image = "rovertheater2:" + self.prefix
        self.report = {
            "result": "running",
            "source": source_identity(),
            "quick": args.quick,
            "fast": args.fast,
            "desktop": args.desktop,
            "stages": [],
        }
        self.report["external_checks"] = {
            "live_youtube": "requested"
            if getattr(args, "live_youtube", False)
            else "not requested",
            "live_public_mrr_instances_and_replay": "requires external verification",
            "physical_display_audio": "requires external verification",
            "actual_household_wan": "requires external verification",
        }
        self.save()

    def save(self):
        temp = self.directory / "summary.tmp"
        temp.write_text(json.dumps(self.report, indent=2) + "\n")
        temp.replace(self.directory / "summary.json")

    def finish(self, interrupted=False):
        end = source_identity()
        changed = end["worktree_sha256"] != self.report["source"]["worktree_sha256"]
        if changed:
            self.report["source_at_finish"] = end
        stages = self.report["stages"]
        passed = bool(stages) and all(stage["result"] == "passed" for stage in stages)
        self.report["result"] = (
            "interrupted"
            if interrupted
            else "failed"
            if not passed
            else "source-changed"
            if changed
            else "passed"
        )
        self.save()
        lines = [
            "# RoverTheater2 acceptance",
            "",
            "**" + self.report["result"].upper() + "**",
            "",
            "Revision `" + self.report["source"]["revision"] + "`",
            "Worktree `" + self.report["source"]["worktree_sha256"] + "`",
            "Image `" + self.report.get("image_id", "build unavailable") + "`",
            "",
        ]
        if self.report.get("quick"):
            lines.extend(
                ["Quick run: build, unit, playback, sync, households and Compose stages only.", ""]
            )
        if self.report.get("fast"):
            lines.extend(["Fast run: build and unit stages only.", ""])
        if self.report.get("published"):
            lines.extend(["Published `" + self.report["published"] + "`", ""])
        if changed:
            lines.extend(
                [
                    "The working files changed during this run. The image and test files may differ.",
                    "Compare both source fingerprints in [summary.json](summary.json).",
                    "",
                ]
            )
        lines.extend(["| Stage | Result | Seconds | Evidence |", "|---|---|---:|---|"])
        for stage in stages:
            name = stage["name"]
            links = ["[Log](" + stage["log"] + ")"]
            for path in (
                name + ".json",
                name + "/summary.md",
                name + "/report.json",
                name + "/storage-runtime.json",
                name + "-docker.log",
                name + "/docker.log",
            ):
                if (self.directory / path).is_file():
                    links.append("[" + Path(path).name + "](" + path + ")")
            for report in sorted((self.directory / name).glob("*/report.json")):
                links.append(f"[report.json]({report.relative_to(self.directory)})")
            lines.append(
                f"| {name} | {stage['result']} | {stage.get('seconds', '—')} | {' · '.join(links)} |"
            )
        for stage in stages:
            if stage.get("error"):
                lines.extend(["", "### " + stage["name"], "", stage["error"][:600]])
        lines.extend(["", "## External verification", ""])
        for item, status in self.report.get("external_checks", {}).items():
            lines.append("- " + item.replace("_", " ") + " — " + status)
        lines.extend(
            [
                "",
                "The household lab runs two real MRR servers from the image the public instances run,",
                "on isolated networks. The live public instances, physical displays, ISP routing and",
                "replay delivery require separate verification.",
            ]
        )
        (self.directory / "summary.md").write_text("\n".join(lines) + "\n")
        return self.report["result"] == "passed"

    def stage(self, name, action):
        entry = {"name": name, "log": name + ".log", "result": "running", "started": time.time()}
        self.report["stages"].append(entry)
        self.save()
        print(name, flush=True)
        try:
            with (self.directory / entry["log"]).open("w") as log:

                def run(*command, capture=False):
                    print("+", *command, file=log, flush=True)
                    if not capture and "lab/households/run.py" in command:
                        return run_lab(command, log)
                    result = subprocess.run(
                        command,
                        cwd=ROOT,
                        stdout=subprocess.PIPE if capture else log,
                        stderr=log,
                        text=True,
                        check=True,
                    )
                    if capture:
                        print(result.stdout, file=log, flush=True)
                        return result.stdout.strip()

                action(run)
            entry["result"] = "passed"
        except KeyboardInterrupt:
            entry["result"] = "interrupted"
            raise
        except Exception as exc:
            entry.update(result="failed", error=str(exc))
            with (self.directory / entry["log"]).open("a") as log:
                traceback.print_exc(file=log)
        finally:
            entry["seconds"] = round(time.time() - entry["started"], 2)
            print(
                f"  {entry['result'].upper()} · {entry['seconds']} s · {entry['log']}", flush=True
            )
            self.save()
        return entry["result"] == "passed"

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

    def model(self, project, image, keep=()):
        # Preserve production commands, dependencies, privileges and shared volumes.
        # Drop every host bind (except those in keep), external interface and published port.
        model = json.loads(
            output("docker", "compose", "-f", "compose.yaml", "config", "--format", "json")
        )
        model["name"] = project
        model["volumes"] = {name: {} for name in model["volumes"]}
        model["volumes"]["fixture"] = {}
        model["networks"] = {"default": {"internal": True}}
        for service in model["services"].values():
            # The updater is Watchtower's image; its scope becomes this project,
            # so a lab updater never touches another stack on this host.
            if service["image"] == "ghcr.io/legop3/rovertheater2:latest":
                service["image"] = image
            service["labels"] = {"com.centurylinklabs.watchtower.scope": project}
            if "--scope" in (service.get("command") or []):
                service["command"][service["command"].index("--scope") + 1] = project
            service["restart"] = "no"
            service.pop("ports", None)
            if service.get("network_mode") == "host":
                service["network_mode"] = "none"
            # The mounts folder is this project's own, so a lab stack never
            # shares mounts with a theater on this host.
            service["volumes"] = [
                {**v, "source": "/run/rovertheater2/" + project}
                if v["source"] == "/run/rovertheater2/mounts"
                else v
                for v in service.get("volumes", [])
                if v["type"] == "volume"
                or v["target"] in keep
                or v["source"] == "/run/rovertheater2/mounts"
            ]
        model["services"]["theater"]["healthcheck"] = {
            "test": ["CMD", "curl", "-fsS", "http://127.0.0.1:8080/api/health"],
            "interval": "2s",
            "timeout": "5s",
            "retries": 40,
        }
        model["services"]["mounts"]["volumes"].append(
            {"type": "volume", "source": "fixture", "target": "/host"}
        )
        plan = self.directory / (project + ".json")
        plan.write_text(json.dumps(model, indent=2))
        return ["docker", "compose", "-p", project, "-f", str(plan)]

    # The empty mounts folder a lab stack leaves on the host.
    def forget(self, run, project):
        run(
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "--user",
            "0",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "label=disable",
            "-v",
            "/run/rovertheater2:/mounts",
            self.image,
            "rmdir",
            "/mounts/" + project,
        )

    def compose(self, run):
        project = self.prefix + "-compose"
        # Watchtower is healthy only once it reaches Docker; its scope is this project.
        compose = self.model(project, self.image, keep=("/var/run/docker.sock",))
        with ExitStack() as cleanup:
            cleanup.callback(self.forget, run, project)
            cleanup.callback(run, *compose, "down", "--volumes", "--remove-orphans")
            cleanup.callback(run, *compose, "logs", "--no-color")
            for action in ("seed", "verify"):
                run(
                    *compose,
                    "up",
                    "-d",
                    "--pull",
                    "never",
                    "--force-recreate",
                    "--wait",
                    "--wait-timeout",
                    "90",
                )
                if action == "seed":
                    run(
                        "docker",
                        "run",
                        "--rm",
                        "--network",
                        "none",
                        "--user",
                        "0",
                        "--cap-drop",
                        "ALL",
                        "--cap-add",
                        "CHOWN",
                        "-v",
                        project + "_fixture:/fixture",
                        self.image,
                        "sh",
                        "-ec",
                        "mkdir /fixture/Movies && chown 1000:1000 /fixture/Movies",
                    )
                for script in ("compose-persistence.mjs", "submit-fixture.mjs"):
                    run(*compose, "cp", "test/" + script, "theater:/tmp/" + script)
                run(
                    *compose,
                    "exec",
                    "-T",
                    "-e",
                    "RT2_DISPOSABLE_COMPOSE_TEST=1",
                    "theater",
                    "node",
                    "/tmp/compose-persistence.mjs",
                    action,
                )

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
                    "const {Updates}=await import('/app/server/update.mjs');"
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

    # The mount helper and the theater as in compose.yaml, with real SMB, NFS,
    # WebDAV, SFTP and FTP servers and a host folder (test/mounts-runtime.mjs).
    def mounts(self, run):
        net, folder = self.prefix + "-mounts", "/run/rovertheater2/" + self.prefix + "-mounts"
        with ExitStack() as cleanup:
            run("docker", "network", "create", "--internal", net)
            cleanup.callback(run, "docker", "network", "rm", net)
            fixtures = {}
            for name, context in (("smb", "lab/nas"), ("nfs", "lab/nfs")):
                tag = self.image + "-" + name
                run("docker", "build", "-t", tag, context)
                cleanup.callback(run, "docker", "image", "rm", tag)
                fixtures[name] = run(
                    "docker",
                    "run",
                    "-d",
                    "--network",
                    net,
                    "--network-alias",
                    name + "-fixture",
                    tag,
                    capture=True,
                )
                cleanup.callback(run, "docker", "rm", "-fv", fixtures[name])
                cleanup.callback(run, "docker", "logs", fixtures[name])
            dav = run(
                "docker",
                "run",
                "-d",
                "--network",
                net,
                "--network-alias",
                "dav-fixture",
                self.image,
                "sh",
                "-ec",
                "mkdir -p /tmp/dav/Movies && printf test-media-bytes >/tmp/dav/Movies/test.mp4 && "
                "exec rclone serve webdav /tmp/dav --addr :8080",
                capture=True,
            )
            cleanup.callback(run, "docker", "rm", "-fv", dav)
            key = run(
                "docker",
                "exec",
                fixtures["nfs"],
                "cat",
                "/etc/ssh/ssh_host_ed25519_key.pub",
                capture=True,
            )
            known = "[nfs-fixture]:2222 " + " ".join(key.split()[:2])
            volumes = {}
            for name in ("host", "socket"):
                volumes[name] = run("docker", "volume", "create", capture=True)
                cleanup.callback(run, "docker", "volume", "rm", volumes[name])
            run(
                "docker",
                "run",
                "--rm",
                "--network",
                "none",
                "--user",
                "0",
                "-v",
                volumes["host"] + ":/host",
                self.image,
                "sh",
                "-ec",
                "mkdir /host/Movies && printf test-media-bytes >/host/Movies/test.mp4 && chown -R 1000:1000 /host/Movies",
            )
            cleanup.callback(self.forget, run, self.prefix + "-mounts")
            helper = run(
                "docker",
                "run",
                "-d",
                "--network",
                net,
                "--init",
                "--user",
                "0:0",
                "--cap-drop",
                "ALL",
                "--cap-add",
                "SYS_ADMIN",
                "--cap-add",
                "DAC_READ_SEARCH",
                "--cap-add",
                "DAC_OVERRIDE",
                "--cap-add",
                "SETPCAP",
                "--cap-add",
                "SETUID",
                "--cap-add",
                "SETGID",
                "--device",
                "/dev/fuse",
                "--security-opt",
                "label=disable",
                "--security-opt",
                "apparmor=unconfined",
                "-v",
                volumes["host"] + ":/host",
                "-v",
                folder + ":/libraries:rshared",
                "-v",
                volumes["socket"] + ":/run/rt-mounts",
                "--entrypoint",
                "python3",
                self.image,
                "/app/server/mounts.py",
                capture=True,
            )
            cleanup.callback(run, "docker", "rm", "-fv", helper)
            cleanup.callback(run, "docker", "stop", "-t", "30", helper)
            cleanup.callback(run, "docker", "logs", helper)
            theater = run(
                "docker",
                "create",
                "--network",
                net,
                "--security-opt",
                "label=disable",
                "--tmpfs",
                "/media:rw,mode=1777",
                "-v",
                folder + ":/media/mounts:rslave",
                "-v",
                volumes["socket"] + ":/run/rt-mounts",
                "-e",
                "RT2_SFTP_HOST_KEY=" + known,
                self.image,
                "node",
                "/app/test/mounts-runtime.mjs",
                capture=True,
            )
            cleanup.callback(run, "docker", "rm", "-fv", theater)
            run("docker", "cp", "test", theater + ":/app/test")
            run("docker", "start", "-a", theater)
            code = int(
                run("docker", "inspect", "--format", "{{.State.ExitCode}}", theater, capture=True)
            )
            if code:
                raise subprocess.CalledProcessError(code, "mounts-runtime")

    def execute(self, args):
        print("Reports:", self.directory, flush=True)
        py = sys.executable

        def build(run):
            run("docker", "build", "-t", self.image, ".")
            self.report["image_id"] = run(
                "docker", "image", "inspect", "--format", "{{.Id}}", self.image, capture=True
            )

        try:
            self.stage(
                "compose-validation", lambda run: run("docker", "compose", "config", "--quiet")
            )
            if self.stage("build", build):
                tests = sorted("/app/test/" + p.name for p in (ROOT / "test").glob("*.test.mjs"))
                self.stage(
                    "node-tests", lambda run: self.container(run, ["node", "--test", *tests])
                )
                if args.quick:
                    # Playback, sync, households and the pasteable Compose stack: enough for a small change.
                    for name in ("runtime", "groups-runtime"):
                        self.stage(
                            name,
                            lambda run: self.container(run, ["node", "/app/test/" + name + ".mjs"]),
                        )
                    self.stage("households", lambda run: self.households(run, args))
                    self.stage("compose-persistence", self.compose)
                    self.stage("self-update", self.self_update)
                elif not args.fast:
                    self.full(args, py)
                self.publish(args)
        finally:
            if self.report.get("image_id"):
                self.stage(
                    "remove-local-image", lambda run: run("docker", "image", "rm", self.image)
                )
            passed = self.finish(interrupted=sys.exc_info()[0] is not None)
            print(self.report["result"], self.directory / "summary.md", flush=True)
            if self.report.get("published"):
                print("Published", self.report["published"], flush=True)
        return 0 if passed else 1

    def full(self, args, py):
        for name in ("runtime", "large-library-runtime", "groups-runtime"):
            self.stage(
                name,
                lambda run, name=name: self.container(run, ["node", "/app/test/" + name + ".mjs"]),
            )
        self.stage(
            "full-disk-runtime",
            lambda run: self.container(
                run,
                ["node", "/app/test/full-disk-runtime.mjs"],
                env=["RT2_DISPOSABLE_FULL_DISK=1"],
                tmpfs="/media:rw,size=8m,mode=1777",
            ),
        )
        if args.live_youtube:
            live = self.stage(
                "youtube-live",
                lambda run: self.container(
                    run, ["node", "/app/test/youtube-live-runtime.mjs"], network="bridge"
                ),
            )
            self.report["external_checks"]["live_youtube"] = "passed" if live else "failed"
        self.stage("compose-persistence", self.compose)
        self.stage("self-update", self.self_update)
        self.stage("browser", self.browser)
        self.stage("mounts", self.mounts)
        self.stage(
            "storage",
            lambda run: run(
                py,
                "lab/storage/run.py",
                "--image",
                self.image,
                "--no-pull",
                "--report-dir",
                self.directory / "storage",
            ),
        )
        self.stage("households", lambda run: self.households(run, args))

    # Two real MRR servers and three installations (lab/households/run.py).
    def households(self, run, args):
        extra = ["--desktop"] if args.desktop else []
        if args.hold:
            extra += ["--hold", str(args.hold)]
        run(
            sys.executable,
            "lab/households/run.py",
            "--image",
            self.image,
            "--results",
            str(self.directory / "households"),
            *extra,
        )

    # Push the image these stages tested, only if every stage passed and the
    # files are still those of the pushed main commit.
    def publish(self, args):
        if not args.publish:
            return
        if any(stage["result"] != "passed" for stage in self.report["stages"]):
            print("Not publishing: a stage failed", flush=True)
            return
        if source_identity()["worktree_sha256"] != self.report["source"]["worktree_sha256"]:
            print("Not publishing: files changed during the run", flush=True)
            return

        def push(run):
            revision = self.report["source"]["revision"][:12]
            for tag in ("latest", "sha-" + revision):
                run("docker", "tag", self.image, REGISTRY + ":" + tag)
                run("docker", "push", REGISTRY + ":" + tag)
            digests = json.loads(
                run(
                    "docker",
                    "image",
                    "inspect",
                    "--format",
                    "{{json .RepoDigests}}",
                    REGISTRY + ":sha-" + revision,
                    capture=True,
                )
            )
            self.report["published"] = next(d for d in digests if d.startswith(REGISTRY + "@"))
            run("docker", "image", "rm", REGISTRY + ":sha-" + revision)

        self.stage("publish", push)


# Publishing requires the checkout to be exactly the pushed main commit.
def releasable():
    if output("git", "status", "--porcelain").strip():
        return "Commit or stash every change first."
    if output("git", "rev-parse", "--abbrev-ref", "HEAD").decode().strip() != "main":
        return "Switch to main first."
    subprocess.run(["git", "fetch", "-q", "origin", "main"], cwd=ROOT, check=True)
    if output("git", "rev-parse", "HEAD") != output("git", "rev-parse", "origin/main"):
        return "Push main first, so the published image matches a commit on GitHub."
    login = subprocess.run(
        ["docker", "login", "ghcr.io"], cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True
    )
    if login.returncode:
        return (
            "Log in to ghcr.io first: gh auth refresh -s write:packages && "
            "gh auth token | docker login ghcr.io -u legop3 --password-stdin"
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--desktop",
        action="store_true",
        help="Show the household lab's theaters as mpv windows on this desktop",
    )
    parser.add_argument(
        "--hold",
        type=int,
        default=0,
        help="Seconds to keep the household lab running after its checks, to watch it",
    )
    parser.add_argument(
        "--live-youtube",
        action="store_true",
        help="Also exercise the public yt-dlp updater, YouTube search and mpv playback with Internet access",
    )
    parser.add_argument(
        "--compose-smoke-image",
        help="Only test Compose recreation and self-update with an existing local image",
    )
    parser.add_argument(
        "--only",
        default="compose-persistence,self-update",
        help="With --compose-smoke-image: the stages to run (compose-persistence, self-update, mounts, browser)",
    )
    parser.add_argument(
        "--quick",
        action="store_true",
        help="Only build, unit, playback, sync, households and Compose stages",
    )
    parser.add_argument(
        "--fast",
        action="store_true",
        help="Only build and unit stages: for a small standalone change",
    )
    parser.add_argument(
        "--publish",
        action="store_true",
        help="If every stage passes, push the tested image to "
        + REGISTRY
        + " as latest and sha-<commit>",
    )
    options = parser.parse_args()
    if options.compose_smoke_image and options.live_youtube:
        parser.error("Live YouTube requires the full suite")
    if options.compose_smoke_image:
        suite = Acceptance(options)
        suite.image = options.compose_smoke_image
        suite.report["image_id"] = (
            output("docker", "image", "inspect", "--format", "{{.Id}}", suite.image)
            .decode()
            .strip()
        )
        print("Reports:", suite.directory, flush=True)
        stages = {
            "compose-persistence": suite.compose,
            "self-update": suite.self_update,
            "mounts": suite.mounts,
            "browser": suite.browser,
        }
        for name in options.only.split(","):
            if not suite.stage(name, stages[name]):
                print((suite.directory / (name + ".log")).read_text()[-8000:])
        ok = suite.finish()
        sys.exit(0 if ok else 1)
    if (options.quick or options.fast) and options.live_youtube:
        parser.error("--quick and --fast run a fixed set of stages")
    if options.publish and (problem := releasable()):
        parser.error(problem)
    sys.exit(Acceptance(options).execute(options))
