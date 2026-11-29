import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  FolderSectorDevice,
  openFolderSource,
  probeFolderDVDProtection,
  sectorScrambled,
} from "../web/folder-source.js";
import { createDVDPlayer } from "../web/dvd-player.js";
import createDVDModule from "../web/dvd-player.mjs";
import { createBlurayPlayer } from "../web/bluray-player.js";
import createBlurayModule from "../web/bluray-player.mjs";
import { probeBluray } from "../web/bluray-probe.js";
import createBlurayProbeModule from "../web/bluray-smoke.mjs";

const blockSize = 2048;

// Minimal independent UDF 1.02 lister for the mkisofs-built fixtures. It turns
// a clear fixture image into the {path, file} entries a directory picker
// produces, so the folder source can be tested without a mounted disc.
function listUDF(image) {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  const anchor = 256 * blockSize;
  assert.equal(u16(anchor), 2);
  const mvds = u32(anchor + 20);
  let partition = -1;
  let fsd = -1;
  for (let lba = mvds; lba < mvds + 16; lba += 1) {
    const base = lba * blockSize;
    if (u16(base) === 5) partition = u32(base + 188);
    if (u16(base) === 6) fsd = u32(base + 252);
    if (u16(base) === 8) break;
  }
  assert(partition > 0 && fsd >= 0);
  const fsdBase = (partition + fsd) * blockSize;
  assert.equal(u16(fsdBase), 256);
  const entries = [];
  const readEntry = lbn => {
    const base = (partition + lbn) * blockSize;
    assert.equal(u16(base), 261);
    const type = image[base + 27];
    const size = Number(view.getBigUint64(base + 56, true));
    const lEA = u32(base + 168);
    const lAD = u32(base + 172);
    const extents = [];
    for (let offset = 0; offset < lAD; offset += 8) {
      const ad = base + 176 + lEA + offset;
      extents.push({ length: u32(ad) & 0x3fffffff, lbn: u32(ad + 4) });
    }
    return { type, size, extents };
  };
  const walk = (lbn, prefix) => {
    const directory = readEntry(lbn);
    assert.equal(directory.type, 4);
    const start = (partition + directory.extents[0].lbn) * blockSize;
    let offset = 0;
    while (offset < directory.size) {
      const fid = start + offset;
      assert.equal(u16(fid), 257);
      const characteristics = image[fid + 18];
      const nameLength = image[fid + 19];
      const child = u32(fid + 24);
      const implementationUse = u16(fid + 36);
      const name = String.fromCharCode(...image.subarray(fid + 39 + implementationUse,
        fid + 38 + implementationUse + nameLength));
      offset += 4 * Math.ceil((38 + implementationUse + nameLength) / 4);
      if (characteristics & 0x08) continue;
      const path = prefix === "" ? name : `${prefix}/${name}`;
      if (characteristics & 0x02) {
        entries.push({ path, directory: true });
        walk(child, path);
      } else {
        const file = readEntry(child);
        const parts = file.extents.map(extent => image.subarray(
          (partition + extent.lbn) * blockSize, (partition + extent.lbn) * blockSize + extent.length));
        const bytes = new Uint8Array(file.size);
        let at = 0;
        for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
        entries.push({ path, file: new Blob([bytes]), bytes });
      }
    }
  };
  walk(u32(fsdBase + 404), "");
  return entries;
}

// The Blu-ray fixtures are UDF 2.50 with a metadata partition; extract them
// with 7-Zip into a private temporary directory instead of re-implementing it.
let sevenZip = null;
for (const candidate of ["7z", "7za"]) {
  try { execFileSync(candidate, ["i"], { stdio: "ignore" }); sevenZip = candidate; break; } catch (_) {}
}

function listExtracted(name) {
  const directory = mkdtempSync(join(tmpdir(), "laserweb-folder-"));
  try {
    execFileSync(sevenZip, ["x", "-y", `-o${directory}`,
      new URL(`../../../build/wasm/fixtures/${name}`, import.meta.url).pathname], { stdio: "ignore" });
    const entries = [];
    const walk = prefix => {
      for (const name of readdirSync(join(directory, prefix)).sort()) {
        const path = prefix === "" ? name : `${prefix}/${name}`;
        if (statSync(join(directory, path)).isDirectory()) {
          entries.push({ path, directory: true });
          walk(path);
        } else {
          const bytes = new Uint8Array(readFileSync(join(directory, path)));
          entries.push({ path, file: new Blob([bytes]), bytes });
        }
      }
    };
    walk("");
    return entries;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function entriesFor(list) {
  return list.map(({ path, directory, file }) => directory ? { path, directory: true } : { path, file });
}

// Node has no FileReaderSync; serve the same bytes through the test hooks.
function fixtureDevice(source, list, { failPath = null } = {}) {
  const byFile = new Map(list.filter(entry => !entry.directory).map(entry => [entry.file, entry]));
  const readSync = (file, start, end, path) => {
    if (failPath !== null && path === failPath) {
      const error = new Error("The requested file could not be read");
      error.name = "NotReadableError";
      throw error;
    }
    return Uint8Array.from(byFile.get(file).bytes.subarray(start, end));
  };
  return new FolderSectorDevice({
    image: source.image,
    readSync,
    readAsync: async (...args) => readSync(...args),
  });
}

async function fixture(name) {
  return new Uint8Array(await readFile(new URL(`../../../build/wasm/fixtures/${name}`, import.meta.url)));
}

test("a clear DVD-Video folder opens and decodes through the shipped DVD module", async () => {
  const list = listUDF(await fixture("dvd-video-minimal.iso"));
  const source = openFolderSource(entriesFor(list), { label: "LASERWEB_DVD_TEST" });
  assert.equal(source.kind, "dvd");
  assert.equal(source.currentProfile, 0x10);
  const device = fixtureDevice(source, list);
  assert.equal(probeFolderDVDProtection(source.image, device).status, "clear");

  const player = await createDVDPlayer({ moduleFactory: createDVDModule, device, readEpoch: 1n });
  try {
    const opened = player.open(1);
    assert.equal(opened.titleCount, 1);
    device.setReadPrefetch(true);
    const counts = { video: 0, audio: 0 };
    let eof = false;
    for (let iteration = 0; iteration < 10000 && !eof; iteration += 1) {
      const output = player.pump(8);
      if (output.kind === "eof") eof = true;
      else if (output.kind === "video" || output.kind === "audio") counts[output.kind] += 1;
    }
    assert.equal(eof, true);
    assert.deepEqual(counts, { video: 36, audio: 37 });
  } finally {
    player.close();
    device.abandon();
  }
});

test("a lowercase VIDEO_TS pick is canonicalized and the folder parent is implied", async () => {
  const list = listUDF(await fixture("dvd-video-minimal.iso"))
    .filter(entry => entry.path.startsWith("VIDEO_TS/"))
    .map(entry => ({ ...entry, path: entry.path.slice("VIDEO_TS/".length).toLowerCase() }));
  const source = openFolderSource(entriesFor(list));
  assert.equal(source.kind, "dvd");
  assert(source.image.find("VIDEO_TS/VTS_01_1.VOB") !== undefined);
});

test("a scrambled or unreadable DVD keeps the folder-mode gate closed", async () => {
  const list = listUDF(await fixture("dvd-video-minimal.iso"));
  const vob = list.find(entry => entry.path === "VIDEO_TS/VTS_01_1.VOB");
  let marked = 0;
  for (let offset = 0; offset + blockSize <= vob.bytes.byteLength; offset += blockSize) {
    const sector = vob.bytes.subarray(offset, offset + blockSize);
    const pes = 14 + (sector[13] & 7);
    if (sector[3] === 0xba && (sector[pes + 3] & 0xf0) === 0xe0 && (sector[pes + 6] & 0xc0) === 0x80) {
      sector[pes + 6] |= 0x10;
      assert.equal(sectorScrambled(sector), true);
      marked += 1;
    }
  }
  assert(marked > 0);
  const source = openFolderSource(entriesFor(list));
  const result = probeFolderDVDProtection(source.image, fixtureDevice(source, list));
  assert.equal(result.status, "protected");

  const clearList = listUDF(await fixture("dvd-video-minimal.iso"));
  const clearSource = openFolderSource(entriesFor(clearList));
  const refused = fixtureDevice(clearSource, clearList, { failPath: "VIDEO_TS/VTS_01_1.VOB" });
  const unreadable = probeFolderDVDProtection(clearSource.image, refused);
  assert.equal(unreadable.status, "unreadable");
  assert.equal(unreadable.errorName, "NotReadableError");
  assert.equal(unreadable.path, "VIDEO_TS/VTS_01_1.VOB");

  // A refused content read during playback fails the player instead of hanging.
  const player = await createDVDPlayer({ moduleFactory: createDVDModule, device: refused, readEpoch: 1n });
  try {
    assert.throws(() => {
      player.open(1);
      for (let iteration = 0; iteration < 10000; iteration += 1) {
        if (player.pump(8).kind === "eof") break;
      }
    });
    assert.deepEqual(refused.lastReadFailure, { name: "NotReadableError", path: "VIDEO_TS/VTS_01_1.VOB" });
  } finally {
    player.close();
  }
});

test("a clear Blu-ray folder classifies, opens title 1, and reaches EOF", { skip: sevenZip === null && "7z is unavailable" }, async () => {
  const list = listExtracted("bluray-player-minimal.iso");
  const source = openFolderSource(entriesFor(list), { label: "LASERWEB" });
  assert.equal(source.kind, "bluray");
  assert.equal(source.currentProfile, 0x40);
  const device = fixtureDevice(source, list);
  const classification = await probeBluray({ moduleFactory: createBlurayProbeModule, device, readEpoch: 1n });
  assert.equal(classification.clear, true);
  assert.equal(classification.cataloged, true);
  assert.equal(classification.titleCount, 1);

  const player = await createBlurayPlayer({ moduleFactory: createBlurayModule, device, readEpoch: 1n });
  try {
    const opened = player.open(1);
    assert.equal(opened.videoDecoderConfig.codec, "avc1.640029");
    device.setReadPrefetch(true);
    let videos = 0;
    let audios = 0;
    let eof = false;
    for (let iteration = 0; iteration < 4096 && !eof; iteration += 1) {
      const output = player.pump(8);
      if (output.kind === "video-chunk") { videos += 1; output.data.fill(0); }
      else if (output.kind === "audio") { audios += 1; for (const plane of output.planes) plane.fill(0); }
      else if (output.kind === "eof") eof = true;
    }
    assert.equal(eof, true);
    assert.equal(videos, 24);
    assert.equal(audios, 32);
  } finally {
    player.close();
    device.abandon();
  }
});

test("an AACS marker in the picked Blu-ray folder is classified as protected", { skip: sevenZip === null && "7z is unavailable" }, async () => {
  const list = listExtracted("bluray-player-minimal.iso");
  const marker = new Uint8Array(16);
  list.push({ path: "AACS", directory: true });
  list.push({ path: "AACS/Unit_Key_RO.inf", file: new Blob([marker]), bytes: marker });
  const source = openFolderSource(entriesFor(list));
  const classification = await probeBluray({
    moduleFactory: createBlurayProbeModule, device: fixtureDevice(source, list), readEpoch: 1n,
  });
  assert.equal(classification.clear, false);
  assert.equal(classification.protectedOrUnsupported, true);
});

test("picking BDMV itself is refused so the AACS marker cannot be hidden", { skip: sevenZip === null && "7z is unavailable" }, async () => {
  const list = listExtracted("bluray-player-minimal.iso")
    .filter(entry => entry.path.startsWith("BDMV/"))
    .map(entry => ({ ...entry, path: entry.path.slice(5) }));
  assert.throws(() => openFolderSource(entriesFor(list)), { code: "folder_pick_bdmv_parent" });
  assert.throws(() => openFolderSource([{ path: "README.TXT", file: new Blob(["x"]) }]),
    { code: "folder_not_disc" });
});
