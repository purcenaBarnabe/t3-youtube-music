import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import {
  CONTROL_SELECTORS,
  extractStateFromDocument,
  isAllowedMusicUrl,
  readStateFromPage,
  sendPlayerCommand,
} from "../src/bridge/youtube-music.mjs";

const PLAYER_HTML = `<!doctype html><html><body>
  <ytmusic-player-bar>
    <div class="middle-controls">
      <div class="thumbnail-image-wrapper">
        <img id="song-image" src="https://lh3.googleusercontent.com/artwork=s120" />
      </div>
      <div class="song-info">
        <yt-formatted-string class="title">  Never Gonna Give You Up  </yt-formatted-string>
        <div class="byline"><a href="#">Rick Astley</a><span> • </span><a href="#">Whenever You Need Somebody</a></div>
      </div>
    </div>
    <tp-yt-paper-icon-button id="play-pause-button" title="Pause"></tp-yt-paper-icon-button>
    <tp-yt-paper-slider id="progress-bar" aria-valuenow="25" aria-valuemax="100"></tp-yt-paper-slider>
    <span class="time-info">0:45 / 3:32</span>
  </ytmusic-player-bar>
</body></html>`;

function domFrom(html) {
  return new JSDOM(html, { url: "https://music.youtube.com/" });
}

function stateOf(html) {
  const dom = domFrom(html);
  return extractStateFromDocument(dom.window.document, dom.window);
}

test("URL guard allows only https://music.youtube.com", () => {
  assert.equal(isAllowedMusicUrl("https://music.youtube.com/"), true);
  assert.equal(
    isAllowedMusicUrl("https://music.youtube.com/watch?v=abc&list=xyz"),
    true,
  );
  assert.equal(
    isAllowedMusicUrl("https://music.youtube.com:443/library"),
    true,
  );
  assert.equal(isAllowedMusicUrl("http://music.youtube.com/"), false);
  assert.equal(isAllowedMusicUrl("https://evil.example/"), false);
  assert.equal(
    isAllowedMusicUrl("https://music.youtube.com.evil.example/"),
    false,
  );
  assert.equal(
    isAllowedMusicUrl("https://user:pass@music.youtube.com/"),
    false,
  );
  assert.equal(isAllowedMusicUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedMusicUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedMusicUrl(""), false);
  assert.equal(isAllowedMusicUrl(null), false);
});

test("extracts real metadata, play state, artwork and progress from player bar DOM", () => {
  const state = stateOf(PLAYER_HTML);
  assert.equal(state.phase, "track");
  assert.deepEqual(state.track, {
    name: "Never Gonna Give You Up",
    artist: "Rick Astley",
    artworkUrl: "https://lh3.googleusercontent.com/artwork=s120",
    isPlaying: true,
    positionMs: 53000,
    durationMs: 212000,
  });
});

test("prefers video element time/isPlaying and falls back to mediaSession metadata", () => {
  // jsdom's <video> properties are not implemented; define media fields manually.
  const dom = domFrom(`<!doctype html><html><body>
    <ytmusic-player-bar>
      <div class="middle-controls">
        <yt-formatted-string class="title">Video Song</yt-formatted-string>
        <div class="byline">Some Artist • Album</div>
      </div>
      <tp-yt-paper-icon-button id="play-pause-button" title="Play"></tp-yt-paper-icon-button>
    </ytmusic-player-bar>
    <ytmusic-player><video></video></ytmusic-player>
  </body></html>`);
  const video = dom.window.document.querySelector("video");
  Object.defineProperties(video, {
    duration: { value: 100, configurable: true },
    currentTime: { value: 12.5, configurable: true },
    paused: { value: false, configurable: true },
    ended: { value: false, configurable: true },
  });
  const videoState = extractStateFromDocument(dom.window.document, dom.window);
  assert.equal(videoState.track.name, "Video Song");
  assert.equal(videoState.track.artist, "Some Artist");
  assert.equal(videoState.track.positionMs, 12500);
  assert.equal(videoState.track.durationMs, 100000);
  assert.equal(videoState.track.isPlaying, true);

  Object.defineProperty(video, "paused", { value: true, configurable: true });
  assert.equal(
    extractStateFromDocument(dom.window.document, dom.window).track.isPlaying,
    false,
  );

  const noPlayer = domFrom("<!doctype html><html><body></body></html>");
  Object.defineProperty(noPlayer.window.navigator, "mediaSession", {
    value: {
      metadata: {
        title: "Media Song",
        artist: "Media Artist",
        artwork: [{ src: "https://yt3.googleusercontent.com/media.jpg" }],
      },
    },
    configurable: true,
  });
  const mediaState = extractStateFromDocument(
    noPlayer.window.document,
    noPlayer.window,
  );
  assert.equal(mediaState.phase, "track");
  assert.equal(mediaState.track.name, "Media Song");
  assert.equal(mediaState.track.artist, "Media Artist");
  assert.equal(
    mediaState.track.artworkUrl,
    "https://yt3.googleusercontent.com/media.jpg",
  );
  assert.equal(mediaState.track.isPlaying, false);
});

function progressStateOf({
  timeInfo,
  sliderNow,
  sliderMax,
  videoDuration,
  videoCurrentTime,
}) {
  const sliderAttrs =
    sliderNow === undefined
      ? ""
      : ` aria-valuenow="${sliderNow}" aria-valuemax="${sliderMax}"`;
  const dom = domFrom(`<!doctype html><html><body>
    <ytmusic-player-bar>
      <yt-formatted-string class="title">Progress Song</yt-formatted-string>
      <tp-yt-paper-slider id="progress-bar"${sliderAttrs}></tp-yt-paper-slider>
      ${timeInfo === undefined ? "" : `<span class="time-info">${timeInfo}</span>`}
    </ytmusic-player-bar>
    <ytmusic-player><video></video></ytmusic-player>
  </body></html>`);
  const video = dom.window.document.querySelector("video");
  Object.defineProperties(video, {
    duration: { value: videoDuration, configurable: true },
    currentTime: { value: videoCurrentTime, configurable: true },
    paused: { value: false, configurable: true },
    ended: { value: false, configurable: true },
  });
  return extractStateFromDocument(dom.window.document, dom.window).track;
}

test("reads track time from player bar when gapless video timeline spans tracks", () => {
  const track = progressStateOf({
    timeInfo: "1:28 / 3:38",
    sliderNow: 88,
    sliderMax: 218,
    videoDuration: 459.25,
    videoCurrentTime: 347.68,
  });
  assert.equal(track.durationMs, 218000);
  assert.equal(track.positionMs, 88000);
});

test("uses video time when it agrees with player bar values", () => {
  const track = progressStateOf({
    timeInfo: "1:28 / 3:38",
    sliderNow: 88,
    sliderMax: 218,
    videoDuration: 218.4,
    videoCurrentTime: 88.6,
  });
  assert.equal(track.durationMs, 218400);
  assert.equal(track.positionMs, 88600);
});

test("uses video time when player bar has no time info", () => {
  const track = progressStateOf({
    videoDuration: 200,
    videoCurrentTime: 50,
  });
  assert.equal(track.durationMs, 200000);
  assert.equal(track.positionMs, 50000);
});

test("finds artwork inside YouTube Music's open shadow img host", () => {
  const dom = domFrom(`<!doctype html><html><body>
    <ytmusic-player-bar>
      <div class="thumbnail-image-wrapper"><yt-img-shadow></yt-img-shadow></div>
      <yt-formatted-string class="title">Shadow Song</yt-formatted-string>
      <div class="byline"><a href="#">Shadow Artist</a></div>
    </ytmusic-player-bar>
  </body></html>`);
  const host = dom.window.document.querySelector("yt-img-shadow");
  const shadow = host.attachShadow({ mode: "open" });
  const img = dom.window.document.createElement("img");
  img.setAttribute("src", "https://lh3.googleusercontent.com/shadow-art");
  shadow.appendChild(img);
  const state = extractStateFromDocument(dom.window.document, dom.window);
  assert.equal(
    state.track.artworkUrl,
    "https://lh3.googleusercontent.com/shadow-art",
  );
});

test("returns idle for empty player and rejects unsafe artwork URLs", () => {
  assert.deepEqual(
    stateOf(
      "<!doctype html><html><body><ytmusic-player-bar></ytmusic-player-bar></body></html>",
    ),
    {
      phase: "idle",
      track: null,
    },
  );
  assert.deepEqual(stateOf("<!doctype html><html><body></body></html>"), {
    phase: "idle",
    track: null,
  });
  const unsafe = stateOf(`<!doctype html><html><body>
    <ytmusic-player-bar>
      <yt-formatted-string class="title">Track</yt-formatted-string>
      <img id="song-image" src="javascript:alert(1)" />
      <img class="second" src="http://insecure.example/art.jpg" />
    </ytmusic-player-bar>
  </body></html>`);
  // The first image selector is used; javascript: is rejected.
  assert.equal(unsafe.phase, "track");
  assert.equal(unsafe.track.artworkUrl, null);
  const insecure = stateOf(`<!doctype html><html><body>
    <ytmusic-player-bar>
      <yt-formatted-string class="title">Track</yt-formatted-string>
      <img id="song-image" src="http://insecure.example/art.jpg" />
    </ytmusic-player-bar>
  </body></html>`);
  assert.equal(insecure.track.artworkUrl, null);
});

test("artwork allowlist restricts extraction to expected Google/YouTube CDN hosts", () => {
  const stateWithArtwork = (artworkUrl) =>
    stateOf(`<!doctype html><html><body>
      <ytmusic-player-bar>
        <yt-formatted-string class="title">Track</yt-formatted-string>
        <img id="song-image" src="${artworkUrl}" />
      </ytmusic-player-bar>
    </body></html>`);

  const allowed = [
    [
      "https://lh1.googleusercontent.com/a",
      "https://lh1.googleusercontent.com/a",
    ],
    [
      "https://lh3.googleusercontent.com/a",
      "https://lh3.googleusercontent.com/a",
    ],
    [
      "https://lh6.googleusercontent.com/a",
      "https://lh6.googleusercontent.com/a",
    ],
    [
      "https://yt3.googleusercontent.com/a",
      "https://yt3.googleusercontent.com/a",
    ],
    ["https://yt3.ggpht.com/a", "https://yt3.ggpht.com/a"],
    ["https://i.ytimg.com/vi/x/hq.jpg", "https://i.ytimg.com/vi/x/hq.jpg"],
    [
      "https://img.youtube.com/vi/x/hq.jpg",
      "https://img.youtube.com/vi/x/hq.jpg",
    ],
    [
      "https://lh3.googleusercontent.com:443/a",
      "https://lh3.googleusercontent.com/a",
    ],
  ];
  for (const [input, expected] of allowed) {
    assert.equal(stateWithArtwork(input).track.artworkUrl, expected, input);
  }

  const rejected = [
    "https://evil.example/art.jpg",
    "https://lh3.googleusercontent.com.evil.example/art.jpg",
    "https://evil-lh3.googleusercontent.com/art.jpg",
    "https://user:pass@lh3.googleusercontent.com/art.jpg",
    "https://lh3.googleusercontent.com@evil.example/art.jpg",
    "https://lh3.googleusercontent.com:8443/art.jpg",
    "http://lh3.googleusercontent.com/art.jpg",
    "https://music.youtube.com/art.jpg",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "//evil.example/art.jpg",
  ];
  for (const input of rejected) {
    assert.equal(stateWithArtwork(input).track.artworkUrl, null, input);
  }
});

test("readStateFromPage serializes extraction for page.evaluate and sanitizes output", async () => {
  const dom = domFrom(PLAYER_HTML);
  const page = {
    async evaluate(expression) {
      assert.equal(typeof expression, "string");
      return new Function("document", "window", `return ${expression}`)(
        dom.window.document,
        dom.window,
      );
    },
  };
  const state = await readStateFromPage(page);
  assert.equal(state.track.name, "Never Gonna Give You Up");
  assert.equal(state.track.artist, "Rick Astley");

  const dirtyPage = {
    async evaluate() {
      return {
        phase: "track",
        track: {
          name: "  Clean  ",
          artist: "  Artist  ",
          artworkUrl: "javascript:alert(1)",
          isPlaying: 1,
          positionMs: 999999,
          durationMs: 1000,
        },
      };
    },
  };
  const cleaned = await readStateFromPage(dirtyPage);
  assert.deepEqual(cleaned, {
    phase: "track",
    track: {
      name: "Clean",
      artist: "Artist",
      artworkUrl: null,
      isPlaying: true,
      positionMs: 1000,
      durationMs: 1000,
    },
  });
  const empty = await readStateFromPage({
    evaluate: async () => ({ phase: "track", track: { name: "" } }),
  });
  assert.deepEqual(empty, { phase: "idle", track: null });

  const untrustedArtwork = await readStateFromPage({
    async evaluate() {
      return {
        phase: "track",
        track: {
          name: "Untrusted",
          artworkUrl: "https://evil.example/art.jpg",
        },
      };
    },
  });
  assert.equal(untrustedArtwork.track.artworkUrl, null);
  const trustedArtwork = await readStateFromPage({
    async evaluate() {
      return {
        phase: "track",
        track: {
          name: "Trusted",
          artworkUrl: "https://lh3.googleusercontent.com/art",
        },
      };
    },
  });
  assert.equal(
    trustedArtwork.track.artworkUrl,
    "https://lh3.googleusercontent.com/art",
  );
});

function createFakePage({
  available = new Set(),
  clickError = null,
  keyboardError = null,
} = {}) {
  const log = [];
  return {
    log,
    available,
    locator(selector) {
      return {
        first() {
          return {
            async count() {
              return available.has(selector) ? 1 : 0;
            },
            async click(options) {
              if (clickError) throw clickError;
              log.push({ type: "click", selector, options });
            },
          };
        },
      };
    },
    keyboard: {
      async press(key) {
        if (keyboardError) throw keyboardError;
        log.push({ type: "key", key });
      },
    },
  };
}

test("sendPlayerCommand clicks known controls and falls back to keyboard only when missing", async () => {
  const page = createFakePage({
    available: new Set([
      "#previous-button",
      "#play-pause-button",
      "#next-button",
    ]),
  });
  await sendPlayerCommand(page, "previous");
  await sendPlayerCommand(page, "playpause");
  await sendPlayerCommand(page, "next");
  assert.deepEqual(
    page.log.map((entry) => entry.selector),
    ["#previous-button", "#play-pause-button", "#next-button"],
  );
  assert.ok(
    page.log.every(
      (entry) => entry.type === "click" && entry.options.timeout === 1500,
    ),
  );

  const fallback = createFakePage({
    available: new Set([CONTROL_SELECTORS.next[1]]),
  });
  await sendPlayerCommand(fallback, "next");
  assert.equal(fallback.log[0].selector, CONTROL_SELECTORS.next[1]);

  const keyboardOnly = createFakePage({ available: new Set() });
  await sendPlayerCommand(keyboardOnly, "previous");
  await sendPlayerCommand(keyboardOnly, "playpause");
  await sendPlayerCommand(keyboardOnly, "next");
  assert.deepEqual(keyboardOnly.log, [
    { type: "key", key: "Shift+P" },
    { type: "key", key: "k" },
    { type: "key", key: "Shift+N" },
  ]);

  const broken = createFakePage({
    available: new Set(),
    keyboardError: new Error("keyboard unavailable"),
  });
  await assert.rejects(
    () => sendPlayerCommand(broken, "next"),
    /Could not find the YouTube Music next control/,
  );
  await assert.rejects(
    () => sendPlayerCommand(broken, "eval"),
    /Unsupported player command/,
  );
  await assert.rejects(
    () => sendPlayerCommand(broken, "open"),
    /Unsupported player command/,
  );
});
