#!/usr/bin/env bash
# Fail unless the two WaveCrux VSIX files of a release are as they must be: the
# linux-x64 one carries the remote backend, and the universal one no bin/.
#
#   tool/check-wavecrux-vsix.sh <directory> <version>
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: tool/check-wavecrux-vsix.sh <directory> <version>" >&2
  exit 64
fi
universal="$1/wavecrux-$2.vsix"
linux="$1/wavecrux-linux-x64-$2.vsix"

for vsix in "$universal" "$linux"; do
  [[ -f "$vsix" ]] || { echo "::error::$vsix is missing" >&2; exit 1; }
  ls -l "$vsix"
done

entries="$(unzip -Z1 "$linux")"
for file in bin/wavecrux lib/libdartaotwavecrux.so lib/libwellen_ffi.so; do
  if ! grep -qx "extension/bin/linux-x64/$file" <<<"$entries"; then
    echo "::error::$linux lacks extension/bin/linux-x64/$file" >&2
    exit 1
  fi
done
grep '^extension/bin/' <<<"$entries"

entries="$(unzip -Z1 "$universal")"
if grep '^extension/bin/' <<<"$entries"; then
  echo "::error::$universal carries bin/; it must not" >&2
  exit 1
fi
echo "ok: $universal carries no bin/"
