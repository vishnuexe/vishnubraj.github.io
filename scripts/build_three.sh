#!/usr/bin/env bash
# Bundles just the parts of three.js that assets/drift3d.js uses into assets/vendor/three-drift.min.js.
# Re-run after using a new THREE.* class in the game. Needs Node; downloads three and esbuild into a temp folder.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cd "$tmp"; npm init -y >/dev/null; npm install --silent three@0.170.0 esbuild@0.24.0
names="$(grep -oE 'THREE\.[A-Z][A-Za-z0-9]+' "$root/assets/drift3d.js" | sed 's/THREE\.//' | sort -u | grep -vE '^(GLTFLoader|MeshoptDecoder)$' | paste -sd, -)"
cat > in.js <<EOF
export { $names } from 'three';
export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
export { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
EOF
npx esbuild in.js --bundle --format=esm --minify --target=es2020 --legal-comments=inline --outfile="$root/assets/vendor/three-drift.min.js"
