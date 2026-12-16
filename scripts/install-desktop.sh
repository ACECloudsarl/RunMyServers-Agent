#!/usr/bin/env bash
# Called from the dashboard's one-command desktop installer, inside the extracted release.
set -euo pipefail
umask 077
(( EUID != 0 )) || { echo "Run this as your desktop user, without sudo." >&2; exit 1; }
systemctl --user show-environment >/dev/null || { echo "Sign in to a Linux desktop with a systemd user session." >&2; exit 1; }
base=$HOME/.local/share/runmyservers
unit=$HOME/.config/systemd/user/runmyservers-desktop.service
mkdir -p "$base" "${unit%/*}"
exec {lock_fd}>"$base/install.lock"
flock -n "$lock_fd" || { echo "Another desktop installation is running." >&2; exit 1; }
bash scripts/install-node.sh --desktop
"$base/node/bin/node" --check server-api.js
"$base/node/bin/node" --check desktop.js
mkdir -p "$base/scripts"
echo '{"type":"commonjs"}' > "$base/package.json"
for file in VERSION server-api.js desktop.js scripts/install-clis.sh; do
    cp "$file" "$base/$file.new"
    mv -f "$base/$file.new" "$base/$file"
done
cat > "$unit.new" <<'UNIT'
[Unit]
Description=RunMyServers desktop monitoring and live chat

[Service]
ExecStart="%h/.local/share/runmyservers/node/bin/node" "%h/.local/share/runmyservers/server-api.js"
WorkingDirectory=%h
Environment=AISYSTEM_DESKTOP=1
Environment="AISYSTEM_CONFIG_DIR=%h/.local/share/runmyservers"
Environment="AISYSTEM_SOCKET=%t/runmyservers/api.sock"
RuntimeDirectory=runmyservers
RuntimeDirectoryMode=0700
UMask=0077
NoNewPrivileges=true
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
UNIT
mv -f "$unit.new" "$unit"
systemctl --user daemon-reload
"$base/node/bin/node" "$base/desktop.js" "$base"
systemctl --user enable runmyservers-desktop.service
systemctl --user restart runmyservers-desktop.service
echo "RunMyServers is active in your desktop session."
