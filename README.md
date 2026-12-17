# RunMyServers agent (aiSystem)

The agent that connects a Linux server to [RunMyServers](https://runmyservers.com). It reports the
server's health (CPU, memory, disk, network, services, logs) and lets you chat with an AI assistant
(Claude Code, Codex or Pi, logged in with your own account) that runs on the server and can find and
fix problems for you. One small Node.js service (`server-api.js`, no npm dependencies) and its
installer.

> **License:** this code is published so you can see exactly what runs on your server. It is not
> open source: see [LICENSE](LICENSE).

## What it does on your server

The agent runs as root, because finding and fixing server problems needs root. It answers only the
RunMyServers dashboard (by IP address, over HTTPS with a certificate the dashboard pins) and a local
socket protected by a secret only root can read. Chats and commands run only when you start them from your dashboard.
With approvals on (the dashboard's default), the AI asks you before every command or file change and
shows you exactly what it will run. Details: [Access and security](#access-and-security).

## Install

**From your dashboard (recommended).** In RunMyServers, click **+ Add Server**, then either:

- **Install it myself:** the dashboard shows one command; run it on the server as root. It installs
  the agent and adds the server to your account. No password leaves your server.

  ```bash
  curl -fsSL "https://runmyservers.com/agent/install.sh?t=<your link>" | sudo bash
  ```

- **Set up over SSH:** enter the server's IP address and its root password or SSH key once. The
  dashboard runs the same install over SSH; the login is not stored.

**By hand:**

```bash
sudo git clone https://github.com/ACECloudsarl/RunMyServers-Agent.git /opt/RunMyServers-Agent
sudo /opt/RunMyServers-Agent/install.sh on
```

Requirements include Linux with systemd and glibc (x86-64, ARM64, PowerPC 64 LE, or s390x), curl
with access to `nodejs.org`, and a public IP address reachable by the dashboard. If your provider
has a firewall, allow TCP port 9898 from `204.168.236.110`.

## Remove

```bash
sudo /opt/RunMyServers-Agent/install.sh uninstall
```

This stops and removes the service, its settings, keys, certificate, data, the firewall rules it
added, and `/opt/RunMyServers-Agent`. It also removes the agent's private Node.js runtime and npm
packages. Separately installed tools and their logins stay on the server. To stop the agent and
keep its settings, run `sudo systemctl disable --now aisystem-api`.

## Reference

`install.sh on` (and so every `install.sh update`, also the one the dashboard starts) installs
whichever of Claude Code, Codex and Pi is missing, with `scripts/install-clis.sh`. It runs in the
background as its own systemd unit (`aisystem-install-clis`, log in
`/var/lib/aisystem/install-clis.log`), so the update does not wait for npm and a failed install
never fails the update. `"installClis": false` in the config turns this off.

A chat message (or `/login`) for a CLI that is still not installed also installs it first
(Claude Code and Codex together, Pi on its own), reporting each step
in the stream as `{"type":"edge_api_install","state","text"}` (`started`, `output`,
`succeeded`, `failed`, and `needs_login` when the new CLI still has to be logged in),
then runs the message.
Logging them in is done from the dashboard, see [Logins](#logins).

`install.sh on` downloads and verifies the official Node.js 24 LTS archive and stores it in
`/var/lib/aisystem`. The agent reuses that copy on later runs and installs missing Codex and Pi
packages there with its own npm. The installer writes `/etc/aisystem/config.json`, creates a
self-signed TLS certificate, and starts `aisystem-api.service`. It prints the agent IP, URL,
and certificate fingerprint for the dashboard.

Use `./install.sh on main` for a main server. This enables the PostgreSQL report
hook for local Ubuntu/Debian clusters. The hook uses the existing local PostgreSQL
client tools and runs a time-limited, read-only query as the cluster's OS owner
over the local Unix socket. It does not install PostgreSQL or change its settings.
Every server type includes PM2 stats when the service can reach an existing PM2
daemon for its user.

| Command | What it does |
|---|---|
| `sudo ./install.sh on [main\|cdn\|storage\|encoder\|proxy\|db\|generic] [options]` | Install or update and enable. The server type and options are saved in `config.json` and kept on later runs. Options are `--allow`, `--port`, `--default-cwd`, and `--services`. |
| `sudo ./install.sh update` | `git pull` this checkout, then `on`. |
| `sudo ./install.sh off [--force]` | Stop and disable. Refuses while chats run unless `--force`. |
| `sudo ./install.sh uninstall [--force]` | Remove the service, settings, keys, data, its firewall rules and this checkout. |
| `./install.sh status` | Service state, URL, certificate fingerprint, CLIs, hooks. |

A running chat is never cut off by an update: when the service is already running and
a chat is open, it restarts itself on the new version once the last chat ends.

### Settings (`/etc/aisystem/config.json`)

| Key | Default | Meaning |
|---|---|---|
| `allow` | `["204.168.236.110"]` | Addresses served on the HTTPS port. Everything else gets 403. |
| `port` | `9898` | HTTPS port. `0` = local socket only. |
| `bind` | `0.0.0.0` | Address the port listens on. |
| `tlsCert`, `tlsKey` | `/etc/aisystem/tls/*.pem` | Certificate (self-signed by default; a real one can be set here). |
| `defaultCwd` | `/opt` | Chat folder when the dashboard does not choose one. |
| `services` | `[]` | systemd units whose state the report shows. |
| `serverType` | `generic` | Install with `on main` to enable the PostgreSQL report hook. |
| `suggestedDirs` | `/opt`, `/srv`, `/var/www`, `/root`, `/etc` | Folders (and git checkouts in them) offered by `/v1/projects`. |
| `piModel` | `deepseek/deepseek-flash` | Model a Pi chat uses when the dashboard does not pick one (`provider/model`, as `pi --list-models` shows them). |
| `installClis` | `true` | `install.sh on` / `update` installs missing Claude Code, Codex and Pi in the background. |
| `cliAutoUpdate` | `true` | Update Claude Code, Codex and Pi every 6 hours when a newer release is out, see [CLI updates](#cli-updates). |
| `cliPaths` | none | Force where `claude` / `codex` / `pi` are, e.g. `{"claude": "/root/.nvm/versions/node/v22.3.0/bin/claude"}`. Without it the service looks in `~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`, nvm, bun and volta folders (of root and every `/home` user), `/usr/local/bin`, `/usr/bin`, `/snap/bin`, and root's login-shell `PATH`. `GET /v1/auth` shows the path it uses. |

## Logins

**Claude Code, all servers at once.** Run `claude setup-token` once, on any machine
(it opens a browser login and prints a token valid for about a year). The dashboard
sends that token to each server:

```
POST /v1/auth   {"claudeOauthToken": "sk-ant-oat01-..."}     (null removes it)
```

The server keeps it root-only in `/etc/aisystem/auth.json` and gives it to every
Claude run as `CLAUDE_CODE_OAUTH_TOKEN`. Unlike the normal login, this token is never
refreshed, so the same one works on every server at the same time. A copy of
`~/.claude/.credentials.json` would not: each server's refresh would log the others out.

**Codex.** `POST /v1/auth {"codexAuthJson": {...}}` writes `~/.codex/auth.json` (the
old one is backed up in `/etc/aisystem/backups/`). A ChatGPT login also refreshes its
tokens, so test with two servers before copying one to all; otherwise log each server
in with `/login`.

**Pi (DeepSeek and other API keys).** Pi is a minimal agent harness
([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent))
for quick lookups and easy tasks on a cheap API model, DeepSeek Flash by default. It runs on API
keys. The dashboard keeps them and sends them with each Pi chat in a header; the server uses them
for that run only and never stores them:

```
POST /v1/chat   X-Pi-Api-Keys: {"deepseek": "sk-..."}
```

Known providers: `deepseek`, `openrouter`, `openai`, `anthropic`, `gemini`, `groq`, `mistral`,
`xai`; they become `DEEPSEEK_API_KEY` and so on for the Pi process only (Claude Code and Codex never
see them). Optionally a server can keep its own keys (`POST /v1/auth {"apiKeys": {"deepseek": "sk-..."}}`,
root-only in `/etc/aisystem/auth.json`); a header key wins. `/login` for Pi only explains this.

**DeepSeek Harness.** Choose `provider: "deepseek"` and `model: "deepseek-flash"` or
`"deepseek-v4-pro"`. It shares the dashboard's DeepSeek API key with Pi. The first chat installs the
pinned Harness SDK. The agent stores sessions locally, disables the Harness session-log upload, and
routes tool approval through the same RunMyServers controls. Flash accepts screenshots. The full SDK
supports `/plan`, `/goal`, subagent activity and task lists. Interactive chats can receive
`edge_api_question` events. `POST /chat/question` takes the event's `runId` and `id`, plus `answers`
with one `{id, selected, custom?}` per question, or `cancelled: true`. `POST /chat/goal/pause` takes the
active chat's `runId`.

**`/login` in a chat.** A chat message that is exactly `/login` (nothing else; the
`provider` field picks Claude or Codex) runs the CLI's own login on that server. The
stream carries `{"type":"edge_api_login","provider","state",...}` events:

| `state` | Meaning |
|---|---|
| `started`, `output` | Progress; `text` is the CLI's output. |
| `open_url` | `url` to open; for Codex also `code`, the one-time code to enter there. |
| `waiting_for_code` | Claude only: the response ends here. Send the code the page shows as the next chat message (one word, no spaces); it goes to the waiting login. |
| `checking_code` | The code was handed to the CLI. |
| `succeeded`, `failed` | Done. `edge_api_exit.login` repeats it. |

Codex finishes by itself once the code is approved in the browser (the stream stays
open until then, at most 15 minutes). A new `/login` cancels a pending one; `POST
/chat/stop {"runId"}` cancels it too. `GET /v1/auth` shows each CLI's state.

## Service checks

`GET /report` has `checks`: `nginx`, `pm2` and `redis`, each `{"installed", "up"}`. nginx and
Redis are their systemd units (`nginx`, `redis-server` or `redis`); PM2 is the daemon of the
service's user. Redis in a container is not seen. The dashboard marks a server critical when
an installed one is down, unless that check is switched off for the server.

## Versions and updates

`VERSION` holds the release number (`1.0.0`), bumped with every push: patch for fixes,
minor for new features. `CHANGELOG.md` says what each version changed; the dashboard shows it. From the dashboard, no SSH needed:

| Route | |
|---|---|
| `GET /version[?check=1]` | `version` (running), `installedVersion` (on disk), `commit`, `restartPending` (installed, starts once running chats end), `localEdits`, and with `check=1` (a `git fetch`, cached 2 min) `latestVersion`, `latestCommit`, `behindCommits`, `fetchError`; `updateAvailable`; `update` {`running`, `startedAt`, `exitCode`}. |
| `POST /update` | `{"force"?: true}`. Runs `install.sh update` (git pull, install, CLIs) as its own systemd unit (`aisystem-update`), so the service restart at the end cannot cut it off. Streams `{"type":"edge_api_update","state","text"}`: `started`, `output`, then `succeeded` (with `version`, `restartPending`) or `failed`. 409 while an update runs. If the service restarts during the stream, the stream just ends: read `GET /version` for the result. Local edits in the checkout stop the update unless `force` (they are stashed, not deleted). |
| `GET /update/log` | The last update's output and state. |

A running chat is never cut off: the new version starts once chats end (`restartPending`).

### CLI updates

Claude Code updates itself only in interactive sessions, and Codex and Pi never do, so on a
server that only runs them headless (dashboard chats) they fall behind. The service checks every 6
hours (first 10 minutes after it starts) and updates whatever is behind with
`scripts/update-clis.sh`. Each CLI is updated once none of its processes is running (a Claude chat
does not hold back Codex); a CLI that stays busy is updated anyway after an hour, since a running
process keeps the files it started with and its next message uses the new version. Each CLI is updated the way it was installed: an npm install in its own npm prefix
(an nvm Node stays in that Node), Claude's native install with `claude update`. Set
`"cliAutoUpdate": false` to turn it off.

| Route | |
|---|---|
| `GET /clis[?check=1]` | Per CLI (`claude`, `codex`, `pi`): `installed`, `path`, `method` (`npm`, `native`, `other`), `version`, `latest` (from npm, cached 1 h; `check=1` asks again), `updateAvailable`. Also `autoUpdate`, `updating` (while one runs) and `lastUpdate` (`at`, `auto`, `ok`, `versions`, `log`). |
| `POST /clis/update` | `{"clis"?: ["claude", "codex", "pi"]}` (default: all installed). Streams `{"type":"edge_api_cliupdate","state","text"}`: `started`, `output`, then `succeeded` or `failed` (with `versions`). 409 while an update runs. A chat that is running keeps the CLI it started with; the next message uses the new one. |

## Access and security

The service runs as root, so access is narrow:

- **HTTPS port** (default 9898): only the addresses in `allow`. The connection is
  direct (no proxy), so the address checked is the real client address. If `ufw` is
  active, `install.sh` also opens the port to those addresses only. The certificate is
  self-signed: the dashboard should pin its SHA-256 fingerprint (`install.sh status`).
- **Local socket** `/run/aisystem/api.sock` (root and `www-data`): for a local nginx
  that proxies the API (for example at `https://<your-domain>/_edge/v1/`). nginx must
  add the header from `/etc/aisystem/nginx-secret.conf` (root-only), so other local
  users cannot use the socket.

A chat started with `"approval": "auto"` (or without `approval`) runs with every tool allowed and no
confirmation, and `POST /exec` runs any command as root. Whoever can reach the API controls the server.

### Approvals

A chat started with `"approval": "manual"` asks before every tool call that can change something:
shell commands, writing and editing files, fetching web pages, MCP tools. Only reading tools
(`Read`, `Grep`, `Glob`, `WebSearch`, ... and Pi's `read`, `grep`, `find`, `ls`) run without asking.

- Claude Code and Codex get a PreToolUse hook on their command line (`scripts/approval-hook.js`;
  Codex with `--dangerously-bypass-hook-trust`, since a hook given on the command line is not in its
  trust list). Pi loads `scripts/approval-pi.js` with `--extension`. Nothing is written to their own
  settings, and chats with `"approval": "auto"` run as before.
- Before each call the hook asks the agent over `/run/aisystem/approval.sock` (root only) with a
  token that only that chat's process has, and waits. The chat's stream gets
  `{"type":"edge_api_approval","state":"pending","id","runId","tool","title","command","detail"?,"why"?,"cwd","at"}`:
  `command` is the exact command (or the file, or the patch), `detail` the new file content or the
  change (`- old` / `+ new` lines), `why` the AI's own description, when it gives one.
- `POST /chat/approve {"runId","id","decision":"approve"|"deny","reason"?}` answers it, and the
  stream gets `{"type":"edge_api_approval","state":"approved"|"denied","id","runId","at"}`. A denied
  call does not run, and the AI is told that the operator refused it (with the reason, if given).
- Not answered within an hour: `expired`. The chat stopped first: `cancelled`. Neither runs.
  Anything unclear (no token, the agent unreachable, input that cannot be read) is refused.
- `POST /chat/mode {"mode": "manual"|"auto"}` changes the mode of every chat running on the server at once.
  Going to `auto` approves the calls already waiting; going to `manual` asks again from the next call on.
- `edge_api_run` says `"approval": "manual"` or `"auto"`, so the dashboard can check that the agent
  enforces it (agents before 1.10.0 leave it out).

## API

Base: `https://<server-ip>:9898/v1` on every server, with or without nginx. JSON in and
out. (A local nginx can also serve it through the local socket, see above.)

| Route | |
|---|---|
| `GET /report` | Host, CPU (use, iowait, load), memory, network rates per interface, disk throughput and busy %, file systems, NVMe health (with `nvme-cli`), nginx cache zones and connections (if nginx is installed), configured services and failed units, PM2 apps, `aiSystem` (commit, CLIs, default folder, active chats), plus what the report hooks add. Takes about 1 s. |
| `GET /usage` | Claude and Codex plan, 5-hour and weekly limits (`percent`, `resetsAt`). Claude's come from Anthropic's usage endpoint, read at most every 5 minutes: Anthropic rate-limits it per account (429), so after a failure the server waits 2 to 30 minutes and serves the last good figures with `stale: true` and `error`. Usage is per account, not per server: the dashboard should read it in one place. Codex's are the ones its last run recorded (`checkedAt`). |
| `GET /pm2/logs[?id=N]` | Recent stdout and stderr lines from the files configured by PM2, for one process or all processes when the ID is omitted. Each stream includes a file version and byte offsets so the dashboard can follow new output without duplicating history. |
| `GET /models` | Model picker data: Claude aliases and effort levels; Codex models with their effort levels; Pi's models (those it has keys for, from `pi --list-models`, cached 10 min) with thinking levels; the defaults. |
| `GET /processes` | Every Claude Code, Codex and Pi process on the server: `pid`, `provider`, `source` (`api`, `terminal`, `other`), `sessionId`, `status`, `tty`, `cwd`, `startedAt`, `elapsedSeconds`, `command`. |
| `GET /projects` | Folders that have sessions (with counts), `defaultCwd`, and suggested folders. |
| `GET /dirs?path=/opt` | Sub-folders of a folder (`name`, `path`, `git`, `hidden`) and its `parent`, for a folder picker. |
| `POST /chat` | A message of exactly `/login` starts that CLI's login instead, see [Logins](#logins). `{"provider": "claude"\|"codex"\|"pi", "message", "sessionId"?, "cwd"?, "model"?, "effort"?, "partial"?, "approval"?}`. `approval: "manual"` asks before every change, see [Approvals](#approvals). Streams newline-delimited JSON: `{"type":"edge_api_run","runId","cwd",...}`, the CLI's own events, then `{"type":"edge_api_exit","sessionId","code",...}`. New sessions start in `cwd` (default `defaultCwd`); a resumed session always runs in the folder it was started in. `partial: true` adds Claude's token-by-token events. Pi streams its `--mode json` events (a `session` header with the session `id`, then `message_update`, `message_end`, `tool_execution_*`, ...); `effort` is its thinking level (`off` to `max`). 409 if the session is already answering. Optional headers `X-Anthropic-Api-Key` / `X-OpenAI-Api-Key` / `X-Pi-Api-Keys` (JSON, see [Logins](#logins)) are passed to that run only. |
| `GET /auth` | `{claude: {installed, loggedIn, method, tokenStored, tokenStoredAt, loginPending}, codex: {installed, loggedIn, method, loginPending}, pi: {installed, loggedIn, keys (provider names), piLogins, defaultModel}}`. Never returns secrets. |
| `POST /auth` | `{"claudeOauthToken"?, "codexAuthJson"?, "apiKeys"?}`, see [Logins](#logins). Returns the new `GET /auth`. |
| `POST /exec` | Run a shell command as root, like a terminal over SSH, see [Commands](#commands). `{"command", "cwd"?, "timeoutSeconds"?}`. Streams `edge_api_exec` events. |
| `POST /exec/stop` | `{"runId"}`: SIGTERM to the command's processes, SIGKILL after 5 s. |
| `GET /exec` | The last 50 commands (newest first): `runId`, `command`, `cwd`, `startedAt`, `state`, `exitCode`. |
| `GET /exec/<runId>` | One command's state and output (`log`, the last 200 KB; `truncated`). |
| `PUT /chat/attachments/<uuid>[.<extension>]` | Stores the binary request body as a chat attachment, up to 20 MB, and returns `{"path": "/var/lib/aisystem/chat-attachments/..."}`. Include the returned path in the chat message so the CLI can open the file. The path persists for follow-up messages. |
| `GET /chat/attach?sessionId=` (or `?runId=`) | A chat that is running (or ended in the last 2 minutes), streamed again: first `{"type":"edge_api_attach","runId","sessionId","startedAt","message","ended"}`, then every line of the run from its `edge_api_run`, then live until `edge_api_exit`. Closing it never stops the run. 404 when there is none. |
| `POST /chat/mode` | `{"mode": "manual"\|"auto"}`: the approval mode of every chat running on this server, now (see [Approvals](#approvals)). |
| `POST /chat/approve` | `{"runId", "id", "decision": "approve"\|"deny", "reason"?}` answers a waiting approval, see [Approvals](#approvals). 404 when it is no longer waiting. |
| `POST /chat/stop` | `{"runId"}`, `{"sessionId"}` or `{"pid"}`. Chats started by the API get SIGINT; other Claude/Codex processes SIGTERM; SIGKILL after 5 s. |
| `GET /sessions?provider=claude[&cwd=/opt/x]` | `provider` is `claude`, `codex` or `pi`. Sessions of every folder, or of one: `id`, `title` (as the CLI shows it), `cwd`, `model`, `effort` (Codex, Pi), `updatedAt`, `processes` (open right now). |
| `GET /sessions/<id>?provider=claude&limit=500` | Transcript: user and assistant text, tool calls and results. |

## Commands

`POST /v1/exec {"command": "cd /opt/my-app && ./deploy.sh", "cwd"?, "timeoutSeconds"?}`
runs the command with `bash` as root in `cwd` (default `defaultCwd`), with no terminal and
nothing on stdin, for at most `timeoutSeconds` (default 3600, at most 4 hours). It is for
changes where you know exactly what to run, on one server or all of them, without a chat.

Each command runs as its own transient systemd unit, `aisystem-exec-<runId>`, so it keeps going
when the dashboard goes away or this service restarts (a deploy script may restart anything). The
command text is written to a file that the unit runs; it is never put on a command line. stdout
and stderr go together, in order, to `/var/lib/aisystem/exec/<runId>/log` (the newest 100 commands
are kept). The response streams it:

| Event | |
|---|---|
| `{"type":"edge_api_exec","state":"started","runId","cwd","hostname","timeoutSeconds"}` | First line. |
| `{"type":"edge_api_exec","state":"output","text"}` | One line of output (ANSI colours removed; for a `\r` progress bar, its last state). |
| `{"type":"edge_api_exec","state":"exited","exitCode","seconds"}` | Done; `exitCode` is the command's own. |
| `{"type":"edge_api_exec","state":"killed","text"}` | Stopped or over its time limit. |

If the stream ends early, `GET /v1/exec/<runId>` has the rest. Commands are not chats: an update
does not wait for them, and they do not show in `/processes`.

## Report hooks

Executables in `/etc/aisystem/report.d/` each print one JSON object within 5 s; its keys
are added to `GET /report` (objects under the same key are merged, core values are
never replaced). A failing hook shows up in `hookErrors`.

Repositories on the server can ship their own hook: every `install.sh on` and update
(including the dashboard's update) links `/opt/<repo>/scripts/aisystem-report-<name>.js`
as `report.d/<name>`, so nothing has to be run per server. The file and its folders must
be root-owned and writable by root only. A link whose file is gone is removed, and an
empty `report.d/.<name>.disabled` keeps a hook out. For example `/opt/my-app/scripts/aisystem-report-myapp.js` becomes `report.d/myapp`.

## Development

```bash
node --test tests/*.test.js
bash -n install.sh
```
