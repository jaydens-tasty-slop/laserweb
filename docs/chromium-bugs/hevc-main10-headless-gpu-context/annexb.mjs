/** Dependency-free HEVC Annex-B helpers for the isolated Chromium repro. */

export function startCodeLength(bytes, offset) {
  if (!(bytes instanceof Uint8Array) || !Number.isInteger(offset) || offset < 0) {
    return 0;
  }
  if (offset + 3 <= bytes.byteLength && bytes[offset] === 0 &&
      bytes[offset + 1] === 0 && bytes[offset + 2] === 1) return 3;
  if (offset + 4 <= bytes.byteLength && bytes[offset] === 0 &&
      bytes[offset + 1] === 0 && bytes[offset + 2] === 0 &&
      bytes[offset + 3] === 1) return 4;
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
      throw new Error(`empty Annex-B NAL at byte ${offset}`);
    }
    starts.push({ offset, payloadOffset, startCodeLength: prefixLength });
    offset = payloadOffset + 2;
  }
  if (starts.length === 0) throw new Error("input contains no Annex-B NAL units");
  if (bytes.subarray(0, starts[0].offset).some(byte => byte !== 0)) {
    throw new Error("non-zero bytes precede the first Annex-B start code");
  }
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1].offset : bytes.byteLength;
    if (start.payloadOffset + 2 > end) throw new Error("truncated HEVC NAL header");
    const payload = bytes.subarray(start.payloadOffset, end);
    const forbiddenZeroBit = payload[0] >> 7;
    const type = (payload[0] >> 1) & 0x3f;
    const nuhLayerID = ((payload[0] & 1) << 5) | (payload[1] >> 3);
    const temporalIDPlus1 = payload[1] & 7;
    if (forbiddenZeroBit !== 0 || temporalIDPlus1 === 0) {
      throw new Error(`invalid HEVC NAL header at byte ${start.payloadOffset}`);
    }
    return Object.freeze({ ...start, end, payload, type, nuhLayerID, temporalIDPlus1 });
  });
}

export function splitAnnexBAccessUnits(bytes) {
  const nals = splitAnnexBNALUnits(bytes);
  const audIndexes = [];
  for (const [index, nal] of nals.entries()) {
    if (nal.type === 35) audIndexes.push(index);
  }
  if (audIndexes.length === 0) throw new Error("stream has no HEVC AUD NAL units");
  return audIndexes.map((audIndex, index) => {
    const firstNALIndex = index === 0 ? 0 : audIndex;
    const nextNALIndex = index + 1 < audIndexes.length ? audIndexes[index + 1] : nals.length;
    const unitNALs = nals.slice(firstNALIndex, nextNALIndex);
    const offset = unitNALs[0].offset;
    const end = nextNALIndex < nals.length ? nals[nextNALIndex].offset : bytes.byteLength;
    return Object.freeze({
      index,
      offset,
      end,
      data: bytes.subarray(offset, end),
      nals: Object.freeze(unitNALs),
    });
  });
}

export function filterAccessUnit(unit, removedTypes) {
  const kept = unit.nals.filter(nal => !removedTypes.has(nal.type));
  if (kept.length === 0) throw new Error("NAL filtering removed an entire access unit");
  const byteLength = kept.reduce((sum, nal) => sum + nal.end - nal.offset, 0);
  const result = new Uint8Array(byteLength);
  let offset = 0;
  for (const nal of kept) {
    const source = unit.data.subarray(nal.offset - unit.offset, nal.end - unit.offset);
    result.set(source, offset);
    offset += source.byteLength;
  }
  return result;
}

export function describeAccessUnit(unit) {
  const types = unit.nals.map(nal => nal.type);
  const irapTypes = types.filter(type => type >= 16 && type <= 23);
  return Object.freeze({
    bytes: unit.data.byteLength,
    nalTypes: Object.freeze(types),
    irapTypes: Object.freeze(irapTypes),
    hasAUD: types.includes(35),
    hasVPS: types.includes(32),
    hasSPS: types.includes(33),
    hasPPS: types.includes(34),
    hasPrefixSEI: types.includes(39),
    hasSuffixSEI: types.includes(40),
    isRandomAccess: irapTypes.length > 0,
  });
}
