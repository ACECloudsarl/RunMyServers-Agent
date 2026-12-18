## 1.12.3 - 2026-12-18
- Codex sessions are no longer named after the AGENTS.md text or the environment block Codex adds by itself, nor after a RunMyServers usage-limit message. The list shows your first real message.
- Codex usage is read from the end of the newest session file first, so the dashboard can check it every 10 seconds during a chat at almost no cost.

## 1.12.2 - 2026-12-18
- DeepSeek can start read-only planning and submit its plan for approval directly in chat.
- Flash and Pro can show screenshots from their session's output folder in RunMyServers chat.

## 1.12.1 - 2026-12-18
- Stop now also stops the commands the AI was running. Pi starts each shell command in a session of its own, so a build, a restart or a script it had started kept running after Stop. The agent now stops the CLI and every process it started: they get SIGTERM after 3 s and SIGKILL after 6 s, and a pid that was reused in the meantime is left alone.
- POST /v1/chat/stop on a chat that has just finished answers 200 {"ended": runId} instead of 404, so an app still showing it as working is told it is over.
- GET /v1/chat/attach?sessionId= no longer replays a chat that has already finished (it answers 404; the app then reads the transcript). Before, a phone reconnecting after the run ended could get the whole run again (35 MB for one Pi run with screenshots) and show it as working for minutes, where Stop could only fail. Attaching by runId still replays a finished run for the dashboard automations.
- Replays leave out the base64 pictures inside events (screenshots a CLI read). The apps never show them from the stream; the transcript still has them.

## 1.12.0 - 2026-12-17
- Added the official DeepSeek Harness alongside Pi. It supports Flash and Pro, screenshots with Flash, plan reviews, questions, goals, subagents and progress checklists through the RunMyServers chat. Manual approvals apply to Harness tools, including tools called by its subagents.

## 1.11.1 - 2026-12-17
- GET /v1/sessions?provider=claude lists each session once. When a folder under ~/.claude/projects was a link to another one (left behind when a project folder is renamed or moved), the agent read the same session files through both names and listed every session there twice. Nothing ran twice; only the list was doubled.

## 1.11.0 - 2026-12-16
- The report now also covers Apache, MySQL / MariaDB, PostgreSQL and PHP-FPM, under `checks.apache`, `checks.mysql`, `checks.postgresql` and `checks.phpfpm`. Each lists its units (for example php8.3-fpm.service or postgresql@16-main.service) with whether they run, failed or start at boot. A family is down when a unit failed, or starts at boot but is not running; a service you switched off on purpose is not a problem. The dashboard's Watch mode rules use this to wake the AI when one of these services stops.

## 1.10.2 - 2026-12-16
- The approval mode now applies to chats that are already running. POST /v1/chat/mode {"mode": "manual" | "auto"} changes every chat running on this server at once: switching to Auto approves the calls already waiting and runs the rest without asking; switching to Manual asks again from the next call on. Every chat has the approval hook now, so a chat started in Auto can be switched to Manual.

## 1.10.1 - 2026-12-16
- Codex usage is read correctly again. Newer Codex versions log a second limits record with no figures (limit "premium") after the real one; the agent now skips it and reports the real 5-hour and weekly numbers.

## 1.10.0 - 2026-12-16
- Approvals: a chat can now ask before every command or file change. Started with approval "manual" (the dashboard's new default), Claude Code, Codex and Pi stop before each command, file write or edit, web fetch or MCP tool, and show the exact command or change in the chat. Nothing runs until you approve it; a denied step is skipped and the AI is told you refused it. Reading files and searching still run without asking. Unanswered approvals are denied after an hour, and stopping the chat cancels them.
- New route POST /v1/chat/approve to answer an approval.

## 1.9.4 - 2026-12-16
- The agent now lives in /opt/RunMyServers-Agent, named like its repository. On the next update a server makes a fresh checkout there and runs from it; the old /opt/AiMonitoring folder is then removed (if it had local changes, it is kept in /var/lib/aisystem/old-AiMonitoring-<time> instead). Settings, keys and data stay where they are.

## 1.9.3 - 2026-12-16
- The installer downloads and verifies a private copy of Node.js 24 LTS for the agent, Codex and Pi. It no longer needs a system Node.js upgrade, so an unrelated APT repository failure cannot block the Node.js setup.

## 1.9.2 - 2026-12-16
- The agent now lives in its public repository, https://github.com/ACECloudsarl/RunMyServers-Agent. The installer and the update clone from there. Checkouts made from the earlier repository move over by themselves on their next update.
- The repository was rebuilt from a clean history: the code is unchanged apart from the repository address and the removal of internal names from the test data.

## 1.9.0 - 2026-12-16
- Chat attachments: the dashboard can upload a file (up to 20 MB) to the server with `PUT /chat/attachments/<uuid>`; the file is stored under /var/lib/aisystem/chat-attachments and its path is returned, so the chat can open it.

## 1.8.0 - 2026-12-15
- Ready to be installed by anyone: the agent now updates from the public repository over HTTPS. Servers without a GitHub SSH key (every customer server) switch to it by themselves on their next update check, so they get updates too.
- New `sudo /opt/AiMonitoring/install.sh uninstall`: removes the service, its settings, keys, certificate, data, the firewall rules it added and the checkout.
- New README for users (install from the dashboard with one command or over SSH, by hand, remove), and a LICENSE: the code is public to read, not open source.

## 1.7.0 - 2026-12-15
- A chat that is running can be watched live again: after a page reload, a dashboard restart or switching to another AI and back, the dashboard reconnects to the running reply and shows its live progress and token counts again, instead of only the finished messages. New route `GET /v1/chat/attach?sessionId=` replays the run so far, then continues live.

## 1.6.1 - 2026-12-12
- The automatic CLI update no longer waits for every chat to end: each CLI is updated as soon as it is not in use (a Claude chat no longer holds back Codex), and at the latest after an hour.

## 1.6.0 - 2026-12-12
- Pi's DeepSeek key now comes from the dashboard with each Pi chat and is used for that chat only. It is no longer stored on the servers.

## 1.5.0 - 2026-12-12
- Updating aiSystem now also installs Claude Code, Codex and Pi on the server when one of them is missing, in the background, so Pi is ready before the first chat. The update itself does not wait for it.

## 1.4.0 - 2026-12-12
- Claude Code, Codex and Pi now stay up to date: every 6 hours the server updates any of them that is behind, once no chat is running. The dashboard can also update them right away and shows the installed and newest version of each.
- New light AI: Pi, a minimal agent that runs on a cheap API model (DeepSeek Flash by default) for quick lookups and easy tasks. Add the DeepSeek key once on the dashboard; it is installed on a server the first time you use it there.

## 1.3.0 - 2026-12-11
- The report now says whether nginx, PM2 and Redis are installed and running, so the dashboard can flag a server when one is down.

## 1.2.0 - 2026-12-11
- New `encoder` server type: `./install.sh on encoder`.

## 1.1.0
- Run shell commands on a server from the dashboard.
