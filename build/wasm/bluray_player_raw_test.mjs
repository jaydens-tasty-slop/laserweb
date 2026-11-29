import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [wasmPath, fixturePath, modeName = "progressive"] = process.argv.slice(2);
if (!wasmPath || !fixturePath) {
  throw new Error(
    "usage: node bluray_player_raw_test.mjs MODULE.wasm FIXTURE.iso " +
      "[progressive|interlaced|uhd-hevc]",
  );
}
const modes = Object.freeze({
  progressive: Object.freeze({
    durationMs: 1000,
    videoPackets: 24,
    audioFrames: 32,
    frameDuration: 3750n,
    scanMode: 1,
    fieldOrder: 1,
    bdmvFormat: 6,
    bdmvRate: 2,
    codecID: 1,
    profileIDC: 100,
    levelIDC: 41,
    pixelFormat: 0,
    bitDepth: 8,
    untimestampedVideoPackets: 0,
  }),
  interlaced: Object.freeze({
    durationMs: 1001,
    videoPackets: 30,
    audioFrames: 32,
    frameDuration: 3003n,
    scanMode: 3,
    fieldOrder: 2,
    bdmvFormat: 4,
    bdmvRate: 4,
    codecID: 1,
    profileIDC: 100,
    levelIDC: 41,
    pixelFormat: 0,
    bitDepth: 8,
    untimestampedVideoPackets: 0,
  }),
  "uhd-hevc": Object.freeze({
    durationMs: 1000,
    videoPackets: 24,
    audioFrames: 32,
    frameDuration: 3750n,
    scanMode: 1,
    fieldOrder: 1,
    bdmvFormat: 8,
    bdmvRate: 2,
    codecID: 2,
    profileIDC: 2,
    levelIDC: 153,
    pixelFormat: 1,
    bitDepth: 10,
    untimestampedVideoPackets: 1,
  }),
});
const mode = modes[modeName];
if (!mode) throw new Error(`unknown Blu-ray fixture mode: ${modeName}`);

const blockSize = 2048;
const fixture = await readFile(fixturePath);
assert(fixture.byteLength > 0 && fixture.byteLength % blockSize === 0);
const fixtureBlocks = fixture.byteLength / blockSize;
const compiled = await WebAssembly.compile(await readFile(wasmPath));
const imports = {};
let instance;
let readCalls = 0;
let blocksRead = 0;

const deniedHostIO = new Set([
  "__syscall_fcntl64",
  "__syscall_getdents64",
  "__syscall_ioctl",
  "__syscall_openat",
  "fd_close",
  "fd_fdstat_get",
  "fd_pread",
  "fd_read",
  "fd_seek",
  "fd_sync",
  "fd_write",
]);

function memoryView() {
  assert(instance);
  return new Uint8Array(instance.exports.memory.buffer);
}

for (const entry of WebAssembly.Module.imports(compiled)) {
  assert.equal(entry.kind, "function", `unsupported raw import ${entry.name}`);
  imports[entry.module] ??= {};
  if (deniedHostIO.has(entry.name)) {
    imports[entry.module][entry.name] = () => {
      throw new Error(`clear Blu-ray path reached denied host I/O: ${entry.name}`);
    };
    continue;
  }
  switch (entry.name) {
    case "laserweb_sector_read_blocks":
      imports[entry.module][entry.name] = (destinationPointer, lba, blockCount) => {
        assert(Number.isInteger(destinationPointer) && destinationPointer >= 0);
        assert(Number.isInteger(lba) && lba >= 0 && lba < fixtureBlocks);
        assert(Number.isInteger(blockCount) && blockCount > 0 && blockCount <= 64);
        assert(blockCount <= fixtureBlocks - lba);
        readCalls += 1;
        blocksRead += blockCount;
        assert(readCalls <= 4096, "raw player exceeded sector-call budget");
        assert(blocksRead <= 65536, "raw player exceeded sector-block budget");
        const bytes = blockCount * blockSize;
        const memory = memoryView();
        assert(destinationPointer <= memory.byteLength - bytes);
        memory.set(
          fixture.subarray(lba * blockSize, (lba + blockCount) * blockSize),
          destinationPointer,
        );
        return blockCount;
      };
      break;
    case "emscripten_resize_heap":
      imports[entry.module][entry.name] = requestedBytes => {
        assert(Number.isInteger(requestedBytes) && requestedBytes > 0);
        const currentBytes = instance.exports.memory.buffer.byteLength;
        if (requestedBytes <= currentBytes) return 1;
        const pages = Math.ceil((requestedBytes - currentBytes) / 65536);
        try {
          instance.exports.memory.grow(pages);
          return 1;
        } catch {
          return 0;
        }
      };
      break;
    case "clock_time_get":
      imports[entry.module][entry.name] = (_clock, _precision, destination) => {
        new DataView(instance.exports.memory.buffer).setBigUint64(
          destination,
          0n,
          true,
        );
        return 0;
      };
      break;
    case "environ_sizes_get":
      imports[entry.module][entry.name] = (countPointer, sizePointer) => {
        const view = new DataView(instance.exports.memory.buffer);
        view.setUint32(countPointer, 0, true);
        view.setUint32(sizePointer, 0, true);
        return 0;
      };
      break;
    case "environ_get":
      imports[entry.module][entry.name] = () => 0;
      break;
    case "emscripten_date_now":
    case "emscripten_get_now":
      imports[entry.module][entry.name] = () => 0;
      break;
    case "_tzset_js":
      imports[entry.module][entry.name] = () => {};
      break;
    case "_localtime_js":
      imports[entry.module][entry.name] = () => 0;
      break;
    case "_abort_js":
      imports[entry.module][entry.name] = () => {
        throw new Error("raw clear Blu-ray module aborted");
      };
      break;
    default:
      throw new Error(`unexpected raw WASM import: ${entry.module}.${entry.name}`);
  }
}

instance = await WebAssembly.instantiate(compiled, imports);
const exported = instance.exports;
for (const name of [
  "memory",
  "__wasm_call_ctors",
  "laserweb_bluray_player_open",
  "laserweb_bluray_player_pump",
  "laserweb_bluray_player_seek",
  "laserweb_bluray_player_select_title",
  "laserweb_bluray_player_close",
  "laserweb_bluray_player_error_code",
  "laserweb_bluray_player_diagnostic_stage",
  "laserweb_bluray_player_video_codec",
  "laserweb_bluray_player_video_codec_profile_space",
  "laserweb_bluray_player_video_codec_tier_flag",
  "laserweb_bluray_player_video_codec_compatibility_flags",
  "laserweb_bluray_player_video_codec_constraint_indicator_byte",
  "laserweb_bluray_player_video_packet_random_access_kind",
]) {
  assert(name in exported, `raw WASM is missing export ${name}`);
}
if (typeof exported.emscripten_stack_init === "function") {
  exported.emscripten_stack_init();
}
exported.__wasm_call_ctors();

assert.equal(exported.laserweb_bluray_player_open(1), 0);
assert.equal(exported.laserweb_bluray_player_error_code(), 0);
assert.equal(exported.laserweb_bluray_player_diagnostic_stage(), 12);
assert.equal(exported.laserweb_bluray_player_title_count(), 1);
assert.equal(exported.laserweb_bluray_player_current_title(), 1);
assert.equal(exported.laserweb_bluray_player_duration_ms(), mode.durationMs);
assert.equal(exported.laserweb_bluray_player_video_codec(), mode.codecID);
assert.equal(
  exported.laserweb_bluray_player_video_codec_profile_idc(),
  mode.profileIDC,
);
assert.equal(
  exported.laserweb_bluray_player_video_codec_level_idc(),
  mode.levelIDC,
);
assert.equal(
  exported.laserweb_bluray_player_video_pixel_format(),
  mode.pixelFormat,
);
assert.equal(exported.laserweb_bluray_player_video_bit_depth(), mode.bitDepth);
assert.equal(exported.laserweb_bluray_player_video_scan_mode(), mode.scanMode);
assert.equal(exported.laserweb_bluray_player_video_field_order(), mode.fieldOrder);
assert.equal(exported.laserweb_bluray_player_video_bdmv_format(), mode.bdmvFormat);
assert.equal(exported.laserweb_bluray_player_video_bdmv_rate(), mode.bdmvRate);
assert.equal(exported.laserweb_bluray_player_video_bdmv_aspect(), 3);

function pumpUntilKeyVideoAndAudio(label) {
  let sawKeyVideo = false;
  let sawAudio = false;
  for (let iteration = 0; iteration < 512; iteration += 1) {
    const event = exported.laserweb_bluray_player_pump(8);
    if (event === 0) continue;
    if (event === 1) {
      if (!sawKeyVideo) {
        assert.equal(
          exported.laserweb_bluray_player_video_packet_keyframe(),
          1,
          `${label} first video packet was not a keyframe`,
        );
        assert.equal(
          exported.laserweb_bluray_player_video_packet_random_access_kind(),
          1,
          `${label} first video packet was not an IDR random-access point`,
        );
      }
      assert(exported.laserweb_bluray_player_video_packet_pointer() > 0);
      assert(exported.laserweb_bluray_player_video_packet_size() > 0);
      sawKeyVideo = true;
    } else if (event === 2) {
      assert.equal(exported.laserweb_bluray_player_audio_channels(), 6);
      assert.equal(exported.laserweb_bluray_player_audio_sample_rate(), 48000);
      assert.equal(exported.laserweb_bluray_player_audio_format(), 8);
      sawAudio = true;
    } else {
      assert.fail(`${label} reached unexpected event ${event}`);
    }
    if (sawKeyVideo && sawAudio) return;
  }
  assert.fail(`${label} did not recover keyframe video and audio within pump budget`);
}

// Prime AVIO/demux buffers, then prove a semantic midpoint seek recovers both
// streams. This catches a seek implementation that merely updates position or
// leaves AVIO synchronized to stale pre-seek bytes.
pumpUntilKeyVideoAndAudio("initial playback");
const midpoint = Math.floor(mode.durationMs / 2);
assert.equal(exported.laserweb_bluray_player_seek(midpoint), 0);
assert(exported.laserweb_bluray_player_position_ms() <= midpoint,
  "seek must report its real seek-before navigation access point");
pumpUntilKeyVideoAndAudio("midpoint seek");
assert.equal(exported.laserweb_bluray_player_seek(mode.durationMs), 0);
assert.equal(exported.laserweb_bluray_player_pump(1), 3);
assert.equal(exported.laserweb_bluray_player_select_title(1), 0);

let videoPackets = 0;
let audioFrames = 0;
let reachedEOF = false;
const videoPTS = [];
const videoDTS = [];
for (let iteration = 0; iteration < 4096; iteration += 1) {
  const event = exported.laserweb_bluray_player_pump(8);
  if (event === 0) continue;
  if (event === 1) {
    videoPackets += 1;
    videoPTS.push(exported.laserweb_bluray_player_frame_pts());
    videoDTS.push(exported.laserweb_bluray_player_frame_dts());
    assert.equal(exported.laserweb_bluray_player_frame_duration(), mode.frameDuration);
    assert(exported.laserweb_bluray_player_video_packet_pointer() > 0);
    assert(exported.laserweb_bluray_player_video_packet_size() > 0);
    const randomAccessKind =
      exported.laserweb_bluray_player_video_packet_random_access_kind();
    assert(randomAccessKind >= 0 && randomAccessKind <= 4);
    assert.equal(
      exported.laserweb_bluray_player_video_packet_keyframe() === 1,
      randomAccessKind !== 0,
      "AVPacket key status must remain equivalent to codec random access",
    );
    continue;
  }
  if (event === 2) {
    audioFrames += 1;
    assert.equal(exported.laserweb_bluray_player_audio_channels(), 6);
    assert.equal(exported.laserweb_bluray_player_audio_sample_rate(), 48000);
    assert.equal(exported.laserweb_bluray_player_audio_format(), 8);
    continue;
  }
  assert.equal(event, 3, `unexpected raw player event ${event}`);
  reachedEOF = true;
  break;
}
assert(reachedEOF, "raw Blu-ray player did not reach EOF within pump budget");
assert.equal(videoPackets, mode.videoPackets);
assert.equal(audioFrames, mode.audioFrames);
const noTimestamp = -(1n << 63n);
const timedVideoPTS = videoPTS.filter(value => value !== noTimestamp);
const timedVideoDTS = videoDTS.filter(value => value !== noTimestamp);
assert.equal(videoPTS.length - timedVideoPTS.length, mode.untimestampedVideoPackets);
assert.equal(videoDTS.length - timedVideoDTS.length, mode.untimestampedVideoPackets);
assert(timedVideoDTS.every((value, index) =>
  index === 0 || value > timedVideoDTS[index - 1]),
  "raw video packets must retain strictly increasing decode time");
assert(timedVideoPTS.some((value, index) =>
  index > 0 && value < timedVideoPTS[index - 1]),
  "raw B-frame fixture must retain decode-order PTS regressions");
assert.equal(new Set(timedVideoPTS.map(value => value.toString())).size, timedVideoPTS.length,
  "raw fixture picture PTS values must be unique");
const presentationPTS = [...timedVideoPTS].sort((left, right) => left < right ? -1 : 1);
const presentationGaps = presentationPTS.slice(1).map(
  (value, index) => value - presentationPTS[index],
);
assert(presentationGaps.every(value =>
  value === mode.frameDuration ||
    (mode.untimestampedVideoPackets === 1 && value === 2n * mode.frameDuration)),
"raw fixture PTS values must retain authored cadence apart from the known terminal parser omission");
assert.equal(
  presentationGaps.filter(value => value === 2n * mode.frameDuration).length,
  mode.untimestampedVideoPackets,
);
assert.equal(exported.laserweb_bluray_player_error_code(), 0);
exported.laserweb_bluray_player_close();
assert.equal(exported.laserweb_bluray_player_video_packet_random_access_kind(), 0);
assert.equal(exported.laserweb_bluray_player_video_scan_mode(), 0);
assert.equal(exported.laserweb_bluray_player_video_bdmv_format(), 0);
assert.equal(exported.laserweb_bluray_player_video_bdmv_rate(), 0);
assert.equal(exported.laserweb_bluray_player_video_bdmv_aspect(), 0);
assert(readCalls > 0);

console.log(
  `raw clear ${modeName} Blu-ray path passed with all FD/path imports denied: ` +
    `${videoPackets} video/${audioFrames} audio, ${readCalls} reads/${blocksRead} blocks`,
);
