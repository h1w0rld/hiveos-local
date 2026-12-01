#!/usr/bin/env python3
"""Field-by-field matrix for the GPU overclock apply path.

Drives the REAL Flask route (/api/overclock), the real validator, the real
conf writer and get_overclocks_formatted (the /api/stats overclocks payload
the OC forms prefill from), with nvidia-smi / nvidia-oc / verification mocked.

Covers every field (core, lcore, mem, lmem, pl, fan, delay, flags) in every
representation (scalar, per-GPU list, empty, single-GPU) plus the validation
rejects and the hive-padding semantics of the stats payload.

Run: python3 tests/test_oc_fields_matrix.py
"""
import os
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.environ["HIVE_CONFIG_DIR"] = "/tmp/hive-test-config-ocmatrix"
os.makedirs(os.environ["HIVE_CONFIG_DIR"], exist_ok=True)
with open(os.path.join(os.environ["HIVE_CONFIG_DIR"], "dashboard.key"), "w") as _f:
    _f.write("testkey")
sys.path.insert(0, REPO_ROOT)
import app  # noqa: E402

TEST_CONFIG_DIR = os.environ["HIVE_CONFIG_DIR"]
app.HIVE_CONFIG_DIR = TEST_CONFIG_DIR
app.PIN_PATH = os.path.join(TEST_CONFIG_DIR, "dashboard.key")
app.app.config["ACCESS_PASSWORD"] = "testkey"

GPU_COUNT = 4
CONF = os.path.join(TEST_CONFIG_DIR, "nvidia-oc.conf")
SEED = ('CLOCK="255"\nMEM=""\nFAN=""\nLCLOCK="1655 1655 1655 1655"\n'
        'LMEM="810 810 810 810"\nPLIMIT="140 140 140 140"\n'
        'POWERMIZER="1"\nRUNNING_DELAY="30"\n')

app.NVIDIA_OC_CONF = CONF
app.AMD_OC_CONF = os.path.join(TEST_CONFIG_DIR, "amd-oc.conf")
app.backup_configs = lambda *a, **kw: None
app.record_metrics_event = lambda *a, **kw: None
app.guard_note_config_change = lambda *a, **kw: None
app.verify_and_lock_clocks = lambda *a, **kw: None
app.run_nvidia_oc = lambda: ("", "", 0)
app._nvidia_smi = lambda *a, **kw: ("", "", 0)


def gpu_stats(power_supported=True, pmax=175.0):
    return {"gpus": [
        {"brand": "NVIDIA", "index": i, "power_limit": 140.0, "power_default": pmax,
         "power_max": pmax, "pl_supported": power_supported,
         "core_clock": 1400, "core_default": 1400, "mem_clock": 4000, "mem_default": 4000}
        for i in range(GPU_COUNT)
    ], "igpus": []}


app.get_gpu_stats = gpu_stats
CLIENT = app.app.test_client()
_checked = [0]


def check(name, cond, extra=None):
    _checked[0] += 1
    if not cond:
        raise AssertionError(f"FAIL {name}: {extra!r}")
    print(f"PASS {name}")


def send(payload):
    with open(CONF, "w") as f:
        f.write(SEED)
    resp = CLIENT.post("/api/overclock", json=payload,
                       headers={"Authorization": "Bearer testkey"})
    return resp, app.parse_shell_config(CONF)


def base(**over):
    p = {"gpu": "all", "brand": "NVIDIA"}
    p.update(over)
    return p


def ok(payload):
    resp, conf = send(payload)
    assert resp.status_code == 200, (resp.status_code, resp.get_json())
    body = resp.get_json()
    assert body.get("success") is True, body
    return conf, body


def rejected(payload, frag=None):
    resp, conf = send(payload)
    assert resp.status_code == 400, (resp.status_code, resp.get_json())
    if frag:
        assert frag in resp.get_json().get("message", ""), resp.get_json()
    return conf


# ----------------------------------------------------------------- rejects
def section_rejects():
    # the core field is dual-purpose: <=500 = offset, >500 = locked clock
    c = rejected(base(core="4000"), "locked core clock")
    check("core lock 4000 rejected", True)
    check("reject leaves conf untouched", c.get("CLOCK") == "255", c.get("CLOCK"))
    c = rejected(base(core="-1500"), "core clock offset")
    check("core offset -1500 rejected", True)
    rejected(base(lcore="400"), "fixed core clock")
    check("lcore 400 rejected", True)
    rejected(base(lcore="3000 500 200 0"), "fixed core clock")
    check("lcore list with bad token rejected", True)
    rejected(base(lmem="25000"), "lock memory clock")
    check("lmem 25000 rejected", True)
    rejected(base(pl="700"), "power limit")
    check("pl 700 rejected", True)
    rejected(base(fan="150"), "fan speed")
    check("fan 150 rejected", True)
    rejected(base(mem="-2500"), "memory clock offset")
    check("mem -2500 rejected", True)
    # hive clamps the apply delay to MAX_DELAY=300: >300 must be refused,
    # not silently written into a conf hive would never honor
    rejected(base(delay="400"), "0 and 300")
    check("delay 400 rejected (hive MAX_DELAY=300)", True)
    # delay is a rig-wide scalar: a list would be stored verbatim
    rejected(base(delay="10 20"), "single number")
    check("delay list rejected", True)
    # whitespace-only is not a number (400, not a silent "" write)
    rejected(base(core="   "), "must be valid integers")
    check("whitespace core rejected", True)
    # injection attempts stay out
    rejected(base(core="280; touch /tmp/pwn"), "character detected")
    rejected(base(lcore="$(id)"), "character detected")
    check("injection strings rejected", True)
    # AMD ranges
    rejected(base(brand="AMD", core="3001"), "core clock")
    rejected(base(brand="AMD", pl="501"), "power limit")
    rejected(base(brand="AMD", fan="101"), "fan speed")
    check("AMD ranges enforced", True)


# ------------------------------------------------------- field x form paths
def section_scalars():
    c, _ = ok(base(core="280"))
    check("all-GPU scalar core -> padded", c["CLOCK"] == "280 280 280 280", c["CLOCK"])
    c, _ = ok(base(core="280 0 100"))
    check("all-GPU core list, 0/missing token keep current",
          c["CLOCK"] == "280 255 100 255", c["CLOCK"])
    c, _ = ok(base(core=""))
    check("all-GPU empty core = no change", c["CLOCK"] == "255 255 255 255", c["CLOCK"])
    c, _ = ok(base(mem="-3000"))
    check("LOWMEM -3000 accepted and stored", c["MEM"] == "-3000 -3000 -3000 -3000", c["MEM"])
    c, _ = ok(base(fan="80"))
    check("all-GPU scalar fan", c["FAN"] == "80 80 80 80", c["FAN"])
    c, _ = ok(base(fan="0 100 0 0"))
    check("all-GPU fan list, 0=skip", c["FAN"] == "0 100 0 0", c["FAN"])
    c, _ = ok(base(fan="0 100"))
    check("all-GPU short fan list keeps seed zeros beyond", c["FAN"] == "0 100 0 0", c["FAN"])
    c, _ = ok(base(pl="150"))
    check("all-GPU scalar PL (pmax 175 allows)", c["PLIMIT"] == "150 150 150 150", c["PLIMIT"])
    c, _ = ok(base(pl="200"))
    check("all-GPU PL above pmax saturated to card max", c["PLIMIT"] == "175 175 175 175", c["PLIMIT"])


def section_single_gpu():
    c, _ = ok(base(gpu="1", index=1, core="100"))
    check("single-GPU core writes only that slot", c["CLOCK"] == "255 100 255 255", c["CLOCK"])
    c, _ = ok(base(gpu="2", index=2, lcore=""))
    check("single-GPU empty lcore clears that lock", c["LCLOCK"] == "1655 1655 0 1655", c["LCLOCK"])
    check("other locks untouched", c["LCLOCK"].split().count("1655") == 3, c["LCLOCK"])
    c, _ = ok(base(gpu="3", index=3, lmem="1500"))
    check("single-GPU lmem writes that slot", c["LMEM"] == "810 810 810 1500", c["LMEM"])
    c, _ = ok(base(gpu="0", index=0, pl=""))
    check("single-GPU empty PL clears that limit", c["PLIMIT"] == "0 140 140 140", c["PLIMIT"])
    c, _ = ok(base(gpu="1", index=1, fan="65"))
    check("single-GPU fan", c["FAN"] == "0 65 0 0", c["FAN"])
    # rig-wide flags from the per-GPU modal (strings '1'/'0')
    c, _ = ok(base(gpu="2", index=2, led="1", idle="1", p0="1", pill="1"))
    check("per-GPU modal flags written", c["LOGO_BRIGHTNESS"] == "0" and c["POWERMIZER"] == "2"
          and c["FORCESTATE"] == "1" and c["OHGODAPILL_ENABLED"] == "1", c)
    c, _ = ok(base(gpu="2", index=2, led="0", idle="0", p0="0", pill="0"))
    check("per-GPU modal flags cleared", c["LOGO_BRIGHTNESS"] == "" and c["POWERMIZER"] == "1"
          and c["FORCESTATE"] == "" and c["OHGODAPILL_ENABLED"] == "", c)
    # delay IS prefilled from stats in the modal; a blank field used to post
    # '0' and wipe the rig-wide RUNNING_DELAY on any per-GPU edit
    c, _ = ok(base(gpu="0", index=0, core="280", delay="30"))
    check("typed delay preserved", c["RUNNING_DELAY"] == "30", c["RUNNING_DELAY"])
    c, _ = ok(base(gpu="0", index=0, core="281"))
    check("delay without delay-key unchanged", c["RUNNING_DELAY"] == "30", c["RUNNING_DELAY"])


def section_delay():
    c, _ = ok(base(delay="0"))
    check("delay 0 clears RUNNING_DELAY", c["RUNNING_DELAY"] == "", c["RUNNING_DELAY"])
    c, _ = ok(base(delay=""))
    check("delay '' clears RUNNING_DELAY (saved as empty)", c["RUNNING_DELAY"] == "", c["RUNNING_DELAY"])
    c, _ = ok(base(delay="300"))
    check("delay 300 accepted (hive MAX_DELAY)", c["RUNNING_DELAY"] == "300", c["RUNNING_DELAY"])
    c, _ = ok(base(delay="29"))
    check("delay under 30 written (hive clamps at apply)", c["RUNNING_DELAY"] == "29", c["RUNNING_DELAY"])


# ------------------------------------------- get_overclocks_formatted / stats
def section_formatted():
    with open(CONF, "w") as f:
        f.write(SEED.replace('LCLOCK="1655 1655 1655 1655"', 'LCLOCK="1655 0 1500"'))
    oc = app.get_overclocks_formatted(nvidia_count=GPU_COUNT, amd_count=0)
    check("stats core scalar padded to GPU count", oc["nvidia"]["core"] == ["255"] * 4, oc["nvidia"]["core"])
    check("stats lcore short list padded with LAST token",
          oc["nvidia"]["lcore"] == ["1655", "", "1500", "1500"], oc["nvidia"]["lcore"])
    check("stats pl padded", oc["nvidia"]["pl"] == ["140"] * 4, oc["nvidia"]["pl"])
    check("stats flags mapped from conf", oc["nvidia"]["idle"] == "0" and oc["nvidia"]["delay"] == "30", oc["nvidia"])
    # empty conf -> "0" placeholders, not a short list
    with open(CONF, "w") as f:
        f.write('POWERMIZER="2"\n')
    oc = app.get_overclocks_formatted(nvidia_count=3, amd_count=0)
    check("empty conf -> full '0' list", oc["nvidia"]["core"] == ["0", "0", "0"], oc["nvidia"]["core"])
    check("idle flag from POWERMIZER=2", oc["nvidia"]["idle"] == "1", oc["nvidia"])
    # legacy fallback: no count argument -> length of the widest conf list
    with open(CONF, "w") as f:
        f.write(SEED)
    oc = app.get_overclocks_formatted()
    check("no-count fallback still works", len(oc["nvidia"]["core"]) == 4, oc["nvidia"]["core"])
    # LED flag: LOGO_BRIGHTNESS=0 means LEDs OFF -> led="1"
    with open(CONF, "w") as f:
        f.write(SEED + 'LOGO_BRIGHTNESS="0"\n')
    oc = app.get_overclocks_formatted(nvidia_count=GPU_COUNT, amd_count=0)
    check("led flag from LOGO_BRIGHTNESS=0", oc["nvidia"]["led"] == "1", oc["nvidia"])


def section_stats_wiring():
    saved = (app.get_gpu_stats, app.get_system_stats, app.get_miner_hashrate,
             app.get_miner_uptime_seconds, app.get_miner_shares, app.get_extra_fans_summary)
    app.get_gpu_stats = gpu_stats
    app.get_system_stats = lambda: {}
    app.get_miner_hashrate = lambda: (0.0, {}, "")
    app.get_miner_uptime_seconds = lambda: 0
    app.get_miner_shares = lambda: None
    app.get_extra_fans_summary = lambda: {}
    try:
        with open(CONF, "w") as f:
            f.write(SEED)
        payload = app.collect_stats_payload()
        oc = payload["overclocks"]["nvidia"]
        check("/api/stats overclocks padded to real GPU count",
              len(oc["core"]) == GPU_COUNT and len(oc["lmem"]) == GPU_COUNT, oc)
    finally:
        (app.get_gpu_stats, app.get_system_stats, app.get_miner_hashrate,
         app.get_miner_uptime_seconds, app.get_miner_shares, app.get_extra_fans_summary) = saved


def run():
    section_rejects()
    section_scalars()
    section_single_gpu()
    section_delay()
    section_formatted()
    section_stats_wiring()
    print(f"ALL OC FIELD MATRIX TESTS PASSED ({_checked[0]} checks)")


if __name__ == "__main__":
    run()
