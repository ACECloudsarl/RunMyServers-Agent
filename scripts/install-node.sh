#!/usr/bin/env bash
# Ensure Node.js 22 or newer from NodeSource. Ubuntu's Node.js 18 lacks APIs the
# aiSystem API needs (fs.statfs, AbortSignal.any).
# Used by install.sh. Global npm packages such as PM2 are kept.
set -euo pipefail

readonly WANT=22
major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if (( major >= WANT )); then
    echo "Node.js $(node --version) is current."
    exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt_options=(-o Acquire::ForceIPv4=true -o DPkg::Lock::Timeout=60)
# Ubuntu's npm pulls in libnode-dev, whose headers conflict with the NodeSource
# package. NodeSource's nodejs replaces Ubuntu's nodejs and npm itself.
if dpkg-query -W -f='${Status}' libnode-dev 2>/dev/null | grep -q 'install ok installed'; then
    apt-get "${apt_options[@]}" remove -y libnode-dev
fi
curl -fsSL "https://deb.nodesource.com/setup_${WANT}.x" | bash -
apt-get "${apt_options[@]}" install -y nodejs

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= $WANT ? 0 : 1)" ||
    { echo "Node.js is still $(node --version) after the install." >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is missing after installing Node.js." >&2; exit 1; }
echo "Installed Node.js $(node --version)."
