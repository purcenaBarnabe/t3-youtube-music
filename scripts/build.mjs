#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  closeAsar,
  extractNode,
  getNode,
  openAsar,
} from "../src/build/asar.mjs";
import { hasInjectedWidget, injectWidget } from "../src/build/inject.mjs";
import { defaultConfigDir, loadOrCreateConfig } from "../src/shared/config.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const DEFAULT_ASAR_PATH =
  "/Applications/T3 Code (Beta).app/Contents/Resources/app.asar";

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new Error(`Missing value for --${key}`);
      if (key === "asar") options.asar = value;
      else if (key === "out") options.out = value;
      else if (key === "config-dir") options.configDir = value;
      else throw new Error(`Unknown option: --${key}`);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function writeWidgetAssets(outDir, config) {
  const musicDir = path.join(outDir, "music");
  fs.mkdirSync(musicDir, { recursive: true });

  const sourceDir = path.join(REPO_ROOT, "src", "widget");
  for (const name of ["widget.js", "widget.css"]) {
    const source = path.join(sourceDir, name);
    if (!fs.existsSync(source))
      throw new Error(`Missing widget source: ${source}`);
    fs.copyFileSync(source, path.join(musicDir, name));
  }

  const configScript = `globalThis.__T3_MUSIC_CONFIG__ = Object.freeze(${JSON.stringify(
    {
      port: config.port,
      secret: config.secret,
    },
  )});\n`;
  fs.writeFileSync(path.join(musicDir, "config.js"), configScript, {
    mode: 0o600,
  });
}

const BUILD_MARKER = path.join("music", "config.js");

function realpathOfNearestExisting(target) {
  const missing = [];
  let current = target;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length === 0
        ? real
        : path.join(real, ...missing.reverse());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isPreviousBuildDir(realOut) {
  try {
    const music = fs.lstatSync(path.join(realOut, "music"));
    if (!music.isDirectory() || music.isSymbolicLink()) return false;
    const marker = fs.lstatSync(path.join(realOut, BUILD_MARKER));
    return marker.isFile() && !marker.isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveOutputTarget(outDir) {
  const lexicalOut = path.resolve(outDir);
  let stat = null;
  try {
    stat = fs.lstatSync(lexicalOut);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to build into a symlink output directory: ${lexicalOut}`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(
        `Refusing to replace non-directory output path: ${lexicalOut}`,
      );
    }
  }
  const realOut = stat
    ? fs.realpathSync(lexicalOut)
    : realpathOfNearestExisting(lexicalOut);
  const repoRootReal = fs.realpathSync(REPO_ROOT);
  const forbidden = new Set([
    path.parse(realOut).root,
    repoRootReal,
    path.dirname(repoRootReal),
  ]);
  if (forbidden.has(realOut) || forbidden.has(lexicalOut)) {
    throw new Error(`Refusing to use unsafe output directory: ${lexicalOut}`);
  }
  if (stat && !isPreviousBuildDir(realOut)) {
    throw new Error(
      `Refusing to replace existing directory that is not a previous t3-music ` +
        `build (missing ${BUILD_MARKER} marker): ${lexicalOut}`,
    );
  }
  return { lexicalOut, realOut, exists: Boolean(stat) };
}

export function build({
  asarPath = process.env.T3_MUSIC_ASAR ||
    process.env.T3_CODE_ASAR ||
    DEFAULT_ASAR_PATH,
  outDir = path.join(REPO_ROOT, "dist"),
  configDir = defaultConfigDir(),
  env = process.env,
} = {}) {
  const resolvedAsar = path.resolve(asarPath);
  if (!fs.existsSync(resolvedAsar) || !fs.statSync(resolvedAsar).isFile()) {
    throw new Error(
      `T3 Code (Beta) app.asar was not found at ${resolvedAsar}. ` +
        "Install T3 Code (Beta) or pass --asar <path>.",
    );
  }
  const resolvedOut = path.resolve(outDir);
  resolveOutputTarget(resolvedOut);

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const staging = `${resolvedOut}.staging-${process.pid}-${Date.now()}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });

  let asar;
  let extracted;
  try {
    asar = openAsar(resolvedAsar);
    const client = getNode(asar, ["apps", "server", "dist", "client"]);
    if (!client || typeof client.files !== "object") {
      throw new Error(
        `Could not find apps/server/dist/client web dist in ${resolvedAsar}`,
      );
    }
    if (!client.files["index.html"]) {
      throw new Error(`Web dist in ${resolvedAsar} has no index.html`);
    }

    extracted = extractNode(asar, client, staging, {
      archivePath: ["apps", "server", "dist", "client"],
    });

    const indexPath = path.join(staging, "index.html");
    const originalIndex = fs.readFileSync(indexPath, "utf8");
    const injectedIndex = injectWidget(originalIndex);
    fs.writeFileSync(indexPath, injectedIndex);
    if (!hasInjectedWidget(injectedIndex)) {
      throw new Error(
        "Music widget assets were not injected into dist/index.html",
      );
    }

    const config = loadOrCreateConfig({ configDir, env });
    writeWidgetAssets(staging, config);

    // Re-check immediately before replacing so a path swapped to a symlink or
    // an unknown directory after the initial validation is never deleted.
    resolveOutputTarget(resolvedOut);
    fs.rmSync(resolvedOut, { recursive: true, force: true });
    fs.renameSync(staging, resolvedOut);

    return {
      outDir: resolvedOut,
      asarPath: resolvedAsar,
      files: extracted.files,
      bytes: extracted.bytes,
      port: config.port,
      configDir: path.resolve(configDir),
    };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    closeAsar(asar);
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`t3-music build: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(
      [
        "Usage: node scripts/build.mjs [--asar path] [--out dir] [--config-dir dir]",
        "",
        "Extracts only the T3 Code web dist (apps/server/dist/client) from the installed",
        "app.asar into dist/ and injects the local YouTube Music sidebar widget assets.",
        "The installed app, T3 settings, and launch services are never modified.",
      ].join("\n"),
    );
    return;
  }
  try {
    const result = build({
      asarPath:
        options.asar ||
        process.env.T3_MUSIC_ASAR ||
        process.env.T3_CODE_ASAR ||
        DEFAULT_ASAR_PATH,
      outDir: options.out || path.join(REPO_ROOT, "dist"),
      configDir: options.configDir || defaultConfigDir(),
    });
    const mib = (result.bytes / (1024 * 1024)).toFixed(1);
    console.log(
      `Built ${result.outDir} from ${result.asarPath} (${result.files} web files, ${mib} MiB). ` +
        `Bridge port ${result.port}; per-install config in ${result.configDir}.`,
    );
  } catch (error) {
    console.error(`t3-music build failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
