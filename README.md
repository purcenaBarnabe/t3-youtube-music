# YouTube Music for T3

Standalone YouTube Music sidebar mini-player for T3 Code (Beta). It is built
from the installed app's web assets into the ignored `dist/` directory; the
official T3 app bundle, updater and settings are never modified.

## What is included

- `scripts/build.mjs` — reproducible Node build. Reads only
  `apps/server/dist/client` from the installed T3 `app.asar` (packed and
  unpacked assets), copies it to `dist/`, and injects `music/widget.css`,
  `music/config.js` and `music/widget.js` into `dist/index.html`.
- `src/widget/` — sidebar mini-player matching the runelay/r-code
  `SpotifyMiniPlayer` layout: slim "Open YouTube Music" row, artwork,
  title/artist, previous / play-pause / next, and a thin progress bar. It
  mounts directly above T3's `[data-slot="sidebar-footer"]` element, watches
  for React remounts, follows T3 sidebar theme variables, and polls the local
  bridge.
- `src/bridge/` — loopback-only Node helper (`127.0.0.1`, default port
  `47823`). On macOS it defaults to the personal Chrome driver: it controls the
  YouTube Music tab in your own Google Chrome (`Default` profile by default)
  through AppleScript (`osascript`), reading player state and clicking playback
  controls without copying cookies. On non-macOS, or with
  `T3_MUSIC_DRIVER=isolated`, it controls a separate headed persistent Chrome
  profile with `playwright-core` (pipe transport, managed by Playwright) and
  only navigates to `https://music.youtube.com/`. Both drivers wait for the
  widget's first command before opening or activating a tab or window and
  reconnect after it is closed; in personal mode, `/state` polls still query
  Google Chrome via AppleScript to discover an existing YouTube Music tab
  (which can trigger the macOS Automation prompt and may launch Chrome if it
  is not running).
- `src/shared/config.mjs` — per-install random secret stored at
  `~/.config/t3-music/bridge.json` (mode `600`). `dist/music/config.js` is
  generated from it and stays ignored with `dist/`.

## Requirements

- Node.js >= 20
- Google Chrome (stable channel by default)
- T3 Code (Beta) installed at `/Applications/T3 Code (Beta).app`
- macOS for the default personal Chrome driver (AppleScript); other platforms
  default to the isolated Playwright driver

## Build

```sh
npm ci
npm run build
```

By default the build reads
`/Applications/T3 Code (Beta).app/Contents/Resources/app.asar`, extracts into
`dist/`, and creates `~/.config/t3-music/bridge.json` if it does not exist.
Overrides: `--asar <path>`, `--out <dir>`, `--config-dir <dir>`, or env
`T3_MUSIC_ASAR`, `T3_MUSIC_CONFIG_DIR`, `T3_MUSIC_PORT` (port is only used
when creating the config). Rebuilding after a T3 update refreshes `dist/` while
keeping the same per-install secret.

An existing `--out` directory is replaced only when it is a previous
t3-music build containing the `music/config.js` marker. Symlinks, files, and
other existing directories are refused before anything is deleted; new output
paths are created normally.

The build never writes to the installed application or changes launch
services.

## Run the bridge

```sh
npm run bridge
```

The helper listens on `http://127.0.0.1:47823` and does not open a YouTube
Music tab (or launch its isolated Chrome window) until the widget sends `open`.
In personal mode, `/state` polls query Google Chrome through AppleScript to
discover an existing YouTube Music tab, so the first poll can show the macOS
Automation prompt and macOS may launch Chrome for that query if it is not
already running. Driver selection:

- On macOS, the default is the personal Chrome driver
  (`T3_MUSIC_DRIVER=personal` forces it on any platform).
- `T3_MUSIC_DRIVER=isolated` selects the isolated Playwright driver (the
  default on non-macOS).

### Personal Chrome mode (default on macOS)

On `open`, the bridge looks for an existing Google Chrome tab whose URL starts
with `https://music.youtube.com/` and brings it to the front. `/state` polls
also query Google Chrome through AppleScript to discover an existing YouTube
Music tab and read its state without opening or activating it. If there is no
such tab when `open` runs, it runs:

```sh
open -na "Google Chrome" --args --profile-directory=Default https://music.youtube.com/
```

It then reads player state and clicks the previous / play-pause / next
controls by executing JavaScript in that tab through AppleScript. Because it
uses the tab's existing personal Google Chrome session, there is no separate
sign-in step. It never copies cookies, never closes Chrome windows or tabs,
and never quits Chrome. Opening again while the tab is tracked brings it to
the front instead of opening another tab. If the tab is closed manually, the
bridge returns to the closed row and finds or opens a tab again on the next
`open` or playback command.

One-time setup in your personal Chrome profile:

1. Allow macOS Automation permission when macOS prompts that the bridge's
   process wants to control Google Chrome. You can review it later in System
   Settings > Privacy & Security > Automation.
2. In the personal Google Chrome profile window, enable
   View > Developer > Allow JavaScript from Apple Events. This setting is per
   Chrome profile and is off by default; the bridge needs it to read state and
   click controls. Turn it off from the same menu when you no longer want to
   allow it.

When the setting is off, the widget shows
`Allow JS from Apple Events — Retry`. Enable the menu item and click Retry; the
bridge keeps tracking the existing tab, so it does not open a second tab. If
Chrome fails to open, the bridge logs a sanitized single-line error for
launchd and the widget shows a short retry row
(`Could not open YouTube Music — Retry`) instead of silently returning to the
open row.

Profile override: `T3_MUSIC_CHROME_PROFILE_DIR` selects another Google Chrome
profile directory name (default `Default`).

### Isolated Playwright mode

Use this on non-macOS, or on macOS with `T3_MUSIC_DRIVER=isolated`. The helper
controls a separate headed persistent Chrome profile at
`~/.local/share/t3-music/chrome-profile` with `playwright-core` and opens
`music.youtube.com` in a separate headed window. Opening again while that
window is already running brings it to the front instead of relaunching it.
The window is restricted to `https://music.youtube.com` navigations; popups
and extra pages are closed and downloads are disabled. Overrides:
`T3_MUSIC_PROFILE_DIR`, `T3_MUSIC_CHROME_CHANNEL`,
`T3_MUSIC_CHROME_EXECUTABLE`.

#### Manual sign-in (isolated mode)

The bridge-controlled Chrome window is strictly restricted to automated
`https://music.youtube.com` navigations: it blocks other navigations (including
`accounts.google.com`) and closes popups, so Google sign-in cannot be completed
while the bridge is driving that browser. Standard YouTube Music playback works
signed out. To use your signed-in library or playlists, sign in manually in
normal Google Chrome on the same dedicated profile while the bridge is stopped:

1. Stop the bridge: press Ctrl-C in the `npm run bridge` terminal, or run
   `launchctl bootout gui/$(id -u)/com.t3music.bridge` if the launchd service is
   installed. Confirm its YouTube Music Chrome window has closed.
2. Launch normal Google Chrome using the dedicated bridge profile directory
   (not your personal Chrome profile):

   ```sh
   open -na "Google Chrome" --args \
     --user-data-dir="$HOME/.local/share/t3-music/chrome-profile"
   ```

   If `T3_MUSIC_PROFILE_DIR` is set, use that directory in place of
   `~/.local/share/t3-music/chrome-profile`.

3. In that Chrome window, open `https://music.youtube.com/` and complete the
   normal Google sign-in flow (including any 2FA prompts) yourself.
4. Quit Chrome completely with Cmd-Q so the dedicated profile is flushed and
   unlocked.
5. Start the bridge again (`npm run bridge` or launchd) and open YouTube Music
   from the T3 sidebar. The bridge reuses the same dedicated profile and keeps
   the signed-in session, while automated navigation remains restricted to
   `https://music.youtube.com`.

To sign out, stop the bridge, repeat steps 2-4 on the dedicated profile and
sign out, or delete that profile directory after stopping the bridge.

## Local launchd setup (optional)

Create logs and a plist (replace the absolute repo path and Node path if
needed):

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

The setup above is documentation only; this repository does not install the
service. In personal mode the bridge does not open or activate a YouTube Music
tab until the widget sends `open`, but `/state` polls query Google Chrome via
AppleScript to discover an existing YouTube Music tab and read its state; the
first poll can show the macOS Automation prompt, and macOS may launch Chrome
for that query if it is not already running. In isolated mode the bridge only
starts its separate headed Chrome window after the first command.

## Rollback

```sh
launchctl bootout gui/$(id -u)/com.t3music.bridge 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.t3music.bridge.plist
rm -rf dist
# Optional: remove this tool's local config, secret and isolated Chrome profile
rm -rf ~/.config/t3-music ~/.local/share/t3-music
```

If a custom frontend activation was installed separately, restore T3's
original frontend serving; the official T3 app bundle and updater were never
altered. Quit any manually started bridge process (`npm run bridge`). Personal
mode does not create or modify a Chrome profile; removing
`~/.local/share/t3-music` only removes the isolated Playwright profile.

## Security model

- Bridge binds only `127.0.0.1` and rejects any `Host` other than
  `127.0.0.1:<port>`.
- Requests require an allowed `Origin` (`t3code://app`, `t3code-dev://app`, or a
  loopback http/https origin) **and** the per-install random
  `X-T3-Music-Secret` header (constant-time compare). Packaged T3 strips the
  `Origin` header from main-window loopback requests, so a missing `Origin` is
  accepted with a fixed `Access-Control-Allow-Origin: t3code://app`; the exact
  `Host` and secret header are still mandatory for every `/state` and
  `/command` request. Explicit `Origin: null`, empty, or untrusted origins are
  rejected with 403. CORS never uses `*` or credentials.
- Only `GET /state` and `POST /command` exist. Commands are the fixed enum
  `open | previous | playpause | next`; JSON bodies are strictly one key,
  `application/json`, max 1 KiB, no query strings or arbitrary URLs/JS API.
- Artwork URLs are restricted at both the bridge and the renderer to expected
  Google/YouTube CDN hosts (`lh1`-`lh6`/`yt3.googleusercontent.com`,
  `yt3.ggpht.com`, `i.ytimg.com`, `img.youtube.com`) over HTTPS with no
  userinfo; other URLs fall back to the local glyph instead of being fetched by
  T3's privileged renderer.
- In personal mode the bridge uses `osascript` with static AppleScript programs
  (`on run argv`), passing window/tab IDs, JavaScript and the URL prefix as
  arguments rather than interpolating them into script source. It only reads
  player state and clicks the known playback controls in a `music.youtube.com`
  tab; it never closes tabs or windows, never quits Chrome, never copies
  cookies and never reads Chrome profile files. JavaScript execution in the tab
  requires the user to enable
  View > Developer > Allow JavaScript from Apple Events in that profile.
- In isolated mode the Chrome window is restricted to
  `https://music.youtube.com` navigations; popups/extra pages are closed and
  downloads are disabled. Use the manual sign-in steps above for a signed-in
  session.
- The widget only mounts above T3's sidebar footer and talks to the loopback
  bridge. In personal mode the bridge controls only a `music.youtube.com` tab
  in the user's Google Chrome profile; in isolated mode the music browser is a
  separate Chrome profile with no T3 cookies or privileged T3 content.

## Tests

```sh
npm test
```

Tests cover the real installed `app.asar` build (when present), synthetic
asar extraction/only-web-dist/secret reuse, safe output rejection of unknown
directories and symlinks with prior-build marker rebuilds, widget
mount/remount/theme/controls/progress/artwork allowlist/fallback/error retry,
bridge host/origin/secret/command validation including stripped-Origin T3
requests and preflight, lazy launch/reconnect, sanitized launch error recovery
including setup `userMessage` errors, tab discovery/closed-state semantics,
bring-to-front, YouTube Music DOM extraction/artwork allowlist/controls,
Chrome driver launch/routing behavior, personal Chrome driver AppleScript/argv
handling, tab discovery/activation, click and keyboard fallback controls,
setup error mapping/retry, and driver selection. Unit tests use injected fakes
and never run real AppleScript or Chrome.
