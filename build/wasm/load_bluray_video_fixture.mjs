import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const blockSize = 2048;
const avNoPTS = -(1n << 63n);
const bdmvRates = Object.freeze({
  1: Object.freeze({ numerator: 24000, denominator: 1001 }),
  2: Object.freeze({ numerator: 24, denominator: 1 }),
  3: Object.freeze({ numerator: 25, denominator: 1 }),
  4: Object.freeze({ numerator: 30000, denominator: 1001 }),
  6: Object.freeze({ numerator: 50, denominator: 1 }),
  7: Object.freeze({ numerator: 60000, denominator: 1001 }),
});

export async function loadBlurayVideoFixture(modulePath, fixturePath) {
  const fixture = await readFile(fixturePath);
  assert(fixture.byteLength > 0 && fixture.byteLength % blockSize === 0);
  const blockCount = fixture.byteLength / blockSize;
  const { default: createPlayerModule } = await import(pathToFileURL(modulePath).href);
  const module = await createPlayerModule({
    laserwebSectorBridgeError(code) {
      throw new Error(`fixture sector bridge failed: ${code}`);
    },
    laserwebSectorReadBlocks(lba, count, destination) {
      assert(Number.isInteger(lba) && lba >= 0 && lba < blockCount);
      assert(Number.isInteger(count) && count >= 1 && count <= 64);
      assert(count <= blockCount - lba);
      assert.equal(destination.byteLength, count * blockSize);
      destination.set(fixture.subarray(lba * blockSize, (lba + count) * blockSize));
      return count;
    },
  });

  assert.equal(module._laserweb_bluray_player_open(1), 0);
  const codec = module._laserweb_bluray_player_video_codec();
  const nativeScanMode = module._laserweb_bluray_player_video_scan_mode();
  const bdmvRate = module._laserweb_bluray_player_video_bdmv_rate();
  const frameRate = bdmvRates[bdmvRate];
  assert(codec === 1 || codec === 2, `fixture exposed unsupported codec ${codec}`);
  assert(nativeScanMode === 1 || nativeScanMode === 2 || nativeScanMode === 3);
  assert(frameRate, `fixture exposed unsupported BDMV rate ${bdmvRate}`);
  const video = Object.freeze({
    codec,
    codecName: codec === 1 ? "h264" : "hevc",
    codedWidth: module._laserweb_bluray_player_video_coded_width(),
    codedHeight: module._laserweb_bluray_player_video_coded_height(),
    scanMode: nativeScanMode === 1 ? 0 : 1,
    nativeScanMode,
    bdmvFormat: module._laserweb_bluray_player_video_bdmv_format(),
    bdmvRate,
    frameRateNumerator: frameRate.numerator,
    frameRateDenominator: frameRate.denominator,
    bitDepth: module._laserweb_bluray_player_video_bit_depth(),
  });
  assert(Number.isInteger(video.codedWidth) && video.codedWidth > 0);
  assert(Number.isInteger(video.codedHeight) && video.codedHeight > 0);
  assert(video.bitDepth === 8 || video.bitDepth === 10);

  const packets = [];
  try {
    for (let calls = 0; calls < 4096; calls += 1) {
      const event = module._laserweb_bluray_player_pump(8);
      if (event === 0 || event === 2) continue;
      if (event === 3) break;
      assert.equal(event, 1, `unexpected fixture player event ${event}`);
      const pointer = module._laserweb_bluray_player_video_packet_pointer();
      const size = module._laserweb_bluray_player_video_packet_size();
      assert(Number.isInteger(pointer) && pointer > 0);
      assert(Number.isInteger(size) && size > 0 && size <= 4 * 1024 * 1024);
      assert(pointer <= module.HEAPU8.byteLength - size);
      packets.push({
        data: Uint8Array.from(module.HEAPU8.subarray(pointer, pointer + size)),
        keyFrame: module._laserweb_bluray_player_video_packet_keyframe() === 1,
        pts: module._laserweb_bluray_player_frame_pts(),
        dts: module._laserweb_bluray_player_frame_dts(),
        duration: module._laserweb_bluray_player_frame_duration(),
        timeBaseNumerator: module._laserweb_bluray_player_time_base_num(),
        timeBaseDenominator: module._laserweb_bluray_player_time_base_den(),
      });
    }
  } finally {
    module._laserweb_bluray_player_close();
  }
  assert.equal(packets.length, video.scanMode === 1 ? 30 : 24);
  assert.equal(packets[0].keyFrame, true);
  assert(packets.slice(1).every(packet => packet.keyFrame === false));

  // The UHD fixture intentionally has one AV_NOPTS packet. Production assigns
  // the same kind of bounded synthetic timestamp before software decode. Do
  // that at this loader boundary so the decoder ABI can retain a strict,
  // non-negative PTS contract and the test still exercises every picture.
  let highestPTS = -1n;
  for (const packet of packets) {
    if (packet.pts !== avNoPTS && packet.pts > highestPTS) highestPTS = packet.pts;
  }
  let syntheticPTS = highestPTS;
  const accessUnits = packets.map(packet => {
    if (packet.pts === avNoPTS) {
      syntheticPTS += packet.duration > 0n ? packet.duration : 1n;
      packet.pts = syntheticPTS;
    }
    return Object.freeze(packet);
  });
  assert.equal(new Set(accessUnits.map(unit => unit.pts.toString())).size,
    accessUnits.length, "fixture access-unit PTS values must be unique");
  return Object.freeze({ accessUnits: Object.freeze(accessUnits), video });
}

export function fixtureMicroseconds(value, numerator, denominator) {
  assert.equal(typeof value, "bigint");
  assert(Number.isInteger(numerator) && numerator > 0);
  assert(Number.isInteger(denominator) && denominator > 0);
  return value * BigInt(numerator) * 1_000_000n / BigInt(denominator);
}
