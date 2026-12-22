import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build, DEFAULT_ASAR_PATH } from "../scripts/build.mjs";
import {
  hasInjectedWidget,
  injectWidget,
  INJECTED_SNIPPET,
} from "../src/build/inject.mjs";
import { writeTestAsar } from "./helpers/asar-writer.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3m-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

test("injectWidget is idempotent and places assets in head", () => {
  const html =
    "<!doctype html><html><head><title>T3</title></head><body><div id=root></div></body></html>";
  const once = injectWidget(html);
  const twice = injectWidget(once);
  assert.equal(once, twice);
  assert.deepEqual(twice.match(/t3-music:start/g).length, 1);
  assert.ok(twice.indexOf(INJECTED_SNIPPET) < twice.indexOf("</head>"));
  assert.ok(hasInjectedWidget(twice));
  assert.equal(hasInjectedWidget(html), false);
  assert.throws(
    () => injectWidget("<html><body></body></html>"),
    /no <\/head>/,
  );
});

test("build extracts only the web dist, injects widget assets and keeps per-install secret", (t) => {
  const dir = tempDir(t);
  const asarPath = path.join(dir, "app.asar");
  writeTestAsar(asarPath, {
    files: {
      "package.json": JSON.stringify({ name: "fake-t3" }),
      "apps/desktop/dist-electron/main.cjs": "console.log('desktop')",
      "apps/server/dist/server.mjs": "console.log('server')",
      "apps/server/dist/client/index.html":
        '<!doctype html><html><head><title>T3 Code</title></head><body><div id="root"></div></body></html>',
      "apps/server/dist/client/assets/main-abc123.js": "console.log('web');",
      "apps/server/dist/client/favicon.ico": "icon",
    },
    unpacked: {
      "apps/server/dist/client/assets/font-xyz.woff2": "unpacked-font-bytes",
    },
  });
  const originalHash = sha256(asarPath);
  const outDir = path.join(dir, "dist");
  const configDir = path.join(dir, "config");

  const result = build({
    asarPath,
    outDir,
    configDir,
    env: { T3_MUSIC_PORT: "48222" },
  });

  assert.equal(result.files, 4);
  assert.equal(result.port, 48222);
  assert.equal(result.outDir, outDir);
  assert.ok(fs.existsSync(path.join(outDir, "index.html")));
  assert.ok(fs.existsSync(path.join(outDir, "assets", "main-abc123.js")));
  assert.equal(
    fs.readFileSync(path.join(outDir, "assets", "font-xyz.woff2"), "utf8"),
    "unpacked-font-bytes",
  );
  assert.equal(fs.existsSync(path.join(outDir, "server.mjs")), false);
  assert.equal(fs.existsSync(path.join(outDir, "apps")), false);
  assert.equal(fs.existsSync(path.join(outDir, "main.cjs")), false);
  assert.equal(sha256(asarPath), originalHash, "installed asar is untouched");

  const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.ok(hasInjectedWidget(indexHtml));
  assert.ok(indexHtml.includes('<div id="root"></div>'));
  assert.equal(indexHtml.match(/t3-music:start/g).length, 1);
  assert.ok(
    indexHtml.indexOf("/music/widget.css") < indexHtml.indexOf("</head>"),
  );

  assert.ok(fs.existsSync(path.join(outDir, "music", "widget.js")));
  assert.ok(fs.existsSync(path.join(outDir, "music", "widget.css")));
  const configFile = path.join(configDir, "bridge.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(config.port, 48222);
  assert.match(config.secret, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  const configScript = fs.readFileSync(
    path.join(outDir, "music", "config.js"),
    "utf8",
  );
  assert.ok(configScript.includes(config.secret));
  assert.ok(configScript.includes(`"port":48222`));
  assert.equal(
    fs.statSync(path.join(outDir, "music", "config.js")).mode & 0o777,
    0o600,
  );

  // Rebuilding reuses the same per-install secret and produces a single injection.
  const second = build({ asarPath, outDir, configDir });
  assert.equal(second.port, 48222);
  const secondConfig = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(secondConfig.secret, config.secret);
  const secondIndex = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.equal(secondIndex.match(/t3-music:start/g).length, 1);
  assert.ok(
    !fs
      .readdirSync(path.dirname(outDir))
      .some((name) => name.includes(".staging-")),
  );
});

test("build fails clearly for missing asar or missing web dist", (t) => {
  const dir = tempDir(t);
  assert.throws(
    () =>
      build({
        asarPath: path.join(dir, "missing.asar"),
        outDir: path.join(dir, "dist"),
      }),
    /app\.asar was not found/,
  );

  const asarPath = path.join(dir, "no-client.asar");
  writeTestAsar(asarPath, {
    files: { "apps/server/dist/server.mjs": "x" },
  });
  assert.throws(
    () =>
      build({
        asarPath,
        outDir: path.join(dir, "dist"),
        configDir: path.join(dir, "cfg"),
      }),
    /Could not find apps\/server\/dist\/client/,
  );
  assert.equal(fs.existsSync(path.join(dir, "dist")), false);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.startsWith("dist.staging-")),
    false,
  );
});

test("build refuses unknown directories, symlinks and non-build targets before deleting anything", (t) => {
  const dir = tempDir(t);
  const asarPath = path.join(dir, "app.asar");
  writeTestAsar(asarPath, {
    files: {
      "apps/server/dist/client/index.html":
        "<!doctype html><html><head><title>T3</title></head><body></body></html>",
      "apps/server/dist/client/assets/main.js": "console.log('web');",
    },
  });
  const configDir = path.join(dir, "config");

  const documents = path.join(dir, "Documents");
  fs.mkdirSync(documents);
  fs.writeFileSync(path.join(documents, "important.txt"), "keep");
  assert.throws(
    () => build({ asarPath, outDir: documents, configDir }),
    /Refusing to replace existing directory/,
  );
  assert.equal(
    fs.readFileSync(path.join(documents, "important.txt"), "utf8"),
    "keep",
  );

  const empty = path.join(dir, "empty");
  fs.mkdirSync(empty);
  assert.throws(
    () => build({ asarPath, outDir: empty, configDir }),
    /Refusing to replace existing directory/,
  );
  assert.ok(fs.statSync(empty).isDirectory());

  const fileTarget = path.join(dir, "not-a-dir");
  fs.writeFileSync(fileTarget, "keep");
  assert.throws(
    () => build({ asarPath, outDir: fileTarget, configDir }),
    /non-directory output path/,
  );
  assert.equal(fs.readFileSync(fileTarget, "utf8"), "keep");

  const symlinkTarget = path.join(dir, "target");
  fs.mkdirSync(symlinkTarget);
  fs.writeFileSync(path.join(symlinkTarget, "keep.txt"), "keep");
  const symlinkOut = path.join(dir, "link");
  fs.symlinkSync(symlinkTarget, symlinkOut, "dir");
  assert.throws(
    () => build({ asarPath, outDir: symlinkOut, configDir }),
    /symlink output directory/,
  );
  assert.equal(
    fs.readFileSync(path.join(symlinkTarget, "keep.txt"), "utf8"),
    "keep",
  );

  const dangling = path.join(dir, "dangling");
  fs.symlinkSync(path.join(dir, "missing-target"), dangling);
  assert.throws(
    () => build({ asarPath, outDir: dangling, configDir }),
    /symlink output directory/,
  );

  const fakeBuild = path.join(dir, "fake-build");
  fs.mkdirSync(path.join(fakeBuild, "music"), { recursive: true });
  const outsideConfig = path.join(dir, "outside-config.js");
  fs.writeFileSync(outsideConfig, "keep");
  fs.symlinkSync(outsideConfig, path.join(fakeBuild, "music", "config.js"));
  assert.throws(
    () => build({ asarPath, outDir: fakeBuild, configDir }),
    /Refusing to replace existing directory/,
  );
  assert.equal(fs.readFileSync(outsideConfig, "utf8"), "keep");

  const realParent = path.join(dir, "real-parent");
  fs.mkdirSync(realParent);
  const linkedParent = path.join(dir, "linked-parent");
  fs.symlinkSync(realParent, linkedParent, "dir");
  const nestedUnknown = path.join(realParent, "nested");
  fs.mkdirSync(nestedUnknown);
  fs.writeFileSync(path.join(nestedUnknown, "keep.txt"), "keep");
  assert.throws(
    () =>
      build({
        asarPath,
        outDir: path.join(linkedParent, "nested"),
        configDir,
      }),
    /Refusing to replace existing directory/,
  );
  assert.equal(
    fs.readFileSync(path.join(nestedUnknown, "keep.txt"), "utf8"),
    "keep",
  );

  assert.equal(fs.existsSync(path.join(dir, "dist")), false);
  assert.equal(fs.existsSync(configDir), false);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes(".staging-")),
    false,
  );
});

test("build accepts a minimal verified prior-build marker and refuses roots", (t) => {
  const dir = tempDir(t);
  const asarPath = path.join(dir, "app.asar");
  writeTestAsar(asarPath, {
    files: {
      "apps/server/dist/client/index.html":
        "<!doctype html><html><head><title>T3</title></head><body></body></html>",
      "apps/server/dist/client/assets/main.js": "console.log('web');",
    },
  });
  const configDir = path.join(dir, "config");
  const prior = path.join(dir, "prior");
  fs.mkdirSync(path.join(prior, "music"), { recursive: true });
  fs.writeFileSync(path.join(prior, "music", "config.js"), "previous build");
  const result = build({ asarPath, outDir: prior, configDir });
  assert.equal(result.outDir, prior);
  assert.ok(
    hasInjectedWidget(fs.readFileSync(path.join(prior, "index.html"), "utf8")),
  );
  assert.equal(fs.existsSync(path.join(prior, "music", "widget.js")), true);

  assert.throws(
    () => build({ asarPath, outDir: path.parse(dir).root, configDir }),
    /Refusing to use unsafe output directory/,
  );
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  assert.throws(
    () => build({ asarPath, outDir: repoRoot, configDir }),
    /Refusing to use unsafe output directory/,
  );
  assert.throws(
    () => build({ asarPath, outDir: path.dirname(repoRoot), configDir }),
    /Refusing to use unsafe output directory/,
  );
});

test(
  "build works against the installed T3 Code (Beta) app.asar",
  {
    skip:
      !fs.existsSync(DEFAULT_ASAR_PATH) && "T3 Code (Beta) is not installed",
  },
  (t) => {
    const dir = tempDir(t);
    const outDir = path.join(dir, "dist");
    const configDir = path.join(dir, "config");
    const before = sha256(DEFAULT_ASAR_PATH);
    const result = build({ asarPath: DEFAULT_ASAR_PATH, outDir, configDir });
    assert.ok(result.files > 100);
    assert.ok(result.bytes > 10 * 1024 * 1024);
    const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    assert.ok(hasInjectedWidget(indexHtml));
    assert.ok(fs.existsSync(path.join(outDir, "assets")));
    assert.ok(fs.existsSync(path.join(outDir, "music", "widget.js")));
    assert.ok(fs.existsSync(path.join(outDir, "music", "config.js")));
    assert.equal(fs.existsSync(path.join(outDir, "server")), false);
    assert.equal(sha256(DEFAULT_ASAR_PATH), before);
    const config = JSON.parse(
      fs.readFileSync(path.join(configDir, "bridge.json"), "utf8"),
    );
    assert.match(config.secret, /^[0-9a-f]{64}$/);
  },
);
