/*
 * LASERWEB bounded FFmpeg H.264 fallback decoder.
 *
 * The caller supplies exactly one complete Annex-B access unit at a time in
 * decode order. FFmpeg returns decoded pictures in presentation order. The
 * AV_CODEC_FLAG_COPY_OPAQUE timing token binds the AU's PTS and duration to
 * its eventual AVFrame, including across B-frame reordering.
 *
 * This component has no demuxer, parser, filesystem, network, thread, disc,
 * audio, scaling, or color-conversion path. Returned plane pointers remain
 * valid only until the next receive, reset, or close call and must be copied
 * synchronously by JavaScript.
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

/*
 * musl's formatting core is reused by snprintf(), but its generic FILE
 * fallback keeps WASI fd imports alive even though this module never performs
 * I/O. Supply the pinned Emscripten/musl internal hooks locally: memory-backed
 * snprintf FILEs install their own callbacks, while every accidental host
 * FILE operation fails closed or discards output inside the module.
 */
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

#define LASERWEB_H264_MAX_ACCESS_UNIT_BYTES (4 * 1024 * 1024)
#define LASERWEB_H264_MAX_TIMESTAMP_US ((int64_t)24 * 60 * 60 * 1000000)
#define LASERWEB_H264_MAX_DURATION_US 2000000
#define LASERWEB_H264_TIMING_MAGIC UINT32_C(0x4c575448)

enum laserweb_h264_decoder_event {
  LASERWEB_H264_NEED_INPUT = 0,
  LASERWEB_H264_FRAME = 1,
  LASERWEB_H264_EOF = 2,
};

enum laserweb_h264_decoder_error {
  LASERWEB_H264_ERROR_NONE = 0,
  LASERWEB_H264_ERROR_STATE = 1,
  LASERWEB_H264_ERROR_ARGUMENT = 2,
  LASERWEB_H264_ERROR_COMPONENT = 3,
  LASERWEB_H264_ERROR_DECODER = 4,
  LASERWEB_H264_ERROR_MEMORY = 5,
  LASERWEB_H264_ERROR_SEND = 6,
  LASERWEB_H264_ERROR_RECEIVE = 7,
  LASERWEB_H264_ERROR_FORMAT = 8,
  LASERWEB_H264_ERROR_TIMING = 9,
};

enum laserweb_h264_scan_mode {
  LASERWEB_H264_PROGRESSIVE = 0,
  LASERWEB_H264_INTERLACED = 1,
};

typedef struct laserweb_h264_timing {
  uint32_t magic;
  int64_t pts;
  int64_t duration;
} laserweb_h264_timing;

typedef struct laserweb_h264_decoder_state {
  AVCodecContext *decoder;
  AVPacket *packet;
  AVFrame *frame;
  uint8_t *input;
  int expected_width;
  int expected_height;
  int expected_scan_mode;
  int open;
  int can_send;
  int draining;
  int frame_ready;
  int error;
  int frame_count;
  int64_t output_pts;
  int64_t output_duration;
} laserweb_h264_decoder_state;

static laserweb_h264_decoder_state laserweb_decoder;

static int laserweb_h264_fail(int error) {
  laserweb_decoder.error = error;
  return -error;
}

static int laserweb_h264_rational_is(int numerator, int denominator,
                                     int expected_numerator,
                                     int expected_denominator) {
  if (numerator <= 0 || denominator <= 0) return 0;
  return (int64_t)numerator * expected_denominator ==
         (int64_t)expected_numerator * denominator;
}

static int laserweb_h264_conventional_mode(int width, int height,
                                            int scan_mode,
                                            int frame_rate_numerator,
                                            int frame_rate_denominator) {
  int ntsc_24 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 24000, 1001);
  int film_24 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 24, 1);
  int pal_25 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 25, 1);
  int ntsc_30 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 30000, 1001);
  int pal_50 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 50, 1);
  int ntsc_60 = laserweb_h264_rational_is(
      frame_rate_numerator, frame_rate_denominator, 60000, 1001);

  if (scan_mode == LASERWEB_H264_INTERLACED) {
    if (width == 720 && height == 480) return ntsc_30;
    if (width == 720 && height == 576) return pal_25;
    if ((width == 1440 || width == 1920) && height == 1080) {
      return ntsc_30 || pal_25;
    }
    return 0;
  }
  if (scan_mode != LASERWEB_H264_PROGRESSIVE) return 0;
  if ((width == 1440 || width == 1920) && height == 1080) {
    return ntsc_24 || film_24;
  }
  if (width == 1280 && height == 720) {
    return ntsc_24 || film_24 || pal_50 || ntsc_60;
  }
  return 0;
}

static int laserweb_h264_start_code(const uint8_t *data, int size, int offset,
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
    if (index + 4 <= size && data[index + 2] == 0 &&
        data[index + 3] == 1) {
      *prefix = index;
      *payload = index + 4;
      return *payload < size;
    }
  }
  return 0;
}

static int laserweb_h264_complete_annexb_au(const uint8_t *data, int size,
                                             int key_frame) {
  int prefix;
  int payload;
  int next_prefix;
  int next_payload;
  int cursor = 0;
  int has_vcl = 0;
  int has_idr = 0;
  int has_sps = 0;
  int has_pps = 0;

  if (size < 4 || !laserweb_h264_start_code(data, size, 0, &prefix, &payload) ||
      prefix != 0) {
    return 0;
  }
  while (laserweb_h264_start_code(data, size, cursor, &prefix, &payload)) {
    int end = size;
    int type;
    if (laserweb_h264_start_code(data, size, payload + 1, &next_prefix,
                                 &next_payload)) {
      (void)next_payload;
      end = next_prefix;
    }
    while (end > payload && data[end - 1] == 0) end--;
    if (end <= payload) return 0;
    type = data[payload] & 0x1f;
    if (type < 1 || type > 23) return 0;
    if (type == 1 || type == 5) has_vcl = 1;
    if (type == 5) has_idr = 1;
    if (type == 7) has_sps = 1;
    if (type == 8) has_pps = 1;
    if (end == size) break;
    cursor = next_prefix;
  }
  if (!has_vcl) return 0;
  if (key_frame) return has_idr && has_sps && has_pps;
  return !has_idr;
}

static void laserweb_h264_release(void) {
  if (laserweb_decoder.input != NULL) {
    av_freep(&laserweb_decoder.input);
  }
  av_frame_free(&laserweb_decoder.frame);
  av_packet_free(&laserweb_decoder.packet);
  avcodec_free_context(&laserweb_decoder.decoder);
  laserweb_decoder.expected_width = 0;
  laserweb_decoder.expected_height = 0;
  laserweb_decoder.expected_scan_mode = LASERWEB_H264_PROGRESSIVE;
  laserweb_decoder.open = 0;
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
}

int laserweb_ffmpeg_h264_decoder_open(int width, int height, int scan_mode,
                                      int frame_rate_numerator,
                                      int frame_rate_denominator) {
  const AVCodec *codec;
  int result;

  if (laserweb_decoder.open) return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  laserweb_h264_release();
  laserweb_decoder.error = LASERWEB_H264_ERROR_NONE;
  if (!laserweb_h264_conventional_mode(width, height, scan_mode,
                                       frame_rate_numerator,
                                       frame_rate_denominator)) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_ARGUMENT);
  }

  codec = avcodec_find_decoder(AV_CODEC_ID_H264);
  if (codec == NULL || codec->id != AV_CODEC_ID_H264) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_COMPONENT);
  }
  laserweb_decoder.decoder = avcodec_alloc_context3(codec);
  laserweb_decoder.packet = av_packet_alloc();
  laserweb_decoder.frame = av_frame_alloc();
  laserweb_decoder.input = av_mallocz(
      LASERWEB_H264_MAX_ACCESS_UNIT_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  if (laserweb_decoder.decoder == NULL || laserweb_decoder.packet == NULL ||
      laserweb_decoder.frame == NULL || laserweb_decoder.input == NULL) {
    laserweb_h264_release();
    return laserweb_h264_fail(LASERWEB_H264_ERROR_MEMORY);
  }

  laserweb_decoder.decoder->thread_count = 4;
  laserweb_decoder.decoder->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
  laserweb_decoder.decoder->flags |= AV_CODEC_FLAG_COPY_OPAQUE;
  laserweb_decoder.decoder->err_recognition =
      AV_EF_CRCCHECK | AV_EF_BITSTREAM | AV_EF_BUFFER;
  result = avcodec_open2(laserweb_decoder.decoder, codec, NULL);
  if (result < 0) {
    laserweb_h264_release();
    return laserweb_h264_fail(LASERWEB_H264_ERROR_DECODER);
  }
  laserweb_decoder.expected_width = width;
  laserweb_decoder.expected_height = height;
  laserweb_decoder.expected_scan_mode = scan_mode;
  laserweb_decoder.open = 1;
  laserweb_decoder.can_send = 1;
  return 0;
}

uintptr_t laserweb_ffmpeg_h264_decoder_input_pointer(void) {
  if (!laserweb_decoder.open || laserweb_decoder.input == NULL) return 0;
  return (uintptr_t)laserweb_decoder.input;
}

int laserweb_ffmpeg_h264_decoder_input_capacity(void) {
  return LASERWEB_H264_MAX_ACCESS_UNIT_BYTES;
}

int laserweb_ffmpeg_h264_decoder_send(int size, int64_t pts, int64_t dts,
                                      int64_t duration, int key_frame) {
  AVBufferRef *timing_reference;
  laserweb_h264_timing *timing;
  int result;

  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      laserweb_decoder.packet == NULL || laserweb_decoder.input == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  }
  if (size <= 0 || size > LASERWEB_H264_MAX_ACCESS_UNIT_BYTES || pts < 0 ||
      pts > LASERWEB_H264_MAX_TIMESTAMP_US ||
      (dts != AV_NOPTS_VALUE &&
       (dts < -LASERWEB_H264_MAX_TIMESTAMP_US ||
        dts > LASERWEB_H264_MAX_TIMESTAMP_US)) ||
      duration <= 0 || duration > LASERWEB_H264_MAX_DURATION_US ||
      (key_frame != 0 && key_frame != 1)) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_ARGUMENT);
  }
  if (!laserweb_h264_complete_annexb_au(laserweb_decoder.input, size,
                                        key_frame)) {
    memset(laserweb_decoder.input, 0,
           (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
    return laserweb_h264_fail(LASERWEB_H264_ERROR_ARGUMENT);
  }

  av_packet_unref(laserweb_decoder.packet);
  result = av_new_packet(laserweb_decoder.packet, size);
  if (result < 0) return laserweb_h264_fail(LASERWEB_H264_ERROR_MEMORY);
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
    return laserweb_h264_fail(LASERWEB_H264_ERROR_MEMORY);
  }
  timing = (laserweb_h264_timing *)timing_reference->data;
  timing->magic = LASERWEB_H264_TIMING_MAGIC;
  timing->pts = pts;
  timing->duration = duration;
  laserweb_decoder.packet->opaque_ref = timing_reference;

  result = avcodec_send_packet(laserweb_decoder.decoder,
                               laserweb_decoder.packet);
  av_packet_unref(laserweb_decoder.packet);
  if (result < 0) return laserweb_h264_fail(LASERWEB_H264_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  return 0;
}

static int laserweb_h264_validate_frame(void) {
  const AVFrame *frame = laserweb_decoder.frame;
  const laserweb_h264_timing *timing;
  int chroma_width;
  int chroma_height;

  if (frame == NULL || frame->format != AV_PIX_FMT_YUV420P ||
      frame->width != laserweb_decoder.expected_width ||
      frame->height != laserweb_decoder.expected_height ||
      frame->width <= 0 || frame->height <= 0 ||
      (frame->width & 1) != 0 || (frame->height & 1) != 0 ||
      frame->data[0] == NULL || frame->data[1] == NULL ||
      frame->data[2] == NULL || frame->decode_error_flags != 0 ||
      (frame->flags & AV_FRAME_FLAG_CORRUPT) != 0) {
    return LASERWEB_H264_ERROR_FORMAT;
  }
  chroma_width = frame->width / 2;
  chroma_height = frame->height / 2;
  if (frame->linesize[0] < frame->width ||
      frame->linesize[1] < chroma_width ||
      frame->linesize[2] < chroma_width ||
      frame->linesize[0] > 8192 || frame->linesize[1] > 4096 ||
      frame->linesize[2] > 4096 || chroma_height <= 0) {
    return LASERWEB_H264_ERROR_FORMAT;
  }
  if (frame->opaque_ref == NULL ||
      frame->opaque_ref->size != sizeof(laserweb_h264_timing)) {
    return LASERWEB_H264_ERROR_TIMING;
  }
  timing = (const laserweb_h264_timing *)frame->opaque_ref->data;
  if (timing == NULL || timing->magic != LASERWEB_H264_TIMING_MAGIC ||
      timing->pts < 0 || timing->pts > LASERWEB_H264_MAX_TIMESTAMP_US ||
      timing->duration <= 0 || timing->duration > LASERWEB_H264_MAX_DURATION_US ||
      (frame->pts != AV_NOPTS_VALUE && frame->pts != timing->pts)) {
    return LASERWEB_H264_ERROR_TIMING;
  }
  laserweb_decoder.output_pts = timing->pts;
  laserweb_decoder.output_duration = timing->duration;
  return LASERWEB_H264_ERROR_NONE;
}

int laserweb_ffmpeg_h264_decoder_receive(void) {
  int result;
  int error;

  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      laserweb_decoder.frame == NULL) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  }
  if (laserweb_decoder.frame_ready) {
    av_frame_unref(laserweb_decoder.frame);
    laserweb_decoder.frame_ready = 0;
  }
  result = avcodec_receive_frame(laserweb_decoder.decoder,
                                 laserweb_decoder.frame);
  if (result == AVERROR(EAGAIN)) {
    if (laserweb_decoder.draining) {
      return laserweb_h264_fail(LASERWEB_H264_ERROR_RECEIVE);
    }
    laserweb_decoder.can_send = 1;
    return LASERWEB_H264_NEED_INPUT;
  }
  if (result == AVERROR_EOF) {
    if (!laserweb_decoder.draining) {
      return laserweb_h264_fail(LASERWEB_H264_ERROR_RECEIVE);
    }
    return LASERWEB_H264_EOF;
  }
  if (result < 0) return laserweb_h264_fail(LASERWEB_H264_ERROR_RECEIVE);

  error = laserweb_h264_validate_frame();
  if (error != LASERWEB_H264_ERROR_NONE) {
    av_frame_unref(laserweb_decoder.frame);
    return laserweb_h264_fail(error);
  }
  if (laserweb_decoder.frame_count == INT_MAX) {
    av_frame_unref(laserweb_decoder.frame);
    return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  }
  laserweb_decoder.frame_count++;
  laserweb_decoder.frame_ready = 1;
  return LASERWEB_H264_FRAME;
}

int laserweb_ffmpeg_h264_decoder_flush(void) {
  int result;

  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  }
  result = avcodec_send_packet(laserweb_decoder.decoder, NULL);
  if (result < 0) return laserweb_h264_fail(LASERWEB_H264_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 1;
  return 0;
}

int laserweb_ffmpeg_h264_decoder_reset(void) {
  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL) {
    return laserweb_h264_fail(LASERWEB_H264_ERROR_STATE);
  }
  avcodec_flush_buffers(laserweb_decoder.decoder);
  av_packet_unref(laserweb_decoder.packet);
  av_frame_unref(laserweb_decoder.frame);
  laserweb_decoder.can_send = 1;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
  laserweb_decoder.error = LASERWEB_H264_ERROR_NONE;
  memset(laserweb_decoder.input, 0,
         LASERWEB_H264_MAX_ACCESS_UNIT_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  return 0;
}

void laserweb_ffmpeg_h264_decoder_close(void) {
  laserweb_h264_release();
  laserweb_decoder.error = LASERWEB_H264_ERROR_NONE;
}

int laserweb_ffmpeg_h264_decoder_error_code(void) {
  return laserweb_decoder.error;
}

int laserweb_ffmpeg_h264_decoder_frame_count(void) {
  return laserweb_decoder.frame_count;
}

int laserweb_ffmpeg_h264_decoder_width(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.frame->width : 0;
}

int laserweb_ffmpeg_h264_decoder_height(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.frame->height : 0;
}

int laserweb_ffmpeg_h264_decoder_interlaced(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_INTERLACED) != 0;
}

int laserweb_ffmpeg_h264_decoder_top_field_first(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_TOP_FIELD_FIRST) != 0;
}

int laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_numerator(void) {
  return laserweb_decoder.frame_ready
             ? laserweb_decoder.frame->sample_aspect_ratio.num
             : 0;
}

int laserweb_ffmpeg_h264_decoder_sample_aspect_ratio_denominator(void) {
  return laserweb_decoder.frame_ready
             ? laserweb_decoder.frame->sample_aspect_ratio.den
             : 0;
}

int laserweb_ffmpeg_h264_decoder_key_frame(void) {
  return laserweb_decoder.frame_ready &&
         (laserweb_decoder.frame->flags & AV_FRAME_FLAG_KEY) != 0;
}

uintptr_t laserweb_ffmpeg_h264_decoder_plane_pointer(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return (uintptr_t)laserweb_decoder.frame->data[plane];
}

int laserweb_ffmpeg_h264_decoder_plane_stride(int plane) {
  if (!laserweb_decoder.frame_ready || plane < 0 || plane > 2) return 0;
  return laserweb_decoder.frame->linesize[plane];
}

int64_t laserweb_ffmpeg_h264_decoder_pts(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_pts : 0;
}

int64_t laserweb_ffmpeg_h264_decoder_duration(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_duration : 0;
}
