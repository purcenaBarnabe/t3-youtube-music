import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";

import {
  CONTROL_SELECTORS,
  FALLBACK_KEYS,
  MUSIC_URL,
  PLAYBACK_COMMANDS,
  extractStateFromDocument,
} from "./youtube-music.mjs";

const APPLE_SCRIPT_TIMEOUT_MS = 10000;
const OPEN_TIMEOUT_MS = 10000;
const TAB_SEPARATOR = String.fromCharCode(30);

const LIST_TABS_SCRIPT = `-- t3m:list-tabs
on run argv
  set sep to (character id 30)
  set out to ""
  tell application "Google Chrome"
    repeat with w in windows
      set wid to id of w
      repeat with t in tabs of w
        set u to URL of t
        if u starts with (item 1 of argv) then
          set out to out & wid & sep & (id of t) & sep & u & linefeed
        end if
      end repeat
    end repeat
  end tell
  return out
end run`;

const EXECUTE_SCRIPT = `-- t3m:execute-js
on run argv
  set wid to (item 1 of argv) as integer
  set tid to (item 2 of argv) as integer
  set js to item 3 of argv
  tell application "Google Chrome"
    set t to tab id tid of window id wid
    return execute t javascript js
  end tell
end run`;

const ACTIVATE_TAB_SCRIPT = `-- t3m:activate-tab
on run argv
  set wid to (item 1 of argv) as integer
  set tid to (item 2 of argv) as integer
  tell application "Google Chrome"
    set w to window id wid
    set t to tab id tid of w
    set active tab of w to t
    set index of w to 1
    activate
  end tell
end run`;

const STATE_EXPRESSION = `JSON.stringify((${extractStateFromDocument.toString()})(document, window))`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildOpenArgs({
  appName = "Google Chrome",
  profileDirectory = "Default",
  url,
} = {}) {
  return [
    "-na",
    appName,
    "--args",
    `--profile-directory=${profileDirectory}`,
    url,
  ];
}

function errorText(error) {
  const parts = [];
  if (error && typeof error.stderr === "string" && error.stderr.trim()) {
    parts.push(error.stderr.trim());
  }
  if (error && typeof error.message === "string" && error.message.trim()) {
    parts.push(error.message.trim());
  }
  return parts.join("\n");
}

function isJavaScriptDisabledError(error) {
  const stderr =
    error && typeof error.stderr === "string" ? error.stderr.trim() : "";
  const message =
    error && typeof error.message === "string" ? error.message.trim() : "";
  const pattern = /Executing JavaScript through AppleScript is turned off/;
  if (pattern.test(stderr) || pattern.test(message)) return true;
  return stderr.endsWith("(12)") || message.endsWith("(12)");
}

function isTabGoneError(error) {
  const text = errorText(error);
  return (
    /Can['\u2019]t get tab id/i.test(text) ||
    /Can['\u2019]t get window id/i.test(text) ||
    text.includes("(-1728)")
  );
}

function createSetupError(cause) {
  const error = new Error(
    "Google Chrome is not allowing JavaScript from Apple Events. " +
      "Enable View > Developer > Allow JavaScript from Apple Events in Chrome, then retry.",
  );
  error.code = "SETUP_REQUIRED";
  error.userMessage = "Allow JS from Apple Events";
  if (cause) error.cause = cause;
  return error;
}

function parseState(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { phase: "idle", track: null };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to idle below.
  }
  return { phase: "idle", track: null };
}

function buildClickScript(command) {
  return `(() => {
  const selectors = ${JSON.stringify(CONTROL_SELECTORS[command])};
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (!el) continue;
    const target = el.closest("button, tp-yt-paper-icon-button") || el;
    if (typeof target.click === "function") target.click();
    return "clicked";
  }
  return "missing";
})()`;
}

function buildKeyScript(command) {
  const shortcut = FALLBACK_KEYS[command];
  const shiftKey = shortcut.startsWith("Shift+");
  const key = shiftKey ? shortcut.slice("Shift+".length) : shortcut;
  return `(() => {
  const target = document.body || document;
  const init = { key: ${JSON.stringify(key)}, shiftKey: ${shiftKey}, bubbles: true };
  target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  return "key";
})()`;
}

function defaultRunAppleScript(script, args = []) {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-e", script, ...args],
      { timeout: APPLE_SCRIPT_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = typeof stderr === "string" ? stderr : "";
          const detail =
            stderrText.trim() ||
            (typeof stdout === "string" ? stdout.trim() : "") ||
            error.message;
          const wrapped = new Error(`osascript failed: ${detail}`);
          wrapped.stderr = stderrText;
          wrapped.cause = error;
          reject(wrapped);
          return;
        }
        resolve(String(stdout ?? "").trim());
      },
    );
  });
}

function createDefaultOpenUrl({ appName, profileDirectory }) {
  return (url) =>
    new Promise((resolve, reject) => {
      const args = buildOpenArgs({ appName, profileDirectory, url });
      execFile(
        "/usr/bin/open",
        args,
        { timeout: OPEN_TIMEOUT_MS, encoding: "utf8" },
        (error, stdout, stderr) => {
          if (error) {
            const stderrText = typeof stderr === "string" ? stderr : "";
            const detail =
              stderrText.trim() ||
              (typeof stdout === "string" ? stdout.trim() : "") ||
              error.message;
            const wrapped = new Error(
              `Could not open Google Chrome: ${detail}`,
            );
            wrapped.stderr = stderrText;
            wrapped.cause = error;
            reject(wrapped);
            return;
          }
          resolve();
        },
      );
    });
}

export function createPersonalChromeDriver(options = {}) {
  const emitter = new EventEmitter();
  const profileDirectory =
    options.profileDirectory ??
    process.env.T3_MUSIC_CHROME_PROFILE_DIR ??
    "Default";
  const appName = options.appName ?? "Google Chrome";
  const findTimeoutMs = options.findTimeoutMs ?? 15000;
  const findPollMs = options.findPollMs ?? 500;
  const runAppleScript = options.runAppleScript ?? defaultRunAppleScript;
  const openUrl =
    options.openUrl ??
    createDefaultOpenUrl({ appName, profileDirectory });

  let tracked = null;
  let openingPromise = null;

  function clearTracking(expected) {
    if (!tracked) return;
    if (expected && tracked !== expected) return;
    tracked = null;
    emitter.emit("closed");
  }

  function trackTab(tab) {
    tracked = {
      windowId: String(tab.windowId),
      tabId: String(tab.tabId),
    };
    return tracked;
  }

  async function listTabs() {
    const raw = await runAppleScript(LIST_TABS_SCRIPT, [MUSIC_URL]);
    const text = typeof raw === "string" ? raw : "";
    const tabs = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(TAB_SEPARATOR);
      if (parts.length < 3) continue;
      const [windowId, tabId, ...urlParts] = parts;
      const url = urlParts.join(TAB_SEPARATOR);
      if (!windowId || !tabId) continue;
      if (!url.startsWith(MUSIC_URL)) continue;
      tabs.push({ windowId, tabId, url });
    }
    return tabs;
  }

  async function resolveExistingTab() {
    const current = tracked;
    const tabs = await listTabs();
    let match = null;
    if (current) {
      match =
        tabs.find(
          (tab) =>
            tab.windowId === current.windowId && tab.tabId === current.tabId,
        ) ?? null;
    }
    if (!match) match = tabs[0] ?? null;
    if (!match && tracked) clearTracking(current);
    return match;
  }

  async function executeJs(tab, js) {
    let raw;
    try {
      raw = await runAppleScript(EXECUTE_SCRIPT, [
        tab.windowId,
        tab.tabId,
        js,
      ]);
    } catch (error) {
      if (isJavaScriptDisabledError(error)) throw createSetupError(error);
      if (isTabGoneError(error)) {
        const gone = new Error("YouTube Music tab is no longer open");
        gone.code = "TAB_GONE";
        gone.cause = error;
        throw gone;
      }
      throw error;
    }
    if (raw === null || raw === undefined) return "";
    return String(raw).trim();
  }

  async function activateTab(tab) {
    await runAppleScript(ACTIVATE_TAB_SCRIPT, [tab.windowId, tab.tabId]);
  }

  async function waitForTab() {
    const deadline = Date.now() + findTimeoutMs;
    for (;;) {
      const tabs = await listTabs();
      if (tabs.length > 0) return tabs[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await delay(Math.max(0, Math.min(findPollMs, remaining)));
    }
  }

  async function doOpen() {
    let tab = await resolveExistingTab();
    if (!tab) {
      await openUrl(MUSIC_URL);
      tab = await waitForTab();
    }
    if (!tab) {
      throw new Error("Could not find the YouTube Music tab in Google Chrome");
    }
    const current = trackTab(tab);
    try {
      await executeJs(current, STATE_EXPRESSION);
    } catch (error) {
      if (error && error.code === "TAB_GONE") {
        clearTracking(current);
        throw new Error("YouTube Music tab closed while opening");
      }
      throw error;
    }
    await activateTab(current);
  }

  async function open() {
    if (openingPromise) return openingPromise;
    openingPromise = doOpen().finally(() => {
      openingPromise = null;
    });
    return openingPromise;
  }

  async function readState() {
    if (!tracked) {
      const tab = await resolveExistingTab();
      if (!tab) return { phase: "closed", track: null };
      trackTab(tab);
    }
    const current = tracked;
    try {
      const raw = await executeJs(current, STATE_EXPRESSION);
      return parseState(raw);
    } catch (error) {
      if (error && error.code === "TAB_GONE") {
        clearTracking(current);
        return { phase: "closed", track: null };
      }
      throw error;
    }
  }

  async function bringToFront() {
    if (!tracked) return;
    const current = tracked;
    const tabs = await listTabs();
    const stillThere = tabs.some(
      (tab) =>
        tab.windowId === current.windowId && tab.tabId === current.tabId,
    );
    if (!stillThere) {
      clearTracking(current);
      return;
    }
    try {
      await activateTab(current);
    } catch (error) {
      if (isTabGoneError(error)) {
        clearTracking(current);
        return;
      }
      throw error;
    }
  }

  async function command(name) {
    if (!PLAYBACK_COMMANDS.includes(name)) {
      throw new Error(`Unsupported playback command: ${String(name)}`);
    }
    if (!tracked) throw new Error("YouTube Music is not open");
    const current = tracked;
    try {
      const clicked = await executeJs(current, buildClickScript(name));
      if (clicked === "clicked") return;
      const keyed = await executeJs(current, buildKeyScript(name));
      if (keyed === "key") return;
    } catch (error) {
      if (error && error.code === "TAB_GONE") {
        clearTracking(current);
        const gone = new Error("YouTube Music is not open");
        gone.cause = error;
        throw gone;
      }
      throw error;
    }
    throw new Error(`Could not find the YouTube Music ${name} control`);
  }

  return {
    profileDirectory,
    isOpen() {
      return Boolean(tracked);
    },
    onClose(listener) {
      emitter.on("closed", listener);
      return () => emitter.off("closed", listener);
    },
    bringToFront,
    open,
    readState,
    command,
    async close() {
      tracked = null;
    },
  };
}
