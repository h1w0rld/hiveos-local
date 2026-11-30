"""Real-behaviour tests for the OC path: power-limit whitelist + value guard.

Runs the actual functions from app.py (no mocks of the code under test) with
HIVE_CONFIG_DIR redirected to a temp dir and nvidia-smi/hive nvidia-oc stubbed.
"""
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app  # noqa: E402


def _load_env(gpus):
    tmp = tempfile.mkdtemp()
    app.HIVE_CONFIG_DIR = tmp      # conf whitelist is a prefix check on this dir
    app.NVIDIA_OC_CONF = os.path.join(tmp, 'nvidia-oc.conf')
    app.AMD_OC_CONF = os.path.join(tmp, 'amd-oc.conf')
    app.get_gpu_stats = lambda: {"gpus": gpus}
    app.run_nvidia_oc = lambda: ("", "", 0)
    app.verify_locked_clocks = lambda d: {}
    app._verify_locked_mem = lambda d: {}
    app._set_oc_applied = lambda x: None
    return tmp


LAPTOP = [{"index": i, "brand": "NVIDIA", "power_limit": 0.0, "power_min": 1.0,
           "power_max": 115.0, "pl_supported": False, "power_default": 115.0}
          for i in range(8)]
DESKTOP = [{"index": i, "brand": "NVIDIA", "power_limit": 130.0, "power_min": 65.0,
            "power_max": 280.0, "pl_supported": True, "power_default": 220.0}
           for i in range(8)]

SEED = ('CLOCK="100 100 100 100 100 100 100 100"\n'
        'FAN="70 70 70 70 70 70 70 70"\n'
        'LCLOCK="1650 1650 1650 1650 1650 1650 1650 1485"\n'
        'MEM="0 0 0 0 0 0 0 0"\n'
        'LMEM="810 810 810 810 810 810 810 810"\n'
        'PLIMIT="140 140 140 140 140 140 140 140"\n')

# Exactly what the panel sends (applyNvAll in static/js/app.js): "gpu":"all",
# clearable fields always present, flags as "1"/"0" strings, offset fields
# omitted when their inputs are empty.
DATA_EMPTY_PL = {"gpu": "all", "brand": "NVIDIA",
                 "lcore": "1655 1655 1655 1655 1655 1655 1635 1635",
                 "lmem": "810", "pl": "",
                 "led": "0", "pill": "1", "p0": "0", "idle": "0"}
DATA_P0_ONLY = {"gpu": "all", "brand": "NVIDIA", "pl": "", "lcore": "", "lmem": "",
                "led": "0", "pill": "1", "p0": "1", "idle": "0"}


def _apply(seed, data, gpus):
    _load_env(gpus)
    with open(app.NVIDIA_OC_CONF, 'w') as f:
        f.write(seed)
    ok, _msg = app._apply_nvidia_oc(data, True, None)
    return ok, app.parse_shell_config(app.NVIDIA_OC_CONF)


def test_ui_payload_with_locks_resets_cleared_pl_to_default():
    """The UI sends every field on Apply. A cleared PL must land in the conf as
    hive's "no limit" token 0 (it used to be skipped, which made the limit
    impossible to clear), and the typed locks must be written in full."""
    ok, conf = _apply(SEED, DATA_EMPTY_PL, LAPTOP)
    assert ok is True
    assert conf.get("PLIMIT") == " ".join(["0"] * 8), conf
    assert conf.get("LCLOCK") == "1655 1655 1655 1655 1655 1655 1635 1635", conf
    assert conf.get("LMEM") == "810 810 810 810 810 810 810 810", conf


def test_apply_p0_only_resets_pl_and_locks_keeps_offsets():
    """Documented semantics: an empty PL/lock field on Apply means "clear"
    (hive's nvidia-oc treats 0 as the card's default limit / no lock), while
    the relative offset fields (CLOCK/MEM/FAN) are left untouched."""
    ok, conf = _apply(SEED, DATA_P0_ONLY, LAPTOP)
    assert ok is True
    assert conf.get("PLIMIT") == " ".join(["0"] * 8), conf
    assert conf.get("LCLOCK") == " ".join(["0"] * 8), conf
    assert conf.get("LMEM") == " ".join(["0"] * 8), conf
    assert conf.get("CLOCK") == " ".join(["100"] * 8), conf
    assert conf.get("FAN") == " ".join(["70"] * 8), conf
    assert conf.get("FORCESTATE") == "1", conf


def test_save_from_form_with_pl_writes_values():
    data = dict(DATA_EMPTY_PL, pl="145")
    ok, conf = _apply(SEED, data, DESKTOP)
    assert ok is True
    assert conf.get("PLIMIT") == " ".join(["145"] * 8), conf


def test_save_full_per_gpu_pl_list_from_form():
    pl = " ".join(str(100 + i) for i in range(8))
    data = dict(DATA_EMPTY_PL, lcore="", mem="", lmem="", pl=pl)
    ok, conf = _apply(SEED, data, DESKTOP)
    assert ok is True
    assert conf.get("PLIMIT") == pl, conf


# RIG1 shape: 6x desktop RTX 3070 at 130 W + 2x laptop GPU at 90 W, one fan set
SEED_RIG1 = ('CLOCK="255 255 255 255 255 255 255 255"\n'
             'FAN="40 0 0 0 0 0 0 0"\n'
             'LCLOCK="1650 1650 1650 1650 1650 1650 1650 1650"\n'
             'MEM="0 0 0 0 0 0 0 0"\n'
             'LMEM="810 810 810 810 810 810 810 810"\n'
             'PLIMIT="130 130 130 130 130 130 90 90"\n')
MIXED = DESKTOP[:6] + LAPTOP[6:]
# What the fixed all-GPU card sends for a non-uniform rig (blank fields echo the
# per-GPU lists; see buildAllOcPayload in static/js/app.js)
DATA_KEEP_VARIED_RIG1 = {"gpu": "all", "brand": "NVIDIA", "core": "255", "lcore": "1650",
                         "lmem": "810", "pl": "130 130 130 130 130 130 90 90",
                         "led": "0", "p0": "0", "idle": "1", "pill": "0"}


def test_open_modal_apply_on_mixed_rig_keeps_every_power_limit():
    """RIG1: 130 W on the desktop cards, 90 W on the laptop pair. Applying the
    all-GPU form without edits must leave the desktop limits untouched (the
    blank PL field echoes the varied list instead of resetting it). The laptop
    pair is stored as no-limit because the cards refuse -pl entirely - that is a
    no-op on the hardware (nvtool: "SET POWER LIMIT ... [Not Supported]")."""
    ok, conf = _apply(SEED_RIG1, DATA_KEEP_VARIED_RIG1, MIXED)
    assert ok is True
    assert conf.get("PLIMIT") == "130 130 130 130 130 130 0 0", conf
    assert conf.get("LCLOCK") == " ".join(["1650"] * 8), conf
    assert conf.get("LMEM") == " ".join(["810"] * 8), conf
    assert conf.get("CLOCK") == " ".join(["255"] * 8), conf
    assert conf.get("FAN") == "40 0 0 0 0 0 0 0", conf


def test_laptop_rig_power_limit_is_stored_as_no_limit():
    """RIG6: eight laptop GPUs report power.limit [N/A]; the guard stores the
    "no limit" token instead of a value the card refuses (nvtool: "SET POWER
    LIMIT: 140.0 W [Not Supported]"), while the per-GPU core locks survive."""
    data = dict(DATA_KEEP_VARIED_RIG1, core="240", lmem="1000",
                lcore="1650 1650 1650 1650 1650 1650 1650 1485", pl="140")
    ok, conf = _apply(SEED, data, LAPTOP)
    assert ok is True
    assert conf.get("PLIMIT") == " ".join(["0"] * 8), conf
    assert conf.get("LCLOCK") == "1650 1650 1650 1650 1650 1650 1650 1485", conf
    assert conf.get("LMEM") == " ".join(["1000"] * 8), conf
    assert conf.get("CLOCK") == " ".join(["240"] * 8), conf


def test_value_guard_accepts_everything_the_ui_sends():
    """The guard shipped with doubled anchors (^^...$$) and matched nothing, so
    every POST /api/overclock got 400 'Malicious character' and OC was dead."""
    for v in (True, False, 140, 0, -200, 810.5, None, "", "   ", "140",
              "1655 1655 1635 1635", "-400 -500", "1000 810", "auto", "P0", "100%"):
        assert app.is_safe_parameter_value(v) is True, v


def test_value_guard_blocks_injection():
    for v in ("140; rm -rf /", "a && reboot", "b | nc -e /bin/sh", "$(id)",
              "`id`", "GPU\nreboot", "pl=140", "p|5", "a'b", 'a"b', "{a}",
              "[a]", "140\\", "cat /etc/shadow"):
        assert app.is_safe_parameter_value(v) is False, v


def test_ranges_accept_full_ui_payload():
    ok, msg = app.validate_overclock_ranges(
        "NVIDIA", {"lcore": "1655 1655 1635 1635", "lmem": "810 1000", "pl": "145 145"})
    assert ok is True, msg
    ok, _msg = app.validate_overclock_ranges("NVIDIA", {"pl": "1000"})
    assert ok is False


if __name__ == '__main__':
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
            print("PASS", name)
    print("all OC tests passed")
