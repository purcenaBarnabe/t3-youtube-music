export const INJECT_START = "<!-- t3-music:start -->";
export const INJECT_END = "<!-- t3-music:end -->";

export const INJECTED_SNIPPET = `${INJECT_START}
    <link rel="stylesheet" href="/music/widget.css" data-t3-music="css" />
    <script src="/music/config.js" defer data-t3-music="config"></script>
    <script src="/music/widget.js" defer data-t3-music="widget"></script>
    ${INJECT_END}`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Adds the local widget assets to the extracted T3 web index.html. Runs only
 * on the copied dist file, never on the installed application. Safe to run
 * repeatedly.
 */
export function injectWidget(html) {
  if (typeof html !== "string" || !html.includes("</head>")) {
    throw new Error(
      "T3 web index.html has no </head> to inject the music player into",
    );
  }
  const blockPattern = new RegExp(
    `${escapeRegExp(INJECT_START)}[\\s\\S]*?${escapeRegExp(INJECT_END)}[^\\S\\r\\n]*\\r?\\n?`,
    "g",
  );
  const cleaned = html.replace(blockPattern, "");
  const index = cleaned.lastIndexOf("</head>");
  const before = cleaned.slice(0, index).replace(/[ \t]*$/, "");
  return `${before}    ${INJECTED_SNIPPET}\n  ${cleaned.slice(index)}`;
}

export function hasInjectedWidget(html) {
  return (
    typeof html === "string" &&
    html.includes(INJECT_START) &&
    html.includes(INJECT_END) &&
    html.includes('href="/music/widget.css"') &&
    html.includes('src="/music/config.js"') &&
    html.includes('src="/music/widget.js"')
  );
}
