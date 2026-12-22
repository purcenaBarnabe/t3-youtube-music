import fs from "node:fs";
import path from "node:path";

/**
 * Builds a tiny ASAR archive for build tests. Packed files live in the archive,
 * unpacked files are written next to it under <asarPath>.unpacked.
 */
export function writeTestAsar(asarPath, { files = {}, unpacked = {} } = {}) {
  const root = { files: {} };
  const entries = [];

  const addEntry = (tree, relativePath, isUnpacked, content) => {
    const parts = relativePath.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} };
      node = node.files[part];
    }
    node.files[parts[parts.length - 1]] = isUnpacked
      ? { size: content.length, unpacked: true }
      : { size: content.length, offset: "0" };
    entries.push({ relativePath, isUnpacked, content });
  };

  for (const [relativePath, content] of Object.entries(files)) {
    addEntry(root, relativePath, false, Buffer.from(content));
  }
  for (const [relativePath, content] of Object.entries(unpacked)) {
    addEntry(root, relativePath, true, Buffer.from(content));
  }

  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  let offset = 0;
  for (const entry of entries) {
    if (!entry.isUnpacked) {
      const parts = entry.relativePath.split("/");
      let node = root;
      for (const part of parts) node = node.files[part];
      node.offset = String(offset);
      offset += entry.content.length;
    }
  }

  const data = Buffer.concat(
    entries.filter((e) => !e.isUnpacked).map((e) => e.content),
  );
  const json = Buffer.from(JSON.stringify(root), "utf8");
  const padding = (4 - (json.length % 4)) % 4;
  const headerPickleSize = 8 + json.length + padding;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerPickleSize, 4);
  prefix.writeUInt32LE(headerPickleSize - 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  const headerPadding = Buffer.alloc(padding);

  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  fs.writeFileSync(
    asarPath,
    Buffer.concat([prefix, json, headerPadding, data]),
  );

  for (const entry of entries) {
    if (!entry.isUnpacked) continue;
    const target = path.join(
      `${asarPath}.unpacked`,
      ...entry.relativePath.split("/"),
    );
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.content);
  }
  return asarPath;
}
