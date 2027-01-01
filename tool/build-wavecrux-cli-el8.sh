#!/usr/bin/env bash
# Build the open-core WaveCrux CLI bundle, the remote backend the linux-x64
# WaveCrux VSIX carries, inside a Rocky Linux 8 container (tool/el8/Dockerfile),
# so it needs no newer glibc than 2.28.
#
#   tool/build-wavecrux-cli-el8.sh <wavecrux checkout>
#
# The checkout needs its submodules. The bundle is written to
# <checkout>/build/cli/bundle/; stage it with
# tool/build-wavecrux-backend.mjs --bundle.
#
# Needs Linux x86-64 with docker, Flutter on PATH and rustup's cargo on PATH.
# It removes the checkout's native build outputs first: anything built on the
# host is linked against the host's glibc and would be reused as it is.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: tool/build-wavecrux-cli-el8.sh <wavecrux checkout>" >&2
  exit 64
fi

# The newest glibc symbol version a file of the bundle may import.
GLIBC_FLOOR=2.28

tool_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wavecrux="$(cd "$1" && pwd)"
bundle="$wavecrux/build/cli/bundle"

command -v docker >/dev/null || { echo "error: docker not found" >&2; exit 2; }

image="crux-wavecrux-cli-el8:local"
docker build --tag "$image" "$tool_dir/el8"

flutter_root="$(cd "$(dirname "$(readlink -f "$(command -v flutter)")")/.." && pwd)"
pub_cache="${PUB_CACHE:-$HOME/.pub-cache}"
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
rustup_home="${RUSTUP_HOME:-$HOME/.rustup}"
mkdir -p "$pub_cache"

(cd "$wavecrux" && flutter pub get)
rm -rf "$wavecrux/native/wellen_ffi/target/release" \
  "$wavecrux/.dart_tool/hooks_runner" "$wavecrux/.dart_tool/build" \
  "$wavecrux/build/native_assets" "$wavecrux/build/cli"

# The same uid inside, so what the container writes stays the caller's. With no
# passwd entry for that uid, HOME has to point somewhere writable.
scratch_home="$(mktemp -d)"
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --volume "$wavecrux:$wavecrux" \
  --volume "$flutter_root:$flutter_root" \
  --volume "$pub_cache:$pub_cache" \
  --volume "$cargo_home:$cargo_home" \
  --volume "$rustup_home:$rustup_home" \
  --volume "$scratch_home:$scratch_home" \
  --workdir "$wavecrux" \
  --env HOME="$scratch_home" \
  --env PUB_CACHE="$pub_cache" \
  --env CARGO_HOME="$cargo_home" \
  --env RUSTUP_HOME="$rustup_home" \
  --env PATH="$flutter_root/bin:$cargo_home/bin:/usr/local/bin:/usr/bin:/bin" \
  --env CI="${CI:-}" \
  --env FLUTTER_SUPPRESS_ANALYTICS=true \
  --env GIT_CONFIG_COUNT=1 \
  --env GIT_CONFIG_KEY_0=safe.directory \
  --env GIT_CONFIG_VALUE_0='*' \
  "$image" \
  bash -euo pipefail -c '
    dart run build_runner build --delete-conflicting-outputs
    flutter gen-l10n
    tool/build_cli.sh build/cli
  '
rm -rf "$scratch_home"

# A WaveCrux too old to have the backend builds a CLI without `serve`: fail
# here rather than ship a VSIX whose backend never starts. The server prints
# its preamble and exits at the end of its input.
if [[ "$("$bundle/bin/wavecrux" serve --stdio </dev/null 2>/dev/null | head -c 4)" != "WCXB" ]]; then
  echo "error: this WaveCrux has no 'serve --stdio'; build from a ref that has the remote backend" >&2
  exit 1
fi

for file in "$bundle/bin/wavecrux" "$bundle"/lib/*.so; do
  needs="$(objdump -p "$file" | grep -oE 'GLIBC_[0-9.]+' | sed 's/GLIBC_//' | sort -V | tail -1 || true)"
  echo "$file: GLIBC ${needs:-none}"
  if [[ -n "$needs" && "$(printf '%s\n%s\n' "$needs" "$GLIBC_FLOOR" | sort -V | tail -1)" != "$GLIBC_FLOOR" ]]; then
    echo "error: $file needs glibc $needs, above $GLIBC_FLOOR" >&2
    exit 1
  fi
done
