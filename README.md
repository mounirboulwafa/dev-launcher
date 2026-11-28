<p align="center">
  <img src="resources/icon.png" width="128" alt="Dev Launcher icon">
</p>

<h1 align="center">Dev Launcher</h1>

<p align="center">
  A macOS menu-bar control center for your local dev servers and MCP servers.<br>
  Start, stop and watch every project from one place: stable <code>.localhost</code> URLs, logs, secrets in the Keychain,
  start-on-first-visit, and a CLI.
</p>

---

## Why

If you work on several local projects, you end up with a terminal tab per server, ports you don't remember, a
`EADDRINUSE` every other day, API keys copied into `.env` files, and MCP configs for Claude that slowly stop matching
where things really are. Dev Launcher keeps all of that in one menu-bar app, and it only ever listens on
`127.0.0.1`.

## Features

- **Menu bar first.** Each app with a status light, CPU/memory, start/stop/restart, open, copy URL. A global shortcut
  (default ⌃⌥Space) opens the menu from anywhere.
- **Add a project by dropping its folder.** Detects the package manager, framework, port flag, icon, `.env` keys and
  MCP server, and shows you what it found before saving.
- **Ports that don't fight.** Fixed port with automatic fallback, "Find free", and a clear view of who is holding a
  port (with a confirmation before anything is killed). Processes you started in a terminal can be *adopted*, never
  taken over silently.
- **Stable URLs.** `http://myapp.localhost:7777` always points at the app, whatever port it got. Optional port 80 so
  it's just `http://myapp.localhost`.
- **Start on first visit.** Open an app's `.localhost` URL and it starts; optional idle shutdown after N minutes.
- **Logs.** Live, searchable, ANSI colours, errors-only filter, clickable links, saved to disk with rotation, with
  secrets redacted.
- **Secrets in the Keychain.** Injected as environment variables at start, never written to config, never shown.
- **MCP aware.** Test an app's MCP server with the official SDK, copy configs for Claude Desktop / Claude Code, and
  detect when those configs drift. Fixes show a diff, back up the file, and only write after you confirm.
- **Groups.** Start a set of apps in order, each waiting for the previous one to be healthy.
- **Background supervisor (optional).** A per-user LaunchAgent keeps your apps running when the app is closed and
  starts them at login.
- **CLI and URL scheme.** `dl start myapp`, `dl logs myapp -f`, `devlauncher://start/myapp` for Shortcuts and Raycast.

## Install

Requirements: macOS 13 or later on Apple Silicon. Your projects' own tools (Node, npm/pnpm/yarn/bun, …) as you use
them in your terminal; Dev Launcher runs commands through your login shell.

1. Download `Dev-Launcher-<version>-arm64.dmg` from the Releases page and drag **Dev Launcher** into Applications.
2. **First launch:** the app is not signed with an Apple Developer ID yet, so macOS blocks it the first time.
   Open it once, then go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
   (On macOS 14 and earlier, right-click the app → **Open** also works.)
   Prefer the terminal? `xattr -dr com.apple.quarantine "/Applications/Dev Launcher.app"`
3. Drop a project folder on the window. That's it.

## Using it

### Adding an app

Drag a project folder onto the window (or ⌘N / **Add App…**). Review the detected command, port and health URL,
then save. Everything is editable later with the pencil button on the card. Every field is documented in
[`apps.example.json`](apps.example.json).

### How apps are run

- Commands run as `zsh -lc "<command>"` in the project folder, in their own process group, so your login-shell PATH
  works and **Stop** ends the whole process tree (SIGTERM, then SIGKILL after 5 s).
- The port is passed as `PORT` and substituted for `{port}` in the command. An app is "running" once its health URL
  answers.
- Dev Launcher only stops processes it started or that you adopted. Anything else on a port needs your confirmation.
- Closing the window keeps the menu-bar app. Quitting stops the apps it started (toggle in the menu), unless the
  background supervisor is installed.

### Stable URLs (hostname proxy)

With the proxy on (default) every app is at `http://<id>.localhost:7777`; `http://localhost:7777` lists them all.
**Settings → Also answer on port 80** removes the `:7777` with a macOS packet-filter redirect (asks for your admin
password, resets on reboot). Remove it by hand with `sudo pfctl -a com.apple/dev-launcher -F all`.

### Start on first visit

Edit an app → **Start on first visit**. Opening its `.localhost` URL starts it and shows a "Starting…" page until it's
ready. Optionally **Stop after N minutes without requests** (only traffic through the proxy counts).

### Secrets

Stored in the macOS Keychain (service `dev-launcher.<appId>`), injected as environment variables at start, redacted
from logs, never displayed. **Import** copies a value from the project's `.env`; the file itself is left unchanged.

### MCP servers

Apps with an MCP server get an MCP row on their card. The panel tests the connection, lists tools, copies ready-made
configs for Claude Desktop and Claude Code, and compares them with what's in your Claude config files.

### CLI

**Settings → Command line → Install dl** links `~/.local/bin/dl`. It needs `node` on your PATH.

```sh
dl list                    dl status myapp --json
dl start myapp             dl start work          # a group
dl stop all                dl restart myapp
dl logs myapp -f           dl port myapp 3005
dl open myapp              dl supervisor
```

It talks to the app over a Unix socket (`~/Library/Application Support/Dev Launcher/dl.sock`, mode 0600; no TCP).
`--launch` starts the app first if needed, `--json` is for scripts.

### URL scheme

`devlauncher://start/<app-or-group>`, also `stop`, `restart`, `toggle`, `open` and `show[/<app>]`.

### Background supervisor

**Settings → Background → Install…** moves your apps, the proxy and the CLI socket into a per-user LaunchAgent
(no admin rights). They keep running when Dev Launcher quits or crashes, and start at login. **Uninstall…** moves
everything back. Its log is `~/Library/Application Support/Dev Launcher/logs/supervisor.log`.

## Security model

- Everything listens on `127.0.0.1` only. The proxy rejects requests whose `Host` isn't a `localhost` name
  (DNS-rebinding guard).
- The control socket is a Unix socket readable only by your user.
- Secrets live in the Keychain and are passed to `security` over stdin, never as command-line arguments. Logs and the
  registry never contain them.
- Dev Launcher never edits your projects. Changes to Claude config files are shown as a diff, backed up, and applied
  only after you confirm.

## Uninstall

1. If you installed the background supervisor: **Settings → Background → Uninstall…** (or, by hand:
   `launchctl bootout gui/$(id -u)/com.devlauncher.supervisor && rm ~/Library/LaunchAgents/com.devlauncher.supervisor.plist`).
2. Quit Dev Launcher and move it to the Trash.
3. Optional: `rm -rf ~/Library/Application\ Support/Dev\ Launcher ~/.local/bin/dl`, and delete the
   `dev-launcher.*` items in Keychain Access.

## Build from source

```sh
git clone https://github.com/<you>/devlauncher.git && cd devlauncher
npm install
npm run dev          # run with hot reload
npm test             # unit + integration tests (spawn real tiny servers on 127.0.0.1)
npm run typecheck
npm run dist         # → dist/Dev-Launcher-<version>-arm64.dmg and -mac.zip (ad-hoc signed)
npm run dist:dir     # just the .app, faster
```

`DL_KEYCHAIN_TEST=1 npm test` also round-trips a throwaway item in your real Keychain.
In development you can seed your own projects by creating `seed/apps.seed.json` (git-ignored; same format as
`apps.example.json`).

Project layout:

| Path | What |
|---|---|
| `src/core/` | Everything that manages apps: processes, ports, registry, logs, proxy, MCP, secrets, control socket. No Electron imports, so the same code runs in the app and in the supervisor. |
| `src/main/` | Electron host: window, menu-bar menu, dialogs, supervisor install. |
| `src/renderer/` | React UI. |
| `src/supervisor/` | LaunchAgent entry point (bundled to `out/supervisor/index.js`). |
| `src/cli/` | The `dl` command. |
| `scripts/` | Icon artwork (`icons.svg.cjs`) and renderer (`npm run icons`). |
| `tests/` | Vitest suites. |

Development aids (inactive in packaged builds): `DL_USER_DATA=<dir>` runs a second copy on its own data folder;
`DL_SCREENSHOT=<png> DL_DEV_COMMANDS='[…]'` runs scripted steps and captures the window.

## Known limitations

- Apple Silicon only, and not notarized: the first launch needs **Open Anyway** (see Install). macOS may also refuse
  **Launch at login** for an app without a Developer ID; Dev Launcher tells you, and you can add it in
  System Settings → General → Login Items.
- The `dl` CLI needs `node` on your PATH.
- Dev Launcher passes the port and points the proxy at `127.0.0.1`, but it can't change which interface an app itself
  binds to. If a project listens on all interfaces, fix that in the project.
- Port-80 mode resets after a reboot (toggle it again).
- If you move the app after installing the background supervisor, reinstall the supervisor (Settings shows a warning).
- No auto-update yet.
- The app icon is a flat image, without the layered Liquid Glass effects of icons made in Icon Composer.
