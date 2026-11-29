/*
 * Minimal FFmpeg custom-AVIO proof for LASERWEB.
 *
 * This tests registration, a failing synchronous input callback, and a tiny
 * generated MPEG-PS fixture supplied entirely through caller-owned memory.
 * It is still not a playback loop.  The caller must keep FFmpeg on one Worker
 * because this build disables every threading backend.
 */

#include <errno.h>
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavformat/avio.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mem.h>
#include <libavutil/pixfmt.h>
#include <libavutil/samplefmt.h>
#include <libavutil/version.h>

extern const uint8_t laserweb_ffmpeg_fixture[];
extern const size_t laserweb_ffmpeg_fixture_size;

typedef struct laserweb_ffmpeg_probe_state {
  int read_calls;
  int seek_calls;
} laserweb_ffmpeg_probe_state;

typedef struct laserweb_ffmpeg_memory_state {
  const uint8_t *data;
  size_t size;
  size_t offset;
  int read_calls;
  int seek_calls;
  int eof_calls;
} laserweb_ffmpeg_memory_state;

typedef struct laserweb_ffmpeg_decode_stats {
  int video_frames;
  int audio_frames;
  int audio_samples;
} laserweb_ffmpeg_decode_stats;

static int laserweb_ffmpeg_read(void *opaque, uint8_t *buffer, int buffer_size) {
  laserweb_ffmpeg_probe_state *state = opaque;

  if (state == NULL || buffer == NULL || buffer_size <= 0) {
    return AVERROR(EINVAL);
  }
  state->read_calls++;
  return AVERROR(EIO);
}

static int64_t laserweb_ffmpeg_seek(void *opaque, int64_t offset, int whence) {
  laserweb_ffmpeg_probe_state *state = opaque;

  (void)offset;
  (void)whence;
  if (state == NULL) {
    return AVERROR(EINVAL);
  }
  state->seek_calls++;
  return AVERROR(EIO);
}

static int laserweb_ffmpeg_memory_read(void *opaque, uint8_t *buffer,
                                       int buffer_size) {
  laserweb_ffmpeg_memory_state *state = opaque;
  size_t remaining;
  size_t count;

  if (state == NULL || buffer == NULL || buffer_size <= 0) {
    return AVERROR(EINVAL);
  }
  state->read_calls++;
  if (state->offset >= state->size) {
    state->eof_calls++;
    return AVERROR_EOF;
  }

  remaining = state->size - state->offset;
  count = remaining < (size_t)buffer_size ? remaining : (size_t)buffer_size;
  memcpy(buffer, state->data + state->offset, count);
  state->offset += count;
  return (int)count;
}

static int64_t laserweb_ffmpeg_memory_seek(void *opaque, int64_t offset,
                                           int whence) {
  laserweb_ffmpeg_memory_state *state = opaque;
  int mode = whence & ~AVSEEK_FORCE;
  int64_t base;
  int64_t target;

  if (state == NULL) {
    return AVERROR(EINVAL);
  }
  state->seek_calls++;
  if (mode == AVSEEK_SIZE) {
    return (int64_t)state->size;
  }
  switch (mode) {
    case SEEK_SET:
      base = 0;
      break;
    case SEEK_CUR:
      base = (int64_t)state->offset;
      break;
    case SEEK_END:
      base = (int64_t)state->size;
      break;
    default:
      return AVERROR(EINVAL);
  }
  if ((offset > 0 && base > INT64_MAX - offset) ||
      (offset < 0 && base < INT64_MIN - offset)) {
    return AVERROR(EINVAL);
  }
  target = base + offset;
  if (target < 0 || target > (int64_t)state->size) {
    return AVERROR(EINVAL);
  }
  state->offset = (size_t)target;
  return target;
}

static void laserweb_ffmpeg_free_avio(AVIOContext **context) {
  if (context != NULL && *context != NULL) {
    av_freep(&(*context)->buffer);
  }
  avio_context_free(context);
}

uint32_t laserweb_ffmpeg_version_code(void) {
  return LIBAVFORMAT_VERSION_INT;
}

static int laserweb_ffmpeg_open_decoder(AVFormatContext *format_context,
                                        enum AVMediaType media_type,
                                        enum AVCodecID codec_id,
                                        int *stream_index,
                                        AVCodecContext **decoder_context) {
  const AVCodec *decoder = NULL;
  AVCodecParameters *parameters;
  int index;
  int result;

  index = av_find_best_stream(format_context, media_type, -1, -1, NULL, 0);
  if (index < 0) {
    return 1;
  }
  parameters = format_context->streams[index]->codecpar;
  if (parameters->codec_id != codec_id) {
    return 2;
  }
  decoder = avcodec_find_decoder(parameters->codec_id);
  if (decoder == NULL || decoder->id != codec_id) {
    return 3;
  }
  *decoder_context = avcodec_alloc_context3(decoder);
  if (*decoder_context == NULL) {
    return 4;
  }
  result = avcodec_parameters_to_context(*decoder_context, parameters);
  if (result < 0) {
    return 5;
  }
  result = avcodec_open2(*decoder_context, decoder, NULL);
  if (result < 0) {
    return 6;
  }
  *stream_index = index;
  return 0;
}

static int laserweb_ffmpeg_plane_is(const uint8_t *plane, int line_size,
                                    int width, int height, uint8_t value) {
  int x;
  int y;

  if (plane == NULL || line_size < width) {
    return 0;
  }
  for (y = 0; y < height; y++) {
    for (x = 0; x < width; x++) {
      if (plane[y * line_size + x] != value) {
        return 0;
      }
    }
  }
  return 1;
}

static int laserweb_ffmpeg_receive_frames(
    AVCodecContext *decoder_context, enum AVMediaType media_type,
    AVFrame *frame, laserweb_ffmpeg_decode_stats *stats, int draining) {
  int result;

  for (;;) {
    result = avcodec_receive_frame(decoder_context, frame);
    if (result == AVERROR(EAGAIN)) {
      return draining ? 1 : 0;
    }
    if (result == AVERROR_EOF) {
      return draining ? 0 : 2;
    }
    if (result < 0) {
      return 3;
    }
    if (media_type == AVMEDIA_TYPE_VIDEO) {
      if (frame->data[0] == NULL || frame->width != 16 || frame->height != 16 ||
          frame->format != AV_PIX_FMT_YUV420P ||
          !laserweb_ffmpeg_plane_is(frame->data[0], frame->linesize[0], 16, 16,
                                    16) ||
          !laserweb_ffmpeg_plane_is(frame->data[1], frame->linesize[1], 8, 8,
                                    128) ||
          !laserweb_ffmpeg_plane_is(frame->data[2], frame->linesize[2], 8, 8,
                                    128)) {
        av_frame_unref(frame);
        return 4;
      }
      stats->video_frames++;
    } else if (media_type == AVMEDIA_TYPE_AUDIO) {
      if (frame->extended_data == NULL || frame->extended_data[0] == NULL ||
          frame->nb_samples != 1536 || frame->sample_rate != 48000 ||
          frame->ch_layout.nb_channels != 1 ||
          frame->format != AV_SAMPLE_FMT_FLTP) {
        av_frame_unref(frame);
        return 5;
      }
      stats->audio_frames++;
      stats->audio_samples += frame->nb_samples;
    } else {
      av_frame_unref(frame);
      return 6;
    }
    av_frame_unref(frame);
  }
}

static int laserweb_ffmpeg_decode_packet(
    AVCodecContext *decoder_context, enum AVMediaType media_type,
    const AVPacket *packet, AVFrame *frame,
    laserweb_ffmpeg_decode_stats *stats) {
  int result = avcodec_send_packet(decoder_context, packet);

  if (result < 0) {
    return 1;
  }
  return laserweb_ffmpeg_receive_frames(decoder_context, media_type, frame,
                                        stats, 0);
}

int laserweb_ffmpeg_custom_avio_probe(void) {
  const AVCodec *mpeg2_decoder;
  const AVCodec *ac3_decoder;
  const AVInputFormat *mpegps_demuxer;
  const AVInputFormat *mpegts_demuxer;
  laserweb_ffmpeg_probe_state state = {0, 0};
  AVFormatContext *format_context = NULL;
  AVIOContext *avio_context = NULL;
  AVPacket *packet = NULL;
  uint8_t *avio_buffer = NULL;
  int open_result;
  int64_t seek_result;

  mpegps_demuxer = av_find_input_format("mpeg");
  mpegts_demuxer = av_find_input_format("mpegts");
  if (mpegps_demuxer == NULL || mpegts_demuxer == NULL) {
    return 1;
  }

  mpeg2_decoder = avcodec_find_decoder(AV_CODEC_ID_MPEG2VIDEO);
  ac3_decoder = avcodec_find_decoder(AV_CODEC_ID_AC3);
  if (mpeg2_decoder == NULL || ac3_decoder == NULL) {
    return 2;
  }
  if (avcodec_find_encoder(AV_CODEC_ID_MPEG2VIDEO) != NULL ||
      avcodec_find_encoder(AV_CODEC_ID_AC3) != NULL) {
    return 3;
  }

  format_context = avformat_alloc_context();
  avio_buffer = av_malloc(4096);
  if (format_context == NULL || avio_buffer == NULL) {
    avformat_free_context(format_context);
    av_free(avio_buffer);
    return 4;
  }
  avio_context = avio_alloc_context(avio_buffer, 4096, 0, &state,
                                    laserweb_ffmpeg_read, NULL,
                                    laserweb_ffmpeg_seek);
  if (avio_context == NULL) {
    avformat_free_context(format_context);
    av_free(avio_buffer);
    return 5;
  }

  seek_result = avio_seek(avio_context, 0, AVSEEK_SIZE);
  if (seek_result >= 0 || state.seek_calls == 0) {
    laserweb_ffmpeg_free_avio(&avio_context);
    avformat_free_context(format_context);
    return 6;
  }

  format_context->pb = avio_context;
  format_context->flags |= AVFMT_FLAG_CUSTOM_IO;
  av_log_set_level(AV_LOG_QUIET);
  open_result = avformat_open_input(&format_context, NULL, mpegps_demuxer, NULL);
  if (open_result < 0 || state.read_calls == 0) {
    avformat_close_input(&format_context);
    laserweb_ffmpeg_free_avio(&avio_context);
    return 7;
  }

  packet = av_packet_alloc();
  if (packet == NULL) {
    avformat_close_input(&format_context);
    laserweb_ffmpeg_free_avio(&avio_context);
    return 8;
  }
  if (av_read_frame(format_context, packet) >= 0) {
    av_packet_free(&packet);
    avformat_close_input(&format_context);
    laserweb_ffmpeg_free_avio(&avio_context);
    return 9;
  }
  av_packet_free(&packet);

  /* The custom AVIOContext and its possibly replaced buffer remain
   * caller-owned after the format context closes. */
  avformat_close_input(&format_context);
  laserweb_ffmpeg_free_avio(&avio_context);
  return 0;
}

int laserweb_ffmpeg_positive_avio_probe(void) {
  const AVInputFormat *mpegps_demuxer;
  laserweb_ffmpeg_memory_state state = {
      laserweb_ffmpeg_fixture,
      laserweb_ffmpeg_fixture_size,
      0,
      0,
      0,
      0,
  };
  laserweb_ffmpeg_decode_stats stats = {0, 0, 0};
  AVFormatContext *format_context = NULL;
  AVIOContext *avio_context = NULL;
  AVCodecContext *video_decoder = NULL;
  AVCodecContext *audio_decoder = NULL;
  AVPacket *packet = NULL;
  AVFrame *frame = NULL;
  uint8_t *avio_buffer = NULL;
  int video_stream_index = -1;
  int audio_stream_index = -1;
  int read_result = 0;
  int stage_result = 0;
  int result = 0;

  mpegps_demuxer = av_find_input_format("mpeg");
  if (mpegps_demuxer == NULL || state.size != 4096) {
    return 10;
  }
  format_context = avformat_alloc_context();
  avio_buffer = av_malloc(512);
  if (format_context == NULL || avio_buffer == NULL) {
    result = 11;
    goto cleanup;
  }
  avio_context = avio_alloc_context(avio_buffer, 512, 0, &state,
                                    laserweb_ffmpeg_memory_read, NULL,
                                    laserweb_ffmpeg_memory_seek);
  if (avio_context == NULL) {
    result = 12;
    goto cleanup;
  }
  avio_buffer = NULL;
  if (avio_size(avio_context) != (int64_t)state.size ||
      state.seek_calls < 1 || state.offset != 0) {
    result = 25;
    goto cleanup;
  }
  format_context->pb = avio_context;
  format_context->flags |= AVFMT_FLAG_CUSTOM_IO;
  /* The six-component closure intentionally omits the raw mpegvideo demuxer
   * that generic MPEG-PS probing otherwise uses to classify stream 0xe0.
   * Optical-disc metadata provides these codec identities to the caller. */
  format_context->video_codec_id = AV_CODEC_ID_MPEG2VIDEO;
  format_context->audio_codec_id = AV_CODEC_ID_AC3;
  av_log_set_level(AV_LOG_QUIET);
  if (avformat_open_input(&format_context, NULL, mpegps_demuxer, NULL) < 0) {
    result = 13;
    goto cleanup;
  }
  if (avformat_find_stream_info(format_context, NULL) < 0) {
    result = 14;
    goto cleanup;
  }
  stage_result = laserweb_ffmpeg_open_decoder(
      format_context, AVMEDIA_TYPE_VIDEO, AV_CODEC_ID_MPEG2VIDEO,
      &video_stream_index, &video_decoder);
  if (stage_result != 0) {
    result = 30 + stage_result;
    goto cleanup;
  }
  stage_result = laserweb_ffmpeg_open_decoder(
      format_context, AVMEDIA_TYPE_AUDIO, AV_CODEC_ID_AC3, &audio_stream_index,
      &audio_decoder);
  if (stage_result != 0) {
    result = 40 + stage_result;
    goto cleanup;
  }
  packet = av_packet_alloc();
  frame = av_frame_alloc();
  if (packet == NULL || frame == NULL) {
    result = 17;
    goto cleanup;
  }

  for (;;) {
    read_result = av_read_frame(format_context, packet);
    if (read_result == AVERROR_EOF) {
      break;
    }
    if (read_result < 0) {
      result = 18;
      goto cleanup;
    }
    if (packet->stream_index == video_stream_index &&
        laserweb_ffmpeg_decode_packet(video_decoder, AVMEDIA_TYPE_VIDEO,
                                      packet, frame, &stats) != 0) {
      result = 19;
      goto cleanup;
    }
    if (packet->stream_index == audio_stream_index &&
        laserweb_ffmpeg_decode_packet(audio_decoder, AVMEDIA_TYPE_AUDIO,
                                      packet, frame, &stats) != 0) {
      result = 20;
      goto cleanup;
    }
    av_packet_unref(packet);
  }

  if (avcodec_send_packet(video_decoder, NULL) < 0 ||
      laserweb_ffmpeg_receive_frames(video_decoder, AVMEDIA_TYPE_VIDEO, frame,
                                     &stats, 1) != 0) {
    result = 21;
    goto cleanup;
  }
  if (avcodec_send_packet(audio_decoder, NULL) < 0 ||
      laserweb_ffmpeg_receive_frames(audio_decoder, AVMEDIA_TYPE_AUDIO, frame,
                                     &stats, 1) != 0) {
    result = 22;
    goto cleanup;
  }
  if (stats.video_frames != 2 || stats.audio_frames != 2 ||
      stats.audio_samples != 3072) {
    result = 23;
    goto cleanup;
  }
  if (state.read_calls < 2 || state.eof_calls < 1 ||
      state.offset != state.size) {
    result = 24;
    goto cleanup;
  }

cleanup:
  av_frame_free(&frame);
  av_packet_free(&packet);
  avcodec_free_context(&audio_decoder);
  avcodec_free_context(&video_decoder);
  avformat_close_input(&format_context);
  laserweb_ffmpeg_free_avio(&avio_context);
  av_free(avio_buffer);
  return result;
}

#if defined(LASERWEB_NATIVE_SMOKE_MAIN)
int main(void) {
  int result = laserweb_ffmpeg_custom_avio_probe();

  if (result != 0) {
    return result;
  }
  result = laserweb_ffmpeg_positive_avio_probe();
  if (result != 0) {
    fprintf(stderr, "positive FFmpeg probe failed: %d\n", result);
  }
  return result;
}
#endif
