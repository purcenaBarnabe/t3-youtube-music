import { sanitizeArtworkUrl } from "../shared/artwork.mjs";

export const MUSIC_URL = "https://music.youtube.com/";
export const MUSIC_HOSTNAME = "music.youtube.com";

export function isAllowedMusicUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === "https:" &&
      url.hostname === MUSIC_HOSTNAME &&
      (url.port === "" || url.port === "443") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

export const COMMANDS = Object.freeze([
  "open",
  "previous",
  "playpause",
  "next",
]);
export const PLAYBACK_COMMANDS = Object.freeze([
  "previous",
  "playpause",
  "next",
]);

export const CONTROL_SELECTORS = Object.freeze({
  previous: [
    "#previous-button",
    "ytmusic-player-bar tp-yt-paper-icon-button.previous-button",
    "ytmusic-player-bar .previous-button",
    'ytmusic-player-bar [aria-label*="Previous" i]',
    'ytmusic-player-bar [title*="Previous" i]',
  ],
  playpause: [
    "#play-pause-button",
    "ytmusic-player-bar tp-yt-paper-icon-button.play-pause-button",
    'ytmusic-player-bar [aria-label="Pause" i]',
    'ytmusic-player-bar [aria-label="Play" i]',
    'ytmusic-player-bar [title="Pause" i]',
    'ytmusic-player-bar [title="Play" i]',
  ],
  next: [
    "#next-button",
    "ytmusic-player-bar tp-yt-paper-icon-button.next-button",
    "ytmusic-player-bar .next-button",
    'ytmusic-player-bar [aria-label*="Next" i]',
    'ytmusic-player-bar [title*="Next" i]',
  ],
});

export const FALLBACK_KEYS = Object.freeze({
  previous: "Shift+P",
  playpause: "k",
  next: "Shift+N",
});

/**
 * Self-contained DOM extraction. It is serialized into page.evaluate(), so it
 * must not reference anything outside its own body except doc/win arguments.
 */
export function extractStateFromDocument(doc, win) {
  const clean = (value) =>
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
  const toMs = (text) => {
    const match = clean(text).match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (![hours, minutes, seconds].every(Number.isFinite)) return null;
    return ((hours * 60 + minutes) * 60 + seconds) * 1000;
  };
  // Keep this allowlist in sync with src/shared/artwork.mjs; this function is
  // serialized into page.evaluate(), so it cannot reference module imports.
  const artworkHostPatterns = [
    /^(?:lh[1-6])\.googleusercontent\.com$/,
    /^yt3\.googleusercontent\.com$/,
    /^yt3\.ggpht\.com$/,
    /^i\.ytimg\.com$/,
    /^img\.youtube\.com$/,
  ];
  const safeArtwork = (raw) => {
    if (typeof raw !== "string" || raw.trim() === "") return null;
    try {
      const base =
        win && win.location && typeof win.location.href === "string"
          ? win.location.href
          : "https://music.youtube.com/";
      const url = new URL(raw.trim(), base);
      if (
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        (url.port !== "" && url.port !== "443") ||
        !artworkHostPatterns.some((pattern) => pattern.test(url.hostname))
      ) {
        return null;
      }
      return url.href;
    } catch {
      return null;
    }
  };

  const player = doc.querySelector("ytmusic-player-bar");
  let media = null;
  try {
    media =
      win && win.navigator && win.navigator.mediaSession
        ? win.navigator.mediaSession.metadata
        : null;
  } catch {
    media = null;
  }

  const titleElement =
    (player && player.querySelector(".title")) ||
    doc.querySelector("ytmusic-player-bar .title");
  const title =
    clean(titleElement && titleElement.textContent) ||
    clean(media && media.title) ||
    "";

  let artist = "";
  const byline = player ? player.querySelector(".byline") : null;
  if (byline) {
    const links = Array.from(byline.querySelectorAll("a"))
      .map((link) => clean(link.textContent))
      .filter(Boolean);
    if (links.length > 0) artist = links[0];
    if (!artist) {
      const raw = clean(byline.textContent);
      artist = clean(raw.split(/[•·|]/)[0]);
    }
  }
  if (!artist) artist = clean(media && media.artist);

  let image =
    (player && player.querySelector("img#song-image")) ||
    (player && player.querySelector(".thumbnail-image-wrapper img")) ||
    (player && player.querySelector(".middle-controls img")) ||
    (player && player.querySelector("img")) ||
    doc.querySelector("img#song-image");
  if (!image && player) {
    const shadowHost =
      player.querySelector(".thumbnail-image-wrapper yt-img-shadow") ||
      player.querySelector("yt-img-shadow") ||
      player.querySelector("#song-image");
    if (shadowHost) {
      if (shadowHost.tagName === "IMG") image = shadowHost;
      else if (shadowHost.shadowRoot) {
        image = shadowHost.shadowRoot.querySelector("img");
      }
    }
  }
  const artworkCandidates = [];
  if (image) {
    artworkCandidates.push(
      clean(image.currentSrc),
      clean(image.getAttribute("src")),
      clean(image.src),
    );
  }
  if (media && media.artwork && media.artwork.length > 0) {
    artworkCandidates.push(clean(media.artwork[media.artwork.length - 1]?.src));
  }
  let artworkUrl = null;
  for (const candidate of artworkCandidates) {
    if (!candidate) continue;
    artworkUrl = safeArtwork(candidate);
    if (artworkUrl) break;
  }

  const video =
    doc.querySelector("ytmusic-player video") ||
    doc.querySelector("#movie_player video") ||
    doc.querySelector("video");
  const button =
    (player && player.querySelector("#play-pause-button")) ||
    doc.querySelector("#play-pause-button");
  const buttonLabel = clean(
    (button &&
      (button.getAttribute("title") || button.getAttribute("aria-label"))) ||
      "",
  );

  let isPlaying = false;
  if (video && typeof video.paused === "boolean") {
    isPlaying = !video.paused && !video.ended;
  } else if (buttonLabel) {
    isPlaying = /pause/i.test(buttonLabel);
  }

  let positionMs = 0;
  let durationMs = 0;
  const hasVideoTime =
    video &&
    Number.isFinite(video.duration) &&
    video.duration > 0 &&
    Number.isFinite(video.currentTime);

  const timeInfo = clean(
    (player && player.querySelector(".time-info")?.textContent) || "",
  );
  const timeTokens = timeInfo.match(/\d+:\d{2}(?::\d{2})?/g) || [];
  let barDurationMs = 0;
  let barPositionMs = 0;
  if (timeTokens.length >= 2) {
    const parsedPosition = toMs(timeTokens[0]);
    const parsedDuration = toMs(timeTokens[timeTokens.length - 1]);
    if (parsedDuration && parsedDuration > 0) {
      barDurationMs = parsedDuration;
      if (parsedPosition !== null) barPositionMs = parsedPosition;
    }
  }

  if (barDurationMs > 0) {
    const slider =
      doc.querySelector("#progress-bar") ||
      (player && player.querySelector("tp-yt-paper-slider#progress-bar"));
    let sliderPositionMs = null;
    if (slider) {
      const max = Number(slider.getAttribute("aria-valuemax") ?? slider.max);
      const now = Number(slider.getAttribute("aria-valuenow") ?? slider.value);
      if (Number.isFinite(max) && max > 0 && Number.isFinite(now)) {
        sliderPositionMs = Math.round(clamp(now / max, 0, 1) * barDurationMs);
      }
    }
    if (sliderPositionMs !== null) barPositionMs = sliderPositionMs;
    barPositionMs = clamp(barPositionMs, 0, barDurationMs);

    const videoAgrees =
      hasVideoTime &&
      Math.abs(video.duration * 1000 - barDurationMs) <= 2000 &&
      Math.abs(video.currentTime * 1000 - barPositionMs) <= 2000;
    if (videoAgrees) {
      durationMs = Math.round(video.duration * 1000);
      positionMs = Math.round(
        clamp(video.currentTime, 0, video.duration) * 1000,
      );
      positionMs = clamp(positionMs, 0, durationMs);
    } else {
      durationMs = barDurationMs;
      positionMs = barPositionMs;
    }
  } else if (hasVideoTime) {
    durationMs = Math.round(video.duration * 1000);
    positionMs = Math.round(clamp(video.currentTime, 0, video.duration) * 1000);
  }

  if (!title) {
    return { phase: "idle", track: null };
  }

  return {
    phase: "track",
    track: {
      name: title,
      artist,
      artworkUrl,
      isPlaying,
      positionMs,
      durationMs,
    },
  };
}

function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== "object" || raw.phase !== "track" || !raw.track) {
    return { phase: "idle", track: null };
  }
  const track = raw.track;
  const toNonNegativeInt = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
  };
  const durationMs = toNonNegativeInt(track.durationMs);
  let positionMs = toNonNegativeInt(track.positionMs);
  if (durationMs > 0) positionMs = Math.min(positionMs, durationMs);
  let artworkUrl = null;
  if (typeof track.artworkUrl === "string" && track.artworkUrl) {
    artworkUrl = sanitizeArtworkUrl(track.artworkUrl);
  }
  const name = typeof track.name === "string" ? track.name.trim() : "";
  if (!name) return { phase: "idle", track: null };
  return {
    phase: "track",
    track: {
      name,
      artist: typeof track.artist === "string" ? track.artist.trim() : "",
      artworkUrl,
      isPlaying: Boolean(track.isPlaying),
      positionMs,
      durationMs,
    },
  };
}

export async function readStateFromPage(page) {
  const expression = `(${extractStateFromDocument.toString()})(document, window)`;
  const raw = await page.evaluate(expression);
  return normalizeSnapshot(raw);
}

export async function clickFirst(page, selectors, { timeout = 1500 } = {}) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (typeof locator.count === "function") {
        const count = await locator.count();
        if (count === 0) continue;
      }
      await locator.click({ timeout });
      return true;
    } catch {
      // Try the next known selector.
    }
  }
  return false;
}

export async function sendPlayerCommand(page, command) {
  if (!PLAYBACK_COMMANDS.includes(command)) {
    throw new Error(`Unsupported player command: ${String(command)}`);
  }
  const clicked = await clickFirst(page, CONTROL_SELECTORS[command]);
  if (clicked) return;
  if (page.keyboard && typeof page.keyboard.press === "function") {
    try {
      await page.keyboard.press(FALLBACK_KEYS[command]);
      return;
    } catch {
      // Fall through to the error below.
    }
  }
  throw new Error(`Could not find the YouTube Music ${command} control`);
}
