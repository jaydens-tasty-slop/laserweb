#!/usr/bin/env node

// Dump the exact encoded packets emitted by LASERWEB's shipped parser-only
// Blu-ray module. This is diagnostic tooling; it does not decode the video.

import assert from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createBlurayPlayer } from "../../../internal/server/web/bluray-player.js";
import createGeneratedModule from "../../../internal/server/web/bluray-player.mjs";
import { describeAccessUnit, splitAnnexBAccessUnits } from "./annexb.mjs";

const [fixtureArgument, outputArgument] = process.argv.slice(2);
if (!fixtureArgument || !outputArgument) {
  throw new Error("usage: extract_laserweb_fixture.mjs FIXTURE.iso OUTPUT.hevc");
}

const fixturePath = resolve(fixtureArgument);
const outputPath = resolve(outputArgument);
const fixture = await readFile(fixturePath);
const blockSize = 2048;
assert.equal(fixture.byteLength % blockSize, 0);
const blockCount = fixture.byteLength / blockSize;
const device = {
  active: true,
  readBlocks(lba, count, epoch) {
    assert.equal(epoch, 1n);
    assert(Number.isInteger(lba) && lba >= 0 && lba < blockCount);
    assert(Number.isInteger(count) && count >= 1 && count <= blockCount - lba);
    return Uint8Array.from(fixture.subarray(lba * blockSize, (lba + count) * blockSize));
  },
};

const player = await createBlurayPlayer({
  moduleFactory: createGeneratedModule,
  device,
  readEpoch: 1n,
});

const packets = [];
let opened;
try {
  opened = player.open(1);
  for (let calls = 0; calls < 4096; calls += 1) {
    const event = player.pump(8);
    if (event.kind === "yield" || event.kind === "audio") continue;
    if (event.kind === "eof") break;
    assert.equal(event.kind, "video-chunk");
    packets.push(event);
  }
} finally {
  player.close();
}
assert.equal(packets.length, 24);

const totalBytes = packets.reduce((sum, packet) => sum + packet.data.byteLength, 0);
const stream = new Uint8Array(totalBytes);
let offset = 0;
const accessUnits = packets.map((packet, index) => {
  stream.set(packet.data, offset);
  const units = splitAnnexBAccessUnits(packet.data);
  assert.equal(units.length, 1, `packet ${index} was not one complete access unit`);
  const record = {
    index,
    offset,
    size: packet.data.byteLength,
    sha256: null,
    keyFrame: packet.keyFrame,
    randomAccessKind: packet.randomAccessKind,
    pts: packet.pts.toString(),
    dts: packet.dts.toString(),
    duration: packet.duration.toString(),
    timeBaseNumerator: packet.timeBase.numerator,
    timeBaseDenominator: packet.timeBase.denominator,
    ...describeAccessUnit(units[0]),
  };
  offset += packet.data.byteLength;
  return record;
});

for (const record of accessUnits) {
  const data = stream.subarray(record.offset, record.offset + record.size);
  const digest = await crypto.subtle.digest("SHA-256", data);
  record.sha256 = Buffer.from(digest).toString("hex");
}
const streamDigest = Buffer.from(await crypto.subtle.digest("SHA-256", stream)).toString("hex");
const manifest = {
  sourceFixture: fixtureArgument,
  streamBytes: stream.byteLength,
  streamSHA256: streamDigest,
  decoderConfig: opened.videoDecoderConfig,
  videoStreamMetadata: opened.videoStreamMetadata,
  accessUnits,
};
await writeFile(outputPath, stream);
await writeFile(`${outputPath}.json`, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(manifest)}\n`);
