import { EventEmitter } from "node:events";
import fs from "node:fs";

import {
  MUSIC_URL,
  isAllowedMusicUrl,
  readStateFromPage,
  sendPlayerCommand,
} from "./youtube-music.mjs";

export const LAUNCH_ARGS = Object.freeze([
  "--autoplay-policy=no-user-gesture-required",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-features=Translate",
]);

/**
 * Playwright launches Chromium with a pipe transport by default and adds
 * --remote-debugging-pipe itself (it rejects that flag in user args), so we
 * never pass a debugging port or connection flag here.
 */
export function buildLaunchOptions(options = {}) {
  const executablePath =
    options.executablePath ?? process.env.T3_MUSIC_CHROME_EXECUTABLE;
  const launchOptions = {
    headless: options.headless ?? false,
    viewport: null,
    acceptDownloads: false,
    args: [...LAUNCH_ARGS],
  };
  if (executablePath) {
    launchOptions.executablePath = executablePath;
  } else {
    launchOptions.channel =
      options.channel ?? process.env.T3_MUSIC_CHROME_CHANNEL ?? "chrome";
  }
  return launchOptions;
}

export function createChromeDriver(options = {}) {
  if (!options.profileDir) {
    throw new Error("createChromeDriver requires a persistent profileDir");
  }
  const emitter = new EventEmitter();
  const profileDir = options.profileDir;
  let chromiumImpl = options.chromium ?? null;
  let context = null;
  let page = null;
  let opening = null;

  async function bringPageToFrontBestEffort(targetPage) {
    try {
      if (targetPage && typeof targetPage.bringToFront === "function") {
        await targetPage.bringToFront();
      }
    } catch {
      // Focusing the existing window is best-effort and must never break open/commands.
    }
  }

  function release() {
    const hadSession = context !== null || page !== null;
    context = null;
    page = null;
    if (hadSession) emitter.emit("closed");
  }

  async function getChromium() {
    if (!chromiumImpl) {
      const playwright = await import("playwright-core");
      chromiumImpl = playwright.chromium;
    }
    return chromiumImpl;
  }

  async function launch() {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(profileDir, 0o700);
    } catch {
      // Best-effort on filesystems without POSIX modes.
    }

    const chromium = await getChromium();
    const launchOptions = buildLaunchOptions(options);
    const newContext = await chromium.launchPersistentContext(
      profileDir,
      launchOptions,
    );
    let newPage;
    try {
      newPage = newContext.pages()[0] || (await newContext.newPage());
      context = newContext;
      page = newPage;

      newContext.on("page", (extraPage) => {
        if (extraPage !== page) {
          extraPage.close().catch(() => {});
        }
      });
      newPage.on("popup", (popup) => {
        popup.close().catch(() => {});
      });
      newPage.on("dialog", (dialog) => {
        dialog.dismiss().catch(() => {});
      });
      newPage.on("close", () => {
        if (page === newPage) {
          const oldContext = context;
          release();
          oldContext?.close().catch(() => {});
        }
      });
      newContext.on("close", () => {
        if (context === newContext) release();
      });

      await newContext.route("**/*", async (route) => {
        const request = route.request();
        try {
          if (
            request.isNavigationRequest() &&
            !isAllowedMusicUrl(request.url())
          ) {
            await route.abort("blockedbyclient");
            return;
          }
        } catch {
          // If the frame is gone, aborting below is harmless.
          await route.abort("blockedbyclient").catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });

      if (!isAllowedMusicUrl(newPage.url())) {
        await newPage.goto(MUSIC_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
      }
      if (!isAllowedMusicUrl(newPage.url())) {
        throw new Error(
          `Refusing to keep an unexpected page open: ${newPage.url()}`,
        );
      }
      await bringPageToFrontBestEffort(newPage);
      if (typeof newPage.waitForSelector === "function") {
        await newPage
          .waitForSelector("ytmusic-player-bar", { timeout: 15000 })
          .catch(() => {});
      }
    } catch (error) {
      if (context === newContext) release();
      await newContext.close().catch(() => {});
      throw error;
    }
  }

  return {
    profileDir,
    isOpen() {
      return Boolean(
        context &&
        page &&
        !(typeof page.isClosed === "function" && page.isClosed()),
      );
    },
    onClose(listener) {
      emitter.on("closed", listener);
      return () => emitter.off("closed", listener);
    },
    async bringToFront() {
      if (!this.isOpen()) return;
      await bringPageToFrontBestEffort(page);
    },
    async open() {
      if (this.isOpen()) {
        await bringPageToFrontBestEffort(page);
        return;
      }
      if (!opening) {
        opening = launch().finally(() => {
          opening = null;
        });
      }
      await opening;
    },
    async readState() {
      if (!this.isOpen()) return { phase: "closed", track: null };
      return readStateFromPage(page);
    },
    async command(command) {
      if (!this.isOpen()) throw new Error("YouTube Music is not open");
      return sendPlayerCommand(page, command);
    },
    async close() {
      const oldContext = context;
      context = null;
      page = null;
      if (oldContext) await oldContext.close().catch(() => {});
    },
  };
}
