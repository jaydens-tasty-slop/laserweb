export function createFakeFFmpegH264DecoderModuleFactory(options = {}) {
  return async function createFakeModule() {
    if (options.rejectLoad) throw new Error("synthetic module load failure");
    const memory = new ArrayBuffer(options.heapBytes ?? 16 * 1024 * 1024);
    const module = { HEAPU8: new Uint8Array(memory) };
    const inputPointer = 4096;
    const planeBase = 5 * 1024 * 1024;
    let open = false;
    let width = 0;
    let height = 0;
    let scanMode = 0;
    let draining = false;
    let current = null;
    let queued = [];
    let outputs = [];
    let frameCount = 0;
    let error = 0;

    function fail(code) {
      error = code;
      return -code;
    }

    Object.assign(module, {
      _laserweb_ffmpeg_h264_decoder_open(
        nextWidth, nextHeight, nextScanMode, _rateNumerator, _rateDenominator,
      ) {
        if (options.failOpen) return fail(options.failOpen);
        if (open) return fail(1);
        open = true;
        width = nextWidth;
        height = nextHeight;
        scanMode = nextScanMode;
        draining = false;
        return 0;
      },
      _laserweb_ffmpeg_h264_decoder_input_pointer() { return open ? inputPointer : 0; },
      _laserweb_ffmpeg_h264_decoder_input_capacity() { return 4 * 1024 * 1024; },
      _laserweb_ffmpeg_h264_decoder_send(size, pts, _dts, duration, keyFrame) {
        if (!open || draining) return fail(1);
        if (options.failSend) return fail(options.failSend);
        queued.push({ size, pts, duration, keyFrame });
        globalThis.self?.postMessage?.({
          type: "fixture-ffmpeg-h264-submission",
          timestamp: Number(pts),
          chunkType: keyFrame === 1 ? "key" : "delta",
          byteLength: size,
        });
        module.HEAPU8.fill(0, inputPointer, inputPointer + size);
        return 0;
      },
      _laserweb_ffmpeg_h264_decoder_receive() {
        if (!open) return fail(1);
        if (!draining) return 0;
        if (outputs.length === 0 && queued.length > 0) {
          outputs = queued.sort((left, right) => left.pts < right.pts ? -1 : 1);
          queued = [];
        }
        current = outputs.shift() ?? null;
        if (current === null) return 2;
        frameCount += 1;
        const lumaLength = width * height;
        const chromaLength = lumaLength / 4;
        module.HEAPU8.fill(16, planeBase, planeBase + lumaLength);
        module.HEAPU8.fill(128, planeBase + lumaLength, planeBase + lumaLength + chromaLength);
        module.HEAPU8.fill(
          128,
          planeBase + lumaLength + chromaLength,
          planeBase + lumaLength + 2 * chromaLength,
        );
        return 1;
      },
      _laserweb_ffmpeg_h264_decoder_flush() {
        if (!open || draining) return fail(1);
        draining = true;
        return 0;
      },
      _laserweb_ffmpeg_h264_decoder_reset() {
        if (!open) return fail(1);
        draining = false;
        current = null;
        queued = [];
        outputs = [];
        frameCount = 0;
        error = 0;
        return 0;
      },
      _laserweb_ffmpeg_h264_decoder_close() {
        open = false;
        draining = false;
        current = null;
        queued = [];
        outputs = [];
        frameCount = 0;
        error = 0;
      },
      _laserweb_ffmpeg_h264_decoder_error_code() { return error; },
      _laserweb_ffmpeg_h264_decoder_frame_count() { return frameCount; },
      _laserweb_ffmpeg_h264_decoder_width() { return current === null ? 0 : width; },
      _laserweb_ffmpeg_h264_decoder_height() { return current === null ? 0 : height; },
      _laserweb_ffmpeg_h264_decoder_interlaced() {
        return current === null ? 0 : (options.interlaced ?? scanMode);
      },
      _laserweb_ffmpeg_h264_decoder_top_field_first() {
        return current === null ? 0 : (options.topFieldFirst ?? (scanMode === 1 ? 1 : 0));
      },
      _laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_numerator() {
        return current === null ? 0 : (options.sampleAspectRatio?.numerator ?? 1);
      },
      _laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_denominator() {
        return current === null ? 0 : (options.sampleAspectRatio?.denominator ?? 1);
      },
      _laserweb_ffmpeg_h264_decoder_key_frame() { return current?.keyFrame ?? 0; },
      _laserweb_ffmpeg_h264_decoder_plane_pointer(plane) {
        if (current === null || plane < 0 || plane > 2) return 0;
        const lumaLength = width * height;
        const chromaLength = lumaLength / 4;
        return planeBase + (plane === 0 ? 0 : lumaLength + (plane - 1) * chromaLength);
      },
      _laserweb_ffmpeg_h264_decoder_plane_stride(plane) {
        if (current === null || plane < 0 || plane > 2) return 0;
        return plane === 0 ? width : width / 2;
      },
      _laserweb_ffmpeg_h264_decoder_pts() { return current?.pts ?? 0n; },
      _laserweb_ffmpeg_h264_decoder_duration() { return current?.duration ?? 0n; },
    });
    if (options.omitExport) delete module[options.omitExport];
    return module;
  };
}

export default createFakeFFmpegH264DecoderModuleFactory();
