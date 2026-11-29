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
    "usage: node bluray_sector_device_test.mjs MODULE.mjs MODULE.wasm FIXTURE.iso",
  );
}
await Promise.all([access(modulePath), access(wasmPath), access(fixturePath)]);
if (!modulePath.endsWith(".mjs") ||
    resolve(modulePath.slice(0, -4) + ".wasm") !== resolve(wasmPath)) {
  throw new Error("generated Blu-ray .mjs and .wasm must be the adjacent artifact pair");
}
const blockSize = 2048;
const fixture = await readFile(fixturePath);
if (fixture.byteLength === 0 || fixture.byteLength % blockSize !== 0) {
  throw new Error("Blu-ray fixture must contain complete 2,048-byte sectors");
}
const fixtureBlocks = fixture.byteLength / blockSize;

const binding = Object.freeze({
  transportIncarnation: 0x42524447,
  sessionEpoch: 11n,
  mediaGeneration: Uint8Array.from({ length: 16 }, (_, index) => index + 1),
});
const created = createMailbox(binding);
const transport = attachMailbox(created.buffer, binding);
const channel = new MessageChannel();
const worker = new Worker(new URL("./bluray_sector_device_worker.mjs", import.meta.url), {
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
});

const commands = [];
let totalBlocks = 0;
let portFailure = null;
channel.port2.on("message", message => {
  try {
    assert.equal(message.type, "mailbox-kick");
    const claim = transport.claimRequest(message.publication);
    assert(claim);
    commands.push(Uint8Array.from(claim.command.cdb));
    assert(commands.length <= 128, "libbluray exceeded the callback command budget");
    assert.equal(claim.command.cdb.length, 10);
    assert.equal(claim.command.cdb[0], 0x28);
    assert.equal(claim.command.cdb[1], 0);
    assert.equal(claim.command.cdb[6], 0);
    assert.equal(claim.command.cdb[9], 0);
    const lba = new DataView(
      claim.command.cdb.buffer,
      claim.command.cdb.byteOffset,
      claim.command.cdb.byteLength,
    ).getUint32(2);
    const blockCount = (claim.command.cdb[7] << 8) | claim.command.cdb[8];
    assert(blockCount > 0 && blockCount <= 64);
    assert(lba < fixtureBlocks && blockCount <= fixtureBlocks - lba);
    totalBlocks += blockCount;
    assert(totalBlocks <= 2048, "libbluray exceeded the callback block budget");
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
  const result = await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Blu-ray SectorDevice integration timed out")), 10_000);
    worker.once("error", reject);
    worker.on("message", message => {
      if (message.type === "result" || message.type === "error") resolve(message);
    });
  });
  if (portFailure) throw portFailure;
  assert.deepEqual(result, {
    type: "result",
    flags: 127,
    bridgeErrors: [],
    lastError: null,
  });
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
    `libbluray bd_open_stream -> SectorDevice -> SAB passed: ${commands.length} reads/${totalBlocks} blocks`,
  );
} finally {
  clearTimeout(timer);
  channel.port2.close();
  if (worker.threadId !== -1) await worker.terminate();
}
