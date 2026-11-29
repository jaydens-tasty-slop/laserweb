/**
 * Small, dependency-free H.264 Annex-B helpers used by the standalone repro.
 *
 * This is deliberately a structural parser, not a decoder. Access units must
 * contain access-unit delimiters (AUDs), as both the generated fixture and the
 * LASERWEB Blu-ray demux path do.
 */

export function startCodeLength(bytes, offset) {
  if (!(bytes instanceof Uint8Array) || !Number.isInteger(offset) || offset < 0) {
    return 0;
  }
  if (offset + 3 <= bytes.byteLength &&
      bytes[offset] === 0 && bytes[offset + 1] === 0 &&
      bytes[offset + 2] === 1) {
    return 3;
  }
  if (offset + 4 <= bytes.byteLength &&
      bytes[offset] === 0 && bytes[offset + 1] === 0 &&
      bytes[offset + 2] === 0 && bytes[offset + 3] === 1) {
    return 4;
  }
  return 0;
}

export function splitAnnexBNALUnits(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("Annex-B input must be a Uint8Array");
  }
  const starts = [];
  for (let offset = 0; offset + 3 <= bytes.byteLength;) {
    const prefixLength = startCodeLength(bytes, offset);
    if (prefixLength === 0) {
      offset += 1;
      continue;
    }
    const payloadOffset = offset + prefixLength;
    if (payloadOffset >= bytes.byteLength) {
      throw new Error(`empty Annex-B NAL unit at byte ${offset}`);
    }
    starts.push({ offset, payloadOffset, startCodeLength: prefixLength });
    // Advancing past the prefix prevents recognizing the final three bytes of
    // a four-byte start code as a second start code.
    offset = payloadOffset + 1;
  }
  if (starts.length === 0) {
    throw new Error("input contains no Annex-B NAL units");
  }
  if (bytes.subarray(0, starts[0].offset).some(byte => byte !== 0)) {
    throw new Error("non-zero data precedes the first Annex-B start code");
  }
  return starts.map((start, index) => {
    const end = index + 1 < starts.length
      ? starts[index + 1].offset
      : bytes.byteLength;
    if (start.payloadOffset >= end) {
      throw new Error(`empty Annex-B NAL unit at byte ${start.offset}`);
    }
    const payload = bytes.subarray(start.payloadOffset, end);
    return Object.freeze({
      ...start,
      end,
      type: payload[0] & 0x1f,
      payload,
    });
  });
}

export function splitAnnexBAccessUnits(bytes) {
  const nals = splitAnnexBNALUnits(bytes);
  const audIndexes = [];
  for (const [index, nal] of nals.entries()) {
    if (nal.type === 9) audIndexes.push(index);
  }
  if (audIndexes.length === 0) {
    throw new Error("Annex-B input has no access-unit delimiters");
  }

  return audIndexes.map((audIndex, index) => {
    // Parameter sets preceding the first AUD belong to the first access unit.
    const firstNALIndex = index === 0 ? 0 : audIndex;
    const nextNALIndex = index + 1 < audIndexes.length
      ? audIndexes[index + 1]
      : nals.length;
    const unitNALs = nals.slice(firstNALIndex, nextNALIndex);
    const offset = unitNALs[0].offset;
    const end = nextNALIndex < nals.length
      ? nals[nextNALIndex].offset
      : bytes.byteLength;
    return Object.freeze({
      index,
      offset,
      end,
      data: bytes.subarray(offset, end),
      nals: Object.freeze(unitNALs),
    });
  });
}

export function cutAnnexBAccessUnits(bytes, start, count = undefined) {
  if (!Number.isInteger(start) || start < 0) {
    throw new RangeError("start must be a non-negative integer");
  }
  if (count !== undefined && (!Number.isInteger(count) || count <= 0)) {
    throw new RangeError("count must be a positive integer when provided");
  }
  const units = splitAnnexBAccessUnits(bytes);
  if (start >= units.length) {
    throw new RangeError(`start ${start} is outside ${units.length} access units`);
  }
  const endIndex = count === undefined
    ? units.length
    : Math.min(units.length, start + count);
  const end = endIndex < units.length ? units[endIndex].offset : bytes.byteLength;
  return bytes.slice(units[start].offset, end);
}

export function rbspFromNAL(nal) {
  if (!nal?.payload || nal.payload.byteLength < 1) {
    throw new TypeError("NAL unit has no payload");
  }
  const output = [];
  let consecutiveZeroes = 0;
  for (const byte of nal.payload.subarray(1)) {
    if (consecutiveZeroes >= 2 && byte === 3) {
      consecutiveZeroes = 0;
      continue;
    }
    output.push(byte);
    consecutiveZeroes = byte === 0 ? consecutiveZeroes + 1 : 0;
  }
  return Uint8Array.from(output);
}

export class BitReader {
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("bit input must be a Uint8Array");
    }
    this.bytes = bytes;
    this.bitOffset = 0;
  }

  readBit() {
    if (this.bitOffset >= this.bytes.byteLength * 8) {
      throw new Error("truncated bit field");
    }
    const value = (this.bytes[this.bitOffset >> 3] >>
      (7 - (this.bitOffset & 7))) & 1;
    this.bitOffset += 1;
    return value;
  }

  readBits(count) {
    if (!Number.isInteger(count) || count < 0 || count > 31) {
      throw new RangeError("bit count must be an integer from 0 through 31");
    }
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      value = value * 2 + this.readBit();
    }
    return value;
  }

  readUnsignedExpGolomb() {
    let leadingZeroes = 0;
    while (this.readBit() === 0) {
      leadingZeroes += 1;
      if (leadingZeroes > 30) {
        throw new Error("unsigned Exp-Golomb value is too large");
      }
    }
    return (2 ** leadingZeroes) - 1 + this.readBits(leadingZeroes);
  }
}

export function parseSEIMessages(nal) {
  if (nal?.type !== 6) {
    throw new TypeError("SEI parser requires a type-6 NAL unit");
  }
  const payload = rbspFromNAL(nal);
  const messages = [];
  for (let offset = 0; offset < payload.byteLength;) {
    // rbsp_trailing_bits followed by zero padding is not another message.
    if (payload[offset] === 0x80 &&
        payload.subarray(offset + 1).every(byte => byte === 0)) {
      break;
    }

    let payloadType = 0;
    while (offset < payload.byteLength && payload[offset] === 0xff) {
      payloadType += 0xff;
      offset += 1;
    }
    if (offset >= payload.byteLength) throw new Error("truncated SEI payload type");
    payloadType += payload[offset++];

    let payloadSize = 0;
    while (offset < payload.byteLength && payload[offset] === 0xff) {
      payloadSize += 0xff;
      offset += 1;
    }
    if (offset >= payload.byteLength) throw new Error("truncated SEI payload size");
    payloadSize += payload[offset++];
    if (payloadSize > payload.byteLength - offset) {
      throw new Error("truncated SEI message");
    }
    messages.push(Object.freeze({
      type: payloadType,
      data: payload.slice(offset, offset + payloadSize),
    }));
    offset += payloadSize;
  }
  return Object.freeze(messages);
}

export function parseRecoveryPointPayload(payload) {
  const bits = new BitReader(payload);
  return Object.freeze({
    recoveryFrameCount: bits.readUnsignedExpGolomb(),
    exactMatchFlag: bits.readBit() === 1,
    brokenLinkFlag: bits.readBit() === 1,
    changingSliceGroupIDC: bits.readBits(2),
  });
}

const sliceTypeNames = Object.freeze(["P", "B", "I", "SP", "SI"]);

export function parseFirstSlice(nal) {
  if (!nal || ![1, 2, 3, 4, 5].includes(nal.type)) {
    throw new TypeError("slice parser requires a VCL NAL unit");
  }
  const bits = new BitReader(rbspFromNAL(nal));
  const firstMacroblockInSlice = bits.readUnsignedExpGolomb();
  const rawSliceType = bits.readUnsignedExpGolomb();
  const normalizedSliceType = rawSliceType % 5;
  return Object.freeze({
    nalType: nal.type,
    firstMacroblockInSlice,
    rawSliceType,
    sliceType: normalizedSliceType,
    sliceTypeName: sliceTypeNames[normalizedSliceType],
    isIntra: normalizedSliceType === 2 || normalizedSliceType === 4,
  });
}

export function describeAccessUnit(unit) {
  if (!unit?.nals) throw new TypeError("access unit has no NAL units");
  const firstVCLIndex = unit.nals.findIndex(nal =>
    [1, 2, 3, 4, 5].includes(nal.type));
  const firstVCL = firstVCLIndex >= 0
    ? parseFirstSlice(unit.nals[firstVCLIndex])
    : null;
  const recoveryPoints = unit.nals
    .filter(nal => nal.type === 6)
    .flatMap(nal => parseSEIMessages(nal))
    .filter(message => message.type === 6)
    .map(message => parseRecoveryPointPayload(message.data));
  const parameterSetsBeforeVCL = firstVCLIndex < 0
    ? []
    : unit.nals.slice(0, firstVCLIndex)
      .filter(nal => nal.type === 7 || nal.type === 8)
      .map(nal => nal.type);
  const hasIDR = unit.nals.some(nal => nal.type === 5);
  const isRecoveryPointZero = !hasIDR && firstVCL?.isIntra === true &&
    recoveryPoints.some(point => point.recoveryFrameCount === 0 &&
      point.exactMatchFlag && !point.brokenLinkFlag);

  return Object.freeze({
    bytes: unit.data.byteLength,
    nalTypes: Object.freeze(unit.nals.map(nal => nal.type)),
    hasIDR,
    firstVCL,
    parameterSetsBeforeVCL: Object.freeze(parameterSetsBeforeVCL),
    recoveryPoints: Object.freeze(recoveryPoints),
    isRecoveryPointZero,
  });
}
