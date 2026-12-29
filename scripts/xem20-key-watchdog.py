#!/usr/bin/env python3
"""
Xem20 signing-key watchdog.

The xem20 app API (/api/app/v1/*) rejects unsigned requests with 403
`app_update_required`. Access works only with a valid X-Xem14-Sig HMAC
signature, keyed by a constant baked into the Android APK (v2.2.27 ->
key f482...e4ec5). The gate is SIGNATURE-based, not version-based, so the
integration keeps working across app "version updates" — UNLESS xem20 ever
rotates the signing key in a future APK.

This watchdog is the insurance against that rare event:
  1. read config.app_info (version + apk_sha256)  [signed, no login needed]
  2. if unchanged vs last-seen state -> exit 0 silently (the normal case)
  3. if changed -> download the new APK, extract the signing key from it
     (jadx decompile -> locate the four int[16] key arrays -> re-derive),
     compare with the current key, and ALERT (exit 2) if it differs.

Extraction is validated against the known-good 2.2.27 APK: running
`--apk <path>` on it must reproduce the current key.

Exit codes: 0 = ok/unchanged, 2 = key rotated or attention needed,
            1 = error (network, extraction failure, ...).
"""
import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = "https://xem20.net"
UA = "Xem14AndroidTV/2.2.27"
API = BASE + "/api/app/v1"

# --- signing key derivation (mirrors src/providers/xem20.js deriveSignKey) ---
# For 2.2.27 these four arrays produce the hex key below. A future APK may
# carry different arrays -> different key. We never hardcode the arrays; we
# re-derive from whatever the APK contains.
CURRENT_KEY = "f482fdc98b7381f324804a455b2cfd811d66da7a442f8ce15ba541b5c40e4ec5"
CURRENT_VERSION = "2.2.27"
# NOTE: apk_sha256 is NOT hardcoded — it is read live from config (and the
# downloaded APK is verified against it). The only trusted baseline is the
# version + signing key we extracted from the 2.2.27 APK.

# jadx / JRE locations (override via env if you move them)
JADX_HOME = os.environ.get("XEM20_JADX_HOME", "").strip()
JAVA_BIN = os.environ.get("XEM20_JAVA_BIN", "").strip()


def log(*a):
    print(*a, file=sys.stderr)


# --------------------------------------------------------------------------- #
# signed HTTP (same scheme as the provider)
# --------------------------------------------------------------------------- #
def sign_headers(path, method="GET"):
    sp = "/" + path.split("?")[0].lstrip("/")
    ts = int(time.time())
    nonce = secrets.token_hex(8)
    msg = f"v1\n{method.upper()}\n{sp}\n{ts}\n{nonce}\n{UA}"
    # HMAC key = the 64-char hex string used as UTF-8 bytes (matches the app)
    sig = hmac.new(CURRENT_KEY.encode(), msg.encode(), hashlib.sha256).hexdigest()
    return {
        "User-Agent": UA,
        "Accept": "application/json",
        "Referer": BASE + "/",
        "X-Xem14-V": "1",
        "X-Xem14-Ts": str(ts),
        "X-Xem14-Nonce": nonce,
        "X-Xem14-Sig": sig,
    }


def http_get(url, headers=None, timeout=30):
    h = {"User-Agent": UA, "Accept": "application/json"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read() if hasattr(e, "read") else b""
    except Exception as e:  # noqa: BLE001
        return -1, str(e).encode()


def fetch_app_info():
    st, body = http_get(API + "/config", sign_headers("/api/app/v1/config"))
    if st != 200:
        raise RuntimeError(f"config HTTP {st}: {body[:120]!r}")
    data = json.loads(body.decode()).get("data", {})
    info = data.get("app_info") or {}
    return {
        "version": info.get("version"),
        "update_url": info.get("update_url"),
        "apk_sha256": info.get("apk_sha256"),
        "must_update": info.get("must_update"),
    }


# --------------------------------------------------------------------------- #
# key extraction from an APK (jadx decompile -> find four int[16] arrays)
# --------------------------------------------------------------------------- #
# jadx renders the static initializer as e.g.:
#   f17233f = new int[]{243, 163, 63, ... 55};
# We look for a file containing FOUR `new int[]{ ... }` literals of exactly 16
# elements each — a very specific fingerprint (the XOR key arrays). Order in
# the file == A,B,C,D as used by deriveSignKey.
ARRAY_RE = re.compile(r"new\s+int\s*\[\s*\]\s*\{([^{}]*)\}", re.S)


def _parse_int_array(inner):
    vals = [int(x) for x in re.findall(r"-?\d+", inner)]
    return vals if len(vals) == 16 else None


def find_jadx():
    """Return (java_bin, jadx_classpath_jar) or (None, None)."""
    candidates_java = []
    candidates_jadx = []
    if JAVA_BIN:
        candidates_java.append(JAVA_BIN)
    if JADX_HOME:
        candidates_jadx.append(JADX_HOME)
    # stable location first (survives scratch pruning), then ephemeral fallbacks
    home = os.path.expanduser("~")
    for base in (
        os.path.join(home, ".local/share/xem20-tools"),
        "/tmp/xem20-tools",
        os.path.join(home, ".hermes/profiles/qwen-nghiep/cache/scratch/apkwork"),
    ):
        candidates_java.append(os.path.join(base, "jdk-17.0.21.1+2-jre/bin/java"))
        candidates_jadx.append(base)
    # PATH java
    which = subprocess.run(["which", "java"], capture_output=True, text=True)
    if which.returncode == 0:
        candidates_java.append(which.stdout.strip())
    java = next((p for p in candidates_java if p and os.path.exists(p)), None)
    jadx_base = None
    for c in candidates_jadx:
        if c and os.path.isdir(c):
            # a jadx home has bin/jadx or lib/jadx-*.jar
            if os.path.exists(os.path.join(c, "bin/jadx")) or _glob_jar(c):
                jadx_base = c
                break
    jar = _glob_jar(jadx_base) if jadx_base else None
    if java and jar:
        return java, jar
    return None, None


def _glob_jar(base):
    import glob
    if not base:
        return None
    for pat in (os.path.join(base, "lib/jadx-*.jar"), os.path.join(base, "jadx/lib/jadx-*.jar")):
        g = glob.glob(pat)
        if g:
            return g[0]
    return None


def derive_key(arrays):
    A, B, C, D = arrays
    raw = bytearray(32)
    for i in range(16):
        raw[i] = (A[i] ^ B[i]) ^ ((i * 37 + 19) & 255)
    for i in range(16):
        j = i + 16
        raw[j] = (C[i] ^ D[i]) ^ ((j * 53 + 7) & 255)
    return bytes(raw).hex()


def extract_key_from_apk(apk_path, workdir=None):
    """Decompile with jadx and re-derive the signing key. Returns hex key or None."""
    java, jar = find_jadx()
    if not java or not jar:
        log("  [extract] jadx/JRE not found — set XEM20_JADX_HOME / XEM20_JAVA_BIN")
        return None
    workdir = workdir or subprocess.run(["mktemp", "-d"], capture_output=True, text=True).stdout.strip()
    out = os.path.join(workdir, "sources")
    # NOTE: the -all jar's Main-Class is the GUI (jadx.gui.JadxGUI), which
    # crashes headless. The CLI entry point is jadx.cli.JadxCLI via -cp.
    cmd = [java, "-cp", jar, "jadx.cli.JadxCLI", "-d", out, "--no-res", "-q", apk_path]
    log("  [extract] running jadx ...")
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        log("  [extract] jadx exit", r.returncode, r.stderr[-300:])
    # search decompiled sources for four int[16] arrays in one file
    best = None
    for root, _dirs, files in os.walk(out):
        for fn in files:
            if not fn.endswith(".java"):
                continue
            p = os.path.join(root, fn)
            try:
                txt = open(p, encoding="utf-8", errors="replace").read()
            except Exception:
                continue
            if "new int[]" not in txt and "new int []" not in txt:
                continue
            arrays = []
            for m in ARRAY_RE.finditer(txt):
                vals = _parse_int_array(m.group(1))
                if vals:
                    arrays.append(vals)
                if len(arrays) == 4:
                    break
            if len(arrays) == 4:
                key = derive_key(arrays)
                log(f"  [extract] candidate in {os.path.relpath(p, out)} -> key {key[:12]}...")
                # prefer the one matching current key; else first found
                if key == CURRENT_KEY:
                    return key
                best = best or key
    return best


# --------------------------------------------------------------------------- #
# state
# --------------------------------------------------------------------------- #
def data_dir():
    # Runtime state + downloaded APKs live in a stable data dir, NOT the repo.
    d = os.path.join(os.path.expanduser("~"), ".local/share/xem20-tools")
    os.makedirs(d, exist_ok=True)
    return d


def state_path():
    return os.path.join(data_dir(), "key-state.json")


def load_state():
    try:
        return json.load(open(state_path(), encoding="utf-8"))
    except Exception:
        # baseline = the known-good 2.2.27 version + signing key. sha256 is
        # filled in from config on first run / after any download.
        return {"version": CURRENT_VERSION, "sha256": None, "key": CURRENT_KEY}


def save_state(s):
    json.dump(s, open(state_path(), "w", encoding="utf-8"), indent=2)


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def download(url, dest):
    log("  downloading", url)
    st, body = http_get(url, timeout=120)
    if st != 200:
        raise RuntimeError(f"download HTTP {st}")
    open(dest, "wb").write(body)
    return hashlib.sha256(body).hexdigest()


def main():
    ap = argparse.ArgumentParser(description="Xem20 signing-key rotation watchdog")
    ap.add_argument("--apk", help="extract key from this APK and exit (validation mode)")
    ap.add_argument("--check-only", action="store_true", help="only check version, never download")
    ap.add_argument("--force", action="store_true", help="re-extract even if version unchanged")
    args = ap.parse_args()

    # validation mode: extract from a given APK, compare to current key
    if args.apk:
        sha = hashlib.sha256(open(args.apk, "rb").read()).hexdigest()
        log(f"APK sha256: {sha}")
        key = extract_key_from_apk(args.apk)
        if not key:
            log("EXTRACT FAILED (jadx unavailable or arrays not found)")
            return 1
        ok = key == CURRENT_KEY
        print(("KEY MATCHES current" if ok else "KEY DIFFERS") + f": {key}")
        return 0 if ok else 2

    state = load_state()
    try:
        info = fetch_app_info()
    except Exception as e:  # noqa: BLE001
        log("ERROR fetching config:", e)
        return 1

    ver, sha = info.get("version"), info.get("apk_sha256")
    log(f"server app version={ver} must_update={info.get('must_update')} sha256={sha}")
    if not ver:
        log("ERROR: no app_info.version in config")
        return 1

    unchanged = (ver == state.get("version")) and (not args.force)
    if unchanged:
        log(f"OK: version unchanged ({ver}) — signing key still valid")
        return 0

    log(f"VERSION CHANGE detected: {state.get('version')} -> {ver}")
    if args.check_only:
        log("check-only: would download+extract now. Alerting.")
        return 2

    # download new APK
    cache = os.path.join(data_dir(), "apk-cache")
    os.makedirs(cache, exist_ok=True)
    apk = os.path.join(cache, f"XEM14-TV-v{ver}.apk")
    try:
        got_sha = download(info["update_url"], apk)
    except Exception as e:  # noqa: BLE001
        log("ERROR download:", e)
        return 1
    if sha and got_sha != sha:
        log(f"WARN sha256 mismatch: expected {sha} got {got_sha}")
    log("APK saved:", apk)

    key = extract_key_from_apk(apk)
    if not key:
        # ACTIONABLE -> stdout (cron watchdog delivers stdout; empty = silent)
        print("=" * 60)
        print("XEM20 WATCHDOG: version changed but key extraction FAILED")
        print(f"  app version : {state.get('version')} -> {ver}")
        print(f"  APK saved at: {apk}")
        print("  cause       : jadx/JRE not found, or key arrays not located")
        print("  action      : install jadx+JRE (set XEM20_JADX_HOME / XEM20_JAVA_BIN)")
        print("                or extract the four int[16] arrays manually, then")
        print("                re-derive the key and update the provider.")
        print("=" * 60)
        return 2

    if key == state.get("key"):
        log(f"Key UNCHANGED despite version bump ({key[:12]}...) — no action needed.")
        save_state({**state, "version": ver, "sha256": got_sha})
        return 0

    # KEY ROTATED
    print("=" * 60)
    print("XEM20 SIGNING KEY ROTATED")
    print(f"  app version : {state.get('version')} -> {ver}")
    print(f"  old key     : {state.get('key')}")
    print(f"  NEW key     : {key}")
    print(f"  APK         : {apk}")
    print("  action      : update CURRENT_KEY in src/providers/xem20.js and")
    print("                nuvio-plugin/providers/vietstream.js (deriveSignKey),")
    print("                then re-run tests. Update state after patching.")
    print("=" * 60)
    save_state({**state, "version": ver, "sha256": got_sha, "key": key, "rotated": True})
    return 2


if __name__ == "__main__":
    sys.exit(main())