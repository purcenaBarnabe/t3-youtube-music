import crypto from "node:crypto";
import http from "node:http";

import { COMMANDS } from "./youtube-music.mjs";
import { SECRET_HEADER } from "../shared/config.mjs";

const MAX_BODY_BYTES = 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const FALLBACK_ORIGIN = "t3code://app";

export function isAllowedOrigin(origin) {
  if (typeof origin !== "string" || origin.length === 0) return false;
  if (origin === "t3code://app" || origin === "t3code-dev://app") return true;
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function secretsMatch(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string")
    return false;
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function baseHeaders(origin) {
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return headers;
}

function sendJson(res, status, body, origin) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...baseHeaders(origin),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendEmpty(res, status, origin, extraHeaders = {}) {
  res.writeHead(status, { ...baseHeaders(origin), ...extraHeaders });
  res.end();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      const error = new Error("Expected application/json");
      error.status = 415;
      reject(error);
      req.resume();
      return;
    }
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      const error = new Error("Request body too large");
      error.status = 413;
      reject(error);
      req.resume();
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const error = new Error("Request body too large");
        error.status = 413;
        fail(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text));
      } catch {
        const error = new Error("Invalid JSON body");
        error.status = 400;
        reject(error);
      }
    });
    req.on("error", (error) => fail(error));
    req.on("aborted", () => {
      const error = new Error("Request aborted");
      error.status = 400;
      fail(error);
    });
  });
}

export function createBridgeServer({ bridge, config, logger = console } = {}) {
  if (!bridge) throw new Error("createBridgeServer requires a bridge");
  if (
    !config ||
    !Number.isInteger(config.port) ||
    typeof config.secret !== "string"
  ) {
    throw new Error("createBridgeServer requires a valid config");
  }

  const server = http.createServer(async (req, res) => {
    const expectedPort = server.expectedPort ?? config.port;

    const host = req.headers.host;
    if (host !== `127.0.0.1:${expectedPort}`) {
      sendJson(res, 403, { error: "forbidden_host" });
      return;
    }

    // Packaged T3 strips Origin/Sec-Fetch-* from main-window loopback
    // requests. A missing Origin is therefore treated as the production T3
    // renderer and gets a fixed ACAO; an explicit Origin must still be
    // allowlisted (explicit "null", empty or untrusted values are rejected).
    let responseOrigin;
    if (req.headers.origin === undefined) {
      responseOrigin = FALLBACK_ORIGIN;
    } else if (isAllowedOrigin(req.headers.origin)) {
      responseOrigin = req.headers.origin;
    } else {
      sendJson(res, 403, { error: "forbidden_origin" });
      return;
    }

    if (req.method === "OPTIONS") {
      const extra = {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": `Content-Type, ${SECRET_HEADER}`,
        "Access-Control-Max-Age": "600",
      };
      if (req.headers["access-control-request-private-network"] === "true") {
        extra["Access-Control-Allow-Private-Network"] = "true";
      }
      sendEmpty(res, 204, responseOrigin, extra);
      return;
    }

    const secretHeader = req.headers[SECRET_HEADER];
    if (
      typeof secretHeader !== "string" ||
      !secretsMatch(secretHeader, config.secret)
    ) {
      sendJson(res, 401, { error: "unauthorized" }, responseOrigin);
      return;
    }

    const rawUrl = req.url;
    if (
      typeof rawUrl !== "string" ||
      !rawUrl.startsWith("/") ||
      rawUrl.startsWith("//") ||
      rawUrl.includes("?") ||
      rawUrl.includes("#")
    ) {
      sendJson(res, 400, { error: "invalid_url" }, responseOrigin);
      return;
    }
    if (rawUrl !== "/state" && rawUrl !== "/command") {
      sendJson(res, 404, { error: "not_found" }, responseOrigin);
      return;
    }

    if (rawUrl === "/state") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, responseOrigin);
        return;
      }
      try {
        const state = await bridge.getState();
        sendJson(res, 200, state, responseOrigin);
      } catch (error) {
        logger.error?.("T3 Music state request failed:", error);
        sendJson(res, 500, { error: "internal_error" }, responseOrigin);
      }
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" }, responseOrigin);
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 400;
      sendJson(res, status, { error: "invalid_body" }, responseOrigin);
      return;
    }

    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.command !== "string" ||
      !COMMANDS.includes(body.command)
    ) {
      sendJson(res, 400, { error: "invalid_command" }, responseOrigin);
      return;
    }

    try {
      const state = await bridge.command(body.command);
      sendJson(res, 200, { ok: true, state }, responseOrigin);
    } catch (error) {
      if (error?.code === "UNSUPPORTED_COMMAND") {
        sendJson(res, 400, { error: "invalid_command" }, responseOrigin);
      } else {
        logger.error?.("T3 Music command failed:", error);
        sendJson(res, 502, { error: "command_failed" }, responseOrigin);
      }
    }
  });

  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}
