#!/usr/bin/env python3
"""Farm panel deploy through RIG1's own cluster API (the proven path).

Usage:  scp tools/deploy_api.py user@100.127.0.101:/tmp/ && ssh user@100.127.0.101 \
            "nohup python3 /tmp/deploy_api.py > /tmp/deploy_api.log 2>&1 &"

Why this and not SSH/rsync from the Mac: the NetBird link to the rigs flaps, and
a serial rsync/ssh deploy hangs on the first stalled tunnel. Every rig's panel
can reach GitHub on its own - /api/update/pull does a git pull on the git rigs
and a release-tarball install on the rigs without .git, and restarts only the
panel service (the miner keeps running in its systemd-run scope).

Runs ON RIG1 (127.0.0.1:1337). Peers are updated through
/api/remote/<rig_id>/api/update/pull serially (parallel POSTs kill the SSH
tunnels), the local panel is updated LAST because restarting it kills the
page. Progress goes to stdout; run under nohup and poll the log.
"""
import json
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:1337"
TOKEN = "123456"


def call(path, payload=None, timeout=120):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Authorization": "Bearer " + TOKEN,
                 "Content-Type": "application/json"},
        method="POST" if payload is not None else "GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        return {"_http": exc.code, "_body": exc.read().decode()[:200]}
    except Exception as exc:  # noqa: BLE001
        return {"_err": repr(exc)[:160]}


def main():
    rigs = call("/api/cluster/rigs", timeout=60).get("rigs") or []
    peers = [r for r in rigs if not r.get("is_self") and r.get("online")]
    offline = [r["name"] for r in rigs if not r.get("is_self") and not r.get("online")]
    if offline:
        print("offline peers SKIPPED:", ", ".join(offline), flush=True)
    print("peers:", ", ".join(r["name"] for r in peers), flush=True)
    for rig in peers:
        name, rid = rig["name"], rig["id"]
        for attempt in range(1, 4):
            res = call("/api/remote/%s/api/update/pull" % rid,
                       {"password": TOKEN}, timeout=180)
            print("PULL %s try%d: %s" % (name, attempt, json.dumps(res)[:180]), flush=True)
            if res.get("success") or res.get("ok"):
                break
            time.sleep(5)
    print("waiting for peers to restart...", flush=True)
    time.sleep(45)
    for rig in peers:
        rid = rig["id"]
        version = None
        for _ in range(12):
            res = call("/api/remote/%s/api/version" % rid, timeout=45)
            version = res.get("version")
            if version:
                break
            time.sleep(10)
        print("VERSION %s = %s" % (rig["name"], version), flush=True)
    print("self update now", flush=True)
    print("PULL self: %s" % json.dumps(call("/api/update/pull", {"password": TOKEN}))[:180], flush=True)
    time.sleep(40)
    print("VERSION self = %s" % call("/api/version", timeout=60).get("version"), flush=True)
    print("DEPLOY DONE", flush=True)


main()
