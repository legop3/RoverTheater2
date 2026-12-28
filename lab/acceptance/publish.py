"""Publishing the tested image: only from the pushed main commit, only when
every stage passed."""

import json
import subprocess
from acceptance.common import REGISTRY, ROOT, output, source_identity


class PublishStage:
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
