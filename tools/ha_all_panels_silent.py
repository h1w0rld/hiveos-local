#!/usr/bin/env python3
"""Dell/HA witness for the "all panels are silent" case.

The farm's quorum lives inside the rig panels (lowest-id live panel acts,
direct-probe dead votes, cluster.json shared state). That quorum cannot act
when it does not exist at all - e.g. the router/Wi-Fi is down or every panel
is unreachable from HA. This small script runs on the Dell Home Assistant host
(no extra service required: call it from an HA automation / shell_command or a
systemd timer) and is the last-instance witness:

  1. Probe every panel over HTTP (GET /api/version; any HTTP response including
     401 proves the panel is alive).
  2. If at least one panel answers -> reset the silence timer, do nothing.
  3. All panels silent for SILENT_MINUTES:
       * check the router (ping) and the internet (TCP);
       * router/internet dead -> only alert (never cycle plugs during a WAN
         outage - loud useless power cycles);
       * network alive -> alert; for each rig that has a power-metering plug
         (consumption > threshold while the plug is ON) run an individual
         short plug cycle (OFF 30 s -> ON), rate-limited per rig;
         rigs without power metering are only reported, never mass-cycled.
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

DEFAULT_STATE = "/tmp/ha_all_panels_silent_state.json"


def ha_call(url, token, method, path, body=None, timeout=8):
    req = urllib.request.Request(
        url.rstrip("/") + path,
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        headers={"Authorization": "Bearer " + token,
                 "Content-Type": "application/json"},
        method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", "replace")
        try:
            return True, json.loads(raw), resp.status
        except Exception:
            return True, raw, resp.status


def ha_notify(url, token, title, message, service=None):
    try:
        ha_call(url, token, "POST", "/api/services/persistent_notification/create",
                {"title": title, "message": message, "notification_id": "all_panels_silent"})
    except Exception as e:
        print("HA notification failed: %s" % e, file=sys.stderr)
    if service:
        domain, _, svc = service.partition(".")
        if domain and svc:
            try:
                ha_call(url, token, "POST",
                        "/api/services/%s/%s" % (domain, svc),
                        {"title": title, "message": message})
            except Exception as e:
                print("HA notify service failed: %s" % e, file=sys.stderr)


def panel_alive(url, timeout=3):
    try:
        req = urllib.request.Request(url.rstrip("/") + "/api/version", method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return True, "HTTP %d" % resp.status
    except urllib.error.HTTPError as e:
        # 401/403 still proves the panel HTTP server is alive
        return True, "HTTP %d" % e.code
    except Exception as e:
        return False, str(e)


def router_ok(router_ip, timeout=3):
    if not router_ip:
        return True, "no router ping configured"
    try:
        res = subprocess.run(["ping", "-c", "1", "-W", str(timeout), router_ip],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             timeout=timeout + 2)
        return res.returncode == 0, "ping %s rc=%d" % (router_ip, res.returncode)
    except Exception as e:
        return False, "ping %s failed: %s" % (router_ip, e)


def inet_ok(hostport, timeout=3):
    host, _, port = hostport.partition(":")
    try:
        s = socket.create_connection((host, int(port or 443)), timeout=timeout)
        s.close()
        return True, "tcp %s:%s ok" % (host, port or 443)
    except Exception as e:
        return False, "tcp %s:%s failed: %s" % (host, port or 443, e)


def get_state_value(url, token, entity_id):
    try:
        ok, data, _ = ha_call(url, token, "GET", "/api/states/" + entity_id)
        if ok and isinstance(data, dict):
            return str(data.get("state") or "")
    except Exception:
        pass
    return ""


def set_state_value(url, token, entity_id, state):
    # input_select / switch services differ; this helper is only for plugs.
    domain, _, obj = entity_id.partition(".")
    action = "turn_on" if str(state) == "on" else "turn_off"
    return ha_call(url, token, "POST", "/api/services/%s/%s" % (domain, action),
                   {"entity_id": entity_id})


def run_cycle(url, token, plug, power_sensor, dwell, min_power, state, key, now,
              max_cycles=3, retry_gap=1800):
    rec = state.setdefault("cycles", {}).setdefault(key, {})
    last = float(rec.get("ts") or 0)
    gap = retry_gap if int(rec.get("count") or 0) >= max_cycles else 300
    if last and now - last < gap:
        return False, "rate limited (%d s left)" % int(gap - (now - last))
    if power_sensor:
        p = get_state_value(url, token, power_sensor)
        try:
            watts = float(p)
        except (TypeError, ValueError):
            return False, "power meter unreadable (%s) - not cycling" % p
        if watts < min_power:
            return False, "plug ON but %s=%sW (<%sW) - no consumption, not cycling" % (
                power_sensor, p, min_power)
    cur = get_state_value(url, token, plug)
    if cur != "on":
        return False, "plug state is %r, not cycling (manual OFF is respected)" % cur
    set_state_value(url, token, plug, "off")
    time.sleep(dwell)
    set_state_value(url, token, plug, "on")
    rec["ts"] = int(now)
    rec["count"] = int(rec.get("count") or 0) + 1
    return True, "plug %s cycled OFF %ss -> ON (attempt %d)" % (plug, dwell, rec["count"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ha-url", default=os.environ.get("HA_URL", "http://127.0.0.1:8123"))
    ap.add_argument("--ha-token", default=os.environ.get("HA_TOKEN", ""))
    ap.add_argument("--rig", action="append", default=[],
                    help="NAME=URL (repeatable), e.g. RIG1=http://192.168.1.101:1337")
    ap.add_argument("--router-ping", default=os.environ.get("ROUTER_PING", "192.168.1.1"))
    ap.add_argument("--inet", default=os.environ.get("INET_TARGET", "1.1.1.1:443"))
    ap.add_argument("--silent-minutes", type=int, default=15)
    ap.add_argument("--state-file", default=DEFAULT_STATE)
    ap.add_argument("--plug", action="append", default=[],
                    help="NAME=switch.entity (repeatable)")
    ap.add_argument("--power-sensor", action="append", default=[],
                    help="NAME=sensor.entity (repeatable)")
    ap.add_argument("--dwell", type=int, default=30)
    ap.add_argument("--min-power", type=float, default=20.0)
    ap.add_argument("--notify-service", default=os.environ.get("HA_NOTIFY_SERVICE", ""))
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    rigs = []
    for item in args.rig:
        name, _, url = item.partition("=")
        if name and url:
            rigs.append((name, url))
    plugs = dict(i.split("=", 1) for i in args.plug if "=" in i)
    power = dict(i.split("=", 1) for i in args.power_sensor if "=" in i)

    now = time.time()
    try:
        state = json.load(open(args.state_file))
    except Exception:
        state = {}

    alive = []
    dead = []
    for name, url in rigs:
        ok, detail = panel_alive(url)
        (alive if ok else dead).append((name, detail))
    if not rigs:
        print("No --rig probes configured", file=sys.stderr)
        return 2

    if alive:
        state["all_silent_since"] = 0
        state["last_status"] = {"ts": int(now), "alive": [n for n, _ in alive],
                                "dead": [n for n, _ in dead]}
        try:
            json.dump(state, open(args.state_file, "w"))
        except Exception:
            pass
        print("alive: %s (%d dead)" % (", ".join(n for n, _ in alive), len(dead)))
        return 0

    since = int(state.get("all_silent_since") or 0)
    if not since:
        since = int(now)
        state["all_silent_since"] = since
    silent_min = (now - since) / 60.0
    state["last_status"] = {"ts": int(now), "alive": [], "dead": [n for n, _ in dead],
                            "silent_min": round(silent_min, 1)}
    if silent_min < args.silent_minutes:
        try:
            json.dump(state, open(args.state_file, "w"))
        except Exception:
            pass
        print("all panels silent for %.1f min (< %d) - waiting" % (silent_min, args.silent_minutes))
        return 0

    r_ok, r_detail = router_ok(args.router_ping)
    i_ok, i_detail = inet_ok(args.inet)
    net_ok = r_ok and i_ok
    if not net_ok:
        msg = ("All farm panels silent %.0f min, but network is DOWN (%s; %s). "
               "No plug actions taken - this is a router/WAN outage."
               % (silent_min, r_detail, i_detail))
        print(msg)
        if not args.dry_run and args.ha_token:
            last_alert = float(state.get("last_alert_ts") or 0)
            if now - last_alert >= 1800:
                ha_notify(args.ha_url, args.ha_token, "Farm panels silent - network DOWN", msg,
                          args.notify_service)
                state["last_alert_ts"] = int(now)
        try:
            json.dump(state, open(args.state_file, "w"))
        except Exception:
            pass
        return 0

    actions = []
    for name, _url in dead:
        plug = plugs.get(name)
        if not plug:
            actions.append("%s: no metered plug configured - report only" % name)
            continue
        rec = (state.get("cycles") or {}).get(name) or {}
        if args.dry_run:
            actions.append("%s: would check plug %s and cycle if power-metered consumption present" %
                           (name, plug))
            continue
        did, detail = run_cycle(args.ha_url, args.ha_token, plug, power.get(name),
                                args.dwell, args.min_power, state, name, now)
        actions.append("%s: %s" % (name, detail))
    summary = ("All farm panels silent %.0f min (network OK: %s; %s). Actions:\n- %s"
               % (silent_min, r_detail, i_detail, "\n- ".join(actions)))
    print(summary)
    if not args.dry_run and args.ha_token:
        last_alert = float(state.get("last_alert_ts") or 0)
        if now - last_alert >= 1800:
            ha_notify(args.ha_url, args.ha_token,
                      "All farm panels silent - network OK", summary, args.notify_service)
            state["last_alert_ts"] = int(now)
    try:
        json.dump(state, open(args.state_file, "w"))
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
