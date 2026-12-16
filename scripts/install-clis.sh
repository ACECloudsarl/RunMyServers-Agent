#!/usr/bin/env bash
# Installs Claude Code, Codex and/or Pi for root when they are missing. Used by install.sh
# and by the API itself when a chat needs a CLI that is not installed. Prints one line
# per step (the API streams them into the chat). Exit 0 when every requested CLI is
# there afterwards.
#
#   scripts/install-clis.sh [claude] [codex] [pi]      (default: claude and codex)
set -uo pipefail

readonly DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ ${AISYSTEM_DESKTOP:-} == 1 && $EUID != 0 ]]; then
    prefix=$AISYSTEM_CONFIG_DIR/clis
    exec {lock_fd}>"$AISYSTEM_CONFIG_DIR/install-clis.lock"
    flock -w 600 "$lock_fd" || exit 1
    export PATH="$AISYSTEM_CONFIG_DIR/node/bin:$PATH"
    for cli in "$@"; do
        case $cli in
            claude) package=@anthropic-ai/claude-code ;;
            codex) package=@openai/codex ;;
            pi) package=@earendil-works/pi-coding-agent ;;
            *) exit 1 ;;
        esac
        npm install -g --prefix "$prefix" --no-fund --no-audit "$package" || exit 1
    done
    exit 0
fi
readonly NODE_BIN=/var/lib/aisystem/node/bin
readonly CLI_PREFIX=/var/lib/aisystem/clis
export HOME=/root
export PATH="/root/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
export DEBIAN_FRONTEND=noninteractive

(( EUID == 0 )) || { echo "Run as root."; exit 1; }
exec {lock_fd}>/run/lock/aisystem-install-clis.lock
flock -w 600 "$lock_fd" || { echo "Another installation is still running."; exit 1; }

# The same search as the service, so an existing install is never duplicated.
cli_path() { "$DIR/install.sh" cli-path "$1"; }

wanted=("$@")
(( ${#wanted[@]} )) || wanted=(claude codex)
failed=0

ensure_curl() {
    command -v curl >/dev/null && return 0
    echo "Installing curl…"
    if ! apt-get -o DPkg::Lock::Timeout=120 install -y -q curl >/dev/null 2>&1; then
        apt-get -o DPkg::Lock::Timeout=120 update -q >/dev/null 2>&1
        apt-get -o DPkg::Lock::Timeout=120 install -y -q curl >/dev/null 2>&1
    fi
    command -v curl >/dev/null
}

install_npm_cli() {
    if [[ ! -x $NODE_BIN/node || ! -x $NODE_BIN/npm ]]; then
        "$DIR/scripts/install-node.sh" || return 1
    fi
    PATH="$NODE_BIN:$PATH" "$NODE_BIN/npm" install -g --prefix "$CLI_PREFIX" --no-fund --no-audit "$1"
}

for cli in "${wanted[@]}"; do
    if found=$(cli_path "$cli"); then
        echo "$cli is already installed: $found"
        continue
    fi
    case $cli in
        claude)
            echo "Installing Claude Code with Anthropic's installer…"
            if ensure_curl && curl -fsSL https://claude.ai/install.sh | bash >/tmp/aisystem-claude-install.log 2>&1; then :; fi
            ;;
        codex)
            echo "Installing Codex (npm package @openai/codex)…"
            install_npm_cli @openai/codex >/tmp/aisystem-codex-install.log 2>&1 || true
            ;;
        pi)
            echo "Installing Pi (npm package @earendil-works/pi-coding-agent)…"
            install_npm_cli @earendil-works/pi-coding-agent >/tmp/aisystem-pi-install.log 2>&1 || true
            ;;
        *) echo "Unknown CLI: $cli"; failed=1; continue ;;
    esac
    if found=$(cli_path "$cli"); then
        echo "$cli installed: $found ($(PATH="$NODE_BIN:$PATH" "$found" --version 2>/dev/null | head -1))"
    else
        echo "$cli could not be installed. Last lines of /tmp/aisystem-$cli-install.log:"
        tail -n 5 "/tmp/aisystem-$cli-install.log" 2>/dev/null
        failed=1
    fi
done
exit "$failed"
