"use strict";

// Folder source: play a clear DVD or Blu-ray that the operating system has
// already mounted, using File objects from a directory picker instead of the
// laserwebd SCSI relay.
//
// The existing DVD and Blu-ray WASM modules read absolute 2,048-byte sectors
// and parse UDF themselves. Rather than rebuild them with a filesystem, this
// module presents the picked files as a synthetic, read-only UDF 1.02 volume:
// volume and file-system descriptors are generated in memory, and every data
// sector maps to a byte range of one picked File, read on demand. Nothing is
// decrypted, no key is read or used, and no disc payload is written to
// storage. Data bytes exist only in a bounded in-memory read-ahead that is
// wiped when consumed, on seek, and on close.
//
// A scrambled (CSS) DVD fails because the drive refuses the OS's reads of its
// scrambled sectors, or, if bytes are returned, because the PES scrambling
// flags are set (checked by probeFolderDVDProtection before playback). An AACS
// Blu-ray keeps its AACS/ directory in the synthetic volume, so libbluray's
// clear-only marker check classifies it as protected exactly as it does in
// drive mode.

const blockSize = 2048;
const maximumBlocksPerRead = 256;
const maximumEntries = 20000;
const maximumDepth = 16;
const maximumNameBytes = 255;
const maximumExtentBytes = 0x3ffff800;
const maximumImageBlocks = 0x7ffffffe;
const partitionStart = 257;
const chunkBlocks = 256;
const chunkBytes = chunkBlocks * blockSize;
const maximumPrefetchBytes = 32 * 1024 * 1024;
const maximumPendingChunks = 4;
const dvdROMProfile = 0x10;
const bdROMProfile = 0x40;

export class FolderSourceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "FolderSourceError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new FolderSourceError(code, message, details);
}

// ---------------------------------------------------------------------------
// Entry normalization

const dvdUpperDirectories = new Set(["VIDEO_TS", "AUDIO_TS"]);
const blurayDirectories = new Set([
  "BDMV", "PLAYLIST", "CLIPINF", "STREAM", "SSIF", "AUXDATA", "BDJO", "JAR",
  "META", "BACKUP", "CERTIFICATE", "AACS", "BDSVM", "DUPLICATE", "DL", "TN",
]);
const blurayFiles = new Map([
  "index.bdmv", "MovieObject.bdmv", "sound.bdmv", "id.bdmv", "Unit_Key_RO.inf",
  "MKB_RO.inf", "MKB_RW.inf", "Content000.cer", "Content001.cer",
  "ContentHash000.tbl", "ContentHash001.tbl", "ContentRevocation.lst",
  "PMSN.inf", "app.discroot.crt", "bu.discroot.crt",
].map(name => [name.toLowerCase(), name]));
const blurayNumbered = /^(\d{5})\.(mpls|clpi|m2ts|ssif|bdjo|jar|svm|cci)$/i;

function utf8Length(value) {
  return new TextEncoder().encode(value).length;
}

function validName(name) {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." &&
    !/[\/\\\u0000]/.test(name) && utf8Length(name) <= maximumNameBytes;
}

function blobLike(value) {
  return value !== null && typeof value === "object" && Number.isSafeInteger(value.size) &&
    value.size >= 0 && typeof value.slice === "function";
}

function canonicalName(kind, parentNames, name) {
  if (kind === "dvd") {
    const upper = name.toUpperCase();
    if (parentNames.length === 0 && dvdUpperDirectories.has(upper)) return upper;
    if (parentNames.length === 1 && dvdUpperDirectories.has(parentNames[0])) return upper;
    return name;
  }
  const upper = name.toUpperCase();
  if (blurayDirectories.has(upper)) return upper;
  const known = blurayFiles.get(name.toLowerCase());
  if (known !== undefined) return known;
  const numbered = blurayNumbered.exec(name);
  if (numbered !== null) return `${numbered[1]}.${numbered[2].toLowerCase()}`;
  return name;
}

function splitPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) {
    fail("folder_entry_invalid", "folder entry path is invalid");
  }
  const parts = path.split("/");
  if (parts.length > maximumDepth || !parts.every(validName)) {
    fail("folder_entry_invalid", "folder entry path is invalid");
  }
  return parts;
}

function detectKind(paths) {
  const lower = new Set(paths.map(parts => parts.join("/").toLowerCase()));
  if (lower.has("bdmv/index.bdmv")) return { kind: "bluray", prefix: [] };
  if (lower.has("video_ts/video_ts.ifo")) return { kind: "dvd", prefix: [] };
  if (lower.has("video_ts.ifo")) return { kind: "dvd", prefix: ["VIDEO_TS"] };
  if (lower.has("index.bdmv") && lower.has("movieobject.bdmv")) {
    fail("folder_pick_bdmv_parent",
      "Choose the disc's top folder (the one that contains BDMV), not BDMV itself");
  }
  fail("folder_not_disc", "This folder has no VIDEO_TS/VIDEO_TS.IFO or BDMV/index.bdmv");
}

function newDirectory(name, parent) {
  return { directory: true, name, parent, children: new Map(), path: parent === null ? "" :
    (parent.path === "" ? name : `${parent.path}/${name}`) };
}

// normalizeFolderEntries validates the structured-cloned picker result and
// returns a canonical directory tree. Entries are {path, file} for files and
// {path, directory: true} for (possibly empty) directories.
export function normalizeFolderEntries(entries, { label = "" } = {}) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > maximumEntries) {
    fail("folder_entry_invalid", "folder entry list is empty or too large");
  }
  const parsed = entries.map(entry => {
    if (entry === null || typeof entry !== "object") fail("folder_entry_invalid", "folder entry is malformed");
    const parts = splitPath(entry.path);
    if (entry.directory === true) return { parts, directory: true };
    if (!blobLike(entry.file)) fail("folder_entry_invalid", "folder file entry has no readable File");
    return { parts, directory: false, file: entry.file };
  });
  const { kind, prefix } = detectKind(parsed.filter(item => !item.directory).map(item => item.parts));
  const root = newDirectory("", null);
  let fileCount = 0;
  let directoryCount = 1;
  for (const item of parsed) {
    const parts = [...prefix, ...item.parts];
    if (parts.length > maximumDepth) fail("folder_entry_invalid", "folder entry is nested too deeply");
    let directory = root;
    const names = [];
    for (let index = 0; index < parts.length; index += 1) {
      const last = index === parts.length - 1;
      const name = canonicalName(kind, names, parts[index]);
      names.push(name);
      const existing = directory.children.get(name);
      if (last && !item.directory) {
        if (existing !== undefined) fail("folder_entry_duplicate", `duplicate folder entry ${names.join("/")}`);
        directory.children.set(name, {
          directory: false, name, parent: directory, file: item.file, size: item.file.size,
          path: names.join("/"),
        });
        fileCount += 1;
        break;
      }
      if (existing === undefined) {
        const created = newDirectory(name, directory);
        directory.children.set(name, created);
        directoryCount += 1;
        directory = created;
      } else if (existing.directory) {
        directory = existing;
      } else {
        fail("folder_entry_duplicate", `folder entry ${names.join("/")} is both a file and a directory`);
      }
    }
  }
  const safeLabel = String(label).replace(/[^A-Za-z0-9_ .-]/g, "_").slice(0, 30) || "LASERWEB";
  return { kind, root, fileCount, directoryCount, label: safeLabel };
}

// ---------------------------------------------------------------------------
// Synthetic UDF 1.02 volume

const crcTable = (() => {
  const table = new Uint16Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    table[value] = crc & 0xffff;
  }
  return table;
})();

function crc16(bytes, start, length) {
  let crc = 0;
  for (let index = start; index < start + length; index += 1) {
    crc = ((crc << 8) ^ crcTable[((crc >> 8) ^ bytes[index]) & 0xff]) & 0xffff;
  }
  return crc;
}

class Fields {
  constructor(bytes, base = 0) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.base = base;
  }
  u8(offset, value) { this.view.setUint8(this.base + offset, value); }
  u16(offset, value) { this.view.setUint16(this.base + offset, value, true); }
  u32(offset, value) { this.view.setUint32(this.base + offset, value >>> 0, true); }
  u64(offset, value) {
    this.view.setUint32(this.base + offset, value % 0x100000000, true);
    this.view.setUint32(this.base + offset + 4, Math.floor(value / 0x100000000), true);
  }
  ascii(offset, value) {
    for (let index = 0; index < value.length; index += 1) this.u8(offset + index, value.charCodeAt(index) & 0x7f);
  }
  // ECMA-167 1/7.2.12 dstring with OSTA CS0 8-bit compression.
  dstring(offset, length, value) {
    const text = value.slice(0, length - 2);
    if (text.length === 0) return;
    this.u8(offset, 8);
    this.ascii(offset + 1, text);
    this.u8(offset + length - 1, text.length + 1);
  }
  charspec(offset) {
    this.u8(offset, 0);
    this.ascii(offset + 1, "OSTA Compressed Unicode");
  }
  regid(offset, identifier, suffix = []) {
    this.ascii(offset + 1, identifier);
    suffix.forEach((value, index) => this.u8(offset + 24 + index, value));
  }
  timestamp(offset) {
    // 2000-01-01 00:00:00 UTC; deterministic and unused by the parsers.
    this.u16(offset, 0x1000);
    this.u16(offset + 2, 2000);
    this.u8(offset + 4, 1);
    this.u8(offset + 5, 1);
  }
  extent(offset, length, location) {
    this.u32(offset, length);
    this.u32(offset + 4, location);
  }
  longAD(offset, length, location, partition = 0) {
    this.u32(offset, length);
    this.u32(offset + 4, location);
    this.u16(offset + 8, partition);
  }
}

const udfDomainSuffix = [0x02, 0x01, 0x00];
const implementationSuffix = [0x05, 0x00];

function tag(bytes, base, identifier, location, descriptorLength) {
  const fields = new Fields(bytes, base);
  fields.u16(0, identifier);
  fields.u16(2, 2);
  fields.u16(6, 1);
  fields.u16(8, crc16(bytes, base + 16, descriptorLength - 16));
  fields.u16(10, descriptorLength - 16);
  fields.u32(12, location);
  let checksum = 0;
  for (let index = 0; index < 16; index += 1) if (index !== 4) checksum = (checksum + bytes[base + index]) & 0xff;
  fields.u8(4, checksum);
}

function block() {
  return new Uint8Array(blockSize);
}

function volumeRecognition(identifier) {
  const bytes = block();
  bytes[0] = 0;
  for (let index = 0; index < 5; index += 1) bytes[1 + index] = identifier.charCodeAt(index);
  bytes[6] = 1;
  return bytes;
}

function primaryVolumeDescriptor(location, label) {
  const bytes = block();
  const f = new Fields(bytes);
  f.u32(16, 1);
  f.u32(20, 0);
  f.dstring(24, 32, label);
  f.u16(56, 1);
  f.u16(58, 1);
  f.u16(60, 2);
  f.u16(62, 2);
  f.u32(64, 1);
  f.u32(68, 1);
  f.dstring(72, 128, `00000000${label}`);
  f.charspec(200);
  f.charspec(264);
  f.timestamp(376);
  f.regid(388, "*LASERWEB", implementationSuffix);
  tag(bytes, 0, 1, location, 512);
  return bytes;
}

function implementationUseDescriptor(location, label) {
  const bytes = block();
  const f = new Fields(bytes);
  f.u32(16, 2);
  f.regid(20, "*UDF LV Info", udfDomainSuffix);
  f.charspec(52);
  f.dstring(116, 128, label);
  f.regid(352, "*LASERWEB", implementationSuffix);
  tag(bytes, 0, 4, location, 512);
  return bytes;
}

function partitionDescriptor(location, partitionLength) {
  const bytes = block();
  const f = new Fields(bytes);
  f.u32(16, 3);
  f.u16(20, 1);
  f.u16(22, 0);
  f.regid(24, "+NSR02");
  f.u32(184, 1);
  f.u32(188, partitionStart);
  f.u32(192, partitionLength);
  f.regid(196, "*LASERWEB", implementationSuffix);
  tag(bytes, 0, 5, location, 512);
  return bytes;
}

function logicalVolumeDescriptor(location, label) {
  const bytes = block();
  const f = new Fields(bytes);
  f.u32(16, 4);
  f.charspec(20);
  f.dstring(84, 128, label);
  f.u32(212, blockSize);
  f.regid(216, "*OSTA UDF Compliant", udfDomainSuffix);
  f.longAD(248, blockSize, 0, 0);
  f.u32(264, 6);
  f.u32(268, 1);
  f.regid(272, "*LASERWEB", implementationSuffix);
  f.extent(432, 2 * blockSize, 64);
  f.u8(440, 1);
  f.u8(441, 6);
  f.u16(442, 1);
  f.u16(444, 0);
  tag(bytes, 0, 6, location, 446);
  return bytes;
}

function unallocatedSpaceDescriptor(location) {
  const bytes = block();
  new Fields(bytes).u32(16, 5);
  tag(bytes, 0, 7, location, 24);
  return bytes;
}

function terminatingDescriptor(location) {
  const bytes = block();
  tag(bytes, 0, 8, location, 512);
  return bytes;
}

function integrityDescriptor(location, partitionLength, files, directories) {
  const bytes = block();
  const f = new Fields(bytes);
  f.timestamp(16);
  f.u32(28, 1);
  f.u64(40, 16 + files + directories);
  f.u32(72, 1);
  f.u32(76, 46);
  f.u32(80, 0);
  f.u32(84, partitionLength);
  f.regid(88, "*LASERWEB", implementationSuffix);
  f.u32(120, files);
  f.u32(124, directories);
  f.u16(128, 0x0102);
  f.u16(130, 0x0102);
  f.u16(132, 0x0102);
  tag(bytes, 0, 9, location, 134);
  return bytes;
}

function anchorDescriptor(location) {
  const bytes = block();
  const f = new Fields(bytes);
  f.extent(16, 16 * blockSize, 32);
  f.extent(24, 16 * blockSize, 48);
  tag(bytes, 0, 2, location, 512);
  return bytes;
}

function fileSetDescriptor(label, rootLbn) {
  const bytes = block();
  const f = new Fields(bytes);
  f.timestamp(16);
  f.u16(28, 3);
  f.u16(30, 3);
  f.u32(32, 1);
  f.u32(36, 1);
  f.charspec(48);
  f.dstring(112, 128, label);
  f.charspec(240);
  f.dstring(304, 32, label);
  f.longAD(400, blockSize, rootLbn, 0);
  f.regid(416, "*OSTA UDF Compliant", udfDomainSuffix);
  tag(bytes, 0, 256, 0, 512);
  return bytes;
}

function encodeIdentifier(name) {
  const codes = Array.from(name, character => character.codePointAt(0));
  if (codes.every(code => code < 256)) return Uint8Array.from([8, ...codes]);
  const units = [];
  for (let index = 0; index < name.length; index += 1) units.push(name.charCodeAt(index));
  const bytes = new Uint8Array(1 + units.length * 2);
  bytes[0] = 16;
  units.forEach((unit, index) => { bytes[1 + index * 2] = unit >> 8; bytes[2 + index * 2] = unit & 0xff; });
  if (bytes.length > maximumNameBytes) fail("folder_entry_invalid", "folder entry name is too long");
  return bytes;
}

function fileIdentifierLength(identifier) {
  return 4 * Math.ceil((38 + identifier.length) / 4);
}

function sortedChildren(directory) {
  return [...directory.children.values()].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

// DVD-Video readers in UDF mode assume VTS_nn_1..9.VOB are contiguous, so the
// data layout follows a pressed disc: IFO, menu VOB, title VOBs, then BUP.
function dvdOrderKey(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!path.startsWith("VIDEO_TS/")) return `9${path}`;
  if (name === "VIDEO_TS.IFO") return "0000";
  if (name === "VIDEO_TS.VOB") return "0001";
  if (name === "VIDEO_TS.BUP") return "0002";
  const match = /^VTS_(\d\d)_(\d)\.(IFO|VOB|BUP)$/.exec(name);
  if (match === null) return `8${name}`;
  const rank = match[3] === "IFO" ? 0 : match[3] === "BUP" ? 11 : 1 + Number(match[2]);
  return `1${match[1]}${String(rank).padStart(2, "0")}`;
}

export class UDFImage {
  #metadata = new Map();
  #entryBlocks = [];
  #directoryData = new Map();
  #extents = [];
  #nodes = [];

  constructor(source) {
    const { root, label, kind } = source;
    this.kind = kind;
    this.label = label;
    // Pass 1: one File Entry block per node, breadth first from the root.
    const order = [];
    const queue = [root];
    while (queue.length > 0) {
      const node = queue.shift();
      order.push(node);
      if (node.directory) queue.push(...sortedChildren(node));
    }
    let next = 2;
    for (const node of order) {
      node.entryLbn = next;
      this.#entryBlocks[next] = node;
      next += 1;
    }
    // Pass 2: directory contents (File Identifier Descriptors).
    for (const node of order) {
      if (!node.directory) continue;
      const children = sortedChildren(node);
      const identifiers = children.map(child => encodeIdentifier(child.name));
      const length = 40 + identifiers.reduce((sum, identifier) => sum + fileIdentifierLength(identifier), 0);
      const blocks = Math.ceil(length / blockSize);
      node.dataLbn = next;
      node.size = length;
      next += blocks;
      const data = new Uint8Array(blocks * blockSize);
      let offset = 0;
      const write = (child, identifier, characteristics) => {
        const f = new Fields(data, offset);
        const recordLength = fileIdentifierLength(identifier);
        f.u16(16, 1);
        f.u8(18, characteristics);
        f.u8(19, identifier.length);
        f.longAD(20, blockSize, child.entryLbn, 0);
        f.u16(36, 0);
        data.set(identifier, offset + 38);
        tag(data, offset, 257, node.dataLbn + Math.floor(offset / blockSize), recordLength);
        offset += recordLength;
      };
      write(node.parent ?? node, new Uint8Array(0), 0x0a);
      children.forEach((child, index) => write(child, identifiers[index], child.directory ? 0x02 : 0));
      this.#directoryData.set(node.dataLbn, { node, data });
      for (let index = 0; index < blocks; index += 1) this.#entryBlocks[node.dataLbn + index] = { directoryBlock: node, index };
    }
    // Pass 3: file data.
    const files = order.filter(node => !node.directory);
    if (kind === "dvd") {
      files.sort((left, right) => {
        const a = dvdOrderKey(left.path);
        const b = dvdOrderKey(right.path);
        return a < b ? -1 : a > b ? 1 : 0;
      });
    }
    for (const node of files) {
      const blocks = Math.ceil(node.size / blockSize);
      node.dataLbn = next;
      if (blocks > 0) {
        this.#extents.push({ start: partitionStart + next, blocks, node });
        next += blocks;
      }
      if (Math.ceil(node.size / maximumExtentBytes) > 200) {
        fail("folder_entry_invalid", `${node.path} is too large for one UDF file entry`);
      }
    }
    this.#nodes = order;
    this.partitionLength = next;
    this.blockCount = partitionStart + next + 1;
    if (this.blockCount > maximumImageBlocks) fail("folder_too_large", "folder exceeds the 4 TiB sector range");
    const directories = order.filter(node => node.directory).length;
    const lastBlock = this.blockCount - 1;
    this.#metadata.set(16, volumeRecognition("BEA01"));
    this.#metadata.set(17, volumeRecognition("NSR02"));
    this.#metadata.set(18, volumeRecognition("TEA01"));
    for (const base of [32, 48]) {
      this.#metadata.set(base, primaryVolumeDescriptor(base, label));
      this.#metadata.set(base + 1, implementationUseDescriptor(base + 1, label));
      this.#metadata.set(base + 2, partitionDescriptor(base + 2, this.partitionLength));
      this.#metadata.set(base + 3, logicalVolumeDescriptor(base + 3, label));
      this.#metadata.set(base + 4, unallocatedSpaceDescriptor(base + 4));
      this.#metadata.set(base + 5, terminatingDescriptor(base + 5));
    }
    this.#metadata.set(64, integrityDescriptor(64, this.partitionLength, files.length, directories));
    this.#metadata.set(65, terminatingDescriptor(65));
    this.#metadata.set(256, anchorDescriptor(256));
    this.#metadata.set(lastBlock, anchorDescriptor(lastBlock));
    this.#metadata.set(partitionStart, fileSetDescriptor(label, root.entryLbn));
    this.#metadata.set(partitionStart + 1, terminatingDescriptor(1));
    this.#extents.sort((left, right) => left.start - right.start);
  }

  get lastLba() { return this.blockCount - 1; }

  #fileEntry(node) {
    const bytes = block();
    const f = new Fields(bytes);
    const extents = [];
    if (node.directory) {
      extents.push([node.size, node.dataLbn]);
    } else {
      for (let offset = 0; offset < node.size; offset += maximumExtentBytes) {
        extents.push([Math.min(maximumExtentBytes, node.size - offset), node.dataLbn + offset / blockSize]);
      }
    }
    f.u32(16, 0);
    f.u16(20, 4);
    f.u16(24, 1);
    f.u8(27, node.directory ? 4 : 5);
    f.u16(34, 0);
    f.u32(36, 0xffffffff);
    f.u32(40, 0xffffffff);
    f.u32(44, node.directory ? 0x14a5 : 0x1084);
    f.u16(48, node.directory ? 1 + [...node.children.values()].filter(child => child.directory).length : 1);
    f.u64(56, node.size);
    f.u64(64, Math.ceil(node.size / blockSize));
    f.timestamp(72);
    f.timestamp(84);
    f.timestamp(96);
    f.u32(108, 1);
    f.regid(128, "*LASERWEB", implementationSuffix);
    f.u64(160, node.parent === null ? 0 : 16 + node.entryLbn);
    f.u32(168, 0);
    f.u32(172, extents.length * 8);
    extents.forEach(([length, location], index) => {
      f.u32(176 + index * 8, length);
      f.u32(180 + index * 8, location);
    });
    tag(bytes, 0, 261, node.entryLbn, 176 + extents.length * 8);
    return bytes;
  }

  // Returns {kind: "metadata", bytes} | {kind: "file", node, offset, blocks} |
  // {kind: "zero", blocks} for the run that starts at lba, capped at limit.
  locate(lba, limit) {
    const fixed = this.#metadata.get(lba);
    if (fixed !== undefined) return { kind: "metadata", bytes: fixed, blocks: 1 };
    const relative = lba - partitionStart;
    const owner = relative >= 0 ? this.#entryBlocks[relative] : undefined;
    if (owner !== undefined) {
      if (owner.directoryBlock !== undefined) {
        const { data } = this.#directoryData.get(owner.directoryBlock.dataLbn);
        return { kind: "metadata", bytes: data.subarray(owner.index * blockSize, (owner.index + 1) * blockSize), blocks: 1 };
      }
      return { kind: "metadata", bytes: this.#fileEntry(owner), blocks: 1 };
    }
    let low = 0;
    let high = this.#extents.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const extent = this.#extents[middle];
      if (lba < extent.start) high = middle - 1;
      else if (lba >= extent.start + extent.blocks) low = middle + 1;
      else {
        const offsetBlocks = lba - extent.start;
        return {
          kind: "file", node: extent.node, offset: offsetBlocks * blockSize,
          blocks: Math.min(limit, extent.blocks - offsetBlocks),
        };
      }
    }
    return { kind: "zero", blocks: 1 };
  }

  find(path) {
    let node = this.#nodes[0];
    for (const part of path.split("/")) {
      if (node === undefined || !node.directory) return undefined;
      node = node.children.get(part);
    }
    return node;
  }
}

export function openFolderSource(entries, options = {}) {
  const source = normalizeFolderEntries(entries, options);
  const image = new UDFImage(source);
  return {
    kind: source.kind,
    label: source.label,
    image,
    currentProfile: source.kind === "bluray" ? bdROMProfile : dvdROMProfile,
    fileCount: source.fileCount,
  };
}

// ---------------------------------------------------------------------------
// Sector device over picked Files

function boundedErrorName(error) {
  const name = typeof error?.name === "string" ? error.name : "";
  return /^[A-Za-z]{1,40}$/.test(name) ? name : "ReadError";
}

export function defaultReadSync(file, start, end) {
  if (typeof FileReaderSync !== "function") {
    fail("folder_read_unavailable", "FileReaderSync is unavailable in this Worker");
  }
  return new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(start, end)));
}

export async function defaultReadAsync(file, start, end) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

export class FolderSectorDevice {
  #image;
  #readSync;
  #readAsync;
  #active = true;
  #epoch = 1n;
  #prefetchEnabled = false;
  #prefetchTargetBytes = 2 * chunkBytes;
  #chunks = new Map();
  #generation = 0;
  #expectedChunk = -1;
  #deliveredBytes = 0;
  #lastReadFailure = null;
  #metrics = {
    readCommands: 0, readBytes: 0, readMilliseconds: 0, waitMilliseconds: 0,
    serviceMilliseconds: 0, maximumReadMilliseconds: 0,
    prefetchHits: 0, prefetchDiscards: 0,
  };

  constructor({ image, readSync = defaultReadSync, readAsync = defaultReadAsync } = {}) {
    if (!(image instanceof UDFImage)) throw new TypeError("FolderSectorDevice requires a UDFImage");
    if (typeof readSync !== "function" || typeof readAsync !== "function") {
      throw new TypeError("FolderSectorDevice read hooks must be functions");
    }
    this.#image = image;
    this.#readSync = readSync;
    this.#readAsync = readAsync;
  }

  get active() { return this.#active; }
  get lastReadFailure() { return this.#lastReadFailure; }
  capacity() { return Object.freeze({ lastLba: this.#image.lastLba, logicalBlockSize: blockSize }); }
  metrics() { return { ...this.#metrics }; }

  #assertActive() {
    if (!this.#active) fail("inactive", "folder device is inactive");
  }

  setReadPrefetch(enabled) {
    this.#assertActive();
    if (typeof enabled !== "boolean") throw new TypeError("prefetch flag must be boolean");
    this.#prefetchEnabled = enabled;
    if (!enabled) this.#clearChunks();
  }

  setPrefetchTargetBytes(bytes) {
    this.#assertActive();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maximumPrefetchBytes) {
      throw new RangeError("prefetch byte target exceeds the bounded reservoir");
    }
    this.#prefetchTargetBytes = Math.max(chunkBytes, bytes);
  }

  bufferStatus() {
    let bufferedBytes = 0;
    let pendingBytes = 0;
    for (const chunk of this.#chunks.values()) {
      if (chunk.bytes !== null) bufferedBytes += chunk.bytes.byteLength;
      else pendingBytes += chunkBytes;
    }
    return { bufferedBytes, pendingBytes, deliveredBytes: this.#deliveredBytes };
  }

  servicePrefetch() {
    if (!this.#active || !this.#prefetchEnabled || this.#expectedChunk < 0) return;
    this.#schedulePrefetch(this.#expectedChunk);
  }

  advanceReadEpoch(epoch) {
    this.#assertActive();
    if (typeof epoch !== "bigint" || epoch <= 0n) throw new TypeError("read epoch must be a positive bigint");
    if (epoch !== this.#epoch) this.#clearChunks();
    this.#epoch = epoch;
    return epoch;
  }

  #recordRead(bytes, elapsedMS, waited) {
    this.#metrics.readCommands += 1;
    this.#metrics.readBytes += bytes;
    this.#metrics.readMilliseconds += elapsedMS;
    this.#metrics.serviceMilliseconds += elapsedMS;
    if (waited) this.#metrics.waitMilliseconds += elapsedMS;
    this.#metrics.maximumReadMilliseconds = Math.max(this.#metrics.maximumReadMilliseconds, elapsedMS);
  }

  // Synchronous read of one picked file's byte range. A refused read (for
  // example NotReadableError for a scrambled sector) is recorded with the
  // file's relative path and rethrown; the WASM bridge turns it into -1.
  readFileRange(node, start, end) {
    this.#assertActive();
    const started = performance.now();
    let bytes;
    try {
      bytes = this.#readSync(node.file, start, end, node.path);
    } catch (error) {
      this.#lastReadFailure = Object.freeze({ name: boundedErrorName(error), path: node.path.slice(0, 160) });
      fail("folder_read_refused", `reading ${node.path} failed (${boundedErrorName(error)})`);
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== end - start) {
      if (bytes instanceof Uint8Array) bytes.fill(0);
      this.#lastReadFailure = Object.freeze({ name: "ShortRead", path: node.path.slice(0, 160) });
      fail("folder_read_refused", `reading ${node.path} returned a short result`);
    }
    this.#recordRead(bytes.byteLength, performance.now() - started, true);
    return bytes;
  }

  #fill(lba, count, destination, destinationOffset) {
    let done = 0;
    while (done < count) {
      const run = this.#image.locate(lba + done, count - done);
      const offset = destinationOffset + done * blockSize;
      if (run.kind === "metadata") {
        destination.set(run.bytes, offset);
      } else if (run.kind === "file") {
        const start = run.offset;
        const end = Math.min(run.node.size, start + run.blocks * blockSize);
        if (end > start) {
          const bytes = this.readFileRange(run.node, start, end);
          destination.set(bytes, offset);
          bytes.fill(0);
        }
      }
      done += run.blocks;
    }
  }

  async #fillAsync(lba, count, destination) {
    const reads = [];
    let done = 0;
    while (done < count) {
      const run = this.#image.locate(lba + done, count - done);
      const offset = done * blockSize;
      if (run.kind === "metadata") destination.set(run.bytes, offset);
      else if (run.kind === "file") {
        const start = run.offset;
        const end = Math.min(run.node.size, start + run.blocks * blockSize);
        if (end > start) {
          reads.push(Promise.resolve(this.#readAsync(run.node.file, start, end, run.node.path)).then(bytes => {
            if (!(bytes instanceof Uint8Array) || bytes.byteLength !== end - start) throw new Error("short read");
            destination.set(bytes, offset);
            bytes.fill(0);
          }));
        }
      }
      done += run.blocks;
    }
    await Promise.all(reads);
  }

  #chunkRange(index) {
    const lba = index * chunkBlocks;
    return { lba, count: Math.min(chunkBlocks, this.#image.blockCount - lba) };
  }

  #clearChunks() {
    this.#generation += 1;
    for (const chunk of this.#chunks.values()) {
      if (chunk.bytes !== null) {
        chunk.bytes.fill(0);
        this.#metrics.prefetchDiscards += 1;
      }
    }
    this.#chunks.clear();
  }

  #schedulePrefetch(fromIndex) {
    const lastIndex = Math.floor(this.#image.lastLba / chunkBlocks);
    let queued = 0;
    let pending = 0;
    for (const chunk of this.#chunks.values()) if (chunk.bytes === null) pending += 1;
    for (let index = fromIndex; index <= lastIndex; index += 1) {
      if (queued >= this.#prefetchTargetBytes || pending >= maximumPendingChunks) return;
      queued += chunkBytes;
      if (this.#chunks.has(index)) continue;
      const { lba, count } = this.#chunkRange(index);
      const entry = { bytes: null, generation: this.#generation };
      this.#chunks.set(index, entry);
      pending += 1;
      const destination = new Uint8Array(count * blockSize);
      const started = performance.now();
      this.#fillAsync(lba, count, destination).then(() => {
        if (!this.#active || entry.generation !== this.#generation || this.#chunks.get(index) !== entry) {
          destination.fill(0);
          return;
        }
        entry.bytes = destination;
        this.#recordRead(destination.byteLength, performance.now() - started, false);
        this.#schedulePrefetch(this.#expectedChunk >= 0 ? this.#expectedChunk : index + 1);
      }, () => {
        destination.fill(0);
        // A failed speculative read is dropped; the demand read repeats it
        // synchronously and reports the refusal with its path.
        if (this.#chunks.get(index) === entry) this.#chunks.delete(index);
      });
    }
  }

  readBlocks(lba, count, epoch = this.#epoch) {
    this.#assertActive();
    if (!Number.isInteger(lba) || lba < 0 || !Number.isInteger(count) || count < 1 ||
        count > maximumBlocksPerRead || lba + count - 1 > this.#image.lastLba) {
      fail("invalid_argument", "folder read is outside the synthetic volume");
    }
    if (typeof epoch !== "bigint" || epoch <= 0n) fail("invalid_argument", "read epoch must be a positive bigint");
    if (epoch !== this.#epoch) this.advanceReadEpoch(epoch);
    const result = new Uint8Array(count * blockSize);
    try {
      if (!this.#prefetchEnabled) {
        this.#fill(lba, count, result, 0);
      } else {
        const first = Math.floor(lba / chunkBlocks);
        const last = Math.floor((lba + count - 1) / chunkBlocks);
        if (this.#expectedChunk >= 0 && (first < this.#expectedChunk - 1 || first > this.#expectedChunk + 1) &&
            !this.#chunks.has(first)) {
          this.#clearChunks();
        }
        for (let index = first; index <= last; index += 1) {
          let entry = this.#chunks.get(index);
          if (entry !== undefined && entry.bytes !== null) {
            this.#metrics.prefetchHits += 1;
          } else {
            const { lba: chunkLBA, count: chunkCount } = this.#chunkRange(index);
            const bytes = new Uint8Array(chunkCount * blockSize);
            this.#fill(chunkLBA, chunkCount, bytes, 0);
            entry = { bytes, generation: this.#generation };
            this.#chunks.set(index, entry);
          }
          const chunkStart = index * chunkBlocks;
          const from = Math.max(lba, chunkStart);
          const to = Math.min(lba + count, chunkStart + entry.bytes.byteLength / blockSize);
          result.set(entry.bytes.subarray((from - chunkStart) * blockSize, (to - chunkStart) * blockSize),
            (from - lba) * blockSize);
        }
        for (const [index, entry] of this.#chunks) {
          if (index < first - 1) {
            entry.bytes?.fill(0);
            this.#chunks.delete(index);
          }
        }
        this.#expectedChunk = last;
        this.#schedulePrefetch(last + 1);
      }
    } catch (error) {
      result.fill(0);
      throw error;
    }
    this.#deliveredBytes += result.byteLength;
    return result;
  }

  readAt(byteOffset, byteLength, epoch = this.#epoch) {
    const first = Math.floor(byteOffset / blockSize);
    const count = Math.ceil((byteOffset % blockSize + byteLength) / blockSize);
    const span = this.readBlocks(first, count, epoch);
    const result = span.slice(byteOffset % blockSize, byteOffset % blockSize + byteLength);
    span.fill(0);
    return result;
  }

  abandon() {
    if (!this.#active) return false;
    this.#active = false;
    this.#clearChunks();
    return true;
  }

  cancel() { return this.abandon(); }
  invalidate() { return this.abandon(); }
}

// ---------------------------------------------------------------------------
// Folder-mode DVD protection gate

// True when a sector is an MPEG-2 pack whose first PES packet (video, MPEG
// audio, or private stream 1) has nonzero PES_scrambling_control. This reads
// a header flag only; it never touches or derives a key.
export function sectorScrambled(sector, offset = 0) {
  const s = sector;
  const o = offset;
  if (s[o] !== 0 || s[o + 1] !== 0 || s[o + 2] !== 1 || s[o + 3] !== 0xba) return false;
  if ((s[o + 4] & 0xc0) !== 0x40) return false;
  const pes = o + 14 + (s[o + 13] & 7);
  if (pes + 7 > o + blockSize) return false;
  if (s[pes] !== 0 || s[pes + 1] !== 0 || s[pes + 2] !== 1) return false;
  const stream = s[pes + 3];
  if (!(stream === 0xbd || (stream >= 0xc0 && stream <= 0xef))) return false;
  const flags = s[pes + 6];
  return (flags & 0xc0) === 0x80 && (flags & 0x30) !== 0;
}

function vobChains(image) {
  const chains = [];
  const directory = image.find("VIDEO_TS");
  if (directory === undefined || !directory.directory) return chains;
  const menu = directory.children.get("VIDEO_TS.VOB");
  if (menu !== undefined && !menu.directory && menu.size >= blockSize) chains.push({ menu: true, parts: [menu] });
  for (let set = 1; set <= 99; set += 1) {
    const prefix = `VTS_${String(set).padStart(2, "0")}_`;
    const menuVOB = directory.children.get(`${prefix}0.VOB`);
    if (menuVOB !== undefined && !menuVOB.directory && menuVOB.size >= blockSize) {
      chains.push({ menu: true, parts: [menuVOB] });
    }
    const parts = [];
    for (let part = 1; part <= 9; part += 1) {
      const node = directory.children.get(`${prefix}${part}.VOB`);
      if (node === undefined || node.directory) break;
      parts.push(node);
    }
    if (parts.length > 0) chains.push({ menu: false, parts });
  }
  return chains;
}

// Without a drive to ask for the copyright status, folder mode samples title
// VOB sectors. A refused read or any scrambled pack keeps the default gate
// closed: {status: "protected" | "unreadable" | "unknown" | "clear"}.
export function probeFolderDVDProtection(image, device, { windowBlocks = 32, maximumWindows = 48 } = {}) {
  const chains = vobChains(image);
  if (!chains.some(chain => !chain.menu)) return Object.freeze({ status: "unknown", reason: "no title VOBs" });
  const windows = [];
  for (const chain of chains) {
    const total = chain.parts.reduce((sum, node) => sum + Math.floor(node.size / blockSize), 0);
    if (total === 0) continue;
    windows.push({ chain, blockOffset: 0 });
    if (!chain.menu && total > 4 * windowBlocks) windows.push({ chain, blockOffset: Math.floor(total / 2) });
  }
  let sampled = 0;
  let scrambled = 0;
  for (const { chain, blockOffset } of windows.slice(0, maximumWindows)) {
    let skip = blockOffset;
    let node = chain.parts[0];
    for (const part of chain.parts) {
      const blocks = Math.floor(part.size / blockSize);
      if (skip < blocks) { node = part; break; }
      skip -= blocks;
    }
    const start = skip * blockSize;
    const end = Math.min(Math.floor(node.size / blockSize) * blockSize, start + windowBlocks * blockSize);
    if (end <= start) continue;
    let bytes;
    try {
      bytes = device.readFileRange(node, start, end);
    } catch (error) {
      const failure = device.lastReadFailure;
      return Object.freeze({
        status: "unreadable",
        errorName: failure?.name ?? boundedErrorName(error),
        path: failure?.path ?? node.path,
      });
    }
    try {
      for (let offset = 0; offset + blockSize <= bytes.byteLength; offset += blockSize) {
        sampled += 1;
        if (sectorScrambled(bytes, offset)) scrambled += 1;
      }
    } finally {
      bytes.fill(0);
    }
  }
  if (scrambled > 0) return Object.freeze({ status: "protected", scrambledSectors: scrambled, sampledSectors: sampled });
  if (sampled === 0) return Object.freeze({ status: "unknown", reason: "no readable title sectors" });
  return Object.freeze({ status: "clear", sampledSectors: sampled });
}
