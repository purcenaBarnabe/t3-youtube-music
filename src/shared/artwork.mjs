export const ARTWORK_HOST_PATTERNS = Object.freeze([
  /^(?:lh[1-6])\.googleusercontent\.com$/,
  /^yt3\.googleusercontent\.com$/,
  /^yt3\.ggpht\.com$/,
  /^i\.ytimg\.com$/,
  /^img\.youtube\.com$/,
]);

export function isAllowedArtworkUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") return false;
  try {
    const url = new URL(rawUrl.trim());
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      (url.port === "" || url.port === "443") &&
      ARTWORK_HOST_PATTERNS.some((pattern) => pattern.test(url.hostname))
    );
  } catch {
    return false;
  }
}

export function sanitizeArtworkUrl(rawUrl) {
  if (!isAllowedArtworkUrl(rawUrl)) return null;
  return new URL(rawUrl.trim()).href;
}
