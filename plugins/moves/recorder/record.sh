#!/bin/bash
# Records a patch without a sound card: every message it would send, with its time. No sound is made.
# usage: record.sh patch.scd out.osc [output channels, default 2] [from second] [to second]
# To hear it: scsynth -N out.osc _ out.wav 48000 WAV float -o 2
[ -f "$1" ] && [ -n "$2" ] || { sed -n 2,5p "$0"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd); conf=$(mktemp --suffix=.yaml); trap 'rm -f "$conf"' EXIT
printf 'includePaths:\n    - %s/classes\nexcludePaths:\n    []\npostInlineWarnings: false\n' "$here" > "$conf"
export NRT_PATCH=$(realpath "$1") NRT_OUT=$(realpath "$2") NRT_CH=${3:-2} NRT_S0=${4:-0} NRT_S1=${5:--1} QT_QPA_PLATFORM=${QT_QPA_PLATFORM:-offscreen}
timeout 600 sclang -u $((57200 + RANDOM % 600)) -l "$conf" "$here/record.sclang" < /dev/null
[ -s "$NRT_OUT" ] || { echo "no recording was written: read the messages above"; exit 1; }
