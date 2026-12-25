# YouTube Music for T3 Code

A YouTube Music mini-player for T3 Code's sidebar. It mounts above the sidebar footer and shows the current track's artwork, title, artist, progress, and previous / play-pause / next controls, without replacing T3 Code or maintaining a fork.

On macOS it controls a YouTube Music tab in your own Google Chrome profile through AppleScript, so it uses the session you are already signed in to — no separate login and no cookies copied. An isolated Playwright Chrome mode is also included for non-macOS or as a fallback.

> Unofficial community project. Not affiliated with T3 Tools Inc. or Google/YouTube. The sidebar layout is inspired by [runelay/r-code](https://github.com/runelay/r-code)'s Spotify mini-player.

## How it works

- `scripts/build.mjs` copies only T3 Code's web client out of the installed `app.asar` into the git-ignored `dist/` folder and injects the widget files (`music/widget.css`, `music/config.js`, `music/widget.js`) into `dist/index.html`. The installed app, updater and settings are never modified.
- `src/widget/` docks the mini-player and T3's sidebar footer actions (Settings, Pull requests, Issues, Usage and the update button) in a floating card at the bottom-right corner of the app when there is room beside the chat composer, 280px wide like the thread details panel and 112px tall like the empty composer, with its bottom edge lined up with the composer when the composer sits near the bottom of the window, shrinking the card down to 240px wide as space gets tighter, and otherwise (narrow windows and T3's mobile sheet below 768px) places them at the bottom of T3's left sidebar like T3's own footer. It follows the sidebar theme variables, survives React remounts, reverses the action order so the update action (when present) comes first, spreads the actions evenly across the floating card, and polls the local bridge. The progress bar advances locally between polls, and hovering it shows a thumb and a `current / total` time tooltip.
- `src/bridge/` is a loopback-only Node helper (`127.0.0.1`, default port `47823`) guarded by a per-install secret stored at `~/.config/t3-music/bridge.json` (mode `600`). It reads player state and clicks the known playback controls. The widget only talks to this local bridge.

## Requirements

- macOS for the default personal Chrome driver (AppleScript). Other platforms default to the isolated Playwright driver.
- Node.js 20 or later (CI runs Node 22).
- Google Chrome (stable channel by default).
- T3 Code (Beta) installed at `/Applications/T3 Code (Beta).app`.

## Quick start

```sh
npm ci
npm run build
npm run bridge
```

On macOS, complete the two one-time Chrome/automation steps in [Personal Chrome mode](#personal-chrome-mode-default-on-macos) below, then point T3 at the build output:

1. Open **View → Use Custom Frontend…** in T3 Code.
2. Paste the absolute path to this repository's `dist` folder (for example `/Users/you/t3-youtube-music/dist`).
3. Choose **Trust and Use**. T3 reloads; the **Open YouTube Music** row appears above the sidebar footer.

Clicking **Open YouTube Music** finds an existing `music.youtube.com` tab in Google Chrome and brings it to the front, or opens one in your `Default` Chrome profile. Closing that tab returns the widget to the **Open YouTube Music** row. The widget and T3's sidebar action icons live together in a dock that floats at the bottom-right corner of the app when there is room beside the chat composer, shrinks down to 240px wide as space gets tighter, and otherwise (narrow windows, and T3's mobile sheet below 768px) sits at the bottom of T3's left sidebar like T3's own footer. In the floating card the actions spread evenly across the card (flex `space-between`), left to right: the update action as a single icon when an update is available, then Usage, Issues, Pull requests and Settings. T3's provider update notice ("Updating Codex") shows as a slim status line above the actions that smoothly expands in and collapses out.

## Keeping up with T3 Code updates

T3 Code keeps updating normally. This project does not fork T3 Code and does not touch its app bundle or updater, so new T3 Code releases install through the usual update flow.

The custom frontend in `dist/` is a snapshot of the T3 web client from the installed app plus the injected widget files. When T3 Code updates, the desktop app and server are new, while `dist/` stays on the previous web client until you rebuild it:

```sh
npm run build
```

`npm run build` re-extracts the web client from the updated `app.asar` and keeps the same bridge port and secret. T3's desktop app watches the build folder and reloads the window when the new `dist/index.html` lands. Rebuilding after a T3 Code update is optional for the player to keep working, but recommended so the rest of the UI matches the installed release.

To rebuild automatically right after a T3 Code update finishes, install the optional launchd agent described in [Rebuild dist automatically after T3 Code updates](#rebuild-dist-automatically-after-t3-code-updates). It watches the installed `app.asar` (and its Resources folder), rebuilds `dist/` when the app changes, and T3 reloads the window.

The bridge and widget are decoupled from T3's server and talk only over the loopback API. If a future T3 release changes the sidebar DOM after `[data-slot="sidebar-footer"]`, the dock and mount selectors in `src/widget/widget.js` and `src/widget/widget.css` may need an update; YouTube Music DOM changes are handled by the selector lists in `src/bridge/youtube-music.mjs`.

### Rebuild dist automatically after T3 Code updates

`scripts/rebuild-on-update.mjs` compares the SHA-256 of the installed `app.asar` with the last build recorded in `.dist-stamp.json` (next to `dist/`). When they differ, or when `dist/` or the stamp is missing, it rebuilds `dist/` and writes a fresh stamp; otherwise it exits without touching the build. Run it manually with:

```sh
npm run rebuild-on-update
npm run rebuild-on-update -- --force
```

The included launchd template [`launchd/com.t3music.rebuild.plist`](launchd/com.t3music.rebuild.plist) runs it whenever the installed T3 Code app changes (`WatchPaths` on `app.asar`, `Contents/Resources`, and the app bundle) and at login. Copy it, replace the repository path and log path, then load it:

```sh
mkdir -p ~/Library/Logs/t3-music
cp launchd/com.t3music.rebuild.plist ~/Library/LaunchAgents/com.t3music.rebuild.plist
# Edit ~/Library/LaunchAgents/com.t3music.rebuild.plist first:
#   /ABSOLUTE/PATH/TO/t3-youtube-music -> absolute path to this checkout
#   /Users/YOU                          -> your home directory
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3music.rebuild.plist
launchctl print gui/$(id -u)/com.t3music.rebuild
```

If `node` is not in the plist's `PATH` (for example with nvm), replace `<string>node</string>` in `ProgramArguments` with the absolute path from `which node`. Logs go to `~/Library/Logs/t3-music/rebuild.out.log` and `rebuild.err.log`; trigger a run by hand with `launchctl kickstart -k gui/$(id -u)/com.t3music.rebuild`. The first run builds once; later triggers are no-ops until the installed `app.asar` actually changes. After T3 Code updates and restarts, the watch fires within seconds, `dist/` is rebuilt with the new web client, and T3 reloads the window when the new `dist/index.html` lands.

## Personal Chrome mode (default on macOS)

On `open`, the bridge looks for an existing Google Chrome tab whose URL starts with `https://music.youtube.com/` and brings it to the front. If none exists, it runs:

```sh
open -na "Google Chrome" --args --profile-directory=Default https://music.youtube.com/
```

It then reads player state and clicks the previous / play-pause / next controls by executing JavaScript in that tab through AppleScript. It uses the tab's existing signed-in session, never copies cookies, never reads Chrome profile files, never closes Chrome windows or tabs, and never quits Chrome.

One-time setup in your personal Chrome profile window:

1. Allow macOS Automation permission when macOS prompts that the bridge's process wants to control Google Chrome. Review it later in **System Settings → Privacy & Security → Automation**.
2. Enable **View → Developer → Allow JavaScript from Apple Events** in Chrome. This setting is off by default and is per Chrome profile; the bridge needs it to read state and click controls. You can turn it off from the same menu at any time.

If that menu option is off, the widget shows **Allow JS from Apple Events — Retry**. Enable the menu item and click Retry; the bridge keeps tracking the existing tab and does not open a second one. If Chrome cannot be opened, the bridge logs a sanitized single-line error and the widget shows a short retry row.

Notes:

- `/state` polls query Google Chrome through AppleScript to discover an existing YouTube Music tab and read its state without opening or activating it. The first poll can show the macOS Automation prompt, and macOS may launch Chrome for that query if it is not already running.
- Opening again while the tab is tracked brings it to the front instead of opening another tab.
- Closing the tab returns the widget to the closed row; the next `open` or playback command finds or opens a tab again.
- `T3_MUSIC_CHROME_PROFILE_DIR` selects another Chrome profile directory name for new tabs (default `Default`).

## Isolated Playwright mode

Use this on non-macOS, or on macOS with `T3_MUSIC_DRIVER=isolated`. The bridge controls a separate headed persistent Chrome profile at `~/.local/share/t3-music/chrome-profile` with `playwright-core` and opens `music.youtube.com` in a separate window. Opening again while that window is running brings it to the front. The window is restricted to `https://music.youtube.com` navigations; popups and extra pages are closed and downloads are disabled.

Overrides: `T3_MUSIC_PROFILE_DIR`, `T3_MUSIC_CHROME_CHANNEL`, `T3_MUSIC_CHROME_EXECUTABLE`.

### Manual sign-in (isolated mode)

The bridge-controlled Chrome window blocks other navigations (including `accounts.google.com`) and closes popups, so Google sign-in cannot be completed while the bridge is driving that browser. Signed-out playback works. To use your library or playlists, sign in manually in normal Chrome on the dedicated profile while the bridge is stopped:

1. Stop the bridge: press Ctrl-C in the `npm run bridge` terminal, or run `launchctl bootout gui/$(id -u)/com.t3music.bridge` if the launchd service is installed. Confirm its YouTube Music Chrome window has closed.
2. Launch normal Google Chrome using the dedicated bridge profile directory (not your personal Chrome profile):

   ```sh
   open -na "Google Chrome" --args \
     --user-data-dir="$HOME/.local/share/t3-music/chrome-profile"
   ```

   If `T3_MUSIC_PROFILE_DIR` is set, use that directory instead.

3. Open `https://music.youtube.com/` in that window and complete the normal Google sign-in flow yourself.
4. Quit Chrome completely with Cmd-Q so the dedicated profile is flushed and unlocked.
5. Start the bridge again and open YouTube Music from the T3 sidebar. The bridge reuses the same profile and keeps the signed-in session.

To sign out, stop the bridge, repeat steps 2–4 on the dedicated profile and sign out, or delete the directory after stopping the bridge.

## Local launchd setup (optional)

Keep the bridge running in the background. Replace the absolute repository path and Node path; this repository does not install the service for you.

```sh
mkdir -p ~/Library/Logs/t3-music
cat > ~/Library/LaunchAgents/com.t3music.bridge.plist <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.t3music.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>/ABSOLUTE/PATH/TO/t3-youtube-music/src/bridge/server.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/ABSOLUTE/PATH/TO/t3-youtube-music</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/t3-music/bridge.out.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/t3-music/bridge.err.log</string>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3music.bridge.plist
launchctl print gui/$(id -u)/com.t3music.bridge
```

## Configuration

| Variable                         | Purpose                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `T3_MUSIC_DRIVER`                | `personal` or `isolated`. Defaults to `personal` on macOS and `isolated` elsewhere.               |
| `T3_MUSIC_CHROME_PROFILE_DIR`    | Chrome profile directory name used when opening a new tab in personal mode (default `Default`).   |
| `T3_MUSIC_PROFILE_DIR`           | Dedicated profile directory for isolated mode (default `~/.local/share/t3-music/chrome-profile`). |
| `T3_MUSIC_CHROME_CHANNEL`        | Playwright Chrome channel for isolated mode (default `chrome`).                                   |
| `T3_MUSIC_CHROME_EXECUTABLE`     | Explicit Chrome executable path for isolated mode.                                                |
| `T3_MUSIC_CONFIG_DIR`            | Directory holding `bridge.json` (default `~/.config/t3-music`).                                   |
| `T3_MUSIC_PORT`                  | Bridge port written when creating a new config (default `47823`).                                 |
| `T3_MUSIC_ASAR` / `T3_CODE_ASAR` | Override the installed `app.asar` path used by `npm run build`.                                   |

The build also accepts `--asar <path>`, `--out <dir>` and `--config-dir <dir>`. An existing `--out` directory is replaced only when it is a previous build containing the `music/config.js` marker; symlinks, files and other directories are refused before anything is deleted.

## Rollback

```sh
launchctl bootout gui/$(id -u)/com.t3music.bridge 2>/dev/null || true
launchctl bootout gui/$(id -u)/com.t3music.rebuild 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.t3music.bridge.plist
rm -f ~/Library/LaunchAgents/com.t3music.rebuild.plist
rm -rf dist .dist-stamp.json
# Optional: remove this tool's local config, secret and isolated Chrome profile
rm -rf ~/.config/t3-music ~/.local/share/t3-music
```

Then choose **View → Restore Bundled Frontend** in T3 Code to clear the saved custom frontend, and disable **View → Developer → Allow JavaScript from Apple Events** in Chrome if you no longer need it. The official T3 app bundle and updater were never altered. Personal mode does not create or modify a Chrome profile; removing `~/.local/share/t3-music` only deletes the isolated Playwright profile.

## Security model

- The bridge binds only `127.0.0.1` and rejects any `Host` other than `127.0.0.1:<port>`.
- Requests require an allowed `Origin` (`t3code://app`, `t3code-dev://app`, or a loopback http/https origin) and the per-install random `X-T3-Music-Secret` header (constant-time compare). Packaged T3 strips `Origin` from main-window loopback requests, so a missing `Origin` is accepted with a fixed `Access-Control-Allow-Origin: t3code://app`; the exact `Host` and secret header are still mandatory. Explicit `Origin: null`, empty or untrusted origins are rejected with 403. CORS never uses `*` or credentials.
- Only `GET /state` and `POST /command` exist. Commands are the fixed enum `open | previous | playpause | next`; JSON bodies are strictly one key, `application/json`, max 1 KiB, with no query strings or arbitrary URLs/JS API.
- Artwork URLs are restricted at both the bridge and the renderer to expected Google/YouTube CDN hosts (`lh1`–`lh6`/`yt3.googleusercontent.com`, `yt3.ggpht.com`, `i.ytimg.com`, `img.youtube.com`) over HTTPS with no userinfo; other URLs fall back to the local glyph.
- In personal mode the bridge runs `osascript` with static AppleScript programs (`on run argv`), passing window/tab IDs, JavaScript and the URL prefix as arguments rather than interpolating them into script source. It only reads player state and clicks the known playback controls in a `music.youtube.com` tab; it never closes tabs or windows, never quits Chrome, never copies cookies and never reads Chrome profile files. JavaScript execution in the tab requires **Allow JavaScript from Apple Events** in that Chrome profile.
- In isolated mode the Chrome window is restricted to `https://music.youtube.com` navigations; popups/extra pages are closed and downloads are disabled.
- The widget only mounts above T3's sidebar footer and talks to the loopback bridge. In personal mode the bridge controls only a `music.youtube.com` tab in your Google Chrome profile; in isolated mode the music browser is a separate Chrome profile with no T3 cookies or privileged T3 content.

## Development

```sh
npm ci
npm run check
```

`npm run check` runs Prettier's format check and the unit tests (`node --test`). Other scripts: `npm run format`, `npm run test`, `npm run build`, `npm run bridge`, `npm run rebuild-on-update`.

```
scripts/build.mjs             extract T3 web client and inject the widget
scripts/rebuild-on-update.mjs rebuild dist/ only when the installed app.asar changed
launchd/                      optional launchd templates (automatic rebuild agent)
src/widget/                   bottom-right dock mini-player (JS + CSS)
src/bridge/personal-chrome-driver.mjs   AppleScript control of Chrome
src/bridge/chrome-driver.mjs  isolated Playwright Chrome driver
src/bridge/bridge.mjs         driver-agnostic state/command orchestration
src/bridge/http-server.mjs    loopback HTTP API (host/origin/secret checks)
src/bridge/youtube-music.mjs  YouTube Music DOM extraction and controls
src/bridge/server.mjs         server entry and driver selection
src/build/                    asar reader and HTML injection helpers
src/shared/                   config, secret and artwork allowlist
test/                         node:test unit tests (injected fakes only)
```

Tests cover the real installed `app.asar` build (when present), synthetic asar extraction and secret reuse, safe output replacement, widget mount/remount/theme/controls/live progress/hover time tooltip/request timeout/artwork allowlist/error retry, bridge host/origin/secret/command validation, YouTube Music DOM extraction and controls, isolated Chrome driver routing, personal Chrome AppleScript argv handling, tab discovery/activation, click and keyboard fallback controls, setup error retry and driver selection. Unit tests never run real AppleScript or Chrome.

## License

[MIT](LICENSE)
