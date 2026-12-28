#!/bin/bash
# Makes one plugin playable in a browser. Needs clang, lld, wasi-libc and libc++ for wasm32 (Ubuntu: wasi-libc libc++-18-dev-wasm32 libclang-rt-18-dev-wasm32).
# With Nix it needs nothing installed: it fetches a ready-made compiler from nixpkgs the first time. Set CXX to use your own.
# usage: build.sh EXPORT_DIR OUT.wasm [BOUND_DIR]   BOUND_DIR: a folder that already holds bound.h; without it bind.py makes one
set -e; here=$(cd "$(dirname "$0")" && pwd); [ -n "$2" ] || { sed -n 2,5p "$0"; exit 1; }
b=$3; if [ -z "$b" ]; then b=$(mktemp -d); trap 'rm -rf "$b"' EXIT; python3 "$here/../compiler/bind.py" "$1" "$b"; fi
# The first compiler that can really build for wasm32: yours, one on PATH, or the one from nixpkgs
works() { command -v "$1" >/dev/null && echo '#include <cmath>
int main() {}' | "$1" --target=wasm32-wasi -fno-exceptions -x c++ - -o /dev/null >/dev/null 2>&1; }
target=--target=wasm32-wasi
if [ -n "$CXX" ]; then cxx=$CXX
elif works clang++; then cxx=clang++
elif command -v nix-build >/dev/null; then   # this compiler already knows its target, but expects wasm-ld on PATH
  pkg() { nix-build '<nixpkgs>' -A "pkgsCross.wasi32.$1" --no-out-link; }
  cxx=$(pkg stdenv.cc)/bin/wasm32-unknown-wasi-clang++; lld=$(pkg buildPackages.llvmPackages.lld); PATH=$lld/bin:$PATH; target=
else echo "No compiler here can build for wasm32. See the first lines of $0" >&2; exit 1; fi
"$cxx" $target -std=c++20 -O3 -msimd128 -fno-exceptions -fno-rtti -mexec-model=reactor -Wno-everything \
  -I"$b" -I"$here/../engine" -I"$here/../compiler" "$here/glue.cpp" -o "$2" -Wl,--strip-all -Wl,-z,stack-size=1048576
ls -l "$2" | awk '{print $NF, $5 " bytes"}'
