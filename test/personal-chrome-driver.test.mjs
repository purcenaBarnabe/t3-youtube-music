import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOpenArgs,
  createPersonalChromeDriver,
} from "../src/bridge/personal-chrome-driver.mjs";
import {
  CONTROL_SELECTORS,
  MUSIC_URL,
} from "../src/bridge/youtube-music.mjs";

const WINDOW_ID = "654534898";
const TAB_ID = "981234567";
const OTHER_WINDOW_ID = "111222333";
const OTHER_TAB_ID = "444555666";

function tabLine(windowId, tabId, url = MUSIC_URL) {
  return `${windowId}\x1e${tabId}\x1e${url}`;
}

function osascriptError({ stderr = "", message } = {}) {
  const error = new Error(
    message ?? `Command failed: osascript -e ...\n${stderr}`,
  );
  if (stderr) error.stderr = stderr;
  return error;
}

function createHarness({
  list = [""],
  execute = ['{"phase":"idle","track":null}'],
  activate = [""],
  openUrlImpl,
} = {}) {
  const calls = [];
  const openCalls = [];
  const queues = {
    "list-tabs": { entries: [...list], index: 0 },
    "execute-js": { entries: [...execute], index: 0 },
    "activate-tab": { entries: [...activate], index: 0 },
  };
  function nextEntry(label) {
    const queue = queues[label];
    const entry =
      queue.entries[Math.min(queue.index, queue.entries.length - 1)];
    queue.index += 1;
    return entry;
  }
  const runAppleScript = async (script, args = []) => {
    const match = String(script).match(/^-- t3m:([a-z-]+)/);
    const label = match ? match[1] : null;
    calls.push({ label, script, args });
    if (!label || !queues[label]) {
      throw new Error(`Unexpected AppleScript call: ${label ?? script}`);
    }
    const entry = nextEntry(label);
    if (entry instanceof Error) throw entry;
    if (typeof entry === "function") return entry({ args, script });
    return entry;
  };
  const openUrl = async (url) => {
    openCalls.push(url);
    if (openUrlImpl) return openUrlImpl(url);
  };
  return {
    calls,
    openCalls,
    runAppleScript,
    openUrl,
    setQueue(label, entries) {
      queues[label] = { entries: [...entries], index: 0 };
    },
    callsOf(label) {
      return calls.filter((call) => call.label === label);
    },
  };
}

function createDriver(harness, options = {}) {
  return createPersonalChromeDriver({
    runAppleScript: harness.runAppleScript,
    openUrl: harness.openUrl,
    findPollMs: 1,
    findTimeoutMs: 50,
    ...options,
  });
}

test("buildOpenArgs builds exact open arguments and supports profile overrides", () => {
  assert.deepEqual(buildOpenArgs({ url: MUSIC_URL }), [
    "-na",
    "Google Chrome",
    "--args",
    "--profile-directory=Default",
    MUSIC_URL,
  ]);
  assert.deepEqual(
    buildOpenArgs({
      appName: "Chromium",
      profileDirectory: "Profile 2",
      url: MUSIC_URL,
    }),
    ["-na", "Chromium", "--args", "--profile-directory=Profile 2", MUSIC_URL],
  );
});

test("personal driver resolves profileDirectory from option, env or Default", () => {
  const previous = process.env.T3_MUSIC_CHROME_PROFILE_DIR;
  try {
    delete process.env.T3_MUSIC_CHROME_PROFILE_DIR;
    const harness = createHarness();
    const defaults = createPersonalChromeDriver({
      runAppleScript: harness.runAppleScript,
      openUrl: harness.openUrl,
    });
    assert.equal(defaults.profileDirectory, "Default");

    process.env.T3_MUSIC_CHROME_PROFILE_DIR = "Profile 7";
    const fromEnv = createPersonalChromeDriver({
      runAppleScript: harness.runAppleScript,
      openUrl: harness.openUrl,
    });
    assert.equal(fromEnv.profileDirectory, "Profile 7");

    const explicit = createPersonalChromeDriver({
      profileDirectory: "Profile 9",
      runAppleScript: harness.runAppleScript,
      openUrl: harness.openUrl,
    });
    assert.equal(explicit.profileDirectory, "Profile 9");
  } finally {
    if (previous === undefined) delete process.env.T3_MUSIC_CHROME_PROFILE_DIR;
    else process.env.T3_MUSIC_CHROME_PROFILE_DIR = previous;
  }
});

test("open with no existing tab opens Chrome, polls, probes state and activates the tab", async () => {
  const state = {
    phase: "track",
    track: {
      name: "Song",
      artist: "Artist",
      artworkUrl: null,
      isPlaying: true,
      positionMs: 1,
      durationMs: 2,
    },
  };
  const harness = createHarness({
    list: ["", tabLine(WINDOW_ID, TAB_ID)],
    execute: [JSON.stringify(state)],
  });
  const driver = createDriver(harness);
  assert.equal(driver.isOpen(), false);
  await driver.open();
  assert.equal(driver.isOpen(), true);
  assert.deepEqual(harness.openCalls, [MUSIC_URL]);
  const listCalls = harness.callsOf("list-tabs");
  assert.ok(listCalls.length >= 2, "polls after opening Chrome");
  assert.deepEqual(listCalls[0].args, [MUSIC_URL]);
  const execCalls = harness.callsOf("execute-js");
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args.slice(0, 2), [WINDOW_ID, TAB_ID]);
  assert.match(execCalls[0].args[2], /JSON\.stringify\(\(/);
  assert.match(execCalls[0].args[2], /extractStateFromDocument/);
  assert.match(execCalls[0].args[2], /\(document, window\)/);
  const activateCalls = harness.callsOf("activate-tab");
  assert.equal(activateCalls.length, 1);
  assert.deepEqual(activateCalls[0].args, [WINDOW_ID, TAB_ID]);
});

test("open uses an existing tab without opening Chrome", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  await driver.open();
  assert.equal(driver.isOpen(), true);
  assert.deepEqual(harness.openCalls, []);
  assert.equal(harness.callsOf("list-tabs").length, 1);
  assert.equal(harness.callsOf("execute-js").length, 1);
  assert.equal(harness.callsOf("activate-tab").length, 1);
});

test("open is single-flight while finding and probing the tab", async () => {
  const harness = createHarness({
    list: ["", tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  await Promise.all([driver.open(), driver.open()]);
  assert.equal(harness.openCalls.length, 1);
  assert.equal(harness.callsOf("execute-js").length, 1);
  assert.equal(harness.callsOf("activate-tab").length, 1);
  assert.equal(driver.isOpen(), true);
});

test("open times out with a clear error when the tab never appears", async () => {
  const harness = createHarness({ list: [""] });
  const driver = createDriver(harness, { findTimeoutMs: 0, findPollMs: 1 });
  await assert.rejects(
    () => driver.open(),
    /Could not find the YouTube Music tab in Google Chrome/,
  );
  assert.deepEqual(harness.openCalls, [MUSIC_URL]);
  assert.equal(driver.isOpen(), false);
  assert.equal(harness.callsOf("execute-js").length, 0);
  assert.equal(harness.callsOf("activate-tab").length, 0);
});

test("setup error maps to SETUP_REQUIRED and retry reuses the tracked tab", async () => {
  const stderr =
    "execution error: Google Chrome got an error: Executing JavaScript through AppleScript is turned off. (-12)";
  const state = {
    phase: "track",
    track: {
      name: "Retry Song",
      artist: "",
      artworkUrl: null,
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
    },
  };
  const harness = createHarness({
    list: ["", tabLine(WINDOW_ID, TAB_ID)],
    execute: [osascriptError({ stderr }), JSON.stringify(state)],
  });
  const driver = createDriver(harness);
  let error;
  try {
    await driver.open();
    assert.fail("expected setup error");
  } catch (caught) {
    error = caught;
  }
  assert.equal(error.code, "SETUP_REQUIRED");
  assert.equal(error.userMessage, "Allow JS from Apple Events");
  assert.match(error.message, /Allow JavaScript from Apple Events/);
  assert.equal(driver.isOpen(), true, "keeps tracking the tab after setup error");
  assert.equal(harness.openCalls.length, 1);
  assert.equal(harness.callsOf("activate-tab").length, 0);

  await driver.open();
  assert.equal(harness.openCalls.length, 1, "retry does not open Chrome again");
  assert.equal(harness.callsOf("activate-tab").length, 1);
  assert.equal(harness.callsOf("execute-js").length, 2);
  assert.deepEqual(await driver.readState(), state);
});

test("setup error detects the osascript error code 12 from stderr or message", async () => {
  const failures = [
    osascriptError({ stderr: "execution error: something failed (12)" }),
    osascriptError({
      stderr: "",
      message: "execution error: something failed (12)",
    }),
  ];
  for (const failure of failures) {
    const harness = createHarness({
      list: [tabLine(WINDOW_ID, TAB_ID)],
      execute: [failure],
    });
    const driver = createDriver(harness);
    await assert.rejects(
      () => driver.open(),
      (error) =>
        error.code === "SETUP_REQUIRED" &&
        error.userMessage === "Allow JS from Apple Events",
    );
    assert.equal(driver.isOpen(), true);
    assert.deepEqual(harness.openCalls, []);
  }
});

test("readState discovers an existing tab and returns parsed state", async () => {
  const state = {
    phase: "track",
    track: {
      name: "Discovered",
      artist: "Artist",
      artworkUrl: "https://lh3.googleusercontent.com/a",
      isPlaying: true,
      positionMs: 1000,
      durationMs: 5000,
    },
  };
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: [JSON.stringify(state)],
  });
  const driver = createDriver(harness);
  assert.equal(driver.isOpen(), false);
  assert.deepEqual(await driver.readState(), state);
  assert.equal(driver.isOpen(), true);
  assert.equal(harness.callsOf("list-tabs").length, 1);
  const exec = harness.callsOf("execute-js")[0];
  assert.deepEqual(exec.args.slice(0, 2), [WINDOW_ID, TAB_ID]);
  assert.match(exec.args[2], /extractStateFromDocument/);
  assert.deepEqual(harness.openCalls, []);
});

test("readState treats empty or invalid state output as idle", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ["", "not json", "null"],
  });
  const driver = createDriver(harness);
  for (let index = 0; index < 3; index += 1) {
    assert.deepEqual(await driver.readState(), {
      phase: "idle",
      track: null,
    });
  }
  assert.equal(driver.isOpen(), true);
});

test("readState propagates setup errors and keeps the discovered tab tracked", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: [
      osascriptError({
        stderr:
          "execution error: Executing JavaScript through AppleScript is turned off. (-12)",
      }),
      '{"phase":"idle","track":null}',
    ],
  });
  const driver = createDriver(harness);
  await assert.rejects(
    () => driver.readState(),
    (error) =>
      error.code === "SETUP_REQUIRED" &&
      error.userMessage === "Allow JS from Apple Events",
  );
  assert.equal(driver.isOpen(), true);
  assert.deepEqual(await driver.readState(), { phase: "idle", track: null });
});

test("readState clears tracking and emits closed when the tab is gone", async () => {
  const gone = osascriptError({
    stderr:
      "execution error: Google Chrome got an error: Can't get tab id 981234567 of window id 654534898. (-1728)",
  });
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID), ""],
    execute: ['{"phase":"idle","track":null}', gone],
  });
  const driver = createDriver(harness);
  const closedEvents = [];
  const unsubscribe = driver.onClose(() => closedEvents.push("closed"));
  assert.deepEqual(await driver.readState(), { phase: "idle", track: null });
  assert.equal(driver.isOpen(), true);
  assert.deepEqual(await driver.readState(), { phase: "closed", track: null });
  assert.equal(driver.isOpen(), false);
  assert.deepEqual(closedEvents, ["closed"]);
  assert.deepEqual(await driver.readState(), { phase: "closed", track: null });
  assert.deepEqual(closedEvents, ["closed"]);
  unsubscribe();
});

test("readState recognizes all tab-gone osascript error shapes", async () => {
  const variants = [
    "execution error: Can't get tab id 1 of window id 2",
    "execution error: Can't get window id 2",
    "execution error: something (-1728)",
  ];
  for (const stderr of variants) {
    const harness = createHarness({
      list: [tabLine(WINDOW_ID, TAB_ID)],
      execute: [
        '{"phase":"idle","track":null}',
        osascriptError({ stderr }),
      ],
    });
    const driver = createDriver(harness);
    await driver.readState();
    assert.deepEqual(await driver.readState(), {
      phase: "closed",
      track: null,
    });
    assert.equal(driver.isOpen(), false);
  }
});

test("readState returns closed without tracking when no YouTube Music tab exists", async () => {
  const harness = createHarness({
    list: [""],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  assert.deepEqual(await driver.readState(), {
    phase: "closed",
    track: null,
  });
  assert.equal(driver.isOpen(), false);
  assert.equal(harness.callsOf("list-tabs").length, 1);
  assert.equal(harness.callsOf("execute-js").length, 0);
});

test("command clicks the known control selectors and returns when clicked", async () => {
  for (const command of ["previous", "playpause", "next"]) {
    const harness = createHarness({
      list: [tabLine(WINDOW_ID, TAB_ID)],
      execute: ['{"phase":"idle","track":null}', "clicked"],
    });
    const driver = createDriver(harness);
    await driver.open();
    await driver.command(command);
    const exec = harness.callsOf("execute-js");
    assert.equal(exec.length, 2);
    const js = exec[1].args[2];
    for (const selector of CONTROL_SELECTORS[command]) {
      assert.ok(
        js.includes(JSON.stringify(selector)),
        `missing selector ${selector}`,
      );
    }
    assert.match(js, /document\.querySelector/);
    assert.ok(js.includes('el.closest("button, tp-yt-paper-icon-button") || el'));
    assert.ok(js.includes('"clicked"'));
  }
});

test("command falls back to keyboard events when no control is found", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}', "missing", "key"],
  });
  const driver = createDriver(harness);
  await driver.open();
  await driver.command("playpause");
  const exec = harness.callsOf("execute-js");
  assert.equal(exec.length, 3);
  const js = exec[2].args[2];
  assert.match(js, /KeyboardEvent\("keydown"/);
  assert.match(js, /KeyboardEvent\("keyup"/);
  assert.ok(js.includes('key: "k"'));
  assert.ok(js.includes("shiftKey: false"));
  assert.ok(js.includes("bubbles: true"));
  assert.ok(js.includes("document.body || document"));
  assert.ok(js.includes('"key"'));
});

test("command fallback keys parse Shift shortcuts", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}', "missing", "key"],
  });
  const driver = createDriver(harness);
  await driver.open();
  await driver.command("next");
  const js = harness.callsOf("execute-js")[2].args[2];
  assert.ok(js.includes('key: "N"'));
  assert.ok(js.includes("shiftKey: true"));
});

test("command throws when both click and fallback key fail", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}', "missing", "not-key"],
  });
  const driver = createDriver(harness);
  await driver.open();
  await assert.rejects(
    () => driver.command("next"),
    /Could not find the YouTube Music next control/,
  );
});

test("command clears tracking and reports closed when the tab is gone", async () => {
  const gone = osascriptError({
    stderr:
      "execution error: Google Chrome got an error: Can't get tab id 981234567 of window id 654534898. (-1728)",
  });
  const cases = [
    [gone],
    ["missing", gone],
  ];
  for (const entries of cases) {
    const harness = createHarness({
      list: [tabLine(WINDOW_ID, TAB_ID)],
      execute: ['{"phase":"idle","track":null}', ...entries],
    });
    const driver = createDriver(harness);
    const closedEvents = [];
    driver.onClose(() => closedEvents.push("closed"));
    await driver.open();
    assert.equal(driver.isOpen(), true);
    await assert.rejects(
      () => driver.command("playpause"),
      /YouTube Music is not open/,
    );
    assert.equal(driver.isOpen(), false);
    assert.deepEqual(closedEvents, ["closed"]);
    assert.deepEqual(harness.openCalls, []);
  }
});

test("command rejects unsupported commands and when no tab is tracked", async () => {
  const harness = createHarness();
  const driver = createDriver(harness);
  await assert.rejects(
    () => driver.command("open"),
    /Unsupported playback command/,
  );
  assert.equal(harness.calls.length, 0);
  await assert.rejects(
    () => driver.command("playpause"),
    /YouTube Music is not open/,
  );
  assert.equal(harness.calls.length, 0);
});

test("bringToFront verifies the tracked tab and activates it or clears tracking if gone", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID), tabLine(WINDOW_ID, TAB_ID), ""],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  const closedEvents = [];
  driver.onClose(() => closedEvents.push("closed"));

  await driver.bringToFront();
  assert.equal(harness.calls.length, 0, "not tracked is a no-op");

  await driver.open();
  const listBefore = harness.callsOf("list-tabs").length;
  await driver.bringToFront();
  assert.equal(harness.callsOf("list-tabs").length, listBefore + 1);
  assert.deepEqual(harness.callsOf("activate-tab").at(-1).args, [
    WINDOW_ID,
    TAB_ID,
  ]);

  await driver.bringToFront();
  assert.equal(driver.isOpen(), false);
  assert.deepEqual(closedEvents, ["closed"]);
  assert.deepEqual(harness.openCalls, [], "never opens a replacement tab");
});

test("bringToFront clears stale tracking even if another YouTube Music tab exists", async () => {
  const harness = createHarness({
    list: [
      tabLine(WINDOW_ID, TAB_ID),
      tabLine(OTHER_WINDOW_ID, OTHER_TAB_ID),
    ],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  await driver.open();
  const activateCount = harness.callsOf("activate-tab").length;
  await driver.bringToFront();
  assert.equal(driver.isOpen(), false);
  assert.equal(harness.callsOf("activate-tab").length, activateCount);
});

test("close clears tracking without running AppleScript or closing Chrome", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  const closedEvents = [];
  driver.onClose(() => closedEvents.push("closed"));
  await driver.open();
  const callsBefore = harness.calls.length;
  await driver.close();
  assert.equal(driver.isOpen(), false);
  assert.equal(harness.calls.length, callsBefore);
  assert.deepEqual(closedEvents, []);
  assert.equal(harness.openCalls.length, 0);
  for (const call of harness.calls) {
    assert.doesNotMatch(call.script, /\b(?:quit|close)\b/i);
  }
});

test("AppleScript sources are static labelled programs that pass dynamic values as argv", async () => {
  const stateJson = JSON.stringify({ phase: "idle", track: null });
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: [stateJson],
  });
  const driver = createDriver(harness);
  await driver.open();
  await driver.readState();
  await driver.bringToFront();
  for (const call of harness.calls) {
    assert.match(call.script, /^-- t3m:(list-tabs|execute-js|activate-tab)\n/);
    assert.match(call.script, /on run argv/);
    assert.equal(call.script.includes(WINDOW_ID), false);
    assert.equal(call.script.includes(TAB_ID), false);
    assert.equal(call.script.includes(stateJson), false);
    assert.equal(call.script.includes(MUSIC_URL), false);
  }
  const listCall = harness.callsOf("list-tabs")[0];
  assert.deepEqual(listCall.args, [MUSIC_URL]);
  assert.match(listCall.script, /item 1 of argv/);
  const execCall = harness.callsOf("execute-js")[0];
  assert.equal(execCall.args[0], WINDOW_ID);
  assert.equal(execCall.args[1], TAB_ID);
  assert.match(execCall.args[2], /JSON\.stringify/);
  assert.match(execCall.script, /item 1 of argv/);
  assert.match(execCall.script, /item 2 of argv/);
  assert.match(execCall.script, /item 3 of argv/);
  const activateCall = harness.callsOf("activate-tab")[0];
  assert.deepEqual(activateCall.args, [WINDOW_ID, TAB_ID]);
  assert.match(activateCall.script, /item 1 of argv/);
  assert.match(activateCall.script, /item 2 of argv/);
});

test("activate-tab script sets active tab via resolved tab reference, not index of tab id", async () => {
  const harness = createHarness({
    list: [tabLine(WINDOW_ID, TAB_ID)],
    execute: ['{"phase":"idle","track":null}'],
  });
  const driver = createDriver(harness);
  await driver.open();
  await driver.bringToFront();
  const activateCalls = harness.callsOf("activate-tab");
  assert.equal(activateCalls.length, 2);
  for (const call of activateCalls) {
    assert.match(call.script, /^-- t3m:activate-tab\n/);
    assert.ok(
      call.script.includes("set w to window id wid"),
      "resolves window by id",
    );
    assert.ok(
      call.script.includes("set t to tab id tid of w"),
      "resolves tab by id inside window",
    );
    assert.ok(
      call.script.includes("set active tab of w to t"),
      "sets active tab to the tab object",
    );
    assert.ok(
      !call.script.includes("index of tab id"),
      "must not use index of tab id",
    );
    assert.ok(
      !call.script.includes("active tab index"),
      "must not use active tab index",
    );
    assert.ok(call.script.includes("set index of w to 1"));
    assert.ok(call.script.includes("activate"));
    assert.deepEqual(call.args, [WINDOW_ID, TAB_ID]);
  }
});
