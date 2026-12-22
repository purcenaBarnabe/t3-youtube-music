import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildLaunchOptions,
  createChromeDriver,
  LAUNCH_ARGS,
} from "../src/bridge/chrome-driver.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-driver-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakePage() {
  const listeners = new Map();
  const frame = {};
  const clicks = [];
  const available = new Set([
    "#previous-button",
    "#play-pause-button",
    "#next-button",
  ]);
  const page = {
    urlValue: "about:blank",
    closed: false,
    gotoLog: [],
    waitForSelectorLog: [],
    bringToFrontCalls: 0,
    frame,
    clicks,
    available,
    state: { phase: "idle", track: null },
    mainFrame() {
      return frame;
    },
    url() {
      return this.urlValue;
    },
    async goto(url, options) {
      this.gotoLog.push({ url, options });
      this.urlValue = url;
    },
    async waitForSelector(selector, options) {
      this.waitForSelectorLog.push({ selector, options });
      return {};
    },
    async bringToFront() {
      this.bringToFrontCalls += 1;
    },
    isClosed() {
      return this.closed;
    },
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(callback);
    },
    emit(event, value) {
      for (const callback of listeners.get(event) || []) callback(value);
    },
    async evaluate(expression) {
      assert.equal(typeof expression, "string");
      return this.state;
    },
    locator(selector) {
      return {
        first() {
          return {
            async count() {
              return available.has(selector) ? 1 : 0;
            },
            async click(options) {
              clicks.push({ selector, options });
            },
          };
        },
      };
    },
  };
  return page;
}

function createFakeContext(pageFactory = createFakePage) {
  const listeners = new Map();
  const routes = {};
  const state = {
    page: pageFactory(),
    pages() {
      return [this.page];
    },
    async newPage() {
      return this.page;
    },
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(callback);
    },
    emit(event, value) {
      for (const callback of listeners.get(event) || []) callback(value);
    },
    async route(pattern, handler) {
      routes[pattern] = handler;
    },
    routes,
    closeCalls: 0,
    closed: false,
    async close() {
      this.closeCalls += 1;
      if (!this.closed) {
        this.closed = true;
        this.emit("close");
      }
    },
  };
  return state;
}

function createFakeChromium({
  contextFactory = createFakeContext,
  failedLaunches = 0,
} = {}) {
  const launches = [];
  let remainingFailures = failedLaunches;
  return {
    launches,
    chromium: {
      async launchPersistentContext(profileDir, options) {
        launches.push({ profileDir, options });
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error("launch failed");
        }
        const context = contextFactory();
        context.page.userDataDir = profileDir;
        context.page.launchOptions = options;
        return context;
      },
    },
  };
}

function makeRoute(url, { navigation = true, frame = null } = {}) {
  const calls = { abort: [], continue: [] };
  return {
    calls,
    request() {
      return {
        isNavigationRequest: () => navigation,
        frame: () => frame,
        url: () => url,
      };
    },
    async abort(reason) {
      calls.abort.push(reason);
    },
    async continue() {
      calls.continue.push(true);
    },
  };
}

test("launch options use headed persistent Chrome without manual debugging flags", () => {
  const previousChannel = process.env.T3_MUSIC_CHROME_CHANNEL;
  const previousExecutable = process.env.T3_MUSIC_CHROME_EXECUTABLE;
  delete process.env.T3_MUSIC_CHROME_CHANNEL;
  delete process.env.T3_MUSIC_CHROME_EXECUTABLE;
  try {
    const options = buildLaunchOptions();
    assert.equal(options.headless, false);
    assert.equal(options.channel, "chrome");
    assert.equal(options.viewport, null);
    assert.equal(options.acceptDownloads, false);
    assert.deepEqual(options.args, [...LAUNCH_ARGS]);
    assert.ok(
      options.args.includes("--autoplay-policy=no-user-gesture-required"),
    );
    // Playwright adds --remote-debugging-pipe itself and rejects it in user args.
    assert.equal(
      options.args.some((arg) => arg.includes("remote-debugging")),
      false,
    );
    assert.equal(options.executablePath, undefined);

    const custom = buildLaunchOptions({
      channel: "chrome-beta",
      headless: true,
    });
    assert.equal(custom.channel, "chrome-beta");
    assert.equal(custom.headless, true);

    const executable = buildLaunchOptions({ executablePath: "/custom/chrome" });
    assert.equal(executable.executablePath, "/custom/chrome");
    assert.equal(executable.channel, undefined);
  } finally {
    if (previousChannel !== undefined)
      process.env.T3_MUSIC_CHROME_CHANNEL = previousChannel;
    if (previousExecutable !== undefined)
      process.env.T3_MUSIC_CHROME_EXECUTABLE = previousExecutable;
  }
});

test("Chrome driver is lazy, opens music.youtube.com, controls playback and reconnects after close", async (t) => {
  const dir = tempDir(t);
  const profileDir = path.join(dir, "profile");
  const contexts = [];
  const fake = createFakeChromium({
    contextFactory: () => {
      const context = createFakeContext();
      contexts.push(context);
      return context;
    },
  });
  const driver = createChromeDriver({ profileDir, chromium: fake.chromium });
  const closedEvents = [];
  driver.onClose(() => closedEvents.push("closed"));

  assert.equal(driver.isOpen(), false);
  assert.deepEqual(await driver.readState(), { phase: "closed", track: null });
  assert.equal(fake.launches.length, 0, "opening is lazy");
  assert.equal(fs.existsSync(profileDir), false);

  await driver.open();
  assert.equal(fs.existsSync(profileDir), true);
  assert.equal(fake.launches.length, 1);
  const [launch] = fake.launches;
  assert.equal(launch.profileDir, profileDir);
  assert.equal(launch.options.headless, false);
  assert.equal(launch.options.channel, "chrome");
  assert.equal(launch.options.acceptDownloads, false);
  assert.equal(
    launch.options.args.some((arg) => arg.includes("remote-debugging")),
    false,
  );
  assert.equal(driver.isOpen(), true);
  const page = contexts[0].page;
  assert.deepEqual(
    page.gotoLog.map((entry) => entry.url),
    ["https://music.youtube.com/"],
  );
  assert.equal(page.waitForSelectorLog[0].selector, "ytmusic-player-bar");
  assert.equal(page.bringToFrontCalls, 1, "launch brings the window to front");

  await driver.open();
  assert.equal(fake.launches.length, 1, "opening while open does not relaunch");
  assert.equal(page.bringToFrontCalls, 2, "reopen brings the window to front");

  page.state = {
    phase: "track",
    track: {
      name: "Driver Song",
      artist: "Driver Artist",
      artworkUrl: "https://lh3.googleusercontent.com/art",
      isPlaying: true,
      positionMs: 5000,
      durationMs: 10000,
    },
  };
  const state = await driver.readState();
  assert.equal(state.phase, "track");
  assert.equal(state.track.name, "Driver Song");

  await driver.command("next");
  assert.equal(page.clicks.length, 1);
  assert.equal(page.clicks[0].selector, "#next-button");

  // Route guard blocks top-level navigation outside music.youtube.com but
  // allows subresources and music.youtube.com navigations.
  const routeHandler = contexts[0].routes["**/*"];
  assert.equal(typeof routeHandler, "function");
  const evilNav = makeRoute("https://evil.example/", {
    frame: page.mainFrame(),
  });
  await routeHandler(evilNav);
  assert.deepEqual(evilNav.calls.abort, ["blockedbyclient"]);
  assert.deepEqual(evilNav.calls.continue, []);

  const accountsNav = makeRoute("https://accounts.google.com/signin", {
    frame: page.mainFrame(),
  });
  await routeHandler(accountsNav);
  assert.deepEqual(accountsNav.calls.abort, ["blockedbyclient"]);
  assert.deepEqual(accountsNav.calls.continue, []);

  const allowedNav = makeRoute("https://music.youtube.com/watch?v=1", {
    frame: page.mainFrame(),
  });
  await routeHandler(allowedNav);
  assert.deepEqual(allowedNav.calls.abort, []);
  assert.deepEqual(allowedNav.calls.continue, [true]);

  const media = makeRoute("https://rr1.googlevideo.com/videoplayback", {
    navigation: false,
    frame: page.mainFrame(),
  });
  await routeHandler(media);
  assert.deepEqual(media.calls.continue, [true]);

  // User closing the browser (context close) returns to closed and reconnects.
  contexts[0].emit("close");
  assert.equal(driver.isOpen(), false);
  assert.deepEqual(closedEvents, ["closed"]);
  assert.deepEqual(await driver.readState(), { phase: "closed", track: null });

  await driver.open();
  assert.equal(fake.launches.length, 2);
  assert.equal(fake.launches[1].profileDir, profileDir);
  assert.equal(driver.isOpen(), true);
  assert.equal(contexts[1].page.gotoLog[0].url, "https://music.youtube.com/");
  assert.equal(contexts[1].page.bringToFrontCalls, 1);

  // Closing the tab also tears down the session and reconnects next time.
  contexts[1].page.closed = true;
  contexts[1].page.emit("close");
  assert.equal(driver.isOpen(), false);
  assert.equal(closedEvents.length, 2);
  assert.equal(contexts[1].closeCalls, 1);

  await driver.open();
  assert.equal(fake.launches.length, 3);
  await driver.close();
  assert.equal(driver.isOpen(), false);
  assert.equal(contexts[2].closeCalls, 1);
  assert.equal(
    closedEvents.length,
    2,
    "explicit close does not emit a spurious close event",
  );
});

test("Chrome driver treats bringToFront failures as best-effort", async (t) => {
  const dir = tempDir(t);
  const profileDir = path.join(dir, "profile");
  const fake = createFakeChromium({
    contextFactory: () => {
      const context = createFakeContext();
      context.page.bringToFront = async () => {
        throw new Error("focus denied");
      };
      return context;
    },
  });
  const driver = createChromeDriver({ profileDir, chromium: fake.chromium });
  await driver.open();
  assert.equal(driver.isOpen(), true);
  await driver.open();
  await driver.bringToFront();
  assert.equal(fake.launches.length, 1);
  assert.equal(driver.isOpen(), true);
  await driver.close();
  assert.equal(driver.isOpen(), false);
});

test("Chrome driver cleans up failed launches and supports executable/channel overrides", async (t) => {
  const dir = tempDir(t);
  const profileDir = path.join(dir, "profile");
  const fake = createFakeChromium({ failedLaunches: 1 });
  const driver = createChromeDriver({
    profileDir,
    chromium: fake.chromium,
    headless: false,
  });
  await assert.rejects(() => driver.open(), /launch failed/);
  assert.equal(driver.isOpen(), false);
  await driver.open();
  assert.equal(driver.isOpen(), true);
  assert.equal(fake.launches.length, 2);

  assert.throws(
    () => createChromeDriver({}),
    /requires a persistent profileDir/,
  );
});
