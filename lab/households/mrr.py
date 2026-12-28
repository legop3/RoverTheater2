"""Both MRR servers, seeded with an admin and listing each other."""

import json
from common import ADMIN, DIRECTORY, MRR, ROOMS, check, compose, node, viewer, wait


SEED = """
const c = require('./src/configuration');
const db = c.getConfigurationDatabase();
const [publicUrl, name, directory, username, password] = process.argv.slice(1);
const active = db.getActiveConfigurationRecord();
const value = structuredClone(active.config);
value.publicUrl = publicUrl;
value.interInstance = { ...value.interInstance, enabled: true, directoryUrls: [directory],
  pollIntervalMs: 5000, profile: { ...value.interInstance.profile, name } };
db.updateConfiguration({ value, expectedRevision: active.revision, actor: 'lab', source: 'lab' });
require('bcrypt').hash(password, 10).then((passwordHash) =>
  db.createAdministrator({ username, passwordHash, discordId: '', role: 'lockdown' }, 'lab'));
"""


def start_mrr():
    compose("up", "-d", "--pull", "missing", "directory", "mrr-a", "mrr-b", timeout=600)
    for k in MRR:
        health = lambda k=k: node(
            "directory", "curl", "-fsS", "--max-time", "5", ROOMS[k] + "/health"
        )
        wait("MRR " + k + " health", health, timeout=120)
        node(
            "mrr-" + k,
            "node",
            "-e",
            SEED,
            ROOMS[k],
            MRR[k][1],
            "http://" + DIRECTORY + ":8080/",
            *ADMIN,
        )
    compose("restart", "mrr-a", "mrr-b", timeout=120)
    for k in MRR:
        info = lambda k=k: json.loads(
            node(
                "directory",
                "curl",
                "-fsS",
                "--max-time",
                "5",
                ROOMS[k] + "/api/inter-instance/info",
            )
        )["instance"]
        wait("MRR " + k + " profile", lambda k=k: info(k)["name"] == MRR[k][1], timeout=120)
    compose("up", "-d", "--no-build", "--pull", "never", "viewer", timeout=120)
    opened = wait(
        "both rooms open",
        lambda: (
            all(r["connected"] and r["mode"] == "open" for r in viewer("ready")) and viewer("ready")
        ),
        timeout=90,
    )
    check("real_mrr_rooms_open", True, opened)
    known = wait(
        "each instance lists the other",
        lambda: (
            [
                [
                    x["url"]
                    for x in (viewer("session", k) or {})
                    .get("interInstances", {})
                    .get("instances", [])
                ]
                for k in ("a", "b")
            ]
            if all(
                len((viewer("session", k) or {}).get("interInstances", {}).get("instances", []))
                == 1
                for k in ("a", "b")
            )
            else None
        ),
        timeout=120,
    )
    check("session_inter_instances_list_the_other", known == [[ROOMS["b"]], [ROOMS["a"]]], known)
