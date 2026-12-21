"""Build this checkout and run the disposable RoverTheater2 acceptance labs."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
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
    with subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=log,
                          start_new_session=True) as child:
        try:
            started = time.monotonic()
            while True:
                try:
                    code = child.wait(timeout=30)
                    break
                except subprocess.TimeoutExpired:
                    with open(log.name,"rb") as snapshot:
                        snapshot.seek(max(0,os.fstat(snapshot.fileno()).st_size-32768))
                        tail = snapshot.read().decode(errors="replace").splitlines()
                    message = next((line for line in reversed(tail) if line.strip()),"Waiting for output")
                    print(f"  {Path(log.name).stem} · {int(time.monotonic()-started)} s · {message[:150]}",flush=True)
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
    return {"revision": output("git", "rev-parse", "HEAD").decode().strip(),
            "worktree_sha256": digest.hexdigest(),
            "changes": output("git", "status", "--short").decode().splitlines()}


class Acceptance:
    def __init__(self, args):
        self.prefix = "rt2-accept-" + uuid.uuid4().hex[:12]
        self.directory = ROOT / "operational-test-results" / self.prefix
        self.directory.mkdir(parents=True)
        self.image = "rovertheater2:" + self.prefix
        self.report = {"result": "running", "source": source_identity(), "quick": args.quick,
                       "seed": args.seed, "household_seconds": args.seconds, "sustained": args.sustained, "stages": []}
        self.report["external_checks"] = {
            "live_youtube": "requested" if getattr(args,"live_youtube",False) else "not requested",
            "upstream_mrr_and_replay": "requires external verification",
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
        self.report["result"] = ("interrupted" if interrupted else "failed" if not passed else
                                 "source-changed" if changed else "passed")
        self.save()
        lines = ["# RoverTheater2 acceptance", "", "**" + self.report["result"].upper() + "**", "",
                 "Revision `" + self.report["source"]["revision"] + "`",
                 "Worktree `" + self.report["source"]["worktree_sha256"] + "`",
                 "Image `" + self.report.get("image_id","build unavailable") + "`",
                 "Seed `" + str(self.report["seed"]) + "`", ""]
        if self.report.get("quick"):
            lines.extend(["Quick run: build, unit, playback, sync and Compose stages only.", ""])
        if self.report.get("published"):
            lines.extend(["Published `" + self.report["published"] + "`", ""])
        if changed:
            lines.extend(["The working files changed during this run. The image and test files may differ.",
                          "Compare both source fingerprints in [summary.json](summary.json).",""])
        lines.extend(["| Stage | Result | Seconds | Evidence |","|---|---|---:|---|"])
        for stage in stages:
            name = stage["name"]
            links = ["[Log](" + stage["log"] + ")"]
            for path in (name+".json", name+"/summary.md", name+"/report.json",
                         name+"/storage-runtime.json",name+"-docker.log",name+"/docker.log"):
                if (self.directory/path).is_file():
                    links.append("["+Path(path).name+"]("+path+")")
            for report in sorted((self.directory/name).glob("*/summary.md")):
                for filename in ("summary.md","report.json","docker.log"):
                    resource=report.parent/filename
                    if resource.is_file():
                        links.append(f"[{filename}]({resource.relative_to(self.directory)})")
            lines.append(f'| {name} | {stage["result"]} | {stage.get("seconds","—")} | {" · ".join(links)} |')
        for stage in stages:
            if stage.get("error"):
                lines.extend(["", "### "+stage["name"], "", stage["error"][:600]])
        lines.extend(["","## External verification",""])
        for item, status in self.report.get("external_checks",{}).items():
            lines.append("- "+item.replace("_"," ")+" — "+status)
        lines.extend(["","The network lab uses isolated household networks and a simulated MRR service.",
                      "Live MRR, physical displays, ISP routing and external replay delivery require separate verification."])
        (self.directory/"summary.md").write_text("\n".join(lines)+"\n")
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
                    if not capture and "lab/integrated/operational.py" in command:
                        return run_lab(command, log)
                    result = subprocess.run(command, cwd=ROOT, stdout=subprocess.PIPE if capture else log,
                                            stderr=log, text=True, check=True)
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
            with (self.directory/entry["log"]).open("a") as log:
                traceback.print_exc(file=log)
        finally:
            entry["seconds"] = round(time.time() - entry["started"], 2)
            print(f"  {entry['result'].upper()} · {entry['seconds']} s · {entry['log']}",flush=True)
            self.save()
        return entry["result"] == "passed"

    def container(self, run, command, network="none", env=(), tmpfs=None):
        args = ["docker", "create", "--network", network]
        if tmpfs:
            args.extend(["--tmpfs",tmpfs])
        for value in env:
            args.extend(["--env", value])
        container = run(*args, self.image, *command, capture=True)
        try:
            run("docker", "cp", "test", container + ":/app/test")
            run("docker", "start", "-a", container)
            code = int(run("docker", "inspect", "--format", "{{.State.ExitCode}}", container, capture=True))
            if code:
                raise subprocess.CalledProcessError(code, command)
        finally:
            run("docker", "rm", "-fv", container)

    def model(self, project, image, keep=()):
        # Preserve production commands, dependencies, privileges and shared volumes.
        # Drop every host bind (except those in keep), external interface and published port.
        model = json.loads(output("docker", "compose", "-f", "compose.yaml", "config", "--format", "json"))
        model["name"] = project
        model["volumes"] = {name: {} for name in model["volumes"]}
        model["volumes"]["fixture"] = {}
        model["networks"] = {"default": {"internal": True}}
        for service in model["services"].values():
            service["image"] = image
            service["restart"] = "no"
            service.pop("ports", None)
            if service.get("network_mode") == "host":
                service["network_mode"] = "none"
            service["volumes"] = [v for v in service.get("volumes", []) if v["type"] == "volume" or v["target"] in keep]
        model["services"]["theater"]["healthcheck"] = {
            "test": ["CMD", "curl", "-fsS", "http://127.0.0.1:8080/api/health"],
            "interval": "2s", "timeout": "5s", "retries": 40}
        model["services"]["host-storage"]["volumes"].append({"type": "volume", "source": "fixture", "target": "/host"})
        plan = self.directory / (project + ".json")
        plan.write_text(json.dumps(model, indent=2))
        return ["docker", "compose", "-p", project, "-f", str(plan)]

    def compose(self, run):
        project = self.prefix + "-compose"
        compose = self.model(project, self.image)
        with ExitStack() as cleanup:
            cleanup.callback(run, *compose, "down", "--volumes", "--remove-orphans")
            cleanup.callback(run, *compose, "logs", "--no-color")
            for action in ("seed", "verify"):
                run(*compose, "up", "-d", "--pull", "never", "--force-recreate", "--wait", "--wait-timeout", "90")
                if action == "seed":
                    run("docker", "run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL",
                        "--cap-add", "CHOWN", "-v", project + "_fixture:/fixture", self.image,
                        "sh", "-ec", "mkdir /fixture/Movies && chown 1000:1000 /fixture/Movies")
                for script in ("compose-persistence.mjs", "submit-fixture.mjs"):
                    run(*compose, "cp", "test/" + script, "theater:/tmp/" + script)
                run(*compose, "exec", "-T", "-e", "RT2_DISPOSABLE_COMPOSE_TEST=1",
                    "theater", "node", "/tmp/compose-persistence.mjs", action)

    def self_update(self, run):
        # The real updater and Docker socket against a local registry: a check with
        # nothing new changes nothing, an apply moves every container to the new
        # image, and a new image whose theater cannot start is rolled back.
        project = self.prefix + "-update"
        volume = project + "_update"
        with ExitStack() as cleanup:
            registry = run("docker", "run", "-d", "-p", "127.0.0.1::5000", "registry:2", capture=True)
            cleanup.callback(run, "docker", "rm", "-fv", registry)
            port = run("docker", "port", registry, "5000", capture=True).split(":")[-1]
            repo = "localhost:" + port + "/rt2-update-test:latest"
            built, derived = [], []
            cleanup.callback(lambda: [subprocess.run(["docker", "image", "rm", "-f", i], capture_output=True) for i in derived])
            def publish(lines):
                if lines:
                    folder = self.directory / ("update-image-" + str(len(built)))
                    folder.mkdir(exist_ok=True)
                    (folder / "Dockerfile").write_text("FROM " + self.image + "\n" + "\n".join(lines) + "\n")
                    run("docker", "build", "-t", repo, str(folder))
                    derived.append(run("docker", "image", "inspect", "--format", "{{.Id}}", repo, capture=True))
                else:
                    run("docker", "tag", self.image, repo)
                built.append(run("docker", "image", "inspect", "--format", "{{.Id}}", repo, capture=True))
                for _ in range(10):
                    try:
                        run("docker", "push", repo)
                        return built[-1]
                    except subprocess.CalledProcessError:
                        time.sleep(1)
                raise RuntimeError("Could not push to the local registry")
            def containers():
                ids = run("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + project, capture=True).split()
                return {c["Name"]: c for c in json.loads(run("docker", "inspect", *ids, capture=True))}
            def request(mode):
                rid = uuid.uuid4().hex
                body = json.dumps({"id": rid, "mode": mode})
                run("docker", "run", "--rm", "--network", "none", "-v", volume + ":/u", reader, "sh", "-c",
                    "printf '%s' '" + body + "' > /u/request.json.tmp && mv /u/request.json.tmp /u/request.json")
                deadline = time.time() + 400
                while time.time() < deadline:
                    try:
                        status = json.loads(run("docker", "run", "--rm", "--network", "none", "-v", volume + ":/u",
                                                reader, "cat", "/u/status.json", capture=True))
                    except (subprocess.CalledProcessError, json.JSONDecodeError):
                        status = {}
                    if status.get("request") == rid and status.get("state") in ("current", "available", "updated", "failed"):
                        return status
                    time.sleep(3)
                raise RuntimeError("The updater did not answer " + mode)
            def settled(image):
                deadline = time.time() + 180
                while time.time() < deadline:
                    now = containers()
                    if (len(now) == 6 and not any(n.endswith("-rt2-old") for n in now)
                            and all(c["Image"] == image and c["State"]["Running"] for c in now.values())
                            and now["/" + project + "-theater-1"]["State"]["Health"]["Status"] == "healthy"):
                        return now
                    time.sleep(3)
                raise RuntimeError("Containers did not settle on " + image + ": " + json.dumps(
                    {n: [c["Image"], c["State"]["Status"]] for n, c in containers().items()}))

            cleanup.callback(lambda: subprocess.run(["docker", "image", "rm", repo], capture_output=True))
            # The updater deletes an old image nothing uses. A second tag keeps
            # this run's build image (Docker refuses to delete a multiply tagged ID).
            reader = self.image + "-update-reader"
            run("docker", "tag", self.image, reader)
            cleanup.callback(lambda: subprocess.run(["docker", "image", "rm", reader], capture_output=True))
            v1 = publish([])
            compose = self.model(project, repo, keep=("/var/run/docker.sock",))
            cleanup.callback(run, *compose, "down", "--volumes", "--remove-orphans")
            cleanup.callback(run, *compose, "logs", "--no-color")
            run(*compose, "up", "-d", "--pull", "never", "--wait", "--wait-timeout", "90")
            before = {n: c["Id"] for n, c in settled(v1).items()}
            assert request("check")["state"] == "current"
            assert request("apply")["state"] == "current"
            assert {n: c["Id"] for n, c in containers().items()} == before, "nothing new must not restart anything"
            v2 = publish(["LABEL rt2.update-test=v2"])
            assert request("check")["state"] == "available"
            assert {n: c["Id"] for n, c in containers().items()} == before, "a check must not restart anything"
            assert request("apply")["state"] == "updated"
            after = settled(v2)
            assert all(after[n]["Id"] != before[n] for n in before), "every container, the updater included, is new"
            publish(["USER root", "RUN echo 'process.exit(3)' > /app/server/main.mjs", "USER node"])
            failed = request("apply")
            assert failed["state"] == "failed" and "restored" in failed["error"], failed
            assert {n: c["Id"] for n, c in settled(v2).items()} == {n: c["Id"] for n, c in after.items()}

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
            shaper = run("docker", "run", "-d", "--network", net, "--user", "root",
                         "--cap-add", "NET_ADMIN", "-v", volume + ":/data", self.image,
                         "/bin/sh", "/app/server/shaper.sh", capture=True)
            cleanup.callback(run, "docker", "rm", "-fv", shaper)
            cleanup.callback(run, "docker", "logs", shaper)
            run("docker", "run", "--rm", "--network", "container:" + shaper,
                "-v", volume + ":/data", tag)

    def native(self, run, protocol, script):
        tag = self.image + "-" + protocol
        run("docker", "build", "-t", tag, "lab/" + protocol)
        with ExitStack() as cleanup:
            cleanup.callback(run, "docker", "image", "rm", tag)
            if protocol == "nas":
                network = self.prefix + "-smb"
                run("docker", "network", "create", "--internal", network)
                cleanup.callback(run, "docker", "network", "rm", network)
                args = ["--network", network, "--network-alias", "nas-fixture"]
            else:
                args = ["--network", "none", "--cap-drop", "ALL"]
            fixture = run("docker", "run", "-d", *args, tag, capture=True)
            cleanup.callback(run, "docker", "rm", "-fv", fixture)
            cleanup.callback(run, "docker", "logs", fixture)
            self.container(run, ["node", "/app/test/" + script],
                           network if protocol == "nas" else "container:" + fixture)

    def execute(self, args):
        print("Reports:", self.directory, flush=True)
        py = sys.executable
        def build(run):
            run("docker", "build", "-t", self.image, ".")
            self.report["image_id"] = run("docker", "image", "inspect", "--format", "{{.Id}}",
                                          self.image, capture=True)

        try:
            self.stage("compose-validation", lambda run: run("docker", "compose", "config", "--quiet"))
            for script in ("lab/test_acceptance.py", "test/router-mapping-test.py", "test/host-mount-test.py",
                           "test/pending-files.py", "lab/integrated/test_fixture_cache.py",
                           "lab/integrated/test_metrics.py"):
                self.stage(Path(script).stem, lambda run: run(py, script))
            if self.stage("build", build):
                tests = sorted("/app/test/" + p.name for p in (ROOT / "test").glob("*.test.mjs"))
                self.stage("node-tests", lambda run: self.container(run, ["node", "--test", *tests]))
                if args.quick:
                    # Playback, sync and the pasteable Compose stack: enough for a small change.
                    for name in ("runtime", "groups-runtime"):
                        self.stage(name, lambda run: self.container(run, ["node", "/app/test/" + name + ".mjs"]))
                    self.stage("compose-persistence", self.compose)
                    self.stage("self-update", self.self_update)
                else:
                    self.full(args, py)
                self.publish(args)
        finally:
            if self.report.get("image_id"):
                self.stage("remove-local-image", lambda run: run("docker", "image", "rm", self.image))
            passed = self.finish(interrupted=sys.exc_info()[0] is not None)
            print(self.report["result"], self.directory / "summary.md", flush=True)
            if self.report.get("published"):
                print("Published", self.report["published"], flush=True)
        return 0 if passed else 1

    def full(self, args, py):
        for name in ("runtime", "large-library-runtime", "groups-runtime", "host-storage-runtime", "progressive-runtime"):
            self.stage(name, lambda run: self.container(run, ["node", "/app/test/" + name + ".mjs"],
                       env=["RT2_DISPOSABLE_PROGRESSIVE_TEST=1"] if name == "progressive-runtime" else []))
        self.stage("full-disk-runtime",lambda run:self.container(
            run,["node","/app/test/full-disk-runtime.mjs"],
            env=["RT2_DISPOSABLE_FULL_DISK=1"],tmpfs="/media:rw,size=8m,mode=1777"))
        if args.live_youtube:
            live = self.stage("youtube-live",lambda run:self.container(
                run,["node","/app/test/youtube-live-runtime.mjs"],network="bridge"))
            self.report["external_checks"]["live_youtube"] = "passed" if live else "failed"
        self.stage("compose-persistence", self.compose)
        self.stage("self-update", self.self_update)
        self.stage("browser", self.browser)
        self.stage("smb", lambda run: self.native(run, "nas", "nas-runtime.mjs"))
        self.stage("nfs-webdav", lambda run: self.native(run, "nfs", "native-storage-runtime.mjs"))
        self.stage("storage", lambda run: run(py, "lab/storage/run.py", "--image", self.image,
                   "--no-pull", "--storage-only", "--report-dir", self.directory / "storage"))
        self.stage("integrated", lambda run: run(py, "lab/integrated/run.py", "--image", self.image,
                   "--no-pull", "--report", self.directory / "integrated.json"))
        for count in (4, 10, 20) if args.sustained else (4,):
            self.stage("households-" + str(count), lambda run: run(py, "lab/integrated/operational.py",
                       "--image", self.image, "--no-pull", "--installations", str(count),
                       "--seconds", str(args.seconds), "--seed", str(args.seed),
                       "--report-dir", self.directory / ("households-" + str(count))))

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
            digests = json.loads(run("docker", "image", "inspect", "--format", "{{json .RepoDigests}}",
                                     REGISTRY + ":sha-" + revision, capture=True))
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
    login = subprocess.run(["docker", "login", "ghcr.io"], cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True)
    if login.returncode:
        return ("Log in to ghcr.io first: gh auth refresh -s write:packages && "
                "gh auth token | docker login ghcr.io -u legop3 --password-stdin")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sustained", action="store_true",
                        help="Multi-hour profile: 4, 10 and 20 households for two hours each unless --seconds is given")
    parser.add_argument("--seconds", type=int, help="Household workload in seconds (default 300, or 7200 with --sustained)")
    parser.add_argument("--seed", type=int, default=20261217)
    parser.add_argument("--live-youtube", action="store_true",
                        help="Also exercise the public yt-dlp updater, YouTube search and mpv playback with Internet access")
    parser.add_argument("--compose-smoke-image", help="Only test Compose recreation with an existing local image")
    parser.add_argument("--quick", action="store_true",
                        help="Only build, unit, playback, sync and Compose stages (about 10 minutes)")
    parser.add_argument("--publish", action="store_true",
                        help="If every stage passes, push the tested image to " + REGISTRY + " as latest and sha-<commit>")
    options = parser.parse_args()
    options.seconds = options.seconds or (7200 if options.sustained else 300)
    if options.compose_smoke_image and options.live_youtube:
        parser.error("Live YouTube requires the full suite")
    if options.compose_smoke_image:
        suite = Acceptance(options)
        suite.image = options.compose_smoke_image
        suite.report["image_id"] = output("docker", "image", "inspect", "--format", "{{.Id}}", suite.image).decode().strip()
        print("Reports:", suite.directory, flush=True)
        ok = suite.stage("compose-persistence", suite.compose)
        ok = suite.finish()
        if not ok:
            print((suite.directory / "compose-persistence.log").read_text()[-8000:])
        sys.exit(0 if ok else 1)
    if not 60 <= options.seconds <= 86400:
        parser.error("--seconds must be between 60 and 86400")
    if options.quick and (options.sustained or options.live_youtube):
        parser.error("--quick runs a fixed set of stages")
    if options.publish and (problem := releasable()):
        parser.error(problem)
    sys.exit(Acceptance(options).execute(options))
