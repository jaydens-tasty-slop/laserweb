import assert from "node:assert/strict";
import test from "node:test";

import {
  describeAccessUnit,
  filterAccessUnit,
  splitAnnexBAccessUnits,
  splitAnnexBNALUnits,
} from "./annexb.mjs";

function nal(type, payload = [0x80]) {
  return Uint8Array.from([0, 0, 0, 1, type << 1, 1, ...payload]);
}

function join(...chunks) {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

test("splits and describes complete HEVC AUD-delimited access units", () => {
  const bytes = join(nal(32), nal(33), nal(34), nal(35), nal(39), nal(20), nal(35), nal(1));
  assert.deepEqual(splitAnnexBNALUnits(bytes).map(unit => unit.type),
    [32, 33, 34, 35, 39, 20, 35, 1]);
  const units = splitAnnexBAccessUnits(bytes);
  assert.equal(units.length, 2);
  assert.deepEqual(describeAccessUnit(units[0]), {
    bytes: units[0].data.byteLength,
    nalTypes: [32, 33, 34, 35, 39, 20],
    irapTypes: [20],
    hasAUD: true,
    hasVPS: true,
    hasSPS: true,
    hasPPS: true,
    hasPrefixSEI: true,
    hasSuffixSEI: false,
    isRandomAccess: true,
  });
});

test("filters AUD and prefix SEI without changing other NAL bytes", () => {
  const unit = splitAnnexBAccessUnits(join(nal(32), nal(33), nal(34), nal(35), nal(39), nal(20)))[0];
  const filtered = filterAccessUnit(unit, new Set([35, 39]));
  assert.deepEqual(splitAnnexBNALUnits(filtered).map(value => value.type), [32, 33, 34, 20]);
});

test("rejects malformed and non-AUD input", () => {
  assert.throws(() => splitAnnexBNALUnits(new Uint8Array()), /no Annex-B/);
  assert.throws(() => splitAnnexBAccessUnits(nal(20)), /no HEVC AUD/);
  assert.throws(() => splitAnnexBNALUnits(Uint8Array.from([0, 0, 1, 40, 0])),
    /invalid HEVC NAL header/);
});
