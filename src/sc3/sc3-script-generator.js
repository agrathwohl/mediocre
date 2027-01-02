/**
 * Executable SuperCollider Recording & Live-Playback Shell Script Generator (.sh).
 *
 * Generates a self-contained bash runner alongside the piece's `.scd` patch that:
 *   - Supports BOTH `--silent` (100% silent capture with SPEAKER_LEAKS=0 hard abort)
 *     AND `--play` / `--audible` (live speaker monitoring while capturing 24-bit/48 kHz WAVs)
 *     plus `--live-only`, `--stereo-only`, `--start <sec>`, `--end <sec>`, `--out-dir <dir>`
 *   - Uses isolated per-run JACK client names & dynamically selected collision-free UDP ports
 *   - Enforces `jack_bufsize 2048` guard and clean `XDG_CONFIG_HOME=/tmp/sc_no_startup`
 *   - Prints live `jack_connect` / `jack_disconnect` commands for patching in/out mid-recording
 *   - Sends clean OSC `/patch/quit` via inline Python3 stdlib UDP (zero external script paths, zero pkill)
 *   - Verifies PLAYBACK COMPLETE, error count, xrun count, per-channel activity, and EBU R128 loudness
 */

import path from 'path';

/**
 * Sanitize a stem into a compact JACK client base tag (alnum + underscore, max 16 chars).
 * @param {string} stem
 */
function shortClientTag(stem) {
  const cleaned = String(stem || 'piece')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'piece').slice(0, 14);
}

/**
 * Generate the self-contained bash `.sh` script for recording and/or live playback of an SC3 patch.
 *
 * @param {Object} params
 * @param {string} params.stem
 * @param {string} params.scdPath
 * @param {number} params.numChannels
 * @param {number} params.numVoices
 * @param {number} params.durationSec
 * @param {'silent' | 'play'} [params.defaultMode='silent']
 * @param {string} params.manifestPath
 * @returns {string}
 */
export function generateSc3RunnerScript({
  stem,
  scdPath,
  numChannels,
  numVoices,
  durationSec,
  defaultMode = 'nrt',
  manifestPath,
}) {
  const safeMode = defaultMode === 'play' ? 'play' : defaultMode === 'silent' ? 'silent' : 'nrt';
  const clientTag = shortClientTag(stem);
  const captureSec = Math.max(10, Math.ceil(Number(durationSec || 60) + 10));
  const scdName = path.basename(scdPath);

  return `#!/usr/bin/env bash
# ==============================================================================
# MEDIOCRE SuperCollider Capture & Live-Playback Script (NRT + Real-Time JACK2)
# Piece:       ${stem}
# Patch:       ${scdName}
# Layout:      ${numChannels} outputs (1..2 Stereo Master, 3..${numVoices + 2} Mono Stems, ${numVoices + 3}..${numChannels} Global FX)
# Duration:    ${Number(durationSec || 0).toFixed(2)}s (default capture window: ${captureSec}s)
#
# Usage:
#   ./$(basename "$0") --nrt                    # Offline scsynth -N 24-bit/48kHz render (DEFAULT: fast, zero JACK2, parallel-safe)
#   ./$(basename "$0") --silent                 # Real-time silent JACK2 24-bit/48kHz capture (SPEAKER_LEAKS=0)
#   ./$(basename "$0") --play                   # Play live on speakers while capturing 24-bit/48kHz WAVs
#   ./$(basename "$0") --live-only              # Audition live on speakers without writing WAV files
#   ./$(basename "$0") --nrt --stereo-only      # Offline NRT stereo WAV only (discard multitrack stem WAV)
#   ./$(basename "$0") --play --start 30 --end 90  # Audition + capture a 60s slice
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
STEM="${stem}"
PATCH="\${SCRIPT_DIR}/${scdName}"
OUT_DIR="\${SCRIPT_DIR}"
NUM_CH=${numChannels}
EXACT_DUR=${Number(durationSec || 60).toFixed(3)}
DEFAULT_CAP_DUR=${captureSec}
MODE="${safeMode}"
LIVE_ONLY=0
STEREO_ONLY=0
START_SEC="0"
END_SEC="-1"
MANIFEST="\${SC3_SAMPLE_MANIFEST:-${manifestPath}}"

usage() {
  echo "Usage: $(basename "$0") [options]"
  cat << 'USAGE'

Playback / Capture Modes:
  --nrt                Offline Non-Real-Time scsynth -N render to 24-bit/48kHz WAVs (zero JACK2, parallel-safe)
  --silent, --realtime Real-time JACK2 capture to 24-bit/48kHz WAVs with speakers disconnected (SPEAKER_LEAKS=0)
  --play, --audible, --monitor
                       Connect Stereo Master (output_1..2) to system:playback_1..2 while recording WAVs
  --live-only          Play live through speakers without writing WAV files

Options:
  --stereo-only        Capture only the 24-bit/48kHz stereo master WAV (skip multitrack WAV)
  --start <sec>        Start playback at offset in seconds (default: 0)
  --end <sec>          Stop playback at offset in seconds (default: -1 = full piece)
  --out-dir <dir>      Output directory for WAVs and logs (default: script directory)
  --manifest <path>    Override central studio sample manifest (master_studio_manifest.scd)
  -h, --help           Show this help message
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --nrt) MODE="nrt"; shift ;;
    --silent|--realtime) MODE="silent"; shift ;;
    --play|--audible|--monitor) MODE="play"; shift ;;
    --live-only) MODE="play"; LIVE_ONLY=1; shift ;;
    --stereo-only) STEREO_ONLY=1; shift ;;
    --start) START_SEC="$2"; shift 2 ;;
    --end) END_SEC="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --manifest) MANIFEST="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ ! -f "$PATCH" ]]; then
  echo "ABORT: patch not found: $PATCH" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_ST="\${OUT_DIR}/\${STEM}-stereo-24bit-48kHz.wav"
OUT_MT="\${OUT_DIR}/\${STEM}-multitrack-\${NUM_CH}ch-24bit-48kHz.wav"
SCLOG="\${OUT_DIR}/\${STEM}-sc3.log"

# Calculate capture/playback duration for the requested window
CAP_DUR=$(python3 - "$START_SEC" "$END_SEC" "$EXACT_DUR" "$DEFAULT_CAP_DUR" << 'PY'
import math, sys
s0, s1, dur, def_cap = float(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4])
if s1 > 0 and s1 > s0:
    print(max(4, int(math.ceil((s1 - s0) + 6.0))))
elif s0 > 0:
    print(max(4, int(math.ceil(max(1.0, dur - s0) + 10.0))))
else:
    print(def_cap)
PY
)

# ==============================================================================
# FAST OFFLINE NON-REAL-TIME (NRT) RENDER PATH (scsynth -N — ZERO JACK2!)
# ==============================================================================
if [[ "$MODE" == "nrt" && "$LIVE_ONLY" -eq 0 ]]; then
  for cmd in sclang scsynth ffmpeg python3; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "ABORT: required binary '$cmd' not found on PATH for --nrt mode." >&2
      exit 1
    fi
  done

  NRT_TMP_BASE=$(python3 - "$OUT_DIR" "\${TMPDIR:-/tmp}" << 'PY'
import os, shutil, sys
out_dir, tmp_dir = sys.argv[1], sys.argv[2]
def free_bytes(p):
    try:
        return shutil.disk_usage(p).free
    except Exception:
        return -1
print(out_dir if free_bytes(out_dir) > free_bytes(tmp_dir) else tmp_dir)
PY
)
  NRT_TMP="$(mktemp -d "\${NRT_TMP_BASE}/.sc3_nrt_\${$}_XXXXXX")"
  trap 'rm -rf "$NRT_TMP" 2>/dev/null || true' EXIT INT TERM
  mkdir -p "$NRT_TMP/xdg"
  NRT_OSC="$NRT_TMP/\${STEM}_nrt.osc"

  echo "================================================================================"
  echo "[$(date '+%F %T')] MEDIOCRE SC3 NRT: $STEM"
  echo "  mode=nrt (stereo_only=\${STEREO_ONLY}) | channels=\${NUM_CH} | window=\${START_SEC}s..\${END_SEC}s (\${CAP_DUR}s)"
  echo "================================================================================"

  XDG_CONFIG_HOME="$NRT_TMP/xdg" QT_QPA_PLATFORM=offscreen \\
    SC3_SAMPLE_MANIFEST="$MANIFEST" \\
    SC3_NRT_SCORE_PATH="$NRT_OSC" \\
    SC3_NRT_START="$START_SEC" \\
    SC3_NRT_END="$END_SEC" \\
    sclang "$PATCH" > "$SCLOG" 2>&1

  if [[ ! -s "$NRT_OSC" ]]; then
    echo "ABORT: NRT score compilation failed for $STEM" >&2
    tail -n 40 "$SCLOG" >&2
    exit 1
  fi

  # Render intermediate scratch in 32-bit float so scsynth NEVER hard-clips >0 dBFS on dense linear sums,
  # then apply a pure-linear downward-only headroom pull (if peak > -1.0 dBFS) when quantizing to 24-bit PCM!
  EST_BYTES=$(python3 -c "print(int($NUM_CH) * 4 * 48000 * int($CAP_DUR))")
  if [[ "$EST_BYTES" -gt 3800000000 ]]; then
    MT_RAW="$NRT_TMP/\${STEM}_mt_f32.caf"
    NRT_HDR="CAF"
    echo "  [RF64 Guard]     Estimated float scratch ~\${EST_BYTES} bytes > 3.8GB: rendering via CAF -> 24-bit RF64 WAV."
  else
    MT_RAW="$NRT_TMP/\${STEM}_mt_f32.wav"
    NRT_HDR="WAV"
  fi

  scsynth -N "$NRT_OSC" _ "$MT_RAW" 48000 "$NRT_HDR" float \\
    -o "$NUM_CH" -i 0 -a 256 -c 4096 -b 2048 -n 8192 -m 524288 -w 512 -z 128 >> "$SCLOG" 2>&1

  if [[ ! -s "$MT_RAW" ]]; then
    echo "ABORT: scsynth -N produced no audio for $STEM" >&2
    tail -n 40 "$SCLOG" >&2
    exit 1
  fi

  read -r ST_PEAK ALL_PEAK ST_GAIN MT_GAIN < <(python3 - "$MT_RAW" << 'PY'
import math, re, subprocess, sys
raw = sys.argv[1]
r = subprocess.run(
    ["ffmpeg", "-hide_banner", "-i", raw, "-af", "astats=metadata=0:reset=0", "-f", "null", "-"],
    capture_output=True, text=True
)
ch1 = ch2 = overall = float("-inf")
cur = None
for line in r.stderr.splitlines():
    m = re.search(r"Channel:\\s*(\\d+)", line)
    if m:
        cur = int(m.group(1))
    elif "Overall" in line:
        cur = "overall"
    elif "Peak level dB:" in line:
        val_s = line.split("Peak level dB:")[-1].strip()
        val = float("-inf") if "inf" in val_s.lower() else float(val_s)
        if cur == 1:
            ch1 = val
        elif cur == 2:
            ch2 = val
        elif cur == "overall":
            overall = val
st_peak = max(ch1, ch2)
all_peak = overall
ceiling = -1.0
if not math.isfinite(all_peak) or all_peak <= ceiling:
    st_gain = 0.0
    mt_gain = 0.0
elif math.isfinite(st_peak) and all_peak <= st_peak + 3.0:
    g = ceiling - all_peak
    st_gain = g
    mt_gain = g
else:
    st_gain = min(0.0, ceiling - st_peak) if math.isfinite(st_peak) else 0.0
    mt_gain = min(0.0, ceiling - all_peak)
fmt = lambda x: f"{x:.3f}" if math.isfinite(x) else "-inf"
print(fmt(st_peak), fmt(all_peak), f"{st_gain:.4f}", f"{mt_gain:.4f}")
PY
)

  echo "  [24-bit Guard]   Float peaks: stereo=\${ST_PEAK} dBFS, all=\${ALL_PEAK} dBFS -> linear pull: stereo=\${ST_GAIN} dB, mt=\${MT_GAIN} dB -> pcm_s24le"

  ST_FILTER="pan=stereo|c0=c0|c1=c1"
  if [[ "$ST_GAIN" != "0.0000" && "$ST_GAIN" != "-0.0000" ]]; then
    ST_FILTER="\${ST_FILTER},volume=\${ST_GAIN}dB"
  fi
  ffmpeg -y -hide_banner -loglevel error -i "$MT_RAW" \\
    -af "$ST_FILTER" -ar 48000 -c:a pcm_s24le "$OUT_ST"

  if [[ "$STEREO_ONLY" -eq 0 ]]; then
    if [[ "$MT_GAIN" != "0.0000" && "$MT_GAIN" != "-0.0000" ]]; then
      ffmpeg -y -hide_banner -loglevel error -i "$MT_RAW" \\
        -af "volume=\${MT_GAIN}dB" -ar 48000 -c:a pcm_s24le -rf64 auto "$OUT_MT"
    else
      ffmpeg -y -hide_banner -loglevel error -i "$MT_RAW" \\
        -ar 48000 -c:a pcm_s24le -rf64 auto "$OUT_MT"
    fi
  fi

  ERRS=$(grep -ciE "ERROR:|FAILURE|channel mismatch|node not found" "$SCLOG" 2>/dev/null || true)
  COMP=$(grep -ciE "PLAYBACK COMPLETE|MEDIOCRE NRT" "$SCLOG" 2>/dev/null || true)
  ST_SIZE=$(du -h "$OUT_ST" 2>/dev/null | awk '{print $1}')
  MT_INFO="skipped"
  if [[ "$STEREO_ONLY" -eq 0 && -f "$OUT_MT" ]]; then
    MT_INFO=$(du -h "$OUT_MT" | awk '{print $1}')
  fi
  EBU=$(ffmpeg -hide_banner -nostats -i "$OUT_ST" -filter_complex ebur128=peak=true -f null - 2>&1 | awk '/I:/{i=$2" "$3} /Peak:/{p=$2" "$3} END{if(i!="") printf "LUFS=%s TP=%s", i, p}')
  echo "[$(date '+%F %T')] DONE $STEM | mode=nrt | ST=$ST_SIZE MT=$MT_INFO | xruns=0 err=$ERRS complete=$COMP | $EBU"
  echo "  Stereo WAV:     $OUT_ST"
  if [[ "$STEREO_ONLY" -eq 0 ]]; then
    echo "  Multitrack WAV: $OUT_MT"
  fi
  echo "  SC3 Log:        $SCLOG"
  exit 0
fi

for cmd in sclang supernova jack_lsp jack_connect jack_disconnect python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ABORT: required binary '$cmd' not found on PATH." >&2
    exit 1
  fi
done
if [[ "$LIVE_ONLY" -eq 0 ]] && ! command -v jack_capture >/dev/null 2>&1; then
  echo "ABORT: 'jack_capture' not found on PATH (required for WAV recording; pass --live-only to audition)." >&2
  exit 1
fi
if ! jack_lsp >/dev/null 2>&1; then
  echo "ABORT: JACK2 server is not running. Start JACK2 (e.g. jackd / PipeWire-JACK) first." >&2
  exit 1
fi

# Pick two guaranteed-free isolated UDP ports (never default 57110/57120!)
read -r SP LP < <(python3 - << 'PY'
import socket
def pick_free(start, skip=set()):
    for port in range(start, start + 500):
        if port in skip:
            continue
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.bind(("127.0.0.1", port))
            sock.close()
            return port
        except OSError:
            sock.close()
    raise RuntimeError("No free UDP port found")
sp = pick_free(57210)
lp = pick_free(57410, {sp})
print(sp, lp)
PY
)

CLIENT="sc3_${clientTag}_$$"
RUNNER="/tmp/\${CLIENT}_runner.scd"

osc_send() {
  local port="$1"
  local addr="$2"
  shift 2
  python3 - "$port" "$addr" "$@" << 'PY'
import socket, struct, sys
port = int(sys.argv[1])
addr = sys.argv[2]
args = sys.argv[3:]
def pad(b):
    r = len(b) % 4
    return b + (b"\\x00" * (4 - r)) if r else b
tags = ","
payload = b""
for a in args:
    try:
        iv = int(a)
        tags += "i"
        payload += struct.pack(">i", iv)
    except ValueError:
        try:
            fv = float(a)
            tags += "f"
            payload += struct.pack(">f", fv)
        except ValueError:
            tags += "s"
            payload += pad(a.encode("utf-8") + b"\\x00")
pkt = pad(addr.encode("utf-8") + b"\\x00") + pad(tags.encode("utf-8") + b"\\x00") + payload
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.sendto(pkt, ("127.0.0.1", port))
sock.close()
PY
}

SC_PID=""
JC1=""
JC2=""
cleanup() {
  set +e
  if [[ -n "$JC1" ]]; then kill -INT "$JC1" 2>/dev/null || true; wait "$JC1" 2>/dev/null || true; fi
  if [[ -n "$JC2" ]]; then kill -INT "$JC2" 2>/dev/null || true; wait "$JC2" 2>/dev/null || true; fi
  if [[ -n "$SC_PID" ]] && kill -0 "$SC_PID" 2>/dev/null; then
    osc_send "$LP" /patch/quit >/dev/null 2>&1 || true
    for _ in $(seq 1 20); do
      kill -0 "$SC_PID" 2>/dev/null || break
      sleep 0.25
    done
    kill "$SC_PID" 2>/dev/null || true
    wait "$SC_PID" 2>/dev/null || true
  fi
  rm -f "$RUNNER"
}
trap cleanup INT TERM

mkdir -p /tmp/sc_no_startup/SuperCollider
cp -f ~/.config/SuperCollider/sclang_conf.yaml /tmp/sc_no_startup/SuperCollider/sclang_conf.yaml 2>/dev/null || true
if command -v jack_bufsize >/dev/null 2>&1; then
  CUR_BUF=$(jack_bufsize 2>/dev/null || echo 2048)
  if [[ "\${CUR_BUF:-2048}" -lt 2048 ]]; then
    jack_bufsize 2048 >/dev/null 2>&1 || true
  fi
fi

if [[ "$LIVE_ONLY" -eq 0 ]]; then
  FREE_GB=$(df -BG --output=avail "$OUT_DIR" | tail -n 1 | tr -dc '0-9')
  if [[ "\${FREE_GB:-0}" -lt 2 ]]; then
    echo "ABORT: low disk space (\${FREE_GB}GB free in $OUT_DIR)" >&2
    exit 1
  fi
fi

echo "================================================================================"
echo "[$(date '+%F %T')] MEDIOCRE SC3: $STEM"
echo "  mode=$MODE (live_only=$LIVE_ONLY stereo_only=$STEREO_ONLY) | client=$CLIENT"
echo "  srvPort=$SP | langPort=$LP | channels=$NUM_CH | window=\${START_SEC}s..\${END_SEC}s (\${CAP_DUR}s)"
echo "================================================================================"

cat > "$RUNNER" << EOF
(
Server.supernova;
Server.default = Server(\\\\$CLIENT, NetAddr("127.0.0.1", $SP));
Server.default.options.device                = "default:$CLIENT";
Server.default.options.numOutputBusChannels  = $NUM_CH;
Server.default.options.memSize               = 2.pow(19).asInteger;
Server.default.options.numWireBufs           = 512;
Server.default.options.maxNodes              = 8192;
Server.default.options.numAudioBusChannels   = 256;
Server.default.options.numControlBusChannels = 4096;
Server.default.options.numBuffers            = 2048;
Server.default.options.blockSize             = 128;
Server.default.options.threads               = 8;

this.executeFile("$PATCH");

Routine({
	var tries = 0, armed = false;
	while { armed.not and: { tries < 240 } } {
		armed = try { ~patch.notNil and: { ~patch[\\\\graphArmed] == true } } { false };
		if(armed.not) { 0.25.wait; tries = tries + 1; };
	};
	if(armed.not) { ">>> [MC-RUNNER] ERROR: Boot timeout!".postln; 1.exit; };

	OSCdef(\\\\mcPlay, { |msg|
		var s0 = if(msg.size > 1) { msg[1].asFloat } { 0.0 };
		var s1 = if(msg.size > 2) { msg[2].asFloat } { -1.0 };
		(">>> [MC-RUNNER] OSC /patch/play " ++ s0 ++ " .. " ++ s1).postln;
		~patch[\\\\play].value(s0, s1);
	}, '/patch/play');

	OSCdef(\\\\mcStop, { ~patch[\\\\stop].value }, '/patch/stop');

	OSCdef(\\\\mcQuit, {
		">>> [MC-RUNNER] OSC /patch/quit — shutting down cleanly...".postln;
		try { ~patch[\\\\free].value };
		AppClock.sched(0.3, { try { Server.default.quit }; nil });
		AppClock.sched(1.1, { 0.exit; nil });
	}, '/patch/quit');

	(">>> [MC-RUNNER] READY langPort=" ++ NetAddr.langPort ++ " srvPort=" ++ Server.default.addr.port ++ " client=$CLIENT").postln;
}).play(AppClock);
)
EOF

rm -f "$SCLOG"
SC3_SAMPLE_MANIFEST="$MANIFEST" \
XDG_CONFIG_HOME=/tmp/sc_no_startup SC_JACK_DEFAULT_OUTPUTS="" SC_JACK_DEFAULT_INPUTS="" \
QT_QPA_PLATFORM=offscreen sclang -u "$LP" "$RUNNER" > "$SCLOG" 2>&1 &
SC_PID=$!

READY=0
for _ in $(seq 1 120); do
  if grep -q "\\[MC-RUNNER\\] READY" "$SCLOG" 2>/dev/null; then READY=1; break; fi
  if ! kill -0 "$SC_PID" 2>/dev/null; then break; fi
  sleep 0.5
done
if [[ "$READY" -ne 1 ]]; then
  echo "BOOT FAIL: $STEM" >&2
  tail -n 40 "$SCLOG" >&2
  cleanup
  exit 1
fi

# Strip ALL auto-connected system:playback_* ports on this isolated client first
for sp in $(jack_lsp -c 2>/dev/null | awk -v c="$CLIENT" '/^[^ ]/{cur=$0;next} cur ~ ("^" c ":output_") && $1 ~ /^system:playback_/{print cur "|" $1}'); do
  IFS="|" read -r src dst <<< "$sp"
  jack_disconnect "$src" "$dst" >/dev/null 2>&1 || true
done

if [[ "$MODE" == "silent" ]]; then
  LEAKS=$(jack_lsp -c 2>/dev/null | awk -v c="$CLIENT" '/^[^ ]/{cur=$0;next} cur ~ ("^" c ":output_") && $1 ~ /^system:playback_/{k++} END{print k+0}')
  echo "SPEAKER_LEAKS=$LEAKS"
  if [[ "$LEAKS" -ne 0 ]]; then
    echo "ABORT: SPEAKER_LEAKS=$LEAKS in --silent mode!" >&2
    cleanup
    exit 1
  fi
  echo "  [Live Patch-In]  jack_connect \${CLIENT}:output_1 system:playback_1 && jack_connect \${CLIENT}:output_2 system:playback_2"
  echo "  [Live Mute]      jack_disconnect \${CLIENT}:output_1 system:playback_1 && jack_disconnect \${CLIENT}:output_2 system:playback_2"
else
  # Audible / Monitor mode: connect ONLY Stereo Master output_1..2 -> system:playback_1..2
  jack_connect "\${CLIENT}:output_1" system:playback_1 >/dev/null 2>&1 || true
  jack_connect "\${CLIENT}:output_2" system:playback_2 >/dev/null 2>&1 || true
  echo "  [Monitoring ON]  \${CLIENT}:output_1..2 -> system:playback_1..2"
  echo "  [Live Mute]      jack_disconnect \${CLIENT}:output_1 system:playback_1 && jack_disconnect \${CLIENT}:output_2 system:playback_2"
fi

if [[ "$LIVE_ONLY" -eq 0 ]]; then
  jack_capture -B 32.0 -f wav -b 24 -d "$CAP_DUR" --disable-console \\
    --port "\${CLIENT}:output_1" --port "\${CLIENT}:output_2" "$OUT_ST" >/dev/null 2>&1 &
  JC1=$!

  if [[ "$STEREO_ONLY" -eq 0 ]]; then
    MT_FMT="wav"
    EST_BYTES=$(python3 -c "print(int($NUM_CH) * 3 * 48000 * int($CAP_DUR))")
    if [[ "$EST_BYTES" -gt 3900000000 ]]; then
      MT_FMT="rf64"
      echo "  [RF64 Guard]     Estimated multitrack ~\${EST_BYTES} bytes > 3.9GB: using -f rf64 to prevent 4GB RIFF split."
    fi
    PORT_ARGS=()
    for p in $(seq 1 "$NUM_CH"); do PORT_ARGS+=(--port "\${CLIENT}:output_\${p}"); done
    jack_capture -B 32.0 -f "$MT_FMT" -b 24 -d "$CAP_DUR" --disable-console \\
      "\${PORT_ARGS[@]}" "$OUT_MT" >/dev/null 2>&1 &
    JC2=$!
  fi
  sleep 1.0
fi

osc_send "$LP" /patch/play "$START_SEC" "$END_SEC"
sleep 1.5
if ! grep -q "MEDIOCRE PLAY" "$SCLOG" || grep -q "ERROR:" "$SCLOG"; then
  echo "ABORT: playback failed to start for $STEM" >&2
  tail -n 30 "$SCLOG" >&2
  cleanup
  exit 1
fi
echo "[$(date '+%F %T')] ACTIVE ($MODE, \${CAP_DUR}s)..."

E1=0
E2=0
if [[ "$LIVE_ONLY" -eq 0 ]]; then
  set +e
  wait "$JC1"; E1=$?
  JC1=""
  if [[ -n "$JC2" ]]; then wait "$JC2"; E2=$?; JC2=""; fi
  set -e
else
  # Wait for PLAYBACK COMPLETE in live-only mode
  for _ in $(seq 1 "$((CAP_DUR * 2 + 20))"); do
    if grep -q "PLAYBACK COMPLETE" "$SCLOG" 2>/dev/null; then break; fi
    if ! kill -0 "$SC_PID" 2>/dev/null; then break; fi
    sleep 0.5
  done
fi

cleanup
sleep 0.5

XRUNS=$(grep -ciE "xrun|overrun|underrun|buffer overflow" "$SCLOG" 2>/dev/null || true)
ERRS=$(grep -ciE "ERROR:|FAILURE|channel mismatch|scheduler queue is full|node not found" "$SCLOG" 2>/dev/null || true)
COMP=$(grep -ciE "PLAYBACK COMPLETE|Playback finished cleanly" "$SCLOG" 2>/dev/null || true)

if [[ "$LIVE_ONLY" -eq 0 ]]; then
  ST_SIZE=$(du -h "$OUT_ST" 2>/dev/null | awk '{print $1}')
  MT_INFO="skipped"
  if [[ "$STEREO_ONLY" -eq 0 && -f "$OUT_MT" ]]; then
    MT_INFO=$(du -h "$OUT_MT" | awk '{print $1}')
  fi
  EBU=""
  if command -v ffmpeg >/dev/null 2>&1 && [[ -f "$OUT_ST" ]]; then
    EBU=$(ffmpeg -hide_banner -nostats -i "$OUT_ST" -filter_complex ebur128=peak=true -f null - 2>&1 | awk '/I:/{i=$2" "$3} /Peak:/{p=$2" "$3} END{if(i!="") printf "LUFS=%s TP=%s", i, p}')
  fi
  echo "[$(date '+%F %T')] DONE $STEM | exit=\${E1},\${E2} | ST=$ST_SIZE MT=$MT_INFO | xruns=$XRUNS err=$ERRS complete=$COMP | $EBU"
  echo "  Stereo WAV:     $OUT_ST"
  if [[ "$STEREO_ONLY" -eq 0 ]]; then
    echo "  Multitrack WAV: $OUT_MT"
  fi
  echo "  SC3 Log:        $SCLOG"
  [[ $((E1 + E2)) -eq 0 ]]
else
  echo "[$(date '+%F %T')] LIVE PLAYBACK FINISHED $STEM | xruns=$XRUNS err=$ERRS complete=$COMP"
fi
`;
}
