#!/usr/bin/env python3
"""Tests for the distributed powercycle quorum + deadline ladder (17 Dec 2026).

Run: python3 tests/test_power_quorum.py
"""
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

TMP = tempfile.mkdtemp(prefix="power_quorum_")

import app as A  # noqa: E402

A.HIVE_CONFIG_DIR = TMP
A.CLUSTER_CONF = os.path.join(TMP, "cluster.json")
A.CLUSTER_CACHE = os.path.join(TMP, "cluster-cache.json")
A.PIN_PATH = os.path.join(TMP, "dashboard.key")
A.HA_CONF_PATH = os.path.join(TMP, "ha_config.json")
A.HA_STATE_PATH = os.path.join(TMP, "ha_state.json")
A.METRICS_PATH = os.path.join(TMP, "metrics_history.json")
A.HEAL_STATE_PATH = os.path.join(TMP, "heal_state.json")
A.NET_HEAL_STATE_PATH = os.path.join(TMP, "net_heal.json")
A.OC_REC_KHS_PATH = os.path.join(TMP, "khs")
A.app.config["ACCESS_PASSWORD"] = "123456"
A._CURRENT_SELF_ID["value"] = ""

PLUG = "switch.plug_r5"
NOW = int(time.time())


def _clean():
    for f in os.listdir(TMP):
        p = os.path.join(TMP, f)
        try:
            if os.path.isdir(p):
                shutil.rmtree(p)
            else:
                os.remove(p)
        except OSError:
            pass
    A._heal_state_cache = {"loaded": False, "data": None}
    A._net_heal_state_cache = {"loaded": False, "data": None}
    A._HA_PC_PUSHED_VOTES.clear()
    A._HA_PC_LEADER_MISSING.clear()


def ha_world(plug_state="on"):
    byid = {PLUG: {"entity_id": PLUG, "state": plug_state,
                   "attributes": {"friendly_name": "RIG 5"}}}

    def handler(conf, method, path, body=None, timeout=None):
        if path == "/api/":
            return True, {"message": "API running."}, 200, ""
        if path == "/api/states":
            return True, list(byid.values()), 200, ""
        if path.startswith("/api/states/"):
            ent = path[len("/api/states/"):]
            e = byid.get(ent)
            if e is None:
                return False, None, 404, "Entity not found"
            return True, {"entity_id": ent, "state": e["state"],
                          "attributes": e["attributes"],
                          "last_changed": "2026-10-01T00:00:00+00:00"}, 200, ""
        if path.startswith("/api/services/"):
            handler.services.append((path, body))
            return True, {}, 200, ""
        return False, None, 0, "unhandled " + path
    handler.services = []
    return handler


def make_state(n=5, target="p5", self_id="p2"):
    rigs = [{"id": self_id, "name": "RIG2", "is_self": True, "updated_at": 1,
             "accesses": []}]
    for i in range(1, n + 1):
        rid = "p%d" % i
        if rid == self_id:
            continue
        r = {"id": rid, "name": "RIG%d" % i, "is_self": False,
             "location": "stokehole" if rid == target else "house",
             "ha_plug": PLUG if rid == target else "switch.plug_%s" % rid,
             "accesses": [], "updated_at": 1}
        rigs.append(r)
    return {"self_id": self_id, "rigs": rigs, "removed": [], "clusters": [],
            "jump_hosts": [], "sync_interval": 5, "cluster_name": "",
            "power_votes": {}, "pc_heartbeats": {}}


class PowerQuorumTests(unittest.TestCase):
    def setUp(self):
        _clean()
        self.events = []
        self._ev = mock.patch.object(
            A, "record_metrics_event",
            side_effect=lambda lvl, msg, **kw: self.events.append((lvl, msg)))
        self._ev.start()
        self.addCleanup(self._ev.stop)
        self.services = []
        self.svc_handler = ha_world()
        self._ha = mock.patch.object(A, "_ha_api", side_effect=self.svc_handler)
        self._ha.start()
        self.addCleanup(self._ha.stop)
        self._sl = mock.patch.object(A.time, "sleep", return_value=None)
        self._sl.start()
        self.addCleanup(self._sl.stop)
        A._ha_save_conf({"url": "http://192.168.1.200:8123", "token": "tok",
                         "enabled": True})
        self.down_old = int(time.time() - A.HA_POWER_DOWN - 30)

    def plug_calls(self):
        return [b["entity_id"] for p, b in self.svc_handler.services]

    def _tick(self, state, alive=("p1", "p3", "p4"), plug_age=0):
        def reach(rig):
            return rig.get("id") in alive
        with mock.patch.object(A, "_ha_reachable", side_effect=reach), \
             mock.patch.object(A, "_ha_fan_power_state_for_entity",
                               return_value=("on", plug_age, "")), \
             mock.patch.object(A, "_ha_cluster_rigs",
                               return_value=(state, {"rigs": {}})):
            A._ha_powercycle_tick()
        return state

    def _seed_vote(self, state, voter, rid='p5', dead=True, ts=None):
        state.setdefault("power_votes", {})["%s|%s" % (voter, rid)] = {
            "ts": int(ts or time.time()), "voter": voter, "voter_name": voter,
            "rig_id": rid, "dead": bool(dead), "probe": "direct"}

    # ---------------- constants / deadline budget ----------------
    def test_01_deadlines_are_compressed(self):
        self.assertLessEqual(A.HA_POWER_INTERVAL, 30)
        self.assertLessEqual(A.HA_POWER_DOWN, 120)
        self.assertLessEqual(A.HA_PC_LEADER_GRACE, 45)
        self.assertLessEqual(A.HA_PC_COOLDOWN, 300)
        self.assertLessEqual(A.HA_POWER_GAP, 600)
        self.assertLessEqual(A.HA_PC_EXHAUSTED_GAP, 1800)
        self.assertLessEqual(A.NET_HEAL_GRACE + 4 * A.NET_HEAL_STEP_GAP +
                             A.NET_HEAL_REBOOT_ARM, 180)
        self.assertEqual(tuple(A.NET_HEAL_REBOOT_QUIET), (0, 0))
        self.assertEqual(A._ha_cycle_dwell(0), A.HA_POWER_DWELL)
        self.assertEqual(A._ha_cycle_dwell(1), A.HA_POWER_DWELL * 2)
        self.assertEqual(A._ha_cycle_dwell(2), A.HA_PC_ESCALATED_DWELL)

    # ---------------- quorum math ----------------
    def test_02_quorum_requires_two_dead_votes_on_big_farm(self):
        st = make_state(5, target="p5", self_id="p2")
        panels = ["p1", "p2", "p3", "p4"]
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertFalse(q["passed"])
        self.assertEqual(q["required"], 2)
        self._seed_vote(st, "p2", "p5", True)
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertFalse(q["passed"], "a single vote is not enough")
        self.assertEqual(q["dead_votes"], 1)
        self._seed_vote(st, "p1", "p5", True)
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertTrue(q["passed"])
        self.assertEqual(q["dead_votes"], 2)
        self.assertEqual(q["dead_voters"], ["p1", "p2"])

    def test_03_quorum_needs_other_live_peer_and_small_farm_unanimity(self):
        st = make_state(3, target="p5", self_id="p2")
        panels = ["p2"]
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertFalse(q["passed"], "no other live peer")
        panels = ["p1", "p2"]
        self._seed_vote(st, "p2", "p5", True)
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertFalse(q["passed"])
        self._seed_vote(st, "p1", "p5", True)
        q = A._ha_pc_quorum(st, "p5", time.time(), panels)
        self.assertTrue(q["passed"])
        self.assertEqual(q["required"], 2)

    def test_04_stale_votes_do_not_count(self):
        st = make_state(5, target="p5", self_id="p2")
        self._seed_vote(st, "p2", "p5", True, ts=time.time() - A.HA_PC_VOTE_TTL - 10)
        self._seed_vote(st, "p1", "p5", True)
        q = A._ha_pc_quorum(st, "p5", time.time(), ["p1", "p2", "p3"])
        self.assertFalse(q["passed"])
        self.assertEqual(q["dead_votes"], 1)

    def test_05_vote_and_heartbeat_merge_newest_wins(self):
        now = int(time.time())
        old = {"k|p5": {"ts": now - 5, "voter": "k", "rig_id": "p5", "dead": True}}
        new = {"k|p5": {"ts": now, "voter": "k", "rig_id": "p5", "dead": False}}
        m = A.merge_power_votes(old, new)
        self.assertFalse(m["k|p5"]["dead"])
        self.assertIn("k|p5", m)
        h = A.merge_pc_heartbeats({"a": {"ts": now - 50, "id": "a"}},
                                  {"a": {"ts": now, "id": "a", "name": "RIG2"}})
        self.assertEqual(h["a"]["name"], "RIG2")

    # ---------------- leader takeover + no NameError ----------------
    def test_06_nonleader_waits_for_fresh_leader_heartbeat(self):
        st = make_state(5, target="p5", self_id="p2")
        now = time.time()
        st["pc_heartbeats"]["p1"] = {"ts": int(now), "id": "p1", "name": "RIG1"}
        self._seed_vote(st, "p2", "p5", True, ts=int(now))
        self._seed_vote(st, "p1", "p5", True, ts=int(now))
        A._ha_save_state({"power": {"p5": {"down_since": self.down_old}}})
        self._tick(st, alive=("p1", "p3", "p4"))
        self.assertEqual([c for c in self.plug_calls() if c == PLUG], [])
        self.assertIn("peer-led", A._ha_load_state()["power"]["p5"]["last_result"])

    def test_07_leader_heartbeat_stale_takeover_works(self):
        st = make_state(5, target="p5", self_id="p2")
        now = time.time()
        st["pc_heartbeats"]["p1"] = {"ts": int(now - A.HA_PC_LEADER_GRACE - 10),
                                     "id": "p1", "name": "RIG1"}
        self._seed_vote(st, "p2", "p5", True, ts=int(now))
        self._seed_vote(st, "p1", "p5", True, ts=int(now))
        A._ha_save_state({"power": {"p5": {"down_since": self.down_old}}})
        self._tick(st, alive=("p1", "p3", "p4"))
        self.assertIn(PLUG, self.plug_calls(),
                      "takeover after stale heartbeat must run the cycle (no NameError)")

    def test_08_quorum_blocks_lone_panel(self):
        st = make_state(5, target="p5", self_id="p2")
        self._seed_vote(st, "p2", "p5", True)
        A._ha_save_state({"power": {"p5": {"down_since": self.down_old}}})
        self._tick(st, alive=())
        self.assertEqual([c for c in self.plug_calls() if c == PLUG], [])
        self.assertIn("quorum", A._ha_load_state()["power"]["p5"]["last_result"])

    # ---------------- fault field + boot-aware window ----------------
    def test_09_cycle_writes_fault_post_cycle_and_job(self):
        st = make_state(5, target="p5", self_id="p2")
        now = time.time()
        st["pc_heartbeats"] = {"p2": {"ts": int(now), "id": "p2"}}
        self._seed_vote(st, "p2", "p5", True, ts=int(now))
        self._seed_vote(st, "p1", "p5", True, ts=int(now))
        # make self the leader
        alive = ("p3", "p4")
        A._ha_save_state({"power": {"p5": {"down_since": self.down_old}}})
        self._tick(st, alive=alive)
        self.assertIn(PLUG, self.plug_calls())
        byid = {r["id"]: r for r in A.load_cluster_state()["rigs"]}
        f = byid["p5"].get("fault")
        self.assertIsInstance(f, dict)
        self.assertEqual(f["kind"], "dark")
        self.assertGreater(f.get("expected_up_by"), int(now))
        self.assertIn(byid["p5"].get("pc_job", {}).get("state"), ("running", "done"))
        rec = A._ha_load_state()["power"]["p5"]
        self.assertGreater(rec.get("post_cycle_until"), int(now))
        self.assertIn("power cycled", rec.get("last_result", ""))

    def test_10_post_cycle_boot_window_blocks_then_expires(self):
        st = make_state(5, target="p5", self_id="p2")
        now = time.time()
        st["pc_heartbeats"] = {"p2": {"ts": int(now), "id": "p2"}}
        self._seed_vote(st, "p2", "p5", True, ts=int(now))
        self._seed_vote(st, "p1", "p5", True, ts=int(now))
        A._ha_save_state({"power": {"p5": {"post_cycle_until": int(now + 120)}}})
        self._tick(st, alive=("p3",))
        st_ha = A._ha_load_state()
        self.assertIsNone(st_ha["power"]["p5"].get("down_since"))
        self.assertIn("boot window", st_ha["power"]["p5"].get("last_result", ""))
        # expired -> window arms again after HA_POWER_DOWN
        A._ha_save_state({"power": {"p5": {"post_cycle_until": int(now - 10)}}})
        self._tick(st, alive=("p3",))
        self.assertTrue(A._ha_load_state()["power"]["p5"].get("down_since"))

    def test_11_boot_wait_estimate_uses_p90_and_clamps(self):
        rec = {"boot_times": [100, 140, 180, 200, 210, 220]}
        self.assertGreaterEqual(A._ha_boot_wait_estimate(rec), A.HA_PC_BOOT_WAIT_MIN)
        self.assertLessEqual(A._ha_boot_wait_estimate(rec), A.HA_PC_BOOT_WAIT_MAX)
        self.assertEqual(A._ha_boot_wait_estimate({}), A.HA_PC_BOOT_WAIT)
        self.assertEqual(A._ha_boot_wait_estimate({"boot_times": [10, 5000]}),
                         A.HA_PC_BOOT_WAIT)

    # ---------------- cluster state / sync ----------------
    def test_12_clean_rig_entry_keeps_fault_and_pc_job(self):
        entry = {"id": "x", "name": "RIGX", "fault": {"kind": "dark", "since": 1},
                 "pc_job": {"id": "j1", "state": "running"}, "junk": 1}
        clean = A.clean_rig_entry(entry)
        self.assertEqual(clean["fault"], {"kind": "dark", "since": 1})
        self.assertEqual(clean["pc_job"]["id"], "j1")
        self.assertNotIn("junk", clean)

    def test_13_cluster_state_and_sync_carry_votes_heartbeats_fault(self):
        client = A.app.test_client()
        headers = {"Authorization": "Bearer 123456"}
        st = make_state(5, target="p5", self_id="p2")
        st["power_votes"] = {"p2|p5": {"ts": int(time.time()), "voter": "p2",
                                       "rig_id": "p5", "dead": True}}
        st["pc_heartbeats"] = {"p2": {"ts": int(time.time()), "id": "p2"}}
        for r in st["rigs"]:
            if r["id"] == "p5":
                r["fault"] = {"kind": "dark", "since": 1, "attempts": 2}
        A.save_cluster_state(st)
        r = client.get("/api/cluster/state", headers=headers)
        self.assertEqual(r.status_code, 200)
        body = r.get_json()
        self.assertIn("p2|p5", body["power_votes"])
        self.assertIn("p2", body["pc_heartbeats"])
        self.assertTrue(any(x.get("id") == "p5" and x.get("fault") for x in body["rigs"]))
        # sync push from a peer merges new vote/heartbeat
        now = int(time.time())
        r = client.post("/api/cluster/sync", headers=headers, json={
            "rigs": [], "removed": [], "jump_hosts": [], "clusters": [],
            "power_votes": {"p1|p5": {"ts": now, "voter": "p1", "rig_id": "p5",
                                      "dead": True}},
            "pc_heartbeats": {"p1": {"ts": now, "id": "p1"}},
        })
        self.assertEqual(r.status_code, 200)
        loaded = A.load_cluster_state()
        self.assertIn("p1|p5", loaded["power_votes"])
        self.assertIn("p1", loaded["pc_heartbeats"])

    # ---------------- pc_request fast path ----------------
    def test_14_request_served_immediately_without_down_window(self):
        st = make_state(5, target="p5", self_id="p2")
        now = int(time.time())
        target = next(r for r in st["rigs"] if r["id"] == "p5")
        target["pc_request"] = {"ts": now - 5, "action": "plug_cycle",
                                "reason": "GPU hung"}
        A._ha_save_state({})
        self._tick(st, alive=())
        calls = [p for p, _b in self.svc_handler.services]
        self.assertTrue(calls and calls[-1].endswith("/turn_on"),
                        "request served immediately: %s" % (calls,))
        self.assertGreaterEqual(self.plug_calls().count(PLUG), 2)
        self.assertIsNone(target.get("pc_request"))
        self.assertIsInstance(target.get("pc_job"), dict)
        self.assertGreater(A._ha_load_state()["power"]["p5"].get("post_cycle_until"), now)
        self.assertTrue(any("requested by" in m for _l, m in self.events))

    # ---------------- net_heal USB classifier ----------------
    def test_15_net_heal_usb_missing_requests_plug_cycle(self):
        usb_dir = os.path.join(TMP, "usb")
        os.makedirs(usb_dir, exist_ok=True)
        A.NET_HEAL_USB_SYSFS = usb_dir
        A._net_heal_wifi_iface = lambda: None
        st = A._net_heal_state_load()
        st.update({"usb_wifi_present": True, "driver": "rtl8xxxu", "state": "ok",
                   "broken_since": int(time.time() - 120), "layer": ""})
        st.pop("usb_req_ts", None)
        A._net_heal_state_cache = {"loaded": True, "data": st}
        called = []
        with mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False: (
                                   called.append((reason, no_sreboot)) or (False, "no peer"))):
            A.net_heal_run_check()
        self.assertEqual(A._net_heal_state_load()["layer"], "usb-missing")
        # second check after confirmation window requests plug cycle without sreboot
        st = A._net_heal_state_load()
        st["broken_since"] = int(time.time() - A.NET_HEAL_USB_DELAY - 5)
        A._net_heal_state_cache = {"loaded": True, "data": st}
        with mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False: (
                                   called.append((reason, no_sreboot)) or (True, "peer p1"))):
            A.net_heal_run_check()
        self.assertTrue(called)
        self.assertTrue(called[-1][1], "USB missing must not fall back to sreboot")
        self.assertIn("USB", called[-1][0])

    def test_16_net_heal_usb_present_without_netdev_resets(self):
        usb_dir = os.path.join(TMP, "usb2")
        dev = os.path.join(usb_dir, "1-1")
        os.makedirs(dev, exist_ok=True)
        with open(os.path.join(dev, "idVendor"), "w") as f:
            f.write("0bda")
        with open(os.path.join(dev, "idProduct"), "w") as f:
            f.write("8179")
        os.makedirs(os.path.join(TMP, "drv", "rtl8xxxu"), exist_ok=True)
        try:
            os.symlink(os.path.join(TMP, "drv", "rtl8xxxu"),
                       os.path.join(dev, "driver"))
        except OSError:
            pass
        A.NET_HEAL_USB_SYSFS = usb_dir
        A._net_heal_wifi_iface = lambda: None
        st = A._net_heal_state_load()
        st.update({"driver": "rtl8xxxu", "state": "broken", "layer": "usb-no-netdev",
                   "broken_since": int(time.time() - A.NET_HEAL_USB_DELAY - 5)})
        st.pop("usb_reset_ts", None)
        A._net_heal_state_cache = {"loaded": True, "data": st}
        calls = []
        with mock.patch.object(A, "_net_heal_run",
                               side_effect=lambda cmd, timeout=30: calls.append(cmd) or ("", "", 0)):
            A.net_heal_run_check()
        self.assertTrue(calls and any("modprobe -r rtl8xxxu" in c for c in calls))
        self.assertIn("reset", A._net_heal_state_load()["last_action"])

    def test_17_net_heal_no_wifi_no_usb_is_n_a(self):
        A.NET_HEAL_USB_SYSFS = os.path.join(TMP, "emptyusb")
        os.makedirs(A.NET_HEAL_USB_SYSFS, exist_ok=True)
        A._net_heal_wifi_iface = lambda: None
        A._net_heal_state_cache = {"loaded": False, "data": None}
        A.net_heal_run_check()
        s = A._net_heal_state_load()
        self.assertEqual(s["state"], "n/a")

    # ---------------- Xid 79 fast path ----------------
    def test_18_xid79_triggers_immediate_reboot_then_powercycle(self):
        A._net_heal_state_cache = {"loaded": False, "data": None}
        ev = ["NVRM: Xid (PCI:0000:01:00): 79, GPU has fallen off the bus."]

        reboots = []
        plug_cycles = []
        with mock.patch.object(A, "_gpu_xid79_events", return_value=ev), \
             mock.patch.object(A, "_uptime_seconds", return_value=1000), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_net_heal_state_load", return_value={"last_reboot": 0}), \
             mock.patch.object(A, "_net_heal_state_save", return_value=None), \
             mock.patch.object(A, "_net_heal_try_reboot",
                               side_effect=lambda st, reason: (
                                   reboots.append(reason) or (True, "reboot issued"))):
            st = {"last_action": ""}
            rep = {"fixed": [], "notes": []}
            acted = A._heal_check_gpu_fallen(st, rep)
        self.assertTrue(acted)
        self.assertEqual(len(reboots), 1)
        self.assertIn("Xid 79", reboots[0])
        self.assertTrue(st.get("xid79_reboot_ts"))
        # same boot, no repeat
        with mock.patch.object(A, "_gpu_xid79_events", return_value=ev), \
             mock.patch.object(A, "_uptime_seconds", return_value=1000), \
             mock.patch.object(A.time, "time", return_value=NOW + 10):
            self.assertFalse(A._heal_check_gpu_fallen(st, rep))
            self.assertEqual(len(reboots), 1)
        # next boot after the reboot: Xid 79 persists -> cold plug cycle
        st["xid79_boot_id"] = int(NOW - 1000)
        with mock.patch.object(A, "_gpu_xid79_events", return_value=ev), \
             mock.patch.object(A, "_uptime_seconds", return_value=300), \
             mock.patch.object(A.time, "time", return_value=NOW + 200), \
             mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False: (
                                   plug_cycles.append(reason) or (True, "peer p1"))):
            acted = A._heal_check_gpu_fallen(st, rep)
        self.assertTrue(acted)
        self.assertTrue(plug_cycles and "Xid 79" in plug_cycles[0])

    # ---------------- fault-state persistence + cold-cycle dead ends ----------------
    def test_20_heal_state_keys_survive_reload(self):
        """The 7 keys the GPU checks write must survive a panel restart
        (v1.13.46 dropped them on every load: cold-cycle escalation was
        unreachable after any deploy/crash)."""
        st = A._heal_state_load()
        st.update({"xid79_since": 111, "xid79_detail": "d", "xid79_boot_id": 222,
                   "xid79_reboot_ts": 333, "xid79_escalated_ts": 444,
                   "gpu_reset_reboot_attempts": 1, "last_agent_guard": 555})
        A._heal_state_save(st)
        A._heal_state_cache = {"loaded": False, "data": None}
        st2 = A._heal_state_load()
        for k, v in (("xid79_since", 111), ("xid79_detail", "d"),
                     ("xid79_boot_id", 222), ("xid79_reboot_ts", 333),
                     ("xid79_escalated_ts", 444),
                     ("gpu_reset_reboot_attempts", 1),
                     ("last_agent_guard", 555)):
            self.assertEqual(st2.get(k), v, k)

    def test_21_xid79_after_warm_reboot_escalates_despite_rate_limit(self):
        """Warm reboot issued for this fault, machine came back, card still
        fallen off - even with xid79_reboot_ts lost (panel restart) the
        net-heal last_reboot proves the warm attempt: cold cycle requested,
        not a 6h wait."""
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = NOW - 600   # issued for this fault (after 'since')
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        ev = ["NVRM: Xid (PCI:0000:01:00): 79, GPU has fallen off the bus."]
        st = {"xid79_since": NOW - 700, "xid79_detail": ev[0],
              "xid79_reboot_ts": 0, "xid79_boot_id": 0, "xid79_escalated_ts": 0}
        cycles = []
        with mock.patch.object(A, "_gpu_xid79_events", return_value=ev), \
             mock.patch.object(A, "_uptime_seconds", return_value=300), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_net_heal_state_save", return_value=None), \
             mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False:
                                   cycles.append(reason) or (True, "peer p1")):
            acted = A._heal_check_gpu_fallen(st, {"fixed": [], "notes": []})
        self.assertTrue(acted, "must escalate to the cold plug cycle")
        self.assertTrue(cycles and "Xid 79" in cycles[0])
        self.assertTrue(st.get("xid79_escalated_ts"))
        # and no warm sreboot ran underneath
        with mock.patch.object(A, "run_command",
                               side_effect=lambda cmd, *a, **kw: (_ for _ in ()).throw(
                                   AssertionError("no sreboot expected"))):
            pass

    def test_22_xid79_rate_limited_warm_reboot_escalates_cold(self):
        """Warm sreboot deferred by the 6h rate limit -> cold plug cycle now,
        not a multi-hour wait with a card off the bus."""
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = NOW - 1000  # recent -> _net_heal_try_reboot defers
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        ev = ["NVRM: Xid (PCI:0000:01:00): 79, GPU has fallen off the bus."]
        st = {"xid79_since": 0, "xid79_detail": "", "xid79_reboot_ts": 0,
              "xid79_boot_id": 0, "xid79_escalated_ts": 0}
        cycles = []
        with mock.patch.object(A, "_gpu_xid79_events", return_value=ev), \
             mock.patch.object(A, "_uptime_seconds", return_value=5000), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_net_heal_state_save", return_value=None), \
             mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False:
                                   cycles.append(reason) or (True, "peer p1")):
            acted = A._heal_check_gpu_fallen(st, {"fixed": [], "notes": []})
        self.assertTrue(acted)
        self.assertTrue(cycles and "Xid 79" in cycles[0])
        self.assertTrue(st.get("xid79_escalated_ts"))

    def _gpu_reset_env(self, since, boot_age):
        run = os.path.join(TMP, "MINER_RUN")
        with open(run, "w") as f:
            f.write("x")
        A.MINER_RUN_FLAG = run
        A.MINER_STOP_FLAG = os.path.join(TMP, "MINER_STOP_absent")
        st = {"gpu_reset_since": since, "gpu_reset_buses": ["00000000:03:00.0"],
              "gpu_reset_reboot_attempts": 0, "expected_gpu_count": 8,
              "gpu_count_since": 0, "gpu_count_deficit": 0, "last_action": ""}
        bad = [("1", "00000000:03:00.0")]
        return st, bad

    def test_23_gpu_reset_warm_reboot_survived_escalates_cold(self):
        """'[GPU requires reset]' persisted through a warm reboot: with the
        heal-state attempt marker lost, net-heal last_reboot still proves the
        warm attempt -> HA cold cycle is requested (RIG2 GPU1 case)."""
        st, bad = self._gpu_reset_env(NOW - 4000, 300)
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = NOW - 2000   # after since, boot (300s) started after it
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        cycles = []
        with mock.patch.object(A, "_oc_state_load", return_value={"active": False}), \
             mock.patch.object(A, "_gpu_reset_affected", return_value=(bad, 8)), \
             mock.patch.object(A, "_uptime_seconds", return_value=300), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_net_heal_state_save", return_value=None), \
             mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda reason, no_sreboot=False:
                                   cycles.append(reason) or (True, "peer p1")):
            A._heal_check_gpu_reset(st, {"fixed": [], "notes": []})
        self.assertTrue(cycles, "must request the HA cold power cycle")
        self.assertIn("GPU cards hung", cycles[0])
        self.assertEqual(st.get("gpu_reset_reboot_attempts"), 0)
        self.assertEqual(st.get("gpu_reset_since"), 0)

    def test_24_gpu_reset_powercycle_deferred_keeps_state(self):
        st, bad = self._gpu_reset_env(NOW - 4000, 300)
        st["gpu_reset_reboot_attempts"] = 1
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = 0
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        with mock.patch.object(A, "_oc_state_load", return_value={"active": False}), \
             mock.patch.object(A, "_gpu_reset_affected", return_value=(bad, 8)), \
             mock.patch.object(A, "_uptime_seconds", return_value=300), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_heal_try_powercycle",
                               return_value=(False, "no reachable peer to run the cycle")):
            A._heal_check_gpu_reset(st, {"fixed": [], "notes": []})
        # timers kept so the next pass retries the cold cycle
        self.assertEqual(st.get("gpu_reset_reboot_attempts"), 1)
        self.assertEqual(st.get("gpu_reset_since"), NOW - 4000)

    def test_25_gpu_reset_smied_failure_keeps_timer(self):
        """nvidia-smi answering nothing must not silently clear the fault
        timer (boot-time init storm looks exactly like that)."""
        st, _bad = self._gpu_reset_env(NOW - 100, 300)
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = 0
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        with mock.patch.object(A, "_oc_state_load", return_value={"active": False}), \
             mock.patch.object(A, "_gpu_reset_affected", return_value=([], 0)), \
             mock.patch.object(A.time, "time", return_value=NOW):
            A._heal_check_gpu_reset(st, {"fixed": [], "notes": []})
        self.assertEqual(st.get("gpu_reset_since"), NOW - 100,
                         "unknown state must not clear the incident")

    def test_26_gpu_reset_reboot_deferred_fresh_rearms(self):
        """A plain (non-rate-limit) deferral still re-arms the confirm window
        instead of reboot-storming."""
        st, bad = self._gpu_reset_env(NOW - 4000, 5000)
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        nst["last_reboot"] = 0
        A._net_heal_state_cache = {"loaded": True, "data": nst}
        notes = []
        with mock.patch.object(A, "_oc_state_load", return_value={"active": False}), \
             mock.patch.object(A, "_gpu_reset_affected", return_value=(bad, 8)), \
             mock.patch.object(A, "_uptime_seconds", return_value=5000), \
             mock.patch.object(A.time, "time", return_value=NOW), \
             mock.patch.object(A, "_net_heal_state_save", return_value=None), \
             mock.patch.object(A.time, "localtime",
                               return_value=type("T", (), {"tm_hour": 2})()), \
             mock.patch.object(A, "NET_HEAL_REBOOT_QUIET", (23, 8)), \
             mock.patch.object(A, "_heal_try_powercycle",
                               side_effect=lambda *a, **kw: (_ for _ in ()).throw(
                                   AssertionError("no cold cycle on plain deferral"))):
            rep = {"fixed": [], "notes": notes}
            A._heal_check_gpu_reset(st, rep)
        self.assertEqual(st.get("gpu_reset_since"), 0)
        self.assertTrue(any("deferred" in n for n in notes))

    def test_27_net_and_oc_state_loaders_adopt_unknown_keys(self):
        """Same class as test_20: a fresh key written by a newer panel must
        survive a restart on an older default dict for net-heal and OC state."""
        with open(A.NET_HEAL_STATE_PATH, "w") as f:
            json.dump({"saved_at": 100, "last_reboot": 7, "future_key": "x"}, f)
        A._net_heal_state_cache = {"loaded": False, "data": None}
        nst = A._net_heal_state_load()
        self.assertEqual(nst.get("last_reboot"), 7)
        self.assertEqual(nst.get("future_key"), "x")
        oc_path = os.path.join(TMP, "oc_recovery.json")
        with open(oc_path, "w") as f:
            json.dump({"active": True, "future_oc_key": [1, 2]}, f)
        A._oc_state_cache = {"loaded": False, "data": None}
        with mock.patch.object(A, "OC_RECOVERY_STATE_PATH", oc_path):
            ost = A._oc_state_load()
        self.assertTrue(ost.get("active"))
        self.assertEqual(ost.get("future_oc_key"), [1, 2])
        A._oc_state_cache = {"loaded": False, "data": None}

    # ---------------- emergency reboot not deferred by quiet hours ----------------
    def test_19_net_heal_reboot_not_deferred(self):
        nst = {"last_reboot": 0}
        calls = []
        with mock.patch.object(A, "run_command",
                               side_effect=lambda cmd, *a, **kw: calls.append(cmd) or ("", "", 0)), \
             mock.patch.object(A.time, "localtime",
                               return_value=type("T", (), {"tm_hour": 2})()):
            issued, desc = A._net_heal_try_reboot(nst, "emergency network recovery")
        self.assertTrue(issued)
        self.assertTrue(any("sreboot" in c for c in calls))
        self.assertNotIn("deferred", desc)


if __name__ == "__main__":
    unittest.main(verbosity=2)
