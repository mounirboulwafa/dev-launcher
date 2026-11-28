<p align="center">
  <img src="docs/icon-256.png" width="128" height="128" alt="Dev Launcher icon">
</p>

<h1 align="center">Dev Launcher</h1>

<p align="center">
  <b>One menu-bar app for all your local dev servers and MCP servers.</b><br>
  Start, stop and watch every project, get stable <code>.localhost</code> URLs, keep secrets in the Keychain,<br>
  and let apps start themselves the moment you open them.
</p>

<p align="center">
  <a href="https://github.com/mounirboulwafa/dev-launcher/releases/latest"><img alt="Download for macOS" src="https://img.shields.io/badge/Download-macOS%20(Apple%20Silicon)-2F5BF0?style=for-the-badge&logo=apple&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://github.com/mounirboulwafa/dev-launcher/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/mounirboulwafa/dev-launcher?label=release&color=2F5BF0"></a>
  <img alt="macOS 13+" src="https://img.shields.io/badge/macOS-13%2B-black?logo=apple">
  <a href="https://github.com/mounirboulwafa/dev-launcher/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/mounirboulwafa/dev-launcher/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Local only" src="https://img.shields.io/badge/network-127.0.0.1%20only-30D158">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshot-light.png">
    <img src="docs/screenshot-dark.png" width="900" alt="The Dev Launcher window: four local apps, three running, with live logs for the API server">
  </picture>
</p>

---

## Why

Working on several local projects usually means a terminal tab per server, ports you can't remember,
`EADDRINUSE` every other day, API keys pasted into `.env` files, and Claude MCP configs that quietly drift
away from where your servers really are.

Dev Launcher puts all of it in one place, in your menu bar. It never touches your projects' code, it never
listens on anything but `127.0.0.1`, and there's no account and no telemetry.

## Lives in your menu bar

<img src="docs/menu.png" width="320" align="right" alt="The Dev Launcher menu-bar menu: each app with its status, port, CPU and memory, groups, and quick actions">

Everything you need day to day is one click away, without opening a window:

- Every app with a status light, its port, CPU and memory
- Click an app to start or stop it; **App Actions** for restart, open in browser, copy URL
- Groups, **Start All** and **Stop All**
- The icon's light fills in while anything is running, with a count next to it
- **⌃⌥Space** opens this menu from anywhere

The window is there when you want more: logs, settings, MCP tools and adding apps.

<br clear="right">

## Features

|  |  |
|---|---|
| **Menu bar first** | Every app with a status light, CPU and memory. Start, stop, restart, open or copy its URL without opening a window. ⌃⌥Space opens the menu from anywhere. |
| **Drop a folder to add an app** | Detects the package manager, framework, start command, port flag, icon, `.env` keys and MCP server, and shows you what it found before saving. Works with anything you can start from a terminal. |
| **Ports that don't fight** | Preferred port with automatic fallback, "Find free", and a clear view of what's holding a port. Nothing is ever killed without your confirmation. Servers you started in a terminal can be adopted. |
| **Stable URLs** | `http://myapp.localhost:7777` always reaches the app, whatever port it ended up on. Optional port 80 for plain `http://myapp.localhost`. |
| **Start on first visit** | Open an app's `.localhost` URL and it starts; a "Starting…" page waits for it. Optionally stop it again after N idle minutes. |
| **Logs** | Live and searchable, with ANSI colours, an errors-only filter and clickable links. Saved to disk with rotation, secrets redacted. |
| **Secrets in the Keychain** | API keys are injected as environment variables at start, never written to a config file, never shown on screen. |
| **MCP aware** | Test an app's MCP server, see its tools, copy ready-made configs for Claude Desktop and Claude Code, and get told when those configs drift. Fixes show a diff and back up the file first. |
| **Groups** | Start a set of apps in order, each waiting until the previous one is healthy. |
| **Background supervisor** | Optional. A per-user LaunchAgent keeps your apps running when Dev Launcher is closed and brings them back at login. |
| **CLI and links** | `dl start api`, `dl logs api -f`, and `devlauncher://start/api` for Shortcuts, Raycast or scripts. |

## Install

**Requirements:** an Apple Silicon Mac with macOS 13 or later. Your projects' own tools (Node, npm, pnpm, bun,
Python…) installed the way you use them in Terminal; Dev Launcher runs commands through your login shell.

1. Download the latest **`Dev-Launcher-…-arm64.dmg`** from
   [Releases](https://github.com/mounirboulwafa/dev-launcher/releases/latest), open it and drag
   **Dev Launcher** to Applications.
2. **First launch.** The app isn't notarized by Apple yet, so macOS blocks it the first time. Open it once,
   then go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
   <br>Or from Terminal: `xattr -dr com.apple.quarantine "/Applications/Dev Launcher.app"`
3. Drop a project folder onto the window. That's it.

## Quick start

```text
1. Drop ~/code/my-api onto the window      → review the detected command and port, Save
2. Click Start                             → the light turns green once the health check passes
3. Open http://my-api.localhost:7777       → always the right port, even after a fallback
4. Settings → Command line → Install dl    → dl status, dl logs my-api -f
```

## How it works

- **Running apps.** Commands run as `zsh -lc "<command>"` in the project folder, in their own process group,
  so your login-shell PATH works, and **Stop** ends the whole process tree (SIGTERM, then SIGKILL after
  5 s). The port is passed as `PORT` and substituted for `{port}` in the command. An app counts as running
  once its health URL answers.
- **Ownership.** Dev Launcher only stops processes it started or that you explicitly adopted. Anything else
  holding a port is shown to you, and needs a confirmation before it's touched.
- **Stable URLs.** A small proxy on `127.0.0.1:7777` routes `<app>.localhost` to the app's current port and
  rewrites `Host`/`Origin` so dev servers with host checks still work. It rejects any non-localhost `Host`
  (DNS-rebinding guard). WebSockets and hot reload pass through.
  <br>**Settings → Also answer on port 80** adds a macOS packet-filter redirect (asks for your admin
  password, resets on reboot). Remove it by hand with `sudo pfctl -a com.apple/dev-launcher -F all`.
- **Secrets.** Stored in the macOS Keychain under `dev-launcher.<app>`, passed to `security` over stdin
  (never as arguments), injected only into the app's process, and redacted from every log.
- **MCP.** Connection tests use the official MCP SDK. Claude config files are only read, unless you click
  Fix/Add, review the diff and confirm; a backup is written first.
- **Background supervisor.** **Settings → Background → Install…** moves the app manager into a per-user
  LaunchAgent that runs Dev Launcher's own binary. No admin rights. **Uninstall…** moves everything back.
- **Control socket.** The CLI and the supervisor talk over a Unix socket only your user can open; there is
  no TCP control port.

Every field an app can have is documented in [`apps.example.json`](apps.example.json).

## CLI

**Settings → Command line → Install dl** creates `~/.local/bin/dl` (needs `node` on your PATH).

```sh
dl list                     # every app and its state
dl start api                # waits until it's healthy; also: stop, restart, open
dl start work               # a group
dl stop all
dl logs api -f              # follow logs
dl port api 3005            # change the preferred port
dl status api --json        # for scripts (exit code 2 when not running)
dl supervisor               # which mode is active
```

`--launch` opens Dev Launcher first if it isn't running.

**Links:** `devlauncher://start/<app-or-group>`, plus `stop`, `restart`, `toggle`, `open` and `show[/<app>]`.

## FAQ

**Does it work with Next.js / Vite / Rails / Django / Go / …?**
Yes. Anything you can start with a command in a folder. Frameworks that take a port flag get it through
`{port}`; everything else gets `PORT`.

**Will it change my projects?**
No. It never edits project files. If a project listens on all network interfaces, Dev Launcher can't change
that for you; fix it in the project (`listen(port, '127.0.0.1')`).

**What happens to my apps when I quit?**
Apps Dev Launcher started are stopped (you can turn that off in the menu). With the background supervisor
installed, they keep running instead.

**Does it phone home?**
No. No telemetry, no update checks, no account. The only connections it makes are to your own apps on
`127.0.0.1`.

## Uninstall

1. If you installed the background supervisor: **Settings → Background → Uninstall…**
   (by hand: `launchctl bootout gui/$(id -u)/com.devlauncher.supervisor && rm ~/Library/LaunchAgents/com.devlauncher.supervisor.plist`).
2. Quit Dev Launcher and move it to the Trash.
3. Optional clean-up: `rm -rf ~/Library/Application\ Support/Dev\ Launcher ~/.local/bin/dl`, and delete the
   `dev-launcher.*` items in Keychain Access.

## Build from source

```sh
git clone https://github.com/mounirboulwafa/dev-launcher.git
cd dev-launcher
npm install
npm run dev          # run with hot reload
npm test             # unit + integration tests (spawn tiny servers on 127.0.0.1)
npm run typecheck
npm run dist         # → dist/Dev-Launcher-<version>-arm64.dmg and -mac.zip
```

`DL_KEYCHAIN_TEST=1 npm test` also round-trips a throwaway item in your real Keychain. In development you can
pre-load your own projects with `seed/apps.seed.json` (git-ignored; same format as `apps.example.json`).

| Path | What's there |
|---|---|
| `src/core/` | The app manager: processes, ports, registry, logs, proxy, MCP, secrets, control socket. No Electron imports, so the same code runs in the app and in the supervisor. |
| `src/main/` | Electron host: window, menu-bar menu, dialogs, supervisor install. |
| `src/renderer/` | React UI. |
| `src/supervisor/` | LaunchAgent entry point. |
| `src/cli/` | The `dl` command. |
| `scripts/` | Icon artwork as SVG and its renderer (`npm run icons`). |
| `tests/` | Vitest suites. |

**Releasing:** `npm version patch && git push --follow-tags`. The
[Release workflow](.github/workflows/release.yml) builds the DMG on a GitHub-hosted Apple Silicon runner and publishes a
GitHub Release with it.

## Known limitations

- Apple Silicon only, and not notarized yet, so the first launch needs **Open Anyway**. macOS may also refuse
  **Launch at login** for a non-notarized app; Dev Launcher tells you, and you can add it under
  System Settings → General → Login Items.
- The `dl` CLI needs `node` on your PATH.
- Port-80 mode resets after a reboot.
- If you move the app after installing the background supervisor, reinstall the supervisor (Settings warns you).
- No auto-update yet.

## Roadmap

- Signed and notarized builds (no Gatekeeper prompt), then auto-update
- Homebrew: `brew install --cask dev-launcher`
- Universal build for Intel Macs

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck && npm test` before opening a PR, and keep
`src/core/` free of Electron imports.

## License

[MIT](LICENSE) © 2026 Mounir Boulwafa
