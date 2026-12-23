#!/bin/bash
# Installs the RAMA entry. Needs access to Farseer's npm registry, and Node 22.
# The @farseer/rama package carries the rama_daemon of linux-x64 and darwin-arm64. To run another build of the
# daemon, set RAMA_DAEMON_BINARY to it.
set -euo pipefail
cd "$(dirname "$0")"
# The daemon needs glibc 2.38 or newer (Ubuntu 24.04 has it) and libatomic. It asks for no newer GLIBCXX than the system's libstdc++ gives.
if command -v apt-get >/dev/null; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y libatomic1
fi
cat > .npmrc <<'RC'
@farseer:registry=https://europe-west1-npm.pkg.dev/farseer-301910/farseer/
//europe-west1-npm.pkg.dev/farseer-301910/farseer/:always-auth=true
RC
npx -y google-artifactregistry-auth --repo-config=.npmrc --credential-config="$HOME/.npmrc"
npm install --no-audit --no-fund
