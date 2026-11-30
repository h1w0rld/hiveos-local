"""Real-behaviour tests for the OC power-limit fix (uses app.py functions)."""
import os, sys, tempfile

sys.path.insert(0, '/Users/user/Documents/Projects/hive-local')
import app as A

TMP = tempfile.mkdtemp()
A.HIVE_CONFIG_DIR = TMP          # parse/write whitelist is a prefix check on this
A.NVIDIA_OC_CONF = os.path.join(TMP, 'nvidia-oc.conf')
A.AMD_OC_CONF = os.path.join(TMP, 'amd-oc.conf')
A.get_gpu_stats = lambda: {"gpus": GPUS}
A.run_nvidia_oc = lambda: ("", "", 0)
A.verify_locked_clocks = lambda d: {}
A._verify_locked_mem = lambda d: {}
A._set_oc_applied = lambda x: None

LAPTOP = [{"index": i, "brand": "NVIDIA", "power_limit": 0.0, "power_min": 1.0,
           "power_max": 115.0, "pl_supported": False, "power_default": 115.0} for i in range(8)]
DESKTOP = [{"index": i, "brand": "NVIDIA", "power_limit": 130.0, "power_min": 100.0,
            "power_max": 280.0, "pl_supported": True, "power_default": 220.0} for i in range(8)]

fails = []

def run(seed_conf, data, apply_all, gpu_index, gpus):
    global GPUS
    GPUS = gpus
    with open(A.NVIDIA_OC_CONF, 'w') as f:
        f.write(seed_conf)
    ok, msg = A._apply_nvidia_oc(data, apply_all, gpu_index)
    conf = A.parse_shell_config(A.NVIDIA_OC_CONF)
    return ok, msg, conf

def pl_of(conf):
    return conf.get("PLIMIT", "")

def check(name, got, want):
    if got != want:
        fails.append("%s\n   got  %r\n   want %r" % (name, got, want))
        print("FAIL", name)
    else:
        print("ok  ", name)

RIG6_SEED = ('CLOCK="240 240 240 240 240 240 240 240"\n'
             'LCLOCK="1650 1650 1650 1650 1650 1650 1650 1485"\n'
             'MEM="0 0 0 0 0 0 0 0"\nLMEM="1000 1000 1000 1000 1000 1000 1000 1000"\n'
             'FAN="0 0 0 0 0 0 0 0"\nPLIMIT="140 140 140 140 140 140 140 140"\n')
ZERO8 = "0 0 0 0 0 0 0 0"

# RIG6: cleared PL field must reset the limit (hive 0 token), not keep 140
ok, msg, conf = run(RIG6_SEED, {"pl": ""}, True, None, LAPTOP)
check("laptop: cleared PL resets to 0", pl_of(conf), ZERO8)
check("laptop: cleared PL reports no card lock note", msg, "")

# RIG6: PL 140 is impossible on 115 W laptop cards -> cleared + explained
ok, msg, conf = run(RIG6_SEED, {"pl": "140"}, True, None, LAPTOP)
check("laptop: PL 140 is not written", pl_of(conf), ZERO8)
check("laptop: PL 140 explained", "card locks its power limit" in msg, True)

# RIG6: a stale PLIMIT=140 on cards that cannot set PL is normalized to the
# hive "no limit" token on any apply, and the user is told why
ok, msg, conf = run(RIG6_SEED, {"lmem": "1000"}, True, None, LAPTOP)
check("laptop: stale PL 140 normalized on any apply", pl_of(conf), ZERO8)
check("laptop: normalization explained", "card locks its power limit" in msg, True)

# RIG1: normal PL passes through
ok, msg, conf = run(RIG6_SEED, {"pl": "130"}, True, None, DESKTOP)
check("desktop: PL 130 applied", pl_of(conf), "130 130 130 130 130 130 130 130")

# RIG1: over/under the card range -> saturated with a note
ok, msg, conf = run(RIG6_SEED, {"pl": "300"}, True, None, DESKTOP)
check("desktop: PL 300 clamped to card max", pl_of(conf), "280 280 280 280 280 280 280 280")
check("desktop: clamp note", "above this card's max 280 W" in msg, True)
ok, msg, conf = run(RIG6_SEED, {"pl": "50"}, True, None, DESKTOP)
check("desktop: PL 50 clamped to card min", pl_of(conf), "100 100 100 100 100 100 100 100")

# RIG1: cleared PL resets every card
ok, msg, conf = run(RIG6_SEED, {"pl": ""}, True, None, DESKTOP)
check("desktop: cleared PL resets to 0", pl_of(conf), ZERO8)

# single-GPU edit: cleared PL clears only that GPU
ok, msg, conf = run(RIG6_SEED, {"pl": ""}, False, 3, DESKTOP)
check("single GPU: cleared PL touches one GPU", pl_of(conf), "140 140 140 0 140 140 140 140")

# offsets must NOT be cleared by an empty field (no transform)
ok, msg, conf = run(RIG6_SEED, {"core": "", "lmem": ""}, True, None, LAPTOP)
check("empty core offset keeps CLOCK", conf.get("CLOCK", ""), "240 240 240 240 240 240 240 240")
check("empty lmem clears the lock (0 token)", conf.get("LMEM", ""), ZERO8)

print("\n%d failed" % len(fails))
for f in fails:
    print(f)
sys.exit(1 if fails else 0)
