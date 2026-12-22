import http from "node:http";

export function httpRequest({
  port,
  method = "GET",
  path = "/state",
  headers = {},
  body,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const finalHeaders = { ...headers };
    if (payload !== null && finalHeaders["Content-Length"] === undefined) {
      finalHeaders["Content-Length"] = String(payload.length);
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: finalHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function waitFor(
  predicate,
  { timeout = 2000, interval = 10 } = {},
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("Timed out waiting for condition");
}

export async function waitForPort(server) {
  const address = server.address();
  if (address && typeof address === "object") return address.port;
  return new Promise((resolve) => {
    server.once("listening", () => resolve(server.address().port));
  });
}
