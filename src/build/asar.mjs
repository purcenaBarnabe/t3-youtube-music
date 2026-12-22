import fs from "node:fs";
import path from "node:path";

/**
 * Minimal read-only ASAR reader (the format Electron uses for app.asar).
 * Only reads the header and extracts selected entries; it never writes to the
 * installed application bundle.
 */
export function openAsar(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const header = Buffer.alloc(16);
    if (fs.readSync(fd, header, 0, 16, 0) !== 16) {
      throw new Error(`Invalid ASAR file (too short): ${asarPath}`);
    }
    const magic = header.readUInt32LE(0);
    const headerPickleSize = header.readUInt32LE(4);
    const jsonSize = header.readUInt32LE(12);
    if (magic !== 4) {
      throw new Error(`Invalid ASAR header magic ${magic}: ${asarPath}`);
    }
    if (
      jsonSize < 2 ||
      headerPickleSize < jsonSize + 4 ||
      headerPickleSize > stat.size ||
      jsonSize > 512 * 1024 * 1024
    ) {
      throw new Error(`Invalid ASAR header sizes: ${asarPath}`);
    }
    const jsonBuffer = Buffer.alloc(jsonSize);
    if (fs.readSync(fd, jsonBuffer, 0, jsonSize, 16) !== jsonSize) {
      throw new Error(`Could not read ASAR header: ${asarPath}`);
    }
    let tree;
    try {
      tree = JSON.parse(jsonBuffer.toString("utf8"));
    } catch (error) {
      throw new Error(`Invalid ASAR header JSON: ${error.message}`);
    }
    if (
      tree === null ||
      typeof tree !== "object" ||
      typeof tree.files !== "object"
    ) {
      throw new Error(`Invalid ASAR file tree: ${asarPath}`);
    }
    const dataOffset = 8 + headerPickleSize;
    const dataSize = stat.size - dataOffset;
    return { asarPath, fd, tree, dataOffset, dataSize, fileSize: stat.size };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function closeAsar(asar) {
  if (asar && typeof asar.fd === "number") {
    fs.closeSync(asar.fd);
    asar.fd = null;
  }
}

export function getNode(asar, parts) {
  let node = asar.tree;
  for (const part of parts) {
    if (!node || typeof node.files !== "object" || !node.files[part])
      return null;
    node = node.files[part];
  }
  return node;
}

function assertSafeRelativePath(relativePath) {
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new Error(`Unsafe ASAR entry path: ${relativePath}`);
  }
  const normalized = path.posix.normalize(relativePath.replaceAll("\\", "/"));
  if (
    normalized.startsWith("../") ||
    normalized === ".." ||
    normalized.includes("/../")
  ) {
    throw new Error(`Unsafe ASAR entry path: ${relativePath}`);
  }
  return normalized;
}

export function listFiles(node, base = "") {
  const out = [];
  for (const [name, child] of Object.entries(node.files || {})) {
    const relativePath = base ? `${base}/${name}` : name;
    assertSafeRelativePath(relativePath);
    if (child.files) {
      out.push(...listFiles(child, relativePath));
    } else {
      out.push({ relativePath, entry: child });
    }
  }
  return out;
}

export function extractNode(
  asar,
  node,
  destinationDir,
  { archivePath = [] } = {},
) {
  fs.mkdirSync(destinationDir, { recursive: true });
  const unpackedRoot = `${asar.asarPath}.unpacked`;
  let files = 0;
  let bytes = 0;

  for (const { relativePath, entry } of listFiles(node)) {
    const target = path.join(destinationDir, ...relativePath.split("/"));
    const resolved = path.resolve(target);
    const rootResolved = path.resolve(destinationDir) + path.sep;
    if (!resolved.startsWith(rootResolved)) {
      throw new Error(
        `Refusing to extract outside destination: ${relativePath}`,
      );
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });

    const size = Number(entry.size);
    if (!Number.isInteger(size) || size < 0) {
      throw new Error(`Invalid size for ASAR entry: ${relativePath}`);
    }

    if (entry.unpacked === true) {
      const source = path.join(
        unpackedRoot,
        ...archivePath,
        ...relativePath.split("/"),
      );
      let stat;
      try {
        stat = fs.statSync(source);
      } catch {
        throw new Error(`Missing unpacked ASAR file: ${relativePath}`);
      }
      if (!stat.isFile() || stat.size !== size) {
        throw new Error(
          `Unpacked ASAR file does not match header: ${relativePath}`,
        );
      }
      fs.copyFileSync(source, resolved);
    } else {
      const offset = Number(entry.offset);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset + size > asar.dataSize
      ) {
        throw new Error(`Invalid offset for ASAR entry: ${relativePath}`);
      }
      const buffer = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const count = fs.readSync(
          asar.fd,
          buffer,
          read,
          Math.min(4 * 1024 * 1024, size - read),
          asar.dataOffset + offset + read,
        );
        if (count <= 0) {
          throw new Error(`Truncated ASAR entry: ${relativePath}`);
        }
        read += count;
      }
      fs.writeFileSync(resolved, buffer, { mode: 0o644 });
    }
    files += 1;
    bytes += size;
  }
  return { files, bytes };
}
