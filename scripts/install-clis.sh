#!/usr/bin/env bash
# Installs Claude Code, Codex and/or Pi for root when they are missing. Used by install.sh
# and by the API itself when a chat needs a CLI that is not installed. Prints one line
# per step (the API streams them into the chat). Exit 0 when every requested CLI is
# there afterwards.
#
#   scripts/install-clis.sh [claude] [codex] [pi]      (default: claude and codex)
set -uo pipefail

readonly DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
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

ensure_node() {
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' 2>/dev/null && command -v npm >/dev/null && return 0
    echo "Installing Node.js 22 (needed by Codex and Pi)…"
    "$DIR/scripts/install-node.sh" 2>&1 | tail -1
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
            if ensure_node && npm install -g --no-fund --no-audit @openai/codex >/tmp/aisystem-codex-install.log 2>&1; then :; fi
            ;;
        pi)
            echo "Installing Pi (npm package @earendil-works/pi-coding-agent)…"
            if ensure_node && npm install -g --no-fund --no-audit @earendil-works/pi-coding-agent >/tmp/aisystem-pi-install.log 2>&1; then :; fi
            ;;
        *) echo "Unknown CLI: $cli"; failed=1; continue ;;
    esac
    if found=$(cli_path "$cli"); then
        echo "$cli installed: $found ($("$found" --version 2>/dev/null | head -1))"
    else
        echo "$cli could not be installed. Last lines of /tmp/aisystem-$cli-install.log:"
        tail -n 5 "/tmp/aisystem-$cli-install.log" 2>/dev/null
        failed=1
    fi
done
exit "$failed"
