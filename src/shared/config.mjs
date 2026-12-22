import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 47823;
export const SECRET_HEADER = "x-t3-music-secret";
export const CONFIG_FILE_NAME = "bridge.json";

export function defaultConfigDir(env = process.env) {
  return (
    env.T3_MUSIC_CONFIG_DIR || path.join(os.homedir(), ".config", "t3-music")
  );
}

export function defaultProfileDir(env = process.env) {
  return (
    env.T3_MUSIC_PROFILE_DIR ||
    path.join(os.homedir(), ".local", "share", "t3-music", "chrome-profile")
  );
}

export function configFilePath(configDir = defaultConfigDir()) {
  return path.join(configDir, CONFIG_FILE_NAME);
}

function normalizePort(value, fallback = DEFAULT_PORT) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid T3 Music bridge port: ${String(value)}`);
  }
  return port;
}

function validateConfig(value, file) {
  if (value === null || typeof value !== "object") {
    throw new Error(`Invalid T3 Music config at ${file}: expected an object`);
  }
  const port = normalizePort(value.port);
  if (
    typeof value.secret !== "string" ||
    !/^[0-9a-f]{64}$/i.test(value.secret)
  ) {
    throw new Error(
      `Invalid T3 Music config at ${file}: secret must be a 64-character hex string`,
    );
  }
  return { port, secret: value.secret.toLowerCase() };
}

export function loadConfig({
  configDir = defaultConfigDir(),
  env = process.env,
} = {}) {
  const file = configFilePath(configDir);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read T3 Music config at ${file}: ${error.message}`,
    );
  }
  return validateConfig(parsed, file);
}

export function loadOrCreateConfig({
  configDir = defaultConfigDir(),
  env = process.env,
  port,
} = {}) {
  const existing = loadConfig({ configDir, env });
  if (existing) return existing;

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(configDir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }

  const config = {
    port: normalizePort(port ?? env.T3_MUSIC_PORT ?? DEFAULT_PORT),
    secret: crypto.randomBytes(32).toString("hex"),
  };
  const file = configFilePath(configDir);
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }
  return config;
}
