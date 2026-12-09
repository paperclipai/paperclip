#!/usr/bin/env python3
"""Builds `app record --http --inputs` lines from the original's OpenAPI spec and the seed ids.

Usage: gen_http_inputs.py <openapi.json> <seed-ids.json> <out.jsonl> [--excluded <out.txt>]

Order matters: the server runs once per recording, so state changes carry over. Reads first
(GET, HEAD), then writes with an empty JSON body (validation paths, ADR-020), then DELETEs
against ids that do not exist (404 paths), so no case removes seed data a later case reads.
Routes that would act outside the scratch instance (installs, restarts, updates, logins to
external providers, agent runs) are left out and listed in --excluded for review.
"""
import hashlib
import json
import re
import sys

MISSING = "00000000-0000-4000-8000-000000000000"
UNSAFE = re.compile(
    r"(install|reinstall|upgrade|/update|restart|shutdown|reload|/wake|/invoke|/run(s)?$|/runs/|"
    r"heartbeat|/backup|/restore|/sign-in|/sign-up|/sign-out|/login|/logout|/oauth|/device|"
    r"/connect$|/sync|/dispatch|/deliver|/publish|/send|/test$|/probe|/provision|/import)",
    re.I,
)
# Long-lived responses (server-sent events) never finish, so a request/response case cannot hold
# them; they get their own stream cases.
STREAMING = re.compile(r"/(events/)?stream$|/sse$", re.I)
SEGMENT_ID = {
    "companies": "companyId", "agents": "agentId", "goals": "goalId", "projects": "projectId",
    "issues": "issueId", "routines": "routineId",
}


def missing_id(case_name):
    """A valid UUID that exists nowhere, unique per case: cases sharing one placeholder id
    couple through state (promote-instance-admin then demote-instance-admin on the same id)."""
    h = hashlib.sha256(case_name.encode()).hexdigest()
    return f"00000000-{h[0:4]}-4{h[4:7]}-8{h[7:10]}-{h[10:22]}"


def fill(path, ids, method):
    MISSING = missing_id(f"{method} {path}")
    segs = path.split("/")
    out = []
    for i, seg in enumerate(segs):
        m = re.fullmatch(r"\{([A-Za-z]+)\}", seg)
        if not m:
            out.append(seg)
            continue
        name = m.group(1)
        if name == "id":
            name = SEGMENT_ID.get(segs[i - 1], "id")
        if name == "type":
            value = "headless"
        elif method == "delete":
            # Deletes never target seed data, so later cases keep reading it.
            value = MISSING
        else:
            value = ids.get(name, MISSING)
        out.append(value)
    return "/".join(out)


def main():
    spec = json.load(open(sys.argv[1]))
    ids = json.load(open(sys.argv[2]))
    ids["ceoId"] = ids.get("ceoId")
    out_path = sys.argv[3]
    excluded_path = sys.argv[sys.argv.index("--excluded") + 1] if "--excluded" in sys.argv else None
    reads, writes, deletes, excluded = [], [], [], []
    for path, ops in sorted(spec["paths"].items()):
        for method in sorted(ops):
            if method not in ("get", "head", "post", "put", "patch", "delete"):
                continue
            filled = fill(path, ids, method)
            case = {"name": f"{method} {path}", "method": method.upper(), "path": filled,
                    "headers": {"accept": "application/json"}}
            if STREAMING.search(path):
                excluded.append(f"{method.upper()} {path}  (stream)")
                continue
            if method in ("get", "head"):
                if UNSAFE.search(path) and method != "get":
                    excluded.append(f"{method.upper()} {path}")
                    continue
                reads.append(case)
            elif UNSAFE.search(path):
                excluded.append(f"{method.upper()} {path}")
            elif method == "delete":
                deletes.append(case)
            else:
                case["headers"]["content-type"] = "application/json"
                case["body"] = "{}"
                writes.append(case)
    with open(out_path, "w") as fh:
        for case in reads + writes + deletes:
            fh.write(json.dumps(case, ensure_ascii=False) + "\n")
    if excluded_path:
        with open(excluded_path, "w") as fh:
            fh.write("\n".join(excluded) + "\n")
    print(f"reads={len(reads)} writes={len(writes)} deletes={len(deletes)} excluded={len(excluded)}")


if __name__ == "__main__":
    main()
