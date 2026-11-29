export default async function fakeDVDPlayerModuleFactory(options) {
  const memory = new ArrayBuffer(32 * 1024);
  const module = {
    HEAPU8: new Uint8Array(memory),
    HEAPF32: new Float32Array(memory),
  };
  const events = [1, 1, 2, 3];
  let currentEvent = 0;
  let videoFrames = 0;
  let audioFrames = 0;
  let opened = false;
  let currentTitle = 0;
  let positionMilliseconds = 0;
  const titleCount = 2;
  const durationMilliseconds = 120000;

  module.HEAPU8.set([16, 81, 145, 235], 64);
  module.HEAPU8[128] = 128;
  module.HEAPU8[160] = 128;
  module.HEAPF32.fill(0.125, 2048, 2048 + 1536);

  module._laserweb_dvd_player_open = title => {
    if (!Number.isInteger(title) || title < 1 || title > titleCount || opened) return -1;
    const destination = module.HEAPU8.subarray(16 * 1024, 16 * 1024 + 2048);
    if (options.laserwebSectorReadBlocks(0, 1, destination) !== 1) return -1;
    destination.fill(0);
    opened = true;
    currentTitle = title;
    positionMilliseconds = 0;
    return 0;
  };
  module._laserweb_dvd_player_pump = maxPackets => {
    if (!opened || maxPackets !== 8) return -1;
    currentEvent = events.shift() ?? 3;
    if (currentEvent === 1) videoFrames += 1;
    if (currentEvent === 2) audioFrames += 1;
    return currentEvent;
  };
  module._laserweb_dvd_player_seek = milliseconds => {
    if (!opened || !Number.isInteger(milliseconds) || milliseconds < 0 ||
        milliseconds > durationMilliseconds) return -2;
    positionMilliseconds = milliseconds;
    return 0;
  };
  module._laserweb_dvd_player_select_title = title => {
    if (!opened || !Number.isInteger(title) || title < 1 || title > titleCount) return -2;
    currentTitle = title;
    positionMilliseconds = 0;
    videoFrames = 0;
    audioFrames = 0;
    return 0;
  };
  module._laserweb_dvd_player_close = () => {
    opened = false;
    globalThis.self.postMessage({ type: "fixture-native-closed" });
  };
  module._laserweb_dvd_player_error_code = () => 0;
  module._laserweb_dvd_player_video_frame_count = () => videoFrames;
  module._laserweb_dvd_player_audio_frame_count = () => audioFrames;
  module._laserweb_dvd_player_title_count = () => opened ? titleCount : 0;
  module._laserweb_dvd_player_current_title = () => opened ? currentTitle : 0;
  module._laserweb_dvd_player_duration_ms = () => opened ? durationMilliseconds : 0;
  module._laserweb_dvd_player_position_ms = () => opened ? positionMilliseconds : 0;
  module._laserweb_dvd_player_video_codec = () => opened ? 2 : 0;
  module._laserweb_dvd_player_audio_codec = () => opened ? 2 : 0;
  module._laserweb_dvd_player_video_coded_width = () => opened ? 720 : 0;
  module._laserweb_dvd_player_video_coded_height = () => opened ? 480 : 0;
  module._laserweb_dvd_player_video_bitrate = () => opened ? 6_000_000 : 0;
  module._laserweb_dvd_player_audio_stream_channels = () => opened ? 1 : 0;
  module._laserweb_dvd_player_audio_stream_sample_rate = () => opened ? 48000 : 0;
  module._laserweb_dvd_player_audio_bitrate = () => opened ? 192_000 : 0;
  module._laserweb_dvd_player_video_width = () => 2;
  module._laserweb_dvd_player_video_height = () => 2;
  module._laserweb_dvd_player_video_sar_num = () => 8;
  module._laserweb_dvd_player_video_sar_den = () => 9;
  module._laserweb_dvd_player_video_format = () => 0;
  module._laserweb_dvd_player_video_plane_pointer = plane => [64, 128, 160][plane];
  module._laserweb_dvd_player_video_linesize = plane => [2, 1, 1][plane];
  module._laserweb_dvd_player_audio_channels = () => 1;
  module._laserweb_dvd_player_audio_sample_rate = () => 48000;
  module._laserweb_dvd_player_audio_format = () => 8;
  module._laserweb_dvd_player_audio_samples = () => 1536;
  module._laserweb_dvd_player_audio_plane_pointer = () => 2048 * 4;
  module._laserweb_dvd_player_frame_pts = () => currentEvent === 1 ? -(1n << 63n) : 0n;
  module._laserweb_dvd_player_frame_duration = () => currentEvent === 1 ? 3003n : 1536n;
  module._laserweb_dvd_player_time_base_num = () => 1;
  module._laserweb_dvd_player_time_base_den = () => currentEvent === 1 ? 90000 : 48000;
  return module;
}
