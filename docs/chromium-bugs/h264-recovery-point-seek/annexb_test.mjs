import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  BitReader,
  cutAnnexBAccessUnits,
  describeAccessUnit,
  parseRecoveryPointPayload,
  parseSEIMessages,
  rbspFromNAL,
  splitAnnexBAccessUnits,
  splitAnnexBNALUnits,
  startCodeLength,
} from "./annexb.mjs";
import {
  defaultOutputPath,
  defaultSourcePath,
  deriveFixture,
  derivedAccessUnitCount,
  derivedSHA256,
  recoveryAccessUnitIndex,
  sourceAccessUnitCount,
  sourceSHA256,
} from "./generate_fixture.mjs";

const bytes = (...values) => Uint8Array.from(values);
const sha256 = value => createHash("sha256").update(value).digest("hex");

test("startCodeLength recognizes three- and four-byte prefixes once", () => {
  assert.equal(startCodeLength(bytes(0, 0, 1, 9), 0), 3);
  assert.equal(startCodeLength(bytes(0, 0, 0, 1, 9), 0), 4);
  assert.equal(startCodeLength(bytes(0, 0, 0, 1, 9), 1), 3);
  assert.equal(startCodeLength(bytes(0, 1, 9), 0), 0);
  const nals = splitAnnexBNALUnits(bytes(0, 0, 0, 1, 9, 0xf0));
  assert.equal(nals.length, 1);
  assert.equal(nals[0].startCodeLength, 4);
});

test("access-unit splitter retains parameter sets preceding the first AUD", () => {
  const stream = bytes(
    0, 0, 0, 1, 0x67, 0x64,
    0, 0, 1, 0x68, 0xee,
    0, 0, 1, 0x09, 0xf0,
    0, 0, 1, 0x01, 0xb0,
    0, 0, 0, 1, 0x09, 0xf0,
    0, 0, 1, 0x01, 0xc0,
  );
  const units = splitAnnexBAccessUnits(stream);
  assert.equal(units.length, 2);
  assert.deepEqual(units[0].nals.map(nal => nal.type), [7, 8, 9, 1]);
  assert.deepEqual(units[1].nals.map(nal => nal.type), [9, 1]);
  assert.deepEqual(cutAnnexBAccessUnits(stream, 1), units[1].data);
  assert.deepEqual(cutAnnexBAccessUnits(stream, 0, 1), units[0].data);
});

test("RBSP and recovery-point SEI parsing are deterministic", () => {
  const stream = bytes(
    0, 0, 1, 0x09, 0xf0,
    // payload type 6, one-byte payload: ue(v)=0, exact=1, broken=0, idc=0.
    0, 0, 1, 0x06, 0x06, 0x01, 0xc0, 0x80,
    // first_mb_in_slice=0 and slice_type=2 (I), in a non-IDR slice NAL.
    0, 0, 1, 0x01, 0xb0,
  );
  const [unit] = splitAnnexBAccessUnits(stream);
  const seiNAL = unit.nals.find(nal => nal.type === 6);
  const [message] = parseSEIMessages(seiNAL);
  assert.equal(message.type, 6);
  assert.deepEqual(parseRecoveryPointPayload(message.data), {
    recoveryFrameCount: 0,
    exactMatchFlag: true,
    brokenLinkFlag: false,
    changingSliceGroupIDC: 0,
  });
  const description = describeAccessUnit(unit);
  assert.equal(description.isRecoveryPointZero, true);
  assert.equal(description.firstVCL.sliceTypeName, "I");

  const escaped = splitAnnexBNALUnits(bytes(
    0, 0, 1, 0x06, 0, 0, 3, 1, 0x80,
  ))[0];
  assert.deepEqual(rbspFromNAL(escaped), bytes(0, 0, 1, 0x80));
});

test("BitReader rejects truncated or pathologically large values", () => {
  assert.throws(() => new BitReader(bytes()).readBit(), /truncated/);
  assert.throws(
    () => new BitReader(new Uint8Array(4)).readUnsignedExpGolomb(),
    /too large/,
  );
});

test("splitter and cutter reject ambiguous ranges", () => {
  assert.throws(() => splitAnnexBNALUnits(bytes(1, 2, 3)), /no Annex-B/);
  assert.throws(
    () => splitAnnexBAccessUnits(bytes(0, 0, 1, 0x67, 0x64)),
    /no access-unit delimiters/,
  );
  const oneUnit = bytes(0, 0, 1, 9, 0xf0, 0, 0, 1, 1, 0xb0);
  assert.throws(() => cutAnnexBAccessUnits(oneUnit, -1), /non-negative/);
  assert.throws(() => cutAnnexBAccessUnits(oneUnit, 1), /outside/);
  assert.throws(() => cutAnnexBAccessUnits(oneUnit, 0, 0), /positive/);
});

test("committed fixture is an exact, reproducible cut of the CC0 source", async () => {
  const source = new Uint8Array(await readFile(defaultSourcePath));
  const committed = new Uint8Array(await readFile(defaultOutputPath));
  assert.equal(sha256(source), sourceSHA256);
  assert.equal(splitAnnexBAccessUnits(source).length, sourceAccessUnitCount);
  const derived = deriveFixture(source);
  assert.deepEqual(derived, cutAnnexBAccessUnits(source, recoveryAccessUnitIndex));
  assert.deepEqual(committed, derived);
  assert.equal(committed.byteLength, 1396);
  assert.equal(sha256(committed), derivedSHA256);
  assert.equal(splitAnnexBAccessUnits(committed).length, derivedAccessUnitCount);
});
