#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build, DEFAULT_ASAR_PATH } from "./build.mjs";
import { defaultConfigDir } from "../src/shared/config.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const STAMP_FILE_NAME = ".dist-stamp.json";

export function stampPathFor(appDir = REPO_ROOT) {
  return path.join(path.resolve(appDir), STAMP_FILE_NAME);
}

export function fileSha256(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function readStamp(stampPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (
      parsed &&
      typeof parsed.asarPath === "string" &&
      typeof parsed.asarSha256 === "string" &&
      typeof parsed.configDir === "string"
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable stamps are treated as stale.
  }
  return null;
}

function writeStamp(stampPath, stamp) {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true, mode: 0o700 });
  const temp = `${stampPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, `${JSON.stringify(stamp, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(temp, stampPath);
}

/**
 * Rebuild `dist/` when the installed T3 Code app.asar differs from the last
 * build recorded in `.dist-stamp.json`. Safe to call repeatedly (launchd
 * WatchPaths, login item, or manually with --force).
 */
export function rebuildIfUpdated({
  appDir = REPO_ROOT,
  asarPath = process.env.T3_MUSIC_ASAR ||
    process.env.T3_CODE_ASAR ||
    DEFAULT_ASAR_PATH,
  configDir = defaultConfigDir(),
  outDir = path.join(appDir, "dist"),
  stampPath = stampPathFor(appDir),
  force = false,
  logger = console,
} = {}) {
  const resolvedAsar = path.resolve(asarPath);
  const resolvedOut = path.resolve(outDir);
  const resolvedConfigDir = path.resolve(configDir);
  let asarStat = null;
  try {
    asarStat = fs.statSync(resolvedAsar);
  } catch {
    asarStat = null;
  }
  if (!asarStat || !asarStat.isFile()) {
    throw new Error(`T3 Code app.asar was not found at ${resolvedAsar}`);
  }

  const asarSha256 = fileSha256(resolvedAsar);
  const stamp = readStamp(stampPath);
  const distReady =
    fs.existsSync(path.join(resolvedOut, "index.html")) &&
    fs.existsSync(path.join(resolvedOut, "music", "widget.js"));
  if (
    !force &&
    distReady &&
    stamp &&
    stamp.asarSha256 === asarSha256 &&
    path.resolve(stamp.asarPath) === resolvedAsar &&
    path.resolve(stamp.configDir) === resolvedConfigDir
  ) {
    logger.info?.(
      `T3 Music dist is already up to date with ${resolvedAsar}; skipping`,
    );
    return { status: "unchanged", asarSha256 };
  }

  const result = build({
    asarPath: resolvedAsar,
    outDir: resolvedOut,
    configDir: resolvedConfigDir,
  });
  writeStamp(stampPath, {
    asarPath: resolvedAsar,
    asarSha256,
    outDir: resolvedOut,
    configDir: resolvedConfigDir,
    builtAt: new Date().toISOString(),
  });
  logger.info?.(
    `T3 Music rebuilt ${resolvedOut} from ${resolvedAsar} (${asarSha256.slice(0, 12)})`,
  );
  return { status: "rebuilt", asarSha256, result };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new Error(`Missing value for --${key}`);
      if (key === "asar") options.asarPath = value;
      else if (key === "out") options.outDir = value;
      else if (key === "config-dir") options.configDir = value;
      else if (key === "app-dir") options.appDir = value;
      else throw new Error(`Unknown option: --${key}`);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`t3-music rebuild: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(
      [
        "Usage: node scripts/rebuild-on-update.mjs [--force] [--asar path] [--out dir] [--config-dir dir] [--app-dir dir]",
        "",
        "Rebuilds dist/ from the installed T3 Code app.asar when it changed since the last",
        "build recorded in .dist-stamp.json. Skips when dist/ is already up to date.",
        "Used by the optional launchd WatchPaths agent (launchd/com.t3music.rebuild.plist).",
      ].join("\n"),
    );
    return;
  }
  try {
    rebuildIfUpdated({
      ...(options.appDir ? { appDir: options.appDir } : {}),
      ...(options.asarPath ? { asarPath: options.asarPath } : {}),
      ...(options.outDir ? { outDir: options.outDir } : {}),
      ...(options.configDir ? { configDir: options.configDir } : {}),
      ...(options.force ? { force: true } : {}),
    });
  } catch (error) {
    console.error(`t3-music rebuild failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
