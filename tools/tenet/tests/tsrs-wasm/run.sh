#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=$(git rev-parse --show-toplevel)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

cargo gc build --locked
cargo gc metadata --locked --format-version 1 \
  --filter-platform "$(rustc --print host-tuple)" > "$scratch/metadata.json"
node - "$scratch/metadata.json" <<'JS' > "$scratch/paths"
const metadata = require(process.argv[2]);
const project = metadata.packages.find(pkg => pkg.name === 'tsrs_project');
console.log(metadata.target_directory + '/debug/tenet');
console.log(require('node:path').dirname(project.manifest_path));
console.log(project.source.split('#')[1]);
JS
{
  read -r tenet
  read -r project
  read -r revision
} < "$scratch/paths"

upstream=$(git -C "$project" rev-parse --show-toplevel)
mkdir "$scratch/upstream"
git -C "$upstream" archive "$revision" | tar -x -C "$scratch/upstream"
cp tests/tsrs-wasm/{check.ts,checker.d.ts,check.test.mjs,lint.mts} "$scratch/"

cd "$scratch/upstream"
export CARGO_TARGET_DIR="$PWD/target"
export TSRS_WASM_STACK_SIZE=4194304
export CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS="-C link-arg=--max-memory=67108864 --remap-path-prefix=$PWD=/tsrs --remap-path-prefix=$HOME=/home"
CARGO_PROFILE_RELEASE_OPT_LEVEL=s \
CARGO_PROFILE_RELEASE_LTO=off \
CARGO_PROFILE_RELEASE_PANIC=abort \
CARGO_PROFILE_RELEASE_DEBUG=false \
CARGO_PROFILE_RELEASE_STRIP=symbols \
  cargo gc build --locked --release --target wasm32-wasip1 -p tsrs_wasm

cd "$scratch"
npm install --prefix . --ignore-scripts --no-audit --no-fund miniflare@4.20260630.0 esbuild@0.28.2 \
  hono@5.0.2 typescript@6.0.3 @cloudflare/workers-types@4.20260702.1
mkdir -p node_modules/@durability
ln -s "$repo/packages/lint" node_modules/@durability/lint
"$repo/node_modules/.bin/oxlint" -c lint.mts check.ts check.test.mjs
node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target es2022 \
  --module preserve --types @cloudflare/workers-types --lib es2022 check.ts checker.d.ts
node check.test.mjs "$tenet"
