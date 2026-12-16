#!/usr/bin/env bash
# Install the agent's own Node.js and npm from the official Linux release.
set -euo pipefail

if [[ ${1:-} == --desktop && $EUID != 0 ]]; then
    readonly STATE_DIR=$HOME/.local/share/runmyservers
    readonly LOCK=$STATE_DIR/node.lock
else
    (( EUID == 0 )) || { echo "Run as root." >&2; exit 1; }
    readonly STATE_DIR=/var/lib/aisystem
    readonly LOCK=/run/lock/aisystem-node.lock
fi
readonly VERSION=v24.24.0
die() { echo "Error: $*" >&2; exit 1; }

# Match the SHA-256 values published at https://nodejs.org/dist/v24.24.0/SHASUMS256.txt.
machine=$(uname -m)
case $machine in
    x86_64)
        arch=x64
        sha256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
        ;;
    aarch64)
        arch=arm64
        sha256=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
        ;;
    ppc64le)
        arch=ppc64le
        sha256=a52f3773e53542a2f0f22934dcc262b93bb78007ce60d381188928dea4f5d5ad
        ;;
    s390x)
        arch=s390x
        sha256=0cd256faf09392721d3ca227f89df0a373f34305da51dbe26617dec9eb2fd98f
        ;;
    *) die "No private Node.js runtime is available for Linux $machine." ;;
esac
release=node-$VERSION-linux-$arch
target=$STATE_DIR/$release
archive=$release.tar.gz

runtime_ok() {
    [[ -x $1/bin/node && -f $1/lib/node_modules/npm/bin/npm-cli.js &&
        $("$1/bin/node" --version 2>/dev/null) == "$VERSION" ]]
}

mkdir -p -m 700 "$STATE_DIR"
exec {lock_fd}>"$LOCK"
flock -x "$lock_fd"
if [[ $(readlink "$STATE_DIR/node") == "$release" ]] && runtime_ok "$target"; then
    exit 0
fi

staging=$(mktemp -d "$STATE_DIR/.node.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
if ! runtime_ok "$target"; then
    command -v curl >/dev/null || die "Install curl before installing aiSystem."
    echo "Downloading Node.js $VERSION for Linux $arch…"
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 180 \
        "https://nodejs.org/dist/$VERSION/$archive" -o "$staging/$archive" ||
        die "Could not download Node.js $VERSION from nodejs.org."
    printf '%s  %s\n' "$sha256" "$staging/$archive" | sha256sum --check --status ||
        die "Node.js download failed SHA-256 verification."
    tar -xzf "$staging/$archive" --no-same-owner -C "$staging" ||
        die "Could not extract the Node.js archive."
    runtime_ok "$staging/$release" ||
        die "Node.js $VERSION could not run here. Verify this Linux system supports the official $arch binary."
    rm -rf -- "$target"
    mv -T -- "$staging/$release" "$target"
fi

# Publish the verified runtime in one step and keep older versions available to running services.
ln -s -- "$release" "$staging/node"
mv -Tf -- "$staging/node" "$STATE_DIR/node"
echo "Installed Node.js $VERSION for aiSystem."
