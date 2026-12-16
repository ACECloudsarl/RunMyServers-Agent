#!/usr/bin/env bash
# Updates Claude Code, Codex and Pi to their newest release, each the way it was installed:
# an npm install with the npm next to it (so an nvm install stays in its own Node), Claude's
# native install with `claude update`. CLIs that are not installed are skipped. Used by the
# API (GET/POST /v1/clis, and its 6-hourly auto-update). Prints one line per step.
#
#   scripts/update-clis.sh [claude] [codex] [pi]      (default: all three)
set -uo pipefail

readonly DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly NODE_BIN=/var/lib/aisystem/node/bin
readonly CLI_PREFIX=/var/lib/aisystem/clis
export HOME=/root
export PATH="/root/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

(( EUID == 0 )) || { echo "Run as root."; exit 1; }
# the same lock as install-clis.sh: never install and update at the same time
exec {lock_fd}>/run/lock/aisystem-install-clis.lock
flock -w 600 "$lock_fd" || { echo "Another installation or update is still running."; exit 1; }

cli_path() { "$DIR/install.sh" cli-path "$1"; }
version_of() {
    local bin=$1 dir=${1%/*}
    [[ $dir != "$CLI_PREFIX/bin" ]] || dir=$NODE_BIN
    PATH="$dir:$PATH" "$bin" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.-]*' | head -1
}
package_of() {
    case $1 in
        claude) echo @anthropic-ai/claude-code ;;
        codex) echo @openai/codex ;;
        pi) echo @earendil-works/pi-coding-agent ;;
    esac
}

wanted=("$@")
(( ${#wanted[@]} )) || wanted=(claude codex pi)
failed=0

for cli in "${wanted[@]}"; do
    pkg=$(package_of "$cli")
    [[ -n $pkg ]] || { echo "Unknown CLI: $cli"; failed=1; continue; }
    if ! bin=$(cli_path "$cli"); then
        echo "$cli is not installed; skipped."
        continue
    fi
    real=$(readlink -f "$bin")
    before=$(version_of "$bin")
    log=/tmp/aisystem-$cli-update.log
    if [[ $real == */lib/node_modules/$pkg/* ]]; then
        # the npm prefix it was installed into (an nvm Node, /usr, /usr/local…), updated in place
        prefix=${real%%/lib/node_modules/*}
        bindir=$(dirname "$bin")
        if [[ $prefix == "$CLI_PREFIX" ]]; then
            npm=$NODE_BIN/npm
        else
            npm=$bindir/npm
            [[ -x $npm ]] || npm=$prefix/bin/npm
            [[ -x $npm ]] || npm=$(command -v npm) || { echo "$cli: npm not found next to $bin"; failed=1; continue; }
        fi
        echo "Updating $cli ${before:-?} with npm ($pkg@latest in $prefix)…"
        if ! PATH="$bindir:$prefix/bin:${npm%/*}:$PATH" "$npm" install -g --prefix "$prefix" --no-fund --no-audit "$pkg@latest" >"$log" 2>&1; then
            echo "$cli: npm install failed. Last lines of $log:"
            tail -n 5 "$log"
            failed=1
            continue
        fi
    elif [[ $cli == claude ]]; then
        echo "Updating Claude Code ${before:-?} with its own updater…"
        if ! "$bin" update >"$log" 2>&1; then
            echo "claude update failed. Last lines of $log:"
            tail -n 5 "$log"
            failed=1
            continue
        fi
    else
        echo "$cli at $bin was not installed with npm; update it by hand."
        continue
    fi
    after=$(version_of "$(cli_path "$cli")")
    if [[ $before == "$after" ]]; then
        echo "$cli is up to date (${after:-?})."
    else
        echo "$cli updated: ${before:-?} -> ${after:-?}"
    fi
done
exit "$failed"
