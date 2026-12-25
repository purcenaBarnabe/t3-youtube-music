(() => {
  "use strict";

  const globalKey = "__T3_MUSIC_WIDGET__";
  if (globalThis[globalKey]) return;
  globalThis[globalKey] = true;

  const config = globalThis.__T3_MUSIC_CONFIG__;
  if (
    !config ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535 ||
    typeof config.secret !== "string" ||
    !/^[0-9a-f]{64}$/i.test(config.secret)
  ) {
    return;
  }

  const BRIDGE_BASE = `http://127.0.0.1:${config.port}`;
  const SECRET_HEADER = "X-T3-Music-Secret";
  const POLL_MS =
    Number.isFinite(config.pollIntervalMs) && config.pollIntervalMs >= 20
      ? Math.floor(config.pollIntervalMs)
      : 1500;
  const COMMANDS = new Set(["open", "previous", "playpause", "next"]);
  // Keep this allowlist in sync with src/shared/artwork.mjs.
  const ARTWORK_HOST_PATTERNS = [
    /^(?:lh[1-6])\.googleusercontent\.com$/,
    /^yt3\.googleusercontent\.com$/,
    /^yt3\.ggpht\.com$/,
    /^i\.ytimg\.com$/,
    /^img\.youtube\.com$/,
  ];
  const MOBILE_QUERY = "(max-width: 767px)";
  const DOCK_MARGIN = 12;
  // Align the dock's bottom with a composer box that sits this close to the
  // viewport bottom; otherwise keep DOCK_MARGIN.
  const DOCK_ALIGN_MIN_GAP = 4;
  const DOCK_ALIGN_MAX_GAP = 64;
  const DOCK_CLEARANCE = 8;
  const DOCK_HYSTERESIS_CLEARANCE = 16;
  const DEFAULT_DOCK_HEIGHT = 112;
  const DOCK_WIDTHS = [280, 272, 264, 256, 248, 240];
  const REQUEST_TIMEOUT_MS = 8000;
  const PROGRESS_DRIFT_MS = 1500;
  const TICK_FALLBACK_MS = 250;

  function nowMs() {
    const performance = globalThis.performance;
    if (performance && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function formatTime(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return "0:00";
    const totalSeconds = Math.floor(value / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const paddedSeconds = String(seconds).padStart(2, "0");
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`;
    }
    return `${minutes}:${paddedSeconds}`;
  }

  function clampTooltipPercent(fraction, trackWidth, tooltipWidth) {
    if (!(trackWidth > 0) || !(tooltipWidth > 0)) return fraction * 100;
    if (tooltipWidth >= trackWidth) return 50;
    const half = tooltipWidth / 2;
    const center = fraction * trackWidth;
    const clamped = Math.min(Math.max(center, half), trackWidth - half);
    return (clamped / trackWidth) * 100;
  }

  function sanitizeArtworkUrl(raw) {
    if (typeof raw !== "string" || raw.trim() === "") return null;
    try {
      const url = new URL(raw.trim());
      if (
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        (url.port !== "" && url.port !== "443") ||
        !ARTWORK_HOST_PATTERNS.some((pattern) => pattern.test(url.hostname))
      ) {
        return null;
      }
      return url.href;
    } catch {
      return null;
    }
  }

  let root = null;
  let snapshot = null;
  let lastRenderKey = null;
  let progressFill = null;
  let progressTrack = null;
  let progressThumb = null;
  let progressTooltip = null;
  let playbackClock = null;
  let tickPending = false;
  let tickHandle = null;
  let tickIsTimeout = false;
  let tickToken = 0;
  let failedArtworkUrl = null;
  let refreshing = false;
  let mountScheduled = false;
  let pollTimer = null;
  let measuredFooterHeight = 0;
  let dockMode = null;
  let dockWidth = null;
  let dockBottom = null;
  let collisionSidebar = false;
  let placementScheduled = false;

  function cleanTrack(raw) {
    if (!raw || typeof raw !== "object") return null;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) return null;
    const numberOrZero = (value) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
    };
    const durationMs = numberOrZero(raw.durationMs);
    let positionMs = numberOrZero(raw.positionMs);
    if (durationMs > 0) positionMs = Math.min(positionMs, durationMs);
    let artworkUrl = null;
    if (typeof raw.artworkUrl === "string" && raw.artworkUrl) {
      artworkUrl = sanitizeArtworkUrl(raw.artworkUrl);
    }
    return {
      name,
      artist: typeof raw.artist === "string" ? raw.artist.trim() : "",
      artworkUrl,
      isPlaying: Boolean(raw.isPlaying),
      positionMs,
      durationMs,
    };
  }

  function normalizeState(raw) {
    if (raw && raw.phase === "track") {
      const track = cleanTrack(raw.track);
      if (track) return { phase: "track", track };
    }
    if (raw && raw.phase === "idle") return { phase: "idle", track: null };
    if (raw && raw.phase === "starting")
      return { phase: "starting", track: null };
    if (raw && raw.phase === "closed") return { phase: "closed", track: null };
    if (raw && raw.phase === "error") {
      const message =
        typeof raw.message === "string"
          ? raw.message
              .replace(/[\u0000-\u001f\u007f]+/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 160)
          : "";
      return {
        phase: "error",
        track: null,
        message: message || "Could not open YouTube Music",
      };
    }
    return { phase: "unavailable", track: null };
  }

  function svgElement(tag, attrs = {}) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, value);
    }
    return node;
  }

  function createIcon(name) {
    const svg = svgElement("svg", {
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      focusable: "false",
      class:
        name === "glyph"
          ? "t3m-glyph"
          : name === "pause"
            ? "t3m-icon t3m-icon-fill"
            : "t3m-icon",
    });
    if (name === "glyph") {
      svg.appendChild(
        svgElement("circle", {
          cx: "12",
          cy: "12",
          r: "9",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.75",
        }),
      );
      svg.appendChild(
        svgElement("path", {
          d: "M10 8.25 16.5 12 10 15.75Z",
          fill: "currentColor",
        }),
      );
    } else if (name === "previous") {
      svg.appendChild(
        svgElement("path", {
          d: "M19 20 9 12l10-8Z",
          fill: "currentColor",
          stroke: "currentColor",
          "stroke-width": "1.5",
          "stroke-linejoin": "round",
        }),
      );
      svg.appendChild(
        svgElement("path", {
          d: "M5 5v14",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        }),
      );
    } else if (name === "next") {
      svg.appendChild(
        svgElement("path", {
          d: "m5 4 10 8-10 8Z",
          fill: "currentColor",
          stroke: "currentColor",
          "stroke-width": "1.5",
          "stroke-linejoin": "round",
        }),
      );
      svg.appendChild(
        svgElement("path", {
          d: "M19 5v14",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        }),
      );
    } else if (name === "play") {
      svg.appendChild(
        svgElement("path", {
          d: "M6 3.5 20 12 6 20.5Z",
          fill: "currentColor",
          stroke: "currentColor",
          "stroke-width": "1.5",
          "stroke-linejoin": "round",
        }),
      );
    } else if (name === "pause") {
      svg.appendChild(
        svgElement("rect", {
          x: "6",
          y: "4",
          width: "4",
          height: "16",
          rx: "1",
          fill: "currentColor",
        }),
      );
      svg.appendChild(
        svgElement("rect", {
          x: "14",
          y: "4",
          width: "4",
          height: "16",
          rx: "1",
          fill: "currentColor",
        }),
      );
    }
    return svg;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function buildSlimRow(
    label,
    { command, staticRow = false, className = "", ariaLabel } = {},
  ) {
    const row = element(
      staticRow ? "div" : "button",
      staticRow
        ? "t3m-slim-row t3m-slim-row-static"
        : className
          ? `t3m-slim-row ${className}`
          : "t3m-slim-row",
    );
    if (!staticRow) {
      row.type = "button";
      row.setAttribute("data-t3m-command", command);
      row.setAttribute("aria-label", ariaLabel || label);
    } else {
      row.setAttribute("role", "status");
    }
    row.appendChild(createIcon("glyph"));
    row.appendChild(element("span", "t3m-slim-label", label));
    return row;
  }

  function buildIconButton(iconName, command, label, { primary = false } = {}) {
    const button = element(
      "button",
      primary ? "t3m-icon-button t3m-icon-button-primary" : "t3m-icon-button",
    );
    button.type = "button";
    button.setAttribute("data-t3m-command", command);
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
    button.appendChild(createIcon(iconName));
    return button;
  }

  function buildNowPlaying(track) {
    const container = element("div", "t3m-now-playing");
    const row = element("div", "t3m-row");

    const openButton = element("button", "t3m-open");
    openButton.type = "button";
    openButton.setAttribute("data-t3m-command", "open");
    openButton.setAttribute("aria-label", "Open YouTube Music");
    openButton.setAttribute("title", "Open YouTube Music");

    const artwork = element("span", "t3m-artwork t3m-artwork-frame");
    let showImage = false;
    if (track && track.artworkUrl && failedArtworkUrl !== track.artworkUrl) {
      showImage = Boolean(sanitizeArtworkUrl(track.artworkUrl));
    }
    if (showImage) {
      const img = element("img", "t3m-artwork-image");
      img.src = track.artworkUrl;
      img.alt = "";
      img.draggable = false;
      img.decoding = "async";
      artwork.appendChild(img);
    } else {
      artwork.appendChild(createIcon("glyph"));
    }
    openButton.appendChild(artwork);

    const meta = element("span", "t3m-meta");
    meta.appendChild(
      element("span", "t3m-title", track ? track.name : "Nothing playing"),
    );
    if (track && track.artist) {
      meta.appendChild(element("span", "t3m-artist", track.artist));
    }
    openButton.appendChild(meta);
    row.appendChild(openButton);

    const isPlaying = Boolean(track && track.isPlaying);
    const controls = element("div", "t3m-controls");
    controls.appendChild(buildIconButton("previous", "previous", "Previous"));
    controls.appendChild(
      buildIconButton(
        isPlaying ? "pause" : "play",
        "playpause",
        isPlaying ? "Pause" : "Play",
        { primary: true },
      ),
    );
    controls.appendChild(buildIconButton("next", "next", "Next"));
    row.appendChild(controls);
    container.appendChild(row);

    progressFill = null;
    progressTrack = null;
    progressThumb = null;
    progressTooltip = null;
    if (track) {
      const trackNode = element("div", "t3m-progress-track");
      trackNode.setAttribute("aria-hidden", "true");
      const progress = element("div", "t3m-progress");
      progress.setAttribute("aria-hidden", "true");
      const fill = element("div", "t3m-progress-fill");
      progress.appendChild(fill);
      const thumb = element("div", "t3m-progress-thumb");
      thumb.setAttribute("aria-hidden", "true");
      const tooltip = element("div", "t3m-progress-tooltip");
      tooltip.setAttribute("aria-hidden", "true");
      trackNode.appendChild(progress);
      trackNode.appendChild(thumb);
      trackNode.appendChild(tooltip);
      container.appendChild(trackNode);
      progressFill = fill;
      progressTrack = trackNode;
      progressThumb = thumb;
      progressTooltip = tooltip;
    }
    return container;
  }

  function viewKeyFor(state) {
    if (!state || state.phase === "unavailable") return "unavailable";
    if (state.phase === "closed") return "closed";
    if (state.phase === "starting") return "starting";
    if (state.phase === "error") return `error\u0000${state.message || ""}`;
    if (state.phase === "idle") return "idle";
    const track = state.track;
    const hasImage =
      track && track.artworkUrl && failedArtworkUrl !== track.artworkUrl
        ? "image"
        : "glyph";
    return [
      "track",
      track ? track.name : "",
      track ? track.artist : "",
      track ? track.artworkUrl || "" : "",
      track && track.isPlaying ? "playing" : "paused",
      track ? track.durationMs : 0,
      hasImage,
    ].join("\u0000");
  }

  function clockPositionAt(clock, now) {
    if (!clock.playing) return clock.positionMs;
    const elapsed = Math.max(0, now - clock.at);
    return Math.min(clock.positionMs + elapsed, clock.durationMs);
  }

  function currentPositionMs() {
    if (!playbackClock) {
      const track =
        snapshot && snapshot.phase === "track" ? snapshot.track : null;
      return track ? track.positionMs : 0;
    }
    return clockPositionAt(playbackClock, nowMs());
  }

  function updateClock(state) {
    if (!state || state.phase !== "track" || !state.track) {
      playbackClock = null;
      return;
    }
    const track = state.track;
    const now = nowMs();
    const reported = track.positionMs;
    if (playbackClock) {
      const predicted = clockPositionAt(playbackClock, now);
      const sameTrack =
        playbackClock.name === track.name &&
        playbackClock.artist === track.artist &&
        playbackClock.durationMs === track.durationMs &&
        playbackClock.playing === track.isPlaying;
      if (sameTrack && Math.abs(reported - predicted) <= PROGRESS_DRIFT_MS) {
        if (reported > predicted) {
          playbackClock = { ...playbackClock, positionMs: reported, at: now };
        }
        return;
      }
    }
    playbackClock = {
      name: track.name,
      artist: track.artist,
      positionMs: reported,
      durationMs: track.durationMs,
      playing: track.isPlaying,
      at: now,
    };
  }

  function shouldTick() {
    return Boolean(
      playbackClock &&
      playbackClock.playing &&
      snapshot &&
      snapshot.phase === "track" &&
      root &&
      !root.hidden &&
      root.isConnected &&
      typeof document !== "undefined" &&
      document &&
      document.visibilityState !== "hidden",
    );
  }

  function scheduleTick() {
    if (tickPending) return;
    tickPending = true;
    const token = ++tickToken;
    const run = () => {
      if (token !== tickToken) return;
      tickPending = false;
      tickHandle = null;
      if (!shouldTick()) return;
      updateProgress();
      scheduleTick();
    };
    if (typeof globalThis.requestAnimationFrame === "function") {
      tickIsTimeout = false;
      tickHandle = globalThis.requestAnimationFrame(run);
    } else {
      tickIsTimeout = true;
      tickHandle = setTimeout(run, TICK_FALLBACK_MS);
    }
  }

  function cancelTick() {
    if (!tickPending) return;
    tickPending = false;
    tickToken += 1;
    if (tickIsTimeout) {
      clearTimeout(tickHandle);
    } else if (typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(tickHandle);
    }
    tickHandle = null;
  }

  function syncTicking() {
    if (shouldTick()) scheduleTick();
    else cancelTick();
  }

  function updateProgress() {
    if (!progressFill) return;
    const track =
      snapshot && snapshot.phase === "track" ? snapshot.track : null;
    const durationMs = track ? track.durationMs : 0;
    const positionMs = currentPositionMs();
    const fraction =
      durationMs > 0 ? Math.min(Math.max(positionMs / durationMs, 0), 1) : 0;
    progressFill.style.transform = `scaleX(${Math.round(fraction * 1e4) / 1e4})`;
    if (progressThumb) {
      progressThumb.style.left = `${Math.round(fraction * 1e5) / 1e3}%`;
    }
    if (progressTooltip) {
      progressTooltip.textContent = `${formatTime(positionMs)} / ${formatTime(durationMs)}`;
      const trackWidth = progressTrack
        ? progressTrack.getBoundingClientRect().width
        : 0;
      const tooltipWidth = progressTooltip.getBoundingClientRect().width;
      const leftPercent = clampTooltipPercent(
        fraction,
        trackWidth,
        tooltipWidth,
      );
      progressTooltip.style.left = `${Math.round(leftPercent * 1000) / 1000}%`;
    }
  }

  function remeasureFooterIfVisibilityChanged(wasHidden) {
    if (!root || root.hidden === wasHidden) return;
    updateFooterHeight(observedFooter || findFooter());
  }

  function render() {
    if (!root) return;
    const wasHidden = root.hidden;
    if (!snapshot || snapshot.phase === "unavailable") {
      root.hidden = true;
      if (root.childNodes.length > 0) root.replaceChildren();
      lastRenderKey = null;
      progressFill = null;
      progressTrack = null;
      progressThumb = null;
      progressTooltip = null;
      syncTicking();
      remeasureFooterIfVisibilityChanged(wasHidden);
      if (!wasHidden) scheduleDockPlacement();
      return;
    }

    const key = viewKeyFor(snapshot);
    let rebuilt = false;
    if (key !== lastRenderKey) {
      lastRenderKey = key;
      rebuilt = true;
      progressFill = null;
      progressTrack = null;
      progressThumb = null;
      progressTooltip = null;
      let content;
      if (snapshot.phase === "closed") {
        content = buildSlimRow("Open YouTube Music", { command: "open" });
      } else if (snapshot.phase === "starting") {
        content = buildSlimRow("Opening YouTube Music…", { staticRow: true });
      } else if (snapshot.phase === "error") {
        content = buildSlimRow(`${snapshot.message} — Retry`, {
          command: "open",
          className: "t3m-slim-row-error",
          ariaLabel: "Retry opening YouTube Music",
        });
      } else if (snapshot.phase === "idle") {
        content = buildNowPlaying(null);
      } else {
        content = buildNowPlaying(snapshot.track);
      }
      root.replaceChildren(content);
    }
    root.hidden = false;
    remeasureFooterIfVisibilityChanged(wasHidden);
    if (wasHidden || rebuilt) scheduleDockPlacement();
    updateProgress();
    syncTicking();
  }

  function setSnapshot(next) {
    snapshot = normalizeState(next);
    updateClock(snapshot);
    render();
  }

  function findFooter() {
    if (typeof document === "undefined" || !document) return null;
    return (
      document.querySelector('[data-slot="sidebar-footer"]') ||
      document.querySelector('[data-sidebar="footer"]')
    );
  }

  function createRoot() {
    const node = document.createElement("div");
    node.id = "t3-music-player";
    node.setAttribute("data-t3-music", "player");
    node.hidden = true;

    node.addEventListener("click", (event) => {
      const target =
        event.target && typeof event.target.closest === "function"
          ? event.target.closest("[data-t3m-command]")
          : null;
      if (!target || !node.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      void runCommand(target.getAttribute("data-t3m-command"));
    });

    node.addEventListener(
      "error",
      (event) => {
        const image = event.target;
        if (!image || image.tagName !== "IMG") return;
        const src = image.getAttribute("src");
        const pendingUrl =
          snapshot && snapshot.phase === "track" && snapshot.track
            ? snapshot.track.artworkUrl
            : null;
        if (pendingUrl || src) {
          failedArtworkUrl = pendingUrl || src;
          lastRenderKey = null;
          render();
        }
      },
      true,
    );
    return node;
  }

  let observedFooter = null;
  let footerObserver = null;
  let composerObserver = null;
  const observedComposers = new Set();

  function updateFooterHeight(footer) {
    const parent = footer && footer.parentNode;
    if (!parent || !parent.style) return;
    const height = footer.getBoundingClientRect().height;
    measuredFooterHeight = Number.isFinite(height) && height > 0 ? height : 0;
    const rounded = Math.round(height * 100) / 100;
    parent.style.setProperty("--t3m-footer-height", `${rounded}px`);
  }

  function observeFooter(footer) {
    if (observedFooter === footer) {
      updateFooterHeight(footer);
      return;
    }
    if (footerObserver) {
      footerObserver.disconnect();
      footerObserver = null;
    }
    observedFooter = footer;
    updateFooterHeight(footer);
    if (typeof ResizeObserver === "function") {
      footerObserver = new ResizeObserver(() => {
        updateFooterHeight(footer);
        scheduleDockPlacement();
      });
      footerObserver.observe(footer, { box: "border-box" });
    }
  }

  function requestPlacementFrame(callback) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      return globalThis.requestAnimationFrame(callback);
    }
    return setTimeout(callback, 16);
  }

  function scheduleDockPlacement() {
    if (placementScheduled) return;
    placementScheduled = true;
    requestPlacementFrame(() => {
      placementScheduled = false;
      applyDockPlacement();
    });
  }

  function isMobileViewport() {
    if (typeof globalThis.matchMedia !== "function") return false;
    try {
      return Boolean(globalThis.matchMedia(MOBILE_QUERY).matches);
    } catch {
      return false;
    }
  }

  function rectsOverlap(a, b) {
    return (
      a.left < b.right &&
      a.right > b.left &&
      a.top < b.bottom &&
      a.bottom > b.top
    );
  }

  function chooseDockPlacement({
    viewportWidth,
    viewportHeight,
    dockHeight,
    composerRects = [],
    isMobile = false,
    previousMode = null,
    bottomOffset = DOCK_MARGIN,
  }) {
    if (isMobile) return { mode: "sidebar", width: null, bottom: null };
    const height =
      Number.isFinite(dockHeight) && dockHeight > 0
        ? dockHeight
        : DEFAULT_DOCK_HEIGHT;
    const right = viewportWidth - DOCK_MARGIN;
    const bottom = viewportHeight - bottomOffset;
    const top = bottom - height;
    const maxWidth = viewportWidth - DOCK_MARGIN * 2;
    const clearance =
      previousMode === "sidebar" ? DOCK_HYSTERESIS_CLEARANCE : DOCK_CLEARANCE;
    for (const candidate of DOCK_WIDTHS) {
      const width = Math.min(candidate, maxWidth);
      if (width <= 0) continue;
      const dockRect = { left: right - width, right, top, bottom };
      const blocked = composerRects.some((rect) =>
        rectsOverlap(dockRect, {
          left: rect.left - clearance,
          right: rect.right + clearance,
          top: rect.top - clearance,
          bottom: rect.bottom + clearance,
        }),
      );
      if (!blocked) return { mode: "floating", width, bottom: bottomOffset };
    }
    return { mode: "sidebar", width: null, bottom: null };
  }

  function findComposerElements() {
    if (typeof document === "undefined" || !document) return [];
    let elements = document.querySelectorAll('[data-slot="composer-shell"]');
    if (elements.length === 0) {
      elements = document.querySelectorAll("[data-chat-composer-form]");
    }
    return Array.from(elements);
  }

  // The visible composer box (T3's composer-host) without the context row that
  // the shell also wraps.
  function composerBoxRect(composer) {
    const host =
      typeof composer.querySelector === "function"
        ? composer.querySelector('[data-slot="composer-host"]')
        : null;
    const rect = (host || composer).getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }

  function dockBottomOffset(composers, viewportHeight) {
    let offset = DOCK_MARGIN;
    let nearest = Infinity;
    for (const composer of composers) {
      const rect = composerBoxRect(composer);
      if (!rect) continue;
      const gap = viewportHeight - rect.bottom;
      if (gap < DOCK_ALIGN_MIN_GAP || gap > DOCK_ALIGN_MAX_GAP) continue;
      if (gap < nearest) {
        nearest = gap;
        offset = Math.round(gap * 100) / 100;
      }
    }
    return offset;
  }

  function syncComposerObserver(composers) {
    if (typeof ResizeObserver !== "function") return;
    const current = new Set(composers);
    for (const composer of Array.from(observedComposers)) {
      if (current.has(composer)) continue;
      if (
        composerObserver &&
        typeof composerObserver.unobserve === "function"
      ) {
        composerObserver.unobserve(composer);
      }
      observedComposers.delete(composer);
    }
    for (const composer of current) {
      if (observedComposers.has(composer)) continue;
      if (!composerObserver) {
        composerObserver = new ResizeObserver(() => scheduleDockPlacement());
      }
      composerObserver.observe(composer, { box: "border-box" });
      observedComposers.add(composer);
    }
  }

  function applyDockPlacement() {
    if (typeof document === "undefined" || !document.documentElement) return;
    const docEl = document.documentElement;
    const viewportWidth = Number(globalThis.innerWidth) || 0;
    const viewportHeight = Number(globalThis.innerHeight) || 0;
    const isMobile = isMobileViewport();
    const composers = findComposerElements();
    syncComposerObserver(composers);
    const composerRects = [];
    for (const composer of composers) {
      const rect = composer.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        composerRects.push({
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        });
      }
    }
    const playerHeight =
      root && !root.hidden ? root.getBoundingClientRect().height || 0 : 0;
    const measured = measuredFooterHeight + playerHeight;
    const result = chooseDockPlacement({
      viewportWidth,
      viewportHeight,
      dockHeight: measured > 0 ? measured : DEFAULT_DOCK_HEIGHT,
      composerRects,
      isMobile,
      previousMode: collisionSidebar ? "sidebar" : "floating",
      bottomOffset: dockBottomOffset(composers, viewportHeight),
    });
    collisionSidebar = result.mode === "sidebar" && !isMobile;
    if (dockMode !== result.mode) {
      dockMode = result.mode;
      docEl.setAttribute("data-t3m-dock", result.mode);
    }
    if (result.mode === "floating") {
      const width = `${result.width}px`;
      if (dockWidth !== width) {
        dockWidth = width;
        docEl.style.setProperty("--t3m-dock-width", width);
      }
      const bottom = `${result.bottom}px`;
      if (dockBottom !== bottom) {
        dockBottom = bottom;
        docEl.style.setProperty("--t3m-dock-bottom", bottom);
      }
    } else {
      if (dockWidth !== null) {
        dockWidth = null;
        docEl.style.removeProperty("--t3m-dock-width");
      }
      if (dockBottom !== null) {
        dockBottom = null;
        docEl.style.removeProperty("--t3m-dock-bottom");
      }
    }
  }

  function ensureMounted() {
    const footer = findFooter();
    if (!footer || !footer.parentNode) {
      if (root && root.isConnected) root.remove();
      syncTicking();
      return;
    }
    if (!root) root = createRoot();
    if (
      root.parentNode !== footer.parentNode ||
      root.nextElementSibling !== footer
    ) {
      footer.parentNode.insertBefore(root, footer);
    }
    observeFooter(footer);
    scheduleDockPlacement();
    syncTicking();
  }

  function scheduleMount() {
    if (mountScheduled) return;
    mountScheduled = true;
    setTimeout(() => {
      mountScheduled = false;
      ensureMounted();
    }, 0);
  }

  function startObserver() {
    ensureMounted();
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("resize", scheduleDockPlacement);
    }
    const observer = new MutationObserver(() => {
      const footer = findFooter();
      if (
        !footer ||
        !root ||
        root.parentNode !== footer.parentNode ||
        root.nextElementSibling !== footer
      ) {
        scheduleMount();
      }
      scheduleDockPlacement();
    });
    const target = document.documentElement || document;
    observer.observe(target, { childList: true, subtree: true });
  }

  async function request(path, options = {}) {
    const headers = {
      [SECRET_HEADER]: config.secret,
      Accept: "application/json",
      ...(options.headers || {}),
    };
    const controller =
      typeof globalThis.AbortController === "function"
        ? new globalThis.AbortController()
        : null;
    let timeoutId = null;
    if (controller) {
      timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    }
    try {
      const response = await fetch(`${BRIDGE_BASE}${path}`, {
        ...options,
        headers,
        credentials: "omit",
        cache: "no-store",
        mode: "cors",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        throw new Error(`Bridge request failed with HTTP ${response.status}`);
      }
      return await response.json();
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const state = await request("/state");
      setSnapshot(state);
    } catch {
      setSnapshot({ phase: "unavailable", track: null });
    } finally {
      refreshing = false;
    }
  }

  async function runCommand(command) {
    if (typeof command !== "string" || !COMMANDS.has(command)) return;
    const wasClosed =
      !snapshot || snapshot.phase === "closed" || snapshot.phase === "error";
    if (command === "open" && wasClosed) {
      setSnapshot({ phase: "starting", track: null });
    }
    try {
      const result = await request("/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command }),
      });
      if (result && result.state) {
        setSnapshot(result.state);
      } else {
        void refresh();
      }
    } catch {
      void refresh();
    }
  }

  function startPolling() {
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refresh();
    }, POLL_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") void refresh();
      syncTicking();
    });
  }

  startObserver();
  startPolling();
  void refresh();
})();
