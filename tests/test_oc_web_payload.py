#!/usr/bin/env python3
"""POST /api/overclock with the exact payload the dashboard posts.

The OC form sends the four checkboxes as JSON booleans and gpu:"all", and the
panel answered that payload with "NVIDIA led flag must be 0 or 1." - the form's
Apply never wrote a config on any rig (RIG6 symptom: "cannot apply
overclock"). Drives the real Flask route, the real validator and the real conf
writer, with nvidia-smi / nvidia-oc mocked.

Run: python3 tests/test_oc_web_payload.py
"""
import os
import sys
from types import SimpleNamespace

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.environ["HIVE_CONFIG_DIR"] = "/tmp/hive-test-config-ocweb"
os.makedirs(os.environ["HIVE_CONFIG_DIR"], exist_ok=True)
with open(os.path.join(os.environ["HIVE_CONFIG_DIR"], "dashboard.key"), "w") as _f:
    _f.write("testkey")
sys.path.insert(0, REPO_ROOT)
import app  # noqa: E402

os.chdir(REPO_ROOT)

# /hive-config is hardcoded in app.py and unwritable on macOS, so the panel
# would fall back to a random in-memory password -> point it at the test dir
TEST_CONFIG_DIR = os.environ["HIVE_CONFIG_DIR"]
app.HIVE_CONFIG_DIR = TEST_CONFIG_DIR  # the writer/reader allowlist uses this at call time
app.PIN_PATH = os.path.join(TEST_CONFIG_DIR, "dashboard.key")
with open(app.PIN_PATH, "w") as _f:
    _f.write("testkey")
app.app.config["ACCESS_PASSWORD"] = "testkey"

GPU_COUNT = 4
CONF = os.path.join(os.environ["HIVE_CONFIG_DIR"], "nvidia-oc.conf")
SEED = ('CLOCK=""\nMEM=""\nFAN=""\nLCLOCK="1655 1655 1655 1655"\n'
        'LMEM="810 810 810 810"\nPLIMIT="140 140 140 140"\n'
        'POWERMIZER="1"\nRUNNING_DELAY="5"\n')

app.NVIDIA_OC_CONF = CONF
app.AMD_OC_CONF = os.path.join(os.environ["HIVE_CONFIG_DIR"], "amd-oc.conf")
app.backup_configs = lambda *a, **kw: None
app.record_metrics_event = lambda *a, **kw: None
app.guard_note_config_change = lambda *a, **kw: None
app.verify_and_lock_clocks = lambda *a, **kw: None
app.run_nvidia_oc = lambda: ("", "", 0)
app._nvidia_smi = lambda *a, **kw: (
    "GPU 0: NVIDIA GeForce RTX 3070 (UUID: GPU-0)\n"
    "     Clocks Event Reasons : Not Active\n"
    "     Graphics : 1650 MHz\n"
    "     Memory : 810 MHz\n",
    "",
    0,
)


def gpu_stats(power_supported=True, pmax=175.0, plimit=140.0):
    return {"gpus": [
        {
            "brand": "NVIDIA",
            "index": i,
            "power_limit": plimit,
            "power_default": pmax,
            "power_max": pmax,
            "pl_supported": power_supported,
            "core_clock": 1400,
            "core_default": 1400,
            "mem_clock": 4000,
            "mem_default": 4000,
        }
        for i in range(GPU_COUNT)
    ]}


app.get_gpu_stats = gpu_stats
CLIENT = app.app.test_client()


def payload(**over):
    # Exactly what static/js/app.js posts for "Apply to all": booleans for the
    # checkboxes, space separated per-GPU lists, empty boxes as empty strings
    base = {
        "gpu": "all",
        "brand": "NVIDIA",
        "core": "",
        "lcore": "1655 1655 1655 1655",
        "mem": "",
        "lmem": "810 810 810 810",
        "pl": "",
        "fan": "",
        "delay": "5",
        "led": False,
        "p0": False,
        "idle": False,
        "pill": False,
    }
    base.update(over)
    return base


def send(**over):
    with open(CONF, "w") as f:
        f.write(SEED)
    resp = CLIENT.post("/api/overclock", json=payload(**over),
                   headers={"Authorization": "Bearer testkey"})
    body = resp.get_json()
    assert resp.status_code == 200, (resp.status_code, body)
    assert body.get("success") is True, body
    return app.parse_shell_config(CONF)


def run():
    # 1. the dashboard's own payload (JSON booleans) is accepted at all
    parsed = send()
    print("1. checkbox booleans accepted, PL cleared:", repr(parsed.get("PLIMIT")))
    # hive's "no limit" token is 0 - the stale 140 must be gone, otherwise the
    # form shows 140 again right after Apply
    assert parsed.get("PLIMIT") == "0 0 0 0", parsed

    # 2. a typed limit is written verbatim
    parsed = send(pl="140")
    print("2. typed PL:", repr(parsed.get("PLIMIT")))
    assert parsed.get("PLIMIT") == "140 140 140 140", parsed

    # 3. ticked checkboxes reach the config (they used to read as unticked)
    parsed = send(led=True, p0=True, idle=True, pill=True)
    print("3. flags on:", parsed.get("LOGO_BRIGHTNESS"), parsed.get("FORCESTATE"),
          parsed.get("POWERMIZER"), parsed.get("OHGODAPILL_ENABLED"))
    assert parsed.get("LOGO_BRIGHTNESS") == "0", parsed
    assert parsed.get("FORCESTATE") == "1", parsed
    assert parsed.get("POWERMIZER") == "2", parsed
    assert parsed.get("OHGODAPILL_ENABLED") == "1", parsed

    # 4. unticked checkboxes clear the flags (POWERMIZER=1 is hive's "off")
    parsed = send(led=False, p0=False, idle=False, pill=False)
    print("4. flags off:", repr(parsed.get("LOGO_BRIGHTNESS")), repr(parsed.get("FORCESTATE")),
          repr(parsed.get("POWERMIZER")), repr(parsed.get("OHGODAPILL_ENABLED")))
    assert parsed.get("LOGO_BRIGHTNESS") == "", parsed
    assert parsed.get("FORCESTATE") == "", parsed
    assert parsed.get("POWERMIZER") == "1", parsed
    assert parsed.get("OHGODAPILL_ENABLED") == "", parsed

    # 5. "1"/"0" strings (curl probes, OC presets) keep working
    parsed = send(led="1", p0="0", idle="1", pill="0", pl="140")
    print("5. string flags:", parsed.get("LOGO_BRIGHTNESS"), repr(parsed.get("FORCESTATE")),
          parsed.get("POWERMIZER"), "PL", repr(parsed.get("PLIMIT")))
    assert parsed.get("LOGO_BRIGHTNESS") == "0", parsed
    assert parsed.get("FORCESTATE") == "", parsed
    assert parsed.get("POWERMIZER") == "2", parsed
    assert parsed.get("PLIMIT") == "140 140 140 140", parsed

    # 6. locked clocks survive a PL-only apply
    parsed = send(pl="")
    print("6. locks:", repr(parsed.get("LCLOCK")), repr(parsed.get("LMEM")))
    assert parsed.get("LCLOCK") == "1655 1655 1655 1655", parsed
    assert parsed.get("LMEM") == "810 810 810 810", parsed

    # 7. a real payload rejection is still a rejection (not silently accepted)
    with open(CONF, "w") as f:
        f.write(SEED)
    body = CLIENT.post("/api/overclock", json=payload(pl="900"),
                     headers={"Authorization": "Bearer testkey"}).get_json()
    print("7. out-of-range PL:", body.get("message"))
    assert body.get("success") is False, body

    print("ALL OC WEB PAYLOAD TESTS PASSED")


run()
