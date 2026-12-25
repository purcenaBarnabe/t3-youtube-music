import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { waitFor } from "./helpers/http.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIDGET_SOURCE = fs.readFileSync(
  path.join(ROOT, "src/widget/widget.js"),
  "utf8",
);
const WIDGET_CSS = fs.readFileSync(
  path.join(ROOT, "src/widget/widget.css"),
  "utf8",
);
const SECRET = "12".repeat(32);
const PORT = 47823;

const SIDEBAR_HTML = `<!doctype html>
<html>
  <head><title>T3 Code</title></head>
  <body>
    <div data-slot="sidebar-wrapper" class="group/sidebar-wrapper">
      <div data-slot="sidebar" data-sidebar="sidebar" data-collapsible="">
        <div data-slot="sidebar-inner" class="flex h-full w-full flex-col bg-sidebar">
          <div data-slot="sidebar-content" data-sidebar="content">
            <ul data-sidebar="menu" data-slot="sidebar-menu"><li>Thread</li></ul>
          </div>
          <div class="flex flex-col gap-2 px-[var(--sidebar-content-inset)] pt-1 pb-[var(--sidebar-content-inset)]" data-sidebar="footer" data-slot="sidebar-footer">
            <ul data-sidebar="menu" data-slot="sidebar-menu"><li data-testid="settings">Settings</li></ul>
          </div>
        </div>
      </div>
      <main data-slot="sidebar-inset"><div data-testid="thread-content">Privileged T3 content</div></main>
    </div>
  </body>
</html>`;

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function createMockBridge() {
  let state = { phase: "closed", track: null };
  let failing = false;
  const calls = [];
  const fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const body =
      typeof options.body === "string" ? JSON.parse(options.body) : undefined;
    calls.push({
      url: String(url),
      origin: parsed.origin,
      path: parsed.pathname,
      method: options.method || "GET",
      headers: { ...(options.headers || {}) },
      body,
      credentials: options.credentials,
      cache: options.cache,
      mode: options.mode,
    });
    if (failing) throw new Error("bridge is down");
    if (parsed.pathname === "/state") return response(200, state);
    if (parsed.pathname === "/command") {
      const command = body?.command;
      if (command === "open") state = { phase: "starting", track: null };
      if (command === "playpause" && state.track) {
        state = {
          phase: "track",
          track: { ...state.track, isPlaying: !state.track.isPlaying },
        };
      }
      return response(200, { ok: true, state });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return {
    fetch,
    calls,
    setState(next) {
      state = next;
    },
    setFailing(next) {
      failing = next;
    },
  };
}

function setup(t, { bridge = createMockBridge(), config, prepare } = {}) {
  const dom = new JSDOM(SIDEBAR_HTML, {
    url: "http://localhost:5173/",
    runScripts: "dangerously",
  });
  t.after(() => dom.window.close());
  Object.defineProperty(dom.window.document, "visibilityState", {
    value: "visible",
    configurable: true,
  });
  dom.window.fetch = bridge.fetch;
  prepare?.(dom.window, dom.window.document);
  const finalConfig =
    config === undefined
      ? { port: PORT, secret: SECRET, pollIntervalMs: 25 }
      : config;
  if (finalConfig !== null) {
    dom.window.eval(
      `globalThis.__T3_MUSIC_CONFIG__ = ${JSON.stringify(finalConfig)};`,
    );
  }
  dom.window.eval(WIDGET_SOURCE);
  return { dom, window: dom.window, document: dom.window.document, bridge };
}

function rootOf(document) {
  return document.getElementById("t3-music-player");
}

function footerOf(document) {
  return document.querySelector('[data-slot="sidebar-footer"]');
}

function widgetCssRules() {
  const css = WIDGET_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = pattern.exec(css))) {
    const selector = match[1].replace(/\s+/g, " ").trim();
    if (selector.startsWith("@")) continue;
    rules.push({ selector, body: match[2] });
  }
  return rules;
}

function ruleBody(rules, selector) {
  const rule = rules.find((entry) => entry.selector === selector);
  assert.ok(rule, `missing CSS rule for ${selector}`);
  return rule.body;
}

function scaleXOf(element) {
  const match = /^scaleX\((.+)\)$/.exec(element.style.transform);
  assert.ok(match, `unexpected transform: ${element.style.transform}`);
  return Number(match[1]);
}

function stubClock(window, start = 1000) {
  let now = start;
  let nextId = 1;
  const frames = new Map();
  Object.defineProperty(window.performance, "now", {
    configurable: true,
    value: () => now,
  });
  window.requestAnimationFrame = (callback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  return {
    advance(ms) {
      now += ms;
    },
    flushFrame() {
      const batch = Array.from(frames.values());
      frames.clear();
      for (const callback of batch) callback(now);
    },
    pending() {
      return frames.size;
    },
  };
}

function stubPlacement(window, options = {}) {
  const viewport = {
    width: 1200,
    height: 800,
    mobile: false,
    ...options,
  };
  const frames = [];
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    get: () => viewport.width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    get: () => viewport.height,
  });
  window.matchMedia = (query) => ({
    matches: viewport.mobile && query === "(max-width: 767px)",
    media: query,
  });
  window.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  return {
    viewport,
    frames,
    flushFrame() {
      const batch = frames.splice(0);
      for (const callback of batch) callback(0);
    },
  };
}

function addComposer(document, rect, { fallback = false } = {}) {
  const composer = document.createElement("div");
  if (fallback) {
    composer.setAttribute("data-chat-composer-form", "");
  } else {
    composer.setAttribute("data-slot", "composer-shell");
  }
  composer.getBoundingClientRect = () => {
    const top = rect.top ?? 0;
    const bottom = rect.bottom ?? 800;
    return {
      left: rect.left,
      right: rect.right,
      top,
      bottom,
      width: rect.right - rect.left,
      height: bottom - top,
    };
  };
  document.body.appendChild(composer);
  return composer;
}

test("widget mounts directly above the installed sidebar footer and shows the closed row", async (t) => {
  const { document, bridge } = setup(t);
  const footer = footerOf(document);
  const root = rootOf(document);
  assert.ok(root, "widget root mounts synchronously before React finishes");
  assert.equal(root.parentElement, footer.parentElement);
  assert.equal(root.nextElementSibling, footer);
  assert.equal(
    root.previousElementSibling?.getAttribute("data-slot"),
    "sidebar-content",
  );

  await waitFor(
    () => !root.hidden && root.textContent.includes("Open YouTube Music"),
  );
  const row = root.querySelector(".t3m-slim-row");
  assert.equal(row.tagName, "BUTTON");
  assert.equal(row.getAttribute("data-t3m-command"), "open");
  assert.ok(root.querySelector("svg.t3m-glyph"));
  assert.equal(document.querySelectorAll("#t3-music-player").length, 1);

  const stateCall = bridge.calls.find((call) => call.path === "/state");
  assert.ok(stateCall);
  assert.equal(stateCall.origin, `http://127.0.0.1:${PORT}`);
  assert.equal(stateCall.headers["X-T3-Music-Secret"], SECRET);
  assert.equal(stateCall.credentials, "omit");
  assert.equal(stateCall.cache, "no-store");
  assert.equal(stateCall.mode, "cors");
  assert.equal(root.textContent.includes("Privileged T3 content"), false);
});

test("widget lazily opens on click, renders metadata/controls/progress and sends commands", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  root.querySelector(".t3m-slim-row").click();
  await waitFor(() =>
    bridge.calls.some(
      (call) => call.method === "POST" && call.path === "/command",
    ),
  );
  const openCall = bridge.calls.find(
    (call) => call.method === "POST" && call.body?.command === "open",
  );
  assert.deepEqual(openCall.body, { command: "open" });
  assert.equal(openCall.headers["X-T3-Music-Secret"], SECRET);
  assert.equal(openCall.headers["Content-Type"], "application/json");
  await waitFor(
    () =>
      root.textContent.includes("Opening YouTube Music") &&
      root.querySelector(".t3m-slim-row-static"),
  );
  assert.equal(root.querySelector("button.t3m-slim-row"), null);

  const artworkUrl = "https://lh3.googleusercontent.com/artwork=s120";
  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      artworkUrl,
      isPlaying: true,
      positionMs: 30000,
      durationMs: 120000,
    },
  });
  await waitFor(
    () => root.querySelector(".t3m-title")?.textContent === "Song One",
  );
  assert.equal(root.querySelector(".t3m-artist").textContent, "Artist One");
  const image = root.querySelector(".t3m-artwork-image");
  assert.ok(image);
  assert.equal(image.getAttribute("src"), artworkUrl);
  const fill = root.querySelector(".t3m-progress-fill");
  assert.ok(Math.abs(scaleXOf(fill) - 0.25) < 0.01);
  assert.ok(
    root.querySelector(".t3m-progress").getAttribute("aria-hidden") === "true",
  );

  const buttons = Array.from(root.querySelectorAll(".t3m-icon-button"));
  assert.deepEqual(
    buttons.map((button) => button.getAttribute("aria-label")),
    ["Previous", "Pause", "Next"],
  );
  assert.ok(
    root
      .querySelector('[data-t3m-command="playpause"]')
      .classList.contains("t3m-icon-button-primary"),
  );

  buttons[0].click();
  await waitFor(() =>
    bridge.calls.some((call) => call.body?.command === "previous"),
  );
  const previousCall = bridge.calls.find(
    (call) => call.body?.command === "previous",
  );
  assert.deepEqual(previousCall.body, { command: "previous" });
  assert.equal(previousCall.headers["X-T3-Music-Secret"], SECRET);

  root.querySelector('[data-t3m-command="playpause"]').click();
  await waitFor(
    () =>
      root
        .querySelector('[data-t3m-command="playpause"]')
        .getAttribute("aria-label") === "Play",
  );
  assert.ok(
    root
      .querySelector('[data-t3m-command="playpause"]')
      .classList.contains("t3m-icon-button-primary"),
  );

  root.querySelector('[data-t3m-command="next"]').click();
  await waitFor(() =>
    bridge.calls.some((call) => call.body?.command === "next"),
  );

  // Progress updates in place without rebuilding the artwork node.
  const sameImage = root.querySelector(".t3m-artwork-image");
  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      artworkUrl,
      isPlaying: false,
      positionMs: 90000,
      durationMs: 120000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-fill").style.transform ===
      "scaleX(0.75)",
  );
  assert.equal(root.querySelector(".t3m-artwork-image"), sameImage);
});

test("widget falls back to glyph on artwork error and hides when bridge is unavailable", async (t) => {
  const { dom, window, document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  bridge.setState({
    phase: "track",
    track: {
      name: "Song",
      artist: "Artist",
      artworkUrl: "https://lh3.googleusercontent.com/does-not-load.jpg",
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
    },
  });
  await waitFor(() => root.querySelector(".t3m-artwork-image"));
  const image = root.querySelector(".t3m-artwork-image");
  image.dispatchEvent(new window.Event("error"));
  await waitFor(() => !root.querySelector(".t3m-artwork-image"));
  assert.ok(root.querySelector(".t3m-artwork svg.t3m-glyph"));
  assert.equal(
    root.querySelector(".t3m-progress-fill").style.transform,
    "scaleX(0)",
  );

  bridge.setFailing(true);
  await waitFor(() => root.hidden && root.childNodes.length === 0);
  bridge.setFailing(false);
  bridge.setState({ phase: "idle", track: null });
  await waitFor(
    () =>
      !root.hidden &&
      root.querySelector(".t3m-title")?.textContent === "Nothing playing",
  );
  assert.equal(root.querySelector(".t3m-artist"), null);
  assert.equal(root.querySelector(".t3m-progress"), null);
  assert.equal(root.querySelectorAll(".t3m-icon-button").length, 3);
});

test("widget renders a sanitized launch error with retry and recovers", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  bridge.setState({
    phase: "error",
    track: null,
    message: "Could not open YouTube Music\n\u0007",
  });
  await waitFor(() => root.querySelector(".t3m-slim-row-error"));
  const row = root.querySelector(".t3m-slim-row-error");
  assert.equal(row.tagName, "BUTTON");
  assert.equal(row.getAttribute("data-t3m-command"), "open");
  assert.equal(row.getAttribute("aria-label"), "Retry opening YouTube Music");
  assert.match(row.textContent, /Could not open YouTube Music/);
  assert.match(row.textContent, /Retry/);
  assert.equal(row.textContent.includes("\n"), false);

  row.click();
  await waitFor(() =>
    bridge.calls.some(
      (call) => call.method === "POST" && call.body?.command === "open",
    ),
  );
  const openCalls = bridge.calls.filter(
    (call) => call.method === "POST" && call.body?.command === "open",
  );
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].headers["X-T3-Music-Secret"], SECRET);
  await waitFor(() => root.textContent.includes("Opening YouTube Music"));

  bridge.setState({ phase: "idle", track: null });
  await waitFor(
    () => root.querySelector(".t3m-title")?.textContent === "Nothing playing",
  );
  assert.equal(root.querySelector(".t3m-slim-row-error"), null);

  // A bridge error without a message still renders a safe default retry row.
  bridge.setState({ phase: "error", track: null });
  await waitFor(() => root.querySelector(".t3m-slim-row-error"));
  assert.match(
    root.querySelector(".t3m-slim-row-error").textContent,
    /Could not open YouTube Music/,
  );
});

test("widget renders artwork only from allowed Google/YouTube CDN hosts", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  const rejected = [
    "https://evil.example/art.jpg",
    "https://lh3.googleusercontent.com.evil.example/art.jpg",
    "https://user:pass@lh3.googleusercontent.com/art.jpg",
    "https://lh3.googleusercontent.com:8443/art.jpg",
    "http://lh3.googleusercontent.com/art.jpg",
    "javascript:alert(1)",
  ];
  for (const [index, artworkUrl] of rejected.entries()) {
    const name = `Rejected ${index}`;
    bridge.setState({
      phase: "track",
      track: {
        name,
        artist: "Artist",
        artworkUrl,
        isPlaying: false,
        positionMs: 0,
        durationMs: 0,
      },
    });
    await waitFor(
      () =>
        root.querySelector(".t3m-title")?.textContent === name &&
        root.querySelector(".t3m-artwork svg.t3m-glyph"),
    );
    assert.equal(root.querySelector(".t3m-artwork-image"), null, artworkUrl);
  }

  const allowed = [
    "https://lh3.googleusercontent.com/art=s120",
    "https://yt3.googleusercontent.com/art",
    "https://yt3.ggpht.com/art",
    "https://i.ytimg.com/vi/abc/hqdefault.jpg",
    "https://img.youtube.com/vi/abc/hqdefault.jpg",
  ];
  for (const [index, artworkUrl] of allowed.entries()) {
    const name = `Allowed ${index}`;
    bridge.setState({
      phase: "track",
      track: {
        name,
        artist: "Artist",
        artworkUrl,
        isPlaying: false,
        positionMs: 0,
        durationMs: 0,
      },
    });
    await waitFor(
      () =>
        root.querySelector(".t3m-title")?.textContent === name &&
        root.querySelector(".t3m-artwork-image")?.getAttribute("src") ===
          artworkUrl,
    );
  }
});

test("widget remounts above the footer after React removes it or replaces the sidebar", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  root.remove();
  await waitFor(() => {
    const footer = footerOf(document);
    return (
      root.isConnected &&
      root.parentElement === footer.parentElement &&
      root.nextElementSibling === footer
    );
  });
  assert.equal(document.querySelectorAll("#t3-music-player").length, 1);
  assert.equal(document.getElementById("t3-music-player"), root);

  // Simulate React swapping the whole sidebar subtree.
  const sidebar = document.querySelector('[data-slot="sidebar"]');
  const oldInner = sidebar.querySelector('[data-slot="sidebar-inner"]');
  oldInner.remove();
  const newInner = document.createElement("div");
  newInner.setAttribute("data-slot", "sidebar-inner");
  newInner.innerHTML = `
    <div data-slot="sidebar-content" data-sidebar="content"></div>
    <div data-sidebar="footer" data-slot="sidebar-footer"><div>New footer</div></div>`;
  sidebar.appendChild(newInner);
  const newFooter = newInner.querySelector('[data-slot="sidebar-footer"]');
  await waitFor(
    () =>
      root.isConnected &&
      root.parentElement === newInner &&
      root.nextElementSibling === newFooter,
  );
  assert.equal(document.querySelectorAll("#t3-music-player").length, 1);
  assert.equal(rootOf(document), root);

  // A footer inserted later between root and the footer is still handled.
  const inserted = document.createElement("div");
  inserted.dataset.testid = "late-sibling";
  newInner.insertBefore(inserted, newFooter);
  await waitFor(() => root.nextElementSibling === newFooter);
  assert.equal(inserted.nextElementSibling, root);

  // State continues polling through remounts.
  bridge.setState({ phase: "closed", track: null });
  await waitFor(() =>
    root
      .querySelector(".t3m-slim-row")
      ?.textContent.includes("Open YouTube Music"),
  );
});

test("widget stays disabled without a valid per-install config or secret", async (t) => {
  const { document, bridge } = setup(t, { config: null });
  assert.equal(rootOf(document), null);
  assert.equal(bridge.calls.length, 0);

  const invalid = setup(t, {
    config: { port: PORT, secret: "too-short", pollIntervalMs: 25 },
  });
  assert.equal(rootOf(invalid.document), null);
  assert.equal(invalid.bridge.calls.length, 0);
});

test("widget CSS follows T3 sidebar theme tokens and SpotifyMiniPlayer proportions", () => {
  assert.match(WIDGET_CSS, /var\(\s*--contrast-sidebar-foreground/);
  assert.match(WIDGET_CSS, /var\(\s*--contrast-sidebar-muted-foreground/);
  assert.match(WIDGET_CSS, /var\(\s*--contrast-sidebar-row-hover/);
  assert.match(WIDGET_CSS, /var\(--sidebar-foreground/);
  assert.match(WIDGET_CSS, /var\(\s*--sidebar-muted-foreground/);
  assert.match(WIDGET_CSS, /var\(--sidebar-row-hover/);
  assert.match(WIDGET_CSS, /var\(--sidebar-content-inset/);
  assert.match(WIDGET_CSS, /\.t3m-slim-row\s*\{[^}]*height:\s*2rem/s);
  assert.match(WIDGET_CSS, /\.t3m-slim-row\s*\{[^}]*font-size:\s*0\.75rem/s);
  assert.match(
    WIDGET_CSS,
    /\.t3m-artwork\s*\{[^}]*width:\s*2rem;[^}]*height:\s*2rem/s,
  );
  assert.match(WIDGET_CSS, /\.t3m-title\s*\{[^}]*font-size:\s*0\.75rem/s);
  assert.match(WIDGET_CSS, /\.t3m-artist\s*\{[^}]*font-size:\s*0\.6875rem/s);
  assert.match(WIDGET_CSS, /\.t3m-progress\s*\{[^}]*height:\s*0\.125rem/s);
  assert.match(
    WIDGET_CSS,
    /\.t3m-progress-fill\s*\{[^}]*transform-origin:\s*left center/s,
  );
  assert.doesNotMatch(WIDGET_CSS, /#[0-9a-fA-F]{3,6}\b/);
});

test("widget CSS docks the player and sidebar actions at the bottom-right with reversed icons", () => {
  const rules = widgetCssRules();
  const footerFloating = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"]',
  );
  assert.match(footerFloating, /position:\s*fixed\s*!important/);
  assert.match(footerFloating, /right:\s*var\(--t3m-dock-right/);
  assert.match(footerFloating, /bottom:\s*var\(--t3m-dock-bottom/);
  assert.match(footerFloating, /width:\s*var\(--t3m-dock-width/);
  // Stacked footer rows (provider update pill above the actions) need T3's gap.
  assert.match(footerFloating, /gap:\s*0\.5rem\s*!important/);
  assert.match(footerFloating, /max-width:\s*calc\(100vw - 1\.5rem\)/);
  const menu = ruleBody(
    rules,
    ':root[data-t3m-dock] [data-slot="sidebar-footer"] [data-slot="sidebar-menu"]',
  );
  assert.match(menu, /flex-direction:\s*row-reverse/);
  assert.match(menu, /justify-content:\s*flex-start/);
  const update = ruleBody(
    rules,
    ':root[data-t3m-dock] [data-slot="sidebar-footer"] [data-sidebar-update]',
  );
  assert.match(update, /margin-inline-start:\s*0/);
  assert.match(update, /margin-inline-end:\s*auto/);
  const floatingMenu = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"] [data-slot="sidebar-menu"]',
  );
  assert.match(floatingMenu, /justify-content:\s*space-between\s*!important/);
  const floatingItems = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"] [data-slot="sidebar-menu"] > *',
  );
  assert.match(floatingItems, /margin-inline:\s*0\s*!important/);
  const floatingUpdate = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"] [data-sidebar-update]',
  );
  assert.match(floatingUpdate, /flex:\s*0 0 auto\s*!important/);
  assert.match(floatingUpdate, /width:\s*2rem\s*!important/);
  const playerFloating = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] #t3-music-player',
  );
  assert.match(playerFloating, /position:\s*fixed\s*!important/);
  assert.match(
    playerFloating,
    /bottom:\s*calc\(\s*var\(--t3m-dock-bottom\)\s*\+\s*var\(--t3m-footer-height/s,
  );
  assert.match(playerFloating, /width:\s*var\(--t3m-dock-width/);
  assert.match(playerFloating, /max-width:\s*calc\(100vw - 1\.5rem\)/);
  ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] #t3-music-player[hidden] + [data-slot="sidebar-footer"]',
  );
  assert.doesNotMatch(
    WIDGET_CSS,
    /\[data-collapsible="icon"\] #t3-music-player/,
  );
  assert.doesNotMatch(WIDGET_CSS, /\[data-collapsible="offcanvas"\]/);
});

test("widget CSS scopes every floating-only rule and leaves no unscoped fixed dock", () => {
  const rules = widgetCssRules();
  const floatingRules = rules.filter((rule) =>
    rule.selector.includes(':root[data-t3m-dock="floating"]'),
  );
  const nonFloatingRules = rules.filter(
    (rule) => !rule.selector.includes(':root[data-t3m-dock="floating"]'),
  );
  assert.ok(floatingRules.length >= 2);
  assert.ok(
    nonFloatingRules.every((rule) => !/position:\s*fixed/.test(rule.body)),
    "position: fixed is only allowed in floating-scoped rules",
  );
  assert.ok(
    nonFloatingRules.every((rule) => !/--t3m-footer-height/.test(rule.body)),
    "the footer height offset is only allowed in floating-scoped rules",
  );
  for (const property of [
    /box-shadow:\s*var\(--t3m-dock-shadow/,
    /background:\s*var\(--t3m-dock-surface/,
    /backdrop-filter:\s*blur/,
    /border-radius:[^;]*var\(--t3m-dock-radius/,
    /clip-path:\s*inset/,
    /right:\s*var\(--t3m-dock-right/,
    /bottom:\s*var\(--t3m-dock-bottom/,
    /max-width:\s*calc\(100vw - 1\.5rem\)/,
  ]) {
    const violations = nonFloatingRules
      .filter((rule) => property.test(rule.body))
      .map((rule) => rule.selector);
    assert.deepEqual(
      violations,
      [],
      `${property} must only appear in floating-scoped rules`,
    );
  }
});

test("widget CSS renders the player in flow inside the sidebar without card chrome", () => {
  const rules = widgetCssRules();
  const sidebarPlayer = ruleBody(
    rules,
    ':root[data-t3m-dock="sidebar"] #t3-music-player',
  );
  assert.match(sidebarPlayer, /position:\s*static/);
  assert.match(sidebarPlayer, /width:\s*100%/);
  assert.match(sidebarPlayer, /background:\s*transparent/);
  assert.match(sidebarPlayer, /border:\s*0/);
  assert.match(sidebarPlayer, /box-shadow:\s*none/);
  assert.match(sidebarPlayer, /-webkit-backdrop-filter:\s*none/);
  assert.match(sidebarPlayer, /backdrop-filter:\s*none/);
  const footerRules = rules.filter((rule) =>
    rule.selector.includes('[data-slot="sidebar-footer"]'),
  );
  assert.ok(
    footerRules.every((rule) => rule.selector.includes(":root[data-t3m-dock")),
    "footer overrides require an active dock mode",
  );
  const fixedSelectors = rules
    .filter((rule) => /position:\s*fixed/.test(rule.body))
    .map((rule) => rule.selector)
    .sort();
  assert.deepEqual(fixedSelectors, [
    ':root[data-t3m-dock="floating"] #t3-music-player',
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"]',
  ]);
});

test("widget CSS clips the dock shadow at the player and footer shared edge", () => {
  const rules = widgetCssRules();
  const playerFloating = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] #t3-music-player',
  );
  assert.match(playerFloating, /clip-path:\s*none\s*!important/);
  assert.match(playerFloating, /box-shadow:\s*none\s*!important/);
  assert.match(playerFloating, /border-bottom:\s*0\s*!important/);
  const playerShadow = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] #t3-music-player::before',
  );
  assert.match(playerShadow, /box-shadow:\s*var\(--t3m-dock-shadow\)/);
  assert.match(
    playerShadow,
    /clip-path:\s*inset\(\s*-40px\s+-40px\s+0\s+-40px\s*\)/,
  );
  const footerFloating = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"]',
  );
  assert.match(
    footerFloating,
    /clip-path:\s*inset\(\s*0\s+-40px\s+-40px\s+-40px\s*\)/,
  );
  assert.match(footerFloating, /border-top:\s*0\s*!important/);
  const hiddenFooter = ruleBody(
    rules,
    ':root[data-t3m-dock="floating"] #t3-music-player[hidden] + [data-slot="sidebar-footer"]',
  );
  assert.match(
    hiddenFooter,
    /border-top:\s*1px solid var\(--t3m-dock-border\)\s*!important/,
  );
  assert.match(
    hiddenFooter,
    /border-radius:\s*var\(--t3m-dock-radius\)\s*!important/,
  );
  assert.match(hiddenFooter, /clip-path:\s*none\s*!important/);
});

test("widget CSS never clips the floating player so the tooltip shows", () => {
  const rules = widgetCssRules();
  assert.equal(
    rules.some((rule) =>
      rule.selector.includes(":has(.t3m-progress-track:hover)"),
    ),
    false,
    "hovering must not change the dock clip or shadow",
  );
});

test("widget re-measures the footer height when the player goes from hidden to visible", async (t) => {
  const observeCalls = [];
  const { document } = setup(t, {
    prepare(window, document) {
      const footer = footerOf(document);
      footer.getBoundingClientRect = () => ({
        height:
          document.getElementById("t3-music-player")?.hidden === false
            ? 41
            : 42,
      });
      window.ResizeObserver = class {
        observe(target, options) {
          observeCalls.push({ target, options });
        }
        disconnect() {}
      };
    },
  });
  const footer = footerOf(document);
  const root = rootOf(document);
  assert.equal(root.hidden, true);
  assert.equal(
    footer.parentElement.style.getPropertyValue("--t3m-footer-height"),
    "42px",
  );
  assert.equal(observeCalls.length, 1);
  assert.equal(observeCalls[0].target, footer);
  assert.equal(observeCalls[0].options?.box, "border-box");

  await waitFor(() => !root.hidden);
  assert.equal(
    footer.parentElement.style.getPropertyValue("--t3m-footer-height"),
    "41px",
  );
});

test("widget keeps the dock offset in sync with the footer height", async (t) => {
  let observerCallback = null;
  let observedTarget = null;
  let footerRect = { height: 44 };
  const { document } = setup(t, {
    prepare(window) {
      window.ResizeObserver = class {
        constructor(callback) {
          observerCallback = callback;
        }
        observe(target) {
          observedTarget = target;
        }
        disconnect() {}
      };
    },
  });
  const footer = footerOf(document);
  footer.getBoundingClientRect = () => footerRect;
  assert.equal(observedTarget, footer);
  assert.equal(typeof observerCallback, "function");

  observerCallback();
  assert.equal(
    footer.parentElement.style.getPropertyValue("--t3m-footer-height"),
    "44px",
  );

  footerRect = { height: 40.5 };
  observerCallback();
  assert.equal(
    footer.parentElement.style.getPropertyValue("--t3m-footer-height"),
    "40.5px",
  );

  footerRect = { height: 61 };
  observerCallback();
  assert.equal(
    footer.parentElement.style.getPropertyValue("--t3m-footer-height"),
    "61px",
  );
});

test("widget floats the dock at 280px when the composer is out of the way", (t) => {
  let placement;
  const { document } = setup(t, {
    prepare(window, doc) {
      placement = stubPlacement(window, { width: 1200, height: 800 });
      addComposer(doc, { left: 16, right: 300 });
    },
  });
  placement.flushFrame();
  const docEl = document.documentElement;
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "280px");
});

test("widget aligns the dock bottom with a composer near the viewport bottom", (t) => {
  let placement;
  const composerRect = { left: 16, right: 300, top: 668, bottom: 780 };
  const { window, document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, { width: 1200, height: 800 });
      const shell = addComposer(doc, {
        left: 16,
        right: 300,
        top: 668,
        bottom: 812,
      });
      const host = doc.createElement("div");
      host.setAttribute("data-slot", "composer-host");
      host.getBoundingClientRect = () => ({
        ...composerRect,
        width: composerRect.right - composerRect.left,
        height: composerRect.bottom - composerRect.top,
      });
      shell.appendChild(host);
    },
  });
  const docEl = document.documentElement;
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-bottom"), "20px");

  // A centered composer (empty thread) keeps the default margin.
  composerRect.top = 344;
  composerRect.bottom = 456;
  window.dispatchEvent(new window.Event("resize"));
  placement.flushFrame();
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-bottom"), "12px");
});

test("widget shrinks the floating dock to the largest width that clears the composer", (t) => {
  let placement;
  const { document } = setup(t, {
    prepare(window, doc) {
      placement = stubPlacement(window, { width: 1000, height: 800 });
      // Dock right edge is 988; 988 - 720 - 8 = 260 -> largest step is 256.
      addComposer(doc, { left: 0, right: 720 });
    },
  });
  placement.flushFrame();
  const docEl = document.documentElement;
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "256px");
});

test("widget moves the dock into the sidebar when less than 240px remains", (t) => {
  let placement;
  const { document } = setup(t, {
    prepare(window, doc) {
      placement = stubPlacement(window, { width: 1000, height: 800 });
      // 988 - 760 - 8 = 220 -> no candidate width fits.
      addComposer(doc, { left: 0, right: 760 });
    },
  });
  placement.flushFrame();
  const docEl = document.documentElement;
  assert.equal(docEl.dataset.t3mDock, "sidebar");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "");
});

test("widget places the dock in the sidebar below 768px", (t) => {
  let placement;
  const { window, document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, {
        width: 767,
        height: 800,
        mobile: true,
      });
      addComposer(doc, { left: 16, right: 300 });
    },
  });
  const docEl = document.documentElement;
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "");

  placement.viewport.width = 768;
  placement.viewport.mobile = false;
  window.dispatchEvent(new window.Event("resize"));
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "280px");
});

test("widget keeps sidebar placement until 16px clearance fits after a collision", (t) => {
  let placement;
  const composerRect = { left: 0, right: 760 };
  const { window, document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, { width: 1000, height: 800 });
      addComposer(doc, composerRect);
    },
  });
  const docEl = document.documentElement;
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");
  // Fits 240px with 8px clearance (988 - 736 - 8 = 244) but not 16px (236).
  composerRect.right = 736;
  window.dispatchEvent(new window.Event("resize"));
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");
  // At 16px clearance 240px fits exactly (988 - 732 - 16 = 240).
  composerRect.right = 732;
  window.dispatchEvent(new window.Event("resize"));
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "240px");
});

test("widget does not apply collision hysteresis after mobile sidebar mode", (t) => {
  let placement;
  const composerRect = { left: 0, right: 736 };
  const { window, document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, {
        width: 700,
        height: 800,
        mobile: true,
      });
      addComposer(doc, composerRect);
    },
  });
  const docEl = document.documentElement;
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");
  placement.viewport.width = 1000;
  placement.viewport.mobile = false;
  window.dispatchEvent(new window.Event("resize"));
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "240px");
});

test("widget ignores zero-size composers and falls back to the chat composer form", (t) => {
  let placement;
  const { document } = setup(t, {
    prepare(window, doc) {
      placement = stubPlacement(window, { width: 1000, height: 800 });
      const zeroSize = addComposer(doc, { left: 0, right: 0, bottom: 0 });
      zeroSize.getBoundingClientRect = () => ({
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        width: 0,
        height: 0,
      });
    },
  });
  placement.flushFrame();
  assert.equal(document.documentElement.dataset.t3mDock, "floating");
  assert.equal(
    document.documentElement.style.getPropertyValue("--t3m-dock-width"),
    "280px",
  );

  let fallbackPlacement;
  const fallback = setup(t, {
    prepare(window, doc) {
      fallbackPlacement = stubPlacement(window, { width: 1000, height: 800 });
      addComposer(doc, { left: 0, right: 720 }, { fallback: true });
    },
  });
  fallbackPlacement.flushFrame();
  assert.equal(fallback.document.documentElement.dataset.t3mDock, "floating");
  assert.equal(
    fallback.document.documentElement.style.getPropertyValue(
      "--t3m-dock-width",
    ),
    "256px",
  );
});

test("widget coalesces placement checks per frame and only writes changed values", async (t) => {
  let placement;
  const { window, document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, { width: 1000, height: 800 });
      addComposer(doc, { left: 16, right: 300 });
    },
  });
  const docEl = document.documentElement;
  assert.equal(placement.frames.length, 1);
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(placement.frames.length, 0);

  const writes = [];
  const observer = new window.MutationObserver((mutations) => {
    for (const mutation of mutations) writes.push(mutation.attributeName);
  });
  observer.observe(docEl, {
    attributes: true,
    attributeFilter: ["data-t3m-dock", "style"],
  });
  window.dispatchEvent(new window.Event("resize"));
  window.dispatchEvent(new window.Event("resize"));
  window.dispatchEvent(new window.Event("resize"));
  assert.equal(placement.frames.length, 1);
  placement.flushFrame();
  await new Promise((resolve) => setTimeout(resolve, 0));
  observer.disconnect();
  assert.deepEqual(writes, []);
});

test("widget re-checks placement when the composer or footer resizes", (t) => {
  let placement;
  const composerRect = { left: 0, right: 720 };
  let composerCallback = null;
  let composerOptions = null;
  let footerCallback = null;
  const { document } = setup(t, {
    prepare(win, doc) {
      placement = stubPlacement(win, { width: 1000, height: 800 });
      addComposer(doc, composerRect);
      win.ResizeObserver = class {
        constructor(callback) {
          this.callback = callback;
        }
        observe(target, options) {
          const slot = target.getAttribute("data-slot");
          if (slot === "composer-shell") {
            composerCallback = this.callback;
            composerOptions = options;
          }
          if (slot === "sidebar-footer") footerCallback = this.callback;
        }
        unobserve() {}
        disconnect() {}
      };
    },
  });
  const docEl = document.documentElement;
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "floating");
  assert.equal(docEl.style.getPropertyValue("--t3m-dock-width"), "256px");
  assert.equal(typeof composerCallback, "function");
  assert.equal(composerOptions?.box, "border-box");
  assert.equal(typeof footerCallback, "function");

  composerRect.right = 760;
  composerCallback();
  assert.equal(placement.frames.length, 1);
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");

  footerCallback();
  assert.equal(placement.frames.length, 1);
  placement.flushFrame();
  assert.equal(docEl.dataset.t3mDock, "sidebar");
});

test("widget CSS turns T3's provider update notice into an animated status line in the floating card", () => {
  const rules = widgetCssRules();
  const notice =
    ':root[data-t3m-dock="floating"] [data-slot="sidebar-footer"] [class~="group/provider-update"]';
  const base = ruleBody(rules, notice);
  assert.match(base, /interpolate-size:\s*allow-keywords/);
  assert.match(base, /margin:\s*0\s*!important/);
  assert.match(base, /translate:\s*none\s*!important/);
  assert.match(base, /height 220ms/);
  assert.match(
    WIDGET_CSS,
    /@starting-style\s*\{[^}]*group\/provider-update[^}]*\{[^}]*height:\s*0/,
  );
  const exiting = ruleBody(rules, `${notice}[class~="opacity-0"]`);
  assert.match(exiting, /height:\s*0\s*!important/);
  assert.match(exiting, /margin-bottom:\s*-0\.5rem\s*!important/);
  const neutral = ruleBody(
    rules,
    `${notice}[class~="bg-sidebar-control-surface"]`,
  );
  assert.match(neutral, /background:\s*transparent\s*!important/);
  assert.ok(
    rules.every(
      (rule) =>
        !rule.selector.includes("group/provider-update") ||
        rule.selector.includes(':root[data-t3m-dock="floating"]'),
    ),
    "provider notice overrides only apply to the floating card",
  );
  assert.match(
    WIDGET_CSS,
    /prefers-reduced-motion: reduce\)[\s\S]*group\/provider-update[^{]*\{\s*transition:\s*none\s*!important/,
  );
});

test("widget CSS hides T3's inline undo hint in the dock actions row", () => {
  const rule = widgetCssRules().find((entry) =>
    entry.selector.includes('[data-slot="sidebar-menu-item"]:has('),
  );
  assert.ok(rule, "missing undo hint rule");
  assert.ok(rule.selector.startsWith(":root[data-t3m-dock]"));
  assert.match(rule.selector, /\[class~="flex-row-reverse"\]\[class~="h-6"\]/);
  assert.match(rule.body, /display:\s*none\s*!important/);
});

test("widget renders the progress track, thumb and formatted tooltip", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: false,
      positionMs: 88000,
      durationMs: 218000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
      "1:28 / 3:38",
  );
  const track = root.querySelector(".t3m-progress-track");
  assert.ok(track);
  assert.equal(track.getAttribute("aria-hidden"), "true");
  const progress = track.querySelector(".t3m-progress");
  assert.ok(progress);
  assert.equal(progress.getAttribute("aria-hidden"), "true");
  const thumb = track.querySelector(".t3m-progress-thumb");
  const tooltip = track.querySelector(".t3m-progress-tooltip");
  assert.ok(thumb);
  assert.ok(tooltip);
  assert.equal(thumb.getAttribute("aria-hidden"), "true");
  assert.equal(tooltip.getAttribute("aria-hidden"), "true");
  const thumbLeft = parseFloat(thumb.style.left);
  assert.ok(thumbLeft > 40.36 && thumbLeft < 40.38, `thumb left ${thumbLeft}`);
  assert.ok(Math.abs(parseFloat(tooltip.style.left) - thumbLeft) < 0.001);

  const cases = [
    [{ positionMs: 0, durationMs: 0 }, "0:00 / 0:00"],
    [{ positionMs: -5000, durationMs: Number.NaN }, "0:00 / 0:00"],
    [{ positionMs: 3725000, durationMs: 3725000 }, "1:02:05 / 1:02:05"],
  ];
  for (const [time, expected] of cases) {
    bridge.setState({
      phase: "track",
      track: {
        name: "Song One",
        artist: "Artist One",
        isPlaying: false,
        ...time,
      },
    });
    await waitFor(
      () =>
        root.querySelector(".t3m-progress-tooltip")?.textContent === expected,
    );
  }
});

test("widget advances progress and tooltip live with the playback clock", async (t) => {
  let clock;
  const { document, bridge } = setup(t, {
    prepare(window) {
      clock = stubClock(window, 1000);
    },
  });
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: true,
      positionMs: 88000,
      durationMs: 218000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
      "1:28 / 3:38",
  );
  clock.flushFrame();
  assert.equal(clock.pending(), 1, "one playback tick is scheduled");

  clock.advance(2000);
  clock.flushFrame();
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "1:30 / 3:38",
  );
  const fill = root.querySelector(".t3m-progress-fill");
  assert.ok(Math.abs(scaleXOf(fill) - 90000 / 218000) < 0.001);
  assert.equal(clock.pending(), 1, "no duplicate tick loops");

  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: false,
      positionMs: 90000,
      durationMs: 218000,
    },
  });
  await waitFor(
    () =>
      root
        .querySelector('[data-t3m-command="playpause"]')
        ?.getAttribute("aria-label") === "Play",
  );
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "1:30 / 3:38",
  );
  // Flush any placement frame queued by the rebuild; the tick must be gone.
  clock.flushFrame();
  assert.equal(clock.pending(), 0, "ticking stops while paused");
  const thumbLeft = parseFloat(
    root.querySelector(".t3m-progress-thumb").style.left,
  );
  assert.ok(
    Math.abs(thumbLeft - (90000 / 218000) * 100) < 0.01,
    `thumb left ${thumbLeft}`,
  );
});

test("widget stops ticking when unmounted and resumes after remount", async (t) => {
  let clock;
  const { document, bridge } = setup(t, {
    prepare(window) {
      clock = stubClock(window, 1000);
    },
  });
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));
  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: true,
      positionMs: 10000,
      durationMs: 60000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
      "0:10 / 1:00",
  );
  clock.flushFrame();
  assert.equal(clock.pending(), 1);

  root.remove();
  clock.flushFrame();
  assert.equal(clock.pending(), 0, "unmounted widget stops ticking");
  await waitFor(() => root.isConnected);
  clock.flushFrame();
  assert.equal(clock.pending(), 1, "remounted widget resumes ticking");
});

test("widget keeps small backward drift and resets the clock on track change", async (t) => {
  let clock;
  const { document, bridge } = setup(t, {
    prepare(window) {
      clock = stubClock(window, 1000);
    },
  });
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));
  const trackState = (overrides = {}) => ({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: true,
      positionMs: 88000,
      durationMs: 218000,
      ...overrides,
    },
  });

  bridge.setState(trackState());
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
      "1:28 / 3:38",
  );
  clock.flushFrame();

  // 2s later the clock predicts 1:30; the bridge reports 89s (1s behind).
  clock.advance(2000);
  let callsBefore = bridge.calls.length;
  bridge.setState(trackState({ positionMs: 89000 }));
  await waitFor(() => bridge.calls.length >= callsBefore + 2);
  clock.flushFrame();
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "1:30 / 3:38",
  );

  // A small step ahead of the predicted value moves the clock forward.
  callsBefore = bridge.calls.length;
  bridge.setState(trackState({ positionMs: 91300 }));
  await waitFor(() => bridge.calls.length >= callsBefore + 2);
  clock.flushFrame();
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "1:31 / 3:38",
  );

  // A new track resets the clock to its reported position.
  callsBefore = bridge.calls.length;
  bridge.setState(trackState({ name: "Song Two", positionMs: 5000 }));
  await waitFor(() => bridge.calls.length >= callsBefore + 2);
  await waitFor(
    () => root.querySelector(".t3m-title")?.textContent === "Song Two",
  );
  clock.flushFrame();
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "0:05 / 3:38",
  );
  clock.advance(1000);
  clock.flushFrame();
  assert.equal(
    root.querySelector(".t3m-progress-tooltip").textContent,
    "0:06 / 3:38",
  );
});

test("widget aborts a hung request after the timeout and keeps polling", async (t) => {
  const bridge = createMockBridge();
  const realFetch = bridge.fetch;
  let hangFirst = true;
  let sawSignal = false;
  let aborted = 0;
  bridge.fetch = (url, options = {}) => {
    if (!hangFirst) return realFetch(url, options);
    hangFirst = false;
    sawSignal = Boolean(options.signal);
    return new Promise((resolve, reject) => {
      if (!options.signal) return;
      options.signal.addEventListener("abort", () => {
        aborted += 1;
        reject(new Error("aborted"));
      });
    });
  };
  const { document } = setup(t, {
    bridge,
    prepare(window) {
      const realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (callback, delay, ...args) =>
        realSetTimeout(callback, delay === 8000 ? 20 : delay, ...args);
    },
  });
  const root = rootOf(document);
  await waitFor(() => aborted === 1);
  assert.equal(sawSignal, true);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));
  await waitFor(
    () => bridge.calls.filter((call) => call.path === "/state").length >= 2,
  );
  assert.equal(aborted, 1);
});

test("widget clamps the tooltip inside the progress bar edges", async (t) => {
  const { document, bridge } = setup(t);
  const root = rootOf(document);
  await waitFor(() => !root.hidden && root.querySelector(".t3m-slim-row"));

  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: false,
      positionMs: 216000,
      durationMs: 218000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
      "3:36 / 3:38",
  );
  const track = root.querySelector(".t3m-progress-track");
  const tooltip = root.querySelector(".t3m-progress-tooltip");
  // Without layout (zero widths) the tooltip stays centered on the thumb.
  assert.equal(tooltip.style.left, "99.083%");

  track.getBoundingClientRect = () => ({
    width: 300,
    height: 14,
    left: 0,
    right: 300,
    top: 0,
    bottom: 14,
  });
  tooltip.getBoundingClientRect = () => ({
    width: 80,
    height: 18,
    left: 0,
    right: 80,
    top: 0,
    bottom: 18,
  });
  await waitFor(() => tooltip.style.left === "86.667%");

  bridge.setState({
    phase: "track",
    track: {
      name: "Song One",
      artist: "Artist One",
      isPlaying: false,
      positionMs: 1000,
      durationMs: 218000,
    },
  });
  await waitFor(
    () =>
      root.querySelector(".t3m-progress-tooltip")?.textContent ===
        "0:01 / 3:38" &&
      root.querySelector(".t3m-progress-tooltip").style.left === "13.333%",
  );
});

test("widget CSS reveals the progress thumb and tooltip on hover without fill transition", () => {
  const rules = widgetCssRules();
  const track = ruleBody(rules, ".t3m-progress-track");
  assert.match(track, /position:\s*relative/);
  assert.match(track, /padding:\s*6px 0/);
  assert.match(track, /margin:\s*-6px 0/);
  assert.match(ruleBody(rules, ".t3m-progress"), /overflow:\s*hidden/);
  assert.doesNotMatch(ruleBody(rules, ".t3m-progress-fill"), /transition/);

  const thumb = ruleBody(rules, ".t3m-progress-thumb");
  assert.match(thumb, /opacity:\s*0/);
  assert.match(thumb, /transform:\s*translate\(-50%,\s*-50%\)/);
  assert.match(thumb, /transition:\s*opacity 120ms/);
  assert.match(thumb, /pointer-events:\s*none/);

  const tooltip = ruleBody(rules, ".t3m-progress-tooltip");
  assert.match(tooltip, /font-variant-numeric:\s*tabular-nums/);
  assert.match(tooltip, /white-space:\s*nowrap/);
  assert.match(tooltip, /pointer-events:\s*none/);
  assert.match(tooltip, /opacity:\s*0/);
  assert.match(tooltip, /transform:\s*translateX\(-50%\)/);
  assert.match(tooltip, /transition:\s*opacity 120ms/);
  assert.match(tooltip, /z-index:\s*\d+/);

  const hover = ruleBody(
    rules,
    ".t3m-progress-track:hover .t3m-progress-thumb, .t3m-progress-track:hover .t3m-progress-tooltip",
  );
  assert.match(hover, /opacity:\s*1/);

  const reducedMotion = WIDGET_CSS.match(
    /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\}\s*$/,
  );
  assert.ok(reducedMotion);
  assert.match(reducedMotion[1], /\.t3m-progress-thumb/);
  assert.match(reducedMotion[1], /\.t3m-progress-tooltip/);
  assert.match(reducedMotion[1], /transition:\s*none/);
});
