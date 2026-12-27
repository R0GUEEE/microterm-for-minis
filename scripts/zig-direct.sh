#!/bin/sh
set -eu
ulimit -c 0
# Standalone equivalent of TinyARM's web step for hosts without Zig build-server support.
opts=$(cd "$(dirname "$0")" && pwd)
mkdir -p zig-out/web
zig build-exe -j1 --name tinyarm \
  -target wasm32-wasi -mcpu=baseline+atomics+bulk_memory+simd128+tail_call+nontrapping_fptoint+sign_ext+mutable_globals \
  -O fast -fno-single-threaded -fstrip \
  --dep cpu_profile_options --dep embedded_pack --dep aot_blocks --dep aot_options \
  -Mroot=src/tinyarm/main.zig \
  -Mcpu_profile_options="$opts/web-options.zig" \
  -Membedded_pack=src/tinyarm/embedded_pack_none.zig \
  -Maot_blocks=src/tinyarm/aot_blocks_none.zig \
  -Maot_options="$opts/aot-options.zig" \
  --import-memory --shared-memory --initial-memory=33554432 --max-memory=4294967296 \
  --export-table --growable-table -rdynamic -femit-bin=zig-out/web/tinyarm.wasm
