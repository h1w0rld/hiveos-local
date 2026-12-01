"""All-GPU overclock form payload test (node, no browser).

Runs the real helpers from static/js/app.js (ocUniformValue / ocFieldVaries /
buildAllOcPayload) in node. Guards the RIG6/RIG1/RIG2 case: a CLEARABLE field
(power limit, locked clocks) left blank because the GPUs do not share one value
must echo the per-GPU list back, not the reset marker - the old behaviour wiped
core/mem locks and power limits of every card on Apply.

Skipped when node is not installed.
"""
import json
import os
import shutil
import subprocess
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_JS = os.path.join(ROOT, "static", "js", "app.js")
START = "function ocUniformValue("
END = "let _ocAllBaseline"


def _helpers_source():
    src = open(APP_JS, encoding="utf-8").read()
    i, j = src.find(START), src.find(END)
    assert i != -1 and j != -1 and i < j, "OC form helpers not found in app.js"
    return src[i:j]


def _run(cases):
    """cases: [{values, baseline}] -> the payload each case would POST.
    values: explicit input strings, or "fromBaseline" to use the prefilled
    inputs (what the user sees when they open the modal and press Apply)."""
    script = _helpers_source() + """
const cases = JSON.parse(process.argv[2]);
const CLEARABLE = ['pl', 'lcore', 'lmem', 'delay'];
const out = cases.map(c => {
    // The real form always has a delay input (blank when RUNNING_DELAY is empty)
    const values = c.fromBaseline
        ? Object.assign(Object.fromEntries(Object.keys(c.baseline).map(k => [k, ocUniformValue(c.baseline[k])])), { delay: '' })
        : c.values;
    return buildAllOcPayload(values, c.baseline, CLEARABLE);
});
process.stdout.write(JSON.stringify(out));
"""
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(script)
        path = f.name
    try:
        proc = subprocess.run(["node", path, json.dumps(cases)],
                              capture_output=True, text=True, timeout=60)
    finally:
        os.unlink(path)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


RIG6_BASE = {"core": ["240"] * 8, "lcore": ["1650"] * 7 + ["1485"], "mem": ["0"] * 8,
             "lmem": ["1000"] * 8, "pl": ["140"] * 8, "fan": ["0"] * 8}
RIG1_BASE = {"core": ["255"] * 8, "lcore": ["1650"] * 8, "mem": ["0"] * 8,
             "lmem": ["810"] * 8, "pl": ["130"] * 6 + ["90"] * 2, "fan": ["40", "0", "0", "0", "0", "0", "0", "0"]}


def test_open_modal_apply_keeps_varied_values():
    """RIG6 (LCLOCK 1650x7 + 1485, PL 140x8): opening the modal and pressing
    Apply must leave every GPU's own core lock intact."""
    out = _run([{"fromBaseline": True, "baseline": RIG6_BASE}])[0]
    assert out["lcore"] == "1650 1650 1650 1650 1650 1650 1650 1485", out
    assert out["lmem"] == "1000", out          # uniform -> prefilled as a scalar
    assert out["pl"] == "140", out             # uniform -> prefilled as a scalar
    assert out["core"] == "240", out
    for k in ("mem", "fan",):
        assert k not in out, out               # blank offsets = leave as is
    assert out["delay"] == "", out             # blank delay = saved as empty (clears)


def test_varied_power_limit_list_is_preserved():
    """RIG1 (PLIMIT 130x6 + 90x2 on 280 W desktop cards): a no-edit Apply must
    not drop the per-card limits - the field is blank only because it varies."""
    out = _run([{"fromBaseline": True, "baseline": RIG1_BASE}])[0]
    assert out["pl"] == "130 130 130 130 130 130 90 90", out
    assert out["lcore"] == "1650" and out["lmem"] == "810" and out["core"] == "255", out
    assert "fan" not in out, out


def test_blank_clearable_field_on_uniform_rig_still_clears():
    """A rig where every card shares one value keeps the documented semantics:
    blank power limit / blank lock on Apply = reset (no limit, no lock)."""
    uniform = {"pl": ["130"] * 8, "lcore": ["0"] * 8}
    out = _run([{"values": {"pl": "", "lcore": ""}, "baseline": uniform}])[0]
    assert out["pl"] == "" and out["lcore"] == "", out


def test_typed_value_overrides_every_gpu():
    values = {"pl": "120", "lcore": "1650", "lmem": "1000"}
    out = _run([{"values": values, "baseline": RIG6_BASE}])[0]
    assert out["pl"] == "120" and out["lcore"] == "1650" and out["lmem"] == "1000", out


def test_uniform_and_varies_detection():
    script_src = _helpers_source() + """
const u = ocUniformValue, v = ocFieldVaries;
const r = {
  uniformMixed: u(["1650","1650","1485"]),
  uniformSame: u(["1650","1650","1650"]),
  zerosAreBlank: u(["0","0","0"]),
  zeroMixedWithValues: u(["1650","0"]),
  variesMixed: v(["1650","1650","1485"]),
  variesSame: v(["1650","1650","1650"]),
  variesAllZero: v(["0","0","0"]),
  variesSingle: v(["1650"]),
};
process.stdout.write(JSON.stringify(r));
"""
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(script_src)
        path = f.name
    try:
        proc = subprocess.run(["node", path], capture_output=True, text=True, timeout=60)
    finally:
        os.unlink(path)
    assert proc.returncode == 0, proc.stderr
    r = json.loads(proc.stdout)
    assert r == {"uniformMixed": "", "uniformSame": "1650", "zerosAreBlank": "",
                 "zeroMixedWithValues": "", "variesMixed": True, "variesSame": False,
                 "variesAllZero": False, "variesSingle": False}, r


def _extract_submit_overclock():
    src = open(APP_JS, encoding="utf-8").read()
    i = src.find("async function submitOverclock")
    j = src.find("function ocUniformValue(")
    assert i != -1 and j != -1 and i < j, "submitOverclock not found in app.js"
    return src[i:j]


def _submit(payload_form):
    """Drive the real submitOverclock payload builder in node.
    payload_form: list of [key, value] FormData entries."""
    script = _extract_submit_overclock() + """
const form = {
  _entries: JSON.parse(process.argv[2]),
  forEach(fn) { for (const [k, v] of this._entries) fn(v, k); },
  querySelectorAll() { return []; },
  querySelector(sel) {
    return { disabled: false, innerHTML: '', set innerHTML(v) {}, };
  },
};
globalThis.FormData = class { constructor(f) { this._f = f; } forEach(fn) { this._f.forEach(fn); } };
let captured = null;
globalThis.apiFetch = async (url, opts) => {
  captured = JSON.parse(opts.body);
  return { ok: true, json: async () => ({ success: true, message: 'ok' }) };
};
globalThis.csrfToken = 'test';
globalThis.bootstrap = { Modal: { getInstance: () => ({ hide() {} }) } };
globalThis.showToast = () => {};
globalThis.fetchStats = () => {};
submitOverclock(form, 'ocModal').then(() => process.stdout.write(JSON.stringify(captured)));
"""
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(script)
        path = f.name
    try:
        proc = subprocess.run(["node", path, json.dumps(payload_form)],
                              capture_output=True, text=True, timeout=60)
    finally:
        os.unlink(path)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def test_per_gpu_modal_blank_delay_clears():
    """A blank delay field in the per-GPU modal is sent as '0' and clears the
    rig-wide RUNNING_DELAY (the documented "empty = saved as empty" semantics)."""
    payload = _submit([["index", "2"], ["brand", "NVIDIA"], ["core", "100"],
                       ["delay", ""]])
    assert payload["delay"] == "0", payload
    assert payload["core"] == "100" and payload["index"] == 2, payload


def test_per_gpu_modal_typed_delay_is_sent():
    payload = _submit([["index", "0"], ["brand", "NVIDIA"], ["core", "280"],
                       ["delay", "30"]])
    assert payload["delay"] == "30", payload
    payload = _submit([["index", "0"], ["brand", "NVIDIA"], ["core", "280"],
                       ["delay", "0"]])
    assert payload["delay"] == "0", payload   # explicit clear


if __name__ == '__main__':
    if not shutil.which("node"):
        print("node not installed - OC form payload tests skipped")
        raise SystemExit(0)
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
            print("PASS", name)
    print("all OC form tests passed")
