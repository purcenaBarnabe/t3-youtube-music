import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  configFilePath,
  loadConfig,
  loadOrCreateConfig,
} from "../src/shared/config.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("config generates a random secret per install with restrictive permissions", (t) => {
  const root = tempDir(t);
  const a = loadOrCreateConfig({
    configDir: path.join(root, "a"),
    env: { T3_MUSIC_PORT: "48001" },
  });
  const b = loadOrCreateConfig({
    configDir: path.join(root, "b"),
    env: { T3_MUSIC_PORT: "48002" },
  });
  assert.equal(a.port, 48001);
  assert.equal(b.port, 48002);
  assert.match(a.secret, /^[0-9a-f]{64}$/);
  assert.notEqual(a.secret, b.secret);
  const fileA = configFilePath(path.join(root, "a"));
  assert.equal(fs.statSync(fileA).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(root, "a")).mode & 0o777, 0o700);
  assert.deepEqual(loadConfig({ configDir: path.join(root, "a") }), a);
  assert.deepEqual(loadOrCreateConfig({ configDir: path.join(root, "a") }), a);
});

test("config rejects malformed secrets, ports and invalid JSON", (t) => {
  const root = tempDir(t);
  const load = (value) => {
    const dir = path.join(root, crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    const file = configFilePath(dir);
    fs.writeFileSync(
      file,
      typeof value === "string" ? value : JSON.stringify(value),
    );
    return () => loadConfig({ configDir: dir });
  };
  assert.throws(load({ port: 47823, secret: "short" }), /secret must be/);
  assert.throws(
    load({ port: 80, secret: "a".repeat(64) }),
    /Invalid T3 Music bridge port/,
  );
  assert.throws(
    load({ port: 47900, secret: "z".repeat(64) }),
    /secret must be/,
  );
  assert.throws(load("{not-json"), /Could not read T3 Music config/);
  assert.throws(
    () =>
      loadOrCreateConfig({
        configDir: path.join(root, "x"),
        env: { T3_MUSIC_PORT: "99999" },
      }),
    /Invalid T3 Music bridge port/,
  );
});
