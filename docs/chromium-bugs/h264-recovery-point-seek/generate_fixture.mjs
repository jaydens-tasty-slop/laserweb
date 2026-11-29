#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

import {
  cutAnnexBAccessUnits,
  describeAccessUnit,
  splitAnnexBAccessUnits,
} from "./annexb.mjs";

export const sourceSHA256 =
  "40aff65e2a3bba76427414344af5311e29fb9861566e768d367c9077534278d7";
export const derivedSHA256 =
  "c487fc85d3f0aad18079fa4846894910bb9849e8a9aeada3a00b8b15bcb20a2e";
export const sourceAccessUnitCount = 48;
export const recoveryAccessUnitIndex = 22;
export const derivedAccessUnitCount = 26;

export const defaultSourcePath = fileURLToPath(new URL(
  "../fixtures/ffmpeg-h264-open-gop-recovery.h264",
  import.meta.url,
));
export const defaultOutputPath = fileURLToPath(new URL(
  "./fixtures/recovery-leading.h264",
  import.meta.url,
));

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function deriveFixture(sourceBytes) {
  assert(sourceBytes instanceof Uint8Array, "source must be a Uint8Array");
  assert.equal(sha256(sourceBytes), sourceSHA256, "unexpected source SHA-256");
  const sourceUnits = splitAnnexBAccessUnits(sourceBytes);
  assert.equal(sourceUnits.length, sourceAccessUnitCount,
    "unexpected source access-unit count");

  const derived = cutAnnexBAccessUnits(sourceBytes, recoveryAccessUnitIndex);
  assert.equal(sha256(derived), derivedSHA256, "unexpected derived SHA-256");
  const units = splitAnnexBAccessUnits(derived);
  assert.equal(units.length, derivedAccessUnitCount,
    "unexpected derived access-unit count");
  const first = describeAccessUnit(units[0]);
  assert.deepEqual(first.nalTypes, [9, 7, 8, 6, 1]);
  assert.equal(first.hasIDR, false);
  assert.equal(first.firstVCL?.sliceTypeName, "I");
  assert.equal(first.isRecoveryPointZero, true);
  assert.deepEqual(first.recoveryPoints, [{
    recoveryFrameCount: 0,
    exactMatchFlag: true,
    brokenLinkFlag: false,
    changingSliceGroupIDC: 0,
  }]);
  return derived;
}

export async function generate(sourcePath = defaultSourcePath,
    outputPath = defaultOutputPath) {
  const derived = deriveFixture(new Uint8Array(await readFile(sourcePath)));
  await writeFile(outputPath, derived, { flag: "wx" });
  return { outputPath, bytes: derived.byteLength, sha256: sha256(derived) };
}

export async function verify(sourcePath = defaultSourcePath,
    outputPath = defaultOutputPath) {
  const derived = deriveFixture(new Uint8Array(await readFile(sourcePath)));
  const committed = new Uint8Array(await readFile(outputPath));
  assert.deepEqual(committed, derived, "committed fixture differs from derivation");
  return { outputPath, bytes: committed.byteLength, sha256: sha256(committed) };
}

async function main() {
  const [command, sourcePath = defaultSourcePath, outputPath = defaultOutputPath] =
    process.argv.slice(2);
  if (command !== "generate" && command !== "verify") {
    throw new Error(
      "usage: node generate_fixture.mjs generate|verify [SOURCE.h264] [OUTPUT.h264]",
    );
  }
  const result = command === "generate"
    ? await generate(sourcePath, outputPath)
    : await verify(sourcePath, outputPath);
  console.log(JSON.stringify(result));
}

const entryURL = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (entryURL === import.meta.url) await main();
