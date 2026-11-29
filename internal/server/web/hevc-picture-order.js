"use strict";

// Only the SPS/PPS and first slice fields needed for HEVC picture order are
// read. This is used to repair missing transport timestamps, never to decode
// pixels. Field counts, parameter IDs and bit reads are bounded.
function bits(nal) {
  const bytes = [];
  for (let i = 2; i < Math.min(nal.length, 512); i++) {
    if (i >= 4 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    bytes.push(nal[i]);
  }
  let at = 0;
  const read = n => {
    if (!Number.isInteger(n) || n < 0 || n > 32 || at + n > bytes.length * 8) throw Error("HEVC picture header is truncated");
    let value = 0;
    while (n--) { value = value * 2 + (bytes[at >> 3] >> (7 - (at & 7)) & 1); at++; }
    return value;
  };
  const skip = n => { if (at + n > bytes.length * 8) throw Error("HEVC picture header is truncated"); at += n; };
  const ue = (maximum = 65535) => {
    let n = 0;
    while (read(1) === 0) { if (++n > 20) throw Error("HEVC picture field exceeds its bound"); }
    const value = 2 ** n - 1 + read(n);
    if (value > maximum) throw Error("HEVC picture field exceeds its bound");
    return value;
  };
  return {read, skip, ue};
}

export class HEVCPictureOrder {
  constructor() { this.sps = new Map(); this.pps = new Map(); this.previous = 0; }
  inspect(units) {
    for (const nal of units) {
      const type = nal[0] >> 1 & 63;
      if (type === 33) {
        const b = bits(nal);
        b.skip(4); const layers = b.read(3); b.skip(1 + 96);
        const flags = Array.from({length: layers}, () => [b.read(1), b.read(1)]);
        if (layers) b.skip((8 - layers) * 2);
        for (const [profile, level] of flags) { if (profile) b.skip(88); if (level) b.skip(8); }
        const id = b.ue(15), chroma = b.ue(3), separate = chroma === 3 ? b.read(1) : 0;
        b.ue(16384); b.ue(16384);
        if (b.read(1)) for (let i = 0; i < 4; i++) b.ue(16384);
        b.ue(8); b.ue(8);
        const width = b.ue(12) + 4;
        this.sps.set(id, {width, separate});
      } else if (type === 34) {
        const b = bits(nal), id = b.ue(63), sps = b.ue(15);
        b.skip(1); const output = b.read(1), extra = b.read(3);
        this.pps.set(id, {sps, output, extra});
      }
    }
    const nal = units.find(n => (n[0] >> 1 & 63) <= 31);
    if (!nal) return null;
    const type = nal[0] >> 1 & 63, b = bits(nal);
    if (b.read(1) !== 1) throw Error("HEVC access unit does not start with its first slice");
    if (type >= 16 && type <= 23) b.skip(1);
    const pps = this.pps.get(b.ue(63)), sps = this.sps.get(pps?.sps);
    if (!pps || !sps) throw Error("HEVC picture parameter set is unavailable");
    b.skip(pps.extra); b.ue(2);
    if (pps.output) b.skip(1);
    if (sps.separate) b.skip(2);
    let poc = 0;
    if (type !== 19 && type !== 20) {
      const lsb = b.read(sps.width), range = 2 ** sps.width;
      const previousLSB = ((this.previous % range) + range) % range;
      let msb = this.previous - previousLSB;
      if (lsb < previousLSB && previousLSB - lsb >= range / 2) msb += range;
      else if (lsb > previousLSB && lsb - previousLSB > range / 2) msb -= range;
      if (type >= 16 && type <= 18) msb = 0;
      poc = msb + lsb;
    }
    const temporal = (nal[1] & 7) - 1;
    if (temporal === 0 && ![0, 2, 4, 6, 7, 8, 9].includes(type)) this.previous = poc;
    return poc;
  }
}
