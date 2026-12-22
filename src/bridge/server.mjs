#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultConfigDir,
  defaultProfileDir,
  loadOrCreateConfig,
} from "../shared/config.mjs";
import { createBridge } from "./bridge.mjs";
import { createChromeDriver } from "./chrome-driver.mjs";
import { createBridgeServer } from "./http-server.mjs";
import { createPersonalChromeDriver } from "./personal-chrome-driver.mjs";

export async function startServer({
  configDir = defaultConfigDir(),
  profileDir = defaultProfileDir(),
  env = process.env,
  platform = process.platform,
  driverOptions = {},
  logger = console,
} = {}) {
  const config = loadOrCreateConfig({ configDir, env });
  const requestedDriver = env?.T3_MUSIC_DRIVER;
  let driverMode;
  if (requestedDriver === "isolated") {
    driverMode = "isolated";
  } else if (requestedDriver === "personal") {
    driverMode = "personal";
  } else {
    driverMode = platform === "darwin" ? "personal" : "isolated";
  }
  const driver =
    driverMode === "personal"
      ? createPersonalChromeDriver({
          profileDirectory: env?.T3_MUSIC_CHROME_PROFILE_DIR || "Default",
          ...driverOptions,
        })
      : createChromeDriver({ profileDir, logger, ...driverOptions });
  const bridge = createBridge({ driver, logger });
  const server = createBridgeServer({ bridge, config, logger });
  server.expectedPort = config.port;

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(config.port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const shutdown = async () => {
    await new Promise((resolve) => server.close(resolve));
    await driver.close();
  };

  return { server, bridge, driver, config, shutdown, driverMode };
}

async function main() {
  let running;
  try {
    running = await startServer();
  } catch (error) {
    console.error(`T3 Music bridge failed to start: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const { server, config, driver } = running;
  console.log(
    `T3 Music bridge listening on http://127.0.0.1:${config.port} ` +
      `(config: ${path.join(defaultConfigDir(), "bridge.json")})`,
  );
  let closing = false;
  const stop = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`T3 Music bridge stopping (${signal})`);
    try {
      await new Promise((resolve) => server.close(resolve));
      await driver.close();
    } finally {
      process.exitCode = 0;
    }
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main();
}
