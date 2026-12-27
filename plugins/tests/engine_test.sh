#!/bin/bash
# Builds and runs the engine checks for every export. usage: engine_test.sh [export ...]
cd "$(dirname "$0")/.."; T=${TMPDIR:-/tmp}/w2p-engine; r=0
for e in ${@:-$(ls exports)}; do python3 compiler/bind.py exports/$e $T/$e && g++ -std=c++20 -O3 -Wno-misleading-indentation $SAN -I$T/$e -Icompiler -Iengine tests/engine_test.cpp -o $T/$e/test -lpthread && $T/$e/test exports/$e || r=1; done; exit $r
