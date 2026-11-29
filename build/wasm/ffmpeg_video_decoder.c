/*
 * LASERWEB bounded, codec-neutral FFmpeg video fallback decoder.
 *
 * The caller supplies one complete elementary-stream access unit in decode
 * order. No parser or demuxer is linked. AV_CODEC_FLAG_COPY_OPAQUE binds the
 * caller's timing token to reordered output pictures. Returned plane pointers
 * remain valid only until the next receive, reset, or close call.
 *
 * This module deliberately has no filesystem, network, thread, audio,
 * scaling, color conversion, or optical-disc decryption path.
 */

#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>

#include <libavcodec/avcodec.h>
#include <libavcodec/packet.h>
#include <libavutil/buffer.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mem.h>
#include <libavutil/pixfmt.h>

/* See ffmpeg_h264_decoder.c for why these closed stdio hooks are present. */
#ifdef __EMSCRIPTEN__
size_t __stdio_read(FILE *file, unsigned char *bytes, size_t length) {
  (void)file;
  (void)bytes;
  (void)length;
  return 0;
}

size_t __stdio_write(FILE *file, const unsigned char *bytes, size_t length) {
  (void)file;
  (void)bytes;
  return length;
}

off_t __stdio_seek(FILE *file, off_t offset, int whence) {
  (void)file;
  (void)offset;
  (void)whence;
  errno = ESPIPE;
  return (off_t)-1;
}

int __stdio_close(FILE *file) {
  (void)file;
  return 0;
}
#endif

#define LASERWEB_VIDEO_MAX_ACCESS_UNIT_BYTES (4 * 1024 * 1024)
#define LASERWEB_VIDEO_MAX_TIMESTAMP_US ((int64_t)24 * 60 * 60 * 1000000)
#define LASERWEB_VIDEO_MAX_DURATION_US 2000000
#define LASERWEB_VIDEO_TIMING_MAGIC UINT32_C(0x4c575456)

enum laserweb_video_codec {
  LASERWEB_VIDEO_CODEC_H264 = 1,
  LASERWEB_VIDEO_CODEC_HEVC = 2,
  LASERWEB_VIDEO_CODEC_VC1 = 3,
  LASERWEB_VIDEO_CODEC_MPEG2 = 4,
  LASERWEB_VIDEO_CODEC_MPEG1 = 5,
};

enum laserweb_video_event {
  LASERWEB_VIDEO_NEED_INPUT = 0,
  LASERWEB_VIDEO_FRAME = 1,
  LASERWEB_VIDEO_EOF = 2,
};

enum laserweb_video_error {
  LASERWEB_VIDEO_ERROR_NONE = 0,
  LASERWEB_VIDEO_ERROR_STATE = 1,
  LASERWEB_VIDEO_ERROR_ARGUMENT = 2,
  LASERWEB_VIDEO_ERROR_COMPONENT = 3,
  LASERWEB_VIDEO_ERROR_DECODER = 4,
  LASERWEB_VIDEO_ERROR_MEMORY = 5,
  LASERWEB_VIDEO_ERROR_SEND = 6,
  LASERWEB_VIDEO_ERROR_RECEIVE = 7,
  LASERWEB_VIDEO_ERROR_FORMAT = 8,
  LASERWEB_VIDEO_ERROR_TIMING = 9,
};

enum laserweb_video_scan_mode {
  LASERWEB_VIDEO_PROGRESSIVE = 0,
  LASERWEB_VIDEO_INTERLACED = 1,
};

enum laserweb_video_pixel_format {
  LASERWEB_VIDEO_YUV420P8 = 1,
  LASERWEB_VIDEO_YUV420P10LE = 2,
};

typedef struct laserweb_video_timing {
  uint32_t magic;
  int64_t pts;
  int64_t duration;
} laserweb_video_timing;

typedef struct laserweb_video_decoder_state {
  AVCodecContext *decoder;
  AVPacket *packet;
  AVFrame *frame;
  uint8_t *input;
  int codec;
  int expected_width;
  int expected_height;
  int expected_scan_mode;
  int expected_bit_depth;
  int decoder_ready;
  int open;
  int can_send;
  int draining;
  int frame_ready;
  int error;
  int frame_count;
  int64_t output_pts;
  int64_t output_duration;
} laserweb_video_decoder_state;

static laserweb_video_decoder_state laserweb_decoder;

static int laserweb_video_fail(int error) {
  laserweb_decoder.error = error;
  return -error;
}

static int laserweb_video_rational_is(int numerator, int denominator,
                                      int expected_numerator,
                                      int expected_denominator) {
  if (numerator <= 0 || denominator <= 0) return 0;
  return (int64_t)numerator * expected_denominator ==
         (int64_t)expected_numerator * denominator;
}

static int laserweb_video_rate_is_24(int numerator, int denominator) {
  return laserweb_video_rational_is(numerator, denominator, 24000, 1001) ||
         laserweb_video_rational_is(numerator, denominator, 24, 1);
}

static int laserweb_video_rate_is_25(int numerator, int denominator) {
  return laserweb_video_rational_is(numerator, denominator, 25, 1);
}

static int laserweb_video_rate_is_30(int numerator, int denominator) {
  return laserweb_video_rational_is(numerator, denominator, 30000, 1001);
}

static int laserweb_video_rate_is_50(int numerator, int denominator) {
  return laserweb_video_rational_is(numerator, denominator, 50, 1);
}

static int laserweb_video_rate_is_60(int numerator, int denominator) {
  return laserweb_video_rational_is(numerator, denominator, 60000, 1001) ||
         laserweb_video_rational_is(numerator, denominator, 60, 1);
}

static int laserweb_video_bluray_mode(int width, int height, int scan_mode,
                                      int numerator, int denominator) {
  if (scan_mode == LASERWEB_VIDEO_INTERLACED) {
    if (width == 720 && height == 480) {
      return laserweb_video_rate_is_30(numerator, denominator);
    }
    if (width == 720 && height == 576) {
      return laserweb_video_rate_is_25(numerator, denominator);
    }
    if ((width == 1440 || width == 1920) && height == 1080) {
      return laserweb_video_rate_is_25(numerator, denominator) ||
             laserweb_video_rate_is_30(numerator, denominator);
    }
    return 0;
  }
  if (scan_mode != LASERWEB_VIDEO_PROGRESSIVE) return 0;
  if ((width == 1440 || width == 1920) && height == 1080) {
    return laserweb_video_rate_is_24(numerator, denominator);
  }
  if (width == 1280 && height == 720) {
    return laserweb_video_rate_is_24(numerator, denominator) ||
           laserweb_video_rate_is_50(numerator, denominator) ||
           laserweb_video_rate_is_60(numerator, denominator);
  }
  return 0;
}

static int laserweb_video_dvd_mode(int codec, int width, int height,
                                   int scan_mode, int numerator,
                                   int denominator) {
  int ntsc = height == 480 || height == 240;
  int pal = height == 576 || height == 288;
  int rate_ok = ntsc ? laserweb_video_rate_is_30(numerator, denominator)
                     : pal && laserweb_video_rate_is_25(numerator, denominator);
  if (!rate_ok) return 0;
  if (codec == LASERWEB_VIDEO_CODEC_MPEG1) {
    return scan_mode == LASERWEB_VIDEO_PROGRESSIVE && width == 352 &&
           (height == 240 || height == 288);
  }
  if (codec != LASERWEB_VIDEO_CODEC_MPEG2) return 0;
  if ((height == 240 || height == 288) && width == 352) {
    return scan_mode == LASERWEB_VIDEO_PROGRESSIVE;
  }
  return scan_mode == LASERWEB_VIDEO_INTERLACED &&
         (width == 720 || width == 704 || width == 352) &&
         (height == 480 || height == 576);
}

static int laserweb_video_uhd_mode(int width, int height, int scan_mode,
                                   int numerator, int denominator) {
  return ((width == 1920 && height == 1080) ||
          (width == 3840 && height == 2160)) &&
         scan_mode == LASERWEB_VIDEO_PROGRESSIVE &&
         (laserweb_video_rate_is_24(numerator, denominator) ||
          laserweb_video_rate_is_25(numerator, denominator) ||
          laserweb_video_rate_is_50(numerator, denominator) ||
          laserweb_video_rate_is_60(numerator, denominator));
}

static int laserweb_video_mode_is_allowed(int codec, int width, int height,
                                           int scan_mode, int numerator,
                                           int denominator, int bit_depth) {
  if (width <= 0 || height <= 0 || width > 3840 || height > 2160 ||
      (width & 1) != 0 || (height & 1) != 0) {
    return 0;
  }
  switch (codec) {
    case LASERWEB_VIDEO_CODEC_H264:
    case LASERWEB_VIDEO_CODEC_VC1:
      return bit_depth == 8 && laserweb_video_bluray_mode(
          width, height, scan_mode, numerator, denominator);
    case LASERWEB_VIDEO_CODEC_HEVC:
      return (bit_depth == 8 || bit_depth == 10) && laserweb_video_uhd_mode(
          width, height, scan_mode, numerator, denominator);
    case LASERWEB_VIDEO_CODEC_MPEG2:
      return bit_depth == 8 &&
             (laserweb_video_bluray_mode(width, height, scan_mode, numerator,
                                         denominator) ||
              laserweb_video_dvd_mode(codec, width, height, scan_mode,
                                      numerator, denominator));
    case LASERWEB_VIDEO_CODEC_MPEG1:
      return bit_depth == 8 &&
             (laserweb_video_bluray_mode(width, height, scan_mode, numerator,
                                         denominator) ||
              laserweb_video_dvd_mode(codec, width, height, scan_mode,
                                      numerator, denominator));
    default:
      return 0;
  }
}

static int laserweb_video_start_code(const uint8_t *data, int size, int offset,
                                     int *prefix, int *payload) {
  int index;
  if (data == NULL || prefix == NULL || payload == NULL || offset < 0) return 0;
  for (index = offset; index + 3 <= size; index++) {
    if (data[index] != 0 || data[index + 1] != 0) continue;
    if (data[index + 2] == 1) {
      *prefix = index;
      *payload = index + 3;
      return *payload < size;
    }
    if (index + 4 <= size && data[index + 2] == 0 && data[index + 3] == 1) {
      *prefix = index;
      *payload = index + 4;
      return *payload < size;
    }
  }
  return 0;
}

static int laserweb_video_h26x_au(const uint8_t *data, int size,
                                  int key_frame, int hevc) {
  int prefix;
  int payload;
  int next_prefix;
  int next_payload;
  int cursor = 0;
  int has_vcl = 0;
  int has_irap = 0;
  int has_vps = 0;
  int has_sps = 0;
  int has_pps = 0;

  if (size < 4 || !laserweb_video_start_code(data, size, 0, &prefix, &payload) ||
      prefix != 0) {
    return 0;
  }
  while (laserweb_video_start_code(data, size, cursor, &prefix, &payload)) {
    int end = size;
    int type;
    if (laserweb_video_start_code(data, size, payload + 1, &next_prefix,
                                  &next_payload)) {
      (void)next_payload;
      end = next_prefix;
    }
    while (end > payload && data[end - 1] == 0) end--;
    if (end <= payload || (hevc && end - payload < 2)) return 0;
    type = hevc ? ((data[payload] >> 1) & 0x3f) : (data[payload] & 0x1f);
    if ((!hevc && (type < 1 || type > 23)) || (hevc && type > 40)) return 0;
    if ((!hevc && (type == 1 || type == 5)) || (hevc && type <= 31)) {
      has_vcl = 1;
    }
    if ((!hevc && type == 5) || (hevc && type >= 16 && type <= 23)) {
      has_irap = 1;
    }
    if (hevc && type == 32) has_vps = 1;
    if ((!hevc && type == 7) || (hevc && type == 33)) has_sps = 1;
    if ((!hevc && type == 8) || (hevc && type == 34)) has_pps = 1;
    if (end == size) break;
    cursor = next_prefix;
  }
  if (!has_vcl) return 0;
  if (key_frame) {
    return has_irap && has_sps && has_pps && (!hevc || has_vps);
  }
  return !has_irap;
}

static int laserweb_video_mpeg12_au(const uint8_t *data, int size,
                                    int key_frame) {
  int prefix;
  int payload;
  int cursor = 0;
  int pictures = 0;
  int picture_type = 0;
  if (size < 8 || !laserweb_video_start_code(data, size, 0, &prefix, &payload) ||
      prefix != 0) {
    return 0;
  }
  while (laserweb_video_start_code(data, size, cursor, &prefix, &payload)) {
    int code = data[payload];
    if (code == 0x00) {
      if (payload + 2 >= size) return 0;
      pictures++;
      picture_type = (data[payload + 2] >> 3) & 7;
      if (picture_type < 1 || picture_type > 3) return 0;
    } else if (!((code >= 0x01 && code <= 0xaf) || code == 0xb2 ||
                 code == 0xb3 || code == 0xb5 || code == 0xb7 ||
                 code == 0xb8)) {
      return 0;
    }
    cursor = payload + 1;
  }
  return pictures == 1 && (key_frame ? picture_type == 1 : picture_type != 1);
}

static int laserweb_video_vc1_au(const uint8_t *data, int size,
                                 int key_frame) {
  int prefix;
  int payload;
  int cursor = 0;
  int frames = 0;
  int sequence = 0;
  int entrypoint = 0;
  if (size < 8 || !laserweb_video_start_code(data, size, 0, &prefix, &payload) ||
      prefix != 0) {
    return 0;
  }
  while (laserweb_video_start_code(data, size, cursor, &prefix, &payload)) {
    int code = data[payload];
    if (code == 0x0f) sequence = 1;
    else if (code == 0x0e) entrypoint = 1;
    else if (code == 0x0d) frames++;
    else if (code != 0x0c && code != 0x0b && code != 0x0a) return 0;
    cursor = payload + 1;
  }
  return frames == 1 && (!key_frame || (sequence && entrypoint));
}

static int laserweb_video_complete_au(const uint8_t *data, int size,
                                      int codec, int key_frame) {
  switch (codec) {
    case LASERWEB_VIDEO_CODEC_H264:
      return laserweb_video_h26x_au(data, size, key_frame, 0);
    case LASERWEB_VIDEO_CODEC_HEVC:
      return laserweb_video_h26x_au(data, size, key_frame, 1);
    case LASERWEB_VIDEO_CODEC_VC1:
      return laserweb_video_vc1_au(data, size, key_frame);
    case LASERWEB_VIDEO_CODEC_MPEG2:
    case LASERWEB_VIDEO_CODEC_MPEG1:
      return laserweb_video_mpeg12_au(data, size, key_frame);
    default:
      return 0;
  }
}

static enum AVCodecID laserweb_video_codec_id(int codec) {
  switch (codec) {
    case LASERWEB_VIDEO_CODEC_H264: return AV_CODEC_ID_H264;
    case LASERWEB_VIDEO_CODEC_HEVC: return AV_CODEC_ID_HEVC;
    case LASERWEB_VIDEO_CODEC_VC1: return AV_CODEC_ID_VC1;
    case LASERWEB_VIDEO_CODEC_MPEG2: return AV_CODEC_ID_MPEG2VIDEO;
    case LASERWEB_VIDEO_CODEC_MPEG1: return AV_CODEC_ID_MPEG1VIDEO;
    default: return AV_CODEC_ID_NONE;
  }
}

static enum AVPixelFormat laserweb_video_expected_format(void) {
  return laserweb_decoder.expected_bit_depth == 10
             ? AV_PIX_FMT_YUV420P10LE
             : AV_PIX_FMT_YUV420P;
}

static void laserweb_video_release(void) {
  if (laserweb_decoder.input != NULL) av_freep(&laserweb_decoder.input);
  av_frame_free(&laserweb_decoder.frame);
  av_packet_free(&laserweb_decoder.packet);
  avcodec_free_context(&laserweb_decoder.decoder);
  laserweb_decoder.codec = 0;
  laserweb_decoder.expected_width = 0;
  laserweb_decoder.expected_height = 0;
  laserweb_decoder.expected_scan_mode = LASERWEB_VIDEO_PROGRESSIVE;
  laserweb_decoder.expected_bit_depth = 0;
  laserweb_decoder.decoder_ready = 0;
  laserweb_decoder.open = 0;
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
}

int laserweb_ffmpeg_video_decoder_open(int codec, int width, int height,
                                       int scan_mode,
                                       int frame_rate_numerator,
                                       int frame_rate_denominator,
                                       int bit_depth) {
  const AVCodec *implementation;
  enum AVCodecID codec_id;
  int result;
  if (laserweb_decoder.open) return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  laserweb_video_release();
  laserweb_decoder.error = LASERWEB_VIDEO_ERROR_NONE;
  if (!laserweb_video_mode_is_allowed(codec, width, height, scan_mode,
                                      frame_rate_numerator,
                                      frame_rate_denominator, bit_depth)) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_ARGUMENT);
  }
  codec_id = laserweb_video_codec_id(codec);
  implementation = avcodec_find_decoder(codec_id);
  if (implementation == NULL || implementation->id != codec_id) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_COMPONENT);
  }
  laserweb_decoder.decoder = avcodec_alloc_context3(implementation);
  laserweb_decoder.packet = av_packet_alloc();
  laserweb_decoder.frame = av_frame_alloc();
  laserweb_decoder.input = av_mallocz(
      LASERWEB_VIDEO_MAX_ACCESS_UNIT_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  if (laserweb_decoder.decoder == NULL || laserweb_decoder.packet == NULL ||
      laserweb_decoder.frame == NULL || laserweb_decoder.input == NULL) {
    laserweb_video_release();
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_MEMORY);
  }
  laserweb_decoder.codec = codec;
  laserweb_decoder.expected_width = width;
  laserweb_decoder.expected_height = height;
  laserweb_decoder.expected_scan_mode = scan_mode;
  laserweb_decoder.expected_bit_depth = bit_depth;
  laserweb_decoder.decoder->thread_count = 4;
  laserweb_decoder.decoder->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
  laserweb_decoder.decoder->flags |= AV_CODEC_FLAG_COPY_OPAQUE;
  laserweb_decoder.decoder->err_recognition =
      AV_EF_CRCCHECK | AV_EF_BITSTREAM | AV_EF_BUFFER;
  laserweb_decoder.decoder->width = width;
  laserweb_decoder.decoder->height = height;
  laserweb_decoder.decoder->coded_width = width;
  laserweb_decoder.decoder->coded_height = height;
  laserweb_decoder.decoder->max_pixels = (int64_t)width * height;
  /*
   * The VC-1 decoder requires sequence and entry-point extradata before open.
   * MPEG-TS carries those headers in the first random-access access unit, so
   * defer only VC-1 initialization until send() can copy that bounded unit.
   */
  if (codec != LASERWEB_VIDEO_CODEC_VC1) {
    result = avcodec_open2(laserweb_decoder.decoder, implementation, NULL);
    if (result < 0) {
      laserweb_video_release();
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_DECODER);
    }
    laserweb_decoder.decoder_ready = 1;
  }
  laserweb_decoder.open = 1;
  laserweb_decoder.can_send = 1;
  return 0;
}

uintptr_t laserweb_ffmpeg_video_decoder_input_pointer(void) {
  if (!laserweb_decoder.open || laserweb_decoder.input == NULL) return 0;
  return (uintptr_t)laserweb_decoder.input;
}

int laserweb_ffmpeg_video_decoder_input_capacity(void) {
  return LASERWEB_VIDEO_MAX_ACCESS_UNIT_BYTES;
}

int laserweb_ffmpeg_video_decoder_send(int size, int64_t pts, int64_t dts,
                                       int64_t duration, int key_frame) {
  AVBufferRef *timing_reference;
  laserweb_video_timing *timing;
  int result;
  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      laserweb_decoder.packet == NULL || laserweb_decoder.input == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  }
  if (size <= 0 || size > LASERWEB_VIDEO_MAX_ACCESS_UNIT_BYTES || pts < 0 ||
      pts > LASERWEB_VIDEO_MAX_TIMESTAMP_US ||
      (dts != AV_NOPTS_VALUE &&
       (dts < -LASERWEB_VIDEO_MAX_TIMESTAMP_US ||
        dts > LASERWEB_VIDEO_MAX_TIMESTAMP_US)) ||
      duration <= 0 || duration > LASERWEB_VIDEO_MAX_DURATION_US ||
      (key_frame != 0 && key_frame != 1)) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_ARGUMENT);
  }
  if (!laserweb_video_complete_au(laserweb_decoder.input, size,
                                  laserweb_decoder.codec, key_frame)) {
    memset(laserweb_decoder.input, 0,
           (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_ARGUMENT);
  }
  if (!laserweb_decoder.decoder_ready) {
    const AVCodec *implementation = laserweb_decoder.decoder->codec;
    if (laserweb_decoder.codec != LASERWEB_VIDEO_CODEC_VC1 || !key_frame ||
        implementation == NULL) {
      memset(laserweb_decoder.input, 0,
             (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
    }
    laserweb_decoder.decoder->extradata = av_mallocz(
        (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
    if (laserweb_decoder.decoder->extradata == NULL) {
      memset(laserweb_decoder.input, 0,
             (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_MEMORY);
    }
    memcpy(laserweb_decoder.decoder->extradata, laserweb_decoder.input,
           (size_t)size);
    laserweb_decoder.decoder->extradata_size = size;
    result = avcodec_open2(laserweb_decoder.decoder, implementation, NULL);
    if (result < 0) {
      memset(laserweb_decoder.input, 0,
             (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_DECODER);
    }
    laserweb_decoder.decoder_ready = 1;
  }
  av_packet_unref(laserweb_decoder.packet);
  result = av_new_packet(laserweb_decoder.packet, size);
  if (result < 0) return laserweb_video_fail(LASERWEB_VIDEO_ERROR_MEMORY);
  memcpy(laserweb_decoder.packet->data, laserweb_decoder.input, (size_t)size);
  memset(laserweb_decoder.input, 0,
         (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
  laserweb_decoder.packet->pts = pts;
  laserweb_decoder.packet->dts = dts;
  laserweb_decoder.packet->duration = duration;
  if (key_frame) laserweb_decoder.packet->flags |= AV_PKT_FLAG_KEY;
  timing_reference = av_buffer_alloc(sizeof(*timing));
  if (timing_reference == NULL) {
    av_packet_unref(laserweb_decoder.packet);
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_MEMORY);
  }
  timing = (laserweb_video_timing *)timing_reference->data;
  timing->magic = LASERWEB_VIDEO_TIMING_MAGIC;
  timing->pts = pts;
  timing->duration = duration;
  laserweb_decoder.packet->opaque_ref = timing_reference;
  result = avcodec_send_packet(laserweb_decoder.decoder,
                               laserweb_decoder.packet);
  av_packet_unref(laserweb_decoder.packet);
  if (result < 0) return laserweb_video_fail(LASERWEB_VIDEO_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  return 0;
}

static int laserweb_video_validate_frame(void) {
  const AVFrame *frame = laserweb_decoder.frame;
  const laserweb_video_timing *timing;
  int bytes_per_sample = laserweb_decoder.expected_bit_depth == 10 ? 2 : 1;
  int luma_row_bytes = laserweb_decoder.expected_width * bytes_per_sample;
  int chroma_row_bytes = (laserweb_decoder.expected_width / 2) * bytes_per_sample;
  if (frame == NULL || frame->format != laserweb_video_expected_format() ||
      frame->width != laserweb_decoder.expected_width ||
      frame->height != laserweb_decoder.expected_height ||
      frame->data[0] == NULL || frame->data[1] == NULL ||
      frame->data[2] == NULL || frame->decode_error_flags != 0 ||
      (frame->flags & AV_FRAME_FLAG_CORRUPT) != 0) {
    return LASERWEB_VIDEO_ERROR_FORMAT;
  }
  if (frame->linesize[0] < luma_row_bytes ||
      frame->linesize[1] < chroma_row_bytes ||
      frame->linesize[2] < chroma_row_bytes ||
      frame->linesize[0] > 8192 || frame->linesize[1] > 4096 ||
      frame->linesize[2] > 4096) {
    return LASERWEB_VIDEO_ERROR_FORMAT;
  }
  if (frame->opaque_ref == NULL ||
      frame->opaque_ref->size != sizeof(laserweb_video_timing)) {
    return LASERWEB_VIDEO_ERROR_TIMING;
  }
  timing = (const laserweb_video_timing *)frame->opaque_ref->data;
  if (timing == NULL || timing->magic != LASERWEB_VIDEO_TIMING_MAGIC ||
      timing->pts < 0 || timing->pts > LASERWEB_VIDEO_MAX_TIMESTAMP_US ||
      timing->duration <= 0 || timing->duration > LASERWEB_VIDEO_MAX_DURATION_US ||
      (frame->pts != AV_NOPTS_VALUE && frame->pts != timing->pts)) {
    return LASERWEB_VIDEO_ERROR_TIMING;
  }
  laserweb_decoder.output_pts = timing->pts;
  laserweb_decoder.output_duration = timing->duration;
  return LASERWEB_VIDEO_ERROR_NONE;
}

int laserweb_ffmpeg_video_decoder_receive(void) {
  int result;
  int error;
  if (!laserweb_decoder.open || !laserweb_decoder.decoder_ready ||
      laserweb_decoder.decoder == NULL ||
      laserweb_decoder.frame == NULL) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  }
  if (laserweb_decoder.frame_ready) {
    av_frame_unref(laserweb_decoder.frame);
    laserweb_decoder.frame_ready = 0;
  }
  result = avcodec_receive_frame(laserweb_decoder.decoder,
                                 laserweb_decoder.frame);
  if (result == AVERROR(EAGAIN)) {
    if (laserweb_decoder.draining) {
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_RECEIVE);
    }
    laserweb_decoder.can_send = 1;
    return LASERWEB_VIDEO_NEED_INPUT;
  }
  if (result == AVERROR_EOF) {
    if (!laserweb_decoder.draining) {
      return laserweb_video_fail(LASERWEB_VIDEO_ERROR_RECEIVE);
    }
    return LASERWEB_VIDEO_EOF;
  }
  if (result < 0) return laserweb_video_fail(LASERWEB_VIDEO_ERROR_RECEIVE);
  error = laserweb_video_validate_frame();
  if (error != LASERWEB_VIDEO_ERROR_NONE) {
    av_frame_unref(laserweb_decoder.frame);
    return laserweb_video_fail(error);
  }
  if (laserweb_decoder.frame_count == INT_MAX) {
    av_frame_unref(laserweb_decoder.frame);
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  }
  laserweb_decoder.frame_count++;
  laserweb_decoder.frame_ready = 1;
  return LASERWEB_VIDEO_FRAME;
}

int laserweb_ffmpeg_video_decoder_flush(void) {
  int result;
  if (!laserweb_decoder.open || !laserweb_decoder.decoder_ready ||
      laserweb_decoder.decoder == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  }
  result = avcodec_send_packet(laserweb_decoder.decoder, NULL);
  if (result < 0) return laserweb_video_fail(LASERWEB_VIDEO_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 1;
  return 0;
}

int laserweb_ffmpeg_video_decoder_reset(void) {
  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL) {
    return laserweb_video_fail(LASERWEB_VIDEO_ERROR_STATE);
  }
  if (laserweb_decoder.decoder_ready) {
    avcodec_flush_buffers(laserweb_decoder.decoder);
  }
  av_packet_unref(laserweb_decoder.packet);
  av_frame_unref(laserweb_decoder.frame);
  laserweb_decoder.can_send = 1;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
  laserweb_decoder.error = LASERWEB_VIDEO_ERROR_NONE;
  memset(laserweb_decoder.input, 0,
         LASERWEB_VIDEO_MAX_ACCESS_UNIT_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  return 0;
}

void laserweb_ffmpeg_video_decoder_close(void) {
  laserweb_video_release();
  laserweb_decoder.error = LASERWEB_VIDEO_ERROR_NONE;
}

int laserweb_ffmpeg_video_decoder_error_code(void) { return laserweb_decoder.error; }
int laserweb_ffmpeg_video_decoder_codec(void) { return laserweb_decoder.open ? laserweb_decoder.codec : 0; }
int laserweb_ffmpeg_video_decoder_frame_count(void) { return laserweb_decoder.frame_count; }
int laserweb_ffmpeg_video_decoder_width(void) { return laserweb_decoder.frame_ready ? laserweb_decoder.frame->width : 0; }
int laserweb_ffmpeg_video_decoder_height(void) { return laserweb_decoder.frame_ready ? laserweb_decoder.frame->height : 0; }
int laserweb_ffmpeg_video_decoder_interlaced(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_INTERLACED) != 0;
}
int laserweb_ffmpeg_video_decoder_top_field_first(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_TOP_FIELD_FIRST) != 0;
}
int laserweb_ffmpeg_video_decoder_sample_aspect_ratio_numerator(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.frame->sample_aspect_ratio.num : 0;
}
int laserweb_ffmpeg_video_decoder_sample_aspect_ratio_denominator(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.frame->sample_aspect_ratio.den : 0;
}
int laserweb_ffmpeg_video_decoder_key_frame(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_KEY) != 0;
}
int laserweb_ffmpeg_video_decoder_pixel_format(void) {
  if (!laserweb_decoder.frame_ready) return 0;
  return laserweb_decoder.expected_bit_depth == 10
             ? LASERWEB_VIDEO_YUV420P10LE : LASERWEB_VIDEO_YUV420P8;
}
int laserweb_ffmpeg_video_decoder_bit_depth(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.expected_bit_depth : 0;
}
int laserweb_ffmpeg_video_decoder_bytes_per_sample(void) {
  return laserweb_decoder.frame_ready && laserweb_decoder.expected_bit_depth == 10 ? 2
         : laserweb_decoder.frame_ready ? 1 : 0;
}
uintptr_t laserweb_ffmpeg_video_decoder_plane_pointer(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return (uintptr_t)laserweb_decoder.frame->data[plane];
}
int laserweb_ffmpeg_video_decoder_plane_stride(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return laserweb_decoder.frame->linesize[plane];
}
int laserweb_ffmpeg_video_decoder_plane_width(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return plane == 0 ? laserweb_decoder.expected_width : laserweb_decoder.expected_width / 2;
}
int laserweb_ffmpeg_video_decoder_plane_height(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return plane == 0 ? laserweb_decoder.expected_height : laserweb_decoder.expected_height / 2;
}
int laserweb_ffmpeg_video_decoder_plane_row_bytes(int plane) {
  int width = laserweb_ffmpeg_video_decoder_plane_width(plane);
  if (width == 0) return 0;
  return width * (laserweb_decoder.expected_bit_depth == 10 ? 2 : 1);
}
int64_t laserweb_ffmpeg_video_decoder_pts(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_pts : 0;
}
int64_t laserweb_ffmpeg_video_decoder_duration(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_duration : 0;
}
