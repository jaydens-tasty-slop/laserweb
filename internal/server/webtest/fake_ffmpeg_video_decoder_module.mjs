import { createFakeFFmpegH264DecoderModuleFactory } from
  "./fake_ffmpeg_h264_decoder_module.mjs";

export function createFakeFFmpegVideoDecoderModuleFactory(options = {}) {
  const createH264Module = createFakeFFmpegH264DecoderModuleFactory({
    heapBytes: options.heapBytes ?? 64 * 1024 * 1024,
  });
  return async function createFakeModule() {
    const module = await createH264Module();
    let codec = 0;
    let width = 0;
    let height = 0;
    let bitDepth = 0;

    Object.assign(module, {
      _laserweb_ffmpeg_video_decoder_open(
        nextCodec,
        nextWidth,
        nextHeight,
        scanMode,
        rateNumerator,
        rateDenominator,
        nextBitDepth,
      ) {
        codec = nextCodec;
        width = nextWidth;
        height = nextHeight;
        bitDepth = nextBitDepth;
        return module._laserweb_ffmpeg_h264_decoder_open(
          nextWidth, nextHeight, scanMode, rateNumerator, rateDenominator,
        );
      },
      _laserweb_ffmpeg_video_decoder_input_pointer:
        module._laserweb_ffmpeg_h264_decoder_input_pointer,
      _laserweb_ffmpeg_video_decoder_input_capacity:
        module._laserweb_ffmpeg_h264_decoder_input_capacity,
      _laserweb_ffmpeg_video_decoder_send(size, pts, dts, duration, keyFrame) {
        globalThis.self?.postMessage?.({
          type: "fixture-ffmpeg-video-submission",
          codec,
          timestamp: Number(pts),
          chunkType: keyFrame === 1 ? "key" : "delta",
          byteLength: size,
        });
        return module._laserweb_ffmpeg_h264_decoder_send(
          size, pts, dts, duration, keyFrame,
        );
      },
      _laserweb_ffmpeg_video_decoder_receive:
        module._laserweb_ffmpeg_h264_decoder_receive,
      _laserweb_ffmpeg_video_decoder_flush:
        module._laserweb_ffmpeg_h264_decoder_flush,
      _laserweb_ffmpeg_video_decoder_reset:
        module._laserweb_ffmpeg_h264_decoder_reset,
      _laserweb_ffmpeg_video_decoder_close:
        module._laserweb_ffmpeg_h264_decoder_close,
      _laserweb_ffmpeg_video_decoder_error_code:
        module._laserweb_ffmpeg_h264_decoder_error_code,
      _laserweb_ffmpeg_video_decoder_codec() { return codec; },
      _laserweb_ffmpeg_video_decoder_frame_count:
        module._laserweb_ffmpeg_h264_decoder_frame_count,
      _laserweb_ffmpeg_video_decoder_width:
        module._laserweb_ffmpeg_h264_decoder_width,
      _laserweb_ffmpeg_video_decoder_height:
        module._laserweb_ffmpeg_h264_decoder_height,
      _laserweb_ffmpeg_video_decoder_interlaced:
        module._laserweb_ffmpeg_h264_decoder_interlaced,
      _laserweb_ffmpeg_video_decoder_top_field_first:
        module._laserweb_ffmpeg_h264_decoder_top_field_first,
      _laserweb_ffmpeg_video_decoder_sample_aspect_ratio_numerator:
        module._laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_numerator,
      _laserweb_ffmpeg_video_decoder_sample_aspect_ratio_denominator:
        module._laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_denominator,
      _laserweb_ffmpeg_video_decoder_key_frame:
        module._laserweb_ffmpeg_h264_decoder_key_frame,
      _laserweb_ffmpeg_video_decoder_pixel_format() { return bitDepth === 10 ? 2 : 1; },
      _laserweb_ffmpeg_video_decoder_bit_depth() { return bitDepth; },
      _laserweb_ffmpeg_video_decoder_bytes_per_sample() {
        return bitDepth === 10 ? 2 : 1;
      },
      _laserweb_ffmpeg_video_decoder_plane_pointer(plane) {
        if (plane < 0 || plane > 2) return 0;
        const base = module._laserweb_ffmpeg_h264_decoder_plane_pointer(0);
        if (base === 0) return 0;
        const bytesPerSample = bitDepth === 10 ? 2 : 1;
        const lumaLength = width * height * bytesPerSample;
        const chromaLength = lumaLength / 4;
        return base + (plane === 0 ? 0 : lumaLength + (plane - 1) * chromaLength);
      },
      _laserweb_ffmpeg_video_decoder_plane_stride(plane) {
        if (plane < 0 || plane > 2) return 0;
        return (plane === 0 ? width : width / 2) * (bitDepth === 10 ? 2 : 1);
      },
      _laserweb_ffmpeg_video_decoder_plane_width(plane) {
        return plane === 0 ? width : plane === 1 || plane === 2 ? width / 2 : 0;
      },
      _laserweb_ffmpeg_video_decoder_plane_height(plane) {
        return plane === 0 ? height : plane === 1 || plane === 2 ? height / 2 : 0;
      },
      _laserweb_ffmpeg_video_decoder_plane_row_bytes(plane) {
        return module._laserweb_ffmpeg_video_decoder_plane_width(plane) *
          (bitDepth === 10 ? 2 : 1);
      },
      _laserweb_ffmpeg_video_decoder_pts:
        module._laserweb_ffmpeg_h264_decoder_pts,
      _laserweb_ffmpeg_video_decoder_duration:
        module._laserweb_ffmpeg_h264_decoder_duration,
    });
    return module;
  };
}

export default createFakeFFmpegVideoDecoderModuleFactory();
