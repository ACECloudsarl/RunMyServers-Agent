#!/usr/bin/env bash
# The RunMyServers agent (aiSystem): health report, alerts data and Claude Code / Codex / Pi chat
# for the RunMyServers dashboard, on any Linux server. See README.md.
#
#   sudo ./install.sh on [type] [options]   install or update the service and enable it
#   sudo ./install.sh update [--force]   git pull this checkout, then "on" (--force stashes local edits)
#   sudo ./install.sh off [--force]  stop and disable the service
#   sudo ./install.sh uninstall [--force]   remove the service, its settings and this checkout
#   ./install.sh status
#
# Options for "on" (saved in /etc/aisystem/config.json and kept for later runs):
#   --allow IP[,IP...]     addresses allowed on the HTTPS port (default 204.168.236.110, the RunMyServers dashboard)
#   --port N               HTTPS port, 0 for the local socket only (default 9898)
#   --default-cwd DIR      chat folder when the homepage does not pick one (default /opt)
#   --services a,b,...     systemd units whose state the report shows
#
# A running chat is never cut off: when the service is already running, it restarts
# itself on the new version once no chat is running.
set -euo pipefail

readonly DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SERVICE=aisystem-api.service
readonly UNIT=/etc/systemd/system/$SERVICE
readonly CONF_DIR=/etc/aisystem
readonly CONFIG=$CONF_DIR/config.json
readonly SECRET=$CONF_DIR/secret
readonly SECRET_INCLUDE=$CONF_DIR/nginx-secret.conf
readonly TLS_DIR=$CONF_DIR/tls
readonly RUN_DIR=/run/aisystem
readonly BACKUP_DIR=$CONF_DIR/backups
readonly STATE_DIR=/var/lib/aisystem
readonly NODE=$STATE_DIR/node/bin/node
readonly AGENT_REPO=https://github.com/ACECloudsarl/RunMyServers-Agent.git
readonly AGENT_DIR=/opt/RunMyServers-Agent   # where the agent lives, named like its repository
readonly OLD_DIR=/opt/AiMonitoring           # where it lived before 1.9.4

die() { echo "Error: $*" >&2; exit 1; }
require_root() { (( EUID == 0 )) || die "Run as root."; }

agent_node() {
    if [[ -x $NODE ]]; then "$NODE" "$@"; else node "$@"; fi
}

config_value() {
    agent_node -e '
        const c = (() => { try { return require(process.argv[1]); } catch { return {}; } })();
        const v = c[process.argv[2]];
        if (v !== undefined) console.log(Array.isArray(v) ? v.join(",") : v);' "$CONFIG" "$1"
}

chats_running() {
    # The service's own process is one; any other process in its cgroup is a chat.
    local procs=/sys/fs/cgroup/system.slice/$SERVICE/cgroup.procs
    [[ -r $procs ]] && (( $(wc -l <"$procs") > 1 ))
}

fingerprint() {
    openssl x509 -in "$TLS_DIR/cert.pem" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2
}

agent_ip() {
    local bind=${1:-0.0.0.0} peer address
    local -a peers
    if [[ $bind != 0.0.0.0 && $bind != :: ]]; then
        printf '%s\n' "$bind"
        return
    fi
    IFS=, read -r -a peers <<<"$2"
    for peer in "${peers[@]}"; do
        address=$(ip -o route get "$peer" 2>/dev/null | awk '{for (i=1; i<NF; i++) if ($i=="src") {print $(i+1); exit}}') || continue
        if [[ -n $address && ( $bind == :: || $address != *:* ) ]]; then
            printf '%s\n' "$address"
            return
        fi
    done
}

status() {
    printf 'Service: %s\n' "$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
    printf 'Checkout: %s (%s)\n' "$DIR" "$(git -C "$DIR" log -1 --format='%h %cI' 2>/dev/null || echo 'not a git checkout')"
    if [[ -f $CONFIG ]]; then
        local port server_type allowed address host
        port=$(config_value port)
        if [[ ${port:-0} != 0 ]]; then
            allowed=$(config_value allow)
            address=$(agent_ip "$(config_value bind)" "$allowed")
            host=${address:-$(hostname -f 2>/dev/null || hostname)}
            if [[ $host == *:* ]]; then host="[$host]"; fi
            printf 'Agent IP: %s\n' "${address:-unavailable}"
            printf 'HTTPS: https://%s:%s/v1/ from %s\n' "$host" "$port" "$allowed"
            printf 'TLS certificate SHA-256: %s\n' "$(fingerprint || echo missing)"
        else
            printf 'HTTPS: off (local socket only)\n'
        fi
        printf 'Default chat folder: %s\n' "$(config_value defaultCwd)"
        server_type=$(config_value serverType)
        printf 'Server type: %s\n' "${server_type:-generic}"
    fi
    if [[ -r $RUN_DIR/running.sha256 ]] && ! cmp -s <(sha256sum "$DIR/server-api.js" | cut -d' ' -f1) "$RUN_DIR/running.sha256"; then
        printf 'Version: an update is waiting for running chats to finish\n'
    fi
    printf 'Report hooks: %s\n' "$(ls "$CONF_DIR/report.d" 2>/dev/null | tr '\n' ' ' || true)"
    printf 'Claude Code: %s\nCodex: %s\nPi: %s\n' \
        "$(cli_path claude || echo 'missing (the first chat or /login that needs it installs it)')" \
        "$(cli_path codex || echo 'missing (the first chat or /login that needs it installs it)')" \
        "$(cli_path pi || echo 'missing (the first Pi chat installs it)')"
    if [[ -r $CONF_DIR/auth.json ]] && grep -q '"claudeOauthToken"' "$CONF_DIR/auth.json"; then
        printf 'Claude login: shared setup-token from the homepage\n'
    fi
    printf 'Logins: GET /v1/auth shows them; send "/login" in a chat, or POST /v1/auth from the homepage\n'
}

cli_path() {
    # The same places the service looks (server-api.js findAgentCli), so an existing install is reused.
    local name=$1 dir found= home
    if [[ $name == deepseek ]]; then
        found=$STATE_DIR/deepseek-cli/node_modules/.bin/dsh
        [[ -x $found ]] || return 1
        printf '%s\n' "$found"
        return 0
    fi
    if [[ -r $CONFIG ]]; then
        found=$(agent_node -e '
            const c = require(process.argv[1]);
            if (c.cliPaths?.[process.argv[2]]) console.log(c.cliPaths[process.argv[2]]);' "$CONFIG" "$name" 2>/dev/null) || true
    fi
    [[ -n $found && -x $found ]] && { printf '%s\n' "$found"; return 0; }
    local -a dirs=(/root/.local/bin /usr/local/bin /usr/bin /bin)
    for home in /root /home/*; do
        [[ -d $home ]] || continue
        dirs+=("$home/.local/bin" "$home/.claude/local" "$home/.npm-global/bin" "$home/.bun/bin" "$home/.volta/bin")
        for dir in "$home"/.nvm/versions/node/*/bin; do [[ -d $dir ]] && dirs+=("$dir"); done
    done
    dirs+=(/snap/bin /usr/local/share/npm-global/bin "$STATE_DIR/clis/bin")
    for dir in "${dirs[@]}"; do
        [[ -x $dir/$name ]] && { printf '%s\n' "$dir/$name"; return 0; }
    done
    found=$(HOME=/root bash -lc "command -v $name" 2>/dev/null | tail -1) || true
    [[ -n $found && $found == /* && -x $found ]] && { printf '%s\n' "$found"; return 0; }
    return 1
}


unit_text() {
    local node gid
    node=$(readlink -f "$NODE")
    gid=$(getent group www-data | cut -d: -f3 || true)
    cat <<EOF
[Unit]
Description=aiSystem API (health report and Claude/Codex chat for the homepage)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Environment=HOME=/root
Environment=AISYSTEM_SOCKET=$RUN_DIR/api.sock
Environment=AISYSTEM_SOCKET_GID=${gid:-0}
ExecStart=$node $DIR/server-api.js
Restart=always
RestartSec=3s
RuntimeDirectory=aisystem
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
# Chats run Claude Code or Codex as root; stopping the service ends them.
TimeoutStopSec=30s

[Install]
WantedBy=multi-user.target
EOF
}

# Writes config.json: the saved settings, with the given options applied.
write_config() {
    mkdir -p "$BACKUP_DIR"
    AISYSTEM_TYPE=$opt_type AISYSTEM_ALLOW=${opt_allow:-} AISYSTEM_PORT=${opt_port:-} AISYSTEM_CWD=${opt_cwd:-} AISYSTEM_SERVICES=${opt_services-unset} \
    "$NODE" -e '
        const fs = require("fs");
        const file = process.argv[1];
        let c = {};
        try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
        const e = process.env;
        const list = v => v.split(",").map(s => s.trim()).filter(Boolean);
        c.allow = e.AISYSTEM_ALLOW ? list(e.AISYSTEM_ALLOW) : (c.allow || ["204.168.236.110"]);
        c.port = e.AISYSTEM_PORT !== "" ? Number(e.AISYSTEM_PORT) : (c.port ?? 9898);
        c.defaultCwd = e.AISYSTEM_CWD || c.defaultCwd || "/opt";
        if (e.AISYSTEM_TYPE) c.serverType = e.AISYSTEM_TYPE;
        if (e.AISYSTEM_SERVICES !== "unset") c.services = list(e.AISYSTEM_SERVICES);
        c.services = c.services || [];
        if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error("port must be 0-65535");
        for (const ip of c.allow) if (!require("net").isIP(ip)) throw new Error(`not an IP address: ${ip}`);
        if (!fs.statSync(c.defaultCwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`not a folder: ${c.defaultCwd}`);
        fs.writeFileSync(file + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });' "$CONFIG"
    if cmp -s "$CONFIG.tmp" "$CONFIG"; then
        rm -f "$CONFIG.tmp"
    else
        [[ -f $CONFIG ]] && cp -a "$CONFIG" "$BACKUP_DIR/config.json.$(date -u +%Y%m%dT%H%M%SZ)"
        mv -f "$CONFIG.tmp" "$CONFIG"
    fi
}

configure_postgresql_hook() {
    local hook=$CONF_DIR/report.d/aisystem-postgresql marker='# Managed by the aiSystem installer'
    if [[ $(config_value serverType) == main ]]; then
        if [[ -e $hook || -L $hook ]] && ! grep -Fxq "$marker" "$hook"; then
            die "PostgreSQL hook already exists at $hook."
        fi
        local tmp
        tmp=$(mktemp "$CONF_DIR/.postgresql-hook.XXXXXX")
        printf '#!/bin/bash\n%s\nexec %q %q\n' "$marker" "$NODE" "$DIR/scripts/report-postgresql.js" >"$tmp"
        if [[ -x $hook ]] && cmp -s "$tmp" "$hook"; then
            rm -f -- "$tmp"
        else
            chmod 700 "$tmp"
            mv -fT "$tmp" "$hook"
        fi
    elif [[ -f $hook ]] && grep -Fxq "$marker" "$hook"; then
        rm -f -- "$hook"
    fi
}

# Report hooks shipped by other repositories on this server: /opt/<repo>/scripts/
# aisystem-report-<name>.js is linked as report.d/<name> (/opt/my-app/scripts/aisystem-report-myapp.js gives "myapp"),
# so every install and update picks them up. Only root-owned files that nobody else can
# write are used. A link whose file is gone is removed; report.d/.<name>.disabled (written
# by e.g. setupEdgeApi.sh off) keeps a hook out.
link_repo_hooks() {
    local file name link target
    for link in "$CONF_DIR"/report.d/*; do
        [[ -L $link ]] || continue
        target=$(readlink "$link")
        if [[ $target == /opt/*/scripts/aisystem-report-*.js && ! -e $target ]]; then
            rm -f -- "$link"
            echo "Removed report hook ${link##*/} ($target is gone)."
        fi
    done
    for file in /opt/*/scripts/aisystem-report-*.js; do
        [[ -f $file && ! -L $file ]] || continue
        name=${file##*/aisystem-report-}
        name=${name%.js}
        [[ $name =~ ^[A-Za-z0-9_-]+$ ]] || continue
        link=$CONF_DIR/report.d/$name
        [[ -e $link || -L $link || -e $CONF_DIR/report.d/.$name.disabled ]] && continue
        if [[ $(stat -c '%u' "$file" "${file%/*}" "${file%/scripts/*}" | sort -u) != 0 ]] ||
                [[ -n $(find "$file" "${file%/*}" "${file%/scripts/*}" -maxdepth 0 -perm /022) ]]; then
            echo "Skipped report hook $file: it must be root-owned and writable by root only." >&2
            continue
        fi
        [[ -x $file ]] || chmod 755 "$file"
        ln -s -- "$file" "$link"
        echo "Linked report hook $name -> $file"
    done
}

# Only the allowed addresses may reach the port when ufw is active; the service checks too.
firewall() {
    local port=$1 ip
    command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active' || return 0
    [[ $port != 0 ]] || return 0
    IFS=, read -ra ips <<<"$(config_value allow)"
    for ip in "${ips[@]}"; do
        ufw allow proto tcp from "$ip" to any port "$port" comment aisystem >/dev/null
    done
    echo "ufw: port $port allowed from ${ips[*]}"
}

# Run from the old folder /opt/AiMonitoring: make a fresh checkout in /opt/RunMyServers-Agent and let its
# install.sh take over, so the service, hooks and updates use the new folder. The old folder is removed
# by remove_old_folder once the service no longer runs from it. If the new folder cannot be made, this
# run stays on the old folder and the next update tries again.
move_to_new_folder() {
    [[ $DIR == "$OLD_DIR" ]] || return 0
    echo "Moving the agent from $OLD_DIR to $AGENT_DIR"
    if [[ -d $AGENT_DIR/.git ]] && git -C "$AGENT_DIR" remote get-url origin 2>/dev/null | grep -qE 'ACECloudsarl/RunMyServers-Agent(\.git)?$'; then
        if ! GIT_TERMINAL_PROMPT=0 timeout 120 git -C "$AGENT_DIR" fetch --quiet origin \
                || ! git -C "$AGENT_DIR" reset --hard --quiet origin/main; then
            echo "Could not update $AGENT_DIR; staying in $OLD_DIR for now." >&2
            return 0
        fi
    elif [[ -e $AGENT_DIR ]]; then
        echo "$AGENT_DIR exists but is not a checkout of the agent; staying in $OLD_DIR. Move it away and update again." >&2
        return 0
    else
        rm -rf -- "$AGENT_DIR.tmp"
        if ! GIT_TERMINAL_PROMPT=0 timeout 120 git clone -q "$AGENT_REPO" "$AGENT_DIR.tmp"; then
            rm -rf -- "$AGENT_DIR.tmp"
            echo "Could not clone $AGENT_REPO; staying in $OLD_DIR for now." >&2
            return 0
        fi
        mv -T -- "$AGENT_DIR.tmp" "$AGENT_DIR"
    fi
    exec "$AGENT_DIR/install.sh" on "$@"
}

# Removes the old folder /opt/AiMonitoring once the service runs from /opt/RunMyServers-Agent. While a chat
# holds back the restart, the old service still uses it; the new service runs "remove-old-folder" when it
# starts. A clean checkout is deleted; one with local edits, untracked files or stashes is moved to
# /var/lib/aisystem/old-AiMonitoring-<time>, so nothing is lost.
remove_old_folder() {
    [[ $DIR == "$AGENT_DIR" && -f $OLD_DIR/install.sh && -f $OLD_DIR/server-api.js ]] || return 0
    local pid
    pid=$(systemctl show -p MainPID --value "$SERVICE" 2>/dev/null || echo 0)
    if [[ ${pid:-0} != 0 ]] && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF "$OLD_DIR/"; then
        return 0
    fi
    cd /
    if [[ -z $(git -C "$OLD_DIR" status --porcelain 2>/dev/null) && -z $(git -C "$OLD_DIR" stash list 2>/dev/null) ]] \
            && git -C "$OLD_DIR" rev-parse --git-dir >/dev/null 2>&1; then
        rm -rf -- "$OLD_DIR"
        echo "Removed the old folder $OLD_DIR."
    else
        local keep
        keep=$STATE_DIR/old-AiMonitoring-$(date -u +%Y%m%dT%H%M%SZ)
        mkdir -p "$STATE_DIR"
        mv -T -- "$OLD_DIR" "$keep"
        echo "The old folder $OLD_DIR had local changes: moved to $keep."
    fi
}

on() {
    move_to_new_folder "$@"
    local lock_fd unit_changed=0 port
    opt_type= opt_allow= opt_port= opt_cwd= opt_services=unset
    case ${1:-} in
        main|cdn|storage|encoder|proxy|db|generic) opt_type=$1; shift ;;
    esac
    while (( $# )); do
        case $1 in
            --allow) opt_allow=${2:?}; shift 2 ;;
            --port) opt_port=${2:?}; shift 2 ;;
            --default-cwd) opt_cwd=${2:?}; shift 2 ;;
            --services) opt_services=${2-}; shift 2 ;;
            *) die "Unknown option $1" ;;
        esac
    done
    exec {lock_fd}>/run/lock/aisystem-install.lock
    flock -x "$lock_fd"

    command -v openssl >/dev/null || die "openssl is missing (apt-get install openssl)."
    "$DIR/scripts/install-node.sh"
    "$NODE" --check "$DIR/server-api.js"

    mkdir -p "$CONF_DIR/report.d" "$TLS_DIR"
    chmod 700 "$CONF_DIR" "$TLS_DIR"
    write_config
    configure_postgresql_hook
    link_repo_hooks
    port=$(config_value port)

    # Secret for the local socket, which a local nginx may proxy (header added by nginx).
    if [[ ! -s $SECRET ]]; then
        (umask 077; openssl rand -hex 32 >"$SECRET")
    fi
    (umask 077; printf 'proxy_set_header X-AiSystem-Secret "%s";\n' "$(tr -d '\n' <"$SECRET")" >"$SECRET_INCLUDE.tmp")
    mv -f "$SECRET_INCLUDE.tmp" "$SECRET_INCLUDE"
    chmod 600 "$SECRET" "$SECRET_INCLUDE"

    # Self-signed certificate for the HTTPS port; the homepage pins its fingerprint.
    if [[ ! -s $TLS_DIR/cert.pem || ! -s $TLS_DIR/key.pem ]]; then
        (umask 077; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
            -subj "/CN=$(hostname -f 2>/dev/null || hostname)" \
            -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem" 2>/dev/null)
        echo "Created a self-signed TLS certificate."
    fi

    if ! cmp -s "$UNIT" <(unit_text); then
        [[ -f $UNIT ]] && cp -a "$UNIT" "$BACKUP_DIR/$SERVICE.$(date -u +%Y%m%dT%H%M%SZ)"
        unit_text >"$UNIT"
        unit_changed=1
        systemctl daemon-reload
    fi
    systemctl enable "$SERVICE" >/dev/null 2>&1
    if ! systemctl is-active --quiet "$SERVICE"; then
        rm -f "$RUN_DIR/restart-requested"
        systemctl start "$SERVICE"
    elif (( unit_changed )) || ! cmp -s <(sha256sum "$DIR/server-api.js" | cut -d' ' -f1) "$RUN_DIR/running.sha256" \
            || [[ $CONFIG -nt $RUN_DIR/running.sha256 ]] \
            || ! cmp -s "$DIR/VERSION" "$RUN_DIR/running.version"; then
        if chats_running; then
            touch "$RUN_DIR/restart-requested"
            echo "The new version starts once running chats finish."
        else
            systemctl restart "$SERVICE"
        fi
    fi
    for _ in $(seq 1 20); do [[ -S $RUN_DIR/api.sock ]] && break; sleep 0.5; done
    [[ -S $RUN_DIR/api.sock ]] || die "The service did not start; see journalctl -u $SERVICE."
    firewall "$port"
    remove_old_folder
    install_clis
    echo "aiSystem is on."
    status
}

# Claude Code, Codex and Pi that are missing are installed in the background, in their own
# systemd unit: an update does not wait the minute or two npm takes, and a failed install
# never fails the update. Config "installClis": false turns it off (then the first chat that
# needs a CLI installs it). Output: /var/lib/aisystem/install-clis.log.
install_clis() {
    local missing=() cli log=$STATE_DIR/install-clis.log
    [[ $(config_value installClis) == false ]] && return 0
    for cli in claude codex pi; do cli_path "$cli" >/dev/null || missing+=("$cli"); done
    (( ${#missing[@]} )) || return 0
    if systemctl is-active --quiet aisystem-install-clis.service; then
        echo "Installing ${missing[*]}: already running in the background ($log)."
        return 0
    fi
    mkdir -p "$(dirname "$log")"
    systemctl reset-failed aisystem-install-clis.service >/dev/null 2>&1 || true
    if systemd-run --quiet --unit=aisystem-install-clis --collect --setenv=HOME=/root \
            /bin/bash -c '"$@" >"$0" 2>&1' "$log" "$DIR/scripts/install-clis.sh" "${missing[@]}" 2>/dev/null; then
        echo "Installing ${missing[*]} in the background (about a minute each); log: $log"
    else
        echo "Warning: could not start installing ${missing[*]}; the first chat that needs one installs it."
    fi
}

update() {
    # --force: set local edits aside (git stash, nothing is deleted) instead of stopping.
    local before after
    before=$(cat "$DIR/VERSION" 2>/dev/null || echo unknown)
    echo "Current version: $before ($(git -C "$DIR" log -1 --format=%h))"
    if [[ -n $(git -C "$DIR" status --porcelain --untracked-files=no) ]]; then
        if [[ ${1:-} == --force ]]; then
            git -C "$DIR" stash push -m "aiSystem update $(date -u +%FT%TZ)" >/dev/null
            echo "Local edits were set aside with git stash (git -C $DIR stash list)."
        else
            git -C "$DIR" status --short --untracked-files=no
            die "This checkout has local edits (above). Update with --force to stash them, or commit them first."
        fi
    fi
    # the agent moved to its public repository RunMyServers-Agent: a checkout from the old repository follows it
    # (its history is not shared with the new one, so it is set to the new main; local edits were handled above)
    if git -C "$DIR" remote get-url origin 2>/dev/null | grep -qE 'ACECloudsarl/AiMonitoring(\.git)?$'; then
        echo "Moving this checkout to the RunMyServers-Agent repository"
        git -C "$DIR" remote set-url origin https://github.com/ACECloudsarl/RunMyServers-Agent.git
        GIT_TERMINAL_PROMPT=0 git -C "$DIR" fetch --quiet origin || die "Could not fetch the agent from GitHub."
        git -C "$DIR" reset --hard --quiet origin/main
    fi
    if ! GIT_TERMINAL_PROMPT=0 git -C "$DIR" pull --ff-only --quiet; then
        # a server without a GitHub SSH key (every customer server): the public repository over HTTPS
        local origin
        origin=$(git -C "$DIR" remote get-url origin 2>/dev/null || true)
        [[ $origin =~ ^(ssh://)?git@github\.com[:/](.+)$ ]] || die "git pull failed (see above)."
        echo "Pulling over SSH failed: switching to https://github.com/${BASH_REMATCH[2]}"
        git -C "$DIR" remote set-url origin "https://github.com/${BASH_REMATCH[2]}"
        GIT_TERMINAL_PROMPT=0 git -C "$DIR" pull --ff-only --quiet || die "git pull failed (see above)."
    fi
    after=$(cat "$DIR/VERSION" 2>/dev/null || echo unknown)
    echo "Pulled version: $after ($(git -C "$DIR" log -1 --format=%h))"
    exec "$DIR/install.sh" on
}

off() {
    if chats_running && [[ ${1:-} != --force ]]; then
        die "Chats are running (see GET /v1/processes). Wait, or use --force to end them."
    fi
    systemctl disable --now "$SERVICE" 2>/dev/null || true
    echo "aiSystem is off. Settings stay in $CONF_DIR."
}

# Removes everything install.sh put on the server: the service, its settings, keys and certificate,
# its data, the firewall rules it added and this checkout. This includes the private Node.js
# runtime and npm packages under /var/lib/aisystem. Existing system tools and logins in /root stay.
uninstall() {
    if chats_running && [[ ${1:-} != --force ]]; then
        die "Chats are running (see GET /v1/processes). Wait, or use --force to end them."
    fi
    systemctl disable --now "$SERVICE" 2>/dev/null || true
    systemctl stop 'aisystem-exec-*' aisystem-update aisystem-install-clis 2>/dev/null || true
    rm -f "$UNIT"
    systemctl daemon-reload
    if command -v ufw >/dev/null; then
        local n
        for n in $(ufw status numbered 2>/dev/null | grep -F '# aisystem' | sed -E 's/^\[ *([0-9]+)\].*/\1/' | sort -rn); do
            ufw --force delete "$n" >/dev/null || true
        done
    fi
    rm -rf "$CONF_DIR" "$STATE_DIR" "$RUN_DIR"
    echo "aiSystem is removed: service, settings, keys and data. The dashboard can no longer reach this server."
    if [[ $DIR == "$AGENT_DIR" || $DIR == "$OLD_DIR" ]]; then
        cd /
        rm -rf -- "$DIR"
        echo "Removed $DIR."
    else
        echo "Delete this checkout yourself: rm -rf $DIR"
    fi
}

case ${1:-} in
    on) require_root; shift; on "$@" ;;
    uninstall) require_root; shift; uninstall "$@" ;;
    update) require_root; shift; update "$@" ;;
    off) require_root; shift; off "$@" ;;
    status) status ;;
    remove-old-folder) require_root; exec {lock_fd}>/run/lock/aisystem-install.lock; flock -x "$lock_fd"; remove_old_folder ;;
    cli-path) cli_path "${2:?usage: install.sh cli-path claude|codex|pi|deepseek}" ;;
    *) echo "Usage: sudo $0 on [main|cdn|storage|encoder|proxy|db|generic] [options] | update | off [--force] | uninstall [--force] | status" >&2; exit 2 ;;
esac
