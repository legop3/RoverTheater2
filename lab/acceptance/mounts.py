"""The mount helper and the theater beside real storage servers."""

from contextlib import ExitStack
import subprocess


class MountsStage:
    # The mount helper and the theater as in compose.yaml, with real SMB, NFS,
    # WebDAV, SFTP and FTP servers and a host folder (test/runtime/mounts-runtime.mjs).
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
                "/app/test/runtime/mounts-runtime.mjs",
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
