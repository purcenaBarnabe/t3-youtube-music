import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  fileSha256,
  rebuildIfUpdated,
  stampPathFor,
  STAMP_FILE_NAME,
} from "../scripts/rebuild-on-update.mjs";
import { hasInjectedWidget } from "../src/build/inject.mjs";
import { writeTestAsar } from "./helpers/asar-writer.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-rebuild-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePortalAsar(asarPath, marker) {
  writeTestAsar(asarPath, {
    files: {
      "apps/server/dist/client/index.html": `<!doctype html><html><head><title>T3 ${marker}</title></head><body><div id="root"></div></body></html>`,
      "apps/server/dist/client/assets/main-${marker}.js": `console.log(${JSON.stringify(marker)});`,
    },
  });
}

function silentLogger() {
  const lines = [];
  return {
    lines,
    info: (message) => lines.push(String(message)),
    error: (message) => lines.push(String(message)),
  };
}

function configScriptSecret(appDir) {
  const text = fs.readFileSync(
    path.join(appDir, "dist", "music", "config.js"),
    "utf8",
  );
  const match = text.match(/"secret":"([0-9a-f]{64})"/);
  assert.ok(match, "config.js contains a secret");
  return match[1];
}

test("rebuildIfUpdated builds dist once and records the installed asar stamp", (t) => {
  const appDir = tempDir(t);
  const asarPath = path.join(appDir, "fake-app.asar");
  const configDir = path.join(appDir, "config");
  writePortalAsar(asarPath, "first");
  const logger = silentLogger();

  const result = rebuildIfUpdated({
    appDir,
    asarPath,
    configDir,
    logger,
  });

  assert.equal(result.status, "rebuilt");
  assert.equal(result.asarSha256, fileSha256(asarPath));
  const indexHtml = fs.readFileSync(
    path.join(appDir, "dist", "index.html"),
    "utf8",
  );
  assert.match(indexHtml, /T3 first/);
  assert.ok(hasInjectedWidget(indexHtml));
  assert.ok(
    fs.existsSync(path.join(appDir, "dist", "music", "widget.js")),
    "widget asset copied",
  );
  assert.ok(
    fs.existsSync(path.join(appDir, "dist", "music", "config.js")),
    "per-install config written",
  );

  const stampPath = stampPathFor(appDir);
  assert.equal(stampPath, path.join(appDir, STAMP_FILE_NAME));
  const stamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
  assert.equal(stamp.asarPath, asarPath);
  assert.equal(stamp.asarSha256, result.asarSha256);
  assert.equal(stamp.configDir, configDir);
  assert.equal(stamp.outDir, path.join(appDir, "dist"));
  assert.match(logger.lines.at(-1), /rebuilt/);
});

test("rebuildIfUpdated skips when dist and stamp already match the installed asar", (t) => {
  const appDir = tempDir(t);
  const asarPath = path.join(appDir, "fake-app.asar");
  const configDir = path.join(appDir, "config");
  writePortalAsar(asarPath, "same");
  const first = rebuildIfUpdated({
    appDir,
    asarPath,
    configDir,
    logger: silentLogger(),
  });
  assert.equal(first.status, "rebuilt");
  const stampBefore = fs.readFileSync(stampPathFor(appDir), "utf8");
  const distStatBefore = fs.statSync(path.join(appDir, "dist", "index.html"));

  const logger = silentLogger();
  const second = rebuildIfUpdated({ appDir, asarPath, configDir, logger });

  assert.equal(second.status, "unchanged");
  assert.equal(second.asarSha256, first.asarSha256);
  assert.match(logger.lines.at(-1), /already up to date/);
  assert.equal(fs.readFileSync(stampPathFor(appDir), "utf8"), stampBefore);
  const distStatAfter = fs.statSync(path.join(appDir, "dist", "index.html"));
  assert.equal(
    distStatAfter.ino,
    distStatBefore.ino,
    "dist directory not replaced",
  );
});

test("rebuildIfUpdated rebuilds when the installed asar changes and keeps the bridge secret", (t) => {
  const appDir = tempDir(t);
  const asarPath = path.join(appDir, "fake-app.asar");
  const configDir = path.join(appDir, "config");
  writePortalAsar(asarPath, "one");
  rebuildIfUpdated({ appDir, asarPath, configDir, logger: silentLogger() });
  const secretBefore = configScriptSecret(appDir);
  const oldHash = fileSha256(asarPath);

  writePortalAsar(asarPath, "two");
  const newHash = fileSha256(asarPath);
  assert.notEqual(newHash, oldHash);

  const result = rebuildIfUpdated({
    appDir,
    asarPath,
    configDir,
    logger: silentLogger(),
  });

  assert.equal(result.status, "rebuilt");
  assert.equal(result.asarSha256, newHash);
  const indexHtml = fs.readFileSync(
    path.join(appDir, "dist", "index.html"),
    "utf8",
  );
  assert.match(indexHtml, /T3 two/);
  assert.doesNotMatch(indexHtml, /T3 one/);
  assert.equal(
    configScriptSecret(appDir),
    secretBefore,
    "existing per-install secret is reused",
  );
  const stamp = JSON.parse(fs.readFileSync(stampPathFor(appDir), "utf8"));
  assert.equal(stamp.asarSha256, newHash);
});

test("rebuildIfUpdated rebuilds when dist or the stamp is missing or corrupt", (t) => {
  const appDir = tempDir(t);
  const asarPath = path.join(appDir, "fake-app.asar");
  const configDir = path.join(appDir, "config");
  writePortalAsar(asarPath, "check");

  rebuildIfUpdated({ appDir, asarPath, configDir, logger: silentLogger() });
  fs.rmSync(path.join(appDir, "dist", "music", "widget.js"));
  assert.equal(
    rebuildIfUpdated({ appDir, asarPath, configDir, logger: silentLogger() })
      .status,
    "rebuilt",
    "missing widget asset triggers a rebuild",
  );
  assert.ok(fs.existsSync(path.join(appDir, "dist", "music", "widget.js")));

  fs.writeFileSync(stampPathFor(appDir), "{not json");
  assert.equal(
    rebuildIfUpdated({ appDir, asarPath, configDir, logger: silentLogger() })
      .status,
    "rebuilt",
    "corrupt stamp triggers a rebuild",
  );

  fs.rmSync(stampPathFor(appDir));
  assert.equal(
    rebuildIfUpdated({ appDir, asarPath, configDir, logger: silentLogger() })
      .status,
    "rebuilt",
    "missing stamp triggers a rebuild",
  );
});

test("rebuildIfUpdated --force rebuilds and configDir changes trigger a rebuild", (t) => {
  const appDir = tempDir(t);
  const asarPath = path.join(appDir, "fake-app.asar");
  writePortalAsar(asarPath, "force");
  const configA = path.join(appDir, "config-a");
  const configB = path.join(appDir, "config-b");

  rebuildIfUpdated({
    appDir,
    asarPath,
    configDir: configA,
    logger: silentLogger(),
  });
  const secretA = configScriptSecret(appDir);

  assert.equal(
    rebuildIfUpdated({
      appDir,
      asarPath,
      configDir: configA,
      force: true,
      logger: silentLogger(),
    }).status,
    "rebuilt",
  );

  const switched = rebuildIfUpdated({
    appDir,
    asarPath,
    configDir: configB,
    logger: silentLogger(),
  });
  assert.equal(switched.status, "rebuilt");
  assert.notEqual(configScriptSecret(appDir), secretA);
  const stamp = JSON.parse(fs.readFileSync(stampPathFor(appDir), "utf8"));
  assert.equal(stamp.configDir, configB);
});

test("rebuildIfUpdated throws when the installed asar is missing without writing a stamp", (t) => {
  const appDir = tempDir(t);
  const configDir = path.join(appDir, "config");
  const missing = path.join(appDir, "missing.asar");

  assert.throws(
    () =>
      rebuildIfUpdated({
        appDir,
        asarPath: missing,
        configDir,
        logger: silentLogger(),
      }),
    /app\.asar was not found/,
  );
  assert.equal(fs.existsSync(stampPathFor(appDir)), false);
  assert.equal(fs.existsSync(path.join(appDir, "dist")), false);
});

test("fileSha256 and stampPathFor match Node crypto and the app directory", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "blob.bin");
  fs.writeFileSync(file, "hello");
  const expected = crypto.createHash("sha256").update("hello").digest("hex");
  assert.equal(fileSha256(file), expected);
  assert.equal(stampPathFor(dir), path.join(dir, ".dist-stamp.json"));
});
