import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel, Worker } from "node:worker_threads";

import { V1 } from "../../internal/server/web/scsi-protocol.js";
import {
  MailboxLayout,
  MailboxState,
  attachMailbox,
  createMailbox,
} from "../../internal/server/web/scsi-mailbox.js";

const [modulePath, wasmPath, fixturePath] = process.argv.slice(2);
if (!modulePath || !wasmPath || !fixturePath) {
  throw new Error(
    "usage: node dvd_player_sector_device_test.mjs MODULE.mjs MODULE.wasm FIXTURE.iso",
  );
}
await Promise.all([access(modulePath), access(wasmPath), access(fixturePath)]);
if (!modulePath.endsWith(".mjs") ||
    resolve(modulePath.slice(0, -4) + ".wasm") !== resolve(wasmPath)) {
  throw new Error("generated DVD player .mjs and .wasm must be adjacent");
}

const blockSize = 2048;
const fixture = await readFile(fixturePath);
if (fixture.byteLength !== 498 * blockSize) {
  throw new Error("DVD player test requires the locked 498-sector fixture");
}
// Exercise libdvdread's content-dependent CHECK_VALUE warning with no logger
// context. Upstream opens /dev/tty before handling that warning; the
// clear-only patch must make it a no-op. This is an in-memory change to a
// reserved DSI byte and does not alter the locked fixture on disk.
const dsiZero1Offset = 316 * blockSize + 1031 + 26;
assert.equal(fixture[dsiZero1Offset], 0);
fixture[dsiZero1Offset] = 1;
const fixtureBlocks = fixture.byteLength / blockSize;
const binding = Object.freeze({
  transportIncarnation: 0x44564450,
  sessionEpoch: 17n,
  mediaGeneration: Uint8Array.from({ length: 16 }, (_, index) => 0x81 + index),
});
const created = createMailbox(binding);
const transport = attachMailbox(created.buffer, binding);
const channel = new MessageChannel();
const worker = new Worker(
  new URL("./dvd_player_sector_device_worker.mjs", import.meta.url),
  {
    workerData: {
      moduleURL: pathToFileURL(modulePath).href,
      buffer: created.buffer,
      port: channel.port1,
      binding,
      capacity: { lastLba: fixtureBlocks - 1, logicalBlockSize: blockSize },
      limits: { maxTransferBytes: 128 * 1024, maxTimeoutMS: V1.maxReadTimeoutMS },
      readTimeoutMS: V1.minTimeoutMS,
    },
    transferList: [channel.port1],
  },
);

const commands = [];
let totalBlocks = 0;
let portFailure = null;
channel.port2.on("message", message => {
  try {
    assert.equal(message.type, "mailbox-kick");
    const claim = transport.claimRequest(message.publication);
    assert(claim);
    commands.push(Uint8Array.from(claim.command.cdb));
    assert(commands.length <= 2048, "DVD player exceeded the command budget");
    assert.equal(claim.command.cdb.length, 10);
    assert.equal(claim.command.cdb[0], 0x28);
    assert.equal(claim.command.cdb[1], 0);
    assert.equal(claim.command.cdb[6], 0);
    assert.equal(claim.command.cdb[9], 0);
    const view = new DataView(
      claim.command.cdb.buffer,
      claim.command.cdb.byteOffset,
      claim.command.cdb.byteLength,
    );
    const lba = view.getUint32(2);
    const blockCount = view.getUint16(7);
    assert(blockCount > 0 && blockCount <= 64);
    assert(lba < fixtureBlocks && blockCount <= fixtureBlocks - lba);
    totalBlocks += blockCount;
    assert(totalBlocks <= 16384, "DVD player exceeded the sector budget");
    assert.equal(claim.command.transferLength, blockCount * blockSize);
    const bound = transport.bindRequest(claim, {
      requestID: BigInt(commands.length),
      sessionEpoch: binding.sessionEpoch,
      mediaGeneration: binding.mediaGeneration,
    });
    const start = lba * blockSize;
    const data = Uint8Array.from(
      fixture.subarray(start, start + blockCount * blockSize),
    );
    assert(transport.publishResult(bound, {
      outcome: V1.outcomeIOCTLCompleted,
      policyCode: 0,
      transportCode: 0,
      scsiStatus: 0,
      maskedStatus: 0,
      messageStatus: 0,
      hostStatus: 0,
      driverStatus: 0,
      residual: 0,
      durationMS: 1,
      sgInfo: 0,
      requestedTransferLength: claim.command.transferLength,
      clientReadEpoch: claim.command.clientReadEpoch,
      osErrno: 0,
      sgTimeoutMS: claim.command.timeoutMS,
      sense: new Uint8Array(0),
      data,
    }));
    data.fill(0);
  } catch (error) {
    portFailure = error;
    transport.abandon();
  }
});

let timer;
try {
  const result = await new Promise((resolveResult, reject) => {
    timer = setTimeout(
      () => reject(new Error("DVD player SectorDevice integration timed out")),
      20_000,
    );
    worker.once("error", reject);
    worker.on("message", message => {
      if (message.type === "result" || message.type === "error") {
        resolveResult(message);
      }
    });
  });
  if (portFailure) throw portFailure;
  if (result.type === "error") {
    const reads = commands.map(cdb => {
      const view = new DataView(cdb.buffer, cdb.byteOffset, cdb.byteLength);
      return `${view.getUint32(2)}+${view.getUint16(7)}`;
    });
    throw new Error(`${result.message}\nREAD(10): ${reads.join(", ")}`);
  }
  assert.equal(result.type, "result");
  assert.equal(result.videoFrames, 36);
  assert.equal(result.audioFrames, 37);
  assert.equal(result.copiedVideoBytes, 720 * 480 * 3 / 2);
  assert.equal(result.copiedAudioSamples, 1536);
  assert.equal(result.titleCount, 1);
  assert(result.durationMilliseconds > 0);
  assert(result.seekPositionMilliseconds > 0);
  assert(result.seekPositionMilliseconds < result.durationMilliseconds);
  assert.equal(result.selectedTitle, 1);
  assert.equal(result.lastError, null);
  assert(commands.length > 0);
  assert.equal(transport.state, MailboxState.free);
  const bytes = new Uint8Array(created.buffer);
  assert(bytes.subarray(
    MailboxLayout.bytes.cdb,
    MailboxLayout.bytes.cdb + MailboxLayout.lengths.cdb,
  ).every(byte => byte === 0));
  assert(bytes.subarray(
    MailboxLayout.bytes.data,
    MailboxLayout.bytes.data + MailboxLayout.lengths.data,
  ).every(byte => byte === 0));
  console.log(
    `DVD fixture + null-logger DSI regression -> production adapter -> ` +
    `dvdnav -> FFmpeg passed: ` +
    `${result.videoFrames} video/${result.audioFrames} audio, ` +
    `${commands.length} READ(10)/${totalBlocks} sectors`,
  );
} finally {
  clearTimeout(timer);
  channel.port2.close();
  if (worker.threadId !== -1) await worker.terminate();
}
