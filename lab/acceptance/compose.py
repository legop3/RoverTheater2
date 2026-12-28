"""The pasteable Compose stack: its model, and data kept across recreating it."""

from contextlib import ExitStack
import json
from acceptance.common import output


class ComposeStages:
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
                run(*compose, "cp", "test", "theater:/tmp/test")
                run(
                    *compose,
                    "exec",
                    "-T",
                    "-e",
                    "RT2_DISPOSABLE_COMPOSE_TEST=1",
                    "theater",
                    "node",
                    "/tmp/test/runtime/compose-persistence.mjs",
                    action,
                )
