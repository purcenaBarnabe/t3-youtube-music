import os from "node:os";

import { sanitizeArtworkUrl } from "../shared/artwork.mjs";
import { COMMANDS, PLAYBACK_COMMANDS } from "./youtube-music.mjs";

const LAUNCH_ERROR_MESSAGE = "Could not open YouTube Music";
const MAX_LOG_ERROR_LENGTH = 240;

function sanitizeLaunchError(error) {
  const raw =
    error && typeof error.message === "string"
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  let text = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const home = os.homedir();
  if (home && text.includes(home)) {
    text = text.split(home).join("~");
  }
  if (text.length > MAX_LOG_ERROR_LENGTH) {
    text = `${text.slice(0, MAX_LOG_ERROR_LENGTH)}…`;
  }
  return text || "Unknown launch error";
}

function launchErrorState() {
  return {
    phase: "error",
    track: null,
    message: LAUNCH_ERROR_MESSAGE,
  };
}

function normalizeState(raw) {
  if (raw && raw.phase === "track" && raw.track && typeof raw.track === "object") {
    const name = typeof raw.track.name === "string" ? raw.track.name.trim() : "";
    if (name) {
      const durationMs = Number.isFinite(Number(raw.track.durationMs))
        ? Math.max(0, Math.round(Number(raw.track.durationMs)))
        : 0;
      let positionMs = Number.isFinite(Number(raw.track.positionMs))
        ? Math.max(0, Math.round(Number(raw.track.positionMs)))
        : 0;
      if (durationMs > 0) positionMs = Math.min(positionMs, durationMs);
      let artworkUrl = null;
      if (typeof raw.track.artworkUrl === "string" && raw.track.artworkUrl) {
        artworkUrl = sanitizeArtworkUrl(raw.track.artworkUrl);
      }
      return {
        phase: "track",
        track: {
          name,
          artist: typeof raw.track.artist === "string" ? raw.track.artist.trim() : "",
          artworkUrl,
          isPlaying: Boolean(raw.track.isPlaying),
          positionMs,
          durationMs,
        },
      };
    }
  }
  if (raw && raw.phase === "starting") return { phase: "starting", track: null };
  if (raw && raw.phase === "idle") return { phase: "idle", track: null };
  return { phase: "closed", track: null };
}

/**
 * Browser-session orchestration independent of HTTP or Playwright. The
 * browser is only launched when a command asks for it; closing the browser
 * returns the state to closed and the next command reconnects.
 */
export function createBridge({ driver, logger = console } = {}) {
  if (!driver) throw new Error("createBridge requires a driver");
  let openPromise = null;
  let lastError = null;
  let launchError = null;
  let commandQueue = Promise.resolve();

  if (typeof driver.onClose === "function") {
    driver.onClose(() => {
      openPromise = null;
    });
  }

  function isOpen() {
    return typeof driver.isOpen === "function" && driver.isOpen();
  }

  function startOpen() {
    if (isOpen()) return Promise.resolve();
    if (!openPromise) {
      lastError = null;
      launchError = null;
      openPromise = driver
        .open()
        .catch((error) => {
          lastError = error;
          launchError = error;
          try {
            logger?.error?.(
              `T3 Music failed to open YouTube Music: ${sanitizeLaunchError(error)}`,
            );
          } catch {
            // Logging must never turn a launch failure into an unhandled rejection.
          }
          throw error;
        })
        .finally(() => {
          openPromise = null;
        });
    }
    return openPromise;
  }

  async function getState() {
    if (isOpen()) {
      try {
        return normalizeState(await driver.readState());
      } catch (error) {
        lastError = error;
        return isOpen() ? { phase: "idle", track: null } : { phase: "closed", track: null };
      }
    }
    if (openPromise) return { phase: "starting", track: null };
    if (launchError) return launchErrorState();
    return { phase: "closed", track: null };
  }

  function enqueue(task) {
    const run = commandQueue.then(task, task);
    commandQueue = run.catch(() => {});
    return run;
  }

  async function command(name) {
    if (!COMMANDS.includes(name)) {
      const error = new Error(`Unsupported command: ${String(name)}`);
      error.code = "UNSUPPORTED_COMMAND";
      throw error;
    }
    return enqueue(async () => {
      if (name === "open") {
        if (isOpen()) {
          if (typeof driver.bringToFront === "function") {
            try {
              await driver.bringToFront();
            } catch {
              // Bringing the existing window forward is best-effort.
            }
          }
          return getState();
        }
        if (!openPromise) {
          startOpen().catch(() => {});
        }
        return { phase: "starting", track: null };
      }
      if (!PLAYBACK_COMMANDS.includes(name)) {
        throw new Error(`Unsupported playback command: ${String(name)}`);
      }
      if (!isOpen()) await startOpen();
      await driver.command(name);
      return getState();
    });
  }

  return {
    getState,
    command,
    getLastError: () => lastError,
  };
}
