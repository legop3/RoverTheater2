"""Build this checkout into an image and run the labs against it. --quick and --fast run fewer
stages; --publish pushes the tested image when every stage passes."""

import argparse
import json
import subprocess
import sys
import time
import traceback
import uuid

from acceptance.browser import BrowserStage
from acceptance.common import REGISTRY, ROOT, run_lab, source_identity
from acceptance.compose import ComposeStages
from acceptance.mounts import MountsStage
from acceptance.publish import PublishStage, releasable
from acceptance.self_update import SelfUpdateStage
from acceptance.stages import Stages


# Playback, sync, households and the pasteable Compose stack: enough for most changes.
QUICK = [
    "node-tests",
    "runtime",
    "groups-runtime",
    "households",
    "compose-persistence",
    "self-update",
]


class Acceptance(ComposeStages, SelfUpdateStage, BrowserStage, MountsStage, PublishStage, Stages):
    def __init__(self, args):
        self.prefix = "rt2-accept-" + uuid.uuid4().hex[:12]
        self.directory = ROOT / "operational-test-results" / self.prefix
        self.directory.mkdir(parents=True)
        self.image = args.image or "rovertheater2:" + self.prefix
        self.report = {"result": "running", "source": source_identity(), "stages": []}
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
            "# RoverTheater2 lab: " + self.report["result"],
            "",
            "Revision `" + self.report["source"]["revision"] + "`",
            "Image `" + self.report.get("image_id", "not built") + "`",
        ]
        if self.report.get("published"):
            lines.append("Published `" + self.report["published"] + "`")
        lines += ["", "| Stage | Result | Seconds |", "|---|---|---:|"]
        for stage in stages:
            lines.append(
                f"| [{stage['name']}]({stage['log']}) | {stage['result']} | {stage.get('seconds')} |"
            )
        for stage in stages:
            if stage.get("error"):
                lines += ["", "### " + stage["name"], "", stage["error"][:600]]
        lines += [
            "",
            "Not verified here: the live public MRR instances and replay delivery, physical",
            "displays and audio, real home internet connections and GPU decoding on real hardware.",
        ]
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

    def execute(self, args):
        print("Reports:", self.directory, flush=True)
        stages = self.stages(args)
        if args.only:
            names = args.only.split(",")
        elif args.fast:
            names = ["node-tests"]
        elif args.quick:
            names = QUICK
        else:
            names = [n for n in stages if n != "youtube-live" or args.live_youtube]

        def build(run):
            if not args.image:
                run("docker", "build", "-t", self.image, ".")
            self.report["image_id"] = run(
                "docker", "image", "inspect", "--format", "{{.Id}}", self.image, capture=True
            )

        try:
            self.stage(
                "compose-validation", lambda run: run("docker", "compose", "config", "--quiet")
            )
            if self.stage("build", build):
                for name in names:
                    self.stage(name, stages[name])
                self.publish(args)
        finally:
            if self.report.get("image_id") and not args.image:
                self.stage(
                    "remove-local-image", lambda run: run("docker", "image", "rm", self.image)
                )
            passed = self.finish(interrupted=sys.exc_info()[0] is not None)
            print(self.report["result"], self.directory / "summary.md", flush=True)
        return 0 if passed else 1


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
    parser.add_argument("--image", help="Test this local image instead of building the checkout")
    parser.add_argument("--only", help="Run only these stages, comma separated")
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
    if options.publish and (options.image or options.only):
        parser.error("--publish tests and pushes the checkout's own image")
    if options.publish and (problem := releasable()):
        parser.error(problem)
    sys.exit(Acceptance(options).execute(options))
