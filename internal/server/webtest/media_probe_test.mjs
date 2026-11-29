import assert from "node:assert/strict";
import test from "node:test";

import {
  MediaProbeError,
  MediaProbeErrorCode,
  probeMedia,
  requireClearDVD,
} from "../web/media-probe.js";
import { V1 } from "../web/scsi-protocol.js";

function inquiryData() {
  const data = new Uint8Array(36);
  data[0] = 0x05;
  data[4] = 31;
  return data;
}

function configurationData(total = 8, profile = 0x10) {
  const data = new Uint8Array(total);
  const view = new DataView(data.buffer);
  view.setUint32(0, total - 4);
  view.setUint16(6, profile);
  return data;
}

function configurationHeader(total, profile = 0x10) {
  const data = configurationData(8, profile);
  new DataView(data.buffer).setUint32(0, total - 4);
  return data;
}

function capacityData(lastLba = 255, blockSize = 2048) {
  const data = new Uint8Array(8);
  const view = new DataView(data.buffer);
  view.setUint32(0, lastLba);
  view.setUint32(4, blockSize);
  return data;
}

function dvdCopyrightData(cpst = 0) {
  return Uint8Array.of(0, 6, 0, 0, cpst, 0, 0, 0);
}

function cleanResult(command, data) {
  return {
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
    requestedTransferLength: command.transferLength,
    clientReadEpoch: 1n,
    osErrno: 0,
    sgTimeoutMS: command.timeoutMS,
    sense: new Uint8Array(0),
    data,
  };
}

function scriptedExecutor(responses) {
  const calls = [];
  const returned = [];
  return {
    calls,
    returned,
    execute(command) {
      calls.push({
        cdb: Uint8Array.from(command.cdb),
        direction: command.direction,
        transferLength: command.transferLength,
        timeoutMS: command.timeoutMS,
      });
      const response = responses[calls.length - 1];
      if (response instanceof Error) throw response;
      const data = typeof response === "function" ? response(command) : response;
      const result = cleanResult(command, data);
      returned.push(result);
      return result;
    },
  };
}

function expectProbeError(operation, code, stage) {
  assert.throws(operation, error =>
    error instanceof MediaProbeError && error.code === code && error.stage === stage);
}

test("probeMedia authors the deterministic browser probe and wipes every response", () => {
  const executor = scriptedExecutor([
    inquiryData(),
    new Uint8Array(0),
    configurationData(),
    capacityData(),
  ]);
  const stages = [];
  const result = probeMedia(executor, { onStage: stage => stages.push(stage) });

  assert.deepEqual(stages, ["inquiry", "test-unit-ready", "get-configuration", "read-capacity"]);
  assert.deepEqual(result, {
    capacity: { lastLba: 255, logicalBlockSize: 2048 },
    currentProfile: 0x10,
  });
  assert.deepEqual(executor.calls.map(call => call.cdb[0]), [0x12, 0x00, 0x46, 0x25]);
  assert.deepEqual(executor.calls.map(call => call.transferLength), [36, 0, 8, 8]);
  assert(executor.returned.every(resultValue =>
    resultValue.data.every(byte => byte === 0) && resultValue.sense.every(byte => byte === 0)));
});

test("requireClearDVD authors only copyright-information format and accepts exact CPST zero", () => {
  const executor = scriptedExecutor([dvdCopyrightData()]);
  const stages = [];
  assert.deepEqual(requireClearDVD(executor, { onStage: stage => stages.push(stage) }), {
    status: "clear",
  });
  assert.deepEqual(stages, ["check-protection"]);
  assert.deepEqual(Array.from(executor.calls[0].cdb), [
    0xad, 0, 0, 0, 0, 0, 0, 0x01, 0, 8, 0, 0,
  ]);
  assert.equal(executor.calls[0].direction, V1.directionFromDevice);
  assert.equal(executor.calls[0].transferLength, 8);
  assert(executor.returned[0].data.every(byte => byte === 0));
});

test("requireClearDVD fails closed on protected or malformed status and wipes it", () => {
  const responses = [
    dvdCopyrightData(1),
    dvdCopyrightData(255),
    Uint8Array.of(0, 5, 0, 0, 0, 0, 0, 0),
    Uint8Array.of(0, 6, 1, 0, 0, 0, 0, 0),
    Uint8Array.of(0, 6, 0, 0, 0, 0, 0, 1),
  ];
  for (const response of responses) {
    const executor = scriptedExecutor([response]);
    expectProbeError(
      () => requireClearDVD(executor),
      MediaProbeErrorCode.protectedOrUnknown,
      "check-protection",
    );
    assert(executor.returned[0].data.every(byte => byte === 0));
  }
});

test("requireClearDVD validates its boundary and wipes the CDB after executor failure", () => {
  assert.throws(() => requireClearDVD(null), /ScsiDevice-like/);
  assert.throws(() => requireClearDVD({ execute() {} }, { onStage: 1 }), /onStage/);
  let capturedCDB;
  const failure = new Error("injected copyright-query failure");
  assert.throws(() => requireClearDVD({
    execute(command) {
      capturedCDB = command.cdb;
      throw failure;
    },
  }), error => error === failure);
  assert(capturedCDB.every(byte => byte === 0));
});

test("GET CONFIGURATION performs one bounded follow-up and rejects a changing header", () => {
  const executor = scriptedExecutor([
    inquiryData(),
    new Uint8Array(0),
    configurationHeader(16),
    configurationData(16, 0x43),
    capacityData(1024),
  ]);
  const result = probeMedia(executor);
  assert.equal(result.currentProfile, 0x43);
  assert.deepEqual(executor.calls.map(call => call.transferLength), [36, 0, 8, 16, 8]);

  const changing = scriptedExecutor([
    inquiryData(),
    new Uint8Array(0),
    configurationHeader(16),
    (() => {
      const value = configurationData(16);
      new DataView(value.buffer).setUint32(0, 12 - 4);
      return value;
    })(),
  ]);
  expectProbeError(
    () => probeMedia(changing),
    MediaProbeErrorCode.malformedConfiguration,
    "get-configuration",
  );
  assert(changing.returned.every(value => value.data.every(byte => byte === 0)));
});

test("GET CONFIGURATION caps its feature request at 8192 bytes", () => {
  const largeHeader = configurationHeader(9000);
  const largeResponse = new Uint8Array(8192);
  new DataView(largeResponse.buffer).setUint32(0, 9000 - 4);
  new DataView(largeResponse.buffer).setUint16(6, 0x41);
  const executor = scriptedExecutor([
    inquiryData(), new Uint8Array(0), largeHeader, largeResponse, capacityData(),
  ]);
  assert.equal(probeMedia(executor).currentProfile, 0x41);
  assert.equal(executor.calls[3].transferLength, 8192);
});

test("probeMedia rejects malformed identity and unsupported capacities", () => {
  const shortInquiry = inquiryData();
  shortInquiry[4] = 30;
  expectProbeError(
    () => probeMedia(scriptedExecutor([shortInquiry])),
    MediaProbeErrorCode.malformedInquiry,
    "inquiry",
  );

  const disk = inquiryData();
  disk[0] = 0;
  expectProbeError(
    () => probeMedia(scriptedExecutor([disk])),
    MediaProbeErrorCode.notOptical,
    "inquiry",
  );

  const invalidConfiguration = configurationData();
  new DataView(invalidConfiguration.buffer).setUint32(0, 3);
  expectProbeError(
    () => probeMedia(scriptedExecutor([
      inquiryData(), new Uint8Array(0), invalidConfiguration,
    ])),
    MediaProbeErrorCode.malformedConfiguration,
    "get-configuration",
  );

  for (const data of [capacityData(0xffffffff), capacityData(255, 512)]) {
    expectProbeError(
      () => probeMedia(scriptedExecutor([
        inquiryData(), new Uint8Array(0), configurationData(), data,
      ])),
      MediaProbeErrorCode.unsupportedCapacity,
      "read-capacity",
    );
  }
});

test("every abnormal completion fails at its stage and still wipes its buffers", () => {
  const mutations = [
    result => { result.outcome = V1.outcomePolicyRejected; result.policyCode = 12; },
    result => { result.scsiStatus = 2; result.maskedStatus = 1; },
    result => { result.residual = 1; result.data = new Uint8Array(0); },
    result => { result.sense = Uint8Array.of(0x70); },
    result => { result.sgTimeoutMS += 1; },
    result => { result.requestedTransferLength += 1; },
  ];
  for (const mutate of mutations) {
    let captured;
    const executor = {
      execute(command) {
        captured = cleanResult(command, inquiryData());
        mutate(captured);
        return captured;
      },
    };
    expectProbeError(
      () => probeMedia(executor),
      MediaProbeErrorCode.completion,
      "INQUIRY",
    );
    assert(captured.data.every(byte => byte === 0));
    assert(captured.sense.every(byte => byte === 0));
  }
});

test("fixed and descriptor sense report an empty drive without retaining sense bytes", () => {
  const senses = [
    Uint8Array.of(0x70, 0, 0x02, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x3a, 0),
    Uint8Array.of(0x72, 0x02, 0x3a, 0),
  ];
  for (const sense of senses) {
    let captured;
    const executor = {
      execute(command) {
        if (command.cdb[0] === 0x12) return cleanResult(command, inquiryData());
        captured = cleanResult(command, new Uint8Array(0));
        captured.scsiStatus = 2;
        captured.maskedStatus = 1;
        captured.driverStatus = 8;
        captured.sense = sense;
        return captured;
      },
    };
    expectProbeError(
      () => probeMedia(executor),
      MediaProbeErrorCode.noMedia,
      "TEST UNIT READY",
    );
    assert(captured.sense.every(byte => byte === 0));
  }

  const unrelated = Uint8Array.of(0x72, 0x02, 0x04, 1);
  const executor = {
    execute(command) {
      if (command.cdb[0] === 0x12) return cleanResult(command, inquiryData());
      const result = cleanResult(command, new Uint8Array(0));
      result.scsiStatus = 2;
      result.sense = unrelated;
      return result;
    },
  };
  expectProbeError(
    () => probeMedia(executor),
    MediaProbeErrorCode.completion,
    "TEST UNIT READY",
  );
  assert(unrelated.every(byte => byte === 0));
});

test("probe input validation and executor exceptions do not retain authored CDBs", () => {
  assert.throws(() => probeMedia(null), /ScsiDevice-like/);
  assert.throws(() => probeMedia({ execute() {} }, { onStage: 1 }), /onStage/);

  let capturedCDB;
  const failure = new Error("injected execution failure");
  assert.throws(() => probeMedia({
    execute(command) {
      capturedCDB = command.cdb;
      throw failure;
    },
  }), error => error === failure);
  assert(capturedCDB.every(byte => byte === 0));
});
