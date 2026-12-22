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
  let failedArtworkUrl = null;
  let refreshing = false;
  let mountScheduled = false;
  let pollTimer = null;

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
    if (track) {
      const progress = element("div", "t3m-progress");
      progress.setAttribute("aria-hidden", "true");
      const fill = element("div", "t3m-progress-fill");
      progress.appendChild(fill);
      container.appendChild(progress);
      progressFill = fill;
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

  function updateProgress() {
    if (!progressFill) return;
    const track =
      snapshot && snapshot.phase === "track" ? snapshot.track : null;
    const progress =
      track && track.durationMs > 0
        ? Math.min(Math.max(track.positionMs / track.durationMs, 0), 1)
        : 0;
    progressFill.style.transform = `scaleX(${progress})`;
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
      remeasureFooterIfVisibilityChanged(wasHidden);
      return;
    }

    const key = viewKeyFor(snapshot);
    if (key !== lastRenderKey) {
      lastRenderKey = key;
      progressFill = null;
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
    updateProgress();
  }

  function setSnapshot(next) {
    snapshot = normalizeState(next);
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

  function updateFooterHeight(footer) {
    const parent = footer && footer.parentNode;
    if (!parent || !parent.style) return;
    const height = footer.getBoundingClientRect().height;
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
      footerObserver = new ResizeObserver(() => updateFooterHeight(footer));
      footerObserver.observe(footer, { box: "border-box" });
    }
  }

  function ensureMounted() {
    const footer = findFooter();
    if (!footer || !footer.parentNode) {
      if (root && root.isConnected) root.remove();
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
    const response = await fetch(`${BRIDGE_BASE}${path}`, {
      ...options,
      headers,
      credentials: "omit",
      cache: "no-store",
      mode: "cors",
    });
    if (!response.ok) {
      throw new Error(`Bridge request failed with HTTP ${response.status}`);
    }
    return response.json();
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
    });
  }

  startObserver();
  startPolling();
  void refresh();
})();
