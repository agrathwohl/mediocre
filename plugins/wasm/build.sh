#!/bin/bash
# Makes one plugin playable in a browser. Needs clang, lld, wasi-libc and libc++ for wasm32 (Ubuntu: wasi-libc libc++-18-dev-wasm32 libclang-rt-18-dev-wasm32).
# usage: build.sh EXPORT_DIR OUT.wasm [BOUND_DIR]   BOUND_DIR: a folder that already holds bound.h; without it bind.py makes one
set -e; here=$(cd "$(dirname "$0")" && pwd); [ -n "$2" ] || { sed -n 2,4p "$0"; exit 1; }
b=$3; if [ -z "$b" ]; then b=$(mktemp -d); trap 'rm -rf "$b"' EXIT; python3 "$here/../compiler/bind.py" "$1" "$b"; fi
${CXX:-clang++} --target=wasm32-wasi -std=c++20 -O3 -msimd128 -fno-exceptions -fno-rtti -mexec-model=reactor -Wno-everything \
  -I"$b" -I"$here/../engine" -I"$here/../compiler" "$here/glue.cpp" -o "$2" -Wl,--strip-all -Wl,-z,stack-size=1048576
ls -l "$2" | awk '{print $NF, $5 " bytes"}'
