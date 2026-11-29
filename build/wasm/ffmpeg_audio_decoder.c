/*
 * LASERWEB bounded, codec-neutral FFmpeg optical-disc audio decoder.
 *
 * The caller supplies one complete elementary-stream audio access unit at a
 * time. FFmpeg decodes the packet and libswresample converts every accepted
 * native sample format to same-rate, same-layout f32-planar. No resampling or
 * rematrixing is requested. Returned plane pointers remain valid only until
 * the next receive, reset, or close call and must be copied synchronously.
 *
 * This component exposes no demuxing or parsing API and has no filesystem,
 * network, thread, video, optical-disc navigation, or decryption path. FFmpeg
 * builds AC-3 and MLP header helpers under parser component names as decoder
 * dependencies; callers still must provide complete framed access units.
 */

#include "ffmpeg_audio_decoder.h"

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
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mem.h>
#include <libavutil/random_seed.h>
#include <libavutil/samplefmt.h>
#include <libswresample/swresample.h>

/*
 * libavutil's generic AVOption object has an otherwise-dead reference to the
 * host entropy helper. This decoder never requests dithering (and performs no
 * rate or depth reduction), so a deterministic local seed removes clock,
 * environment, and filesystem imports without changing conversion results.
 */
uint32_t av_get_random_seed(void) { return UINT32_C(0x4c574155); }

/* Keep Emscripten's memory-only formatting helpers from importing host I/O. */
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

#define LASERWEB_AUDIO_MAX_PACKET_BYTES (1024 * 1024)
#define LASERWEB_AUDIO_MAX_CHANNELS 8
#define LASERWEB_AUDIO_MIN_SAMPLE_RATE 8000
#define LASERWEB_AUDIO_MAX_SAMPLE_RATE 192000
#define LASERWEB_AUDIO_MAX_SAMPLES_PER_CHANNEL 65536
#define LASERWEB_AUDIO_MAX_TIMESTAMP_US ((int64_t)24 * 60 * 60 * 1000000)
#define LASERWEB_AUDIO_MAX_DURATION_US ((int64_t)10 * 1000000)
#define LASERWEB_AUDIO_TIMING_MAGIC UINT32_C(0x4c574154)

typedef struct laserweb_audio_timing {
  uint32_t magic;
  int64_t pts;
  int64_t duration;
} laserweb_audio_timing;

typedef struct laserweb_audio_decoder_state {
  AVCodecContext *decoder;
  AVPacket *packet;
  AVFrame *decoded;
  AVFrame *output;
  SwrContext *converter;
  AVChannelLayout converter_layout;
  enum AVSampleFormat converter_format;
  int converter_sample_rate;
  uint8_t *input;
  int codec;
  int open;
  int can_send;
  int draining;
  int frame_ready;
  int error;
  int frame_count;
  int source_sample_format;
  int64_t output_pts;
  int64_t output_duration;
} laserweb_audio_decoder_state;

static laserweb_audio_decoder_state laserweb_decoder = {
    .converter_format = AV_SAMPLE_FMT_NONE,
};

static int laserweb_audio_fail(int error) {
  laserweb_decoder.error = error;
  return -error;
}

int laserweb_ffmpeg_audio_decoder_support(int codec) {
  switch (codec) {
    case LASERWEB_AUDIO_CODEC_PCM_DVD:
    case LASERWEB_AUDIO_CODEC_PCM_BLURAY:
    case LASERWEB_AUDIO_CODEC_AC3:
    case LASERWEB_AUDIO_CODEC_EAC3:
    case LASERWEB_AUDIO_CODEC_TRUEHD:
    case LASERWEB_AUDIO_CODEC_MP1:
    case LASERWEB_AUDIO_CODEC_MP2:
    case LASERWEB_AUDIO_CODEC_DTS:
      return LASERWEB_AUDIO_SUPPORT_SUPPORTED;
    case LASERWEB_AUDIO_CODEC_DRA:
    case LASERWEB_AUDIO_CODEC_SDDS:
    case LASERWEB_AUDIO_CODEC_MPEG2_BC_MULTICHANNEL:
      return LASERWEB_AUDIO_SUPPORT_UNSUPPORTED;
    default:
      return LASERWEB_AUDIO_SUPPORT_UNKNOWN;
  }
}

static enum AVCodecID laserweb_audio_codec_id(int codec) {
  switch (codec) {
    case LASERWEB_AUDIO_CODEC_PCM_DVD:
      return AV_CODEC_ID_PCM_DVD;
    case LASERWEB_AUDIO_CODEC_PCM_BLURAY:
      return AV_CODEC_ID_PCM_BLURAY;
    case LASERWEB_AUDIO_CODEC_AC3:
      return AV_CODEC_ID_AC3;
    case LASERWEB_AUDIO_CODEC_EAC3:
      return AV_CODEC_ID_EAC3;
    case LASERWEB_AUDIO_CODEC_TRUEHD:
      return AV_CODEC_ID_TRUEHD;
    case LASERWEB_AUDIO_CODEC_MP1:
      return AV_CODEC_ID_MP1;
    case LASERWEB_AUDIO_CODEC_MP2:
      return AV_CODEC_ID_MP2;
    case LASERWEB_AUDIO_CODEC_DTS:
      return AV_CODEC_ID_DTS;
    default:
      return AV_CODEC_ID_NONE;
  }
}

static void laserweb_audio_release_converter(void) {
  swr_free(&laserweb_decoder.converter);
  av_channel_layout_uninit(&laserweb_decoder.converter_layout);
  laserweb_decoder.converter_format = AV_SAMPLE_FMT_NONE;
  laserweb_decoder.converter_sample_rate = 0;
}

static void laserweb_audio_release(void) {
  laserweb_audio_release_converter();
  if (laserweb_decoder.input != NULL) av_freep(&laserweb_decoder.input);
  av_frame_free(&laserweb_decoder.output);
  av_frame_free(&laserweb_decoder.decoded);
  av_packet_free(&laserweb_decoder.packet);
  avcodec_free_context(&laserweb_decoder.decoder);
  laserweb_decoder.codec = 0;
  laserweb_decoder.open = 0;
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.source_sample_format = AV_SAMPLE_FMT_NONE;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
}

int laserweb_ffmpeg_audio_decoder_open(int codec) {
  const AVCodec *implementation;
  enum AVCodecID codec_id;
  int support;
  int result;

  if (laserweb_decoder.open) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  laserweb_audio_release();
  laserweb_decoder.error = LASERWEB_AUDIO_ERROR_NONE;
  support = laserweb_ffmpeg_audio_decoder_support(codec);
  if (support == LASERWEB_AUDIO_SUPPORT_UNSUPPORTED) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_UNSUPPORTED);
  }
  if (support != LASERWEB_AUDIO_SUPPORT_SUPPORTED) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_ARGUMENT);
  }
  codec_id = laserweb_audio_codec_id(codec);
  implementation = avcodec_find_decoder(codec_id);
  if (implementation == NULL || implementation->id != codec_id ||
      implementation->type != AVMEDIA_TYPE_AUDIO) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_COMPONENT);
  }
  laserweb_decoder.decoder = avcodec_alloc_context3(implementation);
  laserweb_decoder.packet = av_packet_alloc();
  laserweb_decoder.decoded = av_frame_alloc();
  laserweb_decoder.output = av_frame_alloc();
  laserweb_decoder.input = av_mallocz(
      LASERWEB_AUDIO_MAX_PACKET_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  if (laserweb_decoder.decoder == NULL || laserweb_decoder.packet == NULL ||
      laserweb_decoder.decoded == NULL || laserweb_decoder.output == NULL ||
      laserweb_decoder.input == NULL) {
    laserweb_audio_release();
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_MEMORY);
  }

  av_log_set_level(AV_LOG_QUIET);
  laserweb_decoder.codec = codec;
  laserweb_decoder.decoder->thread_count = 1;
  laserweb_decoder.decoder->thread_type = 0;
  laserweb_decoder.decoder->flags |= AV_CODEC_FLAG_COPY_OPAQUE;
  laserweb_decoder.decoder->err_recognition =
      AV_EF_CRCCHECK | AV_EF_BITSTREAM | AV_EF_BUFFER;
  laserweb_decoder.decoder->pkt_timebase = (AVRational){1, 1000000};
  laserweb_decoder.decoder->max_samples =
      LASERWEB_AUDIO_MAX_CHANNELS * LASERWEB_AUDIO_MAX_SAMPLES_PER_CHANNEL;
  result = avcodec_open2(laserweb_decoder.decoder, implementation, NULL);
  if (result < 0) {
    laserweb_audio_release();
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_DECODER);
  }
  laserweb_decoder.open = 1;
  laserweb_decoder.can_send = 1;
  return 0;
}

uintptr_t laserweb_ffmpeg_audio_decoder_input_pointer(void) {
  if (!laserweb_decoder.open || laserweb_decoder.input == NULL) return 0;
  return (uintptr_t)laserweb_decoder.input;
}

int laserweb_ffmpeg_audio_decoder_input_capacity(void) {
  return LASERWEB_AUDIO_MAX_PACKET_BYTES;
}

int laserweb_ffmpeg_audio_decoder_send(int size, int64_t pts, int64_t dts,
                                        int64_t duration) {
  AVBufferRef *timing_reference;
  laserweb_audio_timing *timing;
  int result;

  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      laserweb_decoder.packet == NULL || laserweb_decoder.input == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  if (size <= 0 || size > LASERWEB_AUDIO_MAX_PACKET_BYTES || pts < 0 ||
      pts > LASERWEB_AUDIO_MAX_TIMESTAMP_US ||
      (dts != AV_NOPTS_VALUE &&
       (dts < -LASERWEB_AUDIO_MAX_TIMESTAMP_US ||
        dts > LASERWEB_AUDIO_MAX_TIMESTAMP_US)) ||
      duration <= 0 || duration > LASERWEB_AUDIO_MAX_DURATION_US) {
    if (size > 0 && size <= LASERWEB_AUDIO_MAX_PACKET_BYTES) {
      memset(laserweb_decoder.input, 0,
             (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
    }
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_ARGUMENT);
  }

  av_packet_unref(laserweb_decoder.packet);
  result = av_new_packet(laserweb_decoder.packet, size);
  if (result < 0) return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_MEMORY);
  memcpy(laserweb_decoder.packet->data, laserweb_decoder.input, (size_t)size);
  memset(laserweb_decoder.input, 0,
         (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
  laserweb_decoder.packet->pts = pts;
  laserweb_decoder.packet->dts = dts;
  laserweb_decoder.packet->duration = duration;

  timing_reference = av_buffer_alloc(sizeof(*timing));
  if (timing_reference == NULL) {
    av_packet_unref(laserweb_decoder.packet);
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_MEMORY);
  }
  timing = (laserweb_audio_timing *)timing_reference->data;
  timing->magic = LASERWEB_AUDIO_TIMING_MAGIC;
  timing->pts = pts;
  timing->duration = duration;
  laserweb_decoder.packet->opaque_ref = timing_reference;
  result = avcodec_send_packet(laserweb_decoder.decoder,
                               laserweb_decoder.packet);
  av_packet_unref(laserweb_decoder.packet);
  if (result < 0) return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  return 0;
}

static int laserweb_audio_validate_decoded_frame(void) {
  const AVFrame *frame = laserweb_decoder.decoded;
  const laserweb_audio_timing *timing;
  int channels;

  if (frame == NULL || frame->nb_samples <= 0 ||
      frame->nb_samples > LASERWEB_AUDIO_MAX_SAMPLES_PER_CHANNEL ||
      frame->sample_rate < LASERWEB_AUDIO_MIN_SAMPLE_RATE ||
      frame->sample_rate > LASERWEB_AUDIO_MAX_SAMPLE_RATE ||
      frame->format < 0 || frame->format >= AV_SAMPLE_FMT_NB ||
      av_get_bytes_per_sample((enum AVSampleFormat)frame->format) <= 0 ||
      frame->extended_data == NULL || frame->decode_error_flags != 0 ||
      (frame->flags & AV_FRAME_FLAG_CORRUPT) != 0 ||
      !av_channel_layout_check(&frame->ch_layout)) {
    return LASERWEB_AUDIO_ERROR_FORMAT;
  }
  channels = frame->ch_layout.nb_channels;
  if (channels < 1 || channels > LASERWEB_AUDIO_MAX_CHANNELS) {
    return LASERWEB_AUDIO_ERROR_FORMAT;
  }
  if ((laserweb_decoder.codec == LASERWEB_AUDIO_CODEC_MP1 ||
       laserweb_decoder.codec == LASERWEB_AUDIO_CODEC_MP2) &&
      channels > 2) {
    return LASERWEB_AUDIO_ERROR_UNSUPPORTED;
  }
  if (frame->opaque_ref == NULL ||
      frame->opaque_ref->size != sizeof(laserweb_audio_timing)) {
    return LASERWEB_AUDIO_ERROR_TIMING;
  }
  timing = (const laserweb_audio_timing *)frame->opaque_ref->data;
  if (timing == NULL || timing->magic != LASERWEB_AUDIO_TIMING_MAGIC ||
      timing->pts < 0 || timing->pts > LASERWEB_AUDIO_MAX_TIMESTAMP_US ||
      timing->duration <= 0 || timing->duration > LASERWEB_AUDIO_MAX_DURATION_US ||
      (frame->pts != AV_NOPTS_VALUE && frame->pts != timing->pts)) {
    return LASERWEB_AUDIO_ERROR_TIMING;
  }
  laserweb_decoder.output_pts = timing->pts;
  laserweb_decoder.output_duration = timing->duration;
  return LASERWEB_AUDIO_ERROR_NONE;
}

static int laserweb_audio_converter_matches(const AVFrame *frame) {
  return laserweb_decoder.converter != NULL &&
         laserweb_decoder.converter_format == frame->format &&
         laserweb_decoder.converter_sample_rate == frame->sample_rate &&
         av_channel_layout_compare(&laserweb_decoder.converter_layout,
                                   &frame->ch_layout) == 0;
}

static int laserweb_audio_configure_converter(const AVFrame *frame) {
  int result;
  if (laserweb_audio_converter_matches(frame)) return 0;
  laserweb_audio_release_converter();
  result = swr_alloc_set_opts2(
      &laserweb_decoder.converter, &frame->ch_layout, AV_SAMPLE_FMT_FLTP,
      frame->sample_rate, &frame->ch_layout,
      (enum AVSampleFormat)frame->format, frame->sample_rate, 0, NULL);
  if (result < 0 || laserweb_decoder.converter == NULL) {
    laserweb_audio_release_converter();
    return LASERWEB_AUDIO_ERROR_CONVERT;
  }
  result = swr_init(laserweb_decoder.converter);
  if (result < 0 ||
      av_channel_layout_copy(&laserweb_decoder.converter_layout,
                             &frame->ch_layout) < 0) {
    laserweb_audio_release_converter();
    return LASERWEB_AUDIO_ERROR_CONVERT;
  }
  laserweb_decoder.converter_format =
      (enum AVSampleFormat)frame->format;
  laserweb_decoder.converter_sample_rate = frame->sample_rate;
  return 0;
}

static int laserweb_audio_convert_frame(void) {
  AVFrame *input = laserweb_decoder.decoded;
  AVFrame *output = laserweb_decoder.output;
  int result;

  result = laserweb_audio_configure_converter(input);
  if (result != 0) return result;
  av_frame_unref(output);
  output->format = AV_SAMPLE_FMT_FLTP;
  output->sample_rate = input->sample_rate;
  output->nb_samples = input->nb_samples;
  if (av_channel_layout_copy(&output->ch_layout, &input->ch_layout) < 0 ||
      av_frame_get_buffer(output, 0) < 0) {
    av_frame_unref(output);
    return LASERWEB_AUDIO_ERROR_MEMORY;
  }
  result = swr_convert(laserweb_decoder.converter, output->extended_data,
                       output->nb_samples,
                       (const uint8_t *const *)input->extended_data,
                       input->nb_samples);
  if (result != input->nb_samples) {
    av_frame_unref(output);
    return LASERWEB_AUDIO_ERROR_CONVERT;
  }
  output->nb_samples = result;
  output->pts = laserweb_decoder.output_pts;
  output->duration = laserweb_decoder.output_duration;
  laserweb_decoder.source_sample_format = input->format;
  return LASERWEB_AUDIO_ERROR_NONE;
}

int laserweb_ffmpeg_audio_decoder_receive(void) {
  int result;
  int error;

  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      laserweb_decoder.decoded == NULL || laserweb_decoder.output == NULL) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  if (laserweb_decoder.frame_ready) {
    av_frame_unref(laserweb_decoder.output);
    av_frame_unref(laserweb_decoder.decoded);
    laserweb_decoder.frame_ready = 0;
  }
  result = avcodec_receive_frame(laserweb_decoder.decoder,
                                 laserweb_decoder.decoded);
  if (result == AVERROR(EAGAIN)) {
    if (laserweb_decoder.draining) {
      return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_RECEIVE);
    }
    laserweb_decoder.can_send = 1;
    return LASERWEB_AUDIO_NEED_INPUT;
  }
  if (result == AVERROR_EOF) {
    if (!laserweb_decoder.draining) {
      return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_RECEIVE);
    }
    return LASERWEB_AUDIO_EOF;
  }
  if (result < 0) return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_RECEIVE);
  error = laserweb_audio_validate_decoded_frame();
  if (error == LASERWEB_AUDIO_ERROR_NONE) {
    error = laserweb_audio_convert_frame();
  }
  if (error != LASERWEB_AUDIO_ERROR_NONE) {
    av_frame_unref(laserweb_decoder.output);
    av_frame_unref(laserweb_decoder.decoded);
    return laserweb_audio_fail(error);
  }
  if (laserweb_decoder.frame_count == INT_MAX) {
    av_frame_unref(laserweb_decoder.output);
    av_frame_unref(laserweb_decoder.decoded);
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  laserweb_decoder.frame_count++;
  laserweb_decoder.frame_ready = 1;
  return LASERWEB_AUDIO_FRAME;
}

int laserweb_ffmpeg_audio_decoder_flush(void) {
  int result;
  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL ||
      !laserweb_decoder.can_send || laserweb_decoder.draining ||
      laserweb_decoder.frame_ready) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  result = avcodec_send_packet(laserweb_decoder.decoder, NULL);
  if (result < 0) return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_SEND);
  laserweb_decoder.can_send = 0;
  laserweb_decoder.draining = 1;
  return 0;
}

int laserweb_ffmpeg_audio_decoder_reset(void) {
  if (!laserweb_decoder.open || laserweb_decoder.decoder == NULL) {
    return laserweb_audio_fail(LASERWEB_AUDIO_ERROR_STATE);
  }
  avcodec_flush_buffers(laserweb_decoder.decoder);
  av_packet_unref(laserweb_decoder.packet);
  av_frame_unref(laserweb_decoder.decoded);
  av_frame_unref(laserweb_decoder.output);
  laserweb_audio_release_converter();
  laserweb_decoder.can_send = 1;
  laserweb_decoder.draining = 0;
  laserweb_decoder.frame_ready = 0;
  laserweb_decoder.frame_count = 0;
  laserweb_decoder.source_sample_format = AV_SAMPLE_FMT_NONE;
  laserweb_decoder.output_pts = 0;
  laserweb_decoder.output_duration = 0;
  laserweb_decoder.error = LASERWEB_AUDIO_ERROR_NONE;
  memset(laserweb_decoder.input, 0,
         LASERWEB_AUDIO_MAX_PACKET_BYTES + AV_INPUT_BUFFER_PADDING_SIZE);
  return 0;
}

void laserweb_ffmpeg_audio_decoder_close(void) {
  laserweb_audio_release();
  laserweb_decoder.error = LASERWEB_AUDIO_ERROR_NONE;
}

int laserweb_ffmpeg_audio_decoder_error_code(void) {
  return laserweb_decoder.error;
}

int laserweb_ffmpeg_audio_decoder_codec(void) {
  return laserweb_decoder.open ? laserweb_decoder.codec : 0;
}

int laserweb_ffmpeg_audio_decoder_frame_count(void) {
  return laserweb_decoder.frame_count;
}

int laserweb_ffmpeg_audio_decoder_sample_rate(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output->sample_rate : 0;
}

int laserweb_ffmpeg_audio_decoder_channels(void) {
  return laserweb_decoder.frame_ready
             ? laserweb_decoder.output->ch_layout.nb_channels
             : 0;
}

int laserweb_ffmpeg_audio_decoder_samples(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output->nb_samples : 0;
}

int laserweb_ffmpeg_audio_decoder_sample_format(void) {
  return laserweb_decoder.frame_ready ? AV_SAMPLE_FMT_FLTP : AV_SAMPLE_FMT_NONE;
}

int laserweb_ffmpeg_audio_decoder_source_sample_format(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.source_sample_format
                                      : AV_SAMPLE_FMT_NONE;
}

int laserweb_ffmpeg_audio_decoder_channel_id(int channel) {
  if (!laserweb_decoder.frame_ready || channel < 0 ||
      channel >= laserweb_decoder.output->ch_layout.nb_channels) {
    return AV_CHAN_NONE;
  }
  return av_channel_layout_channel_from_index(
      &laserweb_decoder.output->ch_layout, (unsigned int)channel);
}

uint64_t laserweb_ffmpeg_audio_decoder_channel_layout_mask(void) {
  if (!laserweb_decoder.frame_ready ||
      laserweb_decoder.output->ch_layout.order != AV_CHANNEL_ORDER_NATIVE) {
    return 0;
  }
  return laserweb_decoder.output->ch_layout.u.mask;
}

uintptr_t laserweb_ffmpeg_audio_decoder_plane_pointer(int channel) {
  if (!laserweb_decoder.frame_ready || channel < 0 ||
      channel >= laserweb_decoder.output->ch_layout.nb_channels ||
      laserweb_decoder.output->extended_data == NULL) {
    return 0;
  }
  return (uintptr_t)laserweb_decoder.output->extended_data[channel];
}

int laserweb_ffmpeg_audio_decoder_plane_bytes(int channel) {
  if (laserweb_ffmpeg_audio_decoder_plane_pointer(channel) == 0 ||
      laserweb_decoder.output->nb_samples > INT_MAX / (int)sizeof(float)) {
    return 0;
  }
  return laserweb_decoder.output->nb_samples * (int)sizeof(float);
}

int64_t laserweb_ffmpeg_audio_decoder_pts(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_pts : 0;
}

int64_t laserweb_ffmpeg_audio_decoder_duration(void) {
  return laserweb_decoder.frame_ready ? laserweb_decoder.output_duration : 0;
}
