import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createBridge } from "../src/bridge/bridge.mjs";
import {
  createBridgeServer,
  isAllowedOrigin,
} from "../src/bridge/http-server.mjs";
import { startServer } from "../src/bridge/server.mjs";
import { SECRET_HEADER } from "../src/shared/config.mjs";
import { httpRequest, waitFor } from "./helpers/http.mjs";

const SECRET = "ab".repeat(32);

function createFakeDriver() {
  const closeListeners = new Set();
  let open = false;
  let state = { phase: "idle", track: null };
  let openCount = 0;
  let failOpen = null;
  let failCommand = null;
  let bringToFrontCalls = 0;
  let failBringToFront = false;
  let readStateOverride = null;
  let readStateError = null;
  const commands = [];

  return {
    commands,
    get openCount() {
      return openCount;
    },
    get bringToFrontCalls() {
      return bringToFrontCalls;
    },
    setState(next) {
      state = next;
    },
    setFailOpen(error) {
      failOpen = error;
    },
    setFailCommand(error) {
      failCommand = error;
    },
    setFailBringToFront(next) {
      failBringToFront = next;
    },
    setReadState(next) {
      readStateOverride = next;
    },
    setReadStateError(error) {
      readStateError = error;
    },
    triggerClose() {
      if (!open) return;
      open = false;
      for (const listener of closeListeners) listener();
    },
    driver: {
      isOpen: () => open,
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      async open() {
        openCount += 1;
        await Promise.resolve();
        if (failOpen) {
          const error = failOpen;
          failOpen = null;
          throw error;
        }
        open = true;
        state = { phase: "idle", track: null };
      },
      async bringToFront() {
        bringToFrontCalls += 1;
        if (failBringToFront) throw new Error("focus failed");
      },
      async readState() {
        if (readStateError) throw readStateError;
        if (readStateOverride) {
          return typeof readStateOverride === "function"
            ? readStateOverride()
            : readStateOverride;
        }
        if (!open) return { phase: "closed", track: null };
        return state;
      },
      async command(name) {
        if (!open) throw new Error("not open");
        if (failCommand) {
          const error = failCommand;
          failCommand = null;
          throw error;
        }
        commands.push(name);
        state = {
          ...state,
          track: state.track
            ? {
                ...state.track,
                isPlaying:
                  name === "playpause"
                    ? !state.track.isPlaying
                    : state.track.isPlaying,
              }
            : state.track,
        };
        return state;
      },
      async close() {
        open = false;
      },
    },
  };
}

async function startTestBridge(t, fake = createFakeDriver()) {
  const errors = [];
  const logger = {
    error(...args) {
      errors.push(
        args
          .map((arg) =>
            typeof arg === "string" ? arg : String(arg?.message ?? arg),
          )
          .join(" "),
      );
    },
  };
  const bridge = createBridge({ driver: fake.driver, logger });
  const config = { port: 47823, secret: SECRET };
  const server = createBridgeServer({ bridge, config, logger });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  server.expectedPort = port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const call = (options = {}) =>
    httpRequest({
      port,
      ...options,
      headers: {
        Origin: "t3code://app",
        [SECRET_HEADER]: SECRET,
        ...(options.headers || {}),
      },
    });
  return { bridge, fake, config, server, port, logger, errors, call };
}

test("bridge state is lazy: no browser launches until a command arrives", async (t) => {
  const { fake, call } = await startTestBridge(t);
  assert.equal(fake.openCount, 0);

  const initial = await call({ path: "/state" });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { phase: "closed", track: null });
  assert.equal(fake.openCount, 0);

  const opened = await call({
    method: "POST",
    path: "/command",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "open" }),
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.json.ok, true);
  assert.equal(opened.json.state.phase, "starting");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 1);

  const idle = await call({ path: "/state" });
  assert.deepEqual(idle.json, { phase: "idle", track: null });

  fake.setState({
    phase: "track",
    track: {
      name: "Song A",
      artist: "Artist B",
      artworkUrl: "https://lh3.googleusercontent.com/art",
      isPlaying: true,
      positionMs: 1000,
      durationMs: 3000,
    },
  });
  const playing = await call({ path: "/state" });
  assert.equal(playing.json.phase, "track");
  assert.equal(playing.json.track.name, "Song A");
  assert.equal(playing.json.track.artist, "Artist B");
  assert.equal(playing.json.track.isPlaying, true);
  assert.equal(playing.json.track.positionMs, 1000);
  assert.equal(playing.json.track.durationMs, 3000);

  for (const command of ["previous", "playpause", "next"]) {
    const response = await call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
  }
  assert.deepEqual(fake.commands, ["previous", "playpause", "next"]);
  assert.equal(fake.openCount, 1);

  fake.setState({
    phase: "track",
    track: {
      name: "Bad Art",
      artist: "Artist",
      artworkUrl: "https://evil.example/art.jpg",
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
    },
  });
  const badArt = await call({ path: "/state" });
  assert.equal(badArt.json.track.artworkUrl, null);
});

test("bridge reconnects after the browser closes and on lazy playback commands", async (t) => {
  const { fake, call } = await startTestBridge(t);
  const post = (command) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });

  await post("open");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 1);

  fake.triggerClose();
  const closed = await call({ path: "/state" });
  assert.deepEqual(closed.json, { phase: "closed", track: null });

  await post("open");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 2);

  fake.triggerClose();
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "closed",
    track: null,
  });

  const next = await post("next");
  assert.equal(next.status, 200);
  assert.equal(fake.openCount, 3);
  assert.deepEqual(fake.commands, ["next"]);
  assert.equal(next.json.state.phase, "idle");
});

test("bridge surfaces sanitized open failures and recovers on retry", async (t) => {
  const fake = createFakeDriver();
  const home = os.homedir();
  fake.setFailOpen(
    new Error(
      `missing chrome\nat ${home}/secret/profile\u0007 ${"x".repeat(400)}`,
    ),
  );
  const { call, errors, bridge } = await startTestBridge(t, fake);
  const post = (command) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });

  const open = await post("open");
  assert.equal(open.status, 200);
  assert.equal(open.json.state.phase, "starting");
  await waitFor(async () => {
    const state = await call({ path: "/state" });
    return state.json.phase === "error";
  });
  const failed = await call({ path: "/state" });
  assert.equal(failed.json.phase, "error");
  assert.equal(failed.json.track, null);
  assert.equal(failed.json.message, "Could not open YouTube Music");
  const serialized = JSON.stringify(failed.json);
  assert.equal(serialized.includes("missing chrome"), false);
  assert.equal(serialized.includes("secret/profile"), false);
  assert.equal(bridge.getLastError()?.message.includes("missing chrome"), true);
  assert.equal(fake.openCount, 1);

  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    /T3 Music failed to open YouTube Music: missing chrome/,
  );
  assert.equal(errors[0].includes("\n"), false);
  assert.equal(errors[0].includes("\u0007"), false);
  assert.equal(errors[0].includes(home), false);
  assert.ok(errors[0].length < 320);

  const retry = await post("open");
  assert.equal(retry.status, 200);
  assert.equal(retry.json.state.phase, "starting");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 2);
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "idle",
    track: null,
  });

  // A failed lazy playback open is also recorded and retried on the next command.
  fake.triggerClose();
  fake.setFailOpen(new Error("profile locked"));
  const failedNext = await post("next");
  assert.equal(failedNext.status, 502);
  assert.equal((await call({ path: "/state" })).json.phase, "error");
  const next = await post("next");
  assert.equal(next.status, 200);
  assert.equal(fake.openCount, 4);
  assert.deepEqual(fake.commands, ["next"]);
});

test("bridge brings an already-open window to front on open without relaunching", async (t) => {
  const { fake, call } = await startTestBridge(t);
  const post = (command) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });

  await post("open");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 1);

  const again = await post("open");
  assert.equal(again.status, 200);
  assert.equal(again.json.ok, true);
  assert.equal(again.json.state.phase, "idle");
  assert.equal(fake.openCount, 1);
  assert.equal(fake.bringToFrontCalls, 1);

  fake.setFailBringToFront(true);
  const failedFocus = await post("open");
  assert.equal(failedFocus.status, 200);
  assert.equal(failedFocus.json.state.phase, "idle");
  assert.equal(fake.bringToFrontCalls, 2);
});

test("bridge enforces host, origin and secret header", async (t) => {
  const { port, call } = await startTestBridge(t);
  const pathState = "/state";

  assert.equal(
    (await call({ path: pathState, headers: { [SECRET_HEADER]: "" } })).status,
    401,
  );
  assert.equal(
    (
      await call({
        path: pathState,
        headers: { [SECRET_HEADER]: "cd".repeat(32) },
      })
    ).status,
    401,
  );
  assert.equal(
    (await call({ path: pathState, headers: { [SECRET_HEADER]: "short" } }))
      .status,
    401,
  );
  const noSecret = await httpRequest({
    port,
    path: pathState,
    headers: { Origin: "t3code://app" },
  });
  assert.equal(noSecret.status, 401);
  assert.equal(noSecret.headers["access-control-allow-origin"], "t3code://app");

  assert.equal(
    (
      await call({
        path: pathState,
        headers: { Origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call({ path: pathState, headers: { Origin: "null" } })).status,
    403,
  );
  assert.equal(
    (await call({ path: pathState, headers: { Origin: "" } })).status,
    403,
  );
  assert.equal(
    (
      await call({
        path: pathState,
        headers: { Origin: "http://127.0.0.1.evil.example" },
      })
    ).status,
    403,
  );

  const wrongHost = await httpRequest({
    port,
    path: pathState,
    headers: {
      Host: "evil.example",
      Origin: "t3code://app",
      [SECRET_HEADER]: SECRET,
    },
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.json.error, "forbidden_host");

  const wrongPortHost = await httpRequest({
    port,
    path: pathState,
    headers: {
      Host: `127.0.0.1:${port + 1}`,
      Origin: "t3code://app",
      [SECRET_HEADER]: SECRET,
    },
  });
  assert.equal(wrongPortHost.status, 403);

  for (const origin of [
    "t3code://app",
    "t3code-dev://app",
    "http://localhost:5173",
    "http://127.0.0.1:3000",
  ]) {
    const ok = await call({ path: pathState, headers: { Origin: origin } });
    assert.equal(ok.status, 200, origin);
    assert.equal(ok.headers["access-control-allow-origin"], origin);
    assert.equal(ok.headers.vary, "Origin");
    assert.equal(ok.headers["cache-control"], "no-store");
  }
  const denied = await call({
    path: pathState,
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(denied.headers["access-control-allow-origin"], undefined);
  assert.equal(isAllowedOrigin("javascript:alert(1)"), false);
  assert.equal(isAllowedOrigin("t3code://evil"), false);
  assert.equal(isAllowedOrigin("http://user:pass@localhost:3000"), false);
});

test("bridge accepts stripped-Origin T3 requests with fixed ACAO and mandatory secret", async (t) => {
  const { port, fake } = await startTestBridge(t);

  const state = await httpRequest({
    port,
    path: "/state",
    headers: { [SECRET_HEADER]: SECRET },
  });
  assert.equal(state.status, 200);
  assert.deepEqual(state.json, { phase: "closed", track: null });
  assert.equal(state.headers["access-control-allow-origin"], "t3code://app");
  assert.equal(state.headers.vary, "Origin");
  assert.equal(state.headers["cache-control"], "no-store");

  const noSecret = await httpRequest({ port, path: "/state" });
  assert.equal(noSecret.status, 401);
  assert.equal(noSecret.json.error, "unauthorized");
  assert.equal(noSecret.headers["access-control-allow-origin"], "t3code://app");

  const wrongSecret = await httpRequest({
    port,
    path: "/state",
    headers: { [SECRET_HEADER]: "cd".repeat(32) },
  });
  assert.equal(wrongSecret.status, 401);
  assert.equal(
    wrongSecret.headers["access-control-allow-origin"],
    "t3code://app",
  );

  const wrongHost = await httpRequest({
    port,
    path: "/state",
    headers: { Host: "evil.example", [SECRET_HEADER]: SECRET },
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.json.error, "forbidden_host");
  assert.equal(wrongHost.headers["access-control-allow-origin"], undefined);

  const preflight = await httpRequest({
    port,
    method: "OPTIONS",
    path: "/command",
    headers: {
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,x-t3-music-secret",
      "Access-Control-Request-Private-Network": "true",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers["access-control-allow-origin"],
    "t3code://app",
  );
  assert.equal(
    preflight.headers["access-control-allow-private-network"],
    "true",
  );
  assert.match(preflight.headers["access-control-allow-methods"], /POST/);
  assert.match(
    preflight.headers["access-control-allow-headers"],
    /X-T3-Music-Secret/i,
  );
  assert.equal(
    preflight.headers["access-control-allow-credentials"],
    undefined,
  );
  assert.equal(preflight.text, "");
  assert.equal(fake.openCount, 0);

  const opened = await httpRequest({
    port,
    method: "POST",
    path: "/command",
    headers: {
      [SECRET_HEADER]: SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ command: "open" }),
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.json.ok, true);
  assert.equal(opened.headers["access-control-allow-origin"], "t3code://app");
  await waitFor(() => fake.driver.isOpen());
  assert.equal(fake.openCount, 1);

  for (const origin of [
    "null",
    "",
    "https://evil.example",
    "t3code://evil",
    "http://127.0.0.1.evil.example",
  ]) {
    const rejected = await httpRequest({
      port,
      path: "/state",
      headers: { Origin: origin, [SECRET_HEADER]: SECRET },
    });
    assert.equal(rejected.status, 403, `origin ${JSON.stringify(origin)}`);
    assert.equal(rejected.json.error, "forbidden_origin");
    assert.equal(rejected.headers["access-control-allow-origin"], undefined);

    const rejectedPreflight = await httpRequest({
      port,
      method: "OPTIONS",
      path: "/command",
      headers: { Origin: origin },
    });
    assert.equal(
      rejectedPreflight.status,
      403,
      `preflight ${JSON.stringify(origin)}`,
    );
    assert.equal(
      rejectedPreflight.headers["access-control-allow-origin"],
      undefined,
    );
  }
});

test("bridge handles CORS preflight without exposing state", async (t) => {
  const { port, fake } = await startTestBridge(t);
  const options = await httpRequest({
    port,
    method: "OPTIONS",
    path: "/command",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: "t3code://app",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,x-t3-music-secret",
      "Access-Control-Request-Private-Network": "true",
    },
  });
  assert.equal(options.status, 204);
  assert.equal(options.headers["access-control-allow-origin"], "t3code://app");
  assert.equal(options.headers["access-control-allow-private-network"], "true");
  assert.match(options.headers["access-control-allow-methods"], /POST/);
  assert.match(
    options.headers["access-control-allow-headers"],
    /X-T3-Music-Secret/i,
  );
  assert.equal(options.headers["access-control-allow-credentials"], undefined);
  assert.equal(options.text, "");
  assert.equal(fake.openCount, 0);

  const evilPreflight = await httpRequest({
    port,
    method: "OPTIONS",
    path: "/command",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: "https://evil.example",
    },
  });
  assert.equal(evilPreflight.status, 403);
  assert.equal(evilPreflight.headers["access-control-allow-origin"], undefined);
});

test("bridge rejects arbitrary URLs, JS API payloads and malformed commands", async (t) => {
  const { call, fake } = await startTestBridge(t);
  const post = (body, headers = {}) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  assert.equal(
    (await call({ path: "/state?url=https://evil.example" })).status,
    400,
  );
  assert.equal(
    (await call({ path: "/fetch?url=https://evil.example" })).status,
    400,
  );
  assert.equal((await call({ path: "//evil.example/state" })).status, 400);
  assert.equal((await call({ path: "/metadata" })).status, 404);
  assert.equal((await post({ command: "eval", code: "alert(1)" })).status, 400);
  assert.equal(
    (await post({ command: "open", url: "https://evil.example" })).status,
    400,
  );
  assert.equal((await post({ command: "open", js: "1+1" })).status, 400);
  assert.equal((await post({ command: "navigate" })).status, 400);
  assert.equal((await post({ command: 42 })).status, 400);
  assert.equal((await post([])).status, 400);
  assert.equal((await post("null")).status, 400);
  assert.equal((await post("{bad json")).status, 400);
  assert.equal(
    (await post({ command: "open" }, { "Content-Type": "text/plain" })).status,
    415,
  );
  assert.equal(
    (await post({ command: "open", pad: "x".repeat(2000) })).status,
    413,
  );
  assert.equal((await call({ method: "GET", path: "/command" })).status, 405);
  assert.equal(
    (
      await call({
        method: "POST",
        path: "/state",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "open" }),
      })
    ).status,
    405,
  );
  assert.equal(fake.openCount, 0);
});

test("bridge returns 502 when a playback command fails", async (t) => {
  const fake = createFakeDriver();
  const { call } = await startTestBridge(t, fake);
  await call({
    method: "POST",
    path: "/command",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "open" }),
  });
  await waitFor(() => fake.driver.isOpen());
  fake.setFailCommand(new Error("button missing"));
  const failed = await call({
    method: "POST",
    path: "/command",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "next" }),
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error, "command_failed");
  assert.equal((await call({ path: "/state" })).status, 200);
});

async function createServerFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, "config");
  const profileDir = path.join(dir, "profile");
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const selected = probe.address().port;
      probe.close(() => resolve(selected));
    });
  });
  fs.mkdirSync(configDir, { recursive: true });
  const secret = "cd".repeat(32);
  fs.writeFileSync(
    path.join(configDir, "bridge.json"),
    JSON.stringify({ port, secret }),
    { mode: 0o600 },
  );
  return { configDir, profileDir, port, secret };
}

test("bridge server binds loopback only and startServer uses persisted config", async (t) => {
  const { server } = await startTestBridge(t);
  assert.equal(server.address().address, "127.0.0.1");

  const { configDir, profileDir, port, secret } = await createServerFixture(t);
  const running = await startServer({
    configDir,
    profileDir,
    env: { T3_MUSIC_DRIVER: "isolated" },
    logger: { error() {} },
  });
  t.after(async () => {
    await running.shutdown();
  });
  assert.equal(running.server.address().address, "127.0.0.1");
  assert.equal(running.config.port, port);
  assert.equal(running.driverMode, "isolated");
  const state = await httpRequest({
    port,
    path: "/state",
    headers: { Origin: "t3code://app", [SECRET_HEADER]: secret },
  });
  assert.equal(state.status, 200);
  assert.deepEqual(state.json, { phase: "closed", track: null });
  assert.equal(fs.existsSync(profileDir), false, "profile is created lazily");
  await running.shutdown();
});

test("startServer selects the personal driver on macOS by default and isolated by env or platform", async (t) => {
  const fakeAppleScript = async () => "";
  const fakeOpenUrl = async () => {};

  {
    const { configDir, profileDir, port, secret } =
      await createServerFixture(t);
    const running = await startServer({
      configDir,
      profileDir,
      env: {},
      platform: "darwin",
      driverOptions: {
        runAppleScript: fakeAppleScript,
        openUrl: fakeOpenUrl,
      },
      logger: { error() {} },
    });
    t.after(async () => {
      await running.shutdown();
    });
    assert.equal(running.driverMode, "personal");
    assert.equal(running.driver.profileDirectory, "Default");
    const state = await httpRequest({
      port,
      path: "/state",
      headers: { Origin: "t3code://app", [SECRET_HEADER]: secret },
    });
    assert.equal(state.status, 200);
    assert.deepEqual(state.json, { phase: "closed", track: null });
    await running.shutdown();
  }

  {
    const { configDir, profileDir, port, secret } =
      await createServerFixture(t);
    const launches = [];
    const fakeChromium = {
      async launchPersistentContext(profileDir, options) {
        launches.push({ profileDir, options });
        throw new Error("should not launch");
      },
    };
    const running = await startServer({
      configDir,
      profileDir,
      env: { T3_MUSIC_DRIVER: "isolated" },
      platform: "darwin",
      driverOptions: { chromium: fakeChromium },
      logger: { error() {} },
    });
    t.after(async () => {
      await running.shutdown();
    });
    assert.equal(running.driverMode, "isolated");
    assert.equal(running.driver.profileDir, profileDir);
    const state = await httpRequest({
      port,
      path: "/state",
      headers: { Origin: "t3code://app", [SECRET_HEADER]: secret },
    });
    assert.equal(state.status, 200);
    assert.deepEqual(state.json, { phase: "closed", track: null });
    assert.equal(launches.length, 0);
    await running.shutdown();
  }

  {
    const { configDir, profileDir } = await createServerFixture(t);
    const running = await startServer({
      configDir,
      profileDir,
      env: {},
      platform: "linux",
      driverOptions: {
        chromium: {
          async launchPersistentContext() {
            throw new Error("should not launch");
          },
        },
      },
      logger: { error() {} },
    });
    t.after(async () => {
      await running.shutdown();
    });
    assert.equal(running.driverMode, "isolated");
    await running.shutdown();
  }

  {
    const { configDir, profileDir } = await createServerFixture(t);
    const running = await startServer({
      configDir,
      profileDir,
      env: {
        T3_MUSIC_DRIVER: "personal",
        T3_MUSIC_CHROME_PROFILE_DIR: "Profile 2",
      },
      platform: "linux",
      driverOptions: {
        runAppleScript: fakeAppleScript,
        openUrl: fakeOpenUrl,
      },
      logger: { error() {} },
    });
    t.after(async () => {
      await running.shutdown();
    });
    assert.equal(running.driverMode, "personal");
    assert.equal(running.driver.profileDirectory, "Profile 2");
    await running.shutdown();
  }
});

test("bridge maps setup userMessage to the launch error message and sanitizes it", async (t) => {
  const fake = createFakeDriver();
  const setupError = new Error(
    "Google Chrome is not allowing JavaScript from Apple Events.",
  );
  setupError.code = "SETUP_REQUIRED";
  setupError.userMessage = "Allow JS from Apple Events";
  fake.setFailOpen(setupError);
  const { call } = await startTestBridge(t, fake);
  const post = (command) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });

  await post("open");
  await waitFor(
    async () => (await call({ path: "/state" })).json.phase === "error",
  );
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Allow JS from Apple Events",
  });

  const noisy = new Error("open failed");
  noisy.userMessage = `  Allow\n\tJS  from\u0007 Apple Events ${"x".repeat(100)}`;
  fake.setFailOpen(noisy);
  await post("open");
  await waitFor(async () => {
    const state = await call({ path: "/state" });
    return (
      state.json.phase === "error" &&
      state.json.message !== "Allow JS from Apple Events"
    );
  });
  const sanitized = await call({ path: "/state" });
  assert.equal(sanitized.json.phase, "error");
  assert.equal(sanitized.json.track, null);
  assert.equal(sanitized.json.message.length, 80);
  assert.ok(sanitized.json.message.startsWith("Allow JS from Apple Events x"));
  assert.equal(/[\u0000-\u001f\u007f]/.test(sanitized.json.message), false);

  const blank = new Error("open failed");
  blank.userMessage = " \n\t ";
  fake.setFailOpen(blank);
  await post("open");
  await waitFor(
    async () =>
      (await call({ path: "/state" })).json.message ===
      "Could not open YouTube Music",
  );
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Could not open YouTube Music",
  });
});

test("bridge reads state when not open so existing tabs are discovered and keeps fallbacks", async (t) => {
  const fake = createFakeDriver();
  const trackState = {
    phase: "track",
    track: {
      name: "Discovered Song",
      artist: "Artist",
      artworkUrl: null,
      isPlaying: true,
      positionMs: 1000,
      durationMs: 5000,
    },
  };
  const { call } = await startTestBridge(t, fake);
  const post = (command) =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });

  fake.setReadState(trackState);
  assert.equal(fake.driver.isOpen(), false);
  const discovered = await call({ path: "/state" });
  assert.equal(discovered.status, 200);
  assert.equal(discovered.json.phase, "track");
  assert.equal(discovered.json.track.name, "Discovered Song");
  assert.equal(fake.openCount, 0, "discovery does not launch a browser");

  fake.setReadState({ phase: "closed", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "closed",
    track: null,
  });

  fake.setReadStateError(new Error("state read failed"));
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "closed",
    track: null,
  });

  await post("open");
  await waitFor(() => fake.driver.isOpen());
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "idle",
    track: null,
  });

  fake.setReadStateError(null);
  fake.setReadState({ phase: "idle", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "idle",
    track: null,
  });

  fake.triggerClose();
  fake.setReadState({ phase: "closed", track: null });
  fake.setFailOpen(new Error("launch failed"));
  await post("open");
  await waitFor(
    async () => (await call({ path: "/state" })).json.phase === "error",
  );
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Could not open YouTube Music",
  });

  fake.setReadState(trackState);
  assert.equal((await call({ path: "/state" })).json.phase, "track");
  fake.setReadState({ phase: "closed", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "closed",
    track: null,
  });
});

test("bridge keeps setup errors visible while the personal driver still tracks the tab", async (t) => {
  const setupError = new Error(
    "Google Chrome is not allowing JavaScript from Apple Events.",
  );
  setupError.code = "SETUP_REQUIRED";
  setupError.userMessage = "Allow JS from Apple Events";
  let open = false;
  let readStateImpl = async () => {
    throw setupError;
  };
  const driver = {
    isOpen: () => open,
    onClose() {
      return () => {};
    },
    async open() {
      open = true;
      throw setupError;
    },
    async bringToFront() {},
    async readState() {
      return readStateImpl();
    },
    async command() {},
    async close() {
      open = false;
    },
  };
  const bridge = createBridge({ driver, logger: { error() {} } });
  const config = { port: 47823, secret: SECRET };
  const server = createBridgeServer({ bridge, config, logger: { error() {} } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  server.expectedPort = port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const call = (options = {}) =>
    httpRequest({
      port,
      ...options,
      headers: {
        Origin: "t3code://app",
        [SECRET_HEADER]: SECRET,
        ...(options.headers || {}),
      },
    });
  const postOpen = () =>
    call({
      method: "POST",
      path: "/command",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "open" }),
    });

  const first = await postOpen();
  assert.equal(first.status, 200);
  assert.equal(first.json.state.phase, "starting");
  await waitFor(
    async () => (await call({ path: "/state" })).json.phase === "error",
  );
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Allow JS from Apple Events",
  });
  assert.equal(driver.isOpen(), true);

  readStateImpl = async () => ({ phase: "idle", track: null });
  const retry = await postOpen();
  assert.equal(retry.status, 200);
  assert.equal(retry.json.state.phase, "idle");
  assert.equal((await call({ path: "/state" })).json.phase, "idle");
});

test("bridge maps a setup error raised by a later state read and clears it after recovery", async (t) => {
  const fake = createFakeDriver();
  const trackState = {
    phase: "track",
    track: {
      name: "Before Toggle",
      artist: "",
      artworkUrl: null,
      isPlaying: true,
      positionMs: 0,
      durationMs: 1000,
    },
  };
  const setupError = new Error(
    "Google Chrome is not allowing JavaScript from Apple Events.",
  );
  setupError.code = "SETUP_REQUIRED";
  setupError.userMessage = "Allow JS from Apple Events";
  const { call, bridge } = await startTestBridge(t, fake);

  fake.setReadState(trackState);
  assert.equal((await call({ path: "/state" })).json.phase, "track");

  fake.setReadStateError(setupError);
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Allow JS from Apple Events",
  });
  assert.equal(bridge.getLastError(), setupError);
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Allow JS from Apple Events",
  });

  fake.setReadStateError(null);
  fake.setReadState({ phase: "closed", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Allow JS from Apple Events",
  });

  fake.setReadState({ phase: "idle", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "idle",
    track: null,
  });

  const messageOnly = new Error("state read failed");
  messageOnly.userMessage = "  Setup\n needed\u0007 now  ";
  fake.setReadStateError(messageOnly);
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "error",
    track: null,
    message: "Setup needed now",
  });

  fake.setReadStateError(null);
  fake.setReadState({ phase: "idle", track: null });
  assert.deepEqual((await call({ path: "/state" })).json, {
    phase: "idle",
    track: null,
  });
});
